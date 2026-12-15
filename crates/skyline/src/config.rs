use std::path::{Path, PathBuf};
use tokio::process::Command;

use crate::types::{
    CursorSpeedMode, DoctorCheck, DoctorReport, EngineMode, LocalServerInfo, PrivacyConfig,
    ProviderConfig, ProviderPreset, SafetyConfig, SkylineConfig, VoiceConfig,
};

pub fn config_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        return PathBuf::from(xdg).join("skyline");
    }
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("skyline")
}

pub fn config_path() -> PathBuf {
    config_dir().join("config.json")
}

pub fn provider_catalog() -> Vec<ProviderPreset> {
    vec![
        ProviderPreset {
            id: "claude-code".into(),
            name: "Claude Code CLI (Zero API Key)".into(),
            protocol: "cli-agent".into(),
            base_url: "cli://claude".into(),
            default_model: "haiku".into(),
            models: vec!["haiku".into(), "sonnet".into(), "opus".into()],
            env_key: None,
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: true,
            description: "Uses your locally signed-in `claude` CLI as a real multimodal desktop brain with zero API keys.".into(),
        },
        ProviderPreset {
            id: "demo".into(),
            name: "Offline Demo Brain (No API Key)".into(),
            protocol: "demo".into(),
            base_url: "local://demo".into(),
            default_model: "skyline-demo-v1".into(),
            models: vec!["skyline-demo-v1".into()],
            env_key: None,
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: true,
            description: "Built-in interactive tour demonstrating cursor motion, overlays, To-Do plan, and safety countdown.".into(),
        },
        ProviderPreset {
            id: "gemini-live".into(),
            name: "Google Gemini Live (Realtime Video + Audio)".into(),
            protocol: "gemini-live".into(),
            base_url: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent".into(),
            default_model: "gemini-2.5-flash-native-audio-preview".into(),
            models: vec!["gemini-2.5-flash-native-audio-preview".into(), "gemini-2.0-flash-live-001".into(), "gemini-4-live".into()],
            env_key: Some("GEMINI_API_KEY".into()),
            supports_realtime: true,
            supports_vision: true,
            supports_audio: true,
            is_local: false,
            description: "Tier-1 full-duplex WebSocket streaming: continuous live audio + screen frames + tool calls.".into(),
        },
        ProviderPreset {
            id: "openai-realtime".into(),
            name: "OpenAI Realtime API (Voice + Frames)".into(),
            protocol: "openai-realtime".into(),
            base_url: "wss://api.openai.com/v1/realtime".into(),
            default_model: "gpt-4o-realtime-preview".into(),
            models: vec!["gpt-4o-realtime-preview".into(), "gpt-realtime-2.1".into()],
            env_key: Some("OPENAI_API_KEY".into()),
            supports_realtime: true,
            supports_vision: true,
            supports_audio: true,
            is_local: false,
            description: "Tier-1 full-duplex OpenAI Realtime session with live audio & tool execution.".into(),
        },
        ProviderPreset {
            id: "openai".into(),
            name: "OpenAI (Vision & Tool Calling)".into(),
            protocol: "openai-compatible".into(),
            base_url: "https://api.openai.com/v1".into(),
            default_model: "gpt-4o".into(),
            models: vec!["gpt-4o".into(), "gpt-4o-mini".into(), "gpt-5".into()],
            env_key: Some("OPENAI_API_KEY".into()),
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: false,
            description: "Official OpenAI Chat Completions API with vision and batched tool calls.".into(),
        },
        ProviderPreset {
            id: "anthropic".into(),
            name: "Anthropic Claude (Native Messages API)".into(),
            protocol: "anthropic".into(),
            base_url: "https://api.anthropic.com/v1".into(),
            default_model: "claude-sonnet-4-20250514".into(),
            models: vec!["claude-sonnet-4-20250514".into(), "claude-3-5-haiku-latest".into()],
            env_key: Some("ANTHROPIC_API_KEY".into()),
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: false,
            description: "Native Anthropic Messages API with precision visual UI grounding.".into(),
        },
        ProviderPreset {
            id: "gemini".into(),
            name: "Google Gemini (GenerateContent API)".into(),
            protocol: "gemini".into(),
            base_url: "https://generativelanguage.googleapis.com/v1beta".into(),
            default_model: "gemini-2.5-flash".into(),
            models: vec!["gemini-2.5-flash".into(), "gemini-2.5-pro".into()],
            env_key: Some("GEMINI_API_KEY".into()),
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: false,
            description: "Fast multimodal Gemini models with native 0..1000 spatial grounding.".into(),
        },
        ProviderPreset {
            id: "openrouter".into(),
            name: "OpenRouter (200+ Models)".into(),
            protocol: "openai-compatible".into(),
            base_url: "https://openrouter.ai/api/v1".into(),
            default_model: "google/gemini-2.5-flash".into(),
            models: vec!["google/gemini-2.5-flash".into(), "anthropic/claude-sonnet-4".into(), "qwen/qwen2.5-vl-72b-instruct".into()],
            env_key: Some("OPENROUTER_API_KEY".into()),
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: false,
            description: "Unified gateway to Claude, GPT, Gemini, Qwen-VL, and UI-TARS.".into(),
        },
        ProviderPreset {
            id: "ollama".into(),
            name: "Ollama (Local Vision Models)".into(),
            protocol: "openai-compatible".into(),
            base_url: "http://127.0.0.1:11434/v1".into(),
            default_model: "qwen2.5vl:3b".into(),
            models: vec!["qwen2.5vl:3b".into(), "qwen2.5vl:7b".into(), "qwen3-vl:4b".into()],
            env_key: None,
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: true,
            description: "100% local & private vision models running via Ollama.".into(),
        },
        ProviderPreset {
            id: "lmstudio".into(),
            name: "LM Studio (Local Server)".into(),
            protocol: "openai-compatible".into(),
            base_url: "http://127.0.0.1:1234/v1".into(),
            default_model: "qwen2.5-vl-7b-instruct".into(),
            models: vec!["qwen2.5-vl-7b-instruct".into()],
            env_key: None,
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: true,
            description: "Connect to any vision model loaded locally in LM Studio.".into(),
        },
        ProviderPreset {
            id: "vllm".into(),
            name: "vLLM / llama.cpp (Local)".into(),
            protocol: "openai-compatible".into(),
            base_url: "http://127.0.0.1:8080/v1".into(),
            default_model: "Qwen/Qwen2.5-VL-7B-Instruct".into(),
            models: vec!["Qwen/Qwen2.5-VL-7B-Instruct".into()],
            env_key: None,
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: true,
            description: "High-throughput local OpenAI-compatible inference server.".into(),
        },
        ProviderPreset {
            id: "groq".into(),
            name: "Groq (Ultra-Fast Cloud)".into(),
            protocol: "openai-compatible".into(),
            base_url: "https://api.groq.com/openai/v1".into(),
            default_model: "meta-llama/llama-4-scout-17b-16e-instruct".into(),
            models: vec!["meta-llama/llama-4-scout-17b-16e-instruct".into()],
            env_key: Some("GROQ_API_KEY".into()),
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: false,
            description: "Sub-second LPU vision inference on Groq Cloud.".into(),
        },
        ProviderPreset {
            id: "xai".into(),
            name: "xAI (Grok Vision)".into(),
            protocol: "openai-compatible".into(),
            base_url: "https://api.x.ai/v1".into(),
            default_model: "grok-2-vision-latest".into(),
            models: vec!["grok-2-vision-latest".into()],
            env_key: Some("XAI_API_KEY".into()),
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: false,
            description: "xAI Grok multimodal models.".into(),
        },
        ProviderPreset {
            id: "mistral".into(),
            name: "Mistral (Pixtral Vision)".into(),
            protocol: "openai-compatible".into(),
            base_url: "https://api.mistral.ai/v1".into(),
            default_model: "pixtral-large-latest".into(),
            models: vec!["pixtral-large-latest".into()],
            env_key: Some("MISTRAL_API_KEY".into()),
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: false,
            description: "Mistral Pixtral multimodal vision models.".into(),
        },
        ProviderPreset {
            id: "custom".into(),
            name: "Custom OpenAI-Compatible Endpoint".into(),
            protocol: "openai-compatible".into(),
            base_url: "http://127.0.0.1:8000/v1".into(),
            default_model: "default".into(),
            models: vec!["default".into()],
            env_key: Some("SKYLINE_API_KEY".into()),
            supports_realtime: false,
            supports_vision: true,
            supports_audio: false,
            is_local: false,
            description: "Plug in ANY custom OpenAI-compatible LLM endpoint.".into(),
        },
    ]
}

