use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::config::load_config;
use crate::driver::DesktopDriver;
use crate::orchestrator::SkylineOrchestrator;
use crate::server::DEFAULT_PORT;
use crate::types::{AgentAction, TodoItem};

pub fn mcp_tools_schema() -> Value {
    json!([
        {
            "name": "skyline_see",
            "description": "Capture the live desktop screen (in-memory only, respects sensitive-app privacy masking) and return the image plus display bounds, cursor position, and active window.",
            "inputSchema": {
                "type": "object",
                "properties": { "includeImage": { "type": "boolean" } }
            }
        },
        {
            "name": "skyline_act",
            "description": "Execute a batch of normalized 0..1000 desktop actions (click, move, drag, scroll, type, key, open_app, open_url, wait, annotate, speak) through Skyline's Rust engine & Two-Stage Safety Gate.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "caption": { "type": "string" },
                    "actions": { "type": "array", "items": { "type": "object" } }
                },
                "required": ["actions"]
            }
        },
        {
            "name": "skyline_annotate",
            "description": "Draw a real-time SVG visual guide (circle, box, arrow, label, spotlight) on the transparent desktop overlay.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "shape": { "type": "string" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "toX": { "type": "number" },
                    "toY": { "type": "number" },
                    "width": { "type": "number" },
                    "height": { "type": "number" },
                    "radius": { "type": "number" },
                    "text": { "type": "string" },
                    "color": { "type": "string" },
                    "ttlMs": { "type": "number" }
                },
                "required": ["shape", "x", "y"]
            }
        },
        {
            "name": "skyline_todo",
            "description": "Display or update the floating corner To-Do checklist on the desktop overlay.",
            "inputSchema": {
                "type": "object",
                "properties": { "items": { "type": "array", "items": { "type": "object" } } },
                "required": ["items"]
            }
        },
        {
            "name": "skyline_reflex",
            "description": "Run an instant <1ms local reflex command (e.g. 'open browser', 'go to example.com', 'scroll down', 'label Hello').",
            "inputSchema": {
                "type": "object",
                "properties": { "command": { "type": "string" } },
                "required": ["command"]
            }
        },
        {
            "name": "skyline_status",
            "description": "Read Skyline's live connection status, active window, display bounds, and recent actions.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "skyline_clear",
            "description": "Clear all annotations, captions, and To-Do items from the desktop overlay.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "skyline_stop",
            "description": "Immediately halt any active Skyline action and cancel pending safety reviews.",
            "inputSchema": { "type": "object", "properties": {} }
        }
    ])
}

pub struct McpServer {
    bridge_url: String,
    client: reqwest::Client,
    standalone: Option<Arc<SkylineOrchestrator>>,
    use_virtual: bool,
}

