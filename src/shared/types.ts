export type CursorSpeedMode = "slow" | "normal" | "fastest";

export type EngineMode = "auto" | "live" | "agent" | "reflex";

export type SessionStatus =
  | "idle"
  | "listening"
  | "thinking"
  | "acting"
  | "reviewing"
  | "paused"
  | "error";

/**
 * Resolution-independent coordinates in [0, 1000] across the active display.
 * Matches modern computer-use VLMs (Qwen-VL, Gemini, UI-TARS, GPT-6.x) so any
 * model can target UI elements regardless of HiDPI or monitor resolution.
 */
export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface DisplayBounds {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  primary: boolean;
}

export interface FrameSnapshot {
  id: number;
  timestamp: number;
  width: number;
  height: number;
  mimeType: "image/jpeg" | "image/png";
  /** Base64 encoded image kept strictly in memory (never written to disk). */
  base64: string;
  /** Lightweight perceptual hash for fast frame-diffing. */
  fingerprint: string;
  changedSinceLast: boolean;
  activeWindow?: {
    title: string;
    app: string;
  };
}

export type MouseButton = "left" | "right" | "middle";

export type OverlayShape =
  | {
      id: string;
      kind: "circle";
      x: number;
      y: number;
      radius: number;
      color?: string;
      label?: string;
      ttlMs?: number;
      createdAt: number;
    }
  | {
      id: string;
      kind: "box";
      x: number;
      y: number;
      width: number;
      height: number;
      color?: string;
      label?: string;
      ttlMs?: number;
      createdAt: number;
    }
  | {
      id: string;
      kind: "arrow";
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      color?: string;
      label?: string;
      ttlMs?: number;
      createdAt: number;
    }
  | {
      id: string;
      kind: "label";
      x: number;
      y: number;
      text: string;
      color?: string;
      ttlMs?: number;
      createdAt: number;
    }
  | {
      id: string;
      kind: "spotlight";
      x: number;
      y: number;
      radius: number;
      label?: string;
      ttlMs?: number;
      createdAt: number;
    };

export interface AgentCursorState {
  visible: boolean;
  /** Normalized 0..1000 */
  x: number;
  y: number;
  clicking: boolean;
  caption?: string;
  trail: Array<{ x: number; y: number; ts: number }>;
}

export interface TodoItem {
  id: string;
  text: string;
  status: "pending" | "active" | "done" | "failed";
}

export type AgentAction =
  | { type: "move"; x: number; y: number; reason?: string }
  | {
      type: "click";
      x: number;
      y: number;
      button?: MouseButton;
      clicks?: 1 | 2 | 3;
      reason?: string;
    }
  | {
      type: "drag";
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      reason?: string;
    }
  | {
      type: "scroll";
      x?: number;
      y?: number;
      deltaX?: number;
      deltaY: number;
      reason?: string;
    }
  | { type: "type"; text: string; pressEnter?: boolean; reason?: string }
  | { type: "key"; key: string; modifiers?: string[]; reason?: string }
  | { type: "open_app"; app: string; reason?: string }
  | { type: "wait"; ms: number; reason?: string }
  | {
      type: "annotate";
      shape:
        | "circle"
        | "box"
        | "arrow"
        | "label"
        | "spotlight";
      x: number;
      y: number;
      toX?: number;
      toY?: number;
      width?: number;
      height?: number;
      radius?: number;
      text?: string;
      color?: string;
      ttlMs?: number;
    }
  | { type: "clear_annotations" }
  | { type: "set_todo"; items: TodoItem[] }
  | { type: "speak"; text: string }
  | {
      type: "mcp_tool";
      server: string;
      tool: string;
      arguments: Record<string, unknown>;
      reason?: string;
    }
  | { type: "done"; summary: string };

export type SafetyDecision = "allow" | "countdown" | "confirm" | "block";

export type RiskLevel = "low" | "medium" | "high" | "critical";

