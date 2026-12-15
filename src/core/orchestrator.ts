import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  ActivityEntry,
  AgentAction,
  CursorSpeedMode,
  FrameSnapshot,
  OverlayShape,
  OverlayState,
  SessionStatus,
  SkillDefinition,
  SkylineConfig,
  TodoItem,
} from "../shared/types.js";
import { SkylineEventBus } from "./event-bus.js";
import { CaptureStream } from "./capture-stream.js";
import {
  MotionController,
  createDesktopDriver,
  type DesktopDriver,
} from "./input-driver.js";
import { ReflexEngine } from "./reflex-engine.js";
import { SafetyEngine } from "./safety-engine.js";
import {
  McpClientManager,
  loadSkillsFromDir,
  matchSkillsForGoal,
} from "./skills-mcp.js";
import { LocalMemoryStore } from "./memory.js";
import {
  buildSystemPrompt,
  type ConversationStep,
  type RealtimeLiveProvider,
} from "./providers/base.js";
import { ProviderRegistry } from "./providers/registry.js";
import { getMemoryPath } from "./config.js";

export interface OrchestratorOptions {
  config: SkylineConfig;
  driver?: DesktopDriver;
  skillsDir?: string;
  memoryPath?: string;
  registry?: ProviderRegistry;
}

/**
 * The Three-Engine Skyline Orchestrator:
 *   0. Reflex Engine     -> <5ms local commands, barge-in, pixel triggers
 *   1. Live Realtime     -> Tier-1 full-duplex video+audio WebSocket (Gemini Live / OpenAI Realtime)
 *   2. Streaming Agent   -> Continuous CaptureStream + batched vision-action loop for ANY LLM
 */
export class SkylineOrchestrator {
  public readonly events = new SkylineEventBus();
  public readonly driver: DesktopDriver;
  public readonly capture: CaptureStream;
  public readonly motion: MotionController;
  public readonly reflex = new ReflexEngine();
  public readonly safety: SafetyEngine;
  public readonly mcp = new McpClientManager();
  public readonly memory: LocalMemoryStore;
  public readonly registry: ProviderRegistry;

  private config: SkylineConfig;
  private skills: SkillDefinition[] = [];
  private status: SessionStatus = "idle";
  private currentGoal = "";
  private micActive = false;
  private paused = false;
  private pauseWaiters: Array<() => void> = [];
  private activeAbort: AbortController | null = null;
  private liveSession: RealtimeLiveProvider | null = null;
  private liveUnsubFrame: (() => void) | null = null;
  private activities: ActivityEntry[] = [];
  private shapeExpiryTimer: ReturnType<typeof setInterval> | null = null;

  private overlay: OverlayState = {
    cursor: { visible: false, x: 500, y: 500, clicking: false, trail: [] },
    shapes: [],
    caption: "",
    todos: [],
    pendingReview: null,
    status: "idle",
    goal: "",
  };

