import React, { useEffect, useState } from "react";
import type { OverlayState } from "../../shared/types";
import { skylineApi } from "../api";

const INITIAL_OVERLAY: OverlayState = {
  cursor: { visible: false, x: 500, y: 500, clicking: false, trail: [] },
  shapes: [],
  caption: "",
  todos: [],
  pendingReview: null,
  status: "idle",
  goal: "",
};

/**
 * On-demand transparent click-through visual annotation layer.
 * Only visible while drawing SVG shapes, showing the animated Agent Cursor,
 * or tracking live To-Do progress — never blocks your browser!
 */
export const DesktopOverlay: React.FC = () => {
  const [overlay, setOverlay] = useState<OverlayState>(INITIAL_OVERLAY);

  useEffect(() => {
    void skylineApi.getState().then((s) => setOverlay(s.overlay)).catch(() => undefined);
    return skylineApi.onOverlay((next) => setOverlay(next));
  }, []);

  return (
    <div className="overlay-root">
      <svg className="overlay-svg" viewBox="0 0 1000 1000" preserveAspectRatio="none">
        <defs>
          <marker
            id="skyline-arrowhead"
            markerWidth="8"
            markerHeight="8"
            refX="6"
            refY="4"
            orient="auto"
          >
            <polygon points="0 0, 8 4, 0 8" fill="#fb923c" />
          </marker>
          <radialGradient id="spotlight-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="rgba(56, 189, 248, 0.28)" />
            <stop offset="68%" stopColor="rgba(56, 189, 248, 0.08)" />
            <stop offset="100%" stopColor="rgba(56, 189, 248, 0)" />
          </radialGradient>
        </defs>

        {overlay.cursor.visible && overlay.cursor.trail.length > 1 && (
          <polyline
            fill="none"
            stroke="rgba(251, 146, 60, 0.55)"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={overlay.cursor.trail.map((p) => `${p.x},${p.y}`).join(" ")}
          />
        )}

        {overlay.shapes.map((shape) => {
          if (shape.kind === "circle") {
            const color = shape.color ?? "#38bdf8";
            return (
              <circle
                key={shape.id}
                cx={shape.x}
                cy={shape.y}
                r={shape.radius}
                fill={`${color}1c`}
                stroke={color}
                strokeWidth="2.5"
                strokeDasharray="6 3"
              />
            );
          }

          if (shape.kind === "spotlight") {
            return (
              <g key={shape.id}>
                <circle cx={shape.x} cy={shape.y} r={shape.radius * 1.45} fill="url(#spotlight-glow)" />
                <circle
                  cx={shape.x}
                  cy={shape.y}
                  r={shape.radius}
                  fill="none"
                  stroke="#38bdf8"
                  strokeWidth="2.2"
                />
              </g>
            );
          }

          if (shape.kind === "box") {
            const color = shape.color ?? "#38bdf8";
            return (
              <rect
                key={shape.id}
                x={shape.x}
                y={shape.y}
                width={shape.width}
                height={shape.height}
                rx="10"
                fill={`${color}16`}
                stroke={color}
                strokeWidth="2.3"
              />
            );
          }

          if (shape.kind === "arrow") {
            const color = shape.color ?? "#fb923c";
            return (
              <line
                key={shape.id}
                x1={shape.fromX}
                y1={shape.fromY}
                x2={shape.toX}
                y2={shape.toY}
                stroke={color}
                strokeWidth="3"
                strokeLinecap="round"
                markerEnd="url(#skyline-arrowhead)"
              />
            );
          }

          return null;
        })}
      </svg>

      {overlay.shapes.map((shape) => {
        const text = shape.kind === "label" ? shape.text : shape.label;
        if (!text) return null;
        const color = "color" in shape && shape.color ? shape.color : "#38bdf8";
        const x = shape.kind === "arrow" ? (shape.fromX + shape.toX) / 2 : shape.x;
        const y =
          shape.kind === "circle" || shape.kind === "spotlight"
            ? Math.max(24, shape.y - shape.radius - 14)
            : shape.kind === "box"
              ? Math.max(24, shape.y - 12)
              : shape.kind === "arrow"
                ? (shape.fromY + shape.toY) / 2 - 14
                : shape.y;

        return (
          <div
            key={`${shape.id}-lbl`}
            className="overlay-label"
            style={{
              left: `${x / 10}%`,
              top: `${y / 10}%`,
              border: `1px solid ${color}`,
            }}
          >
            {text}
          </div>
        );
      })}

      {overlay.cursor.visible && (
        <div
          className={`agent-cursor ${overlay.cursor.clicking ? "clicking" : ""}`}
          style={{
            left: `${overlay.cursor.x / 10}%`,
            top: `${overlay.cursor.y / 10}%`,
          }}
        >
          <div className="agent-cursor-ring" />
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
            <path
              d="M4 3L20 11L12.5 13.5L10 21L4 3Z"
              fill="#fb923c"
              stroke="#ffffff"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
          </svg>
          {overlay.caption && <div className="cursor-caption">{overlay.caption}</div>}
        </div>
      )}

      {overlay.todos.length > 0 && (
        <div className="todo-glass">
          <div className="todo-header">
            <span>Skyline Plan</span>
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
    </div>
  );
};
