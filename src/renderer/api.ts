import type {
  ActivityEntry,
  CursorSpeedMode,
  DoctorReport,
  OverlayState,
  ProviderPreset,
  SessionStatus,
  SkillDefinition,
  SkylineConfig,
} from "../shared/types";
import type {
  LocalServerInfo,
  McpConnectionInfo,
  SkylineStateSnapshot,
} from "../shared/ipc";

type Listener<T> = (payload: T) => void;

const DEFAULT_BASE = "http://127.0.0.1:47821";

function resolveBaseUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get("api");
  if (fromQuery) return fromQuery.replace(/\/+$/, "");
  if (window.location.protocol === "http:" || window.location.protocol === "https:") {
    return window.location.origin;
  }
  return DEFAULT_BASE;
}

/**
 * Unified HTTP + WebSocket client to the compiled Rust Skyline Core Engine.
 * Works identically inside the Electron Floating Liquid Glass Widget AND in
 * standalone browser / autonomous Playwright E2E tests!
 */
class SkylineRustClient {
  private baseUrl: string;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private overlayListeners = new Set<Listener<OverlayState>>();
  private activityListeners = new Set<Listener<ActivityEntry>>();
  private statusListeners = new Set<
    Listener<{ status: SessionStatus; goal: string; micActive: boolean }>
  >();
  private frameListeners = new Set<Listener<string>>();
  private configListeners = new Set<Listener<SkylineConfig>>();
  private speakListeners = new Set<Listener<string>>();
  private voiceLevelListeners = new Set<Listener<{ level: number; speaking: boolean }>>();
  private voiceStatusListeners = new Set<
    Listener<{ message: string; transcript?: string; latencyMs?: number }>
  >();

  constructor() {
    this.baseUrl = resolveBaseUrl();
    this.connectWs();
  }

