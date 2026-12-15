import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Cpu,
  Mic,
  MicOff,
  Pause,
  Play,
  Plug,
  Radio,
  RefreshCw,
  Shield,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import type {
  ActivityEntry,
  CursorSpeedMode,
  DoctorReport,
  EngineMode,
  OverlayState,
  ProviderPreset,
  SessionStatus,
  SkillDefinition,
  SkylineConfig,
} from "../../shared/types";
import type { LocalServerInfo, McpConnectionInfo } from "../../shared/ipc";
import { skylineApi } from "../api";
import { SafetyCard } from "./SafetyCard";

type DrawerTab = "live" | "models" | "mcp" | "guard";
type ProviderFilter = "all" | "local" | "realtime" | "cloud";

const COMPACT_W = 560;
const COMPACT_H = 72;
const SAFETY_H = 212;
const EXPANDED_H = 510;

const LiquidToggle: React.FC<{
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  testId?: string;
}> = ({ checked, onChange, ariaLabel, testId }) => (
  <button
    type="button"
    role="switch"
    data-testid={testId}
    aria-checked={checked}
    aria-label={ariaLabel}
    className={`liquid-toggle ${checked ? "on" : ""}`}
    onClick={() => onChange(!checked)}
  >
    <span className="liquid-toggle-knob" />
  </button>
);

