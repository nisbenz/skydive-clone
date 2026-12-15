use std::collections::HashMap;
use std::time::Instant;
use regex::Regex;
use crate::types::{AgentAction, CursorSpeedMode, FrameSnapshot};

#[derive(Debug, Clone)]
pub enum ControlCommand {
    Stop,
    Pause,
    Resume,
    Approve,
    Cancel,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub enum ReflexMatch {
    Control {
        control: ControlCommand,
        latency_ms: f64,
    },
    Speed {
        mode: CursorSpeedMode,
        latency_ms: f64,
    },
    Actions {
        actions: Vec<AgentAction>,
        summary: String,
        latency_ms: f64,
    },
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct PixelWatchTrigger {
    pub id: String,
    pub on_change: Vec<AgentAction>,
    pub one_shot: bool,
    pub last_fingerprint: Option<String>,
}

/// Tier 0: Sub-millisecond Rust Reflex Engine.
/// Executes instant voice/text controls, browser navigation, app switching,
/// scrolling, typing, overlays, and pixel-change triggers with ZERO LLM round-trip.
#[allow(dead_code)]
pub struct ReflexEngine {
    triggers: HashMap<String, PixelWatchTrigger>,
    re_speed: Regex,
    re_label: Regex,
    re_scroll: Regex,
    re_type: Regex,
    re_url: Regex,
    re_search: Regex,
    re_open_app: Regex,
    re_close_app: Regex,
    re_workspace: Regex,
    re_press: Regex,
}

impl Default for ReflexEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl ReflexEngine {
    pub fn new() -> Self {
        Self {
            triggers: HashMap::new(),
            re_speed: Regex::new(r"(?i)^(?:set\s+)?speed\s+(slow|normal|fast|fastest)[.!?]*$").unwrap(),
            re_label: Regex::new(r"(?i)^label\s+(.+)$").unwrap(),
            re_scroll: Regex::new(
                r"(?i)^(?:please\s+)?scroll\s+(up|down|left|right)(?:\s+(\d+|a\s+bit|a\s+little|more|some))?(?:\s+please)?[.!?]*$",
            )
            .unwrap(),
            re_type: Regex::new(r"(?i)^type\s+(.+)$").unwrap(),
            re_url: Regex::new(
                r"(?i)^(?:please\s+)?(?:go\s+to|visit|open|navigate\s+to)\s+((?:https?://)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:/[^\s]*)?)[.!?]*$",
            )
            .unwrap(),
            re_search: Regex::new(r"(?i)^(?:please\s+)?(?:google|search(?:\s+for)?)\s+(.+?)[.!?]*$").unwrap(),
            re_open_app: Regex::new(
                r"(?i)^(?:please\s+)?(?:open|launch|start|switch\s+to|focus)(?:\s+up)?(?:\s+(?:my|the|a|an))?\s+([a-zA-Z0-9._-]+(?:\s+[a-zA-Z0-9._-]+)?)[.!?]*$",
            )
            .unwrap(),
            re_close_app: Regex::new(
                r"(?i)^(?:please\s+)?(?:close|quit|exit|kill|shut\s+down)(?:\s+(?:my|the|this|current|active))?\s+([a-zA-Z0-9._-]+(?:\s+[a-zA-Z0-9._-]+)?)[.!?]*$",
            )
            .unwrap(),
            re_workspace: Regex::new(
                r"(?i)^(?:please\s+)?(?:(?:switch|go|move)\s+(?:to\s+)?)?(?:workspace\s+([a-zA-Z0-9_-]+)|(next|previous|prev)\s+workspace)[.!?]*$",
            )
            .unwrap(),
            re_press: Regex::new(r"(?i)^press\s+([a-zA-Z0-9+_-]+)[.!?]*$").unwrap(),
        }
    }

    pub fn match_control_only(&self, input: &str) -> Option<ReflexMatch> {
        let start = Instant::now();
        let clean = input.trim().to_lowercase();
        let text = clean.trim_end_matches(|c: char| matches!(c, '.' | ',' | '!' | '?'));
        let control = match text {
            "stop" | "halt" | "abort" | "cancel" | "nevermind" | "never mind" | "quit" => {
                ControlCommand::Stop
            }
            "pause" | "wait" | "hold on" | "freeze" => ControlCommand::Pause,
            "resume" | "continue" | "go ahead" | "keep going" | "unpause" => ControlCommand::Resume,
            "approve" | "confirm" | "yes send" | "do it" | "send now" => ControlCommand::Approve,
            "deny" | "reject" | "don't" | "no" => ControlCommand::Cancel,
            _ => return None,
        };
        Some(ReflexMatch::Control {
            control,
            latency_ms: start.elapsed().as_secs_f64() * 1000.0,
        })
    }

    pub fn match_command(&self, input: &str) -> Option<ReflexMatch> {
        let start = Instant::now();
        if let Some(ctrl) = self.match_control_only(input) {
            return Some(ctrl);
        }

        let raw = input.trim();
        let lower = raw.to_lowercase();
        let stripped = lower.trim_end_matches(|c: char| matches!(c, '.' | '!' | '?'));

        if let Some(caps) = self.re_speed.captures(raw) {
            let mode = match caps[1].to_lowercase().as_str() {
                "slow" => CursorSpeedMode::Slow,
                "fast" | "fastest" => CursorSpeedMode::Fastest,
                _ => CursorSpeedMode::Normal,
            };
            return Some(ReflexMatch::Speed {
                mode,
                latency_ms: start.elapsed().as_secs_f64() * 1000.0,
            });
        }

        // Instant overlay clear
        if matches!(
            stripped,
            "clear" | "clear screen" | "clear overlay" | "clear labels" | "hide labels"
        ) {
            return Some(ReflexMatch::Actions {
                actions: vec![AgentAction::ClearAnnotations],
                summary: "Cleared on-screen annotations".into(),
                latency_ms: start.elapsed().as_secs_f64() * 1000.0,
            });
        }

        // Instant 0-token shortcut reflexes (browser & common desktop navigation)
        let shortcut: Option<(&str, Vec<&str>, &str)> = match stripped {
            "new tab" | "open a new tab" | "open new tab" => Some(("t", vec!["ctrl"], "Opened new tab")),
            "close tab" | "close this tab" => Some(("w", vec!["ctrl"], "Closed tab")),
            "reopen tab" | "reopen closed tab" => Some(("t", vec!["ctrl", "shift"], "Reopened tab")),
            "refresh" | "reload" | "reload page" => Some(("r", vec!["ctrl"], "Reloaded page")),
            "go back" | "back" => Some(("left", vec!["alt"], "Navigated back")),
            "go forward" | "forward" => Some(("right", vec!["alt"], "Navigated forward")),
            "copy" => Some(("c", vec!["ctrl"], "Copied selection")),
            "cut" => Some(("x", vec!["ctrl"], "Cut selection")),
            "paste" => Some(("v", vec!["ctrl"], "Pasted clipboard")),
            "undo" => Some(("z", vec!["ctrl"], "Undid last action")),
            "redo" => Some(("z", vec!["ctrl", "shift"], "Redid last action")),
            "select all" => Some(("a", vec!["ctrl"], "Selected all")),
            "save" | "save file" => Some(("s", vec!["ctrl"], "Saved")),
            "find" | "search page" => Some(("f", vec!["ctrl"], "Opened find")),
            "zoom in" => Some(("equal", vec!["ctrl"], "Zoomed in")),
            "zoom out" => Some(("minus", vec!["ctrl"], "Zoomed out")),
            "reset zoom" => Some(("0", vec!["ctrl"], "Reset zoom")),
            "fullscreen" | "full screen" | "toggle fullscreen" | "go fullscreen" | "go full screen" | "make it fullscreen" | "make it full screen" | "switch to fullscreen" | "switch to full screen" => {
                Some(("f11", vec![], "Toggled fullscreen"))
            }
            "scroll to top" | "go to top" => Some(("home", vec![], "Scrolled to top")),
            "scroll to bottom" | "go to bottom" => Some(("end", vec![], "Scrolled to bottom")),
            "page down" => Some(("pagedown", vec![], "Paged down")),
            "page up" => Some(("pageup", vec![], "Paged up")),
            _ => None,
        };
        if let Some((key, mods, summary)) = shortcut {
            return Some(ReflexMatch::Actions {
                actions: vec![AgentAction::Key {
                    key: key.into(),
                    modifiers: mods.into_iter().map(String::from).collect(),
                    reason: Some(summary.into()),
                }],
                summary: summary.into(),
                latency_ms: start.elapsed().as_secs_f64() * 1000.0,
            });
        }

        if let Some(caps) = self.re_label.captures(raw) {
            let text = caps[1].trim().to_string();
            return Some(ReflexMatch::Actions {
                actions: vec![AgentAction::Annotate {
                    shape: "label".into(),
                    x: 500,
                    y: 220,
                    to_x: None,
                    to_y: None,
                    width: None,
                    height: None,
                    radius: None,
                    text: Some(text.clone()),
                    color: Some("#38bdf8".into()),
                    ttl_ms: Some(8000),
                }],
                summary: format!("Placed screen label \"{}\"", text),
                latency_ms: start.elapsed().as_secs_f64() * 1000.0,
            });
        }

        if let Some(caps) = self.re_scroll.captures(raw) {
            let dir = caps[1].to_lowercase();
            let mag: i32 = caps
                .get(2)
                .and_then(|m| m.as_str().parse().ok())
                .unwrap_or(420);
            let (dx, dy) = match dir.as_str() {
                "down" => (0, mag),
                "up" => (0, -mag),
                "right" => (mag, 0),
                "left" => (-mag, 0),
                _ => (0, mag),
            };
            return Some(ReflexMatch::Actions {
                actions: vec![AgentAction::Scroll {
                    x: None,
                    y: None,
                    delta_x: dx,
                    delta_y: dy,
                    reason: Some(format!("Reflex scroll {}", dir)),
                }],
                summary: format!("Scrolled {}", dir),
                latency_ms: start.elapsed().as_secs_f64() * 1000.0,
            });
        }

        if let Some(caps) = self.re_type.captures(raw) {
            let text = caps[1].trim().to_string();
            let tl = text.to_lowercase();
            // Do NOT hijack multi-step natural-language AI instructions like
            // "Type 84+16 and press Enter into the open calculator..."
            let looks_like_ai_instruction = text.len() > 70
                || tl.contains(" into ")
                || tl.contains(" in the ")
                || tl.contains(" then ")
                || tl.contains(" and click")
                || tl.contains(" and open")
                || tl.contains(" and close")
                || tl.contains(" so it ")
                || tl.contains(" finish");
            if !looks_like_ai_instruction {
                let (clean_text, press_enter) = if let Some(prefix) = tl
                    .strip_suffix(" and press enter")
                    .or_else(|| tl.strip_suffix(" and hit enter"))
                {
                    (text[..prefix.len()].trim().to_string(), true)
                } else {
                    (text, false)
                };
                let preview: String = clean_text.chars().take(40).collect();
                return Some(ReflexMatch::Actions {
                    actions: vec![AgentAction::Type {
                        text: clean_text,
                        press_enter,
                        reason: Some("Direct reflex type".into()),
                    }],
                    summary: format!(
                        "Typed \"{}\"{}",
                        preview,
                        if press_enter { " + Enter" } else { "" }
                    ),
                    latency_ms: start.elapsed().as_secs_f64() * 1000.0,
                });
            }
        }

        // Direct URL reflex: "go to example.com" / "open github.com"
        if let Some(caps) = self.re_url.captures(raw) {
            let mut url = caps[1].to_string();
            if !url.starts_with("http://") && !url.starts_with("https://") {
                url = format!("https://{}", url);
            }
            return Some(ReflexMatch::Actions {
                actions: vec![AgentAction::OpenUrl {
                    url: url.clone(),
                    reason: Some(format!("Reflex open {}", url)),
                }],
                summary: format!("Opened {}", url),
                latency_ms: start.elapsed().as_secs_f64() * 1000.0,
            });
        }

        // Direct web search reflex: "search for rust async" / "google weather"
        if let Some(caps) = self.re_search.captures(raw) {
            let query = caps[1].trim().to_string();
            let encoded: String = query
                .bytes()
                .map(|b| match b {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => (b as char).to_string(),
                    b' ' => "+".to_string(),
                    _ => format!("%{:02X}", b),
                })
                .collect();
            let url = format!("https://duckduckgo.com/?q={}", encoded);
            return Some(ReflexMatch::Actions {
                actions: vec![AgentAction::OpenUrl {
                    url,
                    reason: Some(format!("Web search: {}", query)),
                }],
                summary: format!("Searched for \"{}\"", query),
                latency_ms: start.elapsed().as_secs_f64() * 1000.0,
            });
        }

        // Instant workspace switching: "workspace 2", "switch to workspace 3", "next workspace"
        if let Some(caps) = self.re_workspace.captures(raw) {
            let ws = if let Some(m) = caps.get(1) {
                m.as_str().to_string()
            } else {
                let rel = caps.get(2).map(|m| m.as_str().to_lowercase()).unwrap_or_default();
                if rel == "next" { "+1".into() } else { "-1".into() }
            };
            return Some(ReflexMatch::Actions {
                actions: vec![AgentAction::SwitchWorkspace {
                    workspace: ws.clone(),
                    reason: Some(format!("Reflex switch workspace {}", ws)),
                }],
                summary: format!("Switched to workspace {}", ws),
                latency_ms: start.elapsed().as_secs_f64() * 1000.0,
            });
        }

        // Direct app / window close reflex: "close my browser", "close brave", "close calculator", "close this window"
        if let Some(caps) = self.re_close_app.captures(raw) {
            let app = caps[1].trim().to_string();
            let app_l = app.to_lowercase();
            let parts: Vec<&str> = app_l.split_whitespace().collect();
            let is_compound = parts.len() == 2
                && matches!(parts[1], "and" | "to" | "for" | "with" | "in" | "on");
            if !is_compound && app_l != "tab" && app_l != "this tab" {
                return Some(ReflexMatch::Actions {
                    actions: vec![AgentAction::CloseApp {
                        app: app.clone(),
                        reason: Some(format!("Reflex close {}", app)),
                    }],
                    summary: format!("Closed {}", app),
                    latency_ms: start.elapsed().as_secs_f64() * 1000.0,
                });
            }
        }

        // Direct app launch/focus reflex: "open my browser", "open brave", "switch to discord", "open calculator"
        if let Some(caps) = self.re_open_app.captures(raw) {
            let app = caps[1].trim().to_string();
            let app_l = app.to_lowercase();
            // Do not swallow compound phrases like "open brave and ..."
            let parts: Vec<&str> = app_l.split_whitespace().collect();
            let is_compound = parts.len() == 2
                && matches!(parts[1], "and" | "to" | "for" | "with" | "in" | "on" | "tab");
            if !is_compound {
                // Well-known web destinations without TLD (e.g. "open youtube", "open github")
                let known_site = match app_l.as_str() {
                    "youtube" => Some("https://youtube.com"),
                    "github" => Some("https://github.com"),
                    "google" => Some("https://google.com"),
                    "reddit" => Some("https://reddit.com"),
                    "wikipedia" => Some("https://wikipedia.org"),
                    "chatgpt" => Some("https://chatgpt.com"),
                    "gmail" => Some("https://mail.google.com"),
                    _ => None,
                };
                if let Some(url) = known_site {
                    return Some(ReflexMatch::Actions {
                        actions: vec![AgentAction::OpenUrl {
                            url: url.into(),
                            reason: Some(format!("Reflex open {}", url)),
                        }],
                        summary: format!("Opened {}", url),
                        latency_ms: start.elapsed().as_secs_f64() * 1000.0,
                    });
                }
                return Some(ReflexMatch::Actions {
                    actions: vec![AgentAction::OpenApp {
                        app: app.clone(),
                        reason: Some(format!("Reflex open {}", app)),
                    }],
                    summary: format!("Opened {}", app),
                    latency_ms: start.elapsed().as_secs_f64() * 1000.0,
                });
            }
        }

        if let Some(caps) = self.re_press.captures(raw) {
            let combo = caps[1].to_lowercase();
            let mut parts: Vec<String> = combo
                .split('+')
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect();
            if let Some(key) = parts.pop() {
                return Some(ReflexMatch::Actions {
                    actions: vec![AgentAction::Key {
                        key,
                        modifiers: parts,
                        reason: Some(format!("Reflex key {}", combo)),
                    }],
                    summary: format!("Pressed {}", combo),
                    latency_ms: start.elapsed().as_secs_f64() * 1000.0,
                });
            }
        }

        None
    }

    #[allow(dead_code)]
    pub fn register_trigger(&mut self, trigger: PixelWatchTrigger) {
        self.triggers.insert(trigger.id.clone(), trigger);
    }

    #[allow(dead_code)]
    pub fn evaluate_frame(&mut self, frame: &FrameSnapshot) -> Vec<(String, Vec<AgentAction>)> {
        let mut fired = Vec::new();
        let mut to_remove = Vec::new();
        for (id, trig) in self.triggers.iter_mut() {
            match &trig.last_fingerprint {
                None => {
                    trig.last_fingerprint = Some(frame.fingerprint.clone());
                }
                Some(prev) if prev != &frame.fingerprint => {
                    trig.last_fingerprint = Some(frame.fingerprint.clone());
                    fired.push((id.clone(), trig.on_change.clone()));
                    if trig.one_shot {
                        to_remove.push(id.clone());
                    }
                }
                _ => {}
            }
        }
        for id in to_remove {
            self.triggers.remove(&id);
        }
        fired
    }
}
