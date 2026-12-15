import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import type {
  CursorSpeedMode,
  DisplayBounds,
  MouseButton,
} from "../shared/types.js";
import {
  buildCursorPath,
  denormalizePoint,
  distance,
  normalizePoint,
} from "../shared/coordinates.js";

const execFileAsync = promisify(execFile);

/**
 * Persistent <2ms Native Wayland Virtual Pointer & Virtual Keyboard client
 * talking directly to Hyprland/wlroots via `scripts/wayland_input.py`.
 */
class WaylandInputClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private readyPromise: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: () => void; reject: (err: Error) => void }
  >();

  private resolveScriptPath(): string | null {
    const candidates = [
      path.resolve(process.cwd(), "scripts", "wayland_input.py"),
      path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..", "scripts", "wayland_input.py"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  private async ensureReady(): Promise<void> {
    if (this.proc && this.readyPromise) return this.readyPromise;
    const script = this.resolveScriptPath();
    if (!script) {
      throw new Error("scripts/wayland_input.py not found");
    }

    this.readyPromise = new Promise<void>((resolve, reject) => {
      const child = spawn("python3", [script], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, PYTHONUNBUFFERED: "1" },
      });
      this.proc = child;

      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const msg = JSON.parse(trimmed) as {
            event?: string;
            id?: number;
            ok?: boolean;
            error?: string;
          };
          if (msg.event === "ready") {
            resolve();
            return;
          }
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error));
            else p.resolve();
          }
        } catch {
          // ignore
        }
      });

      child.on("exit", () => {
        this.proc = null;
        this.readyPromise = null;
        for (const p of this.pending.values()) {
          p.reject(new Error("Wayland input daemon exited"));
        }
        this.pending.clear();
      });

      child.on("error", (err) => {
        this.proc = null;
        this.readyPromise = null;
        reject(err);
      });
    });

    return this.readyPromise;
  }

  async call(payload: Record<string, unknown>): Promise<void> {
    await this.ensureReady();
    if (!this.proc) throw new Error("Wayland input daemon unavailable");
    const id = this.nextId++;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Wayland input timeout (${String(payload["cmd"])})`));
        }
      }, 4000);
      this.pending.set(id, {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.proc!.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
    });
  }

  shutdown(): void {
    try {
      this.proc?.kill();
    } catch {
      // ignore
    }
    this.proc = null;
    this.readyPromise = null;
  }
}

export interface CapturedImage {
  buffer: Buffer;
  width: number;
  height: number;
  mimeType: "image/jpeg" | "image/png";
}

export interface ActiveWindowInfo {
  app: string;
  title: string;
}

export interface DesktopDriver {
  readonly name: string;
  getDisplayBounds(): Promise<DisplayBounds>;
  getCursorPosition(): Promise<{ x: number; y: number }>;
  getActiveWindow(): Promise<ActiveWindowInfo | undefined>;
  captureScreen(): Promise<CapturedImage>;
  moveCursorPixel(x: number, y: number): Promise<void>;
  clickPixel(x: number, y: number, button?: MouseButton, clicks?: 1 | 2 | 3): Promise<void>;
  dragPixel(fromX: number, fromY: number, toX: number, toY: number): Promise<void>;
  scrollAt(x: number | undefined, y: number | undefined, deltaX: number, deltaY: number): Promise<void>;
  typeText(text: string): Promise<void>;
  pressKey(key: string, modifiers?: string[]): Promise<void>;
  openApp(app: string): Promise<void>;
}

async function commandExists(cmd: string): Promise<boolean> {
  try {
    const checker = process.platform === "win32" ? "where" : "which";
    await execFileAsync(checker, [cmd], { timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A valid 1x1 dark PNG used as a fallback frame when no screen-capture binary
 * is available (e.g., headless CI or virtual demo mode).
 */
const FALLBACK_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);

/**
 * Smooth cursor motion & physical user mouse-takeover coordinator wrapping any DesktopDriver.
 */
export class MotionController {
  private lastAgentPixel: { x: number; y: number } | null = null;
  private cursorSpeed: CursorSpeedMode = "normal";
  private mouseTakeoverEnabled = true;
  private mouseTakeoverThresholdPx = 55;
  private onCursorStep?: (normX: number, normY: number, clicking: boolean) => void;
  private onTakeover?: (driftPx: number) => void;

  constructor(private driver: DesktopDriver) {}

  configure(opts: {
    cursorSpeed?: CursorSpeedMode;
    mouseTakeoverEnabled?: boolean;
    mouseTakeoverThresholdPx?: number;
    onCursorStep?: (normX: number, normY: number, clicking: boolean) => void;
    onTakeover?: (driftPx: number) => void;
  }): void {
    if (opts.cursorSpeed) this.cursorSpeed = opts.cursorSpeed;
    if (opts.mouseTakeoverEnabled !== undefined) {
      this.mouseTakeoverEnabled = opts.mouseTakeoverEnabled;
    }
    if (opts.mouseTakeoverThresholdPx !== undefined) {
      this.mouseTakeoverThresholdPx = opts.mouseTakeoverThresholdPx;
    }
    if (opts.onCursorStep) this.onCursorStep = opts.onCursorStep;
    if (opts.onTakeover) this.onTakeover = opts.onTakeover;
  }

  resetTracking(): void {
    this.lastAgentPixel = null;
  }

  /**
   * Checks whether the physical human user moved the mouse away from where
   * Skyline last placed it. If so, immediately triggers takeover!
   */
  async checkUserTakeover(): Promise<boolean> {
    if (!this.mouseTakeoverEnabled || !this.lastAgentPixel) return false;
    try {
      const actual = await this.driver.getCursorPosition();
      const drift = distance(
        actual.x,
        actual.y,
        this.lastAgentPixel.x,
        this.lastAgentPixel.y
      );
      if (drift > this.mouseTakeoverThresholdPx) {
        this.onTakeover?.(Math.round(drift));
        return true;
      }
    } catch {
      // ignore cursor query failure
    }
    return false;
  }

  async moveToNormalized(
    normX: number,
    normY: number,
    signal?: AbortSignal
  ): Promise<{ pixelX: number; pixelY: number }> {
    const display = await this.driver.getDisplayBounds();
    const target = denormalizePoint(normX, normY, display);
    const current = this.lastAgentPixel ?? (await this.driver.getCursorPosition());

    const path = buildCursorPath(
      current.x,
      current.y,
      target.x,
      target.y,
      this.cursorSpeed
    );

    for (const pt of path) {
      if (signal?.aborted) {
        throw new Error("Aborted");
      }
      if (await this.checkUserTakeover()) {
        throw new Error("User mouse takeover detected");
      }
      await this.driver.moveCursorPixel(pt.x, pt.y);
      this.lastAgentPixel = { x: pt.x, y: pt.y };
      const norm = normalizePoint(pt.x, pt.y, display);
      this.onCursorStep?.(norm.x, norm.y, false);
      if (pt.delayMs > 0) {
        await sleep(pt.delayMs);
      }
    }

    return { pixelX: target.x, pixelY: target.y };
  }

  async clickNormalized(
    normX: number,
    normY: number,
    button: MouseButton = "left",
    clicks: 1 | 2 | 3 = 1,
    signal?: AbortSignal
  ): Promise<void> {
    const { pixelX, pixelY } = await this.moveToNormalized(normX, normY, signal);
    if (signal?.aborted) throw new Error("Aborted");
    this.onCursorStep?.(normX, normY, true);
    await this.driver.clickPixel(pixelX, pixelY, button, clicks);
    this.lastAgentPixel = { x: pixelX, y: pixelY };
    await sleep(60);
    this.onCursorStep?.(normX, normY, false);
  }

  async dragNormalized(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    signal?: AbortSignal
  ): Promise<void> {
    const display = await this.driver.getDisplayBounds();
    const start = denormalizePoint(fromX, fromY, display);
    const end = denormalizePoint(toX, toY, display);
    await this.moveToNormalized(fromX, fromY, signal);
    if (signal?.aborted) throw new Error("Aborted");
    this.onCursorStep?.(fromX, fromY, true);
    await this.driver.dragPixel(start.x, start.y, end.x, end.y);
    this.lastAgentPixel = { x: end.x, y: end.y };
    this.onCursorStep?.(toX, toY, false);
  }

  async scrollNormalized(
    normX: number | undefined,
    normY: number | undefined,
    deltaX: number,
    deltaY: number,
    signal?: AbortSignal
  ): Promise<void> {
    if (normX !== undefined && normY !== undefined) {
      const { pixelX, pixelY } = await this.moveToNormalized(normX, normY, signal);
      await this.driver.scrollAt(pixelX, pixelY, deltaX, deltaY);
      return;
    }
    await this.driver.scrollAt(undefined, undefined, deltaX, deltaY);
  }
}

/**
 * Virtual / Mock DesktopDriver for headless testing, CI, and --demo mode.
 */
export class VirtualDesktopDriver implements DesktopDriver {
  readonly name = "virtual";
  private cursor = { x: 960, y: 540 };
  private display: DisplayBounds = {
    id: "virtual-0",
    name: "Virtual Display",
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    scaleFactor: 1,
    primary: true,
  };
  public activeWindow: ActiveWindowInfo = {
    app: "Desktop",
    title: "Skyline Workspace",
  };
  public actionLog: Array<{ method: string; args: unknown[]; timestamp: number }> = [];

  async getDisplayBounds(): Promise<DisplayBounds> {
    return this.display;
  }

  async getCursorPosition(): Promise<{ x: number; y: number }> {
    return { ...this.cursor };
  }

  /** Simulates human user physically moving the mouse (great for tests!). */
  simulateHumanMouseMove(x: number, y: number): void {
    this.cursor = { x, y };
  }

  async getActiveWindow(): Promise<ActiveWindowInfo | undefined> {
    return this.activeWindow;
  }

  async captureScreen(): Promise<CapturedImage> {
    return {
      buffer: FALLBACK_PNG,
      width: this.display.width,
      height: this.display.height,
      mimeType: "image/png",
    };
  }

  async moveCursorPixel(x: number, y: number): Promise<void> {
    this.cursor = { x, y };
    this.actionLog.push({ method: "moveCursorPixel", args: [x, y], timestamp: Date.now() });
  }

  async clickPixel(
    x: number,
    y: number,
    button: MouseButton = "left",
    clicks: 1 | 2 | 3 = 1
  ): Promise<void> {
    this.cursor = { x, y };
    this.actionLog.push({
      method: "clickPixel",
      args: [x, y, button, clicks],
      timestamp: Date.now(),
    });
  }

  async dragPixel(fromX: number, fromY: number, toX: number, toY: number): Promise<void> {
    this.cursor = { x: toX, y: toY };
    this.actionLog.push({
      method: "dragPixel",
      args: [fromX, fromY, toX, toY],
      timestamp: Date.now(),
    });
  }

  async scrollAt(
    x: number | undefined,
    y: number | undefined,
    deltaX: number,
    deltaY: number
  ): Promise<void> {
    this.actionLog.push({
      method: "scrollAt",
      args: [x, y, deltaX, deltaY],
      timestamp: Date.now(),
    });
  }

  async typeText(text: string): Promise<void> {
    this.actionLog.push({ method: "typeText", args: [text], timestamp: Date.now() });
  }

  async pressKey(key: string, modifiers?: string[]): Promise<void> {
    this.actionLog.push({
      method: "pressKey",
      args: [key, modifiers ?? []],
      timestamp: Date.now(),
    });
  }

  async openApp(app: string): Promise<void> {
    this.activeWindow = { app, title: `${app} — Window` };
    this.actionLog.push({ method: "openApp", args: [app], timestamp: Date.now() });
  }
}

/**
 * Cross-platform native OS driver supporting:
 * - Linux Wayland / Hyprland (`grim`, `hyprctl`, `wlrctl`, `wtype`, `ydotool`)
 * - Linux X11 (`xdotool`, `scrot`, `import`)
 * - macOS (`screencapture`, `osascript`, `cliclick`, `open`)
 * - Windows (PowerShell + Win32 `SendInput` + `CopyFromScreen`)
 */
export class NativeDesktopDriver implements DesktopDriver {
  readonly name: string;
  private isHyprland: boolean;
  private isWayland: boolean;
  private waylandInput: WaylandInputClient | null = null;
  private cachedBounds: DisplayBounds = {
    id: "primary",
    name: "Primary Display",
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    scaleFactor: 1,
    primary: true,
  };
  private cachedBoundsAt = 0;

  constructor() {
    this.isWayland =
      process.platform === "linux" &&
      (process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY));
    this.isHyprland =
      this.isWayland &&
      (process.env.XDG_CURRENT_DESKTOP?.toLowerCase().includes("hyprland") ||
        Boolean(process.env.HYPRLAND_INSTANCE_SIGNATURE));
    if (this.isWayland) {
      this.waylandInput = new WaylandInputClient();
    }

    if (process.platform === "darwin") {
      this.name = "macos-native";
    } else if (process.platform === "win32") {
      this.name = "windows-native";
    } else if (this.isHyprland) {
      this.name = "linux-hyprland";
    } else if (this.isWayland) {
      this.name = "linux-wayland";
    } else {
      this.name = "linux-x11";
    }
  }

  async getDisplayBounds(): Promise<DisplayBounds> {
    if (Date.now() - this.cachedBoundsAt < 5000) {
      return this.cachedBounds;
    }

    try {
      if (this.isHyprland) {
        const { stdout } = await execFileAsync("hyprctl", ["monitors", "-j"], {
          timeout: 2000,
        });
        const monitors = JSON.parse(stdout) as Array<{
          id: number;
          name: string;
          x: number;
          y: number;
          width: number;
          height: number;
          scale: number;
          focused: boolean;
        }>;
        const active = monitors.find((m) => m.focused) ?? monitors[0];
        if (active) {
          this.cachedBounds = {
            id: String(active.id),
            name: active.name,
            x: active.x,
            y: active.y,
            width: Math.round(active.width / (active.scale || 1)),
            height: Math.round(active.height / (active.scale || 1)),
            scaleFactor: active.scale || 1,
            primary: true,
          };
          this.cachedBoundsAt = Date.now();
          return this.cachedBounds;
        }
      } else if (process.platform === "linux" && (await commandExists("xdotool"))) {
        const { stdout } = await execFileAsync("xdotool", ["getdisplaygeometry"], {
          timeout: 1500,
        });
        const [w, h] = stdout.trim().split(/\s+/).map(Number);
        if (w && h) {
          this.cachedBounds = {
            ...this.cachedBounds,
            width: w,
            height: h,
          };
          this.cachedBoundsAt = Date.now();
          return this.cachedBounds;
        }
      } else if (process.platform === "darwin") {
        const { stdout } = await execFileAsync(
          "osascript",
          ["-e", 'tell application "Finder" to get bounds of window of desktop'],
          { timeout: 2000 }
        );
        const parts = stdout.trim().split(",").map((n) => Number(n.trim()));
        if (parts.length === 4 && parts[2] && parts[3]) {
          this.cachedBounds = {
            ...this.cachedBounds,
            x: parts[0] ?? 0,
            y: parts[1] ?? 0,
            width: parts[2],
            height: parts[3],
          };
          this.cachedBoundsAt = Date.now();
          return this.cachedBounds;
        }
      }
    } catch {
      // Keep default/cached bounds
    }

    return this.cachedBounds;
  }

  async getCursorPosition(): Promise<{ x: number; y: number }> {
    try {
      if (this.isHyprland) {
        const { stdout } = await execFileAsync("hyprctl", ["cursorpos", "-j"], {
          timeout: 1000,
        });
        const pos = JSON.parse(stdout) as { x: number; y: number };
        return { x: Math.round(pos.x), y: Math.round(pos.y) };
      }
      if (process.platform === "linux" && (await commandExists("xdotool"))) {
        const { stdout } = await execFileAsync(
          "xdotool",
          ["getmouselocation", "--shell"],
          { timeout: 1000 }
        );
        const x = Number(/X=(\d+)/.exec(stdout)?.[1] ?? 0);
        const y = Number(/Y=(\d+)/.exec(stdout)?.[1] ?? 0);
        return { x, y };
      }
    } catch {
      // Fallback below
    }
    return {
      x: Math.round(this.cachedBounds.width / 2),
      y: Math.round(this.cachedBounds.height / 2),
    };
  }

  async getActiveWindow(): Promise<ActiveWindowInfo | undefined> {
    try {
      if (this.isHyprland) {
        const { stdout } = await execFileAsync("hyprctl", ["activewindow", "-j"], {
          timeout: 1000,
        });
        const win = JSON.parse(stdout) as { class?: string; title?: string };
        if (win.class || win.title) {
          return {
            app: win.class || "Unknown",
            title: win.title || "",
          };
        }
      } else if (process.platform === "linux" && (await commandExists("xdotool"))) {
        const { stdout: title } = await execFileAsync(
          "xdotool",
          ["getactivewindow", "getwindowname"],
          { timeout: 1000 }
        );
        return { app: "X11Window", title: title.trim() };
      } else if (process.platform === "darwin") {
        const { stdout } = await execFileAsync(
          "osascript",
          [
            "-e",
            'tell application "System Events" to get {name, title of front window} of first application process whose frontmost is true',
          ],
          { timeout: 1500 }
        );
        const [app, title] = stdout.trim().split(",").map((s) => s.trim());
        return { app: app || "Unknown", title: title || "" };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  async captureScreen(): Promise<CapturedImage> {
    const bounds = await this.getDisplayBounds();

    // Linux Wayland / Hyprland via grim (outputs directly to stdout — never touches disk!)
    if (this.isWayland && (await commandExists("grim"))) {
      try {
        const { stdout } = await execFileAsync(
          "grim",
          ["-t", "jpeg", "-q", "72", "-"],
          { encoding: "buffer", maxBuffer: 25 * 1024 * 1024, timeout: 3000 }
        );
        if (stdout && stdout.length > 0) {
          return {
            buffer: stdout,
            width: bounds.width,
            height: bounds.height,
            mimeType: "image/jpeg",
          };
        }
      } catch {
        // Fallback below
      }
    }

    // Linux X11 via ImageMagick `import` to stdout (in-memory)
    if (process.platform === "linux" && (await commandExists("import"))) {
      try {
        const { stdout } = await execFileAsync(
          "import",
          ["-window", "root", "-quality", "72", "jpeg:-"],
          { encoding: "buffer", maxBuffer: 25 * 1024 * 1024, timeout: 3000 }
        );
        if (stdout && stdout.length > 0) {
          return {
            buffer: stdout,
            width: bounds.width,
            height: bounds.height,
            mimeType: "image/jpeg",
          };
        }
      } catch {
        // Fallback
      }
    }

    // macOS via screencapture to stdout
    if (process.platform === "darwin") {
      try {
        const { stdout } = await execFileAsync(
          "screencapture",
          ["-x", "-t", "jpg", "-"],
          { encoding: "buffer", maxBuffer: 25 * 1024 * 1024, timeout: 3000 }
        );
        if (stdout && stdout.length > 0) {
          return {
            buffer: stdout,
            width: bounds.width,
            height: bounds.height,
            mimeType: "image/jpeg",
          };
        }
      } catch {
        // Fallback
      }
    }

    // Windows via PowerShell in-memory JPEG capture
    if (process.platform === "win32") {
      try {
        const ps = [
          "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;",
          "$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;",
          "$bmp = New-Object System.Drawing.Bitmap($b.Width,$b.Height);",
          "$g = [System.Drawing.Graphics]::FromImage($bmp);",
          "$g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size);",
          "$ms = New-Object System.IO.MemoryStream;",
          "$bmp.Save($ms,[System.Drawing.Imaging.ImageFormat]::Jpeg);",
          "[Convert]::ToBase64String($ms.ToArray())",
        ].join(" ");
        const { stdout } = await execFileAsync(
          "powershell",
          ["-NoProfile", "-Command", ps],
          { maxBuffer: 25 * 1024 * 1024, timeout: 5000 }
        );
        const buf = Buffer.from(stdout.trim(), "base64");
        if (buf.length > 0) {
          return {
            buffer: buf,
            width: bounds.width,
            height: bounds.height,
            mimeType: "image/jpeg",
          };
        }
      } catch {
        // Fallback
      }
    }

    return {
      buffer: FALLBACK_PNG,
      width: bounds.width,
      height: bounds.height,
      mimeType: "image/png",
    };
  }

  async moveCursorPixel(x: number, y: number): Promise<void> {
    const rx = Math.round(x);
    const ry = Math.round(y);
    if (this.waylandInput) {
      const b = await this.getDisplayBounds();
      try {
        await this.waylandInput.call({
          cmd: "move",
          x: rx,
          y: ry,
          width: b.width,
          height: b.height,
        });
        return;
      } catch {
        // fallback below
      }
    }
    if (this.isHyprland) {
      await execFileAsync("hyprctl", ["dispatch", "movecursor", String(rx), String(ry)], {
        timeout: 1500,
      }).catch(() => undefined);
      return;
    }
    if (process.platform === "linux") {
      if (await commandExists("xdotool")) {
        await execFileAsync("xdotool", ["mousemove", String(rx), String(ry)], {
          timeout: 1500,
        });
      } else if (await commandExists("ydotool")) {
        await execFileAsync("ydotool", ["mousemove", "-a", "-x", String(rx), "-y", String(ry)], {
          timeout: 1500,
        });
      }
      return;
    }
    if (process.platform === "darwin" && (await commandExists("cliclick"))) {
      await execFileAsync("cliclick", [`m:${rx},${ry}`], { timeout: 1500 });
    }
  }

  async clickPixel(
    x: number,
    y: number,
    button: MouseButton = "left",
    clicks: 1 | 2 | 3 = 1
  ): Promise<void> {
    if (this.waylandInput) {
      const b = await this.getDisplayBounds();
      try {
        await this.waylandInput.call({
          cmd: "click",
          x: Math.round(x),
          y: Math.round(y),
          width: b.width,
          height: b.height,
          button,
          clicks,
        });
        return;
      } catch {
        // fallback below
      }
    }
    await this.moveCursorPixel(x, y);
    if (this.isWayland) {
      if (await commandExists("wlrctl")) {
        for (let i = 0; i < clicks; i++) {
          await execFileAsync("wlrctl", ["pointer", "click", button], { timeout: 1500 });
          if (i < clicks - 1) await sleep(60);
        }
        return;
      }
      if (await commandExists("ydotool")) {
        const code = button === "right" ? "0xC1" : button === "middle" ? "0xC2" : "0xC0";
        for (let i = 0; i < clicks; i++) {
          await execFileAsync("ydotool", ["click", code], { timeout: 1500 });
          if (i < clicks - 1) await sleep(60);
        }
        return;
      }
    }
    if (process.platform === "linux" && (await commandExists("xdotool"))) {
      const btn = button === "right" ? "3" : button === "middle" ? "2" : "1";
      await execFileAsync(
        "xdotool",
        ["click", "--repeat", String(clicks), "--delay", "55", btn],
        { timeout: 2000 }
      );
      return;
    }
    if (process.platform === "darwin" && (await commandExists("cliclick"))) {
      const cmd =
        button === "right"
          ? `rc:${Math.round(x)},${Math.round(y)}`
          : clicks === 2
            ? `dc:${Math.round(x)},${Math.round(y)}`
            : clicks === 3
              ? `tc:${Math.round(x)},${Math.round(y)}`
              : `c:${Math.round(x)},${Math.round(y)}`;
      await execFileAsync("cliclick", [cmd], { timeout: 1500 });
    }
  }

  async dragPixel(fromX: number, fromY: number, toX: number, toY: number): Promise<void> {
    if (this.waylandInput) {
      const b = await this.getDisplayBounds();
      try {
        await this.waylandInput.call({
          cmd: "drag",
          fromX: Math.round(fromX),
          fromY: Math.round(fromY),
          toX: Math.round(toX),
          toY: Math.round(toY),
          width: b.width,
          height: b.height,
        });
        return;
      } catch {
        // fallback below
      }
    }
    await this.moveCursorPixel(fromX, fromY);
    if (process.platform === "linux" && (await commandExists("xdotool"))) {
      await execFileAsync(
        "xdotool",
        [
          "mousedown",
          "1",
          "mousemove",
          "--sync",
          String(Math.round(toX)),
          String(Math.round(toY)),
          "mouseup",
          "1",
        ],
        { timeout: 3000 }
      );
      return;
    }
    if (process.platform === "darwin" && (await commandExists("cliclick"))) {
      await execFileAsync(
        "cliclick",
        [
          `dd:${Math.round(fromX)},${Math.round(fromY)}`,
          `du:${Math.round(toX)},${Math.round(toY)}`,
        ],
        { timeout: 2500 }
      );
      return;
    }
    await this.moveCursorPixel(toX, toY);
  }

  async scrollAt(
    x: number | undefined,
    y: number | undefined,
    deltaX: number,
    deltaY: number
  ): Promise<void> {
    if (x !== undefined && y !== undefined) {
      await this.moveCursorPixel(x, y);
    }
    if (this.waylandInput) {
      try {
        await this.waylandInput.call({
          cmd: "scroll",
          deltaX: Math.round(deltaX),
          deltaY: Math.round(deltaY),
        });
        return;
      } catch {
        // fallback below
      }
    }
    if (this.isWayland && (await commandExists("wlrctl"))) {
      await execFileAsync(
        "wlrctl",
        ["pointer", "scroll", String(Math.round(deltaY)), String(Math.round(deltaX))],
        { timeout: 1500 }
      );
      return;
    }
    if (process.platform === "linux" && (await commandExists("xdotool"))) {
      const steps = Math.max(1, Math.min(20, Math.round(Math.abs(deltaY) / 100) || 3));
      const btn = deltaY >= 0 ? "5" : "4";
      await execFileAsync("xdotool", ["click", "--repeat", String(steps), btn], {
        timeout: 2000,
      });
    }
  }

  async typeText(text: string): Promise<void> {
    if (!text) return;
    if (this.waylandInput) {
      const win = await this.getActiveWindow().catch(() => undefined);
      const isTerminal = /\b(alacritty|kitty|foot|wezterm|konsole|gnome-terminal|ghostty|xterm)\b/i.test(
        win?.app ?? ""
      );
      try {
        await this.waylandInput.call({
          cmd: "type",
          text,
          isTerminal,
        });
        return;
      } catch {
        // fallback below
      }
    }
    if (this.isWayland && (await commandExists("wtype"))) {
      await execFileAsync("wtype", [text], { timeout: 4000 });
      return;
    }
    if (this.isWayland && (await commandExists("ydotool"))) {
      await execFileAsync("ydotool", ["type", "--", text], { timeout: 4000 });
      return;
    }
    if (process.platform === "linux" && (await commandExists("xdotool"))) {
      await execFileAsync("xdotool", ["type", "--clearmodifiers", "--delay", "12", "--", text], {
        timeout: 4000,
      });
      return;
    }
    if (process.platform === "darwin") {
      const escaped = text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      await execFileAsync(
        "osascript",
        ["-e", `tell application "System Events" to keystroke "${escaped}"`],
        { timeout: 4000 }
      );
    }
  }

  async pressKey(key: string, modifiers: string[] = []): Promise<void> {
    const normalized = key.trim();
    if (this.waylandInput) {
      try {
        await this.waylandInput.call({
          cmd: "key",
          key: normalized,
          modifiers,
        });
        return;
      } catch {
        // fallback below
      }
    }
    if (this.isWayland && (await commandExists("wtype"))) {
      const args: string[] = [];
      for (const m of modifiers) {
        args.push("-M", m.toLowerCase());
      }
      args.push("-k", normalized);
      for (const m of [...modifiers].reverse()) {
        args.push("-m", m.toLowerCase());
      }
      await execFileAsync("wtype", args, { timeout: 2000 });
      return;
    }
    if (process.platform === "linux" && (await commandExists("xdotool"))) {
      const combo = [...modifiers, normalized].join("+");
      await execFileAsync("xdotool", ["key", "--clearmodifiers", combo], { timeout: 2000 });
      return;
    }
    if (process.platform === "darwin") {
      const usingClause =
        modifiers.length > 0
          ? ` using {${modifiers.map((m) => `${m.toLowerCase()} down`).join(", ")}}`
          : "";
      await execFileAsync(
        "osascript",
        ["-e", `tell application "System Events" to keystroke "${normalized}"${usingClause}`],
        { timeout: 2000 }
      );
    }
  }

  async openApp(app: string): Promise<void> {
    const clean = app.trim();
    if (!clean) return;
    if (process.platform === "darwin") {
      await execFileAsync("open", ["-a", clean], { timeout: 3000 });
      return;
    }
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", clean], { detached: true, stdio: "ignore" }).unref();
      return;
    }

    const lower = clean.toLowerCase();

    // On Hyprland, if the requested app is ALREADY open, switch focus to it immediately!
    if (this.isHyprland) {
      try {
        const { stdout } = await execFileAsync("hyprctl", ["clients", "-j"], { timeout: 1500 });
        const clients = JSON.parse(stdout) as Array<{
          address: string;
          class?: string;
          title?: string;
        }>;
        const aliases: Record<string, string[]> = {
          browser: ["brave", "firefox", "chromium", "chrome", "zen", "vivaldi"],
          brave: ["brave"],
          terminal: ["alacritty", "kitty", "ghostty", "wezterm", "foot"],
          discord: ["discord"],
          code: ["code", "codium", "zed"],
          vscode: ["code", "codium"],
          claude: ["claude"],
        };
        const needles = aliases[lower] ?? [lower];
        const match = clients.find((c) => {
          const hay = `${c.class ?? ""} ${c.title ?? ""}`.toLowerCase();
          return needles.some((n) => hay.includes(n));
        });
        if (match?.address) {
          await execFileAsync(
            "hyprctl",
            ["eval", `hl.dispatch(hl.dsp.focus("address:${match.address}"))`],
            { timeout: 1500 }
          );
          await sleep(180);
          return;
        }
      } catch {
        // fall through to launching app
      }
    }

    // Launch app if not already open
    if (lower === "browser" || lower === "brave") {
      if (await commandExists("brave")) {
        spawn("brave", [], { detached: true, stdio: "ignore" }).unref();
        return;
      }
      if (await commandExists("brave-browser")) {
        spawn("brave-browser", [], { detached: true, stdio: "ignore" }).unref();
        return;
      }
      if (await commandExists("firefox")) {
        spawn("firefox", [], { detached: true, stdio: "ignore" }).unref();
        return;
      }
    }
    const map: Record<string, string> = {
      browser: "xdg-open https://",
      files: "xdg-open .",
      terminal: (await commandExists("alacritty")) ? "alacritty" : "kitty",
      calculator: "gnome-calculator",
      firefox: "firefox",
      chrome: "google-chrome-stable",
      chromium: "chromium",
      discord: "discord",
      code: "code",
      vscode: "code",
    };
    const mapped = map[lower] ?? clean;
    const [bin, ...args] = mapped.split(" ");
    if (!bin) return;
    spawn(bin, args, { detached: true, stdio: "ignore" }).unref();
  }
}

export function createDesktopDriver(virtual = false): DesktopDriver {
  return virtual ? new VirtualDesktopDriver() : new NativeDesktopDriver();
}