pub fn default_config() -> SkylineConfig {
    let catalog = provider_catalog();
    let mut provider = ProviderConfig {
        provider_id: "demo".into(),
        protocol: "demo".into(),
        model: "skyline-demo-v1".into(),
        base_url: "local://demo".into(),
        api_key: None,
        temperature: 0.2,
        max_tokens: 1024,
    };

    let mut found_cloud = false;
    for p in &catalog {
        if !p.supports_realtime {
            if let Some(env_key) = &p.env_key {
                if std::env::var(env_key).is_ok() {
                    provider = ProviderConfig {
                        provider_id: p.id.clone(),
                        protocol: p.protocol.clone(),
                        model: p.default_model.clone(),
                        base_url: p.base_url.clone(),
                        api_key: None,
                        temperature: 0.2,
                        max_tokens: 1024,
                    };
                    found_cloud = true;
                    break;
                }
            }
        }
    }

    if !found_cloud {
        let home_claude = dirs::home_dir()
            .map(|h| h.join(".local/bin/claude"))
            .unwrap_or_default();
        if home_claude.exists() || Path::new("/usr/local/bin/claude").exists() || Path::new("/usr/bin/claude").exists() {
            provider = ProviderConfig {
                provider_id: "claude-code".into(),
                protocol: "cli-agent".into(),
                model: "haiku".into(),
                base_url: "cli://claude".into(),
                api_key: None,
                temperature: 0.2,
                max_tokens: 1024,
            };
        }
    }

    SkylineConfig {
        provider,
        engine_mode: EngineMode::Auto,
        cursor_speed: CursorSpeedMode::Fastest,
        capture_fps: 2.0,
        max_image_width: 1248,
        jpeg_quality: 58,
        max_steps_per_goal: 16,
        mouse_takeover_enabled: true,
        mouse_takeover_threshold_px: 55.0,
        toggle_hotkey: "CommandOrControl+Shift+Space".into(),
        safety: SafetyConfig {
            enabled: true,
            countdown_seconds: 5,
            secondary_judge_enabled: false,
            custom_confirm_patterns: Vec::new(),
            custom_block_patterns: Vec::new(),
        },
        voice: VoiceConfig {
            enabled: true,
            engine: "local-whisper".into(),
            whisper_model: Some("tiny.en".into()),
            language: "en".into(),
            wake_word: String::new(),
            tts_enabled: false,
            early_start: true,
        },
        privacy: PrivacyConfig {
            frames_in_memory_only: true,
            save_text_transcripts: true,
            mask_sensitive_apps: true,
            sensitive_app_patterns: vec![
                "1password".into(),
                "bitwarden".into(),
                "keepass".into(),
                "keychain".into(),
                "lastpass".into(),
            ],
        },
        mcp_servers: Vec::new(),
    }
}

