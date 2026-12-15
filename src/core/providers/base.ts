import type {
  AgentAction,
  FrameSnapshot,
  ProviderConfig,
  SkillDefinition,
} from "../../shared/types.js";
import type { McpToolDescriptor } from "../skills-mcp.js";

export interface ConversationStep {
  role: "user" | "assistant" | "tool";
  text: string;
}

export interface ProviderStepRequest {
  goal: string;
  frame: FrameSnapshot;
  history: ConversationStep[];
  activeSkills: SkillDefinition[];
  mcpTools: McpToolDescriptor[];
  memorySnippet: string;
  stepIndex: number;
  maxSteps: number;
}

export interface ProviderStepResponse {
  thought?: string;
  caption?: string;
  actions: AgentAction[];
  rawText?: string;
  latencyMs: number;
}

export interface LLMProvider {
  readonly id: string;
  readonly config: ProviderConfig;
  planStep(
    request: ProviderStepRequest,
    signal?: AbortSignal
  ): Promise<ProviderStepResponse>;
}

export interface RealtimeCallbacks {
  onConnected?: () => void;
  onDisconnected?: (reason?: string) => void;
  onTranscript?: (role: "user" | "assistant", text: string) => void;
  onAudioChunk?: (base64Pcm: string, mimeType: string) => void;
  onActions?: (actions: AgentAction[], callId?: string) => void;
  onError?: (err: Error) => void;
}

export interface RealtimeLiveProvider {
  readonly id: string;
  readonly config: ProviderConfig;
  isConnected(): boolean;
  connect(systemPrompt: string, callbacks: RealtimeCallbacks): Promise<void>;
  sendFrame(frame: FrameSnapshot): void;
  sendAudioPcm16(base64Pcm16: string): void;
  sendText(text: string): void;
  sendToolResult(callId: string, result: Record<string, unknown>): void;
  interrupt(): void;
  disconnect(): void;
}

export function buildSystemPrompt(opts: {
  activeSkills: SkillDefinition[];
  mcpTools: McpToolDescriptor[];
  memorySnippet: string;
}): string {
  const skillBlock =
    opts.activeSkills.length > 0
      ? `\n\nActive Skills:\n${opts.activeSkills
          .map((s) => `### ${s.name}\n${s.instructions}`)
          .join("\n\n")}`
      : "";

  const mcpBlock =
    opts.mcpTools.length > 0
      ? `\n\nConnected MCP Tools (invoke via {"type":"mcp_tool","server":"...","tool":"...","arguments":{...}}):\n${opts.mcpTools
          .map((t) => `- ${t.server}.${t.name}: ${t.description}`)
          .join("\n")}`
      : "";

  const memoryBlock = opts.memorySnippet
    ? `\n\nMemory Context:\n${opts.memorySnippet}`
    : "";

  return `You are Skyline, a real-time desktop computer-use agent inspired by OpenAI Skydive.
You receive a continuous view of the user's screen and execute fast, batched actions while showing your work via on-screen overlays.

COORDINATE SYSTEM:
- All coordinates (x, y, width, height, radius) are normalized integers in [0, 1000].
- (0, 0) is top-left of the active display; (1000, 1000) is bottom-right.

BATCHING & SPEED:
- Return 1 to 5 independent sequential actions per turn (e.g. annotate -> click -> type) to minimize latency.
- If the user asks you to "show", "point to", or "teach" something, use "annotate" (circle, box, arrow, label, spotlight) instead of clicking!
- For multi-step goals, emit a "set_todo" action on your first turn and update it as steps finish.
- Always include a short, clear "caption" describing what you're doing right now.
- When the goal is complete, emit {"type":"done","summary":"..."}.

SAFETY:
- Never attempt destructive OS wipes or exfiltrate secrets.
- For sending messages/emails, deleting files, or purchases, ALWAYS set a clear "reason" field on the click/key/type action so the two-stage safety guard can present a clear review card to the user.

