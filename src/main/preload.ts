import { contextBridge, ipcRenderer } from "electron";
import { IPC, type SkylineRendererAPI } from "../shared/ipc.js";
import type {
  ActivityEntry,
  CursorSpeedMode,
  OverlayState,
  SessionStatus,
  SkylineConfig,
} from "../shared/types.js";

const api: SkylineRendererAPI = {
  getState: () => ipcRenderer.invoke(IPC.GET_STATE),
  getConfig: () => ipcRenderer.invoke(IPC.GET_CONFIG),
  updateConfig: (partial: Partial<SkylineConfig>) =>
    ipcRenderer.invoke(IPC.UPDATE_CONFIG, partial),
  getPresets: () => ipcRenderer.invoke(IPC.GET_PRESETS),
  getSkills: () => ipcRenderer.invoke(IPC.GET_SKILLS),
  toggleSkill: (id: string, enabled: boolean) =>
    ipcRenderer.invoke(IPC.TOGGLE_SKILL, id, enabled),
  runGoal: (goal: string) => ipcRenderer.invoke(IPC.RUN_GOAL, goal),
  runDemo: () => ipcRenderer.invoke(IPC.RUN_DEMO),
  stop: (reason?: string) => ipcRenderer.invoke(IPC.STOP, reason),
  pause: () => ipcRenderer.invoke(IPC.PAUSE),
  resume: () => ipcRenderer.invoke(IPC.RESUME),
  setSpeed: (mode: CursorSpeedMode) => ipcRenderer.invoke(IPC.SET_SPEED, mode),
  resolveSafety: (reviewId: string, approved: boolean) =>
    ipcRenderer.invoke(IPC.RESOLVE_SAFETY, reviewId, approved),
  sendVoicePartial: (text: string) => ipcRenderer.invoke(IPC.VOICE_PARTIAL, text),
  sendVoiceFinal: (text: string) => ipcRenderer.invoke(IPC.VOICE_FINAL, text),
  sendAudioChunk: (base64Pcm16: string) =>
    ipcRenderer.invoke(IPC.VOICE_AUDIO_CHUNK, base64Pcm16),
  toggleMic: (active?: boolean) => ipcRenderer.invoke(IPC.TOGGLE_MIC, active),
  resizeWidget: (width: number, height: number) =>
    ipcRenderer.invoke(IPC.RESIZE_WIDGET, width, height),
  closeBar: () => ipcRenderer.invoke(IPC.CLOSE_BAR),
  quitApp: () => ipcRenderer.invoke(IPC.QUIT_APP),
  setOverlayInteractive: (interactive: boolean) =>
    ipcRenderer.invoke(IPC.SET_OVERLAY_INTERACTIVE, interactive),
  runDoctor: () => ipcRenderer.invoke(IPC.RUN_DOCTOR),
  discoverLocal: () => ipcRenderer.invoke(IPC.DISCOVER_LOCAL),
  getMcpInfo: () => ipcRenderer.invoke(IPC.GET_MCP_INFO),
  testOverlayPing: () => ipcRenderer.invoke(IPC.TEST_OVERLAY_PING),
  capturePreview: () => ipcRenderer.invoke(IPC.CAPTURE_PREVIEW),
  clearOverlay: () => ipcRenderer.invoke(IPC.CLEAR_OVERLAY),

  onOverlay: (cb: (state: OverlayState) => void) => {
    const fn = (_ev: Electron.IpcRendererEvent, data: OverlayState) => cb(data);
    ipcRenderer.on(IPC.EVENT_OVERLAY, fn);
    return () => ipcRenderer.removeListener(IPC.EVENT_OVERLAY, fn);
  },
  onActivity: (cb: (entry: ActivityEntry) => void) => {
    const fn = (_ev: Electron.IpcRendererEvent, data: ActivityEntry) => cb(data);
    ipcRenderer.on(IPC.EVENT_ACTIVITY, fn);
    return () => ipcRenderer.removeListener(IPC.EVENT_ACTIVITY, fn);
  },
  onStatus: (
    cb: (payload: { status: SessionStatus; goal: string; micActive: boolean }) => void
  ) => {
    const fn = (
      _ev: Electron.IpcRendererEvent,
      data: { status: SessionStatus; goal: string; micActive: boolean }
    ) => cb(data);
    ipcRenderer.on(IPC.EVENT_STATUS, fn);
    return () => ipcRenderer.removeListener(IPC.EVENT_STATUS, fn);
  },
  onFrame: (cb: (dataUrl: string) => void) => {
    const fn = (_ev: Electron.IpcRendererEvent, data: string) => cb(data);
    ipcRenderer.on(IPC.EVENT_FRAME, fn);
    return () => ipcRenderer.removeListener(IPC.EVENT_FRAME, fn);
  },
  onConfig: (cb: (config: SkylineConfig) => void) => {
    const fn = (_ev: Electron.IpcRendererEvent, data: SkylineConfig) => cb(data);
    ipcRenderer.on(IPC.EVENT_CONFIG, fn);
    return () => ipcRenderer.removeListener(IPC.EVENT_CONFIG, fn);
  },
  onSpeak: (cb: (text: string) => void) => {
    const fn = (_ev: Electron.IpcRendererEvent, text: string) => cb(text);
    ipcRenderer.on(IPC.EVENT_SPEAK, fn);
    return () => ipcRenderer.removeListener(IPC.EVENT_SPEAK, fn);
  },
  onVoiceLevel: (cb: (payload: { level: number; speaking: boolean }) => void) => {
    const fn = (
      _ev: Electron.IpcRendererEvent,
      data: { level: number; speaking: boolean }
    ) => cb(data);
    ipcRenderer.on(IPC.EVENT_VOICE_LEVEL, fn);
    return () => ipcRenderer.removeListener(IPC.EVENT_VOICE_LEVEL, fn);
  },
  onVoiceStatus: (
    cb: (payload: { message: string; transcript?: string; latencyMs?: number }) => void
  ) => {
    const fn = (
      _ev: Electron.IpcRendererEvent,
      data: { message: string; transcript?: string; latencyMs?: number }
    ) => cb(data);
    ipcRenderer.on(IPC.EVENT_VOICE_STATUS, fn);
    return () => ipcRenderer.removeListener(IPC.EVENT_VOICE_STATUS, fn);
  },
};

contextBridge.exposeInMainWorld("skyline", api);
