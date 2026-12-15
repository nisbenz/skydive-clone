#!/usr/bin/env node
import readline from "node:readline";
import type { AgentAction, FrameSnapshot, TodoItem } from "../shared/types.js";
import { loadConfig } from "../core/config.js";
import { createDesktopDriver } from "../core/input-driver.js";
import { SkylineOrchestrator } from "../core/orchestrator.js";
import { DEFAULT_BRIDGE_PORT } from "../core/bridge-server.js";
import { sanitizeAction } from "../core/providers/base.js";

/**
 * Skyline MCP Server (Model Context Protocol — JSON-RPC 2.0 over stdio).
 *
 * Plug Skyline directly into Claude Code, Antigravity, Codex, Cursor, Windsurf,
 * or any MCP-compatible AI agent so the host agent acts as the brain (zero extra
 * API keys required!) while Skyline provides:
 *   - Live screen perception (`skyline_see`) with privacy masking
 *   - Smooth cursor & batched OS control (`skyline_act`) with 2-Stage Safety Gate
 *   - Transparent desktop overlays (`skyline_annotate`, `skyline_todo`, `skyline_clear`)
 *   - Sub-5ms local reflexes (`skyline_reflex`)
 *   - Live bridge forwarding to the running Skyline Electron desktop app!
 */

const BRIDGE_URL =
  process.env["SKYLINE_BRIDGE_URL"] ||
  `http://127.0.0.1:${process.env["SKYLINE_BRIDGE_PORT"] || DEFAULT_BRIDGE_PORT}`;

const USE_VIRTUAL = process.argv.includes("--virtual");

let standaloneOrch: SkylineOrchestrator | null = null;

function getStandalone(): SkylineOrchestrator {
  if (!standaloneOrch) {
    const cfg = loadConfig();
    standaloneOrch = new SkylineOrchestrator({
      config: cfg,
      driver: createDesktopDriver(USE_VIRTUAL),
    });
  }
  return standaloneOrch;
}

