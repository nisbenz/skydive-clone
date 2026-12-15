import WebSocket from "ws";
import type { FrameSnapshot, ProviderConfig } from "../../shared/types.js";
import {
  DESKTOP_ACTIONS_TOOL_SCHEMA,
  parseStructuredActionPayload,
  type RealtimeCallbacks,
  type RealtimeLiveProvider,
} from "./base.js";

/**
 * Tier 1 Full-Duplex Realtime Adapter for OpenAI Realtime API.
 * Supports streaming PCM16 audio, live screen frame injection, tool calls,
 * and sub-100ms response.cancel barge-in.
 */
export class OpenAIRealtimeProvider implements RealtimeLiveProvider {
  readonly id = "openai-realtime";
  private ws: WebSocket | null = null;
  private connected = false;
  private callbacks: RealtimeCallbacks = {};
  private lastFrameSentAt = 0;

  constructor(public readonly config: ProviderConfig) {}

  isConnected(): boolean {
    return this.connected && this.ws?.readyState === WebSocket.OPEN;
  }

  async connect(
    systemPrompt: string,
    callbacks: RealtimeCallbacks
  ): Promise<void> {
    if (!this.config.apiKey) {
      throw new Error("OpenAI API key is required for OpenAI Realtime.");
    }
    this.disconnect();
    this.callbacks = callbacks;

    const url = `${this.config.baseUrl}?model=${encodeURIComponent(this.config.model)}`;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "OpenAI-Beta": "realtime=v1",
        },
      });
      this.ws = ws;

      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error("OpenAI Realtime connection timed out"));
      }, 12_000);

      ws.on("open", () => {
        clearTimeout(timeout);
        this.connected = true;
        ws.send(
          JSON.stringify({
            type: "session.update",
            session: {
              modalities: ["text", "audio"],
              instructions: systemPrompt,
              input_audio_format: "pcm16",
              output_audio_format: "pcm16",
              turn_detection: {
                type: "server_vad",
                threshold: 0.5,
                prefix_padding_ms: 250,
                silence_duration_ms: 450,
              },
              tools: [
                {
                  type: "function",
                  name: DESKTOP_ACTIONS_TOOL_SCHEMA.name,
                  description: DESKTOP_ACTIONS_TOOL_SCHEMA.description,
                  parameters: DESKTOP_ACTIONS_TOOL_SCHEMA.parameters,
                },
              ],
              tool_choice: "auto",
            },
          })
        );
        this.callbacks.onConnected?.();
        resolve();
      });

      ws.on("message", (data: WebSocket.RawData) => {
        try {
          const msg = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
          const type = String(msg["type"] ?? "");

          if (type === "response.function_call_arguments.done") {
            const callId = typeof msg["call_id"] === "string" ? msg["call_id"] : undefined;
            const argsRaw = typeof msg["arguments"] === "string" ? msg["arguments"] : "";
            const parsed = parseStructuredActionPayload(argsRaw);
            if (parsed.actions.length > 0) {
              this.callbacks.onActions?.(parsed.actions, callId);
            }
          } else if (type === "response.audio.delta" && typeof msg["delta"] === "string") {
            this.callbacks.onAudioChunk?.(msg["delta"], "audio/pcm;rate=24000");
          } else if (type === "response.text.delta" && typeof msg["delta"] === "string") {
            this.callbacks.onTranscript?.("assistant", msg["delta"]);
          } else if (
            type === "conversation.item.input_audio_transcription.completed" &&
            typeof msg["transcript"] === "string"
          ) {
            this.callbacks.onTranscript?.("user", msg["transcript"]);
          } else if (type === "error") {
            const errObj = msg["error"] as { message?: string } | undefined;
            this.callbacks.onError?.(new Error(errObj?.message || "OpenAI Realtime error"));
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
    // Throttle frame injections to ~1 fps so conversation context stays crisp
    const now = Date.now();
    if (now - this.lastFrameSentAt < 950) return;
    this.lastFrameSentAt = now;

    this.ws!.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_image",
              image_url: `data:${frame.mimeType};base64,${frame.base64}`,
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
        type: "input_audio_buffer.append",
        audio: base64Pcm16,
      })
    );
  }

  sendText(text: string): void {
    if (!this.isConnected()) return;
    this.ws!.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text }],
        },
      })
    );
    this.ws!.send(JSON.stringify({ type: "response.create" }));
  }

  sendToolResult(callId: string, result: Record<string, unknown>): void {
    if (!this.isConnected()) return;
    this.ws!.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: callId,
          output: JSON.stringify(result),
        },
      })
    );
    this.ws!.send(JSON.stringify({ type: "response.create" }));
  }

  interrupt(): void {
    if (!this.isConnected()) return;
    this.ws!.send(JSON.stringify({ type: "response.cancel" }));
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
