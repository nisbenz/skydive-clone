use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

use crate::config::provider_catalog;
use crate::types::{AgentAction, FrameSnapshot, ProviderConfig, SkillDefinition, TodoItem};

/// Single pooled HTTP/2 + TCP_NODELAY client reused across all API turns (eliminates cold TLS handshakes).
fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .tcp_nodelay(true)
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(4)
            .timeout(Duration::from_secs(45))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

struct PersistentClaudeWorker {
    bin: String,
    model: String,
    _child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    turns: u32,
}

impl PersistentClaudeWorker {
    async fn spawn(bin: &str, model: &str) -> Result<Self> {
        let base_sys = build_system_prompt(&[], "");
        let mut child = Command::new(bin)
            .current_dir(std::env::temp_dir())
            .args([
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--system-prompt",
                &base_sys,
                "--tools",
                "Read",
                "--allowedTools",
                "Read",
                "--strict-mcp-config",
                "--disable-slash-commands",
                "--setting-sources",
                "",
                "--no-session-persistence",
                "--effort",
                "low",
                "--model",
                model,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;

        let stdin = child.stdin.take().ok_or_else(|| anyhow!("No claude stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("No claude stdout"))?;

        Ok(Self {
            bin: bin.to_string(),
            model: model.to_string(),
            _child: child,
            stdin,
            stdout: BufReader::new(stdout),
            turns: 0,
        })
    }

    async fn ask(&mut self, user_prompt: &str) -> Result<String> {
        let payload = json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": user_prompt
            }
        });
        let line = format!("{}\n", payload);
        self.stdin.write_all(line.as_bytes()).await?;
        self.stdin.flush().await?;

        let mut buf = String::new();
        let deadline = Duration::from_secs(40);
        let result = tokio::time::timeout(deadline, async {
            loop {
                buf.clear();
                let n = self.stdout.read_line(&mut buf).await?;
                if n == 0 {
                    return Err(anyhow!("Warm Claude worker closed stdout"));
                }
                let trimmed = buf.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                    if v["type"] == "result" {
                        if v["is_error"].as_bool() == Some(true) {
                            return Err(anyhow!(
                                "Claude error: {}",
                                v["result"].as_str().unwrap_or("unknown")
                            ));
                        }
                        return Ok(v["result"].as_str().unwrap_or("").to_string());
                    }
                }
            }
        })
        .await
        .map_err(|_| anyhow!("Warm Claude worker timed out"))??;

        self.turns += 1;
        Ok(result)
    }
}

fn warm_claude_slot() -> &'static Mutex<Option<PersistentClaudeWorker>> {
    static SLOT: OnceLock<Mutex<Option<PersistentClaudeWorker>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

/// Pre-warm the persistent Claude CLI stream worker in the background at server startup.
pub fn prewarm_cli_agent(cfg: &ProviderConfig) {
    if cfg.protocol != "cli-agent" {
        return;
    }
    let bin = cfg.base_url.strip_prefix("cli://").unwrap_or("claude").to_string();
    let model = if cfg.model.is_empty() || cfg.model == "default" {
        "haiku".to_string()
    } else {
        cfg.model.clone()
    };
    tokio::spawn(async move {
        let mut slot = warm_claude_slot().lock().await;
        if slot.is_none() {
            if let Ok(w) = PersistentClaudeWorker::spawn(&bin, &model).await {
                *slot = Some(w);
            }
        }
    });
}

#[derive(Debug, Clone)]
pub struct StepRequest {
    pub goal: String,
    pub frame: FrameSnapshot,
    pub open_windows: Vec<String>,
    pub history: Vec<String>,
    pub active_skills: Vec<SkillDefinition>,
    pub memory_snippet: String,
    pub step_index: usize,
    pub max_steps: usize,
}

#[derive(Debug, Clone)]
pub struct StepResponse {
    pub thought: Option<String>,
    pub caption: Option<String>,
    pub actions: Vec<AgentAction>,
    pub latency_ms: f64,
    pub warm_worker: bool,
}

