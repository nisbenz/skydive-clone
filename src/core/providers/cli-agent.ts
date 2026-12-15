import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ProviderConfig } from "../../shared/types.js";
import {
  buildSystemPrompt,
  parseStructuredActionPayload,
  type LLMProvider,
  type ProviderStepRequest,
  type ProviderStepResponse,
} from "./base.js";

const execFileAsync = promisify(execFile);

async function getOpenWindowsSummary(): Promise<string> {
  if (process.platform !== "linux") return "";
  try {
    const { stdout } = await execFileAsync("hyprctl", ["clients", "-j"], { timeout: 1000 });
    const clients = JSON.parse(stdout) as Array<{
      class?: string;
      title?: string;
      workspace?: { name?: string };
    }>;
    const lines = clients
      .filter((c) => c.title && !c.title.startsWith("Skyline "))
      .slice(0, 10)
      .map((c) => `- ${c.class || "App"}: "${c.title}" (ws: ${c.workspace?.name ?? "?"})`);
    return lines.length > 0 ? `Open desktop windows:\n${lines.join("\n")}` : "";
  } catch {
    return "";
  }
}

/**
 * Fast Local Coding-Agent CLI Adapter (Claude Code / Codex / OpenCode / Hermes).
 * Uses your locally signed-in `claude` CLI directly as a real multimodal desktop
 * brain — ZERO separate API key required!
 */
export class CliAgentProvider implements LLMProvider {
  readonly id: string;

  constructor(public readonly config: ProviderConfig) {
    this.id = config.providerId;
  }

  async planStep(
    request: ProviderStepRequest,
    signal?: AbortSignal
  ): Promise<ProviderStepResponse> {
    const started = performance.now();
    const systemPrompt = buildSystemPrompt({
      activeSkills: request.activeSkills,
      mcpTools: request.mcpTools,
      memorySnippet: request.memorySnippet,
    });

    // Write a short-lived temp screenshot strictly for the duration of this CLI call
    const ext = request.frame.mimeType === "image/png" ? "png" : "jpg";
    const tmpFile = path.join(
      os.tmpdir(),
      `skyline-cli-frame-${process.pid}-${Date.now()}.${ext}`
    );
    fs.writeFileSync(tmpFile, Buffer.from(request.frame.base64, "base64"));

    const windowMeta = request.frame.activeWindow
      ? `Active window: ${request.frame.activeWindow.app} — "${request.frame.activeWindow.title}"`
      : "Active window: unknown";
    const openWindows = await getOpenWindowsSummary();
    const historyText = request.history
      .slice(-6)
      .map((h) => `[${h.role}] ${h.text}`)
      .join("\n");

    const userPrompt = [
      `Goal: ${request.goal}`,
      `Step: ${request.stepIndex + 1} / ${request.maxSteps}`,
      windowMeta,
      openWindows,
      historyText ? `Previous steps:\n${historyText}` : "",
      `Live desktop screenshot file: ${tmpFile}`,
      `If you need to see UI coordinates on screen, call Read on ${tmpFile} once. For keyboard/app actions (like open_app, key Ctrl+T, type URL + pressEnter, scroll), you can batch them immediately!`,
      `Respond with ONLY raw JSON matching {"thought":"...","caption":"...","actions":[...]} — no prose outside JSON.`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const cliBin = this.config.baseUrl.replace(/^cli:\/\//, "") || "claude";
    const modelArg =
      this.config.model && this.config.model !== "default"
        ? ["--model", this.config.model]
        : ["--model", "haiku"];

    const args =
      cliBin === "claude"
        ? [
            "-p",
            userPrompt,
            "--system-prompt",
            systemPrompt,
            "--output-format",
            "text",
            "--tools",
            "Read",
            "--allowedTools",
            "Read",
            "--no-session-persistence",
            ...modelArg,
          ]
        : ["-p", `${systemPrompt}\n\n${userPrompt}`];

    try {
      const { stdout } = await execFileAsync(cliBin, args, {
        cwd: os.tmpdir(),
        timeout: 45_000,
        maxBuffer: 4 * 1024 * 1024,
        signal,
      });
      const parsed = parseStructuredActionPayload(stdout);
      return {
        thought: parsed.thought,
        caption: parsed.caption,
        actions: parsed.actions,
        rawText: stdout,
        latencyMs: Math.round(performance.now() - started),
      };
    } finally {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore cleanup error
      }
    }
  }
}
