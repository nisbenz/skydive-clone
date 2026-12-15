import type {
  ActivityEntry,
  FrameSnapshot,
  OverlayState,
  PendingSafetyReview,
  SessionStatus,
} from "../shared/types.js";

export interface SkylineEventMap {
  status: { status: SessionStatus; goal: string; micActive: boolean };
  overlay: OverlayState;
  activity: ActivityEntry;
  frame: FrameSnapshot;
  safetyReview: PendingSafetyReview | null;
  speak: { text: string };
  interrupt: { reason: string; source: "user-esc" | "mouse-takeover" | "voice" | "ui" | "api" };
}

type Listener<T> = (payload: T) => void;

export class SkylineEventBus {
  private listeners = new Map<keyof SkylineEventMap, Set<Listener<unknown>>>();

  on<K extends keyof SkylineEventMap>(
    event: K,
    listener: Listener<SkylineEventMap[K]>
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as Listener<unknown>);
    return () => {
      set?.delete(listener as Listener<unknown>);
    };
  }

  emit<K extends keyof SkylineEventMap>(
    event: K,
    payload: SkylineEventMap[K]
  ): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(payload);
      } catch (err) {
        // Isolate subscriber errors so the real-time loop never stalls
        console.error(`[EventBus:${String(event)}] listener error:`, err);
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}
