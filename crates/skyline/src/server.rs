use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, State,
    },
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;

use crate::config::{discover_local_servers, provider_catalog, run_doctor};
use crate::driver::DesktopDriver;
use crate::orchestrator::SkylineOrchestrator;
use crate::types::{AgentAction, CursorSpeedMode, SkylineConfig, TodoItem};

pub const DEFAULT_PORT: u16 = 47821;

#[derive(Clone)]
struct AppState {
    orch: Arc<SkylineOrchestrator>,
    port: u16,
}

pub async fn run_http_server(
    orch: Arc<SkylineOrchestrator>,
    port: u16,
    static_dir: Option<PathBuf>,
) -> anyhow::Result<()> {
    orch.prewarm().await;
    let state = AppState { orch, port };

    let api = Router::new()
        .route("/health", get(handle_health))
        .route("/state", get(handle_state))
        .route("/status", get(handle_status))
        .route("/config", get(handle_get_config).post(handle_update_config))
        .route("/presets", get(handle_presets))
        .route("/skills", get(handle_skills))
        .route("/skills/{id}", post(handle_toggle_skill))
        .route("/goal", post(handle_goal))
        .route("/reflex", post(handle_reflex))
        .route("/demo", post(handle_demo))
        .route("/stop", post(handle_stop))
        .route("/pause", post(handle_pause))
        .route("/resume", post(handle_resume))
        .route("/speed", post(handle_speed))
        .route("/safety/{id}", post(handle_resolve_safety))
        .route("/mic", post(handle_toggle_mic))
        .route("/voice/transcribe", post(handle_voice_transcribe))
        .route("/see", post(handle_see))
        .route("/act", post(handle_act))
        .route("/todo", post(handle_todo))
        .route("/clear", post(handle_clear))
        .route("/test-overlay", post(handle_test_overlay))
        .route("/doctor", get(handle_doctor))
        .route("/local", get(handle_local))
        .route("/mcp-info", get(handle_mcp_info))
        .route("/monitor", get(handle_monitor))
        .route("/recorded-actions", get(handle_recorded_actions))
        .route("/ws", get(handle_ws))
        .with_state(state)
        .layer(CorsLayer::permissive());

    let app = if let Some(dir) = static_dir.filter(|d| d.exists()) {
        api.fallback_service(ServeDir::new(dir))
    } else {
        api
    };

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    println!("[Skyline Rust] Server + MCP Bridge listening on http://{}", addr);
    axum::serve(listener, app).await?;
    Ok(())
}

async fn handle_health(State(st): State<AppState>) -> Json<Value> {
    let snap = st.orch.state_snapshot().await;
    Json(json!({
        "ok": true,
        "engine": "rust",
        "driver": st.orch.driver.name(),
        "status": snap.status,
    }))
}

async fn handle_state(State(st): State<AppState>) -> Json<Value> {
    Json(serde_json::to_value(st.orch.state_snapshot().await).unwrap_or(json!({})))
}

async fn handle_status(State(st): State<AppState>) -> Json<Value> {
    let snap = st.orch.state_snapshot().await;
    let bounds = st.orch.driver.get_display_bounds().await;
    let active = st.orch.driver.get_active_window().await;
    Json(json!({
        "engine": "rust",
        "status": snap.status,
        "goal": snap.goal,
        "driver": st.orch.driver.name(),
        "display": bounds,
        "activeWindow": active,
        "todos": snap.overlay.todos,
        "shapesCount": snap.overlay.shapes.len(),
        "pendingReview": snap.overlay.pending_review,
        "recentActivities": snap.activities.into_iter().rev().take(12).collect::<Vec<_>>(),
    }))
}

async fn handle_get_config(State(st): State<AppState>) -> Json<SkylineConfig> {
    Json(st.orch.get_config().await)
}

async fn handle_update_config(
    State(st): State<AppState>,
    Json(partial): Json<Value>,
) -> Json<SkylineConfig> {
    let curr = st.orch.get_config().await;
    let mut merged = serde_json::to_value(&curr).unwrap_or(json!({}));
    merge_json(&mut merged, &partial);
    let next: SkylineConfig = serde_json::from_value(merged).unwrap_or(curr);
    Json(st.orch.update_config(next).await)
}

fn merge_json(base: &mut Value, patch: &Value) {
    if let (Some(b), Some(p)) = (base.as_object_mut(), patch.as_object()) {
        for (k, v) in p {
            if v.is_object() && b.get(k).is_some_and(|x| x.is_object()) {
                merge_json(b.get_mut(k).unwrap(), v);
            } else {
                b.insert(k.clone(), v.clone());
            }
        }
    }
}

async fn handle_presets() -> Json<Value> {
    Json(serde_json::to_value(provider_catalog()).unwrap_or(json!([])))
}

async fn handle_skills(State(st): State<AppState>) -> Json<Value> {
    Json(serde_json::to_value(st.orch.get_skills().await).unwrap_or(json!([])))
}