impl McpServer {
    pub fn new(use_virtual: bool) -> Self {
        let port = std::env::var("SKYLINE_BRIDGE_PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(DEFAULT_PORT);
        let bridge_url = std::env::var("SKYLINE_BRIDGE_URL")
            .unwrap_or_else(|_| format!("http://127.0.0.1:{}", port));
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .unwrap_or_default();
        Self {
            bridge_url,
            client,
            standalone: None,
            use_virtual,
        }
    }

    fn get_standalone(&mut self) -> Arc<SkylineOrchestrator> {
        if let Some(o) = &self.standalone {
            return o.clone();
        }
        let cfg = load_config();
        let driver = if self.use_virtual {
            DesktopDriver::virtual_driver()
        } else {
            DesktopDriver::native_driver()
        };
        let o = SkylineOrchestrator::new(cfg, driver, None);
        self.standalone = Some(o.clone());
        o
    }

    async fn bridge_get(&self, path: &str) -> Option<Value> {
        let res = self
            .client
            .get(format!("{}{}", self.bridge_url, path))
            .send()
            .await
            .ok()?;
        if !res.status().is_success() {
            return None;
        }
        res.json().await.ok()
    }

    async fn bridge_post(&self, path: &str, body: &Value) -> Option<Value> {
        let res = self
            .client
            .post(format!("{}{}", self.bridge_url, path))
            .json(body)
            .send()
            .await
            .ok()?;
        if !res.status().is_success() {
            return None;
        }
        res.json().await.ok()
    }

    pub async fn handle_message(&mut self, msg: &Value) -> Option<Value> {
        let id = msg.get("id")?;
        if id.is_null() {
            return None;
        }
        let method = msg["method"].as_str().unwrap_or("");
        let params = &msg["params"];

        match method {
            "initialize" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "skyline-mcp-rust", "version": env!("CARGO_PKG_VERSION") }
                }
            })),
            "ping" => Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} })),
            "tools/list" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": mcp_tools_schema() }
            })),
            "tools/call" => {
                let name = params["name"].as_str().unwrap_or("");
                let args = &params["arguments"];
                let res = self.call_tool(name, args).await;
                Some(json!({ "jsonrpc": "2.0", "id": id, "result": res }))
            }
            _ => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Method not found: {}", method) }
            })),
        }
    }

    async fn call_tool(&mut self, name: &str, args: &Value) -> Value {
        match name {
            "skyline_see" => {
                let include_img = args["includeImage"].as_bool().unwrap_or(true);
                if let Some(br) = self.bridge_post("/see", &json!({})).await {
                    let meta = json!({
                        "via": "live-rust-bridge",
                        "display": br["display"],
                        "cursor": br["cursor"],
                        "activeWindow": br["frame"]["activeWindow"],
                        "fingerprint": br["frame"]["fingerprint"],
                    });
                    let mut content = vec![json!({ "type": "text", "text": serde_json::to_string_pretty(&meta).unwrap_or_default() })];
                    if include_img {
                        if let Some(b64) = br["frame"]["base64"].as_str() {
                            content.push(json!({
                                "type": "image",
                                "data": b64,
                                "mimeType": br["frame"]["mimeType"].as_str().unwrap_or("image/png"),
                            }));
                        }
                    }
                    return json!({ "content": content });
                }

                let orch = self.get_standalone();
                let frame = orch.capture.capture_now().await;
                let display = orch.driver.get_display_bounds().await;
                let cursor = orch.driver.get_cursor_position().await;
                let meta = json!({
                    "via": format!("standalone-{}", orch.driver.name()),
                    "display": display,
                    "cursor": { "x": cursor.0, "y": cursor.1 },
                    "activeWindow": frame.active_window,
                    "fingerprint": frame.fingerprint,
                });
                let mut content = vec![json!({ "type": "text", "text": serde_json::to_string_pretty(&meta).unwrap_or_default() })];
                if include_img {
                    content.push(json!({ "type": "image", "data": frame.base64, "mimeType": frame.mime_type }));
                }
                json!({ "content": content })
            }
            "skyline_act" => {
                let actions: Vec<AgentAction> = args["actions"]
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| serde_json::from_value::<AgentAction>(v.clone()).ok())
                            .collect()
                    })
                    .unwrap_or_default();
                let caption = args["caption"].as_str().map(String::from);
                if let Some(br) = self
                    .bridge_post("/act", &json!({ "actions": actions, "caption": caption }))
                    .await
                {
                    return json!({ "content": [{ "type": "text", "text": br.to_string() }] });
                }
                let orch = self.get_standalone();
                let (ex, bl, done) = orch.execute_external_actions(&actions, caption).await;
                json!({ "content": [{ "type": "text", "text": json!({ "via": "standalone", "executed": ex, "blocked": bl, "doneSummary": done }).to_string() }] })
            }
            "skyline_annotate" => {
                let mut obj = args.clone();
                if let Some(m) = obj.as_object_mut() {
                    m.insert("type".into(), json!("annotate"));
                }
                let Ok(action) = serde_json::from_value::<AgentAction>(obj) else {
                    return json!({ "isError": true, "content": [{ "type": "text", "text": "Invalid annotate args" }] });
                };
                if let Some(br) = self.bridge_post("/act", &json!({ "actions": [action] })).await {
                    return json!({ "content": [{ "type": "text", "text": br.to_string() }] });
                }
                let orch = self.get_standalone();
                let (ex, bl, _) = orch.execute_external_actions(&[action], None).await;
                json!({ "content": [{ "type": "text", "text": json!({ "via": "standalone", "executed": ex, "blocked": bl }).to_string() }] })
            }
            "skyline_todo" => {
                let items: Vec<TodoItem> =
                    serde_json::from_value(args["items"].clone()).unwrap_or_default();
                if let Some(br) = self.bridge_post("/todo", &json!({ "items": items })).await {
                    return json!({ "content": [{ "type": "text", "text": br.to_string() }] });
                }
                let orch = self.get_standalone();
                let count = items.len();
                let _ = orch
                    .execute_external_actions(&[AgentAction::SetTodo { items }], None)
                    .await;
                json!({ "content": [{ "type": "text", "text": json!({ "via": "standalone", "ok": true, "count": count }).to_string() }] })
            }
            "skyline_reflex" => {
                let cmd = args["command"].as_str().unwrap_or("");
                if let Some(br) = self.bridge_post("/reflex", &json!({ "command": cmd })).await {
                    return json!({ "content": [{ "type": "text", "text": br.to_string() }] });
                }
                let orch = self.get_standalone();
                let (completed, summary) = orch.run_goal(cmd).await;
                json!({ "content": [{ "type": "text", "text": json!({ "via": "standalone", "completed": completed, "summary": summary }).to_string() }] })
            }
            "skyline_status" => {
                if let Some(br) = self.bridge_get("/status").await {
                    return json!({
                        "content": [{
                            "type": "text",
                            "text": serde_json::to_string_pretty(&json!({
                                "connectedToLiveOverlay": true,
                                "bridgeUrl": self.bridge_url,
                                "state": br
                            })).unwrap_or_default()
                        }]
                    });
                }
                let orch = self.get_standalone();
                let snap = orch.state_snapshot().await;
                json!({
                    "content": [{
                        "type": "text",
                        "text": serde_json::to_string_pretty(&json!({
                            "connectedToLiveOverlay": false,
                            "driver": orch.driver.name(),
                            "status": snap.status
                        })).unwrap_or_default()
                    }]
                })
            }
            "skyline_clear" => {
                if self.bridge_post("/clear", &json!({})).await.is_none() {
                    self.get_standalone().clear_overlay().await;
                }
                json!({ "content": [{ "type": "text", "text": "{\"ok\":true}" }] })
            }
            "skyline_stop" => {
                if self.bridge_post("/stop", &json!({})).await.is_none() {
                    self.get_standalone().stop("Stopped via MCP").await;
                }
                json!({ "content": [{ "type": "text", "text": "{\"ok\":true}" }] })
            }
            _ => json!({ "isError": true, "content": [{ "type": "text", "text": format!("Unknown tool: {}", name) }] }),
        }
    }

    pub async fn run_stdio(&mut self) -> anyhow::Result<()> {
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        let mut stdout = tokio::io::stdout();
        while let Some(line) = lines.next_line().await? {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(msg) = serde_json::from_str::<Value>(trimmed) {
                if let Some(resp) = self.handle_message(&msg).await {
                    let s = format!("{}\n", resp);
                    stdout.write_all(s.as_bytes()).await?;
                    stdout.flush().await?;
                }
            }
        }
        Ok(())
    }
}
