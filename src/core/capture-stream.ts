import { createHash } from "node:crypto";
import type { FrameSnapshot } from "../shared/types.js";
import type { DesktopDriver } from "./input-driver.js";

export interface CaptureStreamOptions {
  /** Target capture rate when active (frames per second). */
  fps: number;
  /** Idle capture rate when screen has not changed for several ticks. */
  idleFps?: number;
  /** Maximum number of frames kept in RAM ring buffer. */
  ringBufferSize?: number;
  /** Mask frames when active window matches sensitive app patterns. */
  maskSensitiveApps?: boolean;
  sensitiveAppPatterns?: string[];
}

/**
 * Computes a fast fingerprint by sampling strided bytes from the image buffer.
 * This runs in <0.5ms even for 1080p frames and accurately detects UI transitions.
 */
export function computeFrameFingerprint(buf: Buffer): string {
  const hash = createHash("sha1");
  const len = buf.length;
  hash.update(Buffer.from(String(len)));
  if (len <= 4096) {
    hash.update(buf);
  } else {
    const stride = Math.max(1, Math.floor(len / 512));
    const sample = Buffer.allocUnsafe(512);
    for (let i = 0; i < 512; i++) {
      sample[i] = buf[(i * stride) % len]!;
    }
    hash.update(sample);
  }
  return hash.digest("hex").slice(0, 16);
}

export class CaptureStream {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private frameCounter = 0;
  private buffer: FrameSnapshot[] = [];
  private lastFingerprint = "";
  private unchangedTicks = 0;
  private listeners = new Set<(frame: FrameSnapshot) => void>();
  private inFlight = false;

  constructor(
    private driver: DesktopDriver,
    private options: CaptureStreamOptions
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNext(0);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  updateOptions(partial: Partial<CaptureStreamOptions>): void {
    this.options = { ...this.options, ...partial };
  }

  subscribe(listener: (frame: FrameSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getLatestFrame(): FrameSnapshot | null {
    return this.buffer.length > 0 ? this.buffer[this.buffer.length - 1]! : null;
  }

  getRecentFrames(count = 4): FrameSnapshot[] {
    return this.buffer.slice(-count);
  }

  clearBuffer(): void {
    this.buffer = [];
    this.lastFingerprint = "";
    this.unchangedTicks = 0;
  }

  /** Capture a fresh frame immediately (e.g. right before an LLM decision). */
  async captureNow(): Promise<FrameSnapshot> {
    const captured = await this.driver.captureScreen();
    const activeWindow = await this.driver.getActiveWindow().catch(() => undefined);

    const isSensitive =
      this.options.maskSensitiveApps &&
      activeWindow &&
      (this.options.sensitiveAppPatterns ?? []).some((pattern) => {
        try {
          const re = new RegExp(pattern, "i");
          return re.test(activeWindow.app) || re.test(activeWindow.title);
        } catch {
          return false;
        }
      });

    const payloadBuffer = isSensitive
      ? Buffer.from(
          // 1x1 dark PNG privacy placeholder so credentials never leave the device
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64"
        )
      : captured.buffer;

    const fingerprint = isSensitive
      ? "masked-sensitive"
      : computeFrameFingerprint(payloadBuffer);

    const changedSinceLast = fingerprint !== this.lastFingerprint;
    this.lastFingerprint = fingerprint;
    this.unchangedTicks = changedSinceLast ? 0 : this.unchangedTicks + 1;

    const frame: FrameSnapshot = {
      id: ++this.frameCounter,
      timestamp: Date.now(),
      width: captured.width,
      height: captured.height,
      mimeType: isSensitive ? "image/png" : captured.mimeType,
      base64: payloadBuffer.toString("base64"),
      fingerprint,
      changedSinceLast,
      activeWindow: isSensitive
        ? { app: activeWindow?.app ?? "Sensitive", title: "[MASKED BY PRIVACY GUARD]" }
        : activeWindow,
    };

    const maxBuf = this.options.ringBufferSize ?? 6;
    this.buffer.push(frame);
    if (this.buffer.length > maxBuf) {
      this.buffer.shift();
    }

    for (const listener of this.listeners) {
      try {
        listener(frame);
      } catch {
        // ignore subscriber errors
      }
    }

    return frame;
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      if (!this.running) return;
      if (!this.inFlight) {
        this.inFlight = true;
        try {
          await this.captureNow();
        } catch {
          // Transient capture failure; retry on next tick
        } finally {
          this.inFlight = false;
        }
      }
      const activeFps = Math.max(0.25, this.options.fps || 2);
      const idleFps = Math.max(0.25, this.options.idleFps ?? Math.min(1, activeFps / 2));
      const effectiveFps = this.unchangedTicks >= 4 ? idleFps : activeFps;
      this.scheduleNext(Math.round(1000 / effectiveFps));
    }, delayMs);
  }
}