#[derive(Deserialize)]
struct ToggleSkillReq {
    enabled: bool,
}

async fn handle_toggle_skill(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<ToggleSkillReq>,
) -> Json<Value> {
    let list = st.orch.toggle_skill(&id, body.enabled).await;
    Json(serde_json::to_value(list).unwrap_or(json!([])))
}

#[derive(Deserialize)]
struct GoalReq {
    goal: Option<String>,
    command: Option<String>,
    #[serde(default)]
    wait: bool,
}

async fn handle_goal(State(st): State<AppState>, Json(body): Json<GoalReq>) -> Json<Value> {
    let text = body.goal.or(body.command).unwrap_or_default();
    if body.wait {
        let (completed, summary) = st.orch.run_goal(&text).await;
        return Json(json!({ "completed": completed, "summary": summary }));
    }
    let orch = st.orch.clone();
    tokio::spawn(async move {
        let _ = orch.run_goal(&text).await;
    });
    Json(json!({ "ok": true, "started": true }))
}

async fn handle_reflex(State(st): State<AppState>, Json(body): Json<GoalReq>) -> Json<Value> {
    let text = body.command.or(body.goal).unwrap_or_default();
    let (completed, summary) = st.orch.run_goal(&text).await;
    Json(json!({ "completed": completed, "summary": summary }))
}

async fn handle_demo(State(st): State<AppState>) -> Json<Value> {
    let orch = st.orch.clone();
    tokio::spawn(async move {
        let _ = orch.run_demo_tour().await;
    });
    Json(json!({ "ok": true, "started": true }))
}

#[derive(Deserialize, Default)]
struct StopReq {
    reason: Option<String>,
}

async fn handle_stop(
    State(st): State<AppState>,
    body: Option<Json<StopReq>>,
) -> Json<Value> {
    let reason = body
        .and_then(|b| b.0.reason)
        .unwrap_or_else(|| "Stopped by user".into());
    st.orch.stop(&reason).await;
    Json(json!({ "ok": true }))
}

async fn handle_pause(State(st): State<AppState>) -> Json<Value> {
    st.orch.pause().await;
    Json(json!({ "ok": true }))
}

async fn handle_resume(State(st): State<AppState>) -> Json<Value> {
    st.orch.resume().await;
    Json(json!({ "ok": true }))
}

#[derive(Deserialize)]
struct SpeedReq {
    mode: CursorSpeedMode,
}

async fn handle_speed(State(st): State<AppState>, Json(body): Json<SpeedReq>) -> Json<SkylineConfig> {
    Json(st.orch.set_speed(body.mode).await)
}

#[derive(Deserialize)]
struct SafetyResolveReq {
    approved: bool,
}

async fn handle_resolve_safety(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<SafetyResolveReq>,
) -> Json<Value> {
    let ok = st.orch.resolve_safety(&id, body.approved).await;
    Json(json!({ "ok": ok }))
}

#[derive(Deserialize, Default)]
struct MicReq {
    active: Option<bool>,
}

async fn handle_toggle_mic(
    State(st): State<AppState>,
    body: Option<Json<MicReq>>,
) -> Json<Value> {
    let active = st.orch.toggle_mic(body.and_then(|b| b.0.active)).await;
    Json(json!({ "active": active }))
}

#[derive(Deserialize)]
struct VoiceTranscribeReq {
    pcm16_b64: String,
    #[serde(default)]
    execute: bool,
}

/// Direct local Whisper transcription endpoint (also enables automated E2E audio testing!).
async fn handle_voice_transcribe(
    State(st): State<AppState>,
    Json(body): Json<VoiceTranscribeReq>,
) -> Json<Value> {
    let Ok(bytes) = B64.decode(&body.pcm16_b64) else {
        return Json(json!({ "ok": false, "error": "Invalid base64" }));
    };
    match st.orch.voice.transcribe_pcm16(&bytes).await {
        Ok((text, latency_ms)) => {
            if !text.is_empty() {
                let audio_ms = (bytes.len() as u64) * 1000 / 32000;
                let model = st
                    .orch
                    .get_config()
                    .await
                    .voice
                    .whisper_model
                    .unwrap_or_else(|| "tiny.en".into());
                st.orch
                    .monitor
                    .record_voice(&model, &text, audio_ms, 0, latency_ms);
                let _ = st.orch.events_tx.send(crate::types::WsEvent::VoiceStatus {
                    message: format!("Heard ({}ms): \"{}\"", latency_ms, text),
                    transcript: Some(text.clone()),
                    latency_ms: Some(latency_ms),
                });
            }
            if body.execute && !text.is_empty() {
                let (completed, summary) = st.orch.handle_voice_transcript(&text).await;
                return Json(json!({
                    "ok": true,
                    "text": text,
                    "latencyMs": latency_ms,
                    "executed": completed,
                    "summary": summary
                }));
            }
            Json(json!({ "ok": true, "text": text, "latencyMs": latency_ms }))
        }
        Err(e) => Json(json!({ "ok": false, "error": e.to_string() })),
    }
}

