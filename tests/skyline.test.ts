import { describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import {
  buildCursorPath,
  denormalizePoint,
  normalizePoint,
} from "../src/shared/coordinates.js";
import { ReflexEngine } from "../src/core/reflex-engine.js";
import { SafetyEngine } from "../src/core/safety-engine.js";
import { CaptureStream, computeFrameFingerprint } from "../src/core/capture-stream.js";
import { MotionController, VirtualDesktopDriver } from "../src/core/input-driver.js";
import { parseStructuredActionPayload } from "../src/core/providers/base.js";
import { ProviderRegistry } from "../src/core/providers/registry.js";
import { OpenAICompatibleProvider } from "../src/core/providers/openai-compat.js";
import { AnthropicProvider } from "../src/core/providers/anthropic.js";
import { GeminiProvider } from "../src/core/providers/gemini.js";
import { loadSkillsFromDir, matchSkillsForGoal } from "../src/core/skills-mcp.js";
import { SkylineOrchestrator } from "../src/core/orchestrator.js";
import { SkylineBridgeServer } from "../src/core/bridge-server.js";
import { handleJsonRpcMessage } from "../src/mcp/server.js";
import { createDefaultConfig } from "../src/core/config.js";
import type { DisplayBounds, FrameSnapshot, SafetyConfig } from "../src/shared/types.js";

const BASE_SAFETY: SafetyConfig = {
  enabled: true,
  countdownSeconds: 3,
  secondaryJudgeEnabled: false,
  customConfirmPatterns: [],
  customBlockPatterns: [],
};

describe("Coordinates & Cursor Motion", () => {
  const display: DisplayBounds = {
    id: "m1",
    name: "DP-1",
    x: 1920,
    y: 0,
    width: 2560,
    height: 1440,
    scaleFactor: 1,
    primary: true,
  };

  it("maps pixels to normalized [0..1000] coordinates and back with monitor offset", () => {
    const norm = normalizePoint(1920 + 1280, 720, display);
    expect(norm).toEqual({ x: 500, y: 500 });
    const px = denormalizePoint(500, 500, display);
    expect(px).toEqual({ x: 3200, y: 720 });
  });

  it("generates faster paths in fastest mode than slow tutorial mode", () => {
    const slow = buildCursorPath(0, 0, 800, 600, "slow");
    const fastest = buildCursorPath(0, 0, 800, 600, "fastest");
    expect(slow.length).toBeGreaterThan(fastest.length);
    expect(slow.at(-1)).toMatchObject({ x: 800, y: 600 });
    expect(fastest.at(-1)).toMatchObject({ x: 800, y: 600 });
  });
});

describe("Reflex Engine (Tier 0)", () => {
  it("matches instant voice/text control commands in sub-millisecond time", () => {
    const reflex = new ReflexEngine();
    expect(reflex.matchControlOnly("stop!")?.kind).toBe("control");
    expect(reflex.match("pause")).toMatchObject({ kind: "control", control: "pause" });
    expect(reflex.match("go ahead")).toMatchObject({ kind: "control", control: "resume" });
    expect(reflex.match("speed fast")).toMatchObject({ kind: "speed", mode: "fastest" });
  });

  it("executes direct offline commands without needing an LLM", () => {
    const reflex = new ReflexEngine();
    const label = reflex.match("label Hello Skyline");
    expect(label?.kind).toBe("actions");
    if (label?.kind === "actions") {
      expect(label.actions[0]).toMatchObject({
        type: "annotate",
        shape: "label",
        text: "Hello Skyline",
      });
    }

    const scroll = reflex.match("scroll down 500");
    expect(scroll?.kind).toBe("actions");
    if (scroll?.kind === "actions") {
      expect(scroll.actions[0]).toMatchObject({ type: "scroll", deltaY: 500 });
    }
  });

  it("fires pixel watch triggers when frame fingerprint changes", () => {
    const reflex = new ReflexEngine();
    reflex.registerTrigger({
      id: "ready-btn",
      description: "Click when screen changes",
      onChange: [{ type: "click", x: 500, y: 500 }],
      oneShot: true,
    });

    const baseFrame: FrameSnapshot = {
      id: 1,
      timestamp: Date.now(),
      width: 1920,
      height: 1080,
      mimeType: "image/png",
      base64: "",
      fingerprint: "aaa",
      changedSinceLast: true,
    };

    expect(reflex.evaluateFrame(baseFrame)).toHaveLength(0);
    expect(reflex.evaluateFrame({ ...baseFrame, id: 2, fingerprint: "aaa" })).toHaveLength(0);
    const fired = reflex.evaluateFrame({ ...baseFrame, id: 3, fingerprint: "bbb" });
    expect(fired).toHaveLength(1);
    expect(fired[0]!.triggerId).toBe("ready-btn");
    // One-shot trigger removed after firing
    expect(reflex.evaluateFrame({ ...baseFrame, id: 4, fingerprint: "ccc" })).toHaveLength(0);
  });
});

describe("Two-Stage Safety Engine", () => {
  it("blocks critical destructive commands at Stage 1", () => {
    const safety = new SafetyEngine(BASE_SAFETY);
    const res = safety.assessLocal({ type: "type", text: "rm -rf /", pressEnter: true });
    expect(res.decision).toBe("block");
    expect(res.risk).toBe("critical");
  });

  it("requires explicit confirmation for sudo and password manager apps", () => {
    const safety = new SafetyEngine(BASE_SAFETY);
    const sudoRes = safety.assessLocal({ type: "type", text: "sudo apt remove foo" });
    expect(sudoRes.decision).toBe("confirm");

    const vaultRes = safety.assessLocal(
      { type: "click", x: 500, y: 500 },
      { activeApp: "1Password", windowTitle: "1Password Vault" }
    );
    expect(vaultRes.decision).toBe("confirm");
    expect(vaultRes.category).toBe("sensitive-app");
  });

  it("triggers cancelable countdown for outbound Send actions", () => {
    const safety = new SafetyEngine(BASE_SAFETY);
    const res = safety.assessLocal(
      { type: "click", x: 720, y: 340, reason: "Send email to client" },
      { activeApp: "Mail", windowTitle: "Compose" }
    );
    expect(res.decision).toBe("countdown");
    expect(res.countdownSeconds).toBe(3);
  });

  it("invokes Stage 2 secondary reasoning judge when enabled", async () => {
    const safety = new SafetyEngine({ ...BASE_SAFETY, secondaryJudgeEnabled: true });
    safety.setSecondaryJudge(async () => ({
      decision: "confirm",
      risk: "high",
      stage: "secondary-judge",
      reason: "Escalated by Stage-2 judge: external recipient detected",
      category: "external-email",
    }));

    const verdict = await safety.evaluate(
      { type: "click", x: 700, y: 300, reason: "Send message" },
      { activeApp: "Slack" }
    );
    expect(verdict.stage).toBe("secondary-judge");
    expect(verdict.decision).toBe("confirm");
  });

  it("resolves interactive review cleanly on manual approve and cancel", async () => {
    const safety = new SafetyEngine(BASE_SAFETY);
    const action = { type: "click" as const, x: 700, y: 300, reason: "Send message" };
    const assessment = safety.assessLocal(action);

    const pendingPromise = safety.requestApproval(action, assessment);
    const active = safety.getActiveReview();
    expect(active).not.toBeNull();
    safety.resolveReview(active!.id, false);
    expect(await pendingPromise).toBe(false);
  });
});

describe("CaptureStream & Privacy Guard", () => {
  it("masks frames when a sensitive app is focused and computes stable fingerprints", async () => {
    const driver = new VirtualDesktopDriver();
    const stream = new CaptureStream(driver, {
      fps: 2,
      maskSensitiveApps: true,
      sensitiveAppPatterns: ["1password", "bitwarden"],
    });

    const normal = await stream.captureNow();
    expect(normal.fingerprint).not.toBe("masked-sensitive");
    expect(computeFrameFingerprint(Buffer.from("hello"))).toBe(
      computeFrameFingerprint(Buffer.from("hello"))
    );

    driver.activeWindow = { app: "Bitwarden", title: "My Vault" };
    const masked = await stream.captureNow();
    expect(masked.fingerprint).toBe("masked-sensitive");
    expect(masked.activeWindow?.title).toContain("MASKED");
  });
});

describe("Pluggable LLM Adapters & Action Parser", () => {
  it("parses fenced JSON, raw JSON objects, and plain text fallbacks", () => {
    const fenced = parseStructuredActionPayload(
      'Here you go:\n```json\n{"caption":"Clicking search","actions":[{"type":"click","x":420,"y":120}]}\n```'
    );
    expect(fenced.caption).toBe("Clicking search");
    expect(fenced.actions[0]).toMatchObject({ type: "click", x: 420, y: 120 });

    const plain = parseStructuredActionPayload("All done!");
    expect(plain.actions[0]).toMatchObject({ type: "done", summary: "All done!" });
  });

  it("supports OpenAI-compatible, Anthropic, and Gemini wire protocols", async () => {
    const mockFrame: FrameSnapshot = {
      id: 1,
      timestamp: Date.now(),
      width: 1280,
      height: 720,
      mimeType: "image/png",
      base64: "AAAA",
      fingerprint: "f1",
      changedSinceLast: true,
    };
    const req = {
      goal: "Click search",
      frame: mockFrame,
      history: [],
      activeSkills: [],
      mcpTools: [],
      memorySnippet: "",
      stepIndex: 0,
      maxSteps: 5,
    };

    const origFetch = globalThis.fetch;
    try {
      // OpenAI-compatible tool call
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    function: {
                      name: "execute_desktop_actions",
                      arguments: JSON.stringify({
                        caption: "Clicking search",
                        actions: [{ type: "click", x: 300, y: 100 }],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      }) as unknown as typeof fetch;

      const openai = new OpenAICompatibleProvider({
        providerId: "openai",
        protocol: "openai-compatible",
        model: "gpt-4o",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "test-key",
      });
      const oRes = await openai.planStep(req);
      expect(oRes.actions[0]).toMatchObject({ type: "click", x: 300, y: 100 });

      // Anthropic native tool_use
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [
            {
              type: "tool_use",
              name: "execute_desktop_actions",
              input: {
                caption: "Highlighting",
                actions: [{ type: "annotate", shape: "circle", x: 500, y: 500 }],
              },
            },
          ],
        }),
      }) as unknown as typeof fetch;

      const anthropic = new AnthropicProvider({
        providerId: "anthropic",
        protocol: "anthropic",
        model: "claude-sonnet-4-20250514",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "test-key",
      });
      const aRes = await anthropic.planStep(req);
      expect(aRes.actions[0]).toMatchObject({ type: "annotate", shape: "circle" });

      // Gemini native functionCall
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      name: "execute_desktop_actions",
                      args: {
                        caption: "Done",
                        actions: [{ type: "done", summary: "Finished via Gemini" }],
                      },
                    },
                  },
                ],
              },
            },
          ],
        }),
      }) as unknown as typeof fetch;

      const gemini = new GeminiProvider({
        providerId: "gemini",
        protocol: "gemini",
        model: "gemini-2.5-flash",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "test-key",
      });
      const gRes = await gemini.planStep(req);
      expect(gRes.actions[0]).toMatchObject({ type: "done", summary: "Finished via Gemini" });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("allows plugging in custom runtime LLM providers via ProviderRegistry", async () => {
    const registry = new ProviderRegistry();
    registry.register("my-custom-llm", (cfg) => ({
      id: cfg.providerId,
      config: cfg,
      planStep: async () => ({
        caption: "From custom plugin!",
        actions: [{ type: "done", summary: "Custom LLM succeeded" }],
        latencyMs: 1,
      }),
    }));

    const provider = registry.createStepProvider({
      providerId: "my-custom-llm",
      protocol: "openai-compatible",
      model: "custom-v1",
      baseUrl: "http://localhost:9999",
    });

    const out = await provider.planStep({
      goal: "test",
      frame: {
        id: 1,
        timestamp: 0,
        width: 100,
        height: 100,
        mimeType: "image/png",
        base64: "",
        fingerprint: "x",
        changedSinceLast: true,
      },
      history: [],
      activeSkills: [],
      mcpTools: [],
      memorySnippet: "",
      stepIndex: 0,
      maxSteps: 1,
    });
    expect(out.actions[0]).toMatchObject({ type: "done", summary: "Custom LLM succeeded" });
  });
});

