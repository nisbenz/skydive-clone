use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{broadcast, Mutex, Notify};
use uuid::Uuid;

use crate::config::{config_dir, save_config};
use crate::coordinates::{build_cursor_path, denormalize_point, distance, normalize_point};
use crate::driver::{CaptureManager, DesktopDriver};
use crate::monitor::LocalPerfMonitor;
use crate::providers::{plan_step, prewarm_cli_agent, StepRequest};
use crate::reflex::{ControlCommand, ReflexEngine, ReflexMatch};
use crate::safety::{ActionContext, SafetyEngine};
use crate::skills::{load_skills_from_dir, match_skills_for_goal, LocalMemoryStore, MemoryTurn};
use crate::types::{
    now_ms, ActivityEntry, AgentAction, CursorSpeedMode, CursorTrailPoint, OverlayShape,
    OverlayState, SafetyDecision, SessionStatus, SkillDefinition, SkylineConfig, StateSnapshot,
    WsEvent,
};
use crate::voice::LocalVoiceEngine;

pub struct SkylineOrchestrator {
    pub driver: DesktopDriver,
    pub capture: Arc<CaptureManager>,
    pub safety: Arc<SafetyEngine>,
    pub voice: Arc<LocalVoiceEngine>,
    pub monitor: Arc<LocalPerfMonitor>,
    pub events_tx: broadcast::Sender<WsEvent>,

    config: Mutex<SkylineConfig>,
    reflex: Mutex<ReflexEngine>,
    skills: Mutex<Vec<SkillDefinition>>,
    memory: Mutex<LocalMemoryStore>,
    status: Mutex<SessionStatus>,
    goal: Mutex<String>,
    overlay: Mutex<OverlayState>,
    activities: Mutex<Vec<ActivityEntry>>,
    last_agent_pixel: Mutex<Option<(i32, i32)>>,

    aborted: AtomicBool,
    paused: AtomicBool,
    pause_notify: Notify,
}