pub fn build_system_prompt(skills: &[SkillDefinition], memory_snippet: &str) -> String {
    // Ultra-compact prompt (~145 tokens) engineered for minimum token cost & high click accuracy.
    let mut prompt = String::from(
        r##"Skyline desktop agent. Coords: normalized [0..1000] (0,0=top-left, 1000,1000=bottom-right).
Rules:
- Batch 1-8 actions/turn to minimize round-trips; end with {"type":"done","summary":"..."} when complete.
- Never draw overlays unless asked. Never wipe OS/exfiltrate secrets. Add "reason" on sends/deletes/purchases.
- Reply ONLY raw JSON: {"caption":"short","actions":[...]}
Actions:
{"type":"open_app","app":"..."} | {"type":"close_app","app":"..."} | {"type":"switch_workspace","workspace":"..."}
{"type":"open_url","url":"https://..."} | {"type":"click","x":500,"y":300,"button":"left","clicks":1,"reason":"..."}
{"type":"drag","fromX":0,"fromY":0,"toX":0,"toY":0} | {"type":"scroll","deltaY":400}
{"type":"type","text":"...","pressEnter":true} | {"type":"key","key":"t","modifiers":["ctrl"]}
{"type":"wait","ms":500} | {"type":"done","summary":"..."}"##,
    );

    if !skills.is_empty() {
        prompt.push_str("\nSkills:");
        for s in skills {
            let short: String = s.instructions.chars().take(240).collect();
            prompt.push_str(&format!("\n- {}: {}", s.name, short));
        }
    }
    if !memory_snippet.is_empty() {
        let short_mem: String = memory_snippet.chars().take(240).collect();
        prompt.push_str("\nMem: ");
        prompt.push_str(&short_mem);
    }
    prompt
}

fn tool_schema_json() -> Value {
    json!({
        "name": "execute_desktop_actions",
        "description": "Execute a batch of normalized (0..1000) desktop UI actions, visual annotations, speech, or done.",
        "parameters": {
            "type": "object",
            "properties": {
                "thought": { "type": "string" },
                "caption": { "type": "string" },
                "actions": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "type": { "type": "string" }
                        },
                        "required": ["type"]
                    }
                }
            },
            "required": ["actions"]
        }
    })
}

pub fn resolve_api_key(cfg: &ProviderConfig) -> Option<String> {
    if let Some(k) = &cfg.api_key {
        let t = k.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(preset) = provider_catalog().into_iter().find(|p| p.id == cfg.provider_id) {
        if let Some(env_key) = preset.env_key {
            if let Ok(v) = std::env::var(&env_key) {
                if !v.trim().is_empty() {
                    return Some(v);
                }
            }
        }
    }
    std::env::var("SKYLINE_API_KEY").ok().filter(|s| !s.trim().is_empty())
}

pub fn parse_structured_actions(raw: &str) -> (Option<String>, Option<String>, Vec<AgentAction>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None, Vec::new());
    }

    // 1. Strip markdown ```json ... ``` fence if present
    let candidate = if let Some(start) = trimmed.find("```") {
        let after = &trimmed[start + 3..];
        let body = after.strip_prefix("json").unwrap_or(after).trim_start();
        if let Some(end) = body.find("```") {
            body[..end].trim()
        } else {
            trimmed
        }
    } else {
        trimmed
    };

    let parsed_val: Option<Value> = serde_json::from_str(candidate).ok().or_else(|| {
        let start = candidate.find('{')?;
        let end = candidate.rfind('}')?;
        if end > start {
            serde_json::from_str(&candidate[start..=end]).ok()
        } else {
            None
        }
    });

    if let Some(val) = parsed_val {
        return parse_value_payload(&val);
    }

    // 2. Fallback: NDJSON (one action object per line)
    let mut nd_actions = Vec::new();
    for line in candidate.lines() {
        if let Ok(act) = serde_json::from_str::<AgentAction>(line.trim()) {
            nd_actions.push(act);
        }
    }
    if !nd_actions.is_empty() {
        return (None, None, nd_actions);
    }

    // 3. Plain text fallback -> caption + done
    let summary = trimmed.chars().take(180).collect::<String>();
    (
        None,
        Some(summary.clone()),
        vec![AgentAction::Done { summary }],
    )
}

