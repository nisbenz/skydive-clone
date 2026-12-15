//! Local-only performance & pipeline telemetry monitor.
//! Writes strictly to `.skyline-monitor/telemetry.jsonl` (gitignored — NEVER pushed upstream)
//! so you can profile voice, capture, LLM, and action execution latencies locally.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::types::now_ms;

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024; // 5 MB rotation cap

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEntry {
    pub ts: u64,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voice_hangover_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcribe_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub llm_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exec_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_kb: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actions_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warm_worker: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

pub struct LocalPerfMonitor {
    path: PathBuf,
    write_lock: Mutex<()>,
}

impl Default for LocalPerfMonitor {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalPerfMonitor {
    pub fn resolve_log_path() -> PathBuf {
        if let Ok(custom) = std::env::var("SKYLINE_MONITOR_PATH") {
            return PathBuf::from(custom);
        }
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        cwd.join(".skyline-monitor").join("telemetry.jsonl")
    }

    pub fn new() -> Self {
        let path = Self::resolve_log_path();
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        Self {
            path,
            write_lock: Mutex::new(()),
        }
    }

    pub fn log_path(&self) -> &PathBuf {
        &self.path
    }

    pub fn record(&self, mut entry: TelemetryEntry) {
        if entry.ts == 0 {
            entry.ts = now_ms();
        }
        let Ok(_guard) = self.write_lock.lock() else {
            return;
        };
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(meta) = fs::metadata(&self.path) {
            if meta.len() > MAX_LOG_BYTES {
                let rotated = self.path.with_extension("jsonl.prev");
                let _ = fs::rename(&self.path, rotated);
            }
        }
        if let Ok(line) = serde_json::to_string(&entry) {
            if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&self.path) {
                let _ = writeln!(f, "{}", line);
            }
        }
    }

    pub fn record_voice(
        &self,
        model: &str,
        transcript: &str,
        audio_duration_ms: u64,
        hangover_ms: u64,
        transcribe_ms: u64,
    ) {
        self.record(TelemetryEntry {
            ts: now_ms(),
            kind: "voice".into(),
            goal: Some(transcript.chars().take(120).collect()),
            provider: Some("local-whisper".into()),
            model: Some(model.into()),
            voice_hangover_ms: Some(hangover_ms),
            audio_duration_ms: Some(audio_duration_ms),
            transcribe_ms: Some(transcribe_ms),
            capture_ms: None,
            llm_ms: None,
            exec_ms: None,
            total_ms: Some(hangover_ms + transcribe_ms),
            frame_kb: None,
            actions_count: None,
            warm_worker: Some(true),
            detail: None,
        });
    }

    pub fn record_reflex(&self, goal: &str, summary: &str, match_ms: u64, exec_ms: u64) {
        self.record(TelemetryEntry {
            ts: now_ms(),
            kind: "reflex".into(),
            goal: Some(goal.chars().take(120).collect()),
            provider: Some("rust-reflex".into()),
            model: Some("tier-0".into()),
            voice_hangover_ms: None,
            audio_duration_ms: None,
            transcribe_ms: None,
            capture_ms: Some(0),
            llm_ms: Some(match_ms),
            exec_ms: Some(exec_ms),
            total_ms: Some(match_ms + exec_ms),
            frame_kb: Some(0),
            actions_count: Some(1),
            warm_worker: Some(true),
            detail: Some(summary.chars().take(120).collect()),
        });
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_agent_step(
        &self,
        goal: &str,
        provider: &str,
        model: &str,
        capture_ms: u64,
        llm_ms: u64,
        exec_ms: u64,
        frame_kb: u64,
        actions_count: usize,
        warm_worker: bool,
        detail: Option<String>,
    ) {
        self.record(TelemetryEntry {
            ts: now_ms(),
            kind: "agent_step".into(),
            goal: Some(goal.chars().take(120).collect()),
            provider: Some(provider.into()),
            model: Some(model.into()),
            voice_hangover_ms: None,
            audio_duration_ms: None,
            transcribe_ms: None,
            capture_ms: Some(capture_ms),
            llm_ms: Some(llm_ms),
            exec_ms: Some(exec_ms),
            total_ms: Some(capture_ms + llm_ms + exec_ms),
            frame_kb: Some(frame_kb),
            actions_count: Some(actions_count),
            warm_worker: Some(warm_worker),
            detail,
        });
    }

    pub fn load_recent(&self, limit: usize) -> Vec<TelemetryEntry> {
        let Ok(raw) = fs::read_to_string(&self.path) else {
            return Vec::new();
        };
        let mut entries: Vec<TelemetryEntry> = raw
            .lines()
            .filter_map(|l| serde_json::from_str::<TelemetryEntry>(l).ok())
            .collect();
        if entries.len() > limit {
            entries.drain(0..entries.len() - limit);
        }
        entries
    }

    pub fn summary_json(&self) -> Value {
        let entries = self.load_recent(500);
        let voice_infer: Vec<u64> = entries
            .iter()
            .filter(|e| e.kind == "voice")
            .filter_map(|e| e.transcribe_ms)
            .collect();
        let voice_total: Vec<u64> = entries
            .iter()
            .filter(|e| e.kind == "voice")
            .filter_map(|e| e.total_ms)
            .collect();
        let reflex_total: Vec<u64> = entries
            .iter()
            .filter(|e| e.kind == "reflex")
            .filter_map(|e| e.total_ms)
            .collect();
        let capture_ms: Vec<u64> = entries
            .iter()
            .filter(|e| e.kind == "agent_step")
            .filter_map(|e| e.capture_ms)
            .collect();
        let llm_ms: Vec<u64> = entries
            .iter()
            .filter(|e| e.kind == "agent_step")
            .filter_map(|e| e.llm_ms)
            .collect();
        let exec_ms: Vec<u64> = entries
            .iter()
            .filter(|e| e.kind == "agent_step")
            .filter_map(|e| e.exec_ms)
            .collect();

        let recent: Vec<&TelemetryEntry> = entries.iter().rev().take(20).collect();

        json!({
            "localOnly": true,
            "gitignored": true,
            "logPath": self.path.to_string_lossy(),
            "totalRecords": entries.len(),
            "stats": {
                "voiceTranscribeMs": stats_obj(&voice_infer),
                "voiceEndToEndMs": stats_obj(&voice_total),
                "reflexTotalMs": stats_obj(&reflex_total),
                "captureMs": stats_obj(&capture_ms),
                "llmMs": stats_obj(&llm_ms),
                "actionExecMs": stats_obj(&exec_ms),
            },
            "recent": recent,
        })
    }
}

fn stats_obj(vals: &[u64]) -> Value {
    if vals.is_empty() {
        return json!({ "count": 0 });
    }
    let mut sorted = vals.to_vec();
    sorted.sort_unstable();
    let count = sorted.len();
    let sum: u64 = sorted.iter().sum();
    let avg = sum / (count as u64);
    let p50 = sorted[count / 2];
    let p95 = sorted[((count as f64 * 0.95).ceil() as usize).saturating_sub(1).min(count - 1)];
    let min = sorted[0];
    let max = sorted[count - 1];
    json!({
        "count": count,
        "min": min,
        "avg": avg,
        "p50": p50,
        "p95": p95,
        "max": max,
    })
}
