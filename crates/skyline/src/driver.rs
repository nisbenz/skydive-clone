use anyhow::Result;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use regex::Regex;
use sha1::{Digest, Sha1};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::types::{now_ms, ActiveWindowInfo, DisplayBounds, FrameSnapshot, MouseButton};

#[cfg(target_os = "linux")]
use crate::wayland_input::WaylandVirtualInput;

/// 1x1 dark PNG fallback (never touches disk).
const FALLBACK_PNG_B64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

pub fn compute_frame_fingerprint(buf: &[u8]) -> String {
    let mut hasher = Sha1::new();
    hasher.update(buf.len().to_string().as_bytes());
    if buf.len() <= 4096 {
        hasher.update(buf);
    } else {
        let stride = (buf.len() / 512).max(1);
        let mut sample = [0u8; 512];
        for (i, slot) in sample.iter_mut().enumerate() {
            *slot = buf[(i * stride) % buf.len()];
        }
        hasher.update(&sample);
    }
    hex::encode(hasher.finalize())[..16].to_string()
}

#[derive(Debug, Clone)]
pub struct CapturedImage {
    pub bytes: Vec<u8>,
    pub width: i32,
    pub height: i32,
    pub mime_type: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct RecordedDriverAction {
    pub method: String,
    pub detail: String,
    pub timestamp: u64,
}

#[derive(Clone)]
pub enum DesktopDriver {
    Virtual(Arc<VirtualDesktopDriver>),
    Native(Arc<NativeDesktopDriver>),
}

impl DesktopDriver {
    pub fn virtual_driver() -> Self {
        Self::Virtual(Arc::new(VirtualDesktopDriver::new()))
    }

    pub fn native_driver() -> Self {
        Self::Native(Arc::new(NativeDesktopDriver::new()))
    }

    pub fn name(&self) -> &'static str {
        match self {
            Self::Virtual(_) => "virtual",
            Self::Native(n) => n.name,
        }
    }

    pub async fn get_display_bounds(&self) -> DisplayBounds {
        match self {
            Self::Virtual(v) => v.display.lock().await.clone(),
            Self::Native(n) => n.get_display_bounds().await,
        }
    }

    pub async fn get_cursor_position(&self) -> (i32, i32) {
        match self {
            Self::Virtual(v) => *v.cursor.lock().await,
            Self::Native(n) => n.get_cursor_position().await,
        }
    }

    pub async fn get_active_window(&self) -> Option<ActiveWindowInfo> {
        match self {
            Self::Virtual(v) => v.active_window.lock().await.clone(),
            Self::Native(n) => n.get_active_window().await,
        }
    }

    pub async fn capture_screen(&self) -> CapturedImage {
        match self {
            Self::Virtual(v) => v.capture_screen().await,
            Self::Native(n) => n.capture_screen().await,
        }
    }

    pub async fn move_cursor_pixel(&self, x: i32, y: i32) -> Result<()> {
        match self {
            Self::Virtual(v) => v.move_cursor_pixel(x, y).await,
            Self::Native(n) => n.move_cursor_pixel(x, y).await,
        }
    }

    pub async fn click_pixel(
        &self,
        x: i32,
        y: i32,
        button: MouseButton,
        clicks: u8,
    ) -> Result<()> {
        match self {
            Self::Virtual(v) => v.click_pixel(x, y, button, clicks).await,
            Self::Native(n) => n.click_pixel(x, y, button, clicks).await,
        }
    }

    pub async fn drag_pixel(&self, fx: i32, fy: i32, tx: i32, ty: i32) -> Result<()> {
        match self {
            Self::Virtual(v) => v.drag_pixel(fx, fy, tx, ty).await,
            Self::Native(n) => n.drag_pixel(fx, fy, tx, ty).await,
        }
    }

    pub async fn scroll_at(
        &self,
        x: Option<i32>,
        y: Option<i32>,
        dx: i32,
        dy: i32,
    ) -> Result<()> {
        match self {
            Self::Virtual(v) => v.scroll_at(x, y, dx, dy).await,
            Self::Native(n) => n.scroll_at(x, y, dx, dy).await,
        }
    }

    pub async fn type_text(&self, text: &str) -> Result<()> {
        match self {
            Self::Virtual(v) => v.type_text(text).await,
            Self::Native(n) => n.type_text(text).await,
        }
    }

    pub async fn press_key(&self, key: &str, modifiers: &[String]) -> Result<()> {
        match self {
            Self::Virtual(v) => v.press_key(key, modifiers).await,
            Self::Native(n) => n.press_key(key, modifiers).await,
        }
    }

    pub async fn open_app(&self, app: &str) -> Result<()> {
        match self {
            Self::Virtual(v) => v.open_app(app).await,
            Self::Native(n) => n.open_app(app).await,
        }
    }

    pub async fn close_app(&self, app: &str) -> Result<()> {
        match self {
            Self::Virtual(v) => v.close_app(app).await,
            Self::Native(n) => n.close_app(app).await,
        }
    }

    pub async fn switch_workspace(&self, workspace: &str) -> Result<()> {
        match self {
            Self::Virtual(v) => v.switch_workspace(workspace).await,
            Self::Native(n) => n.switch_workspace(workspace).await,
        }
    }

    pub async fn open_url(&self, url: &str) -> Result<()> {
        match self {
            Self::Virtual(v) => v.open_url(url).await,
            Self::Native(n) => n.open_url(url).await,
        }
    }

