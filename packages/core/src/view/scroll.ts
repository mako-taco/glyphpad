// Scroll math for custom scrollbars and wheel input (plan §9.5, §9.6, D10). Scroll positions are
// float64 device px over the whole document, so 10M-line documents scroll exactly; the GPU sees
// only viewport-relative rows through the row-offset texture.

export const DOM_DELTA_PIXEL = 0;
export const DOM_DELTA_LINE = 1;
export const DOM_DELTA_PAGE = 2;

/** @hot A wheel delta in device px. */
export function normalizeWheel(delta: number, mode: number, dpr: number, lineHeightPx: number, pagePx: number): number {
  if (mode === DOM_DELTA_LINE) return delta * lineHeightPx;
  if (mode === DOM_DELTA_PAGE) return delta * pagePx;
  return delta * dpr;
}

/**
 * @hot Heuristic for a notched mouse wheel (smooth-scrolled) versus a precise trackpad (applied
 * pixel-exactly): line-mode deltas, or large integer pixel deltas with no cross-axis component.
 * Takes the event's own CSS px deltas: after scaling by DPR 2 every half-pixel trackpad delta is an
 * integer. One trackpad-like event marks the whole gesture precise (EditorView), because momentum
 * tails also contain large integer deltas.
 */
export function isNotchedWheel(dx: number, dy: number, mode: number): boolean {
  if (mode !== DOM_DELTA_PIXEL) return true;
  return dx === 0 && Math.abs(dy) >= 50 && Math.floor(dy) === dy;
}

/** Thumb geometry out-param (MEM-2). */
export const thumb = { pos: 0, size: 0 };

/**
 * @hot Thumb position and size for a track of `track` px showing `view` px of `content` px
 * scrolled to `scroll`. Writes `thumb`; size 0 means no scrollbar is needed.
 */
export function thumbGeometry(track: number, view: number, content: number, scroll: number, minThumb: number): void {
  if (content <= view || track <= 0) {
    thumb.pos = 0;
    thumb.size = 0;
    return;
  }
  const size = Math.min(track, Math.max(minThumb, (track * view) / content));
  const max = content - view;
  thumb.size = size;
  thumb.pos = max > 0 ? ((track - size) * Math.min(max, Math.max(0, scroll))) / max : 0;
}

/** @hot Scroll position for a thumb dragged to `pos` (inverse of thumbGeometry). */
export function scrollForThumb(track: number, view: number, content: number, pos: number, minThumb: number): number {
  if (content <= view) return 0;
  const size = Math.min(track, Math.max(minThumb, (track * view) / content));
  const room = track - size;
  if (room <= 0) return 0;
  return (Math.min(room, Math.max(0, pos)) / room) * (content - view);
}

/** @hot Ease-out cubic for smooth wheel scrolling. */
export function easeOut(t: number): number {
  const u = 1 - (t < 0 ? 0 : t > 1 ? 1 : t);
  return 1 - u * u * u;
}
