use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CursorSpeedMode {
    Slow,
    Normal,
    Fastest,
}

impl Default for CursorSpeedMode {
    fn default() -> Self {
        Self::Normal
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineMode {
    Auto,
    Live,
    Agent,
    Reflex,
}

impl Default for EngineMode {
    fn default() -> Self {
        Self::Auto
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    Idle,
    Listening,
    Thinking,
    Acting,
    Reviewing,
    Paused,
    Error,
}

impl Default for SessionStatus {
    fn default() -> Self {
        Self::Idle
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

impl Default for MouseButton {
    fn default() -> Self {
        Self::Left
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayBounds {
    pub id: String,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub scale_factor: f64,
    pub primary: bool,
}

impl Default for DisplayBounds {
    fn default() -> Self {
        Self {
            id: "primary".into(),
            name: "Primary Display".into(),
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 1.0,
            primary: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActiveWindowInfo {
    pub app: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameSnapshot {
    pub id: u64,
    pub timestamp: u64,
    pub width: i32,
    pub height: i32,
    pub mime_type: String,
    pub base64: String,
    pub fingerprint: String,
    pub changed_since_last: bool,
    pub active_window: Option<ActiveWindowInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorTrailPoint {
    pub x: i32,
    pub y: i32,
    pub ts: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCursorState {
    pub visible: bool,
    pub x: i32,
    pub y: i32,
    pub clicking: bool,
    pub caption: Option<String>,
    pub trail: Vec<CursorTrailPoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum OverlayShape {
    #[serde(rename_all = "camelCase")]
    Circle {
        id: String,
        x: i32,
        y: i32,
        radius: i32,
        color: Option<String>,
        label: Option<String>,
        ttl_ms: Option<u64>,
        created_at: u64,
    },
    #[serde(rename_all = "camelCase")]
    Box {
        id: String,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        color: Option<String>,
        label: Option<String>,
        ttl_ms: Option<u64>,
        created_at: u64,
    },
    #[serde(rename_all = "camelCase")]
    Arrow {
        id: String,
        from_x: i32,
        from_y: i32,
        to_x: i32,
        to_y: i32,
        color: Option<String>,
        label: Option<String>,
        ttl_ms: Option<u64>,
        created_at: u64,
    },
    #[serde(rename_all = "camelCase")]
    Label {
        id: String,
        x: i32,
        y: i32,
        text: String,
        color: Option<String>,
        ttl_ms: Option<u64>,
        created_at: u64,
    },
    #[serde(rename_all = "camelCase")]
    Spotlight {
        id: String,
        x: i32,
        y: i32,
        radius: i32,
        label: Option<String>,
        ttl_ms: Option<u64>,
        created_at: u64,
    },
}

impl OverlayShape {
    pub fn created_at(&self) -> u64 {
        match self {
            Self::Circle { created_at, .. }
            | Self::Box { created_at, .. }
            | Self::Arrow { created_at, .. }
            | Self::Label { created_at, .. }
            | Self::Spotlight { created_at, .. } => *created_at,
        }
    }

    pub fn ttl_ms(&self) -> Option<u64> {
        match self {
            Self::Circle { ttl_ms, .. }
            | Self::Box { ttl_ms, .. }
            | Self::Arrow { ttl_ms, .. }
            | Self::Label { ttl_ms, .. }
            | Self::Spotlight { ttl_ms, .. } => *ttl_ms,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TodoItem {
    pub id: String,
    pub text: String,
    pub status: String, // "pending" | "active" | "done" | "failed"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentAction {
    Move {
        x: i32,
        y: i32,
        #[serde(default)]
        reason: Option<String>,
    },
    Click {
        x: i32,
        y: i32,
        #[serde(default)]
        button: MouseButton,
        #[serde(default = "default_clicks")]
        clicks: u8,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Drag {
        from_x: i32,
        from_y: i32,
        to_x: i32,
        to_y: i32,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Scroll {
        #[serde(default)]
        x: Option<i32>,
        #[serde(default)]
        y: Option<i32>,
        #[serde(default)]
        delta_x: i32,
        delta_y: i32,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Type {
        text: String,
        #[serde(default)]
        press_enter: bool,
        #[serde(default)]
        reason: Option<String>,
    },
    Key {
        key: String,
        #[serde(default)]
        modifiers: Vec<String>,
        #[serde(default)]
        reason: Option<String>,
    },
    OpenApp {
        app: String,
        #[serde(default)]
        reason: Option<String>,
    },
    CloseApp {
        app: String,
        #[serde(default)]
        reason: Option<String>,
    },
    SwitchWorkspace {
        workspace: String,
        #[serde(default)]
        reason: Option<String>,
    },
    OpenUrl {
        url: String,
        #[serde(default)]
        reason: Option<String>,
    },
    Wait {
        ms: u64,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Annotate {
        shape: String,
        x: i32,
        y: i32,
        #[serde(default)]
        to_x: Option<i32>,
        #[serde(default)]
        to_y: Option<i32>,
        #[serde(default)]
        width: Option<i32>,
        #[serde(default)]
        height: Option<i32>,
        #[serde(default)]
        radius: Option<i32>,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        color: Option<String>,
        #[serde(default)]
        ttl_ms: Option<u64>,
    },
    ClearAnnotations,
    SetTodo {
        items: Vec<TodoItem>,
    },
    Speak {
        text: String,
    },
    McpTool {
        server: String,
        tool: String,
        #[serde(default)]
        arguments: Value,
        #[serde(default)]
        reason: Option<String>,
    },
    Done {
        summary: String,
    },
}

fn default_clicks() -> u8 {
    1
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SafetyDecision {
    Allow,
    Countdown,
    Confirm,
    Block,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RiskLevel {
    Low,
    Medium,
    High,
    Critical,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafetyAssessment {
    pub decision: SafetyDecision,
    pub risk: RiskLevel,
    pub stage: String,
    pub reason: String,
    pub category: String,
    pub countdown_seconds: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingSafetyReview {
    pub id: String,
    pub action: AgentAction,
    pub assessment: SafetyAssessment,
    pub created_at: u64,
    pub expires_at: Option<u64>,
    pub active_app: Option<String>,
    pub window_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayState {
    pub cursor: AgentCursorState,
    pub shapes: Vec<OverlayShape>,
    pub caption: String,
    pub todos: Vec<TodoItem>,
    pub pending_review: Option<PendingSafetyReview>,
    pub status: SessionStatus,
    pub goal: String,
}

impl Default for OverlayState {
    fn default() -> Self {
        Self {
            cursor: AgentCursorState {
                visible: false,
                x: 500,
                y: 500,
                clicking: false,
                caption: None,
                trail: Vec::new(),
            },
            shapes: Vec::new(),
            caption: String::new(),
            todos: Vec::new(),
            pending_review: None,
            status: SessionStatus::Idle,
            goal: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPreset {
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub base_url: String,
    pub default_model: String,
    pub models: Vec<String>,
    pub env_key: Option<String>,
    pub supports_realtime: bool,
    pub supports_vision: bool,
    pub supports_audio: bool,
    pub is_local: bool,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    pub provider_id: String,
    pub protocol: String,
    pub model: String,
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default = "default_temp")]
    pub temperature: f32,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: u32,
}

fn default_temp() -> f32 {
    0.2
}

fn default_max_tokens() -> u32 {
    1024
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafetyConfig {
    pub enabled: bool,
    pub countdown_seconds: u64,
    pub secondary_judge_enabled: bool,
    #[serde(default)]
    pub custom_confirm_patterns: Vec<String>,
    #[serde(default)]
    pub custom_block_patterns: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceConfig {
    pub enabled: bool,
    pub engine: String,
    #[serde(default)]
    pub whisper_model: Option<String>,
    pub language: String,
    pub wake_word: String,
    pub tts_enabled: bool,
    pub early_start: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyConfig {
    pub frames_in_memory_only: bool,
    pub save_text_transcripts: bool,
    pub mask_sensitive_apps: bool,
    pub sensitive_app_patterns: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    #[serde(default)]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDefinition {
    pub id: String,
    pub name: String,
    pub description: String,
    pub triggers: Vec<String>,
    pub instructions: String,
    pub source_path: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkylineConfig {
    pub provider: ProviderConfig,
    pub engine_mode: EngineMode,
    pub cursor_speed: CursorSpeedMode,
    pub capture_fps: f32,
    pub max_image_width: u32,
    pub jpeg_quality: u8,
    pub max_steps_per_goal: usize,
    pub mouse_takeover_enabled: bool,
    pub mouse_takeover_threshold_px: f64,
    pub toggle_hotkey: String,
    pub safety: SafetyConfig,
    pub voice: VoiceConfig,
    pub privacy: PrivacyConfig,
    #[serde(default)]
    pub mcp_servers: Vec<McpServerConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    pub id: String,
    pub timestamp: u64,
    pub kind: String,
    pub title: String,
    pub detail: Option<String>,
    pub latency_ms: Option<f64>,
    pub engine: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheck {
    pub name: String,
    pub ok: bool,
    pub detail: String,
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalServerInfo {
    pub name: String,
    pub provider_id: String,
    pub url: String,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub platform: String,
    pub session_type: String,
    pub desktop: String,
    pub runtime: String,
    pub checks: Vec<DoctorCheck>,
    pub local_servers: Vec<LocalServerInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateSnapshot {
    pub status: SessionStatus,
    pub goal: String,
    pub mic_active: bool,
    pub overlay: OverlayState,
    pub activities: Vec<ActivityEntry>,
    pub config: SkylineConfig,
    pub latest_frame_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum WsEvent {
    Overlay(OverlayState),
    Activity(ActivityEntry),
    Status {
        status: SessionStatus,
        goal: String,
        #[serde(rename = "micActive")]
        mic_active: bool,
    },
    Frame(String),
    Config(SkylineConfig),
    Speak(String),
    VoiceLevel {
        level: f32,
        speaking: bool,
    },
    VoiceStatus {
        message: String,
        transcript: Option<String>,
        #[serde(rename = "latencyMs")]
        latency_ms: Option<u64>,
    },
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