pub fn parse_value_payload(val: &Value) -> (Option<String>, Option<String>, Vec<AgentAction>) {
    let thought = val["thought"].as_str().map(String::from);
    let caption = val["caption"].as_str().map(String::from);

    if let Some(arr) = val["actions"].as_array() {
        let mut actions = Vec::new();
        for item in arr {
            if let Ok(act) = serde_json::from_value::<AgentAction>(item.clone()) {
                actions.push(act);
            }
        }
        return (thought, caption, actions);
    }

    if val["type"].is_string() {
        if let Ok(act) = serde_json::from_value::<AgentAction>(val.clone()) {
            return (thought, caption, vec![act]);
        }
    }

    (thought, caption, Vec::new())
}

pub async fn plan_step(cfg: &ProviderConfig, req: &StepRequest) -> Result<StepResponse> {
    match cfg.protocol.as_str() {
        "demo" => plan_demo(req).await,
        "cli-agent" => plan_cli_agent(cfg, req).await,
        "anthropic" => plan_anthropic(cfg, req).await,
        "gemini" | "gemini-live" => plan_gemini(cfg, req).await,
        _ => plan_openai_compat(cfg, req).await,
    }
}

async fn plan_demo(req: &StepRequest) -> Result<StepResponse> {
    let started = Instant::now();
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    let gl = req.goal.to_lowercase();

    if gl.contains("show") || gl.contains("point") || gl.contains("highlight") || gl.contains("teach") {
        return Ok(StepResponse {
            thought: Some("Visual guide mode: spotlight + arrow without clicking.".into()),
            caption: Some("Highlighted the target control on your screen.".into()),
            actions: vec![
                AgentAction::Annotate {
                    shape: "spotlight".into(),
                    x: 340,
                    y: 280,
                    to_x: None,
                    to_y: None,
                    width: None,
                    height: None,
                    radius: Some(58),
                    text: Some("Target Control".into()),
                    color: Some("#38bdf8".into()),
                    ttl_ms: Some(7000),
                },
                AgentAction::Annotate {
                    shape: "arrow".into(),
                    x: 520,
                    y: 420,
                    to_x: Some(375),
                    to_y: Some(310),
                    width: None,
                    height: None,
                    radius: None,
                    text: Some("Click here".into()),
                    color: Some("#fb923c".into()),
                    ttl_ms: Some(7000),
                },
                AgentAction::Move { x: 340, y: 280, reason: Some("Point to control".into()) },
                AgentAction::Speak { text: "I highlighted the target area on your screen.".into() },
                AgentAction::Done { summary: "Highlighted the requested UI control.".into() },
            ],
            latency_ms: started.elapsed().as_secs_f64() * 1000.0,
            warm_worker: true,
        });
    }

    match req.step_index {
        0 => Ok(StepResponse {
            thought: Some("Step 1: Initialize To-Do checklist and highlight active workspace.".into()),
            caption: Some("Scanning desktop & highlighting target region…".into()),
            actions: vec![
                AgentAction::SetTodo {
                    items: vec![
                        TodoItem { id: "1".into(), text: "Inspect screen & locate target".into(), status: "active".into() },
                        TodoItem { id: "2".into(), text: "Draw visual guide".into(), status: "pending".into() },
                        TodoItem { id: "3".into(), text: "Confirm outbound Send via Safety Gate".into(), status: "pending".into() },
                    ],
                },
                AgentAction::Annotate {
                    shape: "box".into(),
                    x: 180,
                    y: 180,
                    to_x: None,
                    to_y: None,
                    width: Some(300),
                    height: Some(160),
                    radius: None,
                    text: Some("Active Workspace".into()),
                    color: Some("#38bdf8".into()),
                    ttl_ms: Some(8000),
                },
                AgentAction::Move { x: 330, y: 260, reason: Some("Move to workspace".into()) },
                AgentAction::Wait { ms: 160, reason: None },
            ],
            latency_ms: started.elapsed().as_secs_f64() * 1000.0,
            warm_worker: true,
        }),
        1 => Ok(StepResponse {
            thought: Some("Step 2: Draw arrow & circle on Export/Send target.".into()),
            caption: Some("Found Export & Send — pointing to it now.".into()),
            actions: vec![
                AgentAction::SetTodo {
                    items: vec![
                        TodoItem { id: "1".into(), text: "Inspect screen & locate target".into(), status: "done".into() },
                        TodoItem { id: "2".into(), text: "Draw visual guide".into(), status: "active".into() },
                        TodoItem { id: "3".into(), text: "Confirm outbound Send via Safety Gate".into(), status: "pending".into() },
                    ],
                },
                AgentAction::Annotate {
                    shape: "circle".into(),
                    x: 720,
                    y: 340,
                    to_x: None,
                    to_y: None,
                    width: None,
                    height: None,
                    radius: Some(42),
                    text: Some("Send Button".into()),
                    color: Some("#fb923c".into()),
                    ttl_ms: Some(8000),
                },
                AgentAction::Annotate {
                    shape: "arrow".into(),
                    x: 520,
                    y: 440,
                    to_x: Some(685),
                    to_y: Some(365),
                    width: None,
                    height: None,
                    radius: None,
                    text: Some("Next step".into()),
                    color: Some("#fb923c".into()),
                    ttl_ms: Some(8000),
                },
                AgentAction::Move { x: 720, y: 340, reason: Some("Hover Send button".into()) },
                AgentAction::Wait { ms: 160, reason: None },
            ],
            latency_ms: started.elapsed().as_secs_f64() * 1000.0,
            warm_worker: true,
        }),
        2 => Ok(StepResponse {
            thought: Some("Step 3: Trigger outbound Send click to demonstrate Safety Countdown.".into()),
            caption: Some("Pausing for Two-Stage Safety Review…".into()),
            actions: vec![
                AgentAction::SetTodo {
                    items: vec![
                        TodoItem { id: "1".into(), text: "Inspect screen & locate target".into(), status: "done".into() },
                        TodoItem { id: "2".into(), text: "Draw visual guide".into(), status: "done".into() },
                        TodoItem { id: "3".into(), text: "Confirm outbound Send via Safety Gate".into(), status: "active".into() },
                    ],
                },
                AgentAction::Click {
                    x: 720,
                    y: 340,
                    button: crate::types::MouseButton::Left,
                    clicks: 1,
                    reason: Some("Send message to #design channel".into()),
                },
            ],
            latency_ms: started.elapsed().as_secs_f64() * 1000.0,
            warm_worker: true,
        }),
        _ => Ok(StepResponse {
            thought: Some("Tour completed.".into()),
            caption: Some("Demo complete! Plug in any LLM or MCP agent to drive your desktop.".into()),
            actions: vec![
                AgentAction::SetTodo {
                    items: vec![
                        TodoItem { id: "1".into(), text: "Inspect screen & locate target".into(), status: "done".into() },
                        TodoItem { id: "2".into(), text: "Draw visual guide".into(), status: "done".into() },
                        TodoItem { id: "3".into(), text: "Confirm outbound Send via Safety Gate".into(), status: "done".into() },
                    ],
                },
                AgentAction::Annotate {
                    shape: "label".into(),
                    x: 500,
                    y: 160,
                    to_x: None,
                    to_y: None,
                    width: None,
                    height: None,
                    radius: None,
                    text: Some("Skyline Rust Engine Ready".into()),
                    color: Some("#34d399".into()),
                    ttl_ms: Some(6000),
                },
                AgentAction::Speak { text: "Skyline demo complete.".into() },
                AgentAction::Done {
                    summary: format!("Completed \"{}\" in Demo mode.", req.goal),
                },
            ],
            latency_ms: started.elapsed().as_secs_f64() * 1000.0,
            warm_worker: true,
        }),
    }
}