export const SkylineWidget: React.FC = () => {
  const [expanded, setExpanded] = useState(false);
  const [tab, setTab] = useState<DrawerTab>("live");
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>("all");

  const [input, setInput] = useState("");
  const [status, setStatus] = useState<SessionStatus>("idle");
  const [micActive, setMicActive] = useState(false);
  const [voiceMessage, setVoiceMessage] = useState("");
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [voiceSpeaking, setVoiceSpeaking] = useState(false);

  const [config, setConfig] = useState<SkylineConfig | null>(null);
  const [overlay, setOverlay] = useState<OverlayState | null>(null);
  const [activities, setActivities] = useState<ActivityEntry[]>([]);
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [skills, setSkills] = useState<SkillDefinition[]>([]);
  const [localServers, setLocalServers] = useState<LocalServerInfo[]>([]);
  const [mcpInfo, setMcpInfo] = useState<McpConnectionInfo | null>(null);
  const [doctor, setDoctor] = useState<DoctorReport | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const [toast, setToast] = useState("");
  const ttsEnabledRef = useRef(false);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? "" : curr)), 2400);
  };

  useEffect(() => {
    void skylineApi
      .getState()
      .then((s) => {
        setStatus(s.status);
        setMicActive(s.micActive);
        setConfig(s.config);
        setOverlay(s.overlay);
        setActivities(s.activities);
        ttsEnabledRef.current = s.config.voice.ttsEnabled;
        if (s.latestFrameDataUrl) setPreviewUrl(s.latestFrameDataUrl);
      })
      .catch(() => undefined);
    void skylineApi.getPresets().then(setPresets).catch(() => undefined);
    void skylineApi.getSkills().then(setSkills).catch(() => undefined);
    void skylineApi.getMcpInfo().then(setMcpInfo).catch(() => undefined);
    void skylineApi.discoverLocal().then(setLocalServers).catch(() => undefined);

    const u1 = skylineApi.onStatus((st) => {
      setStatus(st.status);
      setMicActive(st.micActive);
    });
    const u2 = skylineApi.onOverlay((ov) => setOverlay(ov));
    const u3 = skylineApi.onActivity((a) =>
      setActivities((prev) => [...prev.slice(-60), a])
    );
    const u4 = skylineApi.onConfig((c) => {
      setConfig(c);
      ttsEnabledRef.current = c.voice.ttsEnabled;
    });
    const u5 = skylineApi.onFrame((url) => setPreviewUrl(url));
    const u6 = skylineApi.onSpeak((text) => {
      if (ttsEnabledRef.current && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
      }
    });
    const u7 = skylineApi.onVoiceLevel(({ level, speaking }) => {
      setVoiceLevel(level);
      setVoiceSpeaking(speaking);
    });
    const u8 = skylineApi.onVoiceStatus(({ message, transcript }) => {
      setVoiceMessage(message);
      if (transcript) {
        showToast(`Voice: "${transcript}"`);
      }
    });

    return () => {
      u1();
      u2();
      u3();
      u4();
      u5();
      u6();
      u7();
      u8();
    };
  }, []);

  const hasSafetyReview = Boolean(overlay?.pendingReview);
  useEffect(() => {
    const targetH = expanded
      ? EXPANDED_H
      : hasSafetyReview
        ? SAFETY_H
        : COMPACT_H;
    void skylineApi.resizeWidget(COMPACT_W, targetH);
  }, [expanded, hasSafetyReview]);

  useEffect(() => {
    if (!micActive) {
      setVoiceLevel(0);
      setVoiceSpeaking(false);
      setVoiceMessage("");
    }
  }, [micActive]);

  const voiceBars: [number, number, number, number] = [
    Math.max(4, Math.round(4 + voiceLevel * 9)),
    Math.max(5, Math.round(5 + voiceLevel * 12)),
    Math.max(4, Math.round(4 + voiceLevel * 11)),
    Math.max(3, Math.round(3 + voiceLevel * 8)),
  ];

  const isBusy =
    status === "thinking" ||
    status === "acting" ||
    status === "reviewing" ||
    status === "paused";

  const filteredPresets = useMemo(() => {
    if (providerFilter === "local") return presets.filter((p) => p.isLocal);
    if (providerFilter === "realtime") return presets.filter((p) => p.supportsRealtime);
    if (providerFilter === "cloud") return presets.filter((p) => !p.isLocal && !p.supportsRealtime);
    return presets;
  }, [presets, providerFilter]);

  const savePartial = async (partial: Partial<SkylineConfig>, label = "Saved") => {
    const updated = await skylineApi.updateConfig(partial);
    setConfig(updated);
    showToast(label);
  };

  const selectPreset = (preset: ProviderPreset) => {
    if (!config) return;
    void savePartial(
      {
        provider: {
          ...config.provider,
          providerId: preset.id,
          protocol: preset.protocol,
          baseUrl: preset.baseUrl,
          model: preset.defaultModel,
        },
      },
      `Switched to ${preset.name.split(" (")[0]}`
    );
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const goal = input.trim();
    if (!goal) return;
    setInput("");
    void skylineApi.runGoal(goal);
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(label);
    } catch {
      showToast(label);
    }
  };

  const captionLine =
    toast ||
    voiceMessage ||
    overlay?.caption ||
    (config
      ? `${config.provider.providerId} · ${config.provider.model} · Rust Core`
      : "Skyline Rust Ready");

  return (
    <div className="widget-root" data-testid="skyline-widget">
      <div className={`liquid-shell status-${status}`}>
        {expanded && (
          <div className="drawer-panel" data-testid="drawer-panel">
            <div className="drawer-header">
              <div className="segmented">
                <button
                  type="button"
                  data-testid="tab-live"
                  className={`segmented-btn ${tab === "live" ? "active" : ""}`}
                  onClick={() => setTab("live")}
                >
                  <Radio size={12} /> Live
                </button>
                <button
                  type="button"
                  data-testid="tab-models"
                  className={`segmented-btn ${tab === "models" ? "active" : ""}`}
                  onClick={() => setTab("models")}
                >
                  <Cpu size={12} /> Models
                </button>
                <button
                  type="button"
                  data-testid="tab-mcp"
                  className={`segmented-btn ${tab === "mcp" ? "active" : ""}`}
                  onClick={() => {
                    setTab("mcp");
                    void skylineApi.getMcpInfo().then(setMcpInfo).catch(() => undefined);
                  }}
                >
                  <Plug size={12} /> MCP
                </button>
                <button
                  type="button"
                  data-testid="tab-guard"
                  className={`segmented-btn ${tab === "guard" ? "active" : ""}`}
                  onClick={() => {
                    setTab("guard");
                    void skylineApi.runDoctor().then(setDoctor).catch(() => undefined);
                  }}
                >
                  <Shield size={12} /> Guard
                </button>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <button
                  type="button"
                  data-testid="btn-collapse"
                  className="g-btn sm"
                  onClick={() => setExpanded(false)}
                  title="Collapse to floating pill"
                >
                  <ChevronDown size={14} />
                </button>
                <button
                  type="button"
                  data-testid="btn-quit"
                  className="g-btn sm"
                  onClick={() => void skylineApi.quitApp()}
                  title="Quit Skyline"
                >
                  <X size={13} />
                </button>
              </div>
            </div>

            <div className="drawer-scroll">
              {tab === "live" && (
                <>
                  <div className="glass-card">
                    <div className="section-title">
                      <span>Instant PC Controls</span>
                      <span style={{ color: "var(--accent)" }}>&lt;1ms Rust</span>
                    </div>
                    <div className="chip-row">
                      <button
                        type="button"
                        data-testid="btn-reflex-browser"
                        className="chip"
                        onClick={() => void skylineApi.runGoal("open browser")}
                      >
                        Open Browser
                      </button>
                      <button
                        type="button"
                        data-testid="btn-reflex-newtab"
                        className="chip"
                        onClick={() => void skylineApi.runGoal("new tab")}
                      >
                        New Tab
                      </button>
                      <button
                        type="button"
                        data-testid="btn-reflex-scroll"
                        className="chip"
                        onClick={() => void skylineApi.runGoal("scroll down")}
                      >
                        Scroll Down
                      </button>
                      <button
                        type="button"
                        data-testid="btn-reflex-terminal"
                        className="chip"
                        onClick={() => void skylineApi.runGoal("open terminal")}
                      >
                        Open Terminal
                      </button>
                      <button
                        type="button"
                        data-testid="btn-demo-tour"
                        className="chip"
                        onClick={() => void skylineApi.runDemo()}
                      >
                        <Sparkles size={11} color="#38bdf8" /> Demo Tour
                      </button>
                    </div>
                  </div>

                  {overlay && overlay.todos.length > 0 && (
                    <div className="glass-card" data-testid="widget-todo-card">
                      <div className="section-title">
                        <span>Active Plan</span>
                        <span>
                          {overlay.todos.filter((t) => t.status === "done").length}/{overlay.todos.length}
                        </span>
                      </div>
                      {overlay.todos.map((item) => (
                        <div key={item.id} className={`todo-item ${item.status}`}>
                          <span className="todo-dot" />
                          <span>{item.text}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="glass-card">
                    <div className="section-title">
                      <span>Cursor Speed &amp; Screen Eye</span>
                      <button
                        type="button"
                        data-testid="btn-see-screen"
                        className="g-btn sm"
                        onClick={async () => {
                          const img = await skylineApi.capturePreview();
                          if (img) {
                            setPreviewUrl(img);
                            showToast("Captured live frame");
                          }
                        }}
                      >
                        <Camera size={12} /> See Screen
                      </button>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                      <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>Motion Speed</span>
                      <div className="segmented">
                        {(["slow", "normal", "fastest"] as CursorSpeedMode[]).map((mode) => (
                          <button
                            key={mode}
                            type="button"
                            data-testid={`btn-speed-${mode}`}
                            className={`segmented-btn ${config?.cursorSpeed === mode ? "active" : ""}`}
                            onClick={() => void skylineApi.setSpeed(mode)}
                          >
                            {mode === "slow" ? "Slow" : mode === "normal" ? "Normal" : "Fast"}
                          </button>
                        ))}
                      </div>
                    </div>

                    {previewUrl && (
                      <img
                        data-testid="screen-preview-img"
                        src={previewUrl}
                        alt="Live desktop capture"
                        style={{
                          width: "100%",
                          maxHeight: 136,
                          objectFit: "cover",
                          borderRadius: 10,
                          marginTop: 10,
                          border: "1px solid rgba(255,255,255,0.18)",
                        }}
                      />
                    )}
                  </div>

                  <div className="glass-card">
                    <div className="section-title">
                      <span>Activity Stream</span>
                      <span data-testid="activity-count">{activities.length} events</span>
                    </div>
                    <div className="activity-feed" data-testid="activity-feed">
                      {activities.length === 0 ? (
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                          Ready. Click Demo Tour, speak via Local Whisper, or drive via Claude Code / Antigravity MCP.
                        </div>
                      ) : (
                        [...activities]
                          .reverse()
                          .slice(0, 12)
                          .map((a) => (
                            <div key={a.id} className="activity-pill">
                              <span className="mini-badge">
                                {(a.engine ?? a.kind).toUpperCase()}
                              </span>
                              <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {a.title}
                              </span>
                              {a.latencyMs !== undefined && (
                                <span className="activity-ms">{a.latencyMs}ms</span>
                              )}
                            </div>
                          ))
                      )}
                    </div>
                  </div>
                </>
              )}

              {tab === "models" && config && (
                <>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <div className="segmented">
                      {(
                        [
                          ["all", "All"],
                          ["local", "Zero-Key"],
                          ["realtime", "Realtime"],
                          ["cloud", "Cloud"],
                        ] as Array<[ProviderFilter, string]>
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          data-testid={`filter-${id}`}
                          className={`segmented-btn ${providerFilter === id ? "active" : ""}`}
                          onClick={() => setProviderFilter(id)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      data-testid="btn-scan-local"
                      className="g-btn sm"
                      onClick={async () => {
                        const found = await skylineApi.discoverLocal();
                        setLocalServers(found);
                        showToast(`Found ${found.length} local server(s)`);
                      }}
                    >
                      <RefreshCw size={11} /> Scan Local
                    </button>
                  </div>

                  {localServers.length > 0 && (
                    <div className="glass-card">
                      <div className="section-title">
                        <span>Detected Local Servers</span>
                        <span className="mini-badge free">FREE</span>
                      </div>
                      {localServers.map((s) => (
                        <div key={s.name} className="row-between">
                          <div>
                            <div style={{ fontSize: 12.5, fontWeight: 600 }}>{s.name}</div>
                            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                              {s.models.length > 0 ? s.models.slice(0, 3).join(", ") : "Running (pull: ollama pull qwen2.5vl:3b)"}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="g-btn sm"
                            onClick={() =>
                              void savePartial(
                                {
                                  provider: {
                                    ...config.provider,
                                    providerId: s.providerId,
                                    protocol: "openai-compatible",
                                    baseUrl: s.url,
                                    model: s.models[0] || "qwen2.5vl:3b",
                                  },
                                },
                                `Connected ${s.name}`
                              )
                            }
                          >
                            Use
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="provider-list">
                    {filteredPresets.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        data-testid={`preset-${p.id}`}
                        className={`provider-tile ${config.provider.providerId === p.id ? "selected" : ""}`}
                        onClick={() => selectPreset(p)}
                      >
                        <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                          {p.name.split(" (")[0]}
                        </div>
                        <div style={{ marginBottom: 3 }}>
                          {p.isLocal && <span className="mini-badge free">ZERO-KEY</span>}
                          {p.supportsRealtime && <span className="mini-badge live">LIVE</span>}
                          <span className="mini-badge">{p.protocol}</span>
                        </div>
                        <div style={{ fontSize: 10.5, color: "var(--text-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                          {p.defaultModel}
                        </div>
                      </button>
                    ))}
                  </div>

                  <div className="glass-card" style={{ display: "flex", flexDirection: "column", gap: 9 }}>
                    <div className="section-title">
                      <span>Active Provider Config</span>
                      <span>{config.provider.providerId}</span>
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      <div className="glass-field">
                        <label>Model ID</label>
                        <input
                          data-testid="input-model"
                          value={config.provider.model}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              provider: { ...config.provider, model: e.target.value },
                            })
                          }
                        />
                      </div>
                      <div className="glass-field">
                        <label>API Key (optional for Local / CLI)</label>
                        <input
                          data-testid="input-apikey"
                          type="password"
                          placeholder="Uses env var if blank"
                          value={config.provider.apiKey ?? ""}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              provider: { ...config.provider, apiKey: e.target.value },
                            })
                          }
                        />
                      </div>
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: 8 }}>
                      <div className="glass-field">
                        <label>Endpoint / Base URL</label>
                        <input
                          data-testid="input-baseurl"
                          value={config.provider.baseUrl}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              provider: { ...config.provider, baseUrl: e.target.value },
                            })
                          }
                        />
                      </div>
                      <div className="glass-field">
                        <label>Engine</label>
                        <select
                          data-testid="select-engine"
                          value={config.engineMode}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              engineMode: e.target.value as EngineMode,
                            })
                          }
                        >
                          <option value="auto">Auto</option>
                          <option value="live">Realtime Live</option>
                          <option value="agent">Batched Loop</option>
                          <option value="reflex">Reflex Only</option>
                        </select>
                      </div>
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-end" }}>
                      <button
                        type="button"
                        data-testid="btn-save-connection"
                        className="g-btn sm primary"
                        onClick={() =>
                          void savePartial({
                            provider: config.provider,
                            engineMode: config.engineMode,
                          })
                        }
                      >
                        <Check size={12} /> Save Connection
                      </button>
                    </div>
                  </div>
                </>
              )}

              {tab === "mcp" && (
                <>
                  <div className="glass-card">
                    <div className="section-title">
                      <span>Rust MCP Agent Bridge</span>
                      <span className="mini-badge free" data-testid="mcp-bridge-status">
                        {mcpInfo?.bridgeRunning ? `● ${mcpInfo.bridgeUrl}` : "Standby"}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                      Connect <strong>Claude Code</strong>, <strong>Antigravity</strong>, <strong>Codex</strong>, or <strong>Cursor</strong> directly to Skyline's Rust MCP server. Zero extra API keys required!
                    </div>
                    <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                      <button
                        type="button"
                        data-testid="btn-copy-claude-mcp"
                        className="g-btn sm primary"
                        onClick={() =>
                          mcpInfo && void copyText(mcpInfo.claudeCliCommand, "Copied Claude Code cmd")
                        }
                      >
                        <Copy size={12} /> Copy Claude Code Cmd
                      </button>
                      <button
                        type="button"
                        data-testid="btn-copy-json-mcp"
                        className="g-btn sm"
                        onClick={() =>
                          mcpInfo && void copyText(mcpInfo.mcpJsonSnippet, "Copied MCP JSON")
                        }
                      >
                        <Copy size={12} /> Copy Antigravity JSON
                      </button>
                    </div>
                  </div>

                  {mcpInfo && (
                    <div className="glass-card">
                      <div className="section-title">
                        <span>Claude Code Command</span>
                      </div>
                      <pre className="code-snippet" data-testid="claude-mcp-snippet">{mcpInfo.claudeCliCommand}</pre>

                      <div className="section-title" style={{ marginTop: 10 }}>
                        <span>Antigravity / Cursor / Windsurf JSON</span>
                      </div>
                      <pre className="code-snippet" data-testid="json-mcp-snippet">{mcpInfo.mcpJsonSnippet}</pre>
                    </div>
                  )}
                </>
              )}

              {tab === "guard" && config && (
                <>
                  <div className="glass-card">
                    <div className="section-title">
                      <span>Safety &amp; Privacy Controls</span>
                      <span className="mini-badge free">RAM-ONLY FRAMES</span>
                    </div>

                    <div className="row-between">
                      <div>
                        <div style={{ fontSize: 12.5, fontWeight: 500 }}>Two-Stage Safety Gate</div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          Block wipes · Countdown sends · Confirm deletes &amp; sudo
                        </div>
                      </div>
                      <LiquidToggle
                        testId="toggle-safety"
                        checked={config.safety.enabled}
                        ariaLabel="Toggle Two-Stage Safety Gate"
                        onChange={(v) =>
                          void savePartial({ safety: { ...config.safety, enabled: v } })
                        }
                      />
                    </div>

                    <div className="row-between">
                      <div>
                        <div style={{ fontSize: 12.5, fontWeight: 500 }}>Physical Mouse Takeover</div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          Move your mouse anytime to immediately halt the agent
                        </div>
                      </div>
                      <LiquidToggle
                        testId="toggle-takeover"
                        checked={config.mouseTakeoverEnabled}
                        ariaLabel="Toggle Mouse Takeover"
                        onChange={(v) => void savePartial({ mouseTakeoverEnabled: v })}
                      />
                    </div>

                    <div className="row-between">
                      <div>
                        <div style={{ fontSize: 12.5, fontWeight: 500 }}>Mask Sensitive Apps</div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          Auto-blank screen frames when password managers are focused
                        </div>
                      </div>
                      <LiquidToggle
                        testId="toggle-privacy-mask"
                        checked={config.privacy.maskSensitiveApps}
                        ariaLabel="Toggle Sensitive App Masking"
                        onChange={(v) =>
                          void savePartial({
                            privacy: { ...config.privacy, maskSensitiveApps: v },
                          })
                        }
                      />
                    </div>

                    <div className="row-between">
                      <div>
                        <div style={{ fontSize: 12.5, fontWeight: 500 }}>Spoken TTS Feedback</div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          Read Skyline's short status replies aloud
                        </div>
                      </div>
                      <LiquidToggle
                        testId="toggle-tts"
                        checked={config.voice.ttsEnabled}
                        ariaLabel="Toggle Voice TTS"
                        onChange={(v) =>
                          void savePartial({ voice: { ...config.voice, ttsEnabled: v } })
                        }
                      />
                    </div>
                  </div>

                  {skills.length > 0 && (
                    <div className="glass-card">
                      <div className="section-title">
                        <span>Skills ({skills.length})</span>
                      </div>
                      {skills.map((s) => (
                        <div key={s.id} className="row-between">
                          <div>
                            <div style={{ fontSize: 12, fontWeight: 500 }}>{s.name}</div>
                            <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>{s.description}</div>
                          </div>
                          <LiquidToggle
                            testId={`toggle-skill-${s.id}`}
                            checked={s.enabled}
                            ariaLabel={`Toggle skill ${s.name}`}
                            onChange={async (v) => {
                              const next = await skylineApi.toggleSkill(s.id, v);
                              setSkills(next);
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  )}

                  {doctor && (
                    <div className="glass-card" data-testid="doctor-card">
                      <div className="section-title">
                        <span>System Doctor · {doctor.desktop}</span>
                        <button
                          type="button"
                          data-testid="btn-refresh-doctor"
                          className="g-btn sm"
                          onClick={() => void skylineApi.runDoctor().then(setDoctor)}
                        >
                          <RefreshCw size={11} />
                        </button>
                      </div>
                      {doctor.checks.map((c) => (
                        <div key={c.name} className="row-between">
                          <div>
                            <div style={{ fontSize: 12, fontWeight: 500 }}>
                              {c.ok ? "✓" : "✗"} {c.name}
                            </div>
                            <div style={{ fontSize: 10.5, color: c.ok ? "var(--text-muted)" : "#fde68a" }}>
                              {c.hint || c.detail}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {overlay?.pendingReview && (
          <SafetyCard
            review={overlay.pendingReview}
            onResolve={(id, approved) => void skylineApi.resolveSafety(id, approved)}
          />
        )}

        <form className="pill-bar" onSubmit={handleSubmit}>
          <button
            type="button"
            data-testid="btn-orb"
            className={`liquid-orb-btn ${status}`}
            style={
              micActive
                ? {
                    transform: `scale(${(1 + voiceLevel * 0.14).toFixed(3)})`,
                    boxShadow: voiceSpeaking
                      ? "inset 0 2px 3px rgba(255,255,255,0.9), 0 0 26px rgba(56,189,248,0.9)"
                      : undefined,
                  }
                : undefined
            }
            onClick={() => setExpanded((v) => !v)}
            title="Toggle Skyline Widget Panel"
          >
            <Sparkles size={15} color="#ffffff" />
          </button>

          <button
            type="button"
            data-testid="btn-mic"
            className={`g-btn ${micActive ? "active-mic" : ""}`}
            onClick={() => void skylineApi.toggleMic()}
            title={micActive ? "Stop local Whisper voice" : "Start 100% local Whisper voice"}
          >
            {micActive ? (
              <>
                <Mic size={14} />
                <span className="voice-bars">
                  {voiceBars.map((h, i) => (
                    <span key={i} style={{ height: `${h}px` }} />
                  ))}
                </span>
              </>
            ) : (
              <MicOff size={14} />
            )}
          </button>

          <div className="pill-input-wrap">
            <input
              data-testid="input-goal"
              className="pill-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder='Ask Skyline… ("open browser", "close browser")'
              onKeyDown={(e) => {
                if (e.key === "Escape" && !isBusy && expanded) {
                  setExpanded(false);
                }
              }}
              autoFocus
            />
            <div className="pill-subline" data-testid="pill-subline">
              {mcpInfo?.bridgeRunning && <span className="dot-live" title="Rust MCP Bridge Active" />}
              <span>{captionLine}</span>
            </div>
          </div>

          {isBusy ? (
            <>
              <button
                type="button"
                data-testid="btn-pause-resume"
                className="g-btn"
                onClick={() =>
                  void (status === "paused" ? skylineApi.resume() : skylineApi.pause())
                }
                title={status === "paused" ? "Resume" : "Pause"}
              >
                {status === "paused" ? <Play size={14} /> : <Pause size={14} />}
              </button>
              <button
                type="button"
                data-testid="btn-stop"
                className="g-btn danger"
                onClick={() => void skylineApi.stop("Stopped by user")}
                title="Stop (or Esc ×2)"
              >
                <Square size={12} /> Stop
              </button>
            </>
          ) : (
            <button
              type="submit"
              data-testid="btn-submit"
              className="g-btn primary"
              title="Run command"
            >
              <ArrowUp size={15} />
            </button>
          )}

          <button
            type="button"
            data-testid="btn-expand"
            className="g-btn"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? "Collapse widget" : "Expand Skyline Widget (Models, MCP, Guard)"}
          >
            {expanded ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
          </button>
        </form>
      </div>
    </div>
  );
};
