import type {
  ActivityEntry,
  CursorSpeedMode,
  DoctorReport,
  OverlayState,
  ProviderPreset,
  SessionStatus,
  SkillDefinition,
  SkylineConfig,
} from "./types.js";

export const IPC = {
  GET_STATE: "skyline:get-state",
  GET_CONFIG: "skyline:get-config",
  UPDATE_CONFIG: "skyline:update-config",
  GET_PRESETS: "skyline:get-presets",
  GET_SKILLS: "skyline:get-skills",
  TOGGLE_SKILL: "skyline:toggle-skill",
  RUN_GOAL: "skyline:run-goal",
  RUN_DEMO: "skyline:run-demo",
  STOP: "skyline:stop",
  PAUSE: "skyline:pause",
  RESUME: "skyline:resume",
  SET_SPEED: "skyline:set-speed",
  RESOLVE_SAFETY: "skyline:resolve-safety",
  VOICE_PARTIAL: "skyline:voice-partial",
  VOICE_FINAL: "skyline:voice-final",
  VOICE_AUDIO_CHUNK: "skyline:voice-audio-chunk",
  TOGGLE_MIC: "skyline:toggle-mic",
  RESIZE_WIDGET: "skyline:resize-widget",
  CLOSE_BAR: "skyline:close-bar",
  QUIT_APP: "skyline:quit-app",
  SET_OVERLAY_INTERACTIVE: "skyline:set-overlay-interactive",
  RUN_DOCTOR: "skyline:run-doctor",
  DISCOVER_LOCAL: "skyline:discover-local",
  GET_MCP_INFO: "skyline:get-mcp-info",
  TEST_OVERLAY_PING: "skyline:test-overlay-ping",
  CAPTURE_PREVIEW: "skyline:capture-preview",
  CLEAR_OVERLAY: "skyline:clear-overlay",

  // Main -> Renderer push channels
  EVENT_OVERLAY: "skyline:event:overlay",
  EVENT_ACTIVITY: "skyline:event:activity",
  EVENT_STATUS: "skyline:event:status",
  EVENT_FRAME: "skyline:event:frame",
  EVENT_CONFIG: "skyline:event:config",
  EVENT_SPEAK: "skyline:event:speak",
  EVENT_VOICE_LEVEL: "skyline:event:voice-level",
  EVENT_VOICE_STATUS: "skyline:event:voice-status",
} as const;

export interface McpConnectionInfo {
  bridgeUrl: string;
  bridgeRunning: boolean;
  mcpServerPath: string;
  claudeCliCommand: string;
  mcpJsonSnippet: string;
}

export interface LocalServerInfo {
  name: string;
  providerId: string;
  url: string;
  models: string[];
}

export interface SkylineStateSnapshot {
  status: SessionStatus;
  goal: string;
  micActive: boolean;
  overlay: OverlayState;
  activities: ActivityEntry[];
  config: SkylineConfig;
  latestFrameDataUrl?: string;
}

export interface SkylineRendererAPI {
  getState(): Promise<SkylineStateSnapshot>;
  getConfig(): Promise<SkylineConfig>;
  updateConfig(partial: Partial<SkylineConfig>): Promise<SkylineConfig>;
  getPresets(): Promise<ProviderPreset[]>;
  getSkills(): Promise<SkillDefinition[]>;
  toggleSkill(id: string, enabled: boolean): Promise<SkillDefinition[]>;
  runGoal(goal: string): Promise<void>;
  runDemo(): Promise<void>;
  stop(reason?: string): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  setSpeed(mode: CursorSpeedMode): Promise<void>;
  resolveSafety(reviewId: string, approved: boolean): Promise<void>;
  sendVoicePartial(text: string): Promise<void>;
  sendVoiceFinal(text: string): Promise<void>;
  sendAudioChunk(base64Pcm16: string): Promise<void>;
  toggleMic(active?: boolean): Promise<boolean>;
  resizeWidget(width: number, height: number): Promise<void>;
  closeBar(): Promise<void>;
  quitApp(): Promise<void>;
  setOverlayInteractive(interactive: boolean): Promise<void>;
  runDoctor(): Promise<DoctorReport>;
  discoverLocal(): Promise<LocalServerInfo[]>;
  getMcpInfo(): Promise<McpConnectionInfo>;
  testOverlayPing(): Promise<void>;
  capturePreview(): Promise<string | null>;
  clearOverlay(): Promise<void>;

  onOverlay(cb: (state: OverlayState) => void): () => void;
  onActivity(cb: (entry: ActivityEntry) => void): () => void;
  onStatus(cb: (payload: { status: SessionStatus; goal: string; micActive: boolean }) => void): () => void;
  onFrame(cb: (dataUrl: string) => void): () => void;
  onConfig(cb: (config: SkylineConfig) => void): () => void;
  onSpeak(cb: (text: string) => void): () => void;
  onVoiceLevel(cb: (payload: { level: number; speaking: boolean }) => void): () => void;
  onVoiceStatus(cb: (payload: { message: string; transcript?: string; latencyMs?: number }) => void): () => void;
}

declare global {
  interface Window {
    skyline: SkylineRendererAPI;
  }
}
