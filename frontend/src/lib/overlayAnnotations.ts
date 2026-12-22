export type OverlayAnnotationKind = 'circle' | 'box' | 'arrow';

export interface OverlayAnnotationInput {
  id?: string;
  x: number;
  y: number;
  w?: number;
  h?: number;
  label?: string;
  kind?: string;
  color?: string;
  durationMs?: number;
}

export interface OverlayAnnotation {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  kind: OverlayAnnotationKind;
  color: string;
  durationMs: number;
  createdAt: number;
}

export const DEFAULT_OVERLAY_DURATION_MS = 6000;
export const MIN_OVERLAY_DURATION_MS = 1000;
export const MAX_OVERLAY_DURATION_MS = 30000;
export const MAX_OVERLAY_ANNOTATIONS = 12;
export const MAX_OVERLAY_LABEL_LENGTH = 80;

const VALID_KINDS = new Set<OverlayAnnotationKind>(['circle', 'box', 'arrow']);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const DEFAULT_COLOR = '#34e1a1';

function isFiniteUnit(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function sanitizeLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_OVERLAY_LABEL_LENGTH);
}

function sanitizeColor(raw: unknown): string {
  if (typeof raw === 'string' && HEX_COLOR_RE.test(raw.trim())) {
    return raw.trim();
  }
  return DEFAULT_COLOR;
}

function sanitizeDuration(raw: unknown, fallback: number): number {
  const candidate = typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
  return Math.max(MIN_OVERLAY_DURATION_MS, Math.min(MAX_OVERLAY_DURATION_MS, Math.round(candidate)));
}

/**
 * Validates and normalizes a single on-screen overlay annotation whose
 * coordinates (`x`, `y`, `w`, `h`) MUST already be normalized to `0..1`.
 * Returns `null` if coordinates are non-finite, negative, or outside `0..1`.
 */
export function normalizeOverlayAnnotation(
  raw: unknown,
  opts?: { index?: number; now?: number; defaultDurationMs?: number },
): OverlayAnnotation | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<OverlayAnnotationInput>;

  if (!isFiniteUnit(candidate.x) || !isFiniteUnit(candidate.y)) {
    return null;
  }

  const kind: OverlayAnnotationKind =
    typeof candidate.kind === 'string' && VALID_KINDS.has(candidate.kind as OverlayAnnotationKind)
      ? (candidate.kind as OverlayAnnotationKind)
      : 'circle';

  const defaultSize = kind === 'arrow' ? 0.12 : 0.08;

  let rawW = defaultSize;
  let rawH = defaultSize;

  if (candidate.w !== undefined) {
    if (typeof candidate.w !== 'number' || !Number.isFinite(candidate.w) || candidate.w <= 0 || candidate.w > 1) {
      return null;
    }
    rawW = candidate.w;
  }
  if (candidate.h !== undefined) {
    if (typeof candidate.h !== 'number' || !Number.isFinite(candidate.h) || candidate.h <= 0 || candidate.h > 1) {
      return null;
    }
    rawH = candidate.h;
  }

  // Clamp extent so annotations remain strictly within the normalized 0..1 frame.
  const x = candidate.x;
  const y = candidate.y;
  const w = Math.min(rawW, 1 - x);
  const h = Math.min(rawH, 1 - y);
  if (w <= 0 || h <= 0) return null;

  const now = opts?.now ?? Date.now();
  const fallbackDuration = opts?.defaultDurationMs ?? DEFAULT_OVERLAY_DURATION_MS;
  const rawId = typeof candidate.id === 'string' && candidate.id.trim()
    ? candidate.id.trim().slice(0, 64)
    : `ov-${now}-${opts?.index ?? 0}`;

  return {
    id: rawId,
    x,
    y,
    w,
    h,
    label: sanitizeLabel(candidate.label),
    kind,
    color: sanitizeColor(candidate.color),
    durationMs: sanitizeDuration(candidate.durationMs, fallbackDuration),
    createdAt: now,
  };
}

/**
 * Validates an array of raw overlay annotations, rejecting invalid items and
 * capping total count at `MAX_OVERLAY_ANNOTATIONS`.
 */
export function normalizeOverlayAnnotations(
  rawList: unknown,
  opts?: { now?: number; defaultDurationMs?: number; maxItems?: number },
): { annotations: OverlayAnnotation[]; rejected: number } {
  if (!Array.isArray(rawList)) {
    return { annotations: [], rejected: 0 };
  }
  const cap = Math.max(1, Math.min(MAX_OVERLAY_ANNOTATIONS, opts?.maxItems ?? MAX_OVERLAY_ANNOTATIONS));
  const annotations: OverlayAnnotation[] = [];
  let rejected = 0;

  for (let i = 0; i < rawList.length; i++) {
    if (annotations.length >= cap) {
      rejected += rawList.length - i;
      break;
    }
    const normalized = normalizeOverlayAnnotation(rawList[i], {
      index: i,
      now: opts?.now,
      defaultDurationMs: opts?.defaultDurationMs,
    });
    if (normalized) {
      annotations.push(normalized);
    } else {
      rejected += 1;
    }
  }

  return { annotations, rejected };
}

/**
 * Helper to convert a Gemini percentage coordinate (0..100) control list into
 * normalized 0..1 overlay annotations for `POST /v1/ultron/screen/analyze`.
 */
export function controlsPercentToOverlayAnnotations(
  controls: Array<{ label: string; description?: string; x?: number; y?: number }>,
  opts?: { now?: number; durationMs?: number },
): OverlayAnnotation[] {
  const candidates: OverlayAnnotationInput[] = [];
  for (let i = 0; i < controls.length; i++) {
    const c = controls[i];
    if (typeof c.x !== 'number' || typeof c.y !== 'number') continue;
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
    const cx = c.x / 100;
    const cy = c.y / 100;
    if (cx < 0 || cx > 1 || cy < 0 || cy > 1) continue;
    const size = i === 0 ? 0.08 : 0.06;
    const x = Math.max(0, Math.min(1 - size, cx - size / 2));
    const y = Math.max(0, Math.min(1 - size, cy - size / 2));
    candidates.push({
      id: `ctrl-${i}`,
      x,
      y,
      w: size,
      h: size,
      label: c.label || c.description || 'Control',
      kind: i === 0 ? 'circle' : 'box',
      durationMs: opts?.durationMs ?? DEFAULT_OVERLAY_DURATION_MS,
    });
  }
  return normalizeOverlayAnnotations(candidates, {
    now: opts?.now,
    defaultDurationMs: opts?.durationMs ?? DEFAULT_OVERLAY_DURATION_MS,
  }).annotations;
}