  constructor(opts: OrchestratorOptions) {
    this.config = opts.config;
    this.driver = opts.driver ?? createDesktopDriver(opts.config.provider.protocol === "demo");
    this.registry = opts.registry ?? new ProviderRegistry();
    this.memory = new LocalMemoryStore(
      opts.memoryPath ?? getMemoryPath(),
      opts.config.privacy.saveTextTranscripts
    );
    this.safety = new SafetyEngine(opts.config.safety);
    this.capture = new CaptureStream(this.driver, {
      fps: opts.config.captureFps,
      maskSensitiveApps: opts.config.privacy.maskSensitiveApps,
      sensitiveAppPatterns: opts.config.privacy.sensitiveAppPatterns,
    });
    this.motion = new MotionController(this.driver);

    this.motion.configure({
      cursorSpeed: opts.config.cursorSpeed,
      mouseTakeoverEnabled: opts.config.mouseTakeoverEnabled,
      mouseTakeoverThresholdPx: opts.config.mouseTakeoverThresholdPx,
      onCursorStep: (normX, normY, clicking) => {
        const now = Date.now();
        const trail = [
          ...this.overlay.cursor.trail.filter((p) => now - p.ts < 650),
          { x: normX, y: normY, ts: now },
        ].slice(-18);
        this.overlay.cursor = {
          ...this.overlay.cursor,
          visible: true,
          x: normX,
          y: normY,
          clicking,
          trail,
        };
        this.emitOverlay();
      },
      onTakeover: (driftPx) => {
        this.logActivity({
          kind: "system",
          title: `Human mouse takeover detected (${driftPx}px drift) — yielded control`,
        });
        this.stop("User took over mouse", "mouse-takeover");
      },
    });

    this.safety.onReviewChange((review) => {
      this.overlay.pendingReview = review;
      if (review) {
        this.setStatus("reviewing");
      } else if (this.status === "reviewing") {
        this.setStatus(this.activeAbort ? "acting" : "idle");
      }
      this.events.emit("safetyReview", review);
      this.emitOverlay();
    });

    // Wire continuous capture frames into Reflex triggers + UI preview + Live session
    this.capture.subscribe((frame) => {
      this.events.emit("frame", frame);
      const fired = this.reflex.evaluateFrame(frame);
      for (const trigger of fired) {
        this.logActivity({
          kind: "reflex",
          title: `Pixel reflex triggered (${trigger.triggerId})`,
          engine: "reflex",
        });
        void this.executeBatch(trigger.actions, undefined, "reflex");
      }
    });

    if (opts.skillsDir) {
      this.skills = loadSkillsFromDir(opts.skillsDir);
    } else {
      this.skills = loadSkillsFromDir(path.resolve(process.cwd(), "skills"));
    }

    // Periodically expire timed overlay shapes (circles/labels/arrows)
    this.shapeExpiryTimer = setInterval(() => this.pruneExpiredShapes(), 400);
    this.shapeExpiryTimer.unref?.();
  }

  getConfig(): SkylineConfig {
    return this.config;
  }

  updateConfig(partial: Partial<SkylineConfig>): SkylineConfig {
    this.config = {
      ...this.config,
      ...partial,
      provider: { ...this.config.provider, ...(partial.provider ?? {}) },
      safety: { ...this.config.safety, ...(partial.safety ?? {}) },
      voice: { ...this.config.voice, ...(partial.voice ?? {}) },
      privacy: { ...this.config.privacy, ...(partial.privacy ?? {}) },
    };

    this.safety.updateConfig(this.config.safety);
    this.motion.configure({
      cursorSpeed: this.config.cursorSpeed,
      mouseTakeoverEnabled: this.config.mouseTakeoverEnabled,
      mouseTakeoverThresholdPx: this.config.mouseTakeoverThresholdPx,
    });
    this.capture.updateOptions({
      fps: this.config.captureFps,
      maskSensitiveApps: this.config.privacy.maskSensitiveApps,
      sensitiveAppPatterns: this.config.privacy.sensitiveAppPatterns,
    });
    this.memory.setPersistEnabled(this.config.privacy.saveTextTranscripts);
    return this.config;
  }

  setSpeed(mode: CursorSpeedMode): void {
    this.updateConfig({ cursorSpeed: mode });
    this.logActivity({
      kind: "system",
      title: `Cursor speed set to ${mode}`,
    });
  }

  getSkills(): SkillDefinition[] {
    return this.skills;
  }

  toggleSkill(id: string, enabled: boolean): SkillDefinition[] {
    this.skills = this.skills.map((s) => (s.id === id ? { ...s, enabled } : s));
    return this.skills;
  }

  getStateSnapshot() {
    const latest = this.capture.getLatestFrame();
    return {
      status: this.status,
      goal: this.currentGoal,
      micActive: this.micActive,
      overlay: this.overlay,
      activities: this.activities.slice(-60),
      config: this.config,
      latestFrameDataUrl: latest
        ? `data:${latest.mimeType};base64,${latest.base64}`
        : undefined,
    };
  }

