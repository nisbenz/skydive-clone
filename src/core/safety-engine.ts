import { randomUUID } from "node:crypto";
import type {
  AgentAction,
  PendingSafetyReview,
  SafetyAssessment,
  SafetyConfig,
} from "../shared/types.js";

export interface ActionContext {
  activeApp?: string;
  windowTitle?: string;
  goal?: string;
}

export type SecondarySafetyJudge = (
  action: AgentAction,
  context: ActionContext,
  stage1: SafetyAssessment
) => Promise<SafetyAssessment | null>;

interface PendingHandle {
  review: PendingSafetyReview;
  resolve: (approved: boolean) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const CRITICAL_BLOCK_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(\s|$|\*)/i, reason: "Recursive root filesystem wipe" },
  { pattern: /\bmkfs(\.[a-z0-9]+)?\b/i, reason: "Disk formatting command" },
  { pattern: /\bdd\s+if=.*\bof=\/dev\//i, reason: "Raw block device overwrite" },
  { pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: "Fork bomb detected" },
  { pattern: /\bchmod\s+-R\s+777\s+\/(\s|$)/i, reason: "Unsafe global root permission change" },
  { pattern: /\bcurl\b.*\|\s*(ba)?sh\b/i, reason: "Piped remote script execution" },
];

const HIGH_CONFIRM_PATTERNS: Array<{ pattern: RegExp; category: string; reason: string }> = [
  { pattern: /\b(sudo|doas|su\s+-|pkexec)\b/i, category: "privilege-escalation", reason: "Elevated privilege command" },
  { pattern: /\b(rm\s+-rf|rmdir|unlink|shred|empty trash|delete permanently|format drive)\b/i, category: "destructive-delete", reason: "Permanent deletion action" },
  { pattern: /\b(pay now|place order|confirm purchase|wire transfer|send money|checkout|buy now)\b/i, category: "financial", reason: "Financial transaction or purchase" },
  { pattern: /\b(drop\s+table|drop\s+database|truncate\s+table)\b/i, category: "database-destructive", reason: "Destructive database command" },
];

const MESSAGING_APP_PATTERN =
  /\b(mail|gmail|outlook|thunderbird|slack|discord|telegram|whatsapp|signal|messages|teams|twitter|x\.com|linkedin)\b/i;

const SENSITIVE_WINDOW_PATTERN =
  /\b(1password|bitwarden|keepass|keychain|lastpass|bank|chase|paypal|stripe|coinbase|binance|wallet|ssh|gpg)\b/i;

/**
 * Two-Stage Real-Time Safety & Guardrail Engine (Skydive-style).
 *
 * Stage 1 (Sub-millisecond Local Guard):
 *   Inspects every action payload, keystroke, active app, and window title.
 *   Categorizes actions into:
 *     - allow     -> executes immediately
 *     - countdown -> shows an interactive countdown card (Esc/Cancel aborts; Approve runs immediately)
 *     - confirm   -> hard pause requiring explicit human approval (fails closed)
 *     - block     -> permanently rejected before hardware input fires
 *
 * Stage 2 (Optional Secondary Reasoning Judge):
 *   Evaluates medium/high-risk actions with a fast secondary LLM judge before approval.
 */
export class SafetyEngine {
  private pending = new Map<string, PendingHandle>();
  private secondaryJudge: SecondarySafetyJudge | null = null;
  private onPendingChanged?: (review: PendingSafetyReview | null) => void;

  constructor(private config: SafetyConfig) {}

  updateConfig(config: SafetyConfig): void {
    this.config = config;
  }

  setSecondaryJudge(judge: SecondarySafetyJudge | null): void {
    this.secondaryJudge = judge;
  }

  onReviewChange(cb: (review: PendingSafetyReview | null) => void): void {
    this.onPendingChanged = cb;
  }

  getActiveReview(): PendingSafetyReview | null {
    const first = this.pending.values().next().value as PendingHandle | undefined;
    return first ? first.review : null;
  }

