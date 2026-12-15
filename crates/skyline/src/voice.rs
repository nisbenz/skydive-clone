use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{broadcast, oneshot, Mutex};

use crate::config::config_dir;
use crate::monitor::LocalPerfMonitor;
use crate::types::{now_ms, WsEvent};

pub(crate) struct WhisperWorker {
    _child: Child,
    stdin: ChildStdin,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<(String, u64)>>>>>,
    next_id: AtomicU64,
}

/// 100% Local Offline Rust Voice Engine (ultra-low-latency):
///   - Captures 16 kHz mono PCM16 via PipeWire/PulseAudio `parec` (20ms latency, 32ms chunks)
///   - Pure Rust RMS Energy VAD + 260ms pre-roll + adaptive 340ms/480ms hangover
///   - Persistent pre-warmed local `faster-whisper` (`tiny.en` INT8, ~90-130ms)
pub struct LocalVoiceEngine {
    worker: Arc<Mutex<Option<Arc<Mutex<WhisperWorker>>>>>,
    listening: Arc<AtomicBool>,
    capture_kill: Arc<Mutex<Option<oneshot::Sender<()>>>>,
    events_tx: broadcast::Sender<WsEvent>,
    monitor: Arc<LocalPerfMonitor>,
    on_transcript: Arc<Mutex<Option<Arc<dyn Fn(String, u64) + Send + Sync>>>>,
    model_name: String,
    language: String,
    script_path: PathBuf,
}

impl LocalVoiceEngine {
    pub fn new(
        events_tx: broadcast::Sender<WsEvent>,
        monitor: Arc<LocalPerfMonitor>,
        model_name: String,
        language: String,
    ) -> Self {
        let script_path = std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join("scripts/whisper_daemon.py");

        Self {
            worker: Arc::new(Mutex::new(None)),
            listening: Arc::new(AtomicBool::new(false)),
            capture_kill: Arc::new(Mutex::new(None)),
            events_tx,
            monitor,
            on_transcript: Arc::new(Mutex::new(None)),
            model_name,
            language,
            script_path,
        }
    }

    /// Pre-warm Whisper asynchronously at server boot so the first voice command has 0ms load wait.
    pub fn prewarm(self: &Arc<Self>) {
        let me = self.clone();
        tokio::spawn(async move {
            let _ = me.ensure_worker().await;
        });
    }

    pub async fn set_transcript_handler<F>(&self, f: F)
    where
        F: Fn(String, u64) + Send + Sync + 'static,
    {
        *self.on_transcript.lock().await = Some(Arc::new(f));
    }

    pub fn is_listening(&self) -> bool {
        self.listening.load(Ordering::Relaxed)
    }

    fn resolve_python(&self) -> Option<PathBuf> {
        if let Ok(explicit) = std::env::var("SKYLINE_VOICE_PYTHON") {
            let p = PathBuf::from(explicit);
            if p.exists() {
                return Some(p);
            }
        }
        let venv = config_dir().join("voice-venv/bin/python");
        if venv.exists() {
            return Some(venv);
        }
        if let Some(home) = dirs::home_dir() {
            let home_venv = home.join(".config/skyline/voice-venv/bin/python");
            if home_venv.exists() {
                return Some(home_venv);
            }
        }
        Some(PathBuf::from("python3"))
    }