  setMicActive(active: boolean): boolean {
    this.micActive = active;
    if (active && this.status === "idle") {
      this.setStatus("listening");
    } else if (!active && this.status === "listening") {
      this.setStatus("idle");
    } else {
      this.events.emit("status", {
        status: this.status,
        goal: this.currentGoal,
        micActive: this.micActive,
      });
    }
    return this.micActive;
  }

  /**
   * Handles streaming partial speech transcripts for instant voice barge-in ("stop", "pause", "go ahead").
   */
  async handleVoicePartial(partialText: string): Promise<void> {
    const ctrl = this.reflex.matchControlOnly(partialText);
    if (ctrl && ctrl.kind === "control") {
      this.handleControlReflex(ctrl.control, ctrl.latencyMs, "voice");
    }
  }

  /**
   * Handles finalized voice transcripts (strips optional wake word, dispatches immediately).
   */
  async handleVoiceFinal(transcript: string): Promise<void> {
    let text = transcript.trim();
    if (!text) return;

    const wake = this.config.voice.wakeWord.trim().toLowerCase();
    if (wake) {
      const lower = text.toLowerCase();
      if (!lower.startsWith(wake)) {
        // Still allow instant control commands without wake word
        const ctrl = this.reflex.matchControlOnly(text);
        if (ctrl && ctrl.kind === "control") {
          this.handleControlReflex(ctrl.control, ctrl.latencyMs, "voice");
        }
        return;
      }
      text = text.slice(wake.length).replace(/^[,:\s]+/, "").trim();
    }

    if (!text) return;
    await this.runGoal(text);
  }

  /**
   * Streams raw PCM16 microphone audio directly into Tier-1 Realtime sessions (Gemini Live / OpenAI Realtime).
   */
  pushAudioPcm16(base64Pcm16: string): void {
    if (this.liveSession?.isConnected()) {
      this.liveSession.sendAudioPcm16(base64Pcm16);
    }
  }

  /**
   * Main entrypoint: submits a user goal (by voice or text).
   * Automatically routes through:
   *   1. Reflex Engine (<5ms)
   *   2. Tier-1 Live Realtime Session (if active/configured)
   *   3. Tier-2 Universal Streaming Batched Agent Loop (ANY LLM)
   */
  async runGoal(goal: string): Promise<{ completed: boolean; summary: string }> {
    const clean = goal.trim();
    if (!clean) return { completed: false, summary: "Empty goal" };

    // 1. Sub-5ms Reflex check first!
    const reflexMatch = this.reflex.match(clean);
    if (reflexMatch) {
      if (reflexMatch.kind === "control") {
        this.handleControlReflex(reflexMatch.control, reflexMatch.latencyMs, "ui");
        return { completed: true, summary: `Executed control: ${reflexMatch.control}` };
      }
      if (reflexMatch.kind === "speed") {
        this.setSpeed(reflexMatch.mode);
        return { completed: true, summary: `Cursor speed set to ${reflexMatch.mode}` };
      }
      if (reflexMatch.kind === "actions") {
        this.logActivity({
          kind: "reflex",
          title: reflexMatch.summary,
          detail: clean,
          latencyMs: Math.round(reflexMatch.latencyMs * 10) / 10,
          engine: "reflex",
        });
        await this.executeBatch(reflexMatch.actions, undefined, "reflex");
        return { completed: true, summary: reflexMatch.summary };
      }
    }

    // Interrupt any previous active goal cleanly before starting a new one
    if (this.activeAbort) {
      this.stop("Redirected to new goal", "ui");
    }

    this.currentGoal = clean;
    this.overlay.goal = clean;
    this.overlay.caption = "";
    this.overlay.todos = [];
    this.motion.resetTracking();
    this.logActivity({ kind: "user", title: clean });

    // 2. Tier-1 Native Realtime Live Mode (Gemini Live / OpenAI Realtime)
    const shouldUseLive =
      this.config.engineMode === "live" ||
      (this.config.engineMode === "auto" &&
        (this.config.provider.protocol === "gemini-live" ||
          this.config.provider.protocol === "openai-realtime"));

    if (shouldUseLive) {
      const liveProvider = this.registry.createRealtimeProvider(this.config.provider);
      if (liveProvider) {
        return this.runLiveGoal(liveProvider, clean);
      }
    }

    // 3. Tier-2 Universal Streaming Batched Agent Loop (works with EVERY LLM!)
    return this.runBatchedAgentLoop(clean);
  }

