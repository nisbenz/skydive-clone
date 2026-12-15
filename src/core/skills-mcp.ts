import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServerConfig, SkillDefinition } from "../shared/types.js";

/**
 * Loads Markdown skills (SKILL.md or *.md) with simple YAML frontmatter.
 */
export function loadSkillsFromDir(dirPath: string): SkillDefinition[] {
  if (!fs.existsSync(dirPath)) return [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const skills: SkillDefinition[] = [];

  for (const entry of entries) {
    let filePath: string | null = null;
    if (entry.isFile() && entry.name.endsWith(".md")) {
      filePath = path.join(dirPath, entry.name);
    } else if (entry.isDirectory()) {
      const candidate = path.join(dirPath, entry.name, "SKILL.md");
      if (fs.existsSync(candidate)) filePath = candidate;
    }
    if (!filePath) continue;

    try {
      const content = fs.readFileSync(filePath, "utf8");
      const parsed = parseSkillMarkdown(content, filePath);
      if (parsed) skills.push(parsed);
    } catch {
      // skip malformed skill file
    }
  }

  return skills;
}

export function parseSkillMarkdown(
  raw: string,
  sourcePath: string
): SkillDefinition | null {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  const meta: Record<string, string> = {};
  let body = raw.trim();

  if (fmMatch) {
    const fm = fmMatch[1]!;
    body = fmMatch[2]!.trim();
    for (const line of fm.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      meta[key] = val;
    }
  }

  const baseId = path.basename(sourcePath, ".md").toLowerCase();
  const id = (meta["id"] || meta["name"] || baseId)
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-");
  const name = meta["name"] || baseId;
  const description = meta["description"] || "Custom desktop skill";
  const triggers = (meta["triggers"] || "")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (!body) return null;

  return {
    id,
    name,
    description,
    triggers,
    instructions: body,
    sourcePath,
    enabled: meta["enabled"] !== "false",
  };
}

export function matchSkillsForGoal(
  skills: SkillDefinition[],
  goal: string
): SkillDefinition[] {
  const lower = goal.toLowerCase();
  return skills.filter((skill) => {
    if (!skill.enabled) return false;
    if (skill.triggers.length === 0) return false;
    return skill.triggers.some((trigger) => lower.includes(trigger));
  });
}

export interface McpToolDescriptor {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Lightweight MCP (Model Context Protocol) JSON-RPC 2.0 stdio client bridge.
 * Connects to configured local MCP servers so any plugged LLM can call
 * structured MCP tools alongside live GUI actions.
 */
export class McpClientManager {
  private processes = new Map<string, ChildProcessWithoutNullStreams>();
  private tools = new Map<string, McpToolDescriptor[]>();
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  private buffers = new Map<string, string>();

  async connectServers(configs: McpServerConfig[]): Promise<void> {
    await this.disconnectAll();
    for (const cfg of configs) {
      if (!cfg.enabled) continue;
      await this.connectServer(cfg).catch(() => undefined);
    }
  }

  async connectServer(cfg: McpServerConfig): Promise<McpToolDescriptor[]> {
    const child = spawn(cfg.command, cfg.args, {
      env: { ...process.env, ...(cfg.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.processes.set(cfg.name, child);
    this.buffers.set(cfg.name, "");

    child.stdout.on("data", (chunk: Buffer) => {
      const prev = this.buffers.get(cfg.name) ?? "";
      const combined = prev + chunk.toString("utf8");
      const lines = combined.split("\n");
      this.buffers.set(cfg.name, lines.pop() ?? "");

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as {
            id?: number;
            result?: unknown;
            error?: { message?: string };
          };
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            if (msg.error) {
              p.reject(new Error(msg.error.message || "MCP error"));
            } else {
              p.resolve(msg.result);
            }
          }
        } catch {
          // ignore non-JSON log lines on stdout
        }
      }
    });

    child.on("exit", () => {
      this.processes.delete(cfg.name);
      this.tools.delete(cfg.name);
    });

    await this.sendRpc(cfg.name, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "skyline", version: "0.1.0" },
    });

    const listRes = (await this.sendRpc(cfg.name, "tools/list", {})) as {
      tools?: Array<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
      }>;
    };

    const descriptors: McpToolDescriptor[] = (listRes?.tools ?? []).map((t) => ({
      server: cfg.name,
      name: t.name,
      description: t.description ?? "",
      inputSchema: t.inputSchema ?? { type: "object", properties: {} },
    }));

    this.tools.set(cfg.name, descriptors);
    return descriptors;
  }

  listTools(): McpToolDescriptor[] {
    return [...this.tools.values()].flat();
  }

  async callTool(
    server: string,
    tool: string,
    args: Record<string, unknown>
  ): Promise<string> {
    const res = (await this.sendRpc(server, "tools/call", {
      name: tool,
      arguments: args,
    })) as { content?: Array<{ type: string; text?: string }> };

    if (res?.content && Array.isArray(res.content)) {
      return res.content
        .map((c) => c.text ?? JSON.stringify(c))
        .join("\n")
        .slice(0, 8000);
    }
    return JSON.stringify(res ?? {}).slice(0, 8000);
  }

  async disconnectAll(): Promise<void> {
    for (const child of this.processes.values()) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    this.processes.clear();
    this.tools.clear();
    for (const p of this.pending.values()) {
      p.reject(new Error("MCP disconnected"));
    }
    this.pending.clear();
  }

  private sendRpc(
    server: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const child = this.processes.get(server);
    if (!child) {
      return Promise.reject(new Error(`MCP server "${server}" is not connected`));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`MCP timeout calling ${server}.${method}`));
        }
      }, 10_000);

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      child.stdin.write(payload);
    });
  }
}