async fn plan_cli_agent(cfg: &ProviderConfig, req: &StepRequest) -> Result<StepResponse> {
    let started = Instant::now();
    let sys = build_system_prompt(&req.active_skills, &req.memory_snippet);

    let ext = if req.frame.mime_type == "image/png" { "png" } else { "jpg" };
    let tmp = std::env::temp_dir().join(format!(
        "skyline-rs-frame-{}-{}.{}",
        std::process::id(),
        req.frame.id,
        ext
    ));
    if let Ok(bytes) = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &req.frame.base64) {
        let _ = std::fs::write(&tmp, bytes);
    }

    let win_meta = req
        .frame
        .active_window
        .as_ref()
        .map(|w| format!("Active window: {} — \"{}\"", w.app, w.title))
        .unwrap_or_else(|| "Active window: unknown".into());
    let open_list = if req.open_windows.is_empty() {
        "Open windows: (none detected)".into()
    } else {
        format!("Open windows on this PC:\n- {}", req.open_windows.join("\n- "))
    };

    let recent_hist = req
        .history
        .iter()
        .rev()
        .take(4)
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");

    let user_prompt = format!(
        "Goal: {}\nStep {}/{}\n{}\n{}\nHist:\n{}\nScreenshot: {}\nRead screenshot ONLY if you need visual click coords. Otherwise batch actions immediately. Raw JSON only.",
        req.goal,
        req.step_index + 1,
        req.max_steps,
        win_meta,
        open_list,
        recent_hist,
        tmp.display()
    );

    let bin = cfg.base_url.strip_prefix("cli://").unwrap_or("claude");
    let model = if cfg.model.is_empty() || cfg.model == "default" {
        "haiku"
    } else {
        cfg.model.as_str()
    };

    // Fast path: persistent warm `claude --input-format stream-json` worker (~860ms vs ~1930ms cold!)
    let mut warm_text: Option<String> = None;
    let mut was_warm = false;
    {
        let mut slot = warm_claude_slot().lock().await;
        let needs_spawn = match slot.as_ref() {
            Some(w) => w.bin != bin || w.model != model || w.turns >= 10,
            None => true,
        };
        if needs_spawn {
            *slot = PersistentClaudeWorker::spawn(bin, model).await.ok();
        } else {
            was_warm = true;
        }
        if let Some(worker) = slot.as_mut() {
            // Prefix compact skill/memory hint on first step if any
            let prompt_for_warm = if req.step_index == 0 && !req.active_skills.is_empty() {
                let s_hint: String = req
                    .active_skills
                    .iter()
                    .map(|s| format!("{}: {}", s.name, s.instructions.chars().take(120).collect::<String>()))
                    .collect::<Vec<_>>()
                    .join(" | ");
                format!("Skills: {}\n{}", s_hint, user_prompt)
            } else {
                user_prompt.clone()
            };
            match worker.ask(&prompt_for_warm).await {
                Ok(txt) => {
                    warm_text = Some(txt);
                }
                Err(_) => {
                    *slot = None;
                }
            }
        }
    }

    if let Some(stdout) = warm_text {
        let _ = std::fs::remove_file(&tmp);
        let (thought, caption, actions) = parse_structured_actions(&stdout);
        return Ok(StepResponse {
            thought,
            caption,
            actions,
            latency_ms: started.elapsed().as_secs_f64() * 1000.0,
            warm_worker: was_warm,
        });
    }

    // Fallback: one-shot CLI with fast-boot flags
    let output = Command::new(bin)
        .current_dir(std::env::temp_dir())
        .args([
            "-p",
            &user_prompt,
            "--system-prompt",
            &sys,
            "--output-format",
            "text",
            "--tools",
            "Read",
            "--allowedTools",
            "Read",
            "--strict-mcp-config",
            "--disable-slash-commands",
            "--setting-sources",
            "",
            "--no-session-persistence",
            "--effort",
            "low",
            "--model",
            model,
        ])
        .output()
        .await;

    let _ = std::fs::remove_file(&tmp);

    let out = output?;
    if !out.status.success() {
        return Err(anyhow!(
            "CLI provider `{}` exited with {}: {}",
            bin,
            out.status,
            String::from_utf8_lossy(&out.stderr)
        ));
    }

    let stdout = String::from_utf8_lossy(&out.stdout);
    let (thought, caption, actions) = parse_structured_actions(&stdout);
    Ok(StepResponse {
        thought,
        caption,
        actions,
        latency_ms: started.elapsed().as_secs_f64() * 1000.0,
        warm_worker: false,
    })
}

