import type { ProviderConfig } from "../../shared/types.js";
import {
  buildSystemPrompt,
  DESKTOP_ACTIONS_TOOL_SCHEMA,
  parseStructuredActionPayload,
  type LLMProvider,
  type ProviderStepRequest,
  type ProviderStepResponse,
} from "./base.js";

/**
 * Universal OpenAI-compatible Vision + Tool-Calling Adapter.
 * Powers OpenAI, OpenRouter, Ollama, LM Studio, vLLM, Groq, xAI, Mistral,
 * Fireworks, Together, Vercel AI Gateway, and any custom endpoint.
 */
export class OpenAICompatibleProvider implements LLMProvider {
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

    const historyText = request.history
      .slice(-8)
      .map((h) => `[${h.role}] ${h.text}`)
      .join("\n");

    const windowMeta = request.frame.activeWindow
      ? `Active window: ${request.frame.activeWindow.app} — "${request.frame.activeWindow.title}"`
      : "Active window: unknown";

    const userText = [
      `Goal: ${request.goal}`,
      `Step: ${request.stepIndex + 1} / ${request.maxSteps}`,
      windowMeta,
      historyText ? `Recent steps:\n${historyText}` : "",
      "Inspect the current screen and emit the next batch of actions (or done).",
    ]
      .filter(Boolean)
      .join("\n\n");

    const dataUrl = `data:${request.frame.mimeType};base64,${request.frame.base64}`;
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/chat/completions`;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.config.apiKey) {
      headers["Authorization"] = `Bearer ${this.config.apiKey}`;
    }
    if (this.config.providerId === "openrouter") {
      headers["HTTP-Referer"] = "https://github.com/skyline-oss/skyline";
      headers["X-Title"] = "Skyline Desktop Agent";
    }

    const body: Record<string, unknown> = {
      model: this.config.model,
      temperature: this.config.temperature ?? 0.2,
      max_tokens: this.config.maxTokens ?? 1024,
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: [
            { type: "text", text: userText },
            {
              type: "image_url",
              image_url: { url: dataUrl, detail: "high" },
            },
          ],
        },
      ],
      tools: [
        {
          type: "function",
          function: DESKTOP_ACTIONS_TOOL_SCHEMA,
        },
      ],
      tool_choice: "auto",
    };

    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(
        `Provider ${this.config.providerId} (${this.config.model}) returned HTTP ${res.status}: ${errBody.slice(0, 300)}`
      );
    }

    const json = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
    };

    const msg = json.choices?.[0]?.message;
    const toolCall = msg?.tool_calls?.[0];

    let parsed;
    if (toolCall?.function?.arguments) {
      parsed = parseStructuredActionPayload(toolCall.function.arguments);
    } else {
      parsed = parseStructuredActionPayload(msg?.content ?? "");
    }

    return {
      thought: parsed.thought,
      caption: parsed.caption,
      actions: parsed.actions,
      rawText: msg?.content ?? toolCall?.function?.arguments,
      latencyMs: Math.round(performance.now() - started),
    };
  }
}