RESPONSE FORMAT:
Call the "execute_desktop_actions" tool (or respond with pure JSON matching this schema):
{
  "thought": "brief reasoning",
  "caption": "short on-screen caption next to cursor",
  "actions": [
    { "type": "annotate", "shape": "circle"|"box"|"arrow"|"label"|"spotlight", "x": 500, "y": 300, "radius": 36, "text": "Target", "color": "#38bdf8", "ttlMs": 4000 },
    { "type": "click", "x": 500, "y": 300, "button": "left", "clicks": 1, "reason": "Click Search bar" },
    { "type": "type", "text": "hello", "pressEnter": true, "reason": "Type query" },
    { "type": "key", "key": "l", "modifiers": ["Control"], "reason": "Focus URL bar" },
    { "type": "scroll", "deltaY": 400, "reason": "Scroll down" },
    { "type": "drag", "fromX": 100, "fromY": 100, "toX": 400, "toY": 400 },
    { "type": "open_app", "app": "firefox", "reason": "Launch browser" },
    { "type": "set_todo", "items": [{"id":"1","text":"Step 1","status":"done"},{"id":"2","text":"Step 2","status":"active"}] },
    { "type": "speak", "text": "Short spoken update" },
    { "type": "clear_annotations" },
    { "type": "wait", "ms": 500 },
    { "type": "done", "summary": "Completed task" }
  ]
}${skillBlock}${mcpBlock}${memoryBlock}`;
}

export const DESKTOP_ACTIONS_TOOL_SCHEMA = {
  name: "execute_desktop_actions",
  description:
    "Execute a batch of normalized (0..1000) desktop UI actions, on-screen visual annotations, speech, or MCP tools.",
  parameters: {
    type: "object",
    properties: {
      thought: { type: "string", description: "Brief internal reasoning for this step." },
      caption: { type: "string", description: "Short live caption shown next to the agent cursor." },
      actions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            type: {
              type: "string",
              enum: [
                "move",
                "click",
                "drag",
                "scroll",
                "type",
                "key",
                "open_app",
                "wait",
                "annotate",
                "clear_annotations",
                "set_todo",
                "speak",
                "mcp_tool",
                "done",
              ],
            },
            x: { type: "number" },
            y: { type: "number" },
            fromX: { type: "number" },
            fromY: { type: "number" },
            toX: { type: "number" },
            toY: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
            radius: { type: "number" },
            button: { type: "string", enum: ["left", "right", "middle"] },
            clicks: { type: "number" },
            deltaX: { type: "number" },
            deltaY: { type: "number" },
            text: { type: "string" },
            pressEnter: { type: "boolean" },
            key: { type: "string" },
            modifiers: { type: "array", items: { type: "string" } },
            app: { type: "string" },
            ms: { type: "number" },
            shape: { type: "string", enum: ["circle", "box", "arrow", "label", "spotlight"] },
            color: { type: "string" },
            ttlMs: { type: "number" },
            summary: { type: "string" },
            reason: { type: "string" },
            server: { type: "string" },
            tool: { type: "string" },
            arguments: { type: "object" },
            items: { type: "array", items: { type: "object" } },
          },
          required: ["type"],
        },
      },
    },
    required: ["actions"],
  },
} as const;

/**
 * Extracts structured actions from either native tool call JSON or raw model text
 * (supporting fenced ```json blocks and bare JSON objects from local VLMs).
 */
