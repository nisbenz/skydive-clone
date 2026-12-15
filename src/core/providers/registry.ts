import type { ProviderConfig, ProviderPreset } from "../../shared/types.js";
import type { LLMProvider, RealtimeLiveProvider } from "./base.js";
import { PROVIDER_CATALOG, findPreset } from "./catalog.js";
import { OpenAICompatibleProvider } from "./openai-compat.js";
import { AnthropicProvider } from "./anthropic.js";
import { GeminiProvider } from "./gemini.js";
import { GeminiLiveProvider } from "./gemini-live.js";
import { OpenAIRealtimeProvider } from "./openai-realtime.js";
import { DemoBrainProvider } from "./demo-brain.js";
import { CliAgentProvider } from "./cli-agent.js";

export type ProviderFactory = (config: ProviderConfig) => LLMProvider;

/**
 * Pluggable LLM Provider Registry.
 * Supports every built-in protocol AND custom runtime provider plugins.
 */
export class ProviderRegistry {
  private customFactories = new Map<string, ProviderFactory>();

  register(protocolOrId: string, factory: ProviderFactory): void {
    this.customFactories.set(protocolOrId, factory);
  }

  listPresets(): ProviderPreset[] {
    return PROVIDER_CATALOG;
  }

  resolveApiKey(config: ProviderConfig): string | undefined {
    if (config.apiKey && config.apiKey.trim()) return config.apiKey.trim();
    const preset = findPreset(config.providerId);
    if (preset?.envKey && process.env[preset.envKey]) {
      return process.env[preset.envKey];
    }
    return process.env["SKYLINE_API_KEY"];
  }

  createStepProvider(config: ProviderConfig): LLMProvider {
    const resolved: ProviderConfig = {
      ...config,
      apiKey: this.resolveApiKey(config),
    };

    const custom =
      this.customFactories.get(resolved.providerId) ??
      this.customFactories.get(resolved.protocol);
    if (custom) return custom(resolved);

    switch (resolved.protocol) {
      case "demo":
        return new DemoBrainProvider(resolved);
      case "cli-agent":
        return new CliAgentProvider(resolved);
      case "anthropic":
        return new AnthropicProvider(resolved);
      case "gemini":
        return new GeminiProvider(resolved);
      case "gemini-live":
        // Fallback step provider if user invokes step loop on a live preset
        return new GeminiProvider({
          ...resolved,
          protocol: "gemini",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          model: "gemini-2.5-flash",
        });
      case "openai-realtime":
        return new OpenAICompatibleProvider({
          ...resolved,
          protocol: "openai-compatible",
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4o",
        });
      case "openai-compatible":
      default:
        return new OpenAICompatibleProvider(resolved);
    }
  }

  createRealtimeProvider(config: ProviderConfig): RealtimeLiveProvider | null {
    const resolved: ProviderConfig = {
      ...config,
      apiKey: this.resolveApiKey(config),
    };

    if (resolved.protocol === "gemini-live") {
      return new GeminiLiveProvider(resolved);
    }
    if (resolved.protocol === "openai-realtime") {
      return new OpenAIRealtimeProvider(resolved);
    }
    return null;
  }
}

export interface DiscoveredLocalServer {
  name: string;
  providerId: string;
  url: string;
  models: string[];
}

/**
 * Probes common local LLM servers (Ollama, LM Studio, vLLM/llama.cpp) in parallel
 * with a short timeout so the UI & CLI can auto-discover local vision models.
 */
export async function discoverLocalServers(): Promise<DiscoveredLocalServer[]> {
  const probes: Array<{
    name: string;
    providerId: string;
    probeUrl: string;
    apiUrl: string;
    parseModels: (json: unknown) => string[];
  }> = [
    {
      name: "Ollama",
      providerId: "ollama",
      probeUrl: "http://127.0.0.1:11434/api/tags",
      apiUrl: "http://127.0.0.1:11434/v1",
      parseModels: (j) => {
        const obj = j as { models?: Array<{ name?: string }> };
        return (obj.models ?? []).map((m) => m.name ?? "").filter(Boolean);
      },
    },
    {
      name: "LM Studio",
      providerId: "lmstudio",
      probeUrl: "http://127.0.0.1:1234/v1/models",
      apiUrl: "http://127.0.0.1:1234/v1",
      parseModels: (j) => {
        const obj = j as { data?: Array<{ id?: string }> };
        return (obj.data ?? []).map((m) => m.id ?? "").filter(Boolean);
      },
    },
    {
      name: "vLLM / llama.cpp",
      providerId: "vllm",
      probeUrl: "http://127.0.0.1:8080/v1/models",
      apiUrl: "http://127.0.0.1:8080/v1",
      parseModels: (j) => {
        const obj = j as { data?: Array<{ id?: string }> };
        return (obj.data ?? []).map((m) => m.id ?? "").filter(Boolean);
      },
    },
  ];

  const results = await Promise.all(
    probes.map(async (p) => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 900);
        const res = await fetch(p.probeUrl, { signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) return null;
        const json = await res.json();
        return {
          name: p.name,
          providerId: p.providerId,
          url: p.apiUrl,
          models: p.parseModels(json),
        };
      } catch {
        return null;
      }
    })
  );

  return results.filter((r): r is DiscoveredLocalServer => r !== null);
}