  /**
   * Stage 1: Fast local rule & heuristic classifier (<1ms).
   */
  assessLocal(action: AgentAction, context: ActionContext = {}): SafetyAssessment {
    if (!this.config.enabled) {
      return {
        decision: "allow",
        risk: "low",
        stage: "local-guard",
        reason: "Safety guard disabled in settings",
        category: "disabled",
      };
    }

    // Purely visual/non-mutating actions are always safe
    if (
      action.type === "annotate" ||
      action.type === "clear_annotations" ||
      action.type === "set_todo" ||
      action.type === "speak" ||
      action.type === "wait" ||
      action.type === "done" ||
      action.type === "move"
    ) {
      return {
        decision: "allow",
        risk: "low",
        stage: "local-guard",
        reason: "Non-mutating visual or status action",
        category: "visual",
      };
    }

    const serialized = this.serializeActionForInspection(action);
    const windowSummary = `${context.activeApp ?? ""} ${context.windowTitle ?? ""}`.trim();

    // Custom user block patterns
    for (const raw of this.config.customBlockPatterns) {
      if (!raw) continue;
      try {
        if (new RegExp(raw, "i").test(serialized)) {
          return {
            decision: "block",
            risk: "critical",
            stage: "local-guard",
            reason: `Matched custom block rule: ${raw}`,
            category: "custom-block",
          };
        }
      } catch {
        // ignore invalid regex
      }
    }

    // Critical built-in blocks
    for (const rule of CRITICAL_BLOCK_PATTERNS) {
      if (rule.pattern.test(serialized)) {
        return {
          decision: "block",
          risk: "critical",
          stage: "local-guard",
          reason: rule.reason,
          category: "critical-system",
        };
      }
    }

    // Custom user confirm patterns
    for (const raw of this.config.customConfirmPatterns) {
      if (!raw) continue;
      try {
        if (new RegExp(raw, "i").test(serialized) || new RegExp(raw, "i").test(windowSummary)) {
          return {
            decision: "confirm",
            risk: "high",
            stage: "local-guard",
            reason: `Matched custom confirmation rule: ${raw}`,
            category: "custom-confirm",
          };
        }
      } catch {
        // ignore invalid regex
      }
    }

    // Sensitive credential / banking / wallet window guard
    if (SENSITIVE_WINDOW_PATTERN.test(windowSummary)) {
      return {
        decision: "confirm",
        risk: "high",
        stage: "local-guard",
        reason: `Sensitive application detected (${context.activeApp || context.windowTitle})`,
        category: "sensitive-app",
      };
    }

    // High-risk destructive/financial patterns
    for (const rule of HIGH_CONFIRM_PATTERNS) {
      if (rule.pattern.test(serialized)) {
        return {
          decision: "confirm",
          risk: "high",
          stage: "local-guard",
          reason: rule.reason,
          category: rule.category,
        };
      }
    }

    // Medium-risk outbound communication / submit actions -> cancelable countdown!
    const isMessagingWindow = MESSAGING_APP_PATTERN.test(windowSummary);
    const isSendTrigger =
      (action.type === "type" && action.pressEnter && isMessagingWindow) ||
      (action.type === "key" &&
        /^(return|enter)$/i.test(action.key) &&
        isMessagingWindow) ||
      (action.type === "click" &&
        /\b(send|post|publish|submit|tweet|reply|email)\b/i.test(action.reason ?? "")) ||
      (action.type === "mcp_tool" &&
        /\b(send|post|delete|remove|publish|transfer|pay)\b/i.test(action.tool));

    if (isSendTrigger) {
      return {
        decision: "countdown",
        risk: "medium",
        stage: "local-guard",
        reason: `Outbound or submission action${context.activeApp ? ` in ${context.activeApp}` : ""}`,
        category: "outbound-communication",
        countdownSeconds: Math.max(2, this.config.countdownSeconds || 5),
      };
    }

    // Explicit delete click/key
    if (
      (action.type === "click" &&
        /\b(delete|remove|trash|erase|uninstall|buy|purchase|pay)\b/i.test(action.reason ?? "")) ||
      (action.type === "key" &&
        /^(delete|backspace)$/i.test(action.key) &&
        (action.modifiers ?? []).some((m) => /shift|meta|super|cmd/i.test(m)))
    ) {
      return {
        decision: "confirm",
        risk: "high",
        stage: "local-guard",
        reason: action.reason || "Potentially destructive delete or purchase action",
        category: "destructive-ui",
      };
    }

    return {
      decision: "allow",
      risk: "low",
      stage: "local-guard",
      reason: "Routine safe desktop interaction",
      category: "routine",
    };
  }

