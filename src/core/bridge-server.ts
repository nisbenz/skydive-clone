import http from "node:http";
import type { AgentAction, TodoItem } from "../shared/types.js";
import type { SkylineOrchestrator } from "./orchestrator.js";

export const DEFAULT_BRIDGE_PORT = 47821;

export interface BridgeServerOptions {
  port?: number;
  host?: string;
}

/**
 * Localhost-only HTTP Bridge Server inside Skyline.
 * Allows the Skyline MCP server (invoked by Claude Code, Antigravity, Codex,
 * Cursor, etc.) to drive the LIVE Skyline Electron overlay, smooth cursor,
 * To-Do widget, and Two-Stage Safety Gate in real time.
 */
export class SkylineBridgeServer {
  private server: http.Server | null = null;
  private port: number;
  private host: string;

  constructor(
    private orchestrator: SkylineOrchestrator,
    opts: BridgeServerOptions = {}
  ) {
    this.port = opts.port ?? Number(process.env["SKYLINE_BRIDGE_PORT"] || DEFAULT_BRIDGE_PORT);
    this.host = opts.host ?? "127.0.0.1";
  }

  getUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    await new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      server.on("error", (err) => {
        reject(err);
      });
      server.listen(this.port, this.host, () => {
        this.server = server;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => {
      this.server?.close(() => resolve());
    });
    this.server = null;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    try {
      const method = req.method ?? "GET";
      const url = new URL(req.url ?? "/", `http://${this.host}:${this.port}`);
      const pathname = url.pathname;

      if (method === "GET" && pathname === "/health") {
        sendJson(200, {
          ok: true,
          driver: this.orchestrator.driver.name,
          status: this.orchestrator.getStateSnapshot().status,
        });
        return;
      }

      if (method === "GET" && pathname === "/status") {
        const snap = this.orchestrator.getStateSnapshot();
        const bounds = await this.orchestrator.driver.getDisplayBounds();
        const activeWindow = await this.orchestrator.driver.getActiveWindow().catch(() => undefined);
        sendJson(200, {
          status: snap.status,
          goal: snap.goal,
          driver: this.orchestrator.driver.name,
          display: bounds,
          activeWindow,
          todos: snap.overlay.todos,
          shapesCount: snap.overlay.shapes.length,
          pendingReview: snap.overlay.pendingReview,
          recentActivities: snap.activities.slice(-10),
        });
        return;
      }

      if (method === "POST" && pathname === "/see") {
        const frame = await this.orchestrator.capture.captureNow();
        const bounds = await this.orchestrator.driver.getDisplayBounds();
        const cursor = await this.orchestrator.driver.getCursorPosition();
        sendJson(200, {
          frame,
          display: bounds,
          cursor,
        });
        return;
      }

      if (method === "POST" && pathname === "/act") {
        const body = await this.readJson<{ actions?: AgentAction[]; caption?: string }>(req);
        const actions = Array.isArray(body.actions) ? body.actions : [];
        const result = await this.orchestrator.executeExternalActions(
          actions,
          body.caption
        );
        sendJson(200, result);
        return;
      }

      if (method === "POST" && pathname === "/todo") {
        const body = await this.readJson<{ items?: TodoItem[] }>(req);
        const items = Array.isArray(body.items) ? body.items : [];
        await this.orchestrator.executeExternalActions([{ type: "set_todo", items }]);
        sendJson(200, { ok: true, count: items.length });
        return;
      }

      if (method === "POST" && pathname === "/reflex") {
        const body = await this.readJson<{ command?: string }>(req);
        const resGoal = await this.orchestrator.runGoal(String(body.command ?? ""));
        sendJson(200, resGoal);
        return;
      }

      if (method === "POST" && pathname === "/clear") {
        this.orchestrator.clearOverlay();
        sendJson(200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/stop") {
        this.orchestrator.stop("Stopped via MCP bridge", "api");
        sendJson(200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/demo") {
        void this.orchestrator.runDemoTour();
        sendJson(200, { ok: true, started: true });
        return;
      }

      sendJson(404, { error: "Not found" });
    } catch (err) {
      sendJson(500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private readJson<T>(req: http.IncomingMessage): Promise<T> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8").trim();
          resolve((text ? JSON.parse(text) : {}) as T);
        } catch (err) {
          reject(err);
        }
      });
      req.on("error", reject);
    });
  }
}