    #[allow(dead_code)]
    pub async fn ensure_target_focused(&self) -> Option<(i32, i32)> {
        match self {
            Self::Virtual(_) => None,
            Self::Native(n) => n.ensure_target_focused().await,
        }
    }

    pub async fn list_open_windows(&self) -> Vec<String> {
        match self {
            Self::Virtual(v) => v
                .active_window
                .lock()
                .await
                .as_ref()
                .map(|w| vec![format!("{} — \"{}\"", w.app, w.title)])
                .unwrap_or_default(),
            Self::Native(n) => n.list_open_windows().await,
        }
    }

    pub async fn recorded_actions(&self) -> Vec<RecordedDriverAction> {
        match self {
            Self::Virtual(v) => v.action_log.lock().await.clone(),
            Self::Native(_) => Vec::new(),
        }
    }
}

pub struct VirtualDesktopDriver {
    pub display: Mutex<DisplayBounds>,
    pub cursor: Mutex<(i32, i32)>,
    pub active_window: Mutex<Option<ActiveWindowInfo>>,
    pub action_log: Mutex<Vec<RecordedDriverAction>>,
}

impl Default for VirtualDesktopDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl VirtualDesktopDriver {
    pub fn new() -> Self {
        Self {
            display: Mutex::new(DisplayBounds {
                id: "virtual-0".into(),
                name: "Virtual Display".into(),
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
                scale_factor: 1.0,
                primary: true,
            }),
            cursor: Mutex::new((960, 540)),
            active_window: Mutex::new(Some(ActiveWindowInfo {
                app: "Desktop".into(),
                title: "Skyline Virtual Sandbox".into(),
            })),
            action_log: Mutex::new(Vec::new()),
        }
    }

    async fn log(&self, method: &str, detail: String) {
        self.action_log.lock().await.push(RecordedDriverAction {
            method: method.into(),
            detail,
            timestamp: now_ms(),
        });
    }

    pub async fn capture_screen(&self) -> CapturedImage {
        let d = self.display.lock().await.clone();
        CapturedImage {
            bytes: B64.decode(FALLBACK_PNG_B64).unwrap_or_default(),
            width: d.width,
            height: d.height,
            mime_type: "image/png".into(),
        }
    }

    pub async fn move_cursor_pixel(&self, x: i32, y: i32) -> Result<()> {
        *self.cursor.lock().await = (x, y);
        self.log("move", format!("({},{})", x, y)).await;
        Ok(())
    }

    pub async fn click_pixel(
        &self,
        x: i32,
        y: i32,
        button: MouseButton,
        clicks: u8,
    ) -> Result<()> {
        *self.cursor.lock().await = (x, y);
        self.log("click", format!("({},{}) {:?} x{}", x, y, button, clicks))
            .await;
        Ok(())
    }

    pub async fn drag_pixel(&self, fx: i32, fy: i32, tx: i32, ty: i32) -> Result<()> {
        *self.cursor.lock().await = (tx, ty);
        self.log("drag", format!("({},{})->({},{})", fx, fy, tx, ty))
            .await;
        Ok(())
    }

    pub async fn scroll_at(
        &self,
        x: Option<i32>,
        y: Option<i32>,
        dx: i32,
        dy: i32,
    ) -> Result<()> {
        self.log("scroll", format!("at={:?},{:?} d=({},{})", x, y, dx, dy))
            .await;
        Ok(())
    }

    pub async fn type_text(&self, text: &str) -> Result<()> {
        self.log("type", text.to_string()).await;
        Ok(())
    }

    pub async fn press_key(&self, key: &str, modifiers: &[String]) -> Result<()> {
        self.log("key", format!("{}+{}", modifiers.join("+"), key))
            .await;
        Ok(())
    }

    pub async fn open_app(&self, app: &str) -> Result<()> {
        *self.active_window.lock().await = Some(ActiveWindowInfo {
            app: app.into(),
            title: format!("{} — Window", app),
        });
        self.log("open_app", app.to_string()).await;
        Ok(())
    }

    pub async fn close_app(&self, app: &str) -> Result<()> {
        self.log("close_app", app.to_string()).await;
        Ok(())
    }

    pub async fn switch_workspace(&self, workspace: &str) -> Result<()> {
        self.log("switch_workspace", workspace.to_string()).await;
        Ok(())
    }

    pub async fn open_url(&self, url: &str) -> Result<()> {
        *self.active_window.lock().await = Some(ActiveWindowInfo {
            app: "Browser".into(),
            title: format!("{} — Browser", url),
        });
        self.log("open_url", url.to_string()).await;
        Ok(())
    }
}

pub struct NativeDesktopDriver {
    pub name: &'static str,
    is_wayland: bool,
    is_hyprland: bool,
    cached_bounds: Mutex<(DisplayBounds, u64)>,
    #[cfg(target_os = "linux")]
    wayland: StdMutex<Option<WaylandVirtualInput>>,
}

