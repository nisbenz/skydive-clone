import type { AgentAction, CursorSpeedMode, FrameSnapshot } from "../shared/types.js";

export type ReflexMatch =
  | { kind: "control"; control: "stop" | "pause" | "resume" | "approve" | "cancel"; latencyMs: number }
  | { kind: "speed"; mode: CursorSpeedMode; latencyMs: number }
  | { kind: "actions"; actions: AgentAction[]; summary: string; latencyMs: number }
  | null;

export interface PixelWatchTrigger {
  id: string;
  description: string;
  /** Runs locally the instant the frame fingerprint changes. */
  onChange: AgentAction[];
  oneShot: boolean;
  lastFingerprint?: string;
}

/**
 * Tier 0: Zero-LLM Local Reflex Engine (<5ms dispatch).
 * Handles instant barge-in control ("stop", "pause", "go ahead"), direct
 * offline commands ("scroll down", "open Firefox", "label Hello", "type ..."),
 * and programmatic frame-change triggers without any network round-trip.
 */
export class ReflexEngine {
  private triggers = new Map<string, PixelWatchTrigger>();

  /**
   * Matches instant barge-in commands even from partial streaming voice transcripts.
   */
  matchControlOnly(input: string): ReflexMatch {
    const start = performance.now();
    const text = input.trim().toLowerCase().replace(/[.,!?]+$/g, "");
    if (!text) return null;

    if (/^(stop|halt|abort|cancel|never ?mind|quit|shut down)$/.test(text)) {
      return { kind: "control", control: "stop", latencyMs: performance.now() - start };
    }
    if (/^(pause|wait|hold on|freeze)$/.test(text)) {
      return { kind: "control", control: "pause", latencyMs: performance.now() - start };
    }
    if (/^(resume|continue|go ahead|keep going|unpause)$/.test(text)) {
      return { kind: "control", control: "resume", latencyMs: performance.now() - start };
    }
    if (/^(approve|confirm|yes send|do it|send now)$/.test(text)) {
      return { kind: "control", control: "approve", latencyMs: performance.now() - start };
    }
    if (/^(deny|reject|don't|no)$/.test(text)) {
      return { kind: "control", control: "cancel", latencyMs: performance.now() - start };
    }
    return null;
  }

  /**
   * Matches full local reflexes that require zero LLM round-trips.
   */
  match(input: string): ReflexMatch {
    const start = performance.now();
    const ctrl = this.matchControlOnly(input);
    if (ctrl) return ctrl;

    const raw = input.trim();
    const lower = raw.toLowerCase();

    // Speed switching
    const speedMatch = /^(?:set\s+)?speed\s+(slow|normal|fast|fastest)$/.exec(lower);
    if (speedMatch) {
      const m = speedMatch[1] === "fast" ? "fastest" : (speedMatch[1] as CursorSpeedMode);
      return { kind: "speed", mode: m, latencyMs: performance.now() - start };
    }

    // Clear overlay annotations
    if (/^(clear|clear screen|clear overlay|clear labels|hide labels)$/.test(lower)) {
      return {
        kind: "actions",
        actions: [{ type: "clear_annotations" }],
        summary: "Cleared on-screen annotations",
        latencyMs: performance.now() - start,
      };
    }

    // Direct on-screen label (works offline with zero API key!)
    const labelMatch = /^label\s+(.+)$/i.exec(raw);
    if (labelMatch) {
      const text = labelMatch[1]!.trim();
      return {
        kind: "actions",
        actions: [
          {
            type: "annotate",
            shape: "label",
            x: 500,
            y: 200,
            text,
            color: "#38bdf8",
            ttlMs: 8000,
          },
        ],
        summary: `Placed screen label "${text}"`,
        latencyMs: performance.now() - start,
      };
    }

    // Direct scroll reflex
    const scrollMatch =
      /^scroll\s+(up|down|left|right)(?:\s+(\d+))?$/.exec(lower);
    if (scrollMatch) {
      const dir = scrollMatch[1]!;
      const mag = Number(scrollMatch[2] ?? 420);
      const deltaY = dir === "down" ? mag : dir === "up" ? -mag : 0;
      const deltaX = dir === "right" ? mag : dir === "left" ? -mag : 0;
      return {
        kind: "actions",
        actions: [{ type: "scroll", deltaX, deltaY, reason: `Reflex scroll ${dir}` }],
        summary: `Scrolled ${dir}`,
        latencyMs: performance.now() - start,
      };
    }

    // Direct type reflex
    const typeMatch = /^type\s+(.+)$/i.exec(raw);
    if (typeMatch) {
      const text = typeMatch[1]!;
      return {
        kind: "actions",
        actions: [{ type: "type", text, reason: "Direct reflex type" }],
        summary: `Typed "${text.slice(0, 40)}"`,
        latencyMs: performance.now() - start,
      };
    }

    // Direct open app reflex (supports natural spoken phrases like "open up my browser" or "open brave")
    const openMatch =
      /^(?:please\s+)?(?:open|launch|start)(?:\s+up)?(?:\s+(?:my|the))?\s+([a-zA-Z0-9._-]+)[.!?]*$/i.exec(
        raw
      );
    if (openMatch) {
      const app = openMatch[1]!;
      return {
        kind: "actions",
        actions: [{ type: "open_app", app, reason: `Reflex open ${app}` }],
        summary: `Opened ${app}`,
        latencyMs: performance.now() - start,
      };
    }

    // Direct key press
    const pressMatch = /^press\s+([a-zA-Z0-9+_-]+)$/.exec(lower);
    if (pressMatch) {
      const parts = pressMatch[1]!.split("+").filter(Boolean);
      const key = parts.pop()!;
      return {
        kind: "actions",
        actions: [{ type: "key", key, modifiers: parts, reason: `Reflex key ${pressMatch[1]}` }],
        summary: `Pressed ${pressMatch[1]}`,
        latencyMs: performance.now() - start,
      };
    }

    return null;
  }

  registerTrigger(trigger: PixelWatchTrigger): void {
    this.triggers.set(trigger.id, trigger);
  }

  removeTrigger(id: string): void {
    this.triggers.delete(id);
  }

  clearTriggers(): void {
    this.triggers.clear();
  }

  /**
   * Evaluates live frames against registered sub-50ms local triggers.
   */
  evaluateFrame(frame: FrameSnapshot): Array<{ triggerId: string; actions: AgentAction[] }> {
    const fired: Array<{ triggerId: string; actions: AgentAction[] }> = [];
    for (const [id, trigger] of this.triggers.entries()) {
      if (!trigger.lastFingerprint) {
        trigger.lastFingerprint = frame.fingerprint;
        continue;
      }
      if (trigger.lastFingerprint !== frame.fingerprint) {
        trigger.lastFingerprint = frame.fingerprint;
        fired.push({ triggerId: id, actions: trigger.onChange });
        if (trigger.oneShot) {
          this.triggers.delete(id);
        }
      }
    }
    return fired;
  }
}