  private connectWs(): void {
    const wsUrl = this.baseUrl.replace(/^http/, "ws") + "/ws";
    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { event: string; data: unknown };
          switch (msg.event) {
            case "overlay":
              this.overlayListeners.forEach((fn) => fn(msg.data as OverlayState));
              break;
            case "activity":
              this.activityListeners.forEach((fn) => fn(msg.data as ActivityEntry));
              break;
            case "status":
              this.statusListeners.forEach((fn) =>
                fn(msg.data as { status: SessionStatus; goal: string; micActive: boolean })
              );
              break;
            case "frame":
              this.frameListeners.forEach((fn) => fn(msg.data as string));
              break;
            case "config":
              this.configListeners.forEach((fn) => fn(msg.data as SkylineConfig));
              break;
            case "speak":
              this.speakListeners.forEach((fn) => fn(msg.data as string));
              break;
            case "voiceLevel":
              this.voiceLevelListeners.forEach((fn) =>
                fn(msg.data as { level: number; speaking: boolean })
              );
              break;
            case "voiceStatus":
              this.voiceStatusListeners.forEach((fn) =>
                fn(msg.data as { message: string; transcript?: string; latencyMs?: number })
              );
              break;
          }
        } catch {
          // ignore malformed event
        }
      };
      ws.onclose = () => {
        this.ws = null;
        if (!this.reconnectTimer) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connectWs();
          }, 800);
        }
      };
      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      };
    } catch {
      // retry on next timer
    }
  }

  private async getJson<T>(path: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`);
    if (!res.ok) throw new Error(`HTTP ${res.status} on GET ${path}`);
    return (await res.json()) as T;
  }

  private async postJson<T>(path: string, body: unknown = {}): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} on POST ${path}`);
    return (await res.json()) as T;
  }

  getState(): Promise<SkylineStateSnapshot> {
    return this.getJson<SkylineStateSnapshot>("/state");
  }

  getConfig(): Promise<SkylineConfig> {
    return this.getJson<SkylineConfig>("/config");
  }

  updateConfig(partial: Partial<SkylineConfig>): Promise<SkylineConfig> {
    return this.postJson<SkylineConfig>("/config", partial);
  }

  getPresets(): Promise<ProviderPreset[]> {
    return this.getJson<ProviderPreset[]>("/presets");
  }

  getSkills(): Promise<SkillDefinition[]> {
    return this.getJson<SkillDefinition[]>("/skills");
  }

  toggleSkill(id: string, enabled: boolean): Promise<SkillDefinition[]> {
    return this.postJson<SkillDefinition[]>(`/skills/${encodeURIComponent(id)}`, { enabled });
  }

  async runGoal(goal: string): Promise<void> {
    await this.postJson("/goal", { goal });
  }

  async runDemo(): Promise<void> {
    await this.postJson("/demo", {});
  }

  async stop(reason?: string): Promise<void> {
    await this.postJson("/stop", { reason });
  }

  async pause(): Promise<void> {
    await this.postJson("/pause", {});
  }

  async resume(): Promise<void> {
    await this.postJson("/resume", {});
  }

  async setSpeed(mode: CursorSpeedMode): Promise<void> {
    await this.postJson("/speed", { mode });
  }

  async resolveSafety(reviewId: string, approved: boolean): Promise<void> {
    await this.postJson(`/safety/${encodeURIComponent(reviewId)}`, { approved });
  }

  async toggleMic(active?: boolean): Promise<boolean> {
    const res = await this.postJson<{ active: boolean }>("/mic", { active });
    return res.active;
  }

  runDoctor(): Promise<DoctorReport> {
    return this.getJson<DoctorReport>("/doctor");
  }

  discoverLocal(): Promise<LocalServerInfo[]> {
    return this.getJson<LocalServerInfo[]>("/local");
  }

  getMcpInfo(): Promise<McpConnectionInfo> {
    return this.getJson<McpConnectionInfo>("/mcp-info");
  }

  async testOverlayPing(): Promise<void> {
    await this.postJson("/test-overlay", {});
  }

  async capturePreview(): Promise<string | null> {
    const res = await this.postJson<{ frame?: { mimeType: string; base64: string } }>("/see", {});
    if (!res.frame?.base64) return null;
    return `data:${res.frame.mimeType};base64,${res.frame.base64}`;
  }

  async clearOverlay(): Promise<void> {
    await this.postJson("/clear", {});
  }

  async resizeWidget(width: number, height: number): Promise<void> {
    if (window.skyline?.resizeWidget) {
      await window.skyline.resizeWidget(width, height);
    }
  }

  async quitApp(): Promise<void> {
    if (window.skyline?.quitApp) {
      await window.skyline.quitApp();
    }
  }

  onOverlay(cb: Listener<OverlayState>): () => void {
    this.overlayListeners.add(cb);
    return () => this.overlayListeners.delete(cb);
  }
  onActivity(cb: Listener<ActivityEntry>): () => void {
    this.activityListeners.add(cb);
    return () => this.activityListeners.delete(cb);
  }
  onStatus(
    cb: Listener<{ status: SessionStatus; goal: string; micActive: boolean }>
  ): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }
  onFrame(cb: Listener<string>): () => void {
    this.frameListeners.add(cb);
    return () => this.frameListeners.delete(cb);
  }
  onConfig(cb: Listener<SkylineConfig>): () => void {
    this.configListeners.add(cb);
    return () => this.configListeners.delete(cb);
  }
  onSpeak(cb: Listener<string>): () => void {
    this.speakListeners.add(cb);
    return () => this.speakListeners.delete(cb);
  }
  onVoiceLevel(cb: Listener<{ level: number; speaking: boolean }>): () => void {
    this.voiceLevelListeners.add(cb);
    return () => this.voiceLevelListeners.delete(cb);
  }
  onVoiceStatus(
    cb: Listener<{ message: string; transcript?: string; latencyMs?: number }>
  ): () => void {
    this.voiceStatusListeners.add(cb);
    return () => this.voiceStatusListeners.delete(cb);
  }
}

export const skylineApi = new SkylineRustClient();