pub fn load_config() -> SkylineConfig {
    let p = config_path();
    if let Ok(raw) = std::fs::read_to_string(&p) {
        if let Ok(cfg) = serde_json::from_str::<SkylineConfig>(&raw) {
            return cfg;
        }
    }
    default_config()
}

pub fn save_config(cfg: &SkylineConfig) -> anyhow::Result<()> {
    let p = config_path();
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(p, serde_json::to_string_pretty(cfg)?)?;
    Ok(())
}

pub async fn discover_local_servers() -> Vec<LocalServerInfo> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(800))
        .build()
        .unwrap_or_default();

    let mut out = Vec::new();
    let probes = [
        ("Ollama", "ollama", "http://127.0.0.1:11434/api/tags", "http://127.0.0.1:11434/v1", true),
        ("LM Studio", "lmstudio", "http://127.0.0.1:1234/v1/models", "http://127.0.0.1:1234/v1", false),
        ("vLLM / llama.cpp", "vllm", "http://127.0.0.1:8080/v1/models", "http://127.0.0.1:8080/v1", false),
    ];

    for (name, pid, probe_url, api_url, is_ollama) in probes {
        if let Ok(res) = client.get(probe_url).send().await {
            if res.status().is_success() {
                if let Ok(v) = res.json::<serde_json::Value>().await {
                    let models: Vec<String> = if is_ollama {
                        v["models"]
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .filter_map(|m| m["name"].as_str().map(String::from))
                                    .collect()
                            })
                            .unwrap_or_default()
                    } else {
                        v["data"]
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .filter_map(|m| m["id"].as_str().map(String::from))
                                    .collect()
                            })
                            .unwrap_or_default()
                    };
                    out.push(LocalServerInfo {
                        name: name.into(),
                        provider_id: pid.into(),
                        url: api_url.into(),
                        models,
                    });
                }
            }
        }
    }
    out
}

