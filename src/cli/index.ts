#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, runDoctor } from "../core/config.js";
import { PROVIDER_CATALOG, findPreset } from "../core/providers/catalog.js";
import { discoverLocalServers } from "../core/providers/registry.js";
import { SkylineOrchestrator } from "../core/orchestrator.js";
import { createDesktopDriver } from "../core/input-driver.js";
import { DEFAULT_BRIDGE_PORT } from "../core/bridge-server.js";
import type { CursorSpeedMode } from "../shared/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function printHelp(): void {
  console.log(`
Skyline — Open-Source, LLM-Agnostic Real-Time Desktop Agent (Skydive Clone)

Usage:
  skyline doctor                                Check OS tools, API keys, and local LLM servers
  skyline providers                             List all built-in LLM provider adapters
  skyline local                                 Discover Ollama / LM Studio / vLLM models
  skyline demo                                  Run an offline end-to-end showcase (no API key needed)
  skyline mcp-config                            Print ready-to-paste MCP configs for Claude Code, Antigravity, Cursor
  skyline run [options] "<goal>"                Run a desktop goal from the CLI

Options for 'run':
  --provider <id>     Provider ID (demo, openai, anthropic, gemini, gemini-live, openrouter, ollama, ...)
  --model <name>      Model name override
  --base-url <url>    Custom OpenAI-compatible base URL
  --speed <mode>      Cursor speed: slow | normal | fastest
  --virtual           Use virtual sandbox driver instead of live OS mouse/keyboard
  --auto-approve      Auto-approve medium-risk countdowns in headless CLI mode
`);
}

async function cmdDoctor(): Promise<void> {
  const report = await runDoctor();
  console.log(`\nSkyline Doctor — ${report.platform} (${report.sessionType} / ${report.desktop}) · Node ${report.nodeVersion}\n`);
  for (const check of report.checks) {
    const icon = check.ok ? "✓" : "✗";
    console.log(`  ${icon} ${check.name}: ${check.detail}`);
    if (check.hint) {
      console.log(`      -> ${check.hint}`);
    }
  }
  if (report.localServers.length > 0) {
    console.log("\nDiscovered Local Servers:");
    for (const s of report.localServers) {
      console.log(`  • ${s.name} (${s.url}): ${s.models.join(", ") || "no models loaded"}`);
    }
  }
  console.log("");
}

function cmdProviders(): void {
  console.log("\nPluggable LLM Providers:\n");
  for (const p of PROVIDER_CATALOG) {
    const badges = [
      p.supportsRealtime ? "LIVE" : "LOOP",
      p.isLocal ? "LOCAL" : "CLOUD",
      p.supportsAudio ? "AUDIO" : "VISION",
    ].join("·");
    const keyStatus = p.envKey
      ? process.env[p.envKey]
        ? `[${p.envKey} SET]`
        : `[needs ${p.envKey}]`
      : "[no key needed]";
    console.log(`  ${p.id.padEnd(16)} ${badges.padEnd(18)} ${p.defaultModel.padEnd(36)} ${keyStatus}`);
  }
  console.log("");
}

async function cmdLocal(): Promise<void> {
  const servers = await discoverLocalServers();
  if (servers.length === 0) {
    console.log("No local LLM servers detected (checked Ollama :11434, LM Studio :1234, vLLM :8080).");
    return;
  }
  for (const s of servers) {
    console.log(`\n${s.name} — ${s.url}`);
    for (const m of s.models) {
      console.log(`  • ${m}`);
    }
  }
  console.log("");
}

