mod config;
mod coordinates;
mod driver;
mod mcp_server;
mod monitor;
mod orchestrator;
mod providers;
mod reflex;
mod safety;
mod server;
mod skills;
mod types;
mod voice;
mod wayland_input;

use clap::{Parser, Subcommand};
use std::path::PathBuf;

use config::{discover_local_servers, load_config, provider_catalog, run_doctor};
use driver::DesktopDriver;
use mcp_server::McpServer;
use orchestrator::SkylineOrchestrator;
use server::{run_http_server, DEFAULT_PORT};

#[derive(Parser)]
#[command(name = "skyline", version, about = "Blazing-fast open-source Skydive clone in Rust")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the Rust HTTP + WebSocket engine, MCP bridge, and Liquid Glass UI server
    Serve {
        #[arg(long, default_value_t = DEFAULT_PORT)]
        port: u16,
        #[arg(long)]
        r#virtual: bool,
        #[arg(long)]
        static_dir: Option<PathBuf>,
        #[arg(long)]
        demo: bool,
    },
    /// Run as a standard MCP JSON-RPC 2.0 stdio server (for Claude Code, Antigravity, Codex, Cursor)
    Mcp {
        #[arg(long)]
        r#virtual: bool,
    },
    /// Run a desktop goal directly from the CLI
    Run {
        #[arg(long)]
        provider: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        r#virtual: bool,
        goal: Vec<String>,
    },
    /// Run the built-in offline Demo Tour (no API key needed)
    Demo,
    /// Diagnose OS capture, native Rust Wayland input, local Whisper voice, and local LLMs
    Doctor,
    /// List all pluggable LLM provider adapters
    Providers,
    /// Discover local Ollama / LM Studio / vLLM servers
    Local,
    /// Print ready-to-paste MCP configs for Claude Code, Antigravity, Cursor
    McpConfig,
    /// Show local-only performance & latency telemetry (gitignored .skyline-monitor/)
    Monitor {
        #[arg(long)]
        json: bool,
    },
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();

    match cli.command {
        Commands::Serve {
            port,
            r#virtual,
            static_dir,
            demo,
        } => {
            let mut cfg = load_config();
            if demo {
                cfg.provider.provider_id = "demo".into();
                cfg.provider.protocol = "demo".into();
                cfg.provider.model = "skyline-demo-v1".into();
                cfg.provider.base_url = "local://demo".into();
            }
            let driver = if r#virtual {
                DesktopDriver::virtual_driver()
            } else {
                DesktopDriver::native_driver()
            };
            let orch = SkylineOrchestrator::new(cfg, driver, None);
            let default_static = static_dir.or_else(|| {
                let d = std::env::current_dir().ok()?.join("dist/renderer");
                if d.exists() { Some(d) } else { None }
            });
            run_http_server(orch, port, default_static).await?;
        }
        Commands::Mcp { r#virtual } => {
            let mut server = McpServer::new(r#virtual);
            server.run_stdio().await?;
        }
        Commands::Run {
            provider,
            model,
            r#virtual,
            goal,
        } => {
            let mut cfg = load_config();
            if let Some(pid) = provider {
                if let Some(p) = provider_catalog().into_iter().find(|x| x.id == pid) {
                    cfg.provider.provider_id = p.id;
                    cfg.provider.protocol = p.protocol;
                    cfg.provider.base_url = p.base_url;
                    cfg.provider.model = p.default_model;
                } else {
                    cfg.provider.provider_id = pid;
                }
            }
            if let Some(m) = model {
                cfg.provider.model = m;
            }
            let driver = if r#virtual {
                DesktopDriver::virtual_driver()
            } else {
                DesktopDriver::native_driver()
            };
            let orch = SkylineOrchestrator::new(cfg.clone(), driver, None);
            let text = goal.join(" ");
            println!(
                "Skyline Rust · provider={} ({}) · driver={}\nGoal: {}",
                cfg.provider.provider_id,
                cfg.provider.model,
                orch.driver.name(),
                text
            );
            let (ok, summary) = orch.run_goal(&text).await;
            println!("Result: {} — {}", if ok { "COMPLETED" } else { "STOPPED" }, summary);
        }
        Commands::Demo => {
            let mut cfg = load_config();
            cfg.safety.countdown_seconds = 2;
            let orch = SkylineOrchestrator::new(cfg, DesktopDriver::virtual_driver(), None);
            let o2 = orch.clone();
            let mut rx = orch.events_tx.subscribe();
            tokio::spawn(async move {
                while let Ok(evt) = rx.recv().await {
                    if let types::WsEvent::Overlay(ov) = evt {
                        if let Some(rev) = ov.pending_review {
                            let _ = o2.resolve_safety(&rev.id, true).await;
                        }
                    } else if let types::WsEvent::Activity(a) = evt {
                        println!(
                            "[{}] {}",
                            a.engine.unwrap_or(a.kind).to_uppercase(),
                            a.title
                        );
                    }
                }
            });
            let (ok, summary) = orch.run_demo_tour().await;
            println!("Demo Result: {} — {}", if ok { "COMPLETED" } else { "STOPPED" }, summary);
        }
        Commands::Doctor => {
            let driver = DesktopDriver::native_driver();
            let wl = match &driver {
                DesktopDriver::Native(n) => n.has_native_wayland_input(),
                DesktopDriver::Virtual(_) => (false, false),
            };
            let rep = run_doctor(wl).await;
            println!(
                "\nSkyline Rust Doctor — {} ({} / {}) · {}\n",
                rep.platform, rep.session_type, rep.desktop, rep.runtime
            );
            for c in rep.checks {
                println!("  {} {}: {}", if c.ok { "✓" } else { "✗" }, c.name, c.detail);
                if let Some(h) = c.hint {
                    println!("      -> {}", h);
                }
            }
            println!();
        }
        Commands::Providers => {
            println!("\nSkyline Pluggable LLM Providers:\n");
            for p in provider_catalog() {
                println!(
                    "  {:16} {:18} {:36} {}",
                    p.id,
                    p.protocol,
                    p.default_model,
                    if p.is_local { "[ZERO-KEY]" } else { "[API KEY]" }
                );
            }
            println!();
        }
        Commands::Local => {
            let servers = discover_local_servers().await;
            if servers.is_empty() {
                println!("No local LLM servers detected.");
            } else {
                for s in servers {
                    println!("{} ({}) -> {:?}", s.name, s.url, s.models);
                }
            }
        }
        Commands::McpConfig => {
            let bin = std::env::current_exe()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|_| "skyline".into());
            println!("\n1) Claude Code:\n   claude mcp add skyline -- {} mcp\n", bin);
            println!(
                "2) Antigravity / Cursor / Windsurf JSON:\n{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "mcpServers": {
                        "skyline": {
                            "command": bin,
                            "args": ["mcp"],
                            "env": { "SKYLINE_BRIDGE_PORT": DEFAULT_PORT.to_string() }
                        }
                    }
                }))?
            );
        }
        Commands::Monitor { json: as_json } => {
            let mon = monitor::LocalPerfMonitor::new();
            let summary = mon.summary_json();
            if as_json {
                println!("{}", serde_json::to_string_pretty(&summary)?);
            } else {
                println!("\nSkyline Local Performance Monitor (gitignored — NEVER pushed upstream)");
                println!("Log file : {}", mon.log_path().display());
                println!("Records  : {}\n", summary["totalRecords"]);
                let stats = &summary["stats"];
                for (label, key) in [
                    ("Voice Transcribe (Whisper)", "voiceTranscribeMs"),
                    ("Voice End-to-End (VAD+STT)", "voiceEndToEndMs"),
                    ("Tier-0 Rust Reflex Total  ", "reflexTotalMs"),
                    ("Screen Capture + Windows  ", "captureMs"),
                    ("LLM Round-Trip            ", "llmMs"),
                    ("Action Execution          ", "actionExecMs"),
                ] {
                    let s = &stats[key];
                    let cnt = s["count"].as_u64().unwrap_or(0);
                    if cnt == 0 {
                        println!("  {} : (no samples yet)", label);
                    } else {
                        println!(
                            "  {} : n={:<3}  min={:>4}ms  p50={:>4}ms  avg={:>4}ms  p95={:>4}ms  max={:>4}ms",
                            label,
                            cnt,
                            s["min"].as_u64().unwrap_or(0),
                            s["p50"].as_u64().unwrap_or(0),
                            s["avg"].as_u64().unwrap_or(0),
                            s["p95"].as_u64().unwrap_or(0),
                            s["max"].as_u64().unwrap_or(0),
                        );
                    }
                }
                if let Some(arr) = summary["recent"].as_array() {
                    if !arr.is_empty() {
                        println!("\nMost recent events:");
                        for e in arr.iter().take(8) {
                            println!(
                                "  [{}] total={}ms  llm={:?}  stt={:?}  warm={:?}  {}",
                                e["kind"].as_str().unwrap_or("?"),
                                e["totalMs"].as_u64().unwrap_or(0),
                                e["llmMs"].as_u64(),
                                e["transcribeMs"].as_u64(),
                                e["warmWorker"].as_bool(),
                                e["goal"].as_str().unwrap_or("")
                            );
                        }
                    }
                }
                println!();
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use coordinates::{build_cursor_path, denormalize_point, normalize_point};
    use providers::parse_structured_actions;
    use reflex::{ControlCommand, ReflexEngine, ReflexMatch};
    use safety::{ActionContext, SafetyEngine};
    use types::{AgentAction, CursorSpeedMode, DisplayBounds, SafetyConfig, SafetyDecision};

    #[test]
    fn test_normalized_coordinates_and_bezier_motion() {
        let d = DisplayBounds {
            id: "1".into(),
            name: "DP-1".into(),
            x: 1920,
            y: 0,
            width: 2560,
            height: 1440,
            scale_factor: 1.0,
            primary: true,
        };
        assert_eq!(normalize_point(1920 + 1280, 720, &d), (500, 500));
        assert_eq!(denormalize_point(500, 500, &d), (3200, 720));

        let slow = build_cursor_path(0, 0, 800, 600, CursorSpeedMode::Slow);
        let fast = build_cursor_path(0, 0, 800, 600, CursorSpeedMode::Fastest);
        assert!(slow.len() > fast.len());
        assert_eq!((slow.last().unwrap().x, slow.last().unwrap().y), (800, 600));
    }

    #[test]
    fn test_reflex_engine_fast_paths() {
        let r = ReflexEngine::new();
        assert!(matches!(
            r.match_control_only("stop!"),
            Some(ReflexMatch::Control { control: ControlCommand::Stop, .. })
        ));
        assert!(matches!(
            r.match_command("go to example.com"),
            Some(ReflexMatch::Actions { .. })
        ));
        assert!(matches!(
            r.match_command("search for rust async"),
            Some(ReflexMatch::Actions { .. })
        ));
        assert!(matches!(
            r.match_command("open up my browser"),
            Some(ReflexMatch::Actions { .. })
        ));
        assert!(matches!(
            r.match_command("new tab"),
            Some(ReflexMatch::Actions { .. })
        ));
    }

    #[tokio::test]
    async fn test_two_stage_safety_engine() {
        let safety = SafetyEngine::new(SafetyConfig {
            enabled: true,
            countdown_seconds: 3,
            secondary_judge_enabled: false,
            custom_confirm_patterns: vec![],
            custom_block_patterns: vec![],
        });

        let wipe = safety
            .assess_local(
                &AgentAction::Type {
                    text: "rm -rf /".into(),
                    press_enter: true,
                    reason: None,
                },
                &ActionContext::default(),
            )
            .await;
        assert_eq!(wipe.decision, SafetyDecision::Block);

        let vault = safety
            .assess_local(
                &AgentAction::Click {
                    x: 500,
                    y: 500,
                    button: types::MouseButton::Left,
                    clicks: 1,
                    reason: None,
                },
                &ActionContext {
                    active_app: Some("1Password".into()),
                    window_title: Some("Vault".into()),
                },
            )
            .await;
        assert_eq!(vault.decision, SafetyDecision::Confirm);

        let send = safety
            .assess_local(
                &AgentAction::Click {
                    x: 720,
                    y: 340,
                    button: types::MouseButton::Left,
                    clicks: 1,
                    reason: Some("Send email to client".into()),
                },
                &ActionContext {
                    active_app: Some("Mail".into()),
                    window_title: Some("Compose".into()),
                },
            )
            .await;
        assert_eq!(send.decision, SafetyDecision::Countdown);
    }

    #[test]
    fn test_action_parser_json_and_fences() {
        let (_, cap, acts) = parse_structured_actions(
            "```json\n{\"caption\":\"Clicking\",\"actions\":[{\"type\":\"click\",\"x\":420,\"y\":120}]}\n```",
        );
        assert_eq!(cap.as_deref(), Some("Clicking"));
        assert_eq!(acts.len(), 1);
    }

    #[tokio::test]
    async fn test_orchestrator_demo_and_mcp_roundtrip() {
        let mut cfg = config::default_config();
        cfg.cursor_speed = CursorSpeedMode::Fastest;
        cfg.safety.countdown_seconds = 2;
        let driver = DesktopDriver::virtual_driver();
        let orch = SkylineOrchestrator::new(cfg, driver.clone(), None);

        let o2 = orch.clone();
        let mut rx = orch.events_tx.subscribe();
        tokio::spawn(async move {
            while let Ok(evt) = rx.recv().await {
                if let types::WsEvent::Overlay(ov) = evt {
                    if let Some(rev) = ov.pending_review {
                        let _ = o2.resolve_safety(&rev.id, true).await;
                    }
                }
            }
        });

        let (ok, _summary) = orch.run_demo_tour().await;
        assert!(ok);
        let actions = driver.recorded_actions().await;
        assert!(actions.iter().any(|a| a.method == "click"));

        // Verify Rust MCP JSON-RPC server
        let mut mcp = McpServer::new(true);
        let init = mcp
            .handle_message(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}))
            .await
            .unwrap();
        assert_eq!(init["result"]["serverInfo"]["name"], "skyline-mcp-rust");

        let tools = mcp
            .handle_message(&serde_json::json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}))
            .await
            .unwrap();
        assert!(tools["result"]["tools"].as_array().unwrap().len() >= 8);
    }
}