impl Default for NativeDesktopDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeDesktopDriver {
    pub fn new() -> Self {
        let is_wayland = cfg!(target_os = "linux")
            && (std::env::var("XDG_SESSION_TYPE").unwrap_or_default() == "wayland"
                || std::env::var("WAYLAND_DISPLAY").is_ok());
        let is_hyprland = is_wayland
            && (std::env::var("XDG_CURRENT_DESKTOP")
                .unwrap_or_default()
                .to_lowercase()
                .contains("hyprland")
                || std::env::var("HYPRLAND_INSTANCE_SIGNATURE").is_ok());

        let name = if cfg!(target_os = "macos") {
            "macos-native"
        } else if cfg!(target_os = "windows") {
            "windows-native"
        } else if is_hyprland {
            "linux-hyprland-rust"
        } else if is_wayland {
            "linux-wayland-rust"
        } else {
            "linux-x11"
        };

        #[cfg(target_os = "linux")]
        let wayland = if is_wayland {
            StdMutex::new(WaylandVirtualInput::connect().ok())
        } else {
            StdMutex::new(None)
        };

        Self {
            name,
            is_wayland,
            is_hyprland,
            cached_bounds: Mutex::new((DisplayBounds::default(), 0)),
            #[cfg(target_os = "linux")]
            wayland,
        }
    }

    #[cfg(target_os = "linux")]
    pub fn has_native_wayland_input(&self) -> (bool, bool) {
        if let Ok(guard) = self.wayland.lock() {
            if let Some(w) = guard.as_ref() {
                return (w.has_pointer(), w.has_keyboard());
            }
        }
        (false, false)
    }

    #[cfg(not(target_os = "linux"))]
    pub fn has_native_wayland_input(&self) -> (bool, bool) {
        (false, false)
    }

    pub async fn get_display_bounds(&self) -> DisplayBounds {
        {
            let guard = self.cached_bounds.lock().await;
            if now_ms().saturating_sub(guard.1) < 5000 && guard.1 > 0 {
                return guard.0.clone();
            }
        }

        let mut bounds = DisplayBounds::default();

        if self.is_hyprland {
            if let Ok(out) = Command::new("hyprctl").args(["monitors", "-j"]).output().await {
                if let Ok(vals) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                    if let Some(arr) = vals.as_array() {
                        let m = arr
                            .iter()
                            .find(|v| v["focused"].as_bool() == Some(true))
                            .or_else(|| arr.first());
                        if let Some(m) = m {
                            let scale = m["scale"].as_f64().unwrap_or(1.0).max(0.1);
                            bounds = DisplayBounds {
                                id: m["id"].to_string(),
                                name: m["name"].as_str().unwrap_or("DP-1").into(),
                                x: m["x"].as_i64().unwrap_or(0) as i32,
                                y: m["y"].as_i64().unwrap_or(0) as i32,
                                width: ((m["width"].as_f64().unwrap_or(1920.0)) / scale).round() as i32,
                                height: ((m["height"].as_f64().unwrap_or(1080.0)) / scale).round() as i32,
                                scale_factor: scale,
                                primary: true,
                            };
                        }
                    }
                }
            }
        } else if cfg!(target_os = "macos") {
            if let Ok(out) = Command::new("osascript")
                .args(["-e", r#"tell application "Finder" to get bounds of window of desktop"#])
                .output()
                .await
            {
                let s = String::from_utf8_lossy(&out.stdout);
                let parts: Vec<i32> = s
                    .trim()
                    .split(',')
                    .filter_map(|p| p.trim().parse().ok())
                    .collect();
                if parts.len() == 4 {
                    bounds.x = parts[0];
                    bounds.y = parts[1];
                    bounds.width = parts[2].max(1);
                    bounds.height = parts[3].max(1);
                }
            }
        } else if cfg!(target_os = "linux") {
            if let Ok(out) = Command::new("xdotool").arg("getdisplaygeometry").output().await {
                let s = String::from_utf8_lossy(&out.stdout);
                let parts: Vec<i32> = s.split_whitespace().filter_map(|p| p.parse().ok()).collect();
                if parts.len() == 2 {
                    bounds.width = parts[0];
                    bounds.height = parts[1];
                }
            }
        }

        *self.cached_bounds.lock().await = (bounds.clone(), now_ms());
        bounds
    }

    pub async fn get_cursor_position(&self) -> (i32, i32) {
        if self.is_hyprland {
            if let Ok(out) = Command::new("hyprctl").args(["cursorpos", "-j"]).output().await {
                if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                    if let (Some(x), Some(y)) = (v["x"].as_i64(), v["y"].as_i64()) {
                        return (x as i32, y as i32);
                    }
                }
            }
        }
        let b = self.get_display_bounds().await;
        (b.width / 2, b.height / 2)
    }

    pub async fn get_active_window(&self) -> Option<ActiveWindowInfo> {
        if self.is_hyprland {
            let out = Command::new("hyprctl")
                .args(["activewindow", "-j"])
                .output()
                .await
                .ok()?;
            let v: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
            let app = v["class"].as_str().unwrap_or("").to_string();
            let title = v["title"].as_str().unwrap_or("").to_string();
            if !app.is_empty() || !title.is_empty() {
                return Some(ActiveWindowInfo { app, title });
            }
        }
        None
    }

