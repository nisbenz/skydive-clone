import WebSocket from "ws";
import type { FrameSnapshot, ProviderConfig } from "../../shared/types.js";
import {
  DESKTOP_ACTIONS_TOOL_SCHEMA,
  parseStructuredActionPayload,
  type RealtimeCallbacks,
  type RealtimeLiveProvider,
} from "./base.js";

/**
 * Tier 1 Full-Duplex Realtime Multimodal Adapter for Google Gemini Live API.
 * Streams continuous JPEG screen frames interleaved with live PCM16 audio
 * over a persistent bidirectional WebSocket, receiving low-latency tool calls
 * and spoken audio feedback with instant barge-in support.
 */
export class GeminiLiveProvider implements RealtimeLiveProvider {
  readonly id = "gemini-live";
  private ws: WebSocket | null = null;
  private connected = false;
  private callbacks: RealtimeCallbacks = {};

  constructor(public readonly config: ProviderConfig) {}

  isConnected(): boolean {
    return this.connected && this.ws?.readyState === WebSocket.OPEN;
  }

  async connect(
    systemPrompt: string,
    callbacks: RealtimeCallbacks
  ): Promise<void> {
    if (!this.config.apiKey) {
      throw new Error("Gemini API key is required for Gemini Live.");
    }
    this.disconnect();
    this.callbacks = callbacks;

    const url = `${this.config.baseUrl}?key=${encodeURIComponent(this.config.apiKey)}`;
    const modelName = this.config.model.startsWith("models/")
      ? this.config.model
      : `models/${this.config.model}`;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;

      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error("Gemini Live connection timed out"));
      }, 12_000);

      ws.on("open", () => {
        const setupMsg = {
          setup: {
            model: modelName,
            generationConfig: {
              responseModalities: ["AUDIO", "TEXT"],
              temperature: this.config.temperature ?? 0.2,
            },
            systemInstruction: {
              parts: [{ text: systemPrompt }],
            },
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
          },
        };
        ws.send(JSON.stringify(setupMsg));
      });

      ws.on("message", (data: WebSocket.RawData) => {
        try {
          const msg = JSON.parse(data.toString("utf8")) as Record<string, unknown>;

          if (msg["setupComplete"]) {
            clearTimeout(timeout);
            this.connected = true;
            this.callbacks.onConnected?.();
            resolve();
            return;
          }

          // Tool call from live model
          const toolCall = msg["toolCall"] as
            | {
                functionCalls?: Array<{
                  id?: string;
                  name?: string;
                  args?: Record<string, unknown>;
                }>;
              }
            | undefined;

          if (toolCall?.functionCalls) {
            for (const fc of toolCall.functionCalls) {
              if (fc.args) {
                const parsed = parseStructuredActionPayload(fc.args);
                if (parsed.actions.length > 0) {
                  this.callbacks.onActions?.(parsed.actions, fc.id);
                }
              }
            }
          }

          // Streaming text & audio output
          const serverContent = msg["serverContent"] as
            | {
                modelTurn?: {
                  parts?: Array<{
                    text?: string;
                    inlineData?: { mimeType?: string; data?: string };
                  }>;
                };
              }
            | undefined;

          if (serverContent?.modelTurn?.parts) {
            for (const part of serverContent.modelTurn.parts) {
              if (part.text) {
                this.callbacks.onTranscript?.("assistant", part.text);
              }
              if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/")) {
                this.callbacks.onAudioChunk?.(
                  part.inlineData.data,
                  part.inlineData.mimeType
                );
              }
            }
          }
        } catch (err) {
          this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      });

      ws.on("error", (err) => {
        clearTimeout(timeout);
        this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
        if (!this.connected) reject(err);
      });

      ws.on("close", (_code, reason) => {
        clearTimeout(timeout);
        this.connected = false;
        this.callbacks.onDisconnected?.(reason.toString("utf8") || "closed");
      });
    });
  }

  sendFrame(frame: FrameSnapshot): void {
    if (!this.isConnected()) return;
    this.ws!.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [
            {
              mimeType: frame.mimeType,
              data: frame.base64,
            },
          ],
        },
      })
    );
  }

  sendAudioPcm16(base64Pcm16: string): void {
    if (!this.isConnected()) return;
    this.ws!.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [
            {
              mimeType: "audio/pcm;rate=16000",
              data: base64Pcm16,
            },
          ],
        },
      })
    );
  }

  sendText(text: string): void {
    if (!this.isConnected()) return;
    this.ws!.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text }] }],
          turnComplete: true,
        },
      })
    );
  }

  sendToolResult(callId: string, result: Record<string, unknown>): void {
    if (!this.isConnected()) return;
    this.ws!.send(
      JSON.stringify({
        toolResponse: {
          functionResponses: [
            {
              id: callId,
              name: DESKTOP_ACTIONS_TOOL_SCHEMA.name,
              response: result,
            },
          ],
        },
      })
    );
  }

  interrupt(): void {
    if (!this.isConnected()) return;
    // Sending an empty client turn signals barge-in interruption to Gemini Live
    this.ws!.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "[User interrupted — stop current action]" }] }],
          turnComplete: true,
        },
      })
    );
  }

  disconnect(): void {
    this.connected = false;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
