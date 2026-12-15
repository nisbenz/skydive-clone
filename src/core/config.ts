import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  DoctorCheck,
  DoctorReport,
  SkylineConfig,
} from "../shared/types.js";
import { PROVIDER_CATALOG } from "./providers/catalog.js";
import { discoverLocalServers } from "./providers/registry.js";

const execFileAsync = promisify(execFile);

export function getConfigDir(): string {
  const xdg = process.env["XDG_CONFIG_HOME"];
  if (xdg) return path.join(xdg, "skyline");
  return path.join(os.homedir(), ".config", "skyline");
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), "config.json");
}

export function getMemoryPath(): string {
  return path.join(getConfigDir(), "memory.json");
}

export function createDefaultConfig(): SkylineConfig {
  // Auto-select the best configured provider from environment variables if present,
  // otherwise default to the built-in zero-key Offline Demo Brain so first launch works immediately!
  let provider = {
    providerId: "demo",
    protocol: "demo" as SkylineConfig["provider"]["protocol"],
    model: "skyline-demo-v1",
    baseUrl: "local://demo",
    temperature: 0.2,
    maxTokens: 1024,
  };

  let foundCloudKey = false;
  for (const preset of PROVIDER_CATALOG) {
    if (preset.envKey && process.env[preset.envKey]) {
      // Prefer non-live step providers for general reliability unless user explicitly picks live
      if (!preset.supportsRealtime) {
        provider = {
          providerId: preset.id,
          protocol: preset.protocol,
          model: preset.defaultModel,
          baseUrl: preset.baseUrl,
          temperature: 0.2,
          maxTokens: 1024,
        };
        foundCloudKey = true;
        break;
      }
    }
  }

  // If no cloud API key env var is set, auto-use locally signed-in Claude Code CLI
  // so Skyline ACTUALLY controls your PC out of the box instead of running a fake demo!
  if (!foundCloudKey) {
    const claudePaths = [
      path.join(os.homedir(), ".local", "bin", "claude"),
      "/usr/local/bin/claude",
      "/usr/bin/claude",
    ];
    if (claudePaths.some((p) => fs.existsSync(p))) {
      provider = {
        providerId: "claude-code",
        protocol: "cli-agent",
        model: "haiku",
        baseUrl: "cli://claude",
        temperature: 0.2,
        maxTokens: 1024,
      };
    }
  }

  return {
    provider,
    engineMode: "auto",
    cursorSpeed: "normal",
    captureFps: 2,
    maxImageWidth: 1280,
    jpegQuality: 72,
    maxStepsPerGoal: 20,
    mouseTakeoverEnabled: true,
    mouseTakeoverThresholdPx: 55,
    toggleHotkey: "CommandOrControl+Shift+Space",
    safety: {
      enabled: true,
      countdownSeconds: 5,
      secondaryJudgeEnabled: false,
      customConfirmPatterns: [],
      customBlockPatterns: [],
    },
    voice: {
      enabled: true,
      engine: "web-speech",
      language: "en-US",
      wakeWord: "",
      ttsEnabled: false,
      earlyStart: true,
    },
    privacy: {
      framesInMemoryOnly: true,
      saveTextTranscripts: true,
      maskSensitiveApps: true,
      sensitiveAppPatterns: [
        "1password",
        "bitwarden",
        "keepass",
        "keychain",
        "lastpass",
      ],
    },
    mcpServers: [],
  };
}

export function loadConfig(configPath = getConfigPath()): SkylineConfig {
  const defaults = createDefaultConfig();
  try {
    if (!fs.existsSync(configPath)) return defaults;
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<SkylineConfig>;
    return {
      ...defaults,
      ...raw,
      provider: { ...defaults.provider, ...(raw.provider ?? {}) },
      safety: { ...defaults.safety, ...(raw.safety ?? {}) },
      voice: { ...defaults.voice, ...(raw.voice ?? {}) },
      privacy: { ...defaults.privacy, ...(raw.privacy ?? {}) },
      mcpServers: Array.isArray(raw.mcpServers) ? raw.mcpServers : defaults.mcpServers,
    };
  } catch {
    return defaults;
  }
}

export function saveConfig(
  config: SkylineConfig,
  configPath = getConfigPath()
): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
}

async function hasBinary(cmd: string): Promise<boolean> {
  try {
    await execFileAsync(process.platform === "win32" ? "where" : "which", [cmd], {
      timeout: 1500,
    });
    return true;
  } catch {
    return false;
  }
}