    pub async fn capture_screen(&self) -> CapturedImage {
        let b = self.get_display_bounds().await;

        if self.is_wayland {
            // Token-efficient scale: 0.65x (~1248x702 on 1080p) @ q=58 cuts vision tokens ~60%
            // while preserving exact normalized [0..1000] click accuracy!
            let scale_arg = if b.width > 1280 { "0.65" } else { "1" };
            if let Ok(out) = Command::new("grim")
                .args(["-s", scale_arg, "-t", "jpeg", "-q", "58", "-"])
                .output()
                .await
            {
                if out.status.success() && !out.stdout.is_empty() {
                    return CapturedImage {
                        bytes: out.stdout,
                        width: b.width,
                        height: b.height,
                        mime_type: "image/jpeg".into(),
                    };
                }
            }
        }

        if cfg!(target_os = "macos") {
            if let Ok(out) = Command::new("screencapture")
                .args(["-x", "-t", "jpg", "-"])
                .output()
                .await
            {
                if out.status.success() && !out.stdout.is_empty() {
                    return CapturedImage {
                        bytes: out.stdout,
                        width: b.width,
                        height: b.height,
                        mime_type: "image/jpeg".into(),
                    };
                }
            }
        }

        if cfg!(target_os = "linux") {
            if let Ok(out) = Command::new("import")
                .args(["-window", "root", "-quality", "72", "jpeg:-"])
                .output()
                .await
            {
                if out.status.success() && !out.stdout.is_empty() {
                    return CapturedImage {
                        bytes: out.stdout,
                        width: b.width,
                        height: b.height,
                        mime_type: "image/jpeg".into(),
                    };
                }
            }
        }

        CapturedImage {
            bytes: B64.decode(FALLBACK_PNG_B64).unwrap_or_default(),
            width: b.width,
            height: b.height,
            mime_type: "image/png".into(),
        }
    }

    pub async fn move_cursor_pixel(&self, x: i32, y: i32) -> Result<()> {
        let b = self.get_display_bounds().await;
        #[cfg(target_os = "linux")]
        if let Ok(mut guard) = self.wayland.lock() {
            if let Some(w) = guard.as_mut() {
                if w.move_abs(x, y, b.width, b.height).is_ok() {
                    return Ok(());
                }
            }
        }
        if cfg!(target_os = "linux") {
            let _ = Command::new("xdotool")
                .args(["mousemove", &x.to_string(), &y.to_string()])
                .status()
                .await;
        } else if cfg!(target_os = "macos") {
            let _ = Command::new("cliclick")
                .arg(format!("m:{},{}", x, y))
                .status()
                .await;
        }
        Ok(())
    }

    pub async fn click_pixel(
        &self,
        x: i32,
        y: i32,
        button: MouseButton,
        clicks: u8,
    ) -> Result<()> {
        let b = self.get_display_bounds().await;
        let btn_str = match button {
            MouseButton::Right => "right",
            MouseButton::Middle => "middle",
            MouseButton::Left => "left",
        };
        #[cfg(target_os = "linux")]
        if let Ok(mut guard) = self.wayland.lock() {
            if let Some(w) = guard.as_mut() {
                if w.click(x, y, b.width, b.height, btn_str, clicks).is_ok() {
                    return Ok(());
                }
            }
        }
        self.move_cursor_pixel(x, y).await?;
        if cfg!(target_os = "linux") {
            let btn = match button {
                MouseButton::Right => "3",
                MouseButton::Middle => "2",
                MouseButton::Left => "1",
            };
            let _ = Command::new("xdotool")
                .args(["click", "--repeat", &clicks.to_string(), btn])
                .status()
                .await;
        } else if cfg!(target_os = "macos") {
            let prefix = if button == MouseButton::Right {
                "rc"
            } else if clicks == 2 {
                "dc"
            } else {
                "c"
            };
            let _ = Command::new("cliclick")
                .arg(format!("{}:{},{}", prefix, x, y))
                .status()
                .await;
        }
        Ok(())
    }

    pub async fn drag_pixel(&self, fx: i32, fy: i32, tx: i32, ty: i32) -> Result<()> {
        let b = self.get_display_bounds().await;
        #[cfg(target_os = "linux")]
        if let Ok(mut guard) = self.wayland.lock() {
            if let Some(w) = guard.as_mut() {
                if w.drag(fx, fy, tx, ty, b.width, b.height).is_ok() {
                    return Ok(());
                }
            }
        }
        self.move_cursor_pixel(tx, ty).await
    }