    pub async fn ensure_worker(&self) -> Result<Arc<Mutex<WhisperWorker>>> {
        {
            let guard = self.worker.lock().await;
            if let Some(w) = guard.as_ref() {
                return Ok(w.clone());
            }
        }

        let py = self
            .resolve_python()
            .ok_or_else(|| anyhow!("Python not found for local Whisper"))?;
        if !self.script_path.exists() {
            return Err(anyhow!(
                "scripts/whisper_daemon.py not found at {}",
                self.script_path.display()
            ));
        }

        let _ = self.events_tx.send(WsEvent::VoiceStatus {
            message: format!("Loading local Whisper ({})…", self.model_name),
            transcript: None,
            latency_ms: None,
        });

        let mut child = Command::new(py)
            .arg(&self.script_path)
            .arg("--model")
            .arg(&self.model_name)
            .env("PYTHONUNBUFFERED", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;

        let stdin = child.stdin.take().ok_or_else(|| anyhow!("No whisper stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("No whisper stdout"))?;
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<(String, u64)>>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let (ready_tx, ready_rx) = oneshot::channel::<Result<u64>>();
        let pending_clone = pending.clone();
        let events_clone = self.events_tx.clone();
        let model_clone = self.model_name.clone();

        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            let mut ready_tx_opt = Some(ready_tx);
            while let Ok(Some(line)) = reader.next_line().await {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    if v["event"] == "ready" {
                        let load_ms = v["load_ms"].as_u64().unwrap_or(0);
                        let _ = events_clone.send(WsEvent::VoiceStatus {
                            message: format!("Local Whisper ready ({} · {}ms)", model_clone, load_ms),
                            transcript: None,
                            latency_ms: None,
                        });
                        if let Some(tx) = ready_tx_opt.take() {
                            let _ = tx.send(Ok(load_ms));
                        }
                        continue;
                    }
                    if let Some(id) = v["id"].as_u64() {
                        if let Some(tx) = pending_clone.lock().await.remove(&id) {
                            if let Some(err) = v["error"].as_str() {
                                let _ = tx.send(Err(anyhow!(err.to_string())));
                            } else {
                                let text = v["text"].as_str().unwrap_or("").to_string();
                                let lat = v["latency_ms"].as_u64().unwrap_or(0);
                                let _ = tx.send(Ok((text, lat)));
                            }
                        }
                    }
                }
            }
            if let Some(tx) = ready_tx_opt.take() {
                let _ = tx.send(Err(anyhow!("Whisper daemon exited before ready")));
            }
        });

        tokio::time::timeout(std::time::Duration::from_secs(30), ready_rx)
            .await
            .map_err(|_| anyhow!("Timed out waiting for local Whisper"))??
            ?;

        let worker = Arc::new(Mutex::new(WhisperWorker {
            _child: child,
            stdin,
            pending,
            next_id: AtomicU64::new(1),
        }));
        *self.worker.lock().await = Some(worker.clone());
        Ok(worker)
    }

    /// Transcribe a raw 16 kHz mono signed-16-bit PCM buffer directly via warm local Whisper.
    pub async fn transcribe_pcm16(&self, pcm16: &[u8]) -> Result<(String, u64)> {
        if pcm16.len() < 3200 {
            return Ok((String::new(), 0));
        }
        let worker_arc = self.ensure_worker().await?;
        let (tx, rx) = oneshot::channel();
        let req_line = {
            let mut w = worker_arc.lock().await;
            let id = w.next_id.fetch_add(1, Ordering::Relaxed);
            w.pending.lock().await.insert(id, tx);
            let req = serde_json::json!({
                "id": id,
                "pcm16_b64": B64.encode(pcm16),
                "sample_rate": 16000,
                "language": self.language,
            });
            let line = format!("{}\n", req);
            w.stdin.write_all(line.as_bytes()).await?;
            w.stdin.flush().await?;
            line
        };
        let _ = req_line;

        tokio::time::timeout(std::time::Duration::from_secs(15), rx)
            .await
            .map_err(|_| anyhow!("Whisper transcription timed out"))??
    }