export interface SafetyAssessment {
  decision: SafetyDecision;
  risk: RiskLevel;
  stage: "local-guard" | "secondary-judge";
  reason: string;
  category: string;
  countdownSeconds?: number;
}

export interface PendingSafetyReview {
  id: string;
  action: AgentAction;
  assessment: SafetyAssessment;
  createdAt: number;
  expiresAt?: number;
  activeApp?: string;
  windowTitle?: string;
}

export type ProviderProtocol =
  | "demo"
  | "cli-agent"
  | "openai-compatible"
  | "anthropic"
  | "gemini"
  | "gemini-live"
  | "openai-realtime";

export interface ProviderPreset {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  envKey?: string;
  supportsRealtime: boolean;
  supportsVision: boolean;
  supportsAudio: boolean;
  isLocal: boolean;
  description: string;
}

export interface ProviderConfig {
  providerId: string;
  protocol: ProviderProtocol;
  model: string;
  baseUrl: string;
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface SafetyConfig {
  enabled: boolean;
  /** Seconds before auto-continuing on medium-risk countdown actions (e.g. send). */
  countdownSeconds: number;
  /** Enable optional Stage-2 LLM safety judge for ambiguous medium/high risk actions. */
  secondaryJudgeEnabled: boolean;
  secondaryJudgeProvider?: ProviderConfig;
  /** Extra custom regex patterns to always require explicit confirmation. */
  customConfirmPatterns: string[];
  /** Extra custom regex patterns to hard-block. */
  customBlockPatterns: string[];
}

export interface VoiceConfig {
  enabled: boolean;
  engine: "realtime" | "web-speech" | "whisper-api" | "local-whisper";
  whisperEndpoint?: string;
  whisperModel?: string;
  language: string;
  /** Optional wake word (empty = always listening when mic active). */
  wakeWord: string;
  /** Speak agent responses aloud via TTS. */
  ttsEnabled: boolean;
  /** Start acting on partial transcripts before user finishes speaking. */
  earlyStart: boolean;
}

export interface PrivacyConfig {
  /** Strictly keep frames/audio in RAM; never persist screenshots to disk. */
  framesInMemoryOnly: boolean;
  /** Store text-only session transcript locally. */
  saveTextTranscripts: boolean;
  /** Blur or mask password / sensitive app windows before sending frames. */
  maskSensitiveApps: boolean;
  sensitiveAppPatterns: string[];
}

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  enabled: boolean;
}

export interface SkillDefinition {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  instructions: string;
  sourcePath: string;
  enabled: boolean;
}

export interface SkylineConfig {
  provider: ProviderConfig;
  engineMode: EngineMode;
  cursorSpeed: CursorSpeedMode;
  captureFps: number;
  maxImageWidth: number;
  jpegQuality: number;
  maxStepsPerGoal: number;
  /** Pause immediately if physical mouse drifts away from agent cursor. */
  mouseTakeoverEnabled: boolean;
  mouseTakeoverThresholdPx: number;
  toggleHotkey: string;
  safety: SafetyConfig;
  voice: VoiceConfig;
  privacy: PrivacyConfig;
  mcpServers: McpServerConfig[];
}

export interface ActivityEntry {
  id: string;
  timestamp: number;
  kind:
    | "user"
    | "thought"
    | "action"
    | "reflex"
    | "safety"
    | "caption"
    | "system"
    | "error";
  title: string;
  detail?: string;
  latencyMs?: number;
  engine?: "reflex" | "live" | "agent" | "demo";
}

export interface OverlayState {
  cursor: AgentCursorState;
  shapes: OverlayShape[];
  caption: string;
  todos: TodoItem[];
  pendingReview: PendingSafetyReview | null;
  status: SessionStatus;
  goal: string;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  platform: NodeJS.Platform;
  sessionType: string;
  desktop: string;
  nodeVersion: string;
  checks: DoctorCheck[];
  localServers: Array<{ name: string; url: string; models: string[] }>;
}
