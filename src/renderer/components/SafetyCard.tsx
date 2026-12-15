import React, { useEffect, useState } from "react";
import { ShieldAlert, Check, X } from "lucide-react";
import type { PendingSafetyReview } from "../../shared/types";

interface SafetyCardProps {
  review: PendingSafetyReview;
  onResolve: (reviewId: string, approved: boolean) => void;
}

export const SafetyCard: React.FC<SafetyCardProps> = ({ review, onResolve }) => {
  const isCountdown = review.assessment.decision === "countdown" && Boolean(review.expiresAt);
  const [remainingMs, setRemainingMs] = useState<number>(() =>
    review.expiresAt ? Math.max(0, review.expiresAt - Date.now()) : 0
  );

  useEffect(() => {
    if (!review.expiresAt) return;
    const tick = () => setRemainingMs(Math.max(0, review.expiresAt! - Date.now()));
    tick();
    const id = setInterval(tick, 80);
    return () => clearInterval(id);
  }, [review.id, review.expiresAt]);

  const totalMs = (review.assessment.countdownSeconds ?? 5) * 1000;
  const pct = isCountdown ? Math.max(0, Math.min(100, (remainingMs / totalMs) * 100)) : 0;
  const secs = (remainingMs / 1000).toFixed(1);

  return (
    <div className={`safety-inline ${isCountdown ? "countdown" : "confirm"}`}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span className="safety-pill">
          <ShieldAlert size={12} />
          {isCountdown ? `Continuing in ${secs}s` : "Approval Required"}
        </span>
        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
          {review.assessment.stage === "secondary-judge" ? "Stage 2 Judge" : "Stage 1 Guard"} · {review.assessment.risk}
        </span>
      </div>

      <div style={{ marginTop: 7, fontSize: 13.5, fontWeight: 600, letterSpacing: "-0.01em" }}>
        {review.assessment.reason}
      </div>

      <div style={{ marginTop: 2, fontSize: 11.5, color: "var(--text-secondary)", fontFamily: "var(--mono)" }}>
        {review.action.type}
        {review.activeApp ? ` · ${review.activeApp}` : ""}
      </div>

      {isCountdown && (
        <div className="safety-track">
          <div className="safety-fill" style={{ width: `${pct}%` }} />
        </div>
      )}

      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: isCountdown ? 4 : 10 }}>
        <button
          type="button"
          data-testid="safety-cancel"
          className="g-btn sm danger"
          onClick={() => onResolve(review.id, false)}
        >
          <X size={13} /> Cancel (Esc ×2)
        </button>
        <button
          type="button"
          data-testid="safety-approve"
          className="g-btn sm primary"
          onClick={() => onResolve(review.id, true)}
        >
          <Check size={13} /> {isCountdown ? "Continue Now" : "Approve"}
        </button>
      </div>
    </div>
  );
};
