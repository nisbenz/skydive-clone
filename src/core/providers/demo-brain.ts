import type { ProviderConfig } from "../../shared/types.js";
import type {
  LLMProvider,
  ProviderStepRequest,
  ProviderStepResponse,
} from "./base.js";

/**
 * Offline Demo / Interactive Tour Brain.
 * Lets anyone launch Skyline immediately with zero API keys and watch:
 *  - Corner To-Do step tracking
 *  - Smooth animated Agent Cursor + trail
 *  - On-screen SVG circles, boxes, arrows, spotlights & floating captions
 *  - Batched multi-step actions
 *  - Live Two-Stage Safety Countdown Review Card before an outbound Send action
 */
export class DemoBrainProvider implements LLMProvider {
  readonly id = "demo";

  constructor(public readonly config: ProviderConfig) {}

  async planStep(
    request: ProviderStepRequest,
    signal?: AbortSignal
  ): Promise<ProviderStepResponse> {
    const started = performance.now();
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 140);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          reject(new Error("Aborted"));
        },
        { once: true }
      );
    });

    const goalLower = request.goal.toLowerCase();

    // Teach / Point / Show mode demo
    if (/\b(show|point|highlight|where|teach)\b/.test(goalLower)) {
      return {
        thought: "User asked for visual guidance; drawing spotlight, arrow, and label.",
        caption: "Here is the target area — I highlighted it without clicking.",
        actions: [
          {
            type: "annotate",
            shape: "spotlight",
            x: 340,
            y: 280,
            radius: 58,
            text: "Target control",
            ttlMs: 7000,
          },
          {
            type: "annotate",
            shape: "arrow",
            x: 520,
            y: 420,
            toX: 375,
            toY: 310,
            color: "#38bdf8",
            text: "Click here",
            ttlMs: 7000,
          },
          { type: "move", x: 340, y: 280, reason: "Point cursor to target" },
          { type: "speak", text: "I highlighted the target area on your screen." },
          { type: "done", summary: "Highlighted the requested UI control on screen." },
        ],
        latencyMs: Math.round(performance.now() - started),
      };
    }

    // Multi-step interactive Skydive showcase
    if (request.stepIndex === 0) {
      return {
        thought: "Step 1: Initialize To-Do list, highlight workspace panel, and move agent cursor.",
        caption: "Scanning desktop & highlighting target area…",
        actions: [
          {
            type: "set_todo",
            items: [
              { id: "1", text: "Inspect screen & locate target", status: "active" },
              { id: "2", text: "Draw interactive visual guide", status: "pending" },
              { id: "3", text: "Confirm outbound Send via Safety Gate", status: "pending" },
            ],
          },
          {
            type: "annotate",
            shape: "box",
            x: 180,
            y: 180,
            width: 300,
            height: 160,
            color: "#38bdf8",
            text: "Active Workspace Region",
            ttlMs: 9000,
          },
          { type: "move", x: 330, y: 260, reason: "Move to active workspace" },
          { type: "wait", ms: 250 },
        ],
        latencyMs: Math.round(performance.now() - started),
      };
    }

    if (request.stepIndex === 1) {
      return {
        thought: "Step 2: Draw arrow + circle pointing to Export/Send control and update checklist.",
        caption: "Found the Export & Send action — pointing to it now.",
        actions: [
          {
            type: "set_todo",
            items: [
              { id: "1", text: "Inspect screen & locate target", status: "done" },
              { id: "2", text: "Draw interactive visual guide", status: "active" },
              { id: "3", text: "Confirm outbound Send via Safety Gate", status: "pending" },
            ],
          },
          {
            type: "annotate",
            shape: "circle",
            x: 720,
            y: 340,
            radius: 42,
            color: "#f97316",
            text: "Send Button",
            ttlMs: 8000,
          },
          {
            type: "annotate",
            shape: "arrow",
            x: 520,
            y: 440,
            toX: 685,
            toY: 365,
            color: "#f97316",
            text: "Next step",
            ttlMs: 8000,
          },
          { type: "move", x: 720, y: 340, reason: "Hover over Send button" },
          { type: "wait", ms: 250 },
        ],
        latencyMs: Math.round(performance.now() - started),
      };
    }

    if (request.stepIndex === 2) {
      return {
        thought: "Step 3: Trigger outbound Send click so user sees the 2-Stage Safety Countdown Card.",
        caption: "Pausing for Safety Review before sending…",
        actions: [
          {
            type: "set_todo",
            items: [
              { id: "1", text: "Inspect screen & locate target", status: "done" },
              { id: "2", text: "Draw interactive visual guide", status: "done" },
              { id: "3", text: "Confirm outbound Send via Safety Gate", status: "active" },
            ],
          },
          {
            type: "click",
            x: 720,
            y: 340,
            button: "left",
            clicks: 1,
            reason: "Send message to #design channel",
          },
        ],
        latencyMs: Math.round(performance.now() - started),
      };
    }

    return {
      thought: "Tour completed cleanly.",
      caption: "Tour complete! Connect any LLM in Settings to drive your live desktop.",
      actions: [
        {
          type: "set_todo",
          items: [
            { id: "1", text: "Inspect screen & locate target", status: "done" },
            { id: "2", text: "Draw interactive visual guide", status: "done" },
            { id: "3", text: "Confirm outbound Send via Safety Gate", status: "done" },
          ],
        },
        {
          type: "annotate",
          shape: "label",
          x: 500,
          y: 160,
          text: "Skyline Ready — Plug in any LLM in Settings",
          color: "#22c55e",
          ttlMs: 6000,
        },
        { type: "speak", text: "Skyline demo complete." },
        {
          type: "done",
          summary: `Completed "${request.goal}" in Demo mode (cursor, overlays, to-do tracker, and safety review verified).`,
        },
      ],
      latencyMs: Math.round(performance.now() - started),
    };
  }
}
