use std::collections::HashMap;
use std::sync::Arc;
use regex::Regex;
use tokio::sync::{oneshot, Mutex};
use uuid::Uuid;

use crate::types::{
    now_ms, AgentAction, PendingSafetyReview, RiskLevel, SafetyAssessment, SafetyConfig,
    SafetyDecision,
};

#[derive(Debug, Clone, Default)]
pub struct ActionContext {
    pub active_app: Option<String>,
    pub window_title: Option<String>,
}

struct PendingEntry {
    review: PendingSafetyReview,
    tx: Option<oneshot::Sender<bool>>,
}

/// Two-Stage Real-Time Safety Gate in Rust.
/// Stage 1: Sub-millisecond local policy & context classifier (Allow / Countdown / Confirm / Block).
/// Stage 2: Async interactive review with countdown auto-continue or fail-closed approval.
pub struct SafetyEngine {
    config: Mutex<SafetyConfig>,
    pending: Arc<Mutex<HashMap<String, PendingEntry>>>,
    critical_rules: Vec<(Regex, &'static str)>,
    high_rules: Vec<(Regex, &'static str, &'static str)>,
    re_messaging: Regex,
    re_sensitive_window: Regex,
    re_send_reason: Regex,
    re_destructive_reason: Regex,
}

impl SafetyEngine {
    pub fn new(config: SafetyConfig) -> Self {
        Self {
            config: Mutex::new(config),
            pending: Arc::new(Mutex::new(HashMap::new())),
            critical_rules: vec![
                (Regex::new(r#"(?i)\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+/(\s|$|\*|")"#).unwrap(), "Recursive root filesystem wipe"),
                (Regex::new(r"(?i)\bmkfs(\.[a-z0-9]+)?\b").unwrap(), "Disk formatting command"),
                (Regex::new(r"(?i)\bdd\s+if=.*\bof=/dev/").unwrap(), "Raw block device overwrite"),
                (Regex::new(r":\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:").unwrap(), "Fork bomb detected"),
                (Regex::new(r#"(?i)\bchmod\s+-R\s+777\s+/(\s|$|")"#).unwrap(), "Unsafe global root permission change"),
                (Regex::new(r"(?i)\bcurl\b.*\|\s*(ba)?sh\b").unwrap(), "Piped remote script execution"),
            ],
            high_rules: vec![
                (Regex::new(r"(?i)\b(sudo|doas|su\s+-|pkexec)\b").unwrap(), "privilege-escalation", "Elevated privilege command"),
                (Regex::new(r"(?i)\b(rm\s+-rf|rmdir|shred|empty trash|delete permanently|format drive)\b").unwrap(), "destructive-delete", "Permanent deletion action"),
                (Regex::new(r"(?i)\b(pay now|place order|confirm purchase|wire transfer|send money|checkout|buy now)\b").unwrap(), "financial", "Financial transaction or purchase"),
                (Regex::new(r"(?i)\b(drop\s+table|drop\s+database|truncate\s+table)\b").unwrap(), "database-destructive", "Destructive database command"),
            ],
            re_messaging: Regex::new(
                r"(?i)\b(mail|gmail|outlook|thunderbird|slack|discord|telegram|whatsapp|signal|messages|teams|twitter|x\.com|linkedin)\b",
            )
            .unwrap(),
            re_sensitive_window: Regex::new(
                r"(?i)\b(1password|bitwarden|keepass|keychain|lastpass|bank|chase|paypal|stripe|coinbase|binance|wallet)\b",
            )
            .unwrap(),
            re_send_reason: Regex::new(r"(?i)\b(send|post|publish|submit|tweet|reply|email)\b").unwrap(),
            re_destructive_reason: Regex::new(
                r"(?i)\b(delete|remove|trash|erase|uninstall|buy|purchase|pay)\b",
            )
            .unwrap(),
        }
    }

    pub async fn update_config(&self, cfg: SafetyConfig) {
        *self.config.lock().await = cfg;
    }

    pub async fn active_review(&self) -> Option<PendingSafetyReview> {
        self.pending
            .lock()
            .await
            .values()
            .next()
            .map(|e| e.review.clone())
    }

    pub async fn assess_local(&self, action: &AgentAction, ctx: &ActionContext) -> SafetyAssessment {
        let cfg = self.config.lock().await.clone();
        if !cfg.enabled {
            return SafetyAssessment {
                decision: SafetyDecision::Allow,
                risk: RiskLevel::Low,
                stage: "local-guard".into(),
                reason: "Safety guard disabled".into(),
                category: "disabled".into(),
                countdown_seconds: None,
            };
        }

        // Purely visual/non-mutating actions always pass immediately
        if matches!(
            action,
            AgentAction::Annotate { .. }
                | AgentAction::ClearAnnotations
                | AgentAction::SetTodo { .. }
                | AgentAction::Speak { .. }
                | AgentAction::Wait { .. }
                | AgentAction::Done { .. }
                | AgentAction::Move { .. }
        ) {
            return SafetyAssessment {
                decision: SafetyDecision::Allow,
                risk: RiskLevel::Low,
                stage: "local-guard".into(),
                reason: "Non-mutating visual or status action".into(),
                category: "visual".into(),
                countdown_seconds: None,
            };
        }

        let serialized = serde_json::to_string(action).unwrap_or_default();
        let window_summary = format!(
            "{} {}",
            ctx.active_app.as_deref().unwrap_or(""),
            ctx.window_title.as_deref().unwrap_or("")
        );

        for pat in &cfg.custom_block_patterns {
            if !pat.is_empty() {
                if let Ok(re) = Regex::new(&format!("(?i){}", pat)) {
                    if re.is_match(&serialized) {
                        return SafetyAssessment {
                            decision: SafetyDecision::Block,
                            risk: RiskLevel::Critical,
                            stage: "local-guard".into(),
                            reason: format!("Matched custom block rule: {}", pat),
                            category: "custom-block".into(),
                            countdown_seconds: None,
                        };
                    }
                }
            }
        }

        for (re, reason) in &self.critical_rules {
            if re.is_match(&serialized) {
                return SafetyAssessment {
                    decision: SafetyDecision::Block,
                    risk: RiskLevel::Critical,
                    stage: "local-guard".into(),
                    reason: (*reason).into(),
                    category: "critical-system".into(),
                    countdown_seconds: None,
                };
            }
        }

        for pat in &cfg.custom_confirm_patterns {
            if !pat.is_empty() {
                if let Ok(re) = Regex::new(&format!("(?i){}", pat)) {
                    if re.is_match(&serialized) || re.is_match(&window_summary) {
                        return SafetyAssessment {
                            decision: SafetyDecision::Confirm,
                            risk: RiskLevel::High,
                            stage: "local-guard".into(),
                            reason: format!("Matched custom confirmation rule: {}", pat),
                            category: "custom-confirm".into(),
                            countdown_seconds: None,
                        };
                    }
                }
            }
        }

        if self.re_sensitive_window.is_match(&window_summary) {
            return SafetyAssessment {
                decision: SafetyDecision::Confirm,
                risk: RiskLevel::High,
                stage: "local-guard".into(),
                reason: format!(
                    "Sensitive application detected ({})",
                    ctx.active_app.as_deref().unwrap_or("Protected Window")
                ),
                category: "sensitive-app".into(),
                countdown_seconds: None,
            };
        }

        for (re, cat, reason) in &self.high_rules {
            if re.is_match(&serialized) {
                return SafetyAssessment {
                    decision: SafetyDecision::Confirm,
                    risk: RiskLevel::High,
                    stage: "local-guard".into(),
                    reason: (*reason).into(),
                    category: (*cat).into(),
                    countdown_seconds: None,
                };
            }
        }

        let is_messaging = self.re_messaging.is_match(&window_summary);
        let is_send_trigger = match action {
            AgentAction::Type { press_enter: true, .. } if is_messaging => true,
            AgentAction::Key { key, .. }
                if is_messaging && matches!(key.to_lowercase().as_str(), "return" | "enter") =>
            {
                true
            }
            AgentAction::Click { reason: Some(r), .. } if self.re_send_reason.is_match(r) => true,
            AgentAction::McpTool { tool, .. } if self.re_send_reason.is_match(tool) => true,
            _ => false,
        };

        if is_send_trigger {
            let secs = cfg.countdown_seconds.max(2);
            return SafetyAssessment {
                decision: SafetyDecision::Countdown,
                risk: RiskLevel::Medium,
                stage: "local-guard".into(),
                reason: format!(
                    "Outbound or submission action{}",
                    ctx.active_app
                        .as_deref()
                        .map(|a| format!(" in {}", a))
                        .unwrap_or_default()
                ),
                category: "outbound-communication".into(),
                countdown_seconds: Some(secs),
            };
        }

        if let AgentAction::Click { reason: Some(r), .. } = action {
            if self.re_destructive_reason.is_match(r) {
                return SafetyAssessment {
                    decision: SafetyDecision::Confirm,
                    risk: RiskLevel::High,
                    stage: "local-guard".into(),
                    reason: r.clone(),
                    category: "destructive-ui".into(),
                    countdown_seconds: None,
                };
            }
        }

        SafetyAssessment {
            decision: SafetyDecision::Allow,
            risk: RiskLevel::Low,
            stage: "local-guard".into(),
            reason: "Routine safe desktop interaction".into(),
            category: "routine".into(),
            countdown_seconds: None,
        }
    }

    pub async fn request_approval<F>(
        &self,
        action: AgentAction,
        assessment: SafetyAssessment,
        ctx: ActionContext,
        on_change: F,
    ) -> bool
    where
        F: Fn(Option<PendingSafetyReview>) + Send + Sync + 'static,
    {
        match assessment.decision {
            SafetyDecision::Allow => return true,
            SafetyDecision::Block => return false,
            _ => {}
        }

        let id = Uuid::new_v4().to_string()[..8].to_string();
        let now = now_ms();
        let is_countdown = assessment.decision == SafetyDecision::Countdown;
        let countdown_secs = assessment.countdown_seconds.unwrap_or(5);
        let expires_at = if is_countdown {
            Some(now + countdown_secs * 1000)
        } else {
            None
        };

        let review = PendingSafetyReview {
            id: id.clone(),
            action,
            assessment,
            created_at: now,
            expires_at,
            active_app: ctx.active_app,
            window_title: ctx.window_title,
        };

        let (tx, rx) = oneshot::channel::<bool>();
        {
            let mut map = self.pending.lock().await;
            map.insert(
                id.clone(),
                PendingEntry {
                    review: review.clone(),
                    tx: Some(tx),
                },
            );
        }
        on_change(Some(review));

        let timeout_dur = if is_countdown {
            std::time::Duration::from_secs(countdown_secs)
        } else {
            std::time::Duration::from_secs(60)
        };

        let approved = match tokio::time::timeout(timeout_dur, rx).await {
            Ok(Ok(val)) => val,
            Ok(Err(_)) => false,
            Err(_) => is_countdown, // countdown auto-continues; hard confirm fails CLOSED!
        };

        {
            let mut map = self.pending.lock().await;
            map.remove(&id);
        }
        let next = self.active_review().await;
        on_change(next);
        approved
    }

    pub async fn resolve_review(&self, review_id: &str, approved: bool) -> bool {
        let mut map = self.pending.lock().await;
        if let Some(mut entry) = map.remove(review_id) {
            if let Some(tx) = entry.tx.take() {
                let _ = tx.send(approved);
            }
            return true;
        }
        false
    }

    pub async fn resolve_active(&self, approved: bool) -> bool {
        let active_id = self.pending.lock().await.keys().next().cloned();
        if let Some(id) = active_id {
            return self.resolve_review(&id, approved).await;
        }
        false
    }

    pub async fn cancel_all(&self) {
        let mut map = self.pending.lock().await;
        for (_, mut entry) in map.drain() {
            if let Some(tx) = entry.tx.take() {
                let _ = tx.send(false);
            }
        }
    }
}
