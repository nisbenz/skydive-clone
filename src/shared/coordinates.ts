import type { CursorSpeedMode, DisplayBounds, NormalizedPoint } from "./types.js";

export const NORMALIZED_MAX = 1000;

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function normalizePoint(
  pixelX: number,
  pixelY: number,
  display: DisplayBounds
): NormalizedPoint {
  const relX = pixelX - display.x;
  const relY = pixelY - display.y;
  return {
    x: clamp(Math.round((relX / Math.max(1, display.width)) * NORMALIZED_MAX), 0, NORMALIZED_MAX),
    y: clamp(Math.round((relY / Math.max(1, display.height)) * NORMALIZED_MAX), 0, NORMALIZED_MAX),
  };
}

export function denormalizePoint(
  normX: number,
  normY: number,
  display: DisplayBounds
): { x: number; y: number } {
  const cx = clamp(normX, 0, NORMALIZED_MAX);
  const cy = clamp(normY, 0, NORMALIZED_MAX);
  return {
    x: Math.round(display.x + (cx / NORMALIZED_MAX) * display.width),
    y: Math.round(display.y + (cy / NORMALIZED_MAX) * display.height),
  };
}

export function distance(
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  return Math.hypot(bx - ax, by - ay);
}

export interface CursorMotionProfile {
  steps: number;
  durationMs: number;
  arcStrength: number;
}

export function getCursorMotionProfile(
  mode: CursorSpeedMode,
  distPx: number
): CursorMotionProfile {
  if (mode === "fastest") {
    return {
      steps: distPx > 120 ? 3 : 1,
      durationMs: distPx > 120 ? 28 : 0,
      arcStrength: 0.04,
    };
  }
  if (mode === "slow") {
    const durationMs = clamp(Math.round(distPx * 0.65), 220, 750);
    return {
      steps: clamp(Math.round(durationMs / 16), 12, 42),
      durationMs,
      arcStrength: 0.14,
    };
  }
  // normal
  const durationMs = clamp(Math.round(distPx * 0.24), 75, 240);
  return {
    steps: clamp(Math.round(durationMs / 16), 5, 16),
    durationMs,
    arcStrength: 0.09,
  };
}

/**
 * Generates a natural quadratic Bezier curve with ease-out cubic pacing
 * so the agent cursor feels fluid and human-readable in Slow/Normal modes
 * and snaps cleanly in Fastest mode.
 */
export function buildCursorPath(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  mode: CursorSpeedMode
): Array<{ x: number; y: number; delayMs: number }> {
  const dist = distance(fromX, fromY, toX, toY);
  const profile = getCursorMotionProfile(mode, dist);
  if (profile.steps <= 1 || dist < 2) {
    return [{ x: Math.round(toX), y: Math.round(toY), delayMs: 0 }];
  }

  const midX = (fromX + toX) / 2;
  const midY = (fromY + toY) / 2;
  const dx = toX - fromX;
  const dy = toY - fromY;
  // Slight perpendicular curve offset
  const ctrlX = midX - dy * profile.arcStrength;
  const ctrlY = midY + dx * profile.arcStrength;

  const stepDelay = Math.max(4, Math.round(profile.durationMs / profile.steps));
  const points: Array<{ x: number; y: number; delayMs: number }> = [];

  for (let i = 1; i <= profile.steps; i++) {
    const rawT = i / profile.steps;
    // Ease-out cubic
    const t = 1 - Math.pow(1 - rawT, 3);
    const inv = 1 - t;
    const x = inv * inv * fromX + 2 * inv * t * ctrlX + t * t * toX;
    const y = inv * inv * fromY + 2 * inv * t * ctrlY + t * t * toY;
    points.push({
      x: Math.round(x),
      y: Math.round(y),
      delayMs: stepDelay,
    });
  }

  return points;
}