async fn has_bin(cmd: &str) -> bool {
    let checker = if cfg!(target_os = "windows") { "where" } else { "which" };
    Command::new(checker)
        .arg(cmd)
        .output()
        .await
        .map(|o| o.status.success())
        .unwrap_or(false)
}

pub async fn run_doctor(native_wayland_status: (bool, bool)) -> DoctorReport {
    let mut checks = Vec::new();
    let platform = std::env::consts::OS.to_string();
    let session_type = std::env::var("XDG_SESSION_TYPE").unwrap_or_else(|_| platform.clone());
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_else(|_| platform.clone());

    if cfg!(target_os = "linux") {
        let is_wayland = session_type == "wayland" || std::env::var("WAYLAND_DISPLAY").is_ok();
        if is_wayland {
            let has_grim = has_bin("grim").await;
            checks.push(DoctorCheck {
                name: "Screen capture (grim)".into(),
                ok: has_grim,
                detail: if has_grim {
                    "Available (in-memory Wayland capture)".into()
                } else {
                    "Not installed".into()
                },
                hint: if has_grim { None } else { Some("Install grim".into()) },
            });
            checks.push(DoctorCheck {
                name: "Rust Native Wayland Virtual Pointer".into(),
                ok: native_wayland_status.0,
                detail: if native_wayland_status.0 {
                    "Connected to zwlr_virtual_pointer_manager_v1 (<1ms)".into()
                } else {
                    "Not connected (running in virtual or non-wlroots mode)".into()
                },
                hint: None,
            });
            checks.push(DoctorCheck {
                name: "Rust Native Wayland Virtual Keyboard".into(),
                ok: native_wayland_status.1 && has_bin("wl-copy").await,
                detail: if native_wayland_status.1 {
                    "Connected to zwp_virtual_keyboard_manager_v1 + wl-copy".into()
                } else {
                    "Virtual keyboard unavailable".into()
                },
                hint: None,
            });
        } else {
            let has_xdo = has_bin("xdotool").await;
            checks.push(DoctorCheck {
                name: "X11 Input (xdotool)".into(),
                ok: has_xdo,
                detail: if has_xdo { "Available".into() } else { "Not installed".into() },
                hint: if has_xdo { None } else { Some("Install xdotool".into()) },
            });
        }
    }

    let voice_py = config_dir().join("voice-venv/bin/python");
    let home_voice_py = dirs::home_dir()
        .map(|h| h.join(".config/skyline/voice-venv/bin/python"))
        .unwrap_or_default();
    let voice_ok = (voice_py.exists() || home_voice_py.exists())
        && (has_bin("parec").await || !cfg!(target_os = "linux"));
    checks.push(DoctorCheck {
        name: "Local Offline Voice (faster-whisper)".into(),
        ok: voice_ok,
        detail: if voice_ok {
            "Ready (100% offline tiny.en Whisper ~100ms + PipeWire/PulseAudio mic)".into()
        } else {
            "Not configured".into()
        },
        hint: None,
    });

    let has_claude = has_bin("claude").await;
    checks.push(DoctorCheck {
        name: "Zero-API-Key Claude Code CLI Brain".into(),
        ok: has_claude,
        detail: if has_claude {
            "Available (`claude` CLI detected)".into()
        } else {
            "Not installed".into()
        },
        hint: None,
    });

    let local_servers = discover_local_servers().await;
    checks.push(DoctorCheck {
        name: "Local LLM Servers (Ollama / LM Studio / vLLM)".into(),
        ok: !local_servers.is_empty(),
        detail: if local_servers.is_empty() {
            "None detected on default ports".into()
        } else {
            local_servers
                .iter()
                .map(|s| format!("{} ({} models)", s.name, s.models.len()))
                .collect::<Vec<_>>()
                .join(", ")
        },
        hint: None,
    });

    DoctorReport {
        platform,
        session_type,
        desktop,
        runtime: format!("Skyline Rust v{}", env!("CARGO_PKG_VERSION")),
        checks,
        local_servers,
    }
}