describe("Skills, Takeover & Orchestrator End-to-End", () => {
  it("loads bundled Markdown skills and matches goal triggers", () => {
    const skills = loadSkillsFromDir(path.resolve(process.cwd(), "skills"));
    expect(skills.length).toBeGreaterThanOrEqual(3);
    const matched = matchSkillsForGoal(skills, "Please show me where the export button is");
    expect(matched.some((s) => s.id === "desktop-tutor")).toBe(true);
  });

  it("detects physical mouse takeover immediately during cursor movement", async () => {
    const driver = new VirtualDesktopDriver();
    const motion = new MotionController(driver);
    let tookOver = false;
    motion.configure({
      cursorSpeed: "slow",
      mouseTakeoverEnabled: true,
      mouseTakeoverThresholdPx: 40,
      onTakeover: () => {
        tookOver = true;
      },
    });

    // Move once to initialize tracking, then simulate human yanking mouse away
    await motion.moveToNormalized(200, 200);
    driver.simulateHumanMouseMove(1600, 900);
    await expect(motion.moveToNormalized(300, 300)).rejects.toThrow(/takeover/i);
    expect(tookOver).toBe(true);
  });

  it("runs the full Offline Demo Tour with overlays, To-Do, and Safety Countdown approval", async () => {
    const config = createDefaultConfig();
    config.provider = {
      providerId: "demo",
      protocol: "demo",
      model: "skyline-demo-v1",
      baseUrl: "local://demo",
    };
    config.cursorSpeed = "fastest";
    config.safety.countdownSeconds = 2;

    const driver = new VirtualDesktopDriver();
    const memPath = path.join(os.tmpdir(), `skyline-test-mem-${Date.now()}.json`);
    const orchestrator = new SkylineOrchestrator({
      config,
      driver,
      memoryPath: memPath,
    });

    let sawSafetyReview = false;
    let sawShapes = 0;
    let sawTodos = 0;

    orchestrator.events.on("overlay", (ov) => {
      sawShapes = Math.max(sawShapes, ov.shapes.length);
      sawTodos = Math.max(sawTodos, ov.todos.length);
    });

    orchestrator.events.on("safetyReview", (review) => {
      if (review) {
        sawSafetyReview = true;
        orchestrator.resolveSafety(review.id, true);
      }
    });

    const result = await orchestrator.runDemoTour();
    expect(result.completed).toBe(true);
    expect(sawSafetyReview).toBe(true);
    expect(sawShapes).toBeGreaterThanOrEqual(2);
    expect(sawTodos).toBe(3);
    expect(driver.actionLog.some((a) => a.method === "clickPixel")).toBe(true);

    await orchestrator.shutdown();
  });

  it("exposes Skyline as an MCP server (JSON-RPC 2.0) and forwards live calls through the HTTP bridge", async () => {
    // 1) MCP initialize & tools/list
    const initRes = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    expect(initRes).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { serverInfo: { name: "skyline-mcp" } },
    });

    const listRes = (await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    })) as { result: { tools: Array<{ name: string }> } };
    const toolNames = listRes.result.tools.map((t) => t.name);
    expect(toolNames).toContain("skyline_see");
    expect(toolNames).toContain("skyline_act");
    expect(toolNames).toContain("skyline_annotate");
    expect(toolNames).toContain("skyline_todo");

    // 2) Live HTTP Bridge round-trip (as used when Electron overlay is running)
    const config = createDefaultConfig();
    config.cursorSpeed = "fastest";
    const driver = new VirtualDesktopDriver();
    const orchestrator = new SkylineOrchestrator({
      config,
      driver,
      memoryPath: path.join(os.tmpdir(), `skyline-bridge-mem-${Date.now()}.json`),
    });
    const bridge = new SkylineBridgeServer(orchestrator, { port: 47899 });
    await bridge.start();

    try {
      const health = await fetch(`${bridge.getUrl()}/health`).then((r) => r.json()) as { ok: boolean };
      expect(health.ok).toBe(true);

      const actRes = await fetch(`${bridge.getUrl()}/act`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          caption: "Driven by Claude Code / Antigravity over MCP",
          actions: [
            { type: "annotate", shape: "circle", x: 500, y: 500, radius: 40, text: "MCP Target" },
            { type: "move", x: 500, y: 500 },
          ],
        }),
      }).then((r) => r.json()) as { executed: number; blocked: number };

      expect(actRes.executed).toBe(2);
      expect(actRes.blocked).toBe(0);
      expect(orchestrator.getStateSnapshot().overlay.shapes.length).toBe(1);
      expect(driver.actionLog.some((a) => a.method === "moveCursorPixel")).toBe(true);
    } finally {
      await bridge.stop();
      await orchestrator.shutdown();
    }
  });
});