async fn handle_see(State(st): State<AppState>) -> Json<Value> {
    let frame = st.orch.capture.capture_now().await;
    let display = st.orch.driver.get_display_bounds().await;
    let cursor = st.orch.driver.get_cursor_position().await;
    Json(json!({
        "frame": frame,
        "display": display,
        "cursor": { "x": cursor.0, "y": cursor.1 }
    }))
}

#[derive(Deserialize)]
struct ActReq {
    actions: Vec<AgentAction>,
    caption: Option<String>,
}

async fn handle_act(State(st): State<AppState>, Json(body): Json<ActReq>) -> Json<Value> {
    let (executed, blocked, done) = st
        .orch
        .execute_external_actions(&body.actions, body.caption)
        .await;
    Json(json!({ "executed": executed, "blocked": blocked, "doneSummary": done }))
}

#[derive(Deserialize)]
struct TodoReq {
    items: Vec<TodoItem>,
}

async fn handle_todo(State(st): State<AppState>, Json(body): Json<TodoReq>) -> Json<Value> {
    let count = body.items.len();
    let _ = st
        .orch
        .execute_external_actions(&[AgentAction::SetTodo { items: body.items }], None)
        .await;
    Json(json!({ "ok": true, "count": count }))
}

async fn handle_clear(State(st): State<AppState>) -> Json<Value> {
    st.orch.clear_overlay().await;
    Json(json!({ "ok": true }))
}

async fn handle_test_overlay(State(st): State<AppState>) -> Json<Value> {
    let _ = st
        .orch
        .execute_external_actions(
            &[
                AgentAction::Annotate {
                    shape: "spotlight".into(),
                    x: 500,
                    y: 380,
                    to_x: None,
                    to_y: None,
                    width: None,
                    height: None,
                    radius: Some(64),
                    text: Some("Skyline Rust Liquid Glass Active".into()),
                    color: Some("#38bdf8".into()),
                    ttl_ms: Some(5000),
                },
                AgentAction::Annotate {
                    shape: "arrow".into(),
                    x: 640,
                    y: 500,
                    to_x: Some(545),
                    to_y: Some(420),
                    width: None,
                    height: None,
                    radius: None,
                    text: Some("Click-through layer".into()),
                    color: Some("#fb923c".into()),
                    ttl_ms: Some(5000),
                },
            ],
            Some("Rust overlay verified — browser stays visible underneath!".into()),
        )
        .await;
    Json(json!({ "ok": true }))
}

async fn handle_doctor(State(st): State<AppState>) -> Json<Value> {
    let wl_status = match &st.orch.driver {
        DesktopDriver::Native(n) => n.has_native_wayland_input(),
        DesktopDriver::Virtual(_) => (false, false),
    };
    Json(serde_json::to_value(run_doctor(wl_status).await).unwrap_or(json!({})))
}

async fn handle_local() -> Json<Value> {
    Json(serde_json::to_value(discover_local_servers().await).unwrap_or(json!([])))
}

async fn handle_mcp_info(State(st): State<AppState>) -> Json<Value> {
    let bin = std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "skyline".into());
    let bridge_url = format!("http://127.0.0.1:{}", st.port);
    let claude_cmd = format!("claude mcp add skyline -- {} mcp", bin);
    let mcp_json = serde_json::to_string_pretty(&json!({
        "mcpServers": {
            "skyline": {
                "command": bin,
                "args": ["mcp"],
                "env": { "SKYLINE_BRIDGE_PORT": st.port.to_string() }
            }
        }
    }))
    .unwrap_or_default();

    Json(json!({
        "bridgeUrl": bridge_url,
        "bridgeRunning": true,
        "mcpServerPath": bin,
        "claudeCliCommand": claude_cmd,
        "mcpJsonSnippet": mcp_json,
    }))
}

async fn handle_recorded_actions(State(st): State<AppState>) -> Json<Value> {
    Json(serde_json::to_value(st.orch.driver.recorded_actions().await).unwrap_or(json!([])))
}

async fn handle_monitor(State(st): State<AppState>) -> Json<Value> {
    Json(st.orch.monitor.summary_json())
}

async fn handle_ws(ws: WebSocketUpgrade, State(st): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| ws_loop(socket, st))
}

async fn ws_loop(socket: WebSocket, st: AppState) {
    let (mut sender, mut receiver) = socket.split();
    let mut rx = st.orch.events_tx.subscribe();

    let send_task = tokio::spawn(async move {
        while let Ok(evt) = rx.recv().await {
            if let Ok(txt) = serde_json::to_string(&evt) {
                if sender.send(Message::Text(txt.into())).await.is_err() {
                    break;
                }
            }
        }
    });

    while let Some(Ok(msg)) = receiver.next().await {
        if matches!(msg, Message::Close(_)) {
            break;
        }
    }
    send_task.abort();
}