export async function runDoctor(): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const platform = process.platform;
  const sessionType = process.env["XDG_SESSION_TYPE"] || (platform === "linux" ? "unknown" : platform);
  const desktop = process.env["XDG_CURRENT_DESKTOP"] || platform;

  if (platform === "linux") {
    const isWayland = sessionType === "wayland" || Boolean(process.env["WAYLAND_DISPLAY"]);
    if (isWayland) {
      const hasGrim = await hasBinary("grim");
      checks.push({
        name: "Screen capture (grim)",
        ok: hasGrim,
        detail: hasGrim ? "Available (in-memory Wayland capture)" : "Not installed",
        hint: hasGrim ? undefined : "Install with: sudo pacman -S grim  (or apt install grim)",
      });

      const hasHyprctl = await hasBinary("hyprctl");
      checks.push({
        name: "Hyprland IPC (hyprctl)",
        ok: hasHyprctl,
        detail: hasHyprctl ? "Available (monitors, cursor, active window)" : "Not detected",
      });

      const hasNativeWayland =
        fs.existsSync(path.resolve(process.cwd(), "scripts", "wayland_input.py")) &&
        (await hasBinary("python3")) &&
        (await hasBinary("wl-copy"));
      const hasWlrctl = await hasBinary("wlrctl");
      const hasYdotool = await hasBinary("ydotool");
      checks.push({
        name: "Wayland pointer control (native zwlr_virtual_pointer)",
        ok: hasNativeWayland || hasWlrctl || hasYdotool,
        detail: hasNativeWayland
          ? "Built-in native Wayland virtual pointer ready (<2ms)"
          : hasWlrctl
            ? "wlrctl available"
            : hasYdotool
              ? "ydotool available"
              : "Missing pointer input tool",
      });

      const hasWtype = await hasBinary("wtype");
      checks.push({
        name: "Wayland keyboard & typing (native virtual keyboard + wl-copy)",
        ok: hasNativeWayland || hasWtype || hasYdotool,
        detail: hasNativeWayland
          ? "Built-in native Wayland virtual keyboard + wl-copy ready"
          : hasWtype
            ? "wtype available"
            : hasYdotool
              ? "ydotool available"
              : "Missing keyboard input tool",
      });

      const hasLocalWhisper = fs.existsSync(
        path.join(os.homedir(), ".config", "skyline", "voice-venv", "bin", "python")
      );
      checks.push({
        name: "Local Offline Voice (faster-whisper + parec)",
        ok: hasLocalWhisper && (await hasBinary("parec")),
        detail:
          hasLocalWhisper && (await hasBinary("parec"))
            ? "Ready (100% offline base.en + PipeWire/PulseAudio mic)"
            : "Install voice-venv + parec for offline speech recognition",
      });
    } else {
      const hasXdotool = await hasBinary("xdotool");
      checks.push({
        name: "X11 Input (xdotool)",
        ok: hasXdotool,
        detail: hasXdotool ? "Available" : "Not installed",
        hint: hasXdotool ? undefined : "Install xdotool for mouse & keyboard control on X11",
      });

      const hasImport = await hasBinary("import");
      checks.push({
        name: "X11 Screen capture (ImageMagick import)",
        ok: hasImport,
        detail: hasImport ? "Available" : "Not installed",
        hint: hasImport ? undefined : "Install imagemagick for in-memory X11 capture",
      });
    }
  } else if (platform === "darwin") {
    checks.push({
      name: "macOS Screen capture (screencapture)",
      ok: await hasBinary("screencapture"),
      detail: "Built-in macOS capture utility (requires Screen Recording permission)",
    });
    const hasCliclick = await hasBinary("cliclick");
    checks.push({
      name: "macOS Pointer control (cliclick)",
      ok: hasCliclick,
      detail: hasCliclick ? "Available" : "Not installed",
      hint: hasCliclick ? undefined : "Install via Homebrew: brew install cliclick",
    });
  } else if (platform === "win32") {
    checks.push({
      name: "Windows PowerShell Capture",
      ok: true,
      detail: "Available via .NET System.Drawing",
    });
  }

  // Check API keys configured in environment
  const detectedKeys = PROVIDER_CATALOG.filter(
    (p) => p.envKey && Boolean(process.env[p.envKey])
  ).map((p) => `${p.name} (${p.envKey})`);

  checks.push({
    name: "Cloud LLM API keys in environment",
    ok: detectedKeys.length > 0,
    detail:
      detectedKeys.length > 0
        ? detectedKeys.join(", ")
        : "None set in env (Offline Demo Brain & local Ollama/LM Studio still work)",
    hint:
      detectedKeys.length > 0
        ? undefined
        : "Set GEMINI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, or OPENROUTER_API_KEY — or configure in Settings",
  });

  const localServers = await discoverLocalServers();
  checks.push({
    name: "Local LLM servers (Ollama / LM Studio / vLLM)",
    ok: localServers.length > 0,
    detail:
      localServers.length > 0
        ? localServers.map((s) => `${s.name} (${s.models.length} models)`).join(", ")
        : "No local servers detected on default ports",
  });

  return {
    platform,
    sessionType,
    desktop,
    nodeVersion: process.version,
    checks,
    localServers: localServers.map((s) => ({
      name: s.name,
      url: s.url,
      models: s.models,
    })),
  };
}
