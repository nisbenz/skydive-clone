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
 * Native Anthropic Messages API Adapter (Claude Vision + Structured Tool Use).
 */
export class AnthropicProvider implements LLMProvider {
  readonly id = "anthropic";

  constructor(public readonly config: ProviderConfig) {}

  async planStep(
    request: ProviderStepRequest,
    signal?: AbortSignal
  ): Promise<ProviderStepResponse> {
    const started = performance.now();
    if (!this.config.apiKey) {
      throw new Error("Anthropic API key is missing. Set ANTHROPIC_API_KEY or configure it in Settings.");
    }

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

    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/messages`;
    const body = {
      model: this.config.model,
      max_tokens: this.config.maxTokens ?? 1024,
      temperature: this.config.temperature ?? 0.2,
      system: systemPrompt,
      tools: [
        {
          name: DESKTOP_ACTIONS_TOOL_SCHEMA.name,
          description: DESKTOP_ACTIONS_TOOL_SCHEMA.description,
          input_schema: DESKTOP_ACTIONS_TOOL_SCHEMA.parameters,
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: request.frame.mimeType,
                data: request.frame.base64,
              },
            },
            {
              type: "text",
              text: [
                `Goal: ${request.goal}`,
                `Step: ${request.stepIndex + 1} / ${request.maxSteps}`,
                windowMeta,
                historyText ? `Recent steps:\n${historyText}` : "",
              ]
                .filter(Boolean)
                .join("\n\n"),
            },
          ],
        },
      ],
    };

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.config.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`Anthropic returned HTTP ${res.status}: ${errBody.slice(0, 300)}`);
    }

    const json = (await res.json()) as {
      content?: Array<{
        type: string;
        text?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
    };

    const blocks = json.content ?? [];
    const toolBlock = blocks.find((b) => b.type === "tool_use" && b.input);
    const textBlocks = blocks
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text!)
      .join("\n");

    const parsed = toolBlock?.input
      ? parseStructuredActionPayload(toolBlock.input)
      : parseStructuredActionPayload(textBlocks);

    return {
      thought: parsed.thought ?? (textBlocks || undefined),
      caption: parsed.caption,
      actions: parsed.actions,
      rawText: textBlocks || JSON.stringify(toolBlock?.input ?? {}),
      latencyMs: Math.round(performance.now() - started),
    };
  }
}
