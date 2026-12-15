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
 * Native Google Gemini GenerateContent Adapter (inlineData Vision + Function Calling).
 */
export class GeminiProvider implements LLMProvider {
  readonly id = "gemini";

  constructor(public readonly config: ProviderConfig) {}

  async planStep(
    request: ProviderStepRequest,
    signal?: AbortSignal
  ): Promise<ProviderStepResponse> {
    const started = performance.now();
    if (!this.config.apiKey) {
      throw new Error("Gemini API key is missing. Set GEMINI_API_KEY or configure it in Settings.");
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

    const base = this.config.baseUrl.replace(/\/+$/, "");
    const url = `${base}/models/${encodeURIComponent(this.config.model)}:generateContent?key=${encodeURIComponent(this.config.apiKey)}`;

    const body = {
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                mimeType: request.frame.mimeType,
                data: request.frame.base64,
              },
            },
            {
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
      tools: [
        {
          functionDeclarations: [
            {
              name: DESKTOP_ACTIONS_TOOL_SCHEMA.name,
              description: DESKTOP_ACTIONS_TOOL_SCHEMA.description,
              parameters: DESKTOP_ACTIONS_TOOL_SCHEMA.parameters,
            },
          ],
        },
      ],
      generationConfig: {
        temperature: this.config.temperature ?? 0.2,
        maxOutputTokens: this.config.maxTokens ?? 1024,
      },
    };

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`Gemini returned HTTP ${res.status}: ${errBody.slice(0, 300)}`);
    }

    const json = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name?: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };

    const parts = json.candidates?.[0]?.content?.parts ?? [];
    const fnCall = parts.find((p) => p.functionCall?.args)?.functionCall;
    const text = parts
      .filter((p) => p.text)
      .map((p) => p.text!)
      .join("\n");

    const parsed = fnCall?.args
      ? parseStructuredActionPayload(fnCall.args)
      : parseStructuredActionPayload(text);

    return {
      thought: parsed.thought,
      caption: parsed.caption,
      actions: parsed.actions,
      rawText: text || JSON.stringify(fnCall?.args ?? {}),
      latencyMs: Math.round(performance.now() - started),
    };
  }
}