    pub async fn start_listening(self: &Arc<Self>) -> Result<()> {
        if self.listening.swap(true, Ordering::SeqCst) {
            return Ok(());
        }

        // Pre-warm Whisper asynchronously
        let me = self.clone();
        tokio::spawn(async move {
            let _ = me.ensure_worker().await;
        });

        if cfg!(target_os = "linux") {
            let (kill_tx, mut kill_rx) = oneshot::channel::<()>();
            *self.capture_kill.lock().await = Some(kill_tx);

            let me2 = self.clone();
            tokio::spawn(async move {
                let Ok(mut child) = Command::new("parec")
                    .args([
                        "--format=s16le",
                        "--rate=16000",
                        "--channels=1",
                        "--latency-msec=20",
                    ])
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                else {
                    let _ = me2.events_tx.send(WsEvent::VoiceStatus {
                        message: "Voice: parec mic capture unavailable".into(),
                        transcript: None,
                        latency_ms: None,
                    });
                    return;
                };

                let _ = me2.events_tx.send(WsEvent::VoiceStatus {
                    message: format!("Listening locally (Whisper {})…", me2.model_name),
                    transcript: None,
                    latency_ms: None,
                });

                let Some(mut stdout) = child.stdout.take() else {
                    return;
                };

                // 1024 bytes = 32ms chunks at 16 kHz mono s16le for snappy VAD end-of-speech detection
                let mut buf = [0u8; 1024];
                let mut pre_roll: Vec<Vec<u8>> = Vec::new();
                let mut speech: Vec<u8> = Vec::new();
                let mut speaking = false;
                let mut speech_started_at = 0u64;
                let mut last_voice_at = 0u64;
                let mut last_level_at = 0u64;
                let mut noise_floor = 0.012f32;

                loop {
                    tokio::select! {
                        _ = &mut kill_rx => {
                            let _ = child.kill().await;
                            break;
                        }
                        res = stdout.read(&mut buf) => {
                            let Ok(n) = res else { break; };
                            if n == 0 { break; }
                            let chunk = &buf[..n];

                            // Pure-Rust RMS energy calculation
                            let samples = n / 2;
                            let mut sum_sq = 0.0f32;
                            for i in 0..samples {
                                let s = i16::from_le_bytes([chunk[i * 2], chunk[i * 2 + 1]]) as f32 / 32768.0;
                                sum_sq += s * s;
                            }
                            let rms = (sum_sq / (samples.max(1) as f32)).sqrt();
                            let now = now_ms();

                            if !speaking {
                                noise_floor = noise_floor * 0.96 + rms.min(0.04) * 0.04;
                            }
                            let threshold = (noise_floor * 2.6).max(0.020);
                            let voiced = rms > threshold;

                            if now.saturating_sub(last_level_at) >= 48 {
                                last_level_at = now;
                                let level = (rms * 9.5).powf(0.78).min(1.0);
                                let _ = me2.events_tx.send(WsEvent::VoiceLevel {
                                    level,
                                    speaking: speaking || voiced,
                                });
                            }

                            if voiced {
                                last_voice_at = now;
                                if !speaking {
                                    speaking = true;
                                    speech_started_at = now;
                                    speech.clear();
                                    for p in pre_roll.drain(..) {
                                        speech.extend_from_slice(&p);
                                    }
                                    speech.extend_from_slice(chunk);
                                    let _ = me2.events_tx.send(WsEvent::VoiceStatus {
                                        message: "Hearing your voice…".into(),
                                        transcript: None,
                                        latency_ms: None,
                                    });
                                } else {
                                    speech.extend_from_slice(chunk);
                                }
                            } else if speaking {
                                speech.extend_from_slice(chunk);
                                let spoken_ms = now.saturating_sub(speech_started_at);
                                // Adaptive low-latency hangover: 340ms for snappy short commands, 480ms for longer sentences
                                let hangover_ms: u64 = if spoken_ms <= 1800 { 340 } else { 480 };
                                let silent_ms = now.saturating_sub(last_voice_at);
                                if silent_ms >= hangover_ms || spoken_ms >= 14_000 {
                                    let clip = std::mem::take(&mut speech);
                                    speaking = false;
                                    if clip.len() >= 8000 {
                                        let audio_ms = (clip.len() as u64) * 1000 / 32000;
                                        let me3 = me2.clone();
                                        tokio::spawn(async move {
                                            let _ = me3.events_tx.send(WsEvent::VoiceStatus {
                                                message: "Transcribing…".into(),
                                                transcript: None,
                                                latency_ms: None,
                                            });
                                            if let Ok((text, ms)) = me3.transcribe_pcm16(&clip).await {
                                                if !text.is_empty() {
                                                    me3.monitor.record_voice(
                                                        &me3.model_name,
                                                        &text,
                                                        audio_ms,
                                                        silent_ms,
                                                        ms,
                                                    );
                                                    let _ = me3.events_tx.send(WsEvent::VoiceStatus {
                                                        message: format!("Heard ({}ms): \"{}\"", ms, text),
                                                        transcript: Some(text.clone()),
                                                        latency_ms: Some(ms),
                                                    });
                                                    if let Some(cb) = me3.on_transcript.lock().await.clone() {
                                                        cb(text, ms);
                                                    }
                                                }
                                            }
                                        });
                                    }
                                }
                            } else {
                                pre_roll.push(chunk.to_vec());
                                if pre_roll.len() > 8 {
                                    pre_roll.remove(0);
                                }
                            }
                        }
                    }
                }
            });
        }
        Ok(())
    }

    pub async fn stop_listening(&self) {
        self.listening.store(false, Ordering::SeqCst);
        if let Some(tx) = self.capture_kill.lock().await.take() {
            let _ = tx.send(());
        }
        let _ = self.events_tx.send(WsEvent::VoiceLevel {
            level: 0.0,
            speaking: false,
        });
    }
}