  /**
   * Runs the interactive Offline Demo Tour regardless of current API key setup.
   */
  async runDemoTour(): Promise<{ completed: boolean; summary: string }> {
    const prev = this.config.provider;
    this.config.provider = {
      providerId: "demo",
      protocol: "demo",
      model: "skyline-demo-v1",
      baseUrl: "local://demo",
    };
    try {
      return await this.runGoal("Export the design and send it to #design");
    } finally {
      this.config.provider = prev;
    }
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.setStatus("paused");
    this.logActivity({ kind: "system", title: "Paused by user" });
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    for (const wake of this.pauseWaiters.splice(0)) wake();
    this.setStatus(this.activeAbort ? "acting" : "idle");
    this.logActivity({ kind: "system", title: "Resumed" });
  }

  stop(
    reason = "Stopped by user",
    source: "user-esc" | "mouse-takeover" | "voice" | "ui" | "api" = "ui"
  ): void {
    this.paused = false;
    for (const wake of this.pauseWaiters.splice(0)) wake();
    this.safety.cancelAll();

    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.liveSession?.isConnected()) {
      this.liveSession.interrupt();
    }
    this.capture.stop();
    this.overlay.cursor.visible = false;
    this.overlay.cursor.clicking = false;
    this.overlay.caption = "";
    this.setStatus(this.micActive ? "listening" : "idle");
    this.events.emit("interrupt", { reason, source });
    this.logActivity({ kind: "system", title: reason });
    this.emitOverlay();
  }

  clearOverlay(): void {
    this.overlay.shapes = [];
    this.overlay.todos = [];
    this.overlay.caption = "";
    this.overlay.cursor.visible = false;
    this.emitOverlay();
  }

  resolveSafety(reviewId: string, approved: boolean): boolean {
    const ok = this.safety.resolveReview(reviewId, approved);
    if (ok) {
      this.logActivity({
        kind: "safety",
        title: approved ? "Safety review approved by user" : "Safety review canceled by user",
      });
    }
    return ok;
  }

  /**
   * Executes a batch of actions supplied by an external agent over MCP or the
   * localhost HTTP bridge (e.g., Claude Code, Antigravity, Codex, Cursor),
   * preserving the full Two-Stage Safety Gate, Smooth Agent Cursor, and Overlays.
   */
  async executeExternalActions(
    actions: AgentAction[],
    caption?: string
  ): Promise<{ executed: number; blocked: number; doneSummary?: string }> {
    const abort = new AbortController();
    this.activeAbort = abort;
    this.motion.resetTracking();

    if (caption) {
      this.overlay.caption = caption;
      this.overlay.cursor.caption = caption;
      this.emitOverlay();
      this.logActivity({ kind: "caption", title: caption, engine: "agent" });
    }

    this.setStatus("acting");
    try {
      const res = await this.executeBatch(actions, abort.signal, "agent");
      return res;
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
      }
      this.setStatus(this.micActive ? "listening" : "idle");
    }
  }

  async shutdown(): Promise<void> {
    this.stop("Shutting down", "api");
    if (this.shapeExpiryTimer) {
      clearInterval(this.shapeExpiryTimer);
      this.shapeExpiryTimer = null;
    }
    this.disconnectLive();
    await this.mcp.disconnectAll();
  }

  private handleControlReflex(
    control: "stop" | "pause" | "resume" | "approve" | "cancel",
    latencyMs: number,
    source: "voice" | "ui"
  ): void {
    this.logActivity({
      kind: "reflex",
      title: `Instant control: ${control}`,
      latencyMs: Math.round(latencyMs * 10) / 10,
      engine: "reflex",
    });
    if (control === "stop") this.stop("Stopped by instant command", source);
    else if (control === "pause") this.pause();
    else if (control === "resume") this.resume();
    else if (control === "approve") this.safety.resolveActiveReview(true);
    else if (control === "cancel") this.safety.resolveActiveReview(false);
  }

  private async runLiveGoal(
    liveProvider: RealtimeLiveProvider,
    goal: string
  ): Promise<{ completed: boolean; summary: string }> {
    const abort = new AbortController();
    this.activeAbort = abort;
    this.setStatus("thinking");
    this.capture.start();

    const activeSkills = matchSkillsForGoal(this.skills, goal);
    const systemPrompt = buildSystemPrompt({
      activeSkills,
      mcpTools: this.mcp.listTools(),
      memorySnippet: this.memory.getContextSnippet(),
    });

    try {
      if (!this.liveSession || !this.liveSession.isConnected()) {
        this.disconnectLive();
        this.liveSession = liveProvider;
        await liveProvider.connect(systemPrompt, {
          onConnected: () => {
            this.logActivity({
              kind: "system",
              title: `Connected live realtime stream (${liveProvider.config.model})`,
              engine: "live",
            });
          },
          onTranscript: (role, text) => {
            if (role === "assistant") {
              this.overlay.caption = text.slice(0, 140);
              this.emitOverlay();
              this.logActivity({ kind: "caption", title: text, engine: "live" });
            }
          },
          onActions: (actions, callId) => {
            void this.executeBatch(actions, abort.signal, "live").then((res) => {
              if (callId) {
                liveProvider.sendToolResult(callId, {
                  ok: true,
                  executed: res.executed,
                  blocked: res.blocked,
                });
              }
            });
          },
          onError: (err) => {
            this.logActivity({ kind: "error", title: err.message, engine: "live" });
          },
          onDisconnected: (reason) => {
            this.logActivity({
              kind: "system",
              title: `Live stream closed (${reason ?? "disconnected"})`,
              engine: "live",
            });
          },
        });

        this.liveUnsubFrame = this.capture.subscribe((frame) => {
          if (frame.changedSinceLast || frame.id === 1) {
            liveProvider.sendFrame(frame);
          }
        });
      }

      const freshFrame = await this.capture.captureNow();
      liveProvider.sendFrame(freshFrame);
      liveProvider.sendText(goal);
      this.setStatus("acting");
      return { completed: true, summary: `Streaming live session active for "${goal}"` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logActivity({
        kind: "error",
        title: `Live stream unavailable: ${msg} — falling back to universal agent loop`,
      });
      this.disconnectLive();
      return this.runBatchedAgentLoop(goal);
    }
  }

  private disconnectLive(): void {
    this.liveUnsubFrame?.();
    this.liveUnsubFrame = null;
    this.liveSession?.disconnect();
    this.liveSession = null;
  }

  private async runBatchedAgentLoop(
    goal: string
  ): Promise<{ completed: boolean; summary: string }> {
    const abort = new AbortController();
    this.activeAbort = abort;
    const provider = this.registry.createStepProvider(this.config.provider);
    const engineTag = this.config.provider.protocol === "demo" ? "demo" : "agent";
    const activeSkills = matchSkillsForGoal(this.skills, goal);
    const history: ConversationStep[] = [{ role: "user", text: goal }];
    let totalActions = 0;
    let finalSummary = "Stopped";

    this.capture.start();
    this.setStatus("thinking");

    try {
      for (let step = 0; step < this.config.maxStepsPerGoal; step++) {
        await this.waitIfPaused(abort.signal);
        if (abort.signal.aborted) break;

        this.setStatus("thinking");
        // Always think on the freshest frame from the background stream
        const frame = this.capture.getLatestFrame() ?? (await this.capture.captureNow());

        const response = await provider.planStep(
          {
            goal,
            frame,
            history,
            activeSkills,
            mcpTools: this.mcp.listTools(),
            memorySnippet: this.memory.getContextSnippet(),
            stepIndex: step,
            maxSteps: this.config.maxStepsPerGoal,
          },
          abort.signal
        );

        if (abort.signal.aborted) break;

        if (response.thought) {
          this.logActivity({
            kind: "thought",
            title: response.thought,
            latencyMs: response.latencyMs,
            engine: engineTag,
          });
        }

        if (response.caption) {
          this.overlay.caption = response.caption;
          this.overlay.cursor.caption = response.caption;
          this.emitOverlay();
          this.logActivity({
            kind: "caption",
            title: response.caption,
            engine: engineTag,
          });
        }

        if (response.actions.length === 0) {
          finalSummary = response.caption || "No further actions needed.";
          break;
        }

        this.setStatus("acting");
        const batchResult = await this.executeBatch(
          response.actions,
          abort.signal,
          engineTag
        );
        totalActions += batchResult.executed;

        history.push({
          role: "assistant",
          text: `Executed ${batchResult.executed} actions${batchResult.blocked > 0 ? ` (${batchResult.blocked} blocked/canceled)` : ""}`,
        });

        if (batchResult.doneSummary !== undefined) {
          finalSummary = batchResult.doneSummary;
          this.memory.recordTurn({
            timestamp: Date.now(),
            goal,
            summary: finalSummary,
            actionsCount: totalActions,
          });
          this.setStatus(this.micActive ? "listening" : "idle");
          this.overlay.cursor.visible = false;
          this.emitOverlay();
          return { completed: true, summary: finalSummary };
        }

        // Capture a fresh post-batch frame so the next turn sees the updated screen immediately
        await this.capture.captureNow().catch(() => undefined);
      }

      if (!abort.signal.aborted) {
        finalSummary = `Reached step limit (${this.config.maxStepsPerGoal}) after ${totalActions} actions.`;
      }
      return { completed: !abort.signal.aborted, summary: finalSummary };
    } catch (err) {
      if (abort.signal.aborted) {
        return { completed: false, summary: "Interrupted by user" };
      }
      const message = err instanceof Error ? err.message : String(err);
      this.setStatus("error");
      this.overlay.caption = `Error: ${message}`;
      this.logActivity({ kind: "error", title: message, engine: engineTag });
      this.emitOverlay();
      return { completed: false, summary: message };
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
      }
      this.capture.stop();
      if (this.status !== "error") {
        this.setStatus(this.micActive ? "listening" : "idle");
      }
    }
  }

  private async executeBatch(
    actions: AgentAction[],
    signal: AbortSignal | undefined,
    engine: "reflex" | "live" | "agent" | "demo"
  ): Promise<{ executed: number; blocked: number; doneSummary?: string }> {
    let executed = 0;
    let blocked = 0;

    for (const action of actions) {
      await this.waitIfPaused(signal);
      if (signal?.aborted) break;

      const activeWindow = await this.driver.getActiveWindow().catch(() => undefined);
      const assessment = await this.safety.evaluate(action, {
        activeApp: activeWindow?.app,
        windowTitle: activeWindow?.title,
        goal: this.currentGoal,
      });

      if (assessment.decision === "block") {
        blocked++;
        this.logActivity({
          kind: "safety",
          title: `BLOCKED (${assessment.category}): ${assessment.reason}`,
          engine,
        });
        continue;
      }

      if (assessment.decision === "countdown" || assessment.decision === "confirm") {
        this.logActivity({
          kind: "safety",
          title: `${assessment.decision === "countdown" ? "Countdown review" : "Approval required"}: ${assessment.reason}`,
          engine,
        });
        const approved = await this.safety.requestApproval(
          action,
          assessment,
          {
            activeApp: activeWindow?.app,
            windowTitle: activeWindow?.title,
            goal: this.currentGoal,
          },
          signal
        );
        if (!approved) {
          blocked++;
          this.logActivity({
            kind: "safety",
            title: `Action canceled by safety gate: ${action.type}`,
            engine,
          });
          continue;
        }
      }

      const start = performance.now();
      const doneSummary = await this.executeSingleAction(action, signal);
      const elapsed = Math.round(performance.now() - start);
      executed++;

      this.logActivity({
        kind: "action",
        title: this.describeAction(action),
        latencyMs: elapsed,
        engine,
      });

      if (doneSummary !== undefined) {
        return { executed, blocked, doneSummary };
      }
    }

    return { executed, blocked };
  }

  private async executeSingleAction(
    action: AgentAction,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    switch (action.type) {
      case "move":
        await this.motion.moveToNormalized(action.x, action.y, signal);
        return undefined;

      case "click":
        await this.motion.clickNormalized(
          action.x,
          action.y,
          action.button ?? "left",
          action.clicks ?? 1,
          signal
        );
        return undefined;

      case "drag":
        await this.motion.dragNormalized(
          action.fromX,
          action.fromY,
          action.toX,
          action.toY,
          signal
        );
        return undefined;

      case "scroll":
        await this.motion.scrollNormalized(
          action.x,
          action.y,
          action.deltaX ?? 0,
          action.deltaY,
          signal
        );
        return undefined;

      case "type":
        await this.driver.typeText(action.text);
        if (action.pressEnter) {
          await this.driver.pressKey("Return");
        }
        return undefined;

      case "key":
        await this.driver.pressKey(action.key, action.modifiers);
        return undefined;

      case "open_app":
        await this.driver.openApp(action.app);
        return undefined;

      case "wait":
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, action.ms);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new Error("Aborted"));
            },
            { once: true }
          );
        });
        return undefined;

      case "annotate":
        this.addOverlayShape(action);
        return undefined;

      case "clear_annotations":
        this.overlay.shapes = [];
        this.emitOverlay();
        return undefined;

      case "set_todo":
        this.overlay.todos = action.items as TodoItem[];
        this.emitOverlay();
        return undefined;

      case "speak":
        this.overlay.caption = action.text;
        this.emitOverlay();
        this.events.emit("speak", { text: action.text });
        return undefined;

      case "mcp_tool": {
        const result = await this.mcp.callTool(
          action.server,
          action.tool,
          action.arguments
        );
        this.logActivity({
          kind: "system",
          title: `MCP ${action.server}.${action.tool}`,
          detail: result.slice(0, 240),
        });
        return undefined;
      }

      case "done":
        this.overlay.caption = action.summary;
        this.emitOverlay();
        return action.summary;
    }
  }

  private addOverlayShape(action: Extract<AgentAction, { type: "annotate" }>): void {
    const id = randomUUID().slice(0, 8);
    const createdAt = Date.now();
    const ttlMs = action.ttlMs ?? 6000;
    let shape: OverlayShape;

    if (action.shape === "box") {
      shape = {
        id,
        kind: "box",
        x: action.x,
        y: action.y,
        width: action.width ?? 140,
        height: action.height ?? 70,
        color: action.color ?? "#38bdf8",
        label: action.text,
        ttlMs,
        createdAt,
      };
    } else if (action.shape === "arrow") {
      shape = {
        id,
        kind: "arrow",
        fromX: action.x,
        fromY: action.y,
        toX: action.toX ?? action.x + 80,
        toY: action.toY ?? action.y - 60,
        color: action.color ?? "#f97316",
        label: action.text,
        ttlMs,
        createdAt,
      };
    } else if (action.shape === "label") {
      shape = {
        id,
        kind: "label",
        x: action.x,
        y: action.y,
        text: action.text ?? "Note",
        color: action.color ?? "#38bdf8",
        ttlMs,
        createdAt,
      };
    } else if (action.shape === "spotlight") {
      shape = {
        id,
        kind: "spotlight",
        x: action.x,
        y: action.y,
        radius: action.radius ?? 55,
        label: action.text,
        ttlMs,
        createdAt,
      };
    } else {
      shape = {
        id,
        kind: "circle",
        x: action.x,
        y: action.y,
        radius: action.radius ?? 36,
        color: action.color ?? "#38bdf8",
        label: action.text,
        ttlMs,
        createdAt,
      };
    }

    this.overlay.shapes = [...this.overlay.shapes.slice(-14), shape];
    this.emitOverlay();
  }

  private pruneExpiredShapes(): void {
    const now = Date.now();
    const before = this.overlay.shapes.length;
    if (before === 0) return;
    this.overlay.shapes = this.overlay.shapes.filter(
      (s) => !s.ttlMs || now - s.createdAt < s.ttlMs
    );
    if (this.overlay.shapes.length !== before) {
      this.emitOverlay();
    }
  }

  private waitIfPaused(signal?: AbortSignal): Promise<void> {
    if (!this.paused) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const wake = () => resolve();
      this.pauseWaiters.push(wake);
      signal?.addEventListener(
        "abort",
        () => {
          this.pauseWaiters = this.pauseWaiters.filter((w) => w !== wake);
          reject(new Error("Aborted"));
        },
        { once: true }
      );
    });
  }

  private setStatus(status: SessionStatus): void {
    this.status = status;
    this.overlay.status = status;
    this.events.emit("status", {
      status: this.status,
      goal: this.currentGoal,
      micActive: this.micActive,
    });
  }

  private emitOverlay(): void {
    this.events.emit("overlay", {
      ...this.overlay,
      cursor: { ...this.overlay.cursor, trail: [...this.overlay.cursor.trail] },
      shapes: [...this.overlay.shapes],
      todos: [...this.overlay.todos],
    });
  }

  private logActivity(entry: Omit<ActivityEntry, "id" | "timestamp">): void {
    const full: ActivityEntry = {
      id: randomUUID().slice(0, 8),
      timestamp: Date.now(),
      ...entry,
    };
    this.activities.push(full);
    if (this.activities.length > 200) {
      this.activities = this.activities.slice(-200);
    }
    this.events.emit("activity", full);
  }

  private describeAction(action: AgentAction): string {
    switch (action.type) {
      case "move":
        return `Move cursor -> (${action.x}, ${action.y})`;
      case "click":
        return `${action.clicks === 2 ? "Double-click" : action.button === "right" ? "Right-click" : "Click"} (${action.x}, ${action.y})${action.reason ? ` — ${action.reason}` : ""}`;
      case "drag":
        return `Drag (${action.fromX}, ${action.fromY}) -> (${action.toX}, ${action.toY})`;
      case "scroll":
        return `Scroll (${action.deltaX ?? 0}, ${action.deltaY})`;
      case "type":
        return `Type "${action.text.slice(0, 36)}"${action.pressEnter ? " + Enter" : ""}`;
      case "key":
        return `Key ${[...(action.modifiers ?? []), action.key].join("+")}`;
      case "open_app":
        return `Open app: ${action.app}`;
      case "wait":
        return `Wait ${action.ms}ms`;
      case "annotate":
        return `Draw ${action.shape}${action.text ? ` "${action.text}"` : ""}`;
      case "clear_annotations":
        return "Clear overlay annotations";
      case "set_todo":
        return `Updated To-Do (${action.items.length} steps)`;
      case "speak":
        return `Speak: "${action.text.slice(0, 60)}"`;
      case "mcp_tool":
        return `MCP ${action.server}.${action.tool}`;
      case "done":
        return `Done: ${action.summary}`;
    }
  }
}