    async fn hypr_focus_address(&self, addr: &str) {
        if !self.is_hyprland {
            return;
        }
        let lua = format!(r#"hl.dispatch(hl.dsp.focus({{ window = "address:{}" }}))"#, addr);
        let out = Command::new("hyprctl").args(["eval", &lua]).output().await;
        let ok = out
            .as_ref()
            .map(|o| {
                let s = String::from_utf8_lossy(&o.stdout);
                o.status.success() && !s.starts_with("error")
            })
            .unwrap_or(false);
        if !ok {
            let _ = Command::new("hyprctl")
                .args(["dispatch", "focuswindow", &format!("address:{}", addr)])
                .status()
                .await;
        }
    }

    #[allow(dead_code)]
    pub async fn ensure_target_focused(&self) -> Option<(i32, i32)> {
        if !self.is_hyprland {
            return None;
        }
        let active = self.get_active_window().await;
        let active_is_skyline = active.as_ref().is_some_and(|w| {
            let t = w.title.to_lowercase();
            t == "skyline widget" || t == "skyline overlay"
        });
        if !active_is_skyline {
            // Return center of currently active window if known
            if let Ok(out) = Command::new("hyprctl").args(["activewindow", "-j"]).output().await {
                if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                    let ax = v["at"][0].as_i64().unwrap_or(0) as i32;
                    let ay = v["at"][1].as_i64().unwrap_or(0) as i32;
                    let sw = v["size"][0].as_i64().unwrap_or(0) as i32;
                    let sh = v["size"][1].as_i64().unwrap_or(0) as i32;
                    if sw > 40 && sh > 40 {
                        return Some((ax + sw / 2, ay + sh / 2));
                    }
                }
            }
            return None;
        }

        // Active window IS Skyline Widget — focus the top non-Skyline window on active workspace!
        let active_ws = Command::new("hyprctl")
            .args(["activeworkspace", "-j"])
            .output()
            .await
            .ok()
            .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
            .and_then(|v| v["name"].as_str().map(String::from));

        let clients_out = Command::new("hyprctl").args(["clients", "-j"]).output().await.ok()?;
        let clients = serde_json::from_slice::<Vec<serde_json::Value>>(&clients_out.stdout).ok()?;

        let is_non_skyline = |c: &serde_json::Value| -> bool {
            let t = c["title"].as_str().unwrap_or("").to_lowercase();
            let mapped = c["mapped"].as_bool().unwrap_or(true);
            let hidden = c["hidden"].as_bool().unwrap_or(false);
            mapped && !hidden && t != "skyline widget" && t != "skyline overlay"
        };

        // Prefer non-Skyline window on current workspace (most recently focused = lowest focusHistoryID)
        let mut candidates: Vec<&serde_json::Value> = clients
            .iter()
            .filter(|c| {
                is_non_skyline(c)
                    && active_ws
                        .as_deref()
                        .map(|ws| c["workspace"]["name"].as_str() == Some(ws))
                        .unwrap_or(true)
            })
            .collect();
        if candidates.is_empty() {
            candidates = clients.iter().filter(|c| is_non_skyline(c)).collect();
        }
        candidates.sort_by_key(|c| c["focusHistoryID"].as_i64().unwrap_or(999));

        let target = candidates.first()?;
        let addr = target["address"].as_str()?;
        self.hypr_focus_address(addr).await;
        tokio::time::sleep(std::time::Duration::from_millis(45)).await;

        let ax = target["at"][0].as_i64().unwrap_or(0) as i32;
        let ay = target["at"][1].as_i64().unwrap_or(0) as i32;
        let sw = target["size"][0].as_i64().unwrap_or(0) as i32;
        let sh = target["size"][1].as_i64().unwrap_or(0) as i32;
        if sw > 40 && sh > 40 {
            Some((ax + sw / 2, ay + sh / 2))
        } else {
            None
        }
    }

    pub async fn list_open_windows(&self) -> Vec<String> {
        if !self.is_hyprland {
            return self
                .get_active_window()
                .await
                .map(|w| vec![format!("{} — \"{}\"", w.app, w.title)])
                .unwrap_or_default();
        }
        let Ok(out) = Command::new("hyprctl").args(["clients", "-j"]).output().await else {
            return Vec::new();
        };
        let Ok(clients) = serde_json::from_slice::<Vec<serde_json::Value>>(&out.stdout) else {
            return Vec::new();
        };
        clients
            .iter()
            .filter(|c| {
                let t = c["title"].as_str().unwrap_or("").to_lowercase();
                t != "skyline widget" && t != "skyline overlay"
            })
            .map(|c| {
                let cls = c["class"].as_str().unwrap_or("app");
                let title: String = c["title"].as_str().unwrap_or("").chars().take(44).collect();
                let ws = c["workspace"]["name"].as_str().unwrap_or("?");
                format!("[ws:{}] {} \"{}\"", ws, cls, title)
            })
            .collect()
    }