impl SkylineOrchestrator {
    pub fn new(config: SkylineConfig, driver: DesktopDriver, skills_dir: Option<PathBuf>) -> Arc<Self> {
        let (events_tx, _) = broadcast::channel::<WsEvent>(256);
        let capture = Arc::new(CaptureManager::new(
            driver.clone(),
            config.privacy.mask_sensitive_apps,
            config.privacy.sensitive_app_patterns.clone(),
        ));
        let safety = Arc::new(SafetyEngine::new(config.safety.clone()));
        let monitor = Arc::new(LocalPerfMonitor::new());
        let voice = Arc::new(LocalVoiceEngine::new(
            events_tx.clone(),
            monitor.clone(),
            config
                .voice
                .whisper_model
                .clone()
                .unwrap_or_else(|| "tiny.en".into()),
            config.voice.language.clone(),
        ));

        let sdir = skills_dir.unwrap_or_else(|| {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join("skills")
        });
        let skills = load_skills_from_dir(&sdir);
        let memory = LocalMemoryStore::new(
            config_dir().join("memory.json"),
            config.privacy.save_text_transcripts,
        );

        let orch = Arc::new(Self {
            driver,
            capture,
            safety,
            voice,
            monitor,
            events_tx,
            config: Mutex::new(config),
            reflex: Mutex::new(ReflexEngine::new()),
            skills: Mutex::new(skills),
            memory: Mutex::new(memory),
            status: Mutex::new(SessionStatus::Idle),
            goal: Mutex::new(String::new()),
            overlay: Mutex::new(OverlayState::default()),
            activities: Mutex::new(Vec::new()),
            last_agent_pixel: Mutex::new(None),
            aborted: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            pause_notify: Notify::new(),
        });

        // Wire local voice transcripts straight into the orchestrator
        let weak = Arc::downgrade(&orch);
        let voice_ref = orch.voice.clone();
        tokio::spawn(async move {
            voice_ref
                .set_transcript_handler(move |text, _ms| {
                    if let Some(o) = weak.upgrade() {
                        tokio::spawn(async move {
                            let _ = o.handle_voice_transcript(&text).await;
                        });
                    }
                })
                .await;
        });

        // Background shape TTL pruner
        let weak_prune = Arc::downgrade(&orch);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(400));
            loop {
                interval.tick().await;
                let Some(o) = weak_prune.upgrade() else {
                    break;
                };
                o.prune_expired_shapes().await;
            }
        });

        orch
    }

    pub async fn get_config(&self) -> SkylineConfig {
        self.config.lock().await.clone()
    }

    /// Pre-warm local Whisper (`tiny.en`) and persistent streaming LLM worker at server boot
    /// so the very first voice command or AI query has zero cold-start lag.
    pub async fn prewarm(&self) {
        let cfg = self.get_config().await;
        if cfg.voice.enabled {
            self.voice.prewarm();
        }
        prewarm_cli_agent(&cfg.provider);
    }

    pub async fn update_config(&self, next: SkylineConfig) -> SkylineConfig {
        self.safety.update_config(next.safety.clone()).await;
        self.capture
            .update_privacy(
                next.privacy.mask_sensitive_apps,
                next.privacy.sensitive_app_patterns.clone(),
            )
            .await;
        self.memory
            .lock()
            .await
            .set_persist(next.privacy.save_text_transcripts);
        *self.config.lock().await = next.clone();
        let _ = save_config(&next);
        let _ = self.events_tx.send(WsEvent::Config(next.clone()));
        next
    }

    pub async fn set_speed(&self, mode: CursorSpeedMode) -> SkylineConfig {
        let mut cfg = self.get_config().await;
        cfg.cursor_speed = mode;
        let updated = self.update_config(cfg).await;
        self.log_activity("system", format!("Cursor speed set to {:?}", mode), None, None)
            .await;
        updated
    }

    pub async fn get_skills(&self) -> Vec<SkillDefinition> {
        self.skills.lock().await.clone()
    }

    pub async fn toggle_skill(&self, id: &str, enabled: bool) -> Vec<SkillDefinition> {
        let mut guard = self.skills.lock().await;
        for s in guard.iter_mut() {
            if s.id == id {
                s.enabled = enabled;
            }
        }
        guard.clone()
    }

    pub async fn state_snapshot(&self) -> StateSnapshot {
        let latest = self.capture.latest_frame().await;
        StateSnapshot {
            status: *self.status.lock().await,
            goal: self.goal.lock().await.clone(),
            mic_active: self.voice.is_listening(),
            overlay: self.overlay.lock().await.clone(),
            activities: self.activities.lock().await.iter().rev().take(60).rev().cloned().collect(),
            config: self.config.lock().await.clone(),
            latest_frame_data_url: latest.map(|f| format!("data:{};base64,{}", f.mime_type, f.base64)),
        }
    }

    pub async fn toggle_mic(&self, force: Option<bool>) -> bool {
        let current = self.voice.is_listening();
        let next = force.unwrap_or(!current);
        if next {
            let _ = self.voice.start_listening().await;
            if *self.status.lock().await == SessionStatus::Idle {
                self.set_status(SessionStatus::Listening).await;
            } else {
                self.emit_status().await;
            }
        } else {
            self.voice.stop_listening().await;
            if *self.status.lock().await == SessionStatus::Listening {
                self.set_status(SessionStatus::Idle).await;
            } else {
                self.emit_status().await;
            }
        }
        self.voice.is_listening()
    }

    pub async fn handle_voice_transcript(self: &Arc<Self>, transcript: &str) -> (bool, String) {
        let mut text = transcript.trim().to_string();
        if text.is_empty() {
            return (false, "Empty transcript".into());
        }
        let wake = self.config.lock().await.voice.wake_word.trim().to_lowercase();
        if !wake.is_empty() {
            if !text.to_lowercase().starts_with(&wake) {
                let ctrl = self.reflex.lock().await.match_control_only(&text);
                if let Some(ReflexMatch::Control { control, latency_ms }) = ctrl {
                    self.apply_control(control, latency_ms).await;
                    return (true, "Control executed".into());
                }
                return (false, "Ignored (wake word not matched)".into());
            }
            text = text[wake.len()..]
                .trim_start_matches(|c: char| matches!(c, ',' | ':' | ' '))
                .to_string();
        }
        self.run_goal(&text).await
    }

    pub async fn run_goal(self: &Arc<Self>, goal: &str) -> (bool, String) {
        let clean = goal.trim().to_string();
        if clean.is_empty() {
            return (false, "Empty goal".into());
        }

        // Tier 0: Sub-millisecond Rust Reflex check first!
        let matched = self.reflex.lock().await.match_command(&clean);
        if let Some(m) = matched {
            match m {
                ReflexMatch::Control { control, latency_ms } => {
                    self.apply_control(control, latency_ms).await;
                    return (true, "Control command executed".into());
                }
                ReflexMatch::Speed { mode, .. } => {
                    self.set_speed(mode).await;
                    return (true, format!("Cursor speed set to {:?}", mode));
                }
                ReflexMatch::Actions {
                    actions,
                    summary,
                    latency_ms,
                } => {
                    self.log_activity("reflex", summary.clone(), Some(latency_ms.round()), Some("reflex"))
                        .await;
                    let exec_t0 = Instant::now();
                    let _ = self.execute_batch(&actions, "reflex").await;
                    self.monitor.record_reflex(
                        &clean,
                        &summary,
                        latency_ms.round() as u64,
                        exec_t0.elapsed().as_millis() as u64,
                    );
                    return (true, summary);
                }
            }
        }

        // Start full agent loop
        self.aborted.store(false, Ordering::SeqCst);
        self.paused.store(false, Ordering::SeqCst);
        *self.goal.lock().await = clean.clone();
        *self.last_agent_pixel.lock().await = None;
        {
            let mut ov = self.overlay.lock().await;
            ov.goal = clean.clone();
            ov.caption.clear();
            ov.todos.clear();
        }
        self.log_activity("user", clean.clone(), None, None).await;
        self.set_status(SessionStatus::Thinking).await;

        let cfg = self.get_config().await;
        let engine_tag = if cfg.provider.protocol == "demo" {
            "demo"
        } else {
            "agent"
        };
        let active_skills = match_skills_for_goal(&self.skills.lock().await, &clean);
        let mut history = vec![format!("[user] {}", clean)];
        let mut total_actions = 0usize;
        let mut final_summary = String::from("Stopped");

        for step in 0..cfg.max_steps_per_goal {
            self.wait_if_paused().await;
            if self.aborted.load(Ordering::SeqCst) {
                return (false, "Interrupted by user".into());
            }

            self.set_status(SessionStatus::Thinking).await;
            let cap_t0 = Instant::now();
            let (frame, open_windows) = tokio::join!(
                self.capture.capture_now(),
                self.driver.list_open_windows()
            );
            let capture_ms = cap_t0.elapsed().as_millis() as u64;
            let frame_kb = ((frame.base64.len() as u64) * 3) / 4096;
            let _ = self.events_tx.send(WsEvent::Frame(format!(
                "data:{};base64,{}",
                frame.mime_type, frame.base64
            )));

            let mem_snippet = self.memory.lock().await.context_snippet(2);
            let req = StepRequest {
                goal: clean.clone(),
                frame,
                open_windows,
                history: history.clone(),
                active_skills: active_skills.clone(),
                memory_snippet: mem_snippet,
                step_index: step,
                max_steps: cfg.max_steps_per_goal,
            };

            let resp = match plan_step(&cfg.provider, &req).await {
                Ok(r) => r,
                Err(err) => {
                    let msg = err.to_string();
                    self.monitor.record_agent_step(
                        &clean,
                        &cfg.provider.provider_id,
                        &cfg.provider.model,
                        capture_ms,
                        0,
                        0,
                        frame_kb,
                        0,
                        false,
                        Some(format!("error: {}", msg)),
                    );
                    self.set_status(SessionStatus::Error).await;
                    {
                        self.overlay.lock().await.caption = format!("Error: {}", msg);
                    }
                    self.emit_overlay().await;
                    self.log_activity("error", msg.clone(), None, Some(engine_tag))
                        .await;
                    return (false, msg);
                }
            };

            if self.aborted.load(Ordering::SeqCst) {
                return (false, "Interrupted by user".into());
            }

            if let Some(thought) = &resp.thought {
                self.log_activity("thought", thought.clone(), Some(resp.latency_ms.round()), Some(engine_tag))
                    .await;
            }
            if let Some(cap) = &resp.caption {
                {
                    let mut ov = self.overlay.lock().await;
                    ov.caption = cap.clone();
                    ov.cursor.caption = Some(cap.clone());
                }
                self.emit_overlay().await;
                self.log_activity("caption", cap.clone(), None, Some(engine_tag))
                    .await;
            }

            if resp.actions.is_empty() {
                self.monitor.record_agent_step(
                    &clean,
                    &cfg.provider.provider_id,
                    &cfg.provider.model,
                    capture_ms,
                    resp.latency_ms.round() as u64,
                    0,
                    frame_kb,
                    0,
                    resp.warm_worker,
                    resp.caption.clone(),
                );
                final_summary = resp.caption.unwrap_or_else(|| "No further actions needed.".into());
                break;
            }

            self.set_status(SessionStatus::Acting).await;
            let exec_t0 = Instant::now();
            let (executed, blocked, done_summary) =
                self.execute_batch(&resp.actions, engine_tag).await;
            let exec_ms = exec_t0.elapsed().as_millis() as u64;
            self.monitor.record_agent_step(
                &clean,
                &cfg.provider.provider_id,
                &cfg.provider.model,
                capture_ms,
                resp.latency_ms.round() as u64,
                exec_ms,
                frame_kb,
                executed,
                resp.warm_worker,
                done_summary.clone().or_else(|| resp.caption.clone()),
            );
            total_actions += executed;
            history.push(format!(
                "[assistant] Executed {} actions ({} blocked)",
                executed, blocked
            ));

            if let Some(summary) = done_summary {
                final_summary = summary.clone();
                self.memory.lock().await.record_turn(MemoryTurn {
                    timestamp: now_ms(),
                    goal: clean,
                    summary: summary.clone(),
                    actions_count: total_actions,
                });
                {
                    self.overlay.lock().await.cursor.visible = false;
                }
                self.emit_overlay().await;
                self.set_idle_or_listening().await;
                return (true, final_summary);
            }
        }

        self.set_idle_or_listening().await;
        (!self.aborted.load(Ordering::SeqCst), final_summary)
    }

    pub async fn run_demo_tour(self: &Arc<Self>) -> (bool, String) {
        let prev = self.config.lock().await.provider.clone();
        {
            let mut cfg = self.config.lock().await;
            cfg.provider.provider_id = "demo".into();
            cfg.provider.protocol = "demo".into();
            cfg.provider.model = "skyline-demo-v1".into();
            cfg.provider.base_url = "local://demo".into();
        }
        let res = self.run_goal("Export the design and send it to #design").await;
        {
            self.config.lock().await.provider = prev;
        }
        res
    }

    pub async fn execute_external_actions(
        self: &Arc<Self>,
        actions: &[AgentAction],
        caption: Option<String>,
    ) -> (usize, usize, Option<String>) {
        self.aborted.store(false, Ordering::SeqCst);
        *self.last_agent_pixel.lock().await = None;
        if let Some(cap) = caption {
            {
                let mut ov = self.overlay.lock().await;
                ov.caption = cap.clone();
                ov.cursor.caption = Some(cap.clone());
            }
            self.emit_overlay().await;
            self.log_activity("caption", cap, None, Some("mcp")).await;
        }
        self.set_status(SessionStatus::Acting).await;
        let res = self.execute_batch(actions, "mcp").await;
        self.set_idle_or_listening().await;
        res
    }

    pub async fn pause(&self) {
        self.paused.store(true, Ordering::SeqCst);
        self.set_status(SessionStatus::Paused).await;
        self.log_activity("system", "Paused by user".into(), None, None)
            .await;
    }

    pub async fn resume(&self) {
        self.paused.store(false, Ordering::SeqCst);
        self.pause_notify.notify_waiters();
        self.set_status(SessionStatus::Acting).await;
        self.log_activity("system", "Resumed".into(), None, None)
            .await;
    }

    pub async fn stop(&self, reason: &str) {
        self.aborted.store(true, Ordering::SeqCst);
        self.paused.store(false, Ordering::SeqCst);
        self.pause_notify.notify_waiters();
        self.safety.cancel_all().await;
        {
            let mut ov = self.overlay.lock().await;
            ov.cursor.visible = false;
            ov.cursor.clicking = false;
            ov.pending_review = None;
            ov.caption.clear();
        }
        self.emit_overlay().await;
        self.set_idle_or_listening().await;
        self.log_activity("system", reason.to_string(), None, None)
            .await;
    }

    pub async fn clear_overlay(&self) {
        {
            let mut ov = self.overlay.lock().await;
            ov.shapes.clear();
            ov.todos.clear();
            ov.caption.clear();
            ov.cursor.visible = false;
            ov.cursor.trail.clear();
        }
        self.emit_overlay().await;
    }

    pub async fn resolve_safety(&self, review_id: &str, approved: bool) -> bool {
        let ok = self.safety.resolve_review(review_id, approved).await;
        if ok {
            self.log_activity(
                "safety",
                if approved {
                    "Safety review approved by user".into()
                } else {
                    "Safety review canceled by user".into()
                },
                None,
                None,
            )
            .await;
        }
        ok
    }

    async fn apply_control(&self, ctrl: ControlCommand, latency_ms: f64) {
        self.log_activity(
            "reflex",
            format!("Instant control: {:?}", ctrl),
            Some((latency_ms * 10.0).round() / 10.0),
            Some("reflex"),
        )
        .await;
        match ctrl {
            ControlCommand::Stop => self.stop("Stopped by instant command").await,
            ControlCommand::Pause => self.pause().await,
            ControlCommand::Resume => self.resume().await,
            ControlCommand::Approve => {
                self.safety.resolve_active(true).await;
            }
            ControlCommand::Cancel => {
                self.safety.resolve_active(false).await;
            }
        }
    }

    async fn execute_batch(
        self: &Arc<Self>,
        actions: &[AgentAction],
        engine: &str,
    ) -> (usize, usize, Option<String>) {
        let mut executed = 0usize;
        let mut blocked = 0usize;

        let mut cached_ctx: Option<ActionContext> = None;

        for action in actions {
            self.wait_if_paused().await;
            if self.aborted.load(Ordering::SeqCst) {
                break;
            }

            let is_non_mutating = matches!(
                action,
                AgentAction::Annotate { .. }
                    | AgentAction::ClearAnnotations
                    | AgentAction::SetTodo { .. }
                    | AgentAction::Speak { .. }
                    | AgentAction::Wait { .. }
                    | AgentAction::Done { .. }
                    | AgentAction::Move { .. }
            );
            let ctx = if is_non_mutating {
                ActionContext::default()
            } else {
                if cached_ctx.is_none() {
                    let active_win = self.driver.get_active_window().await;
                    cached_ctx = Some(ActionContext {
                        active_app: active_win.as_ref().map(|w| w.app.clone()),
                        window_title: active_win.as_ref().map(|w| w.title.clone()),
                    });
                }
                cached_ctx.clone().unwrap_or_default()
            };
            // Invalidate cached window context if this action changes focus/windows
            if matches!(
                action,
                AgentAction::OpenApp { .. }
                    | AgentAction::CloseApp { .. }
                    | AgentAction::SwitchWorkspace { .. }
                    | AgentAction::OpenUrl { .. }
            ) {
                cached_ctx = None;
            }

            let assessment = self.safety.assess_local(action, &ctx).await;
            if assessment.decision == SafetyDecision::Block {
                blocked += 1;
                self.log_activity(
                    "safety",
                    format!("BLOCKED ({}): {}", assessment.category, assessment.reason),
                    None,
                    Some(engine),
                )
                .await;
                continue;
            }

            if matches!(
                assessment.decision,
                SafetyDecision::Countdown | SafetyDecision::Confirm
            ) {
                self.log_activity(
                    "safety",
                    format!("{:?}: {}", assessment.decision, assessment.reason),
                    None,
                    Some(engine),
                )
                .await;
                self.set_status(SessionStatus::Reviewing).await;
                let me = self.clone();
                let approved = self
                    .safety
                    .request_approval(action.clone(), assessment, ctx, move |rev| {
                        let me2 = me.clone();
                        tokio::spawn(async move {
                            {
                                me2.overlay.lock().await.pending_review = rev;
                            }
                            me2.emit_overlay().await;
                        });
                    })
                    .await;
                self.set_status(SessionStatus::Acting).await;
                if !approved {
                    blocked += 1;
                    self.log_activity("safety", "Action canceled by safety gate".into(), None, Some(engine))
                        .await;
                    continue;
                }
            }

            let t0 = Instant::now();
            let done_summary = self.execute_single(action).await;
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            executed += 1;
            self.log_activity(
                "action",
                describe_action(action),
                Some(ms.round()),
                Some(engine),
            )
            .await;

            if done_summary.is_some() {
                return (executed, blocked, done_summary);
            }
        }

        (executed, blocked, None)
    }

    async fn move_cursor_smooth(&self, norm_x: i32, norm_y: i32) -> Result<(i32, i32), ()> {
        let display = self.driver.get_display_bounds().await;
        let (tx, ty) = denormalize_point(norm_x, norm_y, &display);
        let (fx, fy) = match *self.last_agent_pixel.lock().await {
            Some(p) => p,
            None => self.driver.get_cursor_position().await,
        };
        let (speed, takeover_on, threshold) = {
            let c = self.config.lock().await;
            (
                c.cursor_speed,
                c.mouse_takeover_enabled,
                c.mouse_takeover_threshold_px,
            )
        };

        let path = build_cursor_path(fx, fy, tx, ty, speed);
        let mut prev_pixel: Option<(i32, i32)> = None;
        let mut drift_strikes = 0u8;
        let safe_threshold = threshold.max(95.0);

        for (step_idx, step) in path.into_iter().enumerate() {
            if self.aborted.load(Ordering::SeqCst) {
                return Err(());
            }
            if takeover_on && step_idx >= 2 && step_idx % 3 == 0 {
                if let Some((lx, ly)) = *self.last_agent_pixel.lock().await {
                    let (ax, ay) = self.driver.get_cursor_position().await;
                    let d_last = distance(ax, ay, lx, ly);
                    let d_prev = prev_pixel
                        .map(|(px, py)| distance(ax, ay, px, py))
                        .unwrap_or(d_last);
                    let effective_drift = d_last.min(d_prev);
                    if effective_drift > safe_threshold {
                        drift_strikes += 1;
                        if drift_strikes >= 2 || effective_drift > safe_threshold * 1.8 {
                            self.stop(&format!(
                                "Human mouse takeover detected ({}px drift)",
                                effective_drift.round()
                            ))
                            .await;
                            return Err(());
                        }
                    } else {
                        drift_strikes = 0;
                    }
                }
            }
            prev_pixel = *self.last_agent_pixel.lock().await;
            let _ = self.driver.move_cursor_pixel(step.x, step.y).await;
            *self.last_agent_pixel.lock().await = Some((step.x, step.y));
            let (nx, ny) = normalize_point(step.x, step.y, &display);
            self.update_overlay_cursor(nx, ny, false).await;
            if step.delay_ms > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(step.delay_ms)).await;
            }
        }
        Ok((tx, ty))
    }

    async fn update_overlay_cursor(&self, nx: i32, ny: i32, clicking: bool) {
        let now = now_ms();
        {
            let mut ov = self.overlay.lock().await;
            ov.cursor.visible = true;
            ov.cursor.x = nx;
            ov.cursor.y = ny;
            ov.cursor.clicking = clicking;
            ov.cursor.trail.retain(|p| now.saturating_sub(p.ts) < 650);
            ov.cursor.trail.push(CursorTrailPoint { x: nx, y: ny, ts: now });
            if ov.cursor.trail.len() > 18 {
                let drop = ov.cursor.trail.len() - 18;
                ov.cursor.trail.drain(0..drop);
            }
        }
        self.emit_overlay().await;
    }

    async fn execute_single(&self, action: &AgentAction) -> Option<String> {
        match action {
            AgentAction::Move { x, y, .. } => {
                let _ = self.move_cursor_smooth(*x, *y).await;
                None
            }
            AgentAction::Click { x, y, button, clicks, .. } => {
                if let Ok((px, py)) = self.move_cursor_smooth(*x, *y).await {
                    self.update_overlay_cursor(*x, *y, true).await;
                    let _ = self.driver.click_pixel(px, py, *button, *clicks).await;
                    *self.last_agent_pixel.lock().await = Some((px, py));
                    tokio::time::sleep(std::time::Duration::from_millis(45)).await;
                    self.update_overlay_cursor(*x, *y, false).await;
                }
                None
            }
            AgentAction::Drag { from_x, from_y, to_x, to_y, .. } => {
                let display = self.driver.get_display_bounds().await;
                let (fx, fy) = denormalize_point(*from_x, *from_y, &display);
                let (tx, ty) = denormalize_point(*to_x, *to_y, &display);
                if self.move_cursor_smooth(*from_x, *from_y).await.is_ok() {
                    let _ = self.driver.drag_pixel(fx, fy, tx, ty).await;
                    *self.last_agent_pixel.lock().await = Some((tx, ty));
                    self.update_overlay_cursor(*to_x, *to_y, false).await;
                }
                None
            }
            AgentAction::Scroll { x, y, delta_x, delta_y, .. } => {
                let coords = if let (Some(nx), Some(ny)) = (x, y) {
                    self.move_cursor_smooth(*nx, *ny).await.ok()
                } else {
                    None
                };
                let _ = self
                    .driver
                    .scroll_at(coords.map(|c| c.0), coords.map(|c| c.1), *delta_x, *delta_y)
                    .await;
                None
            }
            AgentAction::Type { text, press_enter, .. } => {
                let _ = self.driver.type_text(text).await;
                if *press_enter {
                    let _ = self.driver.press_key("Return", &[]).await;
                }
                None
            }
            AgentAction::Key { key, modifiers, .. } => {
                let _ = self.driver.press_key(key, modifiers).await;
                None
            }
            AgentAction::OpenApp { app, .. } => {
                let _ = self.driver.open_app(app).await;
                None
            }
            AgentAction::CloseApp { app, .. } => {
                let _ = self.driver.close_app(app).await;
                None
            }
            AgentAction::SwitchWorkspace { workspace, .. } => {
                let _ = self.driver.switch_workspace(workspace).await;
                None
            }
            AgentAction::OpenUrl { url, .. } => {
                let _ = self.driver.open_url(url).await;
                None
            }
            AgentAction::Wait { ms, .. } => {
                tokio::time::sleep(std::time::Duration::from_millis((*ms).min(10_000))).await;
                None
            }
            AgentAction::Annotate {
                shape,
                x,
                y,
                to_x,
                to_y,
                width,
                height,
                radius,
                text,
                color,
                ttl_ms,
            } => {
                let id = Uuid::new_v4().to_string()[..8].to_string();
                let created_at = now_ms();
                let ttl = Some(ttl_ms.unwrap_or(6500));
                let s = match shape.as_str() {
                    "box" => OverlayShape::Box {
                        id,
                        x: *x,
                        y: *y,
                        width: width.unwrap_or(140),
                        height: height.unwrap_or(70),
                        color: Some(color.clone().unwrap_or_else(|| "#38bdf8".into())),
                        label: text.clone(),
                        ttl_ms: ttl,
                        created_at,
                    },
                    "arrow" => OverlayShape::Arrow {
                        id,
                        from_x: *x,
                        from_y: *y,
                        to_x: to_x.unwrap_or(x + 80),
                        to_y: to_y.unwrap_or(y - 60),
                        color: Some(color.clone().unwrap_or_else(|| "#fb923c".into())),
                        label: text.clone(),
                        ttl_ms: ttl,
                        created_at,
                    },
                    "label" => OverlayShape::Label {
                        id,
                        x: *x,
                        y: *y,
                        text: text.clone().unwrap_or_else(|| "Note".into()),
                        color: Some(color.clone().unwrap_or_else(|| "#38bdf8".into())),
                        ttl_ms: ttl,
                        created_at,
                    },
                    "spotlight" => OverlayShape::Spotlight {
                        id,
                        x: *x,
                        y: *y,
                        radius: radius.unwrap_or(55),
                        label: text.clone(),
                        ttl_ms: ttl,
                        created_at,
                    },
                    _ => OverlayShape::Circle {
                        id,
                        x: *x,
                        y: *y,
                        radius: radius.unwrap_or(36),
                        color: Some(color.clone().unwrap_or_else(|| "#38bdf8".into())),
                        label: text.clone(),
                        ttl_ms: ttl,
                        created_at,
                    },
                };
                {
                    let mut ov = self.overlay.lock().await;
                    if ov.shapes.len() >= 14 {
                        ov.shapes.remove(0);
                    }
                    ov.shapes.push(s);
                }
                self.emit_overlay().await;
                None
            }
            AgentAction::ClearAnnotations => {
                self.overlay.lock().await.shapes.clear();
                self.emit_overlay().await;
                None
            }
            AgentAction::SetTodo { items } => {
                self.overlay.lock().await.todos = items.clone();
                self.emit_overlay().await;
                None
            }
            AgentAction::Speak { text } => {
                self.overlay.lock().await.caption = text.clone();
                self.emit_overlay().await;
                let _ = self.events_tx.send(WsEvent::Speak(text.clone()));
                None
            }
            AgentAction::McpTool { server, tool, .. } => {
                self.log_activity("system", format!("MCP tool {}.{}", server, tool), None, None)
                    .await;
                None
            }
            AgentAction::Done { summary } => {
                self.overlay.lock().await.caption = summary.clone();
                self.emit_overlay().await;
                Some(summary.clone())
            }
        }
    }

    async fn prune_expired_shapes(&self) {
        let now = now_ms();
        let changed = {
            let mut ov = self.overlay.lock().await;
            let before = ov.shapes.len();
            ov.shapes
                .retain(|s| s.ttl_ms().map(|t| now.saturating_sub(s.created_at()) < t).unwrap_or(true));
            ov.shapes.len() != before
        };
        if changed {
            self.emit_overlay().await;
        }
    }

    async fn wait_if_paused(&self) {
        while self.paused.load(Ordering::SeqCst) && !self.aborted.load(Ordering::SeqCst) {
            self.pause_notify.notified().await;
        }
    }

    async fn set_status(&self, st: SessionStatus) {
        *self.status.lock().await = st;
        self.overlay.lock().await.status = st;
        self.emit_status().await;
    }

    async fn set_idle_or_listening(&self) {
        let next = if self.voice.is_listening() {
            SessionStatus::Listening
        } else {
            SessionStatus::Idle
        };
        self.set_status(next).await;
    }

    async fn emit_status(&self) {
        let _ = self.events_tx.send(WsEvent::Status {
            status: *self.status.lock().await,
            goal: self.goal.lock().await.clone(),
            mic_active: self.voice.is_listening(),
        });
    }

    async fn emit_overlay(&self) {
        let ov = self.overlay.lock().await.clone();
        let _ = self.events_tx.send(WsEvent::Overlay(ov));
    }

    async fn log_activity(
        &self,
        kind: &str,
        title: String,
        latency_ms: Option<f64>,
        engine: Option<&str>,
    ) {
        let entry = ActivityEntry {
            id: Uuid::new_v4().to_string()[..8].to_string(),
            timestamp: now_ms(),
            kind: kind.into(),
            title,
            detail: None,
            latency_ms,
            engine: engine.map(String::from),
        };
        {
            let mut list = self.activities.lock().await;
            list.push(entry.clone());
            if list.len() > 200 {
                let drop = list.len() - 200;
                list.drain(0..drop);
            }
        }
        let _ = self.events_tx.send(WsEvent::Activity(entry));
    }
}

