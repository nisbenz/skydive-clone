import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type Electron from "electron";
import { IPC } from "../shared/ipc.js";
import {
  getHyprlandWorkArea,
  isHyprlandSession,
  positionHyprlandWindow,
  registerHyprlandWindowRules,
} from "./hyprland.js";

const require = createRequire(import.meta.url);
const {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  screen,
} = require("electron") as typeof Electron;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isDemoArg = process.argv.includes("--demo");
const isVirtualArg = process.argv.includes("--virtual");
const port = Number(process.env["SKYLINE_BRIDGE_PORT"] || 47821);
const apiBase = `http://127.0.0.1:${port}`;

const WIDGET_TITLE = "Skyline Widget";
const DEFAULT_WIDGET_WIDTH = 560;
const DEFAULT_WIDGET_HEIGHT = 72;

if (process.platform === "linux") {
  app.commandLine.appendSwitch("enable-transparent-visuals");
  if (isHyprlandSession() || process.env["XDG_SESSION_TYPE"] === "wayland") {
    app.commandLine.appendSwitch("ozone-platform-hint", "auto");
  }
}

let widgetWindow: Electron.BrowserWindow | null = null;
let rustProc: ChildProcess | null = null;
let lastEscAt = 0;

function getPreloadPath(): string {
  return path.join(__dirname, "preload.cjs");
}

function resolveRustBinary(): string | null {
  const ext = process.platform === "win32" ? ".exe" : "";
  const root = path.resolve(__dirname, "..", "..");
  const candidates = [
    path.join(root, "target", "release", `skyline${ext}`),
    path.join(root, "target", "debug", `skyline${ext}`),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

async function waitForRustServer(timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${apiBase}/health`);
      if (res.ok) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

async function ensureRustBackend(): Promise<void> {
  if (await waitForRustServer(350)) {
    return;
  }
  const bin = resolveRustBinary();
  if (!bin) {
    throw new Error(
      "Compiled Rust binary `target/release/skyline` not found. Run `cargo build --release` first."
    );
  }
  const staticDir = path.join(__dirname, "..", "renderer");
  const args = ["serve", "--port", String(port), "--static-dir", staticDir];
  if (isDemoArg) args.push("--demo");
  if (isVirtualArg) args.push("--virtual");

  rustProc = spawn(bin, args, {
    stdio: "inherit",
    env: process.env,
  });

  const ok = await waitForRustServer(8000);
  if (!ok) {
    throw new Error("Skyline Rust backend failed to start within 8s");
  }
}

function loadView(win: Electron.BrowserWindow, view: "widget" | "overlay"): void {
  const url = `${apiBase}/?view=${view}&api=${encodeURIComponent(apiBase)}`;
  void win.loadURL(url);
}

async function computeAnchoredWidgetRect(
  width: number,
  height: number
): Promise<{ x: number; y: number; width: number; height: number }> {
  const hyprArea = await getHyprlandWorkArea();
  if (hyprArea) {
    const usableW = hyprArea.width - hyprArea.reservedLeft - hyprArea.reservedRight;
    const x = Math.round(hyprArea.x + hyprArea.reservedLeft + (usableW - width) / 2);
    const bottomEdge = hyprArea.y + hyprArea.height - hyprArea.reservedBottom - 16;
    const y = Math.max(hyprArea.y + hyprArea.reservedTop + 12, Math.round(bottomEdge - height));
    return { x, y, width, height };
  }
  const display = screen.getPrimaryDisplay();
  const wa = display.workArea;
  const x = Math.round(wa.x + (wa.width - width) / 2);
  const y = Math.max(wa.y + 12, Math.round(wa.y + wa.height - height - 18));
  return { x, y, width, height };
}

async function createWidgetWindow(): Promise<Electron.BrowserWindow> {
  const rect = await computeAnchoredWidgetRect(DEFAULT_WIDGET_WIDTH, DEFAULT_WIDGET_HEIGHT);
  const win = new BrowserWindow({
    title: WIDGET_TITLE,
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    minWidth: 420,
    minHeight: 66,
    maxWidth: 760,
    maxHeight: 640,
    transparent: true,
    backgroundColor: "#00000000",
    frame: false,
    hasShadow: false,
    resizable: true,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: getPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.setAlwaysOnTop(true, "floating");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.on("page-title-updated", (ev) => ev.preventDefault());

  win.once("ready-to-show", () => {
    win.show();
    const applyPos = () =>
      void positionHyprlandWindow(WIDGET_TITLE, rect.x, rect.y, rect.width, rect.height, {
        pin: true,
        retries: 6,
      });
    applyPos();
    setTimeout(applyPos, 150);
    setTimeout(applyPos, 400);
  });

  win.on("closed", () => {
    widgetWindow = null;
  });

  loadView(win, "widget");
  return win;
}

async function resizeFloatingWidget(width: number, height: number): Promise<void> {
  if (!widgetWindow || widgetWindow.isDestroyed()) return;
  const clampedW = Math.max(420, Math.min(720, Math.round(width)));
  const clampedH = Math.max(66, Math.min(620, Math.round(height)));
  const rect = await computeAnchoredWidgetRect(clampedW, clampedH);
  widgetWindow.setContentSize(rect.width, rect.height, false);
  widgetWindow.setBounds(rect, false);
  await positionHyprlandWindow(WIDGET_TITLE, rect.x, rect.y, rect.width, rect.height, {
    pin: true,
    retries: 4,
  });
  setTimeout(() => {
    if (widgetWindow && !widgetWindow.isDestroyed()) {
      void positionHyprlandWindow(WIDGET_TITLE, rect.x, rect.y, rect.width, rect.height, {
        pin: true,
        retries: 2,
      });
    }
  }, 100);
}

app.whenReady().then(async () => {
  await registerHyprlandWindowRules();
  await ensureRustBackend();

  ipcMain.handle(IPC.RESIZE_WIDGET, async (_ev, w: number, h: number) => {
    await resizeFloatingWidget(w, h);
  });
  ipcMain.handle(IPC.CLOSE_BAR, () => widgetWindow?.hide());
  ipcMain.handle(IPC.QUIT_APP, () => app.quit());

  try {
    globalShortcut.register("CommandOrControl+Shift+Space", () => {
      if (!widgetWindow || widgetWindow.isDestroyed()) return;
      if (widgetWindow.isVisible()) widgetWindow.hide();
      else {
        widgetWindow.show();
        widgetWindow.focus();
      }
    });
    globalShortcut.register("CommandOrControl+Shift+Escape", () => {
      void fetch(`${apiBase}/stop`, { method: "POST" }).catch(() => undefined);
    });
  } catch {
    // ignore on Wayland
  }

  widgetWindow = await createWidgetWindow();

  app.on("browser-window-created", (_ev, win) => {
    win.webContents.on("before-input-event", (_e, input) => {
      if (input.type === "keyDown" && input.key === "Escape") {
        const now = Date.now();
        if (now - lastEscAt < 450) {
          void fetch(`${apiBase}/stop`, { method: "POST" }).catch(() => undefined);
          lastEscAt = 0;
        } else {
          lastEscAt = now;
        }
      }
    });
  });

  if (isDemoArg) {
    setTimeout(() => {
      void fetch(`${apiBase}/demo`, { method: "POST" }).catch(() => undefined);
    }, 900);
  }
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  if (rustProc) {
    try {
      rustProc.kill();
    } catch {
      // ignore
    }
    rustProc = null;
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