async function cmdRun(args: string[], forceDemo = false): Promise<void> {
  const config = loadConfig();
  let useVirtual = forceDemo;
  let autoApprove = forceDemo;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--provider" && args[i + 1]) {
      const id = args[++i]!;
      const preset = findPreset(id);
      if (preset) {
        config.provider = {
          ...config.provider,
          providerId: preset.id,
          protocol: preset.protocol,
          baseUrl: preset.baseUrl,
          model: preset.defaultModel,
        };
      } else {
        config.provider.providerId = id;
      }
    } else if (a === "--model" && args[i + 1]) {
      config.provider.model = args[++i]!;
    } else if (a === "--base-url" && args[i + 1]) {
      config.provider.baseUrl = args[++i]!;
      config.provider.protocol = "openai-compatible";
    } else if (a === "--speed" && args[i + 1]) {
      config.cursorSpeed = args[++i]! as CursorSpeedMode;
    } else if (a === "--virtual") {
      useVirtual = true;
    } else if (a === "--auto-approve") {
      autoApprove = true;
    } else {
      positional.push(a);
    }
  }

  if (forceDemo) {
    config.provider = {
      providerId: "demo",
      protocol: "demo",
      model: "skyline-demo-v1",
      baseUrl: "local://demo",
    };
    config.safety.countdownSeconds = 2;
  }

  const goal =
    positional.join(" ").trim() ||
    (forceDemo ? "Export the design and send it to #design" : "");
  if (!goal) {
    console.error('Please provide a goal, e.g.: skyline run "open calculator"');
    process.exitCode = 1;
    return;
  }

  const orchestrator = new SkylineOrchestrator({
    config,
    driver: createDesktopDriver(useVirtual || config.provider.protocol === "demo"),
  });

  orchestrator.events.on("activity", (entry) => {
    const tag = (entry.engine ?? entry.kind).toUpperCase().padEnd(7);
    const ms = entry.latencyMs !== undefined ? ` (${entry.latencyMs}ms)` : "";
    console.log(`[${tag}] ${entry.title}${ms}`);
  });

  orchestrator.events.on("safetyReview", (review) => {
    if (!review) return;
    console.log(
      `\n  ⚠ SAFETY GATE [${review.assessment.decision.toUpperCase()} · ${review.assessment.risk}]: ${review.assessment.reason}`
    );
    if (autoApprove) {
      setTimeout(() => {
        console.log("  -> Auto-approving review for demo/CLI run…\n");
        orchestrator.resolveSafety(review.id, true);
      }, 300);
    }
  });

  console.log(
    `\nSkyline CLI · provider=${config.provider.providerId} (${config.provider.model}) · driver=${orchestrator.driver.name}\nGoal: ${goal}\n`
  );

  const result = await orchestrator.runGoal(goal);
  console.log(`\nResult: ${result.completed ? "COMPLETED" : "STOPPED"} — ${result.summary}\n`);
  await orchestrator.shutdown();
}

function cmdMcpConfig(): void {
  const mcpServerPath = path.resolve(__dirname, "..", "mcp", "server.js");
  console.log(`
Skyline MCP Server — Zero-API-Key Integration for Claude Code, Antigravity, Codex & Cursor

1) Claude Code (one command):
   claude mcp add skyline -- node ${mcpServerPath}

2) Antigravity / Cursor / Windsurf / Claude Desktop (mcp_config.json / mcpServers):
${JSON.stringify(
  {
    mcpServers: {
      skyline: {
        command: "node",
        args: [mcpServerPath],
        env: {
          SKYLINE_BRIDGE_PORT: String(DEFAULT_BRIDGE_PORT),
        },
      },
    },
  },
  null,
  2
)}

Tip: Start Skyline's desktop overlay (\`npm start\`) so every MCP tool call draws
     live annotations, smooth agent cursor, To-Do plan, and Safety Countdown cards
     directly on your screen! (Works standalone even without the GUI open.)
`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "doctor":
      await cmdDoctor();
      break;
    case "providers":
      cmdProviders();
      break;
    case "local":
      await cmdLocal();
      break;
    case "mcp-config":
      cmdMcpConfig();
      break;
    case "demo":
      await cmdRun(rest, true);
      break;
    case "run":
      await cmdRun(rest, false);
      break;
    default:
      printHelp();
      break;
  }
}

void main();