fn describe_action(action: &AgentAction) -> String {
    match action {
        AgentAction::Move { x, y, .. } => format!("Move cursor -> ({}, {})", x, y),
        AgentAction::Click { x, y, reason, .. } => format!(
            "Click ({}, {}){}",
            x,
            y,
            reason.as_deref().map(|r| format!(" — {}", r)).unwrap_or_default()
        ),
        AgentAction::Drag { from_x, from_y, to_x, to_y, .. } => {
            format!("Drag ({},{}) -> ({},{})", from_x, from_y, to_x, to_y)
        }
        AgentAction::Scroll { delta_x, delta_y, .. } => format!("Scroll ({}, {})", delta_x, delta_y),
        AgentAction::Type { text, press_enter, .. } => format!(
            "Type \"{}\"{}",
            text.chars().take(36).collect::<String>(),
            if *press_enter { " + Enter" } else { "" }
        ),
        AgentAction::Key { key, modifiers, .. } => {
            if modifiers.is_empty() {
                format!("Key {}", key)
            } else {
                format!("Key {}+{}", modifiers.join("+"), key)
            }
        }
        AgentAction::OpenApp { app, .. } => format!("Open app: {}", app),
        AgentAction::CloseApp { app, .. } => format!("Close app: {}", app),
        AgentAction::SwitchWorkspace { workspace, .. } => format!("Switch workspace: {}", workspace),
        AgentAction::OpenUrl { url, .. } => format!("Open URL: {}", url),
        AgentAction::Wait { ms, .. } => format!("Wait {}ms", ms),
        AgentAction::Annotate { shape, text, .. } => format!(
            "Draw {}{}",
            shape,
            text.as_deref().map(|t| format!(" \"{}\"", t)).unwrap_or_default()
        ),
        AgentAction::ClearAnnotations => "Clear overlay annotations".into(),
        AgentAction::SetTodo { items } => format!("Updated To-Do ({} steps)", items.len()),
        AgentAction::Speak { text } => format!("Speak: \"{}\"", text.chars().take(50).collect::<String>()),
        AgentAction::McpTool { server, tool, .. } => format!("MCP {}.{}", server, tool),
        AgentAction::Done { summary } => format!("Done: {}", summary),
    }
}