export function parseStructuredActionPayload(raw: unknown): {
  thought?: string;
  caption?: string;
  actions: AgentAction[];
} {
  let obj: Record<string, unknown> | null = null;

  if (typeof raw === "object" && raw !== null) {
    obj = raw as Record<string, unknown>;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed;

    try {
      obj = JSON.parse(candidate) as Record<string, unknown>;
    } catch {
      const start = candidate.indexOf("{");
      const end = candidate.lastIndexOf("}");
      if (start !== -1 && end > start) {
        try {
          obj = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
        } catch {
          obj = null;
        }
      }
    }

    if (!obj) {
      // Fallback: treat plain text response as a caption + done summary
      return {
        caption: trimmed.slice(0, 120),
        actions: [{ type: "done", summary: trimmed || "Done" }],
      };
    }
  }

  if (!obj) {
    return { actions: [] };
  }

  // Handle single action object returned directly without wrapper
  if (typeof obj["type"] === "string" && !Array.isArray(obj["actions"])) {
    const validated = sanitizeAction(obj);
    return {
      thought: typeof obj["thought"] === "string" ? obj["thought"] : undefined,
      caption: typeof obj["caption"] === "string" ? obj["caption"] : undefined,
      actions: validated ? [validated] : [],
    };
  }

  const rawActions = Array.isArray(obj["actions"]) ? obj["actions"] : [];
  const actions: AgentAction[] = [];
  for (const item of rawActions) {
    if (typeof item === "object" && item !== null) {
      const sanitized = sanitizeAction(item as Record<string, unknown>);
      if (sanitized) actions.push(sanitized);
    }
  }

  return {
    thought: typeof obj["thought"] === "string" ? obj["thought"] : undefined,
    caption: typeof obj["caption"] === "string" ? obj["caption"] : undefined,
    actions,
  };
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function sanitizeAction(raw: Record<string, unknown>): AgentAction | null {
  const type = String(raw["type"] ?? "").trim();
  const reason = typeof raw["reason"] === "string" ? raw["reason"] : undefined;

  switch (type) {
    case "move":
      return { type: "move", x: num(raw["x"], 500), y: num(raw["y"], 500), reason };
    case "click":
      return {
        type: "click",
        x: num(raw["x"], 500),
        y: num(raw["y"], 500),
        button:
          raw["button"] === "right" || raw["button"] === "middle"
            ? raw["button"]
            : "left",
        clicks: raw["clicks"] === 2 ? 2 : raw["clicks"] === 3 ? 3 : 1,
        reason,
      };
    case "drag":
      return {
        type: "drag",
        fromX: num(raw["fromX"], 500),
        fromY: num(raw["fromY"], 500),
        toX: num(raw["toX"], 500),
        toY: num(raw["toY"], 500),
        reason,
      };
    case "scroll":
      return {
        type: "scroll",
        x: raw["x"] !== undefined ? num(raw["x"]) : undefined,
        y: raw["y"] !== undefined ? num(raw["y"]) : undefined,
        deltaX: num(raw["deltaX"], 0),
        deltaY: num(raw["deltaY"], 300),
        reason,
      };
    case "type":
      return {
        type: "type",
        text: String(raw["text"] ?? ""),
        pressEnter: Boolean(raw["pressEnter"]),
        reason,
      };
    case "key":
      return {
        type: "key",
        key: String(raw["key"] ?? "Return"),
        modifiers: Array.isArray(raw["modifiers"])
          ? raw["modifiers"].map(String)
          : undefined,
        reason,
      };
    case "open_app":
      return { type: "open_app", app: String(raw["app"] ?? ""), reason };
    case "wait":
      return { type: "wait", ms: Math.min(10_000, Math.max(50, num(raw["ms"], 500))), reason };
    case "annotate": {
      const shape = raw["shape"];
      const validShape =
        shape === "circle" ||
        shape === "box" ||
        shape === "arrow" ||
        shape === "label" ||
        shape === "spotlight"
          ? shape
          : "circle";
      return {
        type: "annotate",
        shape: validShape,
        x: num(raw["x"], 500),
        y: num(raw["y"], 500),
        toX: raw["toX"] !== undefined ? num(raw["toX"]) : undefined,
        toY: raw["toY"] !== undefined ? num(raw["toY"]) : undefined,
        width: raw["width"] !== undefined ? num(raw["width"]) : undefined,
        height: raw["height"] !== undefined ? num(raw["height"]) : undefined,
        radius: raw["radius"] !== undefined ? num(raw["radius"]) : undefined,
        text: typeof raw["text"] === "string" ? raw["text"] : undefined,
        color: typeof raw["color"] === "string" ? raw["color"] : undefined,
        ttlMs: raw["ttlMs"] !== undefined ? num(raw["ttlMs"]) : undefined,
      };
    }
    case "clear_annotations":
      return { type: "clear_annotations" };
    case "set_todo":
      return {
        type: "set_todo",
        items: Array.isArray(raw["items"])
          ? raw["items"].map((it, idx) => {
              const rec = (typeof it === "object" && it !== null ? it : {}) as Record<
                string,
                unknown
              >;
              const st = rec["status"];
              return {
                id: String(rec["id"] ?? idx + 1),
                text: String(rec["text"] ?? "Step"),
                status:
                  st === "active" || st === "done" || st === "failed" ? st : "pending",
              };
            })
          : [],
      };
    case "speak":
      return { type: "speak", text: String(raw["text"] ?? "") };
    case "mcp_tool":
      return {
        type: "mcp_tool",
        server: String(raw["server"] ?? ""),
        tool: String(raw["tool"] ?? ""),
        arguments:
          typeof raw["arguments"] === "object" && raw["arguments"] !== null
            ? (raw["arguments"] as Record<string, unknown>)
            : {},
        reason,
      };
    case "done":
      return { type: "done", summary: String(raw["summary"] ?? "Done") };
    default:
      return null;
  }
}