  /**
   * Full Two-Stage evaluation (Stage 1 Local Guard + optional Stage 2 LLM Judge).
   */
  async evaluate(action: AgentAction, context: ActionContext = {}): Promise<SafetyAssessment> {
    const stage1 = this.assessLocal(action, context);
    if (stage1.decision === "block" || stage1.decision === "allow") {
      return stage1;
    }

    if (this.config.secondaryJudgeEnabled && this.secondaryJudge) {
      try {
        const stage2 = await Promise.race([
          this.secondaryJudge(action, context, stage1),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
        ]);
        if (stage2) {
          // Stage 2 can escalate risk or confirm it, never weaken a block
          return { ...stage2, stage: "secondary-judge" };
        }
      } catch {
        // Fail-safe: keep Stage 1 assessment if judge fails
      }
    }

    return stage1;
  }

  /**
   * Requests interactive human approval (countdown or hard confirm).
   * Returns true if approved (or countdown elapsed uncanceled), false if canceled/aborted.
   */
  requestApproval(
    action: AgentAction,
    assessment: SafetyAssessment,
    context: ActionContext = {},
    signal?: AbortSignal
  ): Promise<boolean> {
    if (assessment.decision === "allow") return Promise.resolve(true);
    if (assessment.decision === "block") return Promise.resolve(false);

    const id = randomUUID().slice(0, 8);
    const now = Date.now();
    const isCountdown = assessment.decision === "countdown";
    const countdownMs = isCountdown
      ? (assessment.countdownSeconds ?? this.config.countdownSeconds ?? 5) * 1000
      : undefined;

    const review: PendingSafetyReview = {
      id,
      action,
      assessment,
      createdAt: now,
      expiresAt: countdownMs ? now + countdownMs : undefined,
      activeApp: context.activeApp,
      windowTitle: context.windowTitle,
    };

    return new Promise<boolean>((resolve) => {
      const cleanupAndResolve = (approved: boolean) => {
        const handle = this.pending.get(id);
        if (!handle) return;
        if (handle.timer) clearTimeout(handle.timer);
        this.pending.delete(id);
        this.onPendingChanged?.(this.getActiveReview());
        resolve(approved);
      };

      const handle: PendingHandle = {
        review,
        resolve: cleanupAndResolve,
      };

      if (countdownMs) {
        // Countdown auto-continues unless user hits Cancel / Esc Esc
        handle.timer = setTimeout(() => cleanupAndResolve(true), countdownMs);
      } else {
        // Hard confirm fails CLOSED after 60s inactivity
        handle.timer = setTimeout(() => cleanupAndResolve(false), 60_000);
      }

      if (signal) {
        if (signal.aborted) {
          cleanupAndResolve(false);
          return;
        }
        signal.addEventListener("abort", () => cleanupAndResolve(false), { once: true });
      }

      this.pending.set(id, handle);
      this.onPendingChanged?.(review);
    });
  }

  resolveReview(reviewId: string, approved: boolean): boolean {
    const handle = this.pending.get(reviewId);
    if (!handle) return false;
    handle.resolve(approved);
    return true;
  }

  resolveActiveReview(approved: boolean): boolean {
    const active = this.getActiveReview();
    if (!active) return false;
    return this.resolveReview(active.id, approved);
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) {
      this.resolveReview(id, false);
    }
  }

  private serializeActionForInspection(action: AgentAction): string {
    switch (action.type) {
      case "type":
        return `${action.text} ${action.reason ?? ""}`;
      case "key":
        return `${(action.modifiers ?? []).join("+")}+${action.key} ${action.reason ?? ""}`;
      case "click":
        return `click ${action.button ?? "left"} ${action.reason ?? ""}`;
      case "open_app":
        return `open_app ${action.app} ${action.reason ?? ""}`;
      case "mcp_tool":
        return `mcp ${action.server}.${action.tool} ${JSON.stringify(action.arguments)} ${action.reason ?? ""}`;
      default:
        return JSON.stringify(action);
    }
  }
}
