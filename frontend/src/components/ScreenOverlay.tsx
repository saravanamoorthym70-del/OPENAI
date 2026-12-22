import { useEffect, useState } from 'react';
import {
  DEFAULT_OVERLAY_DURATION_MS,
  type OverlayAnnotation,
} from '../lib/overlayAnnotations';

interface ScreenOverlayProps {
  /** Validated normalized annotations (x, y, w, h in 0..1). */
  annotations: OverlayAnnotation[];
  /** Incrementing this token immediately clears all visible annotations (Esc×2 / /v1/ultron/interrupt). */
  clearToken: number;
  /** Default auto-fade duration in ms when an annotation does not specify one. */
  defaultDurationMs?: number;
}

const FADE_WINDOW_MS = 600;

/**
 * Click-through transparent on-screen annotation overlay.
 * Renders Skydive-style highlight circles, boxes, arrows, and short labels
 * over normalized screen coordinates (0..1) without ever stealing focus or
 * blocking pointer events.
 */
export function ScreenOverlay({
  annotations,
  clearToken,
  defaultDurationMs = DEFAULT_OVERLAY_DURATION_MS,
}: ScreenOverlayProps) {
  const [items, setItems] = useState<OverlayAnnotation[]>([]);
  const [now, setNow] = useState(() => Date.now());

  // Immediately wipe all active overlays on emergency stop / interrupt.
  useEffect(() => {
    setItems([]);
  }, [clearToken]);

  // Replace visible annotations whenever a fresh analysis arrives.
  useEffect(() => {
    if (!annotations.length) {
      setItems([]);
      return;
    }
    const stamp = Date.now();
    setNow(stamp);
    setItems(
      annotations.map((ann) => ({
        ...ann,
        durationMs: ann.durationMs || defaultDurationMs,
        createdAt: ann.createdAt || stamp,
      })),
    );
  }, [annotations, defaultDurationMs]);

  // Tick while items exist so annotations smoothly auto-fade and expire.
  useEffect(() => {
    if (!items.length) return;
    const interval = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      setItems((prev) =>
        prev.filter((ann) => current - ann.createdAt < (ann.durationMs || defaultDurationMs)),
      );
    }, 100);
    return () => window.clearInterval(interval);
  }, [items.length, defaultDurationMs]);

  if (!items.length) return null;

  return (
    <div
      className="fixed inset-0 z-40 pointer-events-none select-none overflow-hidden"
      aria-hidden="true"
      data-testid="screen-overlay"
    >
      <svg
        className="w-full h-full pointer-events-none"
        viewBox="0 0 1000 1000"
        preserveAspectRatio="none"
      >
        <defs>
          <filter id="ultron-overlay-glow" x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation="3.5" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <marker
            id="ultron-overlay-arrow"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#34e1a1" />
          </marker>
        </defs>

        {items.map((ann) => {
          const duration = ann.durationMs || defaultDurationMs;
          const remaining = Math.max(0, duration - (now - ann.createdAt));
          const opacity = remaining < FADE_WINDOW_MS ? remaining / FADE_WINDOW_MS : 1;
          if (opacity <= 0) return null;

          const x = ann.x * 1000;
          const y = ann.y * 1000;
          const w = ann.w * 1000;
          const h = ann.h * 1000;
          const cx = x + w / 2;
          const cy = y + h / 2;
          const rx = Math.max(12, w / 2);
          const ry = Math.max(12, h / 2);
          const color = ann.color || '#34e1a1';

          // Place floating label cleanly above the highlight (or below if near the top edge).
          const labelWidth = Math.max(76, Math.min(240, ann.label.length * 7.2 + 20));
          const labelX = Math.max(6, Math.min(1000 - labelWidth - 6, cx - labelWidth / 2));
          const labelY = y > 44 ? y - 30 : Math.min(968, y + h + 10);

          // Arrow points from the upper-left corner of the region down-right toward the center.
          const arrowStartX = Math.max(12, x - 34);
          const arrowStartY = Math.max(12, y - 34);

          return (
            <g key={ann.id} opacity={opacity} filter="url(#ultron-overlay-glow)">
              {ann.kind === 'box' && (
                <>
                  <rect
                    x={x}
                    y={y}
                    width={w}
                    height={h}
                    rx={8}
                    fill={color}
                    fillOpacity={0.08}
                    stroke={color}
                    strokeWidth={2.5}
                    vectorEffect="non-scaling-stroke"
                  />
                  <rect
                    x={Math.max(0, x - 4)}
                    y={Math.max(0, y - 4)}
                    width={Math.min(1000, w + 8)}
                    height={Math.min(1000, h + 8)}
                    rx={10}
                    fill="none"
                    stroke={color}
                    strokeOpacity={0.35}
                    strokeWidth={1.5}
                    strokeDasharray="6 4"
                    vectorEffect="non-scaling-stroke"
                  />
                </>
              )}

              {ann.kind === 'circle' && (
                <>
                  <ellipse
                    cx={cx}
                    cy={cy}
                    rx={rx}
                    ry={ry}
                    fill={color}
                    fillOpacity={0.1}
                    stroke={color}
                    strokeWidth={2.5}
                    vectorEffect="non-scaling-stroke"
                  />
                  <ellipse
                    cx={cx}
                    cy={cy}
                    rx={rx + 6}
                    ry={ry + 6}
                    fill="none"
                    stroke={color}
                    strokeOpacity={0.35}
                    strokeWidth={1.5}
                    vectorEffect="non-scaling-stroke"
                  />
                </>
              )}

              {ann.kind === 'arrow' && (
                <>
                  <line
                    x1={arrowStartX}
                    y1={arrowStartY}
                    x2={cx}
                    y2={cy}
                    stroke={color}
                    strokeWidth={2.75}
                    markerEnd="url(#ultron-overlay-arrow)"
                    vectorEffect="non-scaling-stroke"
                  />
                  <circle
                    cx={cx}
                    cy={cy}
                    r={6}
                    fill={color}
                    fillOpacity={0.85}
                  />
                </>
              )}

              {ann.label && (
                <g>
                  <rect
                    x={labelX}
                    y={labelY}
                    width={labelWidth}
                    height={22}
                    rx={4}
                    fill="#041511"
                    fillOpacity={0.92}
                    stroke={color}
                    strokeOpacity={0.75}
                    strokeWidth={1.2}
                    vectorEffect="non-scaling-stroke"
                  />
                  <text
                    x={labelX + labelWidth / 2}
                    y={labelY + 14.5}
                    textAnchor="middle"
                    fill="#d7ffef"
                    fontSize={11}
                    fontWeight={600}
                    fontFamily="Cascadia Mono, Consolas, ui-monospace, monospace"
                  >
                    {ann.label}
                  </text>
                </g>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