async function callBridge<T>(
  method: "GET" | "POST",
  endpoint: string,
  body?: unknown
): Promise<T | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    const res = await fetch(`${BRIDGE_URL}${endpoint}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export const MCP_TOOLS = [
  {
    name: "skyline_see",
    description:
      "Capture the current live desktop screen (in-memory only, respects sensitive-app privacy masking) and return the image plus display bounds, cursor position, and active window metadata.",
    inputSchema: {
      type: "object",
      properties: {
        includeImage: {
          type: "boolean",
          description: "Return the live screenshot image block (default true).",
        },
      },
    },
  },
  {
    name: "skyline_act",
    description:
      "Execute a batch of Skydive-style desktop actions using normalized 0..1000 coordinates (click, move, drag, scroll, type, key, open_app, wait, annotate, speak). Runs through Skyline's smooth animated Agent Cursor, Two-Stage Safety Gate, and live transparent overlay.",
    inputSchema: {
      type: "object",
      properties: {
        caption: {
          type: "string",
          description: "Short live caption displayed next to the agent cursor.",
        },
        actions: {
          type: "array",
          description: "Ordered batch of actions to perform.",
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
                  "speak",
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
              reason: { type: "string" },
            },
            required: ["type"],
          },
        },
      },
      required: ["actions"],
    },
  },
  {
    name: "skyline_annotate",
    description:
      "Draw a real-time visual guide (circle, box, arrow, label, or spotlight) directly on the user's transparent desktop overlay using normalized 0..1000 coordinates — ideal for teaching or pointing without clicking.",
    inputSchema: {
      type: "object",
      properties: {
        shape: { type: "string", enum: ["circle", "box", "arrow", "label", "spotlight"] },
        x: { type: "number", description: "Normalized X coordinate (0..1000)" },
        y: { type: "number", description: "Normalized Y coordinate (0..1000)" },
        toX: { type: "number", description: "Arrow end X (0..1000)" },
        toY: { type: "number", description: "Arrow end Y (0..1000)" },
        width: { type: "number", description: "Box width (0..1000)" },
        height: { type: "number", description: "Box height (0..1000)" },
        radius: { type: "number", description: "Circle/spotlight radius (0..1000)" },
        text: { type: "string", description: "Label text" },
        color: { type: "string", description: "Hex color (e.g. #38bdf8 or #f97316)" },
        ttlMs: { type: "number", description: "Auto-fade duration in ms (default 6000)" },
      },
      required: ["shape", "x", "y"],
    },
  },
  {
    name: "skyline_todo",
    description:
      "Display or update the floating corner To-Do checklist on the user's desktop overlay so they can follow multi-step progress in real time.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              text: { type: "string" },
              status: { type: "string", enum: ["pending", "active", "done", "failed"] },
            },
            required: ["id", "text", "status"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "skyline_reflex",
    description:
      "Run an instant local reflex command (<5ms, e.g. 'label Hello', 'scroll down', 'open firefox', 'speed slow', 'clear').",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
      },
      required: ["command"],
    },
  },
  {
    name: "skyline_status",
    description:
      "Read Skyline's current state: live desktop overlay connection, active window, display bounds, current To-Do items, and recent actions.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "skyline_clear",
    description: "Clear all visual annotations, To-Do checklist, and captions from the desktop overlay.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "skyline_stop",
    description: "Immediately halt any active Skyline action and cancel pending safety reviews.",
    inputSchema: { type: "object", properties: {} },
  },
] as const;

export async function handleMcpToolCall(
  name: string,
  args: Record<string, unknown>
): Promise<{ content: Array<Record<string, unknown>>; isError?: boolean }> {
  try {
    if (name === "skyline_see") {
      const includeImage = args["includeImage"] !== false;
      const bridgeRes = await callBridge<{
        frame: FrameSnapshot;
        display: unknown;
        cursor: unknown;
      }>("POST", "/see");

      let frame: FrameSnapshot;
      let display: unknown;
      let cursor: unknown;
      let via: string;

      if (bridgeRes) {
        frame = bridgeRes.frame;
        display = bridgeRes.display;
        cursor = bridgeRes.cursor;
        via = "live-desktop-overlay";
      } else {
        const orch = getStandalone();
        frame = await orch.capture.captureNow();
        display = await orch.driver.getDisplayBounds();
        cursor = await orch.driver.getCursorPosition();
        via = `standalone-${orch.driver.name}`;
      }

      const content: Array<Record<string, unknown>> = [
        {
          type: "text",
          text: JSON.stringify(
            {
              via,
              display,
              cursor,
              activeWindow: frame.activeWindow ?? null,
              width: frame.width,
              height: frame.height,
              fingerprint: frame.fingerprint,
            },
            null,
            2
          ),
        },
      ];
      if (includeImage && frame.base64) {
        content.push({
          type: "image",
          data: frame.base64,
          mimeType: frame.mimeType,
        });
      }
      return { content };
    }

    if (name === "skyline_act") {
      const rawActions = Array.isArray(args["actions"]) ? args["actions"] : [];
      const actions: AgentAction[] = rawActions
        .map((a) => (typeof a === "object" && a !== null ? sanitizeAction(a as Record<string, unknown>) : null))
        .filter((a): a is AgentAction => a !== null);
      const caption = typeof args["caption"] === "string" ? args["caption"] : undefined;

      const bridgeRes = await callBridge<Record<string, unknown>>("POST", "/act", {
        actions,
        caption,
      });
      if (bridgeRes) {
        return {
          content: [{ type: "text", text: JSON.stringify({ via: "live-desktop-overlay", ...bridgeRes }, null, 2) }],
        };
      }

      const orch = getStandalone();
      const res = await orch.executeExternalActions(actions, caption);
      return {
        content: [{ type: "text", text: JSON.stringify({ via: `standalone-${orch.driver.name}`, ...res }, null, 2) }],
      };
    }

    if (name === "skyline_annotate") {
      const action = sanitizeAction({ type: "annotate", ...args });
      if (!action) {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid annotate parameters" }],
        };
      }
      const bridgeRes = await callBridge<Record<string, unknown>>("POST", "/act", {
        actions: [action],
      });
      if (bridgeRes) {
        return {
          content: [{ type: "text", text: JSON.stringify({ via: "live-desktop-overlay", ...bridgeRes }) }],
        };
      }
      const orch = getStandalone();
      const res = await orch.executeExternalActions([action]);
      return {
        content: [{ type: "text", text: JSON.stringify({ via: "standalone", ...res }) }],
      };
    }

    if (name === "skyline_todo") {
      const items = (Array.isArray(args["items"]) ? args["items"] : []) as TodoItem[];
      const bridgeRes = await callBridge<Record<string, unknown>>("POST", "/todo", { items });
      if (bridgeRes) {
        return { content: [{ type: "text", text: JSON.stringify({ via: "live-desktop-overlay", ...bridgeRes }) }] };
      }
      const orch = getStandalone();
      await orch.executeExternalActions([{ type: "set_todo", items }]);
      return { content: [{ type: "text", text: JSON.stringify({ via: "standalone", ok: true, count: items.length }) }] };
    }

    if (name === "skyline_reflex") {
      const command = String(args["command"] ?? "");
      const bridgeRes = await callBridge<Record<string, unknown>>("POST", "/reflex", { command });
      if (bridgeRes) {
        return { content: [{ type: "text", text: JSON.stringify({ via: "live-desktop-overlay", ...bridgeRes }) }] };
      }
      const orch = getStandalone();
      const res = await orch.runGoal(command);
      return { content: [{ type: "text", text: JSON.stringify({ via: "standalone", ...res }) }] };
    }

    if (name === "skyline_status") {
      const bridgeRes = await callBridge<Record<string, unknown>>("GET", "/status");
      if (bridgeRes) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ connectedToLiveOverlay: true, bridgeUrl: BRIDGE_URL, ...bridgeRes }, null, 2),
            },
          ],
        };
      }
      const orch = getStandalone();
      const snap = orch.getStateSnapshot();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                connectedToLiveOverlay: false,
                hint: "Start the Skyline desktop app (`npm start`) for live transparent overlays!",
                driver: orch.driver.name,
                status: snap.status,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === "skyline_clear") {
      const bridgeRes = await callBridge<Record<string, unknown>>("POST", "/clear");
      if (!bridgeRes) getStandalone().clearOverlay();
      return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    }

    if (name === "skyline_stop") {
      const bridgeRes = await callBridge<Record<string, unknown>>("POST", "/stop");
      if (!bridgeRes) getStandalone().stop("Stopped via MCP", "api");
      return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    }

    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
    };
  }
}

export async function handleJsonRpcMessage(msg: {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}): Promise<Record<string, unknown> | null> {
  const { id, method, params } = msg;

  // Notifications without an id require no response
  if (id === undefined || id === null) {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "skyline-mcp", version: "0.1.0" },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (method === "tools/call") {
    const toolName = String(params?.["name"] ?? "");
    const toolArgs = (
      typeof params?.["arguments"] === "object" && params?.["arguments"] !== null
        ? params["arguments"]
        : {}
    ) as Record<string, unknown>;
    const toolRes = await handleMcpToolCall(toolName, toolArgs);
    return {
      jsonrpc: "2.0",
      id,
      result: toolRes,
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function startStdioServer(): void {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      try {
        const msg = JSON.parse(trimmed) as {
          jsonrpc?: string;
          id?: string | number | null;
          method?: string;
          params?: Record<string, unknown>;
        };
        const response = await handleJsonRpcMessage(msg);
        if (response) {
          process.stdout.write(JSON.stringify(response) + "\n");
        }
      } catch (err) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32700,
              message: err instanceof Error ? err.message : "Parse error",
            },
          }) + "\n"
        );
      }
    })();
  });

  rl.on("close", () => {
    void standaloneOrch?.shutdown().finally(() => process.exit(0));
  });
}

// Only start stdio listener when executed directly as an entrypoint
const isDirectEntry =
  process.argv[1]?.endsWith("server.js") ||
  process.argv[1]?.endsWith("server.ts") ||
  process.argv[1]?.endsWith("skyline-mcp");

if (isDirectEntry) {
  startStdioServer();
}