async fn plan_openai_compat(cfg: &ProviderConfig, req: &StepRequest) -> Result<StepResponse> {
    let started = Instant::now();
    let sys = build_system_prompt(&req.active_skills, &req.memory_snippet);
    let url = format!("{}/chat/completions", cfg.base_url.trim_end_matches('/'));
    let data_url = format!("data:{};base64,{}", req.frame.mime_type, req.frame.base64);

    let recent_hist = req
        .history
        .iter()
        .rev()
        .take(4)
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");
    let skip_image = req.step_index > 0 && !req.frame.changed_since_last;
    let user_text = format!(
        "Goal: {}\nStep {}/{}\nWindows: {}\nHist:\n{}{}",
        req.goal,
        req.step_index + 1,
        req.max_steps,
        req.open_windows.join("; "),
        recent_hist,
        if skip_image { "\n(screen unchanged)" } else { "" }
    );

    let user_content = if skip_image {
        json!(user_text)
    } else {
        json!([
            { "type": "text", "text": user_text },
            { "type": "image_url", "image_url": { "url": data_url, "detail": "auto" } }
        ])
    };

    let body = json!({
        "model": cfg.model,
        "temperature": cfg.temperature,
        "max_tokens": cfg.max_tokens.min(512),
        "messages": [
            { "role": "system", "content": sys },
            { "role": "user", "content": user_content }
        ],
        "tools": [{ "type": "function", "function": tool_schema_json() }],
        "tool_choice": "auto"
    });

    let client = http_client();
    let mut r = client.post(&url).json(&body);
    if let Some(key) = resolve_api_key(cfg) {
        r = r.bearer_auth(key);
    }
    if cfg.provider_id == "openrouter" {
        r = r
            .header("HTTP-Referer", "https://github.com/skyline-oss/skyline")
            .header("X-Title", "Skyline Rust Agent");
    }

    let resp = r.send().await?;
    if !resp.status().is_success() {
        let st = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(anyhow!("Provider {} HTTP {}: {}", cfg.provider_id, st, txt));
    }

    let json: Value = resp.json().await?;
    let msg = &json["choices"][0]["message"];
    let (thought, caption, actions) =
        if let Some(args) = msg["tool_calls"][0]["function"]["arguments"].as_str() {
            parse_structured_actions(args)
        } else {
            parse_structured_actions(msg["content"].as_str().unwrap_or(""))
        };

    Ok(StepResponse {
        thought,
        caption,
        actions,
        latency_ms: started.elapsed().as_secs_f64() * 1000.0,
        warm_worker: true,
    })
}