    pub async fn scroll_at(
        &self,
        x: Option<i32>,
        y: Option<i32>,
        dx: i32,
        dy: i32,
    ) -> Result<()> {
        if let (Some(px), Some(py)) = (x, y) {
            self.move_cursor_pixel(px, py).await?;
        } else if let Some((cx, cy)) = self.ensure_target_focused().await {
            // If cursor was sitting over Skyline Widget, move it over the target app!
            let (cur_x, cur_y) = self.get_cursor_position().await;
            let b = self.get_display_bounds().await;
            let near_bottom_dock = cur_y > b.height - 560 && cur_x > b.width / 2 - 340 && cur_x < b.width / 2 + 340;
            if near_bottom_dock {
                self.move_cursor_pixel(cx, cy).await?;
            }
        }
        #[cfg(target_os = "linux")]
        if let Ok(mut guard) = self.wayland.lock() {
            if let Some(w) = guard.as_mut() {
                if w.scroll(dx, dy).is_ok() {
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    pub async fn type_text(&self, text: &str) -> Result<()> {
        if text.is_empty() {
            return Ok(());
        }
        let _ = self.ensure_target_focused().await;
        let win = self.get_active_window().await;
        let is_term = win
            .as_ref()
            .map(|w| {
                let a = w.app.to_lowercase();
                a.contains("alacritty")
                    || a.contains("kitty")
                    || a.contains("foot")
                    || a.contains("wezterm")
                    || a.contains("ghostty")
                    || a.contains("konsole")
            })
            .unwrap_or(false);

        #[cfg(target_os = "linux")]
        if let Ok(mut guard) = self.wayland.lock() {
            if let Some(w) = guard.as_mut() {
                if w.type_text(text, is_term).is_ok() {
                    return Ok(());
                }
            }
        }

        if cfg!(target_os = "macos") {
            let esc = text.replace('\\', "\\\\").replace('"', "\\\"");
            let _ = Command::new("osascript")
                .args([
                    "-e",
                    &format!(r#"tell application "System Events" to keystroke "{}""#, esc),
                ])
                .status()
                .await;
        }
        Ok(())
    }

    pub async fn press_key(&self, key: &str, modifiers: &[String]) -> Result<()> {
        let _ = self.ensure_target_focused().await;
        #[cfg(target_os = "linux")]
        if let Ok(mut guard) = self.wayland.lock() {
            if let Some(w) = guard.as_mut() {
                if w.press_key(key, modifiers).is_ok() {
                    return Ok(());
                }
            }
        }
        if cfg!(target_os = "linux") {
            let mut combo = modifiers.to_vec();
            combo.push(key.into());
            let _ = Command::new("xdotool")
                .args(["key", "--clearmodifiers", &combo.join("+")])
                .status()
                .await;
        }
        Ok(())
    }

    pub async fn open_app(&self, app: &str) -> Result<()> {
        let clean = app.trim();
        if clean.is_empty() {
            return Ok(());
        }
        let lower = clean.to_lowercase();
        let force_new = lower.starts_with("new ");
        let target = lower.strip_prefix("new ").unwrap_or(&lower).trim();

        let needles: Vec<&str> = match target {
            "browser" | "web" | "web browser" => vec!["brave", "firefox", "chromium", "chrome", "zen"],
            "terminal" | "term" | "console" | "shell" => {
                vec!["alacritty", "kitty", "ghostty", "wezterm", "foot", "konsole"]
            }
            "vscode" | "vs code" | "code" | "editor" => vec!["code", "codium", "zed"],
            "files" | "file manager" | "finder" | "explorer" => {
                vec!["dolphin", "thunar", "nautilus", "pcmanfm"]
            }
            "calculator" | "calc" => vec!["gnome-calculator", "calculator", "kcalc", "qalculate"],
            other => vec![other],
        };

        // On Hyprland, focus existing window immediately if already running (unless "new ...")
        if self.is_hyprland && !force_new {
            if let Ok(out) = Command::new("hyprctl").args(["clients", "-j"]).output().await {
                if let Ok(clients) = serde_json::from_slice::<Vec<serde_json::Value>>(&out.stdout) {
                    if let Some(found) = clients.iter().find(|c| {
                        let title_l = c["title"].as_str().unwrap_or("").to_lowercase();
                        let class_l = c["class"].as_str().unwrap_or("").to_lowercase();
                        let hay = format!("{} {}", class_l, title_l);
                        let is_hidden = c["hidden"].as_bool().unwrap_or(false);
                        !is_hidden
                            && title_l != "skyline widget"
                            && title_l != "skyline overlay"
                            && needles.iter().any(|n| hay.contains(n))
                    }) {
                        if let Some(addr) = found["address"].as_str() {
                            self.hypr_focus_address(addr).await;
                            tokio::time::sleep(std::time::Duration::from_millis(75)).await;
                            return Ok(());
                        }
                    }
                }
            }
        }

        if cfg!(target_os = "macos") {
            let _ = Command::new("open").args(["-a", clean]).status().await;
            return Ok(());
        }
        if cfg!(target_os = "windows") {
            let _ = Command::new("cmd").args(["/c", "start", "", clean]).spawn();
            return Ok(());
        }

        // Resolve first installed binary on Linux
        let candidates: Vec<&str> = match target {
            "browser" | "web" | "web browser" => vec!["brave", "firefox", "chromium", "google-chrome"],
            "brave" => vec!["brave", "brave-browser"],
            "firefox" => vec!["firefox"],
            "terminal" | "term" | "console" | "shell" => {
                vec!["alacritty", "kitty", "foot", "wezterm", "konsole", "gnome-terminal"]
            }
            "calculator" | "calc" => vec!["gnome-calculator", "kcalc", "qalculate-gtk", "galculator"],
            "files" | "file manager" | "finder" | "explorer" => {
                vec!["dolphin", "thunar", "nautilus", "pcmanfm", "xdg-open"]
            }
            "vscode" | "vs code" | "code" | "editor" => vec!["code", "codium", "zed", "kate", "mousepad"],
            "discord" => vec!["discord"],
            "spotify" => vec!["spotify"],
            other => vec![other],
        };

        let bin_in_path = |bin: &str| -> bool {
            std::env::var_os("PATH")
                .map(|paths| {
                    std::env::split_paths(&paths).any(|dir| {
                        let p = dir.join(bin);
                        p.is_file()
                    })
                })
                .unwrap_or(false)
        };

        let chosen = candidates
            .iter()
            .copied()
            .find(|b| bin_in_path(b))
            .unwrap_or(target);

        let before_addrs: std::collections::HashSet<String> = if self.is_hyprland {
            Command::new("hyprctl")
                .args(["clients", "-j"])
                .output()
                .await
                .ok()
                .and_then(|o| serde_json::from_slice::<Vec<serde_json::Value>>(&o.stdout).ok())
                .map(|list| {
                    list.into_iter()
                        .filter_map(|c| c["address"].as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Default::default()
        };

        let mut launched_via_hypr = false;
        if self.is_hyprland {
            let cmd_str = if chosen == "xdg-open" {
                let home = dirs::home_dir()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|| ".".into());
                format!("xdg-open '{}'", home.replace('\'', "'\\''"))
            } else {
                chosen.to_string()
            };
            let lua = format!(
                r#"hl.dispatch(hl.dsp.exec_cmd("{}"))"#,
                cmd_str.replace('\\', "\\\\").replace('"', "\\\"")
            );
            if let Ok(o) = Command::new("hyprctl").args(["eval", &lua]).output().await {
                let s = String::from_utf8_lossy(&o.stdout);
                if o.status.success() && !s.starts_with("error") {
                    launched_via_hypr = true;
                }
            }
        }

        if !launched_via_hypr {
            let mut cmd = Command::new(chosen);
            if chosen == "xdg-open" {
                let home = dirs::home_dir()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|| ".".into());
                cmd.arg(home);
            }
            cmd.env_remove("ELECTRON_RUN_AS_NODE")
                .env_remove("BROWSER")
                .env_remove("CHROME_DESKTOP")
                .env("TMPDIR", "/tmp")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            let _ = cmd.spawn();
        }

        // Wait briefly for the newly spawned window to map on Hyprland and focus it!
        if self.is_hyprland {
            for _ in 0..35 {
                tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                if let Ok(out) = Command::new("hyprctl").args(["clients", "-j"]).output().await {
                    if let Ok(clients) = serde_json::from_slice::<Vec<serde_json::Value>>(&out.stdout) {
                        if let Some(new_win) = clients.iter().find(|c| {
                            c["address"]
                                .as_str()
                                .is_some_and(|a| !before_addrs.contains(a))
                        }) {
                            if let Some(addr) = new_win["address"].as_str() {
                                self.hypr_focus_address(addr).await;
                                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                            }
                            break;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    pub async fn close_app(&self, app: &str) -> Result<()> {
        let clean = app.trim();
        if clean.is_empty() {
            return Ok(());
        }
        let target = clean.to_lowercase();

        if self.is_hyprland {
            let Ok(out) = Command::new("hyprctl").args(["clients", "-j"]).output().await else {
                return Ok(());
            };
            let Ok(clients) = serde_json::from_slice::<Vec<serde_json::Value>>(&out.stdout) else {
                return Ok(());
            };

            // "window" / "this" / "current" / "active" -> close the top non-Skyline window on active workspace
            if matches!(
                target.as_str(),
                "window" | "this" | "this window" | "current" | "current window" | "active" | "active window" | "app" | "it"
            ) {
                let active_ws = Command::new("hyprctl")
                    .args(["activeworkspace", "-j"])
                    .output()
                    .await
                    .ok()
                    .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
                    .and_then(|v| v["name"].as_str().map(String::from));

                let mut candidates: Vec<&serde_json::Value> = clients
                    .iter()
                    .filter(|c| {
                        let t = c["title"].as_str().unwrap_or("").to_lowercase();
                        let mapped = c["mapped"].as_bool().unwrap_or(true);
                        let hidden = c["hidden"].as_bool().unwrap_or(false);
                        mapped
                            && !hidden
                            && t != "skyline widget"
                            && t != "skyline overlay"
                            && active_ws
                                .as_deref()
                                .map(|ws| c["workspace"]["name"].as_str() == Some(ws))
                                .unwrap_or(true)
                    })
                    .collect();
                candidates.sort_by_key(|c| c["focusHistoryID"].as_i64().unwrap_or(999));
                if let Some(win) = candidates.first() {
                    if let Some(addr) = win["address"].as_str() {
                        let lua = format!(r#"hl.dispatch(hl.dsp.window.close({{ window = "address:{}" }}))"#, addr);
                        let _ = Command::new("hyprctl").args(["eval", &lua]).output().await;
                    }
                }
                tokio::time::sleep(std::time::Duration::from_millis(160)).await;
                return Ok(());
            }

            let needles: Vec<&str> = match target.as_str() {
                "browser" | "web" | "web browser" => vec!["brave", "firefox", "chromium", "chrome", "zen"],
                "terminal" | "term" | "console" | "shell" => {
                    vec!["alacritty", "kitty", "ghostty", "wezterm", "foot", "konsole"]
                }
                "vscode" | "vs code" | "code" | "editor" => vec!["code", "codium", "zed"],
                "files" | "file manager" | "finder" | "explorer" => {
                    vec!["dolphin", "thunar", "nautilus", "pcmanfm"]
                }
                "calculator" | "calc" => vec!["gnome-calculator", "calculator", "kcalc", "qalculate"],
                other => vec![other],
            };

            let mut matched: Vec<&serde_json::Value> = clients
                .iter()
                .filter(|c| {
                    let title_l = c["title"].as_str().unwrap_or("").to_lowercase();
                    let class_l = c["class"].as_str().unwrap_or("").to_lowercase();
                    let hay = format!("{} {}", class_l, title_l);
                    title_l != "skyline widget"
                        && title_l != "skyline overlay"
                        && needles.iter().any(|n| hay.contains(n))
                })
                .collect();
            // Sort by focusHistoryID so most recently used window closes cleanly
            matched.sort_by_key(|c| c["focusHistoryID"].as_i64().unwrap_or(999));

            for c in matched {
                if let Some(addr) = c["address"].as_str() {
                    let lua = format!(r#"hl.dispatch(hl.dsp.window.close({{ window = "address:{}" }}))"#, addr);
                    let _ = Command::new("hyprctl").args(["eval", &lua]).output().await;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(180)).await;
            return Ok(());
        }

        if cfg!(target_os = "macos") {
            let esc = clean.replace('"', "\\\"");
            let _ = Command::new("osascript")
                .args(["-e", &format!(r#"tell application "{}" to quit"#, esc)])
                .status()
                .await;
            return Ok(());
        }
        if cfg!(target_os = "windows") {
            let exe = if target.ends_with(".exe") {
                target
            } else {
                format!("{}.exe", target)
            };
            let _ = Command::new("taskkill")
                .args(["/IM", &exe])
                .status()
                .await;
            return Ok(());
        }

        let _ = Command::new("wmctrl").args(["-c", clean]).status().await;
        Ok(())
    }

    pub async fn switch_workspace(&self, workspace: &str) -> Result<()> {
        let ws = workspace.trim();
        if ws.is_empty() {
            return Ok(());
        }
        if self.is_hyprland {
            let lua = format!(r#"hl.dispatch(hl.dsp.focus({{ workspace = "{}" }}))"#, ws.replace('"', ""));
            let out = Command::new("hyprctl").args(["eval", &lua]).output().await;
            let ok = out
                .as_ref()
                .map(|o| {
                    let s = String::from_utf8_lossy(&o.stdout);
                    o.status.success() && !s.starts_with("error")
                })
                .unwrap_or(false);
            if !ok {
                let _ = Command::new("hyprctl")
                    .args(["dispatch", "workspace", ws])
                    .status()
                    .await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        }
        Ok(())
    }

    pub async fn open_url(&self, url: &str) -> Result<()> {
        if cfg!(target_os = "macos") {
            let _ = Command::new("open").arg(url).spawn();
        } else if cfg!(target_os = "windows") {
            let _ = Command::new("cmd").args(["/c", "start", "", url]).spawn();
        } else {
            let mut launched_via_hypr = false;
            if self.is_hyprland {
                let cmd_str = format!("xdg-open '{}'", url.replace('\'', "'\\''"));
                let lua = format!(
                    r#"hl.dispatch(hl.dsp.exec_cmd("{}"))"#,
                    cmd_str.replace('\\', "\\\\").replace('"', "\\\"")
                );
                if let Ok(o) = Command::new("hyprctl").args(["eval", &lua]).output().await {
                    let s = String::from_utf8_lossy(&o.stdout);
                    if o.status.success() && !s.starts_with("error") {
                        launched_via_hypr = true;
                    }
                }
            }
            if !launched_via_hypr {
                let _ = Command::new("xdg-open")
                    .arg(url)
                    .env_remove("ELECTRON_RUN_AS_NODE")
                    .env_remove("BROWSER")
                    .env_remove("CHROME_DESKTOP")
                    .env("TMPDIR", "/tmp")
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn();
            }
            if self.is_hyprland {
                tokio::time::sleep(std::time::Duration::from_millis(160)).await;
                let _ = self.open_app("browser").await;
            }
        }
        Ok(())
    }
}

pub struct CaptureManager {
    driver: DesktopDriver,
    frame_id: AtomicU64,
    last_fp: Mutex<String>,
    latest: Mutex<Option<FrameSnapshot>>,
    mask_sensitive: Mutex<(bool, Vec<String>)>,
}

impl CaptureManager {
    pub fn new(driver: DesktopDriver, mask: bool, patterns: Vec<String>) -> Self {
        Self {
            driver,
            frame_id: AtomicU64::new(0),
            last_fp: Mutex::new(String::new()),
            latest: Mutex::new(None),
            mask_sensitive: Mutex::new((mask, patterns)),
        }
    }

    pub async fn update_privacy(&self, mask: bool, patterns: Vec<String>) {
        *self.mask_sensitive.lock().await = (mask, patterns);
    }

    pub async fn latest_frame(&self) -> Option<FrameSnapshot> {
        self.latest.lock().await.clone()
    }

    pub async fn capture_now(&self) -> FrameSnapshot {
        // Capture pixels and query active window metadata concurrently!
        let (img, active) = tokio::join!(
            self.driver.capture_screen(),
            self.driver.get_active_window()
        );
        let (mask_enabled, patterns) = self.mask_sensitive.lock().await.clone();

        let is_sensitive = mask_enabled
            && active.as_ref().is_some_and(|w| {
                patterns.iter().any(|p| {
                    Regex::new(&format!("(?i){}", p))
                        .map(|re| re.is_match(&w.app) || re.is_match(&w.title))
                        .unwrap_or(false)
                })
            });

        let (base64, mime_type, fp, win_out) = if is_sensitive {
            (
                FALLBACK_PNG_B64.to_string(),
                "image/png".to_string(),
                "masked-sensitive".to_string(),
                Some(ActiveWindowInfo {
                    app: active
                        .as_ref()
                        .map(|w| w.app.clone())
                        .unwrap_or_else(|| "Sensitive".into()),
                    title: "[MASKED BY PRIVACY GUARD]".into(),
                }),
            )
        } else {
            let fp = compute_frame_fingerprint(&img.bytes);
            (B64.encode(&img.bytes), img.mime_type, fp, active)
        };

        let mut last = self.last_fp.lock().await;
        let changed = *last != fp;
        *last = fp.clone();

        let frame = FrameSnapshot {
            id: self.frame_id.fetch_add(1, Ordering::Relaxed) + 1,
            timestamp: now_ms(),
            width: img.width,
            height: img.height,
            mime_type,
            base64,
            fingerprint: fp,
            changed_since_last: changed,
            active_window: win_out,
        };
        *self.latest.lock().await = Some(frame.clone());
        frame
    }
}