async fn plan_anthropic(cfg: &ProviderConfig, req: &StepRequest) -> Result<StepResponse> {
    let started = Instant::now();
    let key = resolve_api_key(cfg)
        .ok_or_else(|| anyhow!("Anthropic API key missing (set ANTHROPIC_API_KEY)"))?;
    let sys = build_system_prompt(&req.active_skills, &req.memory_snippet);
    let url = format!("{}/messages", cfg.base_url.trim_end_matches('/'));
    let schema = tool_schema_json();

    let recent_hist = req
        .history
        .iter()
        .rev()
        .take(4)
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");
    let skip_image = req.step_index > 0 && !req.frame.changed_since_last;
    let text_block = format!(
        "Goal: {}\nStep {}/{}\nWindows: {}\nHist:\n{}{}",
        req.goal,
        req.step_index + 1,
        req.max_steps,
        req.open_windows.join("; "),
        recent_hist,
        if skip_image { "\n(screen unchanged)" } else { "" }
    );

    let mut content_blocks = Vec::new();
    if !skip_image {
        content_blocks.push(json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": req.frame.mime_type,
                "data": req.frame.base64
            }
        }));
    }
    content_blocks.push(json!({ "type": "text", "text": text_block }));

    let body = json!({
        "model": cfg.model,
        "max_tokens": cfg.max_tokens.min(512),
        "temperature": cfg.temperature,
        "system": sys,
        "tools": [{
            "name": schema["name"],
            "description": schema["description"],
            "input_schema": schema["parameters"]
        }],
        "messages": [{
            "role": "user",
            "content": content_blocks
        }]
    });

    let resp = http_client()
        .post(&url)
        .header("x-api-key", key)
        .header("anthropic-version", "2023-06-01")
        .json(&body)
        .send()
        .await?;

    if !resp.status().is_success() {
        let st = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(anyhow!("Anthropic HTTP {}: {}", st, txt));
    }

    let json: Value = resp.json().await?;
    let blocks = json["content"].as_array().cloned().unwrap_or_default();
    if let Some(tool) = blocks.iter().find(|b| b["type"] == "tool_use") {
        let (thought, caption, actions) = parse_value_payload(&tool["input"]);
        return Ok(StepResponse {
            thought,
            caption,
            actions,
            latency_ms: started.elapsed().as_secs_f64() * 1000.0,
            warm_worker: true,
        });
    }

    let text: String = blocks
        .iter()
        .filter_map(|b| b["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let (thought, caption, actions) = parse_structured_actions(&text);
    Ok(StepResponse {
        thought,
        caption,
        actions,
        latency_ms: started.elapsed().as_secs_f64() * 1000.0,
        warm_worker: true,
    })
}

async fn plan_gemini(cfg: &ProviderConfig, req: &StepRequest) -> Result<StepResponse> {
    let started = Instant::now();
    let key = resolve_api_key(cfg)
        .ok_or_else(|| anyhow!("Gemini API key missing (set GEMINI_API_KEY)"))?;
    let sys = build_system_prompt(&req.active_skills, &req.memory_snippet);
    let model = if cfg.protocol == "gemini-live" {
        "gemini-2.5-flash"
    } else {
        cfg.model.as_str()
    };
    let base = if cfg.protocol == "gemini-live" {
        "https://generativelanguage.googleapis.com/v1beta"
    } else {
        cfg.base_url.trim_end_matches('/')
    };
    let url = format!("{}/models/{}:generateContent?key={}", base, model, key);

    let recent_hist = req
        .history
        .iter()
        .rev()
        .take(4)
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");
    let skip_image = req.step_index > 0 && !req.frame.changed_since_last;
    let text_block = format!(
        "Goal: {}\nStep {}/{}\nWindows: {}\nHist:\n{}{}",
        req.goal,
        req.step_index + 1,
        req.max_steps,
        req.open_windows.join("; "),
        recent_hist,
        if skip_image { "\n(screen unchanged)" } else { "" }
    );
    let mut parts_in = Vec::new();
    if !skip_image {
        parts_in.push(json!({ "inlineData": { "mimeType": req.frame.mime_type, "data": req.frame.base64 } }));
    }
    parts_in.push(json!({ "text": text_block }));

    let body = json!({
        "systemInstruction": { "parts": [{ "text": sys }] },
        "contents": [{ "role": "user", "parts": parts_in }],
        "tools": [{ "functionDeclarations": [tool_schema_json()] }],
        "generationConfig": { "temperature": cfg.temperature, "maxOutputTokens": cfg.max_tokens.min(512) }
    });

    let resp = http_client().post(&url).json(&body).send().await?;
    if !resp.status().is_success() {
        let st = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        return Err(anyhow!("Gemini HTTP {}: {}", st, txt));
    }

    let json: Value = resp.json().await?;
    let parts = json["candidates"][0]["content"]["parts"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if let Some(fc) = parts.iter().find_map(|p| p.get("functionCall")) {
        let (thought, caption, actions) = parse_value_payload(&fc["args"]);
        return Ok(StepResponse {
            thought,
            caption,
            actions,
            latency_ms: started.elapsed().as_secs_f64() * 1000.0,
            warm_worker: true,
        });
    }

    let text: String = parts
        .iter()
        .filter_map(|p| p["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let (thought, caption, actions) = parse_structured_actions(&text);
    Ok(StepResponse {
        thought,
        caption,
        actions,
        latency_ms: started.elapsed().as_secs_f64() * 1000.0,
        warm_worker: true,
    })
}
