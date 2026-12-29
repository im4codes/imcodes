/**
 * Pure geometry, DPI cropping, and vector annotation undo/redo state helpers
 * for the PC App screenshot/annotation/recording overlay.
 */

export type AnnotationTool =
  | 'rect'
  | 'ellipse'
  | 'arrow'
  | 'freehand'
  | 'highlighter'
  | 'text'
  | 'mosaic'
  | 'step';

export const ANNOTATION_COLORS = Object.freeze([
  '#ef4444',
  '#f97316',
  '#eab308',
  '#22c55e',
  '#3b82f6',
  '#a855f7',
  '#ffffff',
  '#111827',
] as const);

export const ANNOTATION_LINE_WIDTHS = Object.freeze([2, 4, 7] as const);

export interface CaptureRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AnnotationPoint {
  x: number;
  y: number;
}

export interface AnnotationShape {
  id: string;
  tool: AnnotationTool;
  color: string;
  width: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  points?: AnnotationPoint[];
  text?: string;
  stepNumber?: number;
}

export interface AnnotationHistoryState {
  shapes: AnnotationShape[];
  undoStack: AnnotationShape[][];
  redoStack: AnnotationShape[][];
}

export function createAnnotationHistory(): AnnotationHistoryState {
  return { shapes: [], undoStack: [], redoStack: [] };
}

export function pushAnnotation(
  state: AnnotationHistoryState,
  shape: AnnotationShape,
): AnnotationHistoryState {
  return {
    shapes: [...state.shapes, shape],
    undoStack: [...state.undoStack, state.shapes],
    redoStack: [],
  };
}

export function undoAnnotation(state: AnnotationHistoryState): AnnotationHistoryState {
  if (state.undoStack.length === 0) return state;
  const restored = state.undoStack[state.undoStack.length - 1]!;
  return {
    shapes: restored,
    undoStack: state.undoStack.slice(0, -1),
    redoStack: [...state.redoStack, state.shapes],
  };
}

export function redoAnnotation(state: AnnotationHistoryState): AnnotationHistoryState {
  if (state.redoStack.length === 0) return state;
  const restored = state.redoStack[state.redoStack.length - 1]!;
  return {
    shapes: restored,
    undoStack: [...state.undoStack, state.shapes],
    redoStack: state.redoStack.slice(0, -1),
  };
}

export function clearAnnotations(state: AnnotationHistoryState): AnnotationHistoryState {
  if (state.shapes.length === 0) return state;
  return {
    shapes: [],
    undoStack: [...state.undoStack, state.shapes],
    redoStack: [],
  };
}

export function nextStepNumber(state: AnnotationHistoryState): number {
  let max = 0;
  for (const s of state.shapes) {
    if (s.tool === 'step' && typeof s.stepNumber === 'number' && s.stepNumber > max) {
      max = s.stepNumber;
    }
  }
  return max + 1;
}

export function normalizeRect(x1: number, y1: number, x2: number, y2: number): CaptureRect {
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    w: Math.abs(x2 - x1),
    h: Math.abs(y2 - y1),
  };
}

/**
 * Convert a logical CSS selection rectangle on a display into clamped pixel coordinates
 * inside the captured display image buffer (handles Retina 2x and Windows 1.25x/1.5x scaling).
 */
export function computeDpiCropRect(
  selectionLogical: CaptureRect,
  displayLogicalWidth: number,
  displayLogicalHeight: number,
  imagePixelWidth: number,
  imagePixelHeight: number,
): CaptureRect {
  const safeDispW = Math.max(1, displayLogicalWidth);
  const safeDispH = Math.max(1, displayLogicalHeight);
  const safeImgW = Math.max(1, Math.round(imagePixelWidth));
  const safeImgH = Math.max(1, Math.round(imagePixelHeight));
  const scaleX = safeImgW / safeDispW;
  const scaleY = safeImgH / safeDispH;

  const rawX = Math.floor(selectionLogical.x * scaleX);
  const rawY = Math.floor(selectionLogical.y * scaleY);
  const rawW = Math.ceil(selectionLogical.w * scaleX);
  const rawH = Math.ceil(selectionLogical.h * scaleY);

  const x = Math.min(Math.max(0, rawX), safeImgW - 1);
  const y = Math.min(Math.max(0, rawY), safeImgH - 1);
  const w = Math.min(Math.max(1, rawW), safeImgW - x);
  const h = Math.min(Math.max(1, rawH), safeImgH - y);
  return { x, y, w, h };
}

/**
 * Place a floating toolbar outside the selection rectangle while keeping it inside the viewport.
 */
export function placeToolbarNearRect(
  rect: CaptureRect,
  toolbarW: number,
  toolbarH: number,
  viewportW: number,
  viewportH: number,
  gap = 8,
): { left: number; top: number } {
  const maxLeft = Math.max(8, viewportW - toolbarW - 8);
  const left = Math.min(Math.max(8, rect.x + rect.w - toolbarW), maxLeft);
  if (rect.y + rect.h + gap + toolbarH <= viewportH - 8) {
    return { left, top: rect.y + rect.h + gap };
  }
  if (rect.y - gap - toolbarH >= 8) {
    return { left, top: rect.y - gap - toolbarH };
  }
  return { left, top: Math.max(8, viewportH - toolbarH - 8) };
}

export type SelectionHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'move';

export function clampRectToViewport(
  rect: CaptureRect,
  viewportW: number,
  viewportH: number,
  minSize = 4,
): CaptureRect {
  const maxW = Math.max(1, viewportW);
  const maxH = Math.max(1, viewportH);
  const x = Math.min(Math.max(0, rect.x), maxW - Math.min(minSize, maxW));
  const y = Math.min(Math.max(0, rect.y), maxH - Math.min(minSize, maxH));
  const w = Math.min(Math.max(Math.min(minSize, maxW), rect.w), maxW - x);
  const h = Math.min(Math.max(Math.min(minSize, maxH), rect.h), maxH - y);
  return { x, y, w, h };
}

export function getSelectionHandles(rect: CaptureRect): Array<{ handle: Exclude<SelectionHandle, 'move'>; x: number; y: number }> {
  const mx = rect.x + rect.w / 2;
  const my = rect.y + rect.h / 2;
  return [
    { handle: 'nw', x: rect.x, y: rect.y },
    { handle: 'n', x: mx, y: rect.y },
    { handle: 'ne', x: rect.x + rect.w, y: rect.y },
    { handle: 'e', x: rect.x + rect.w, y: my },
    { handle: 'se', x: rect.x + rect.w, y: rect.y + rect.h },
    { handle: 's', x: mx, y: rect.y + rect.h },
    { handle: 'sw', x: rect.x, y: rect.y + rect.h },
    { handle: 'w', x: rect.x, y: my },
  ];
}

export function hitTestSelectionHandle(
  rect: CaptureRect,
  px: number,
  py: number,
  tolerance = 8,
  allowMove = false,
): SelectionHandle | null {
  for (const h of getSelectionHandles(rect)) {
    if (Math.abs(px - h.x) <= tolerance && Math.abs(py - h.y) <= tolerance) {
      return h.handle;
    }
  }
  if (
    allowMove
    && px >= rect.x
    && px <= rect.x + rect.w
    && py >= rect.y
    && py <= rect.y + rect.h
  ) {
    return 'move';
  }
  return null;
}

export function applySelectionHandleDrag(
  orig: CaptureRect,
  handle: SelectionHandle,
  dx: number,
  dy: number,
  viewportW: number,
  viewportH: number,
  minSize = 8,
): CaptureRect {
  let left = orig.x;
  let top = orig.y;
  let right = orig.x + orig.w;
  let bottom = orig.y + orig.h;
  if (handle === 'move') {
    const w = orig.w;
    const h = orig.h;
    const nx = Math.min(Math.max(0, orig.x + dx), Math.max(0, viewportW - w));
    const ny = Math.min(Math.max(0, orig.y + dy), Math.max(0, viewportH - h));
    return { x: nx, y: ny, w, h };
  }
  if (handle.includes('w')) left = Math.min(right - minSize, Math.max(0, left + dx));
  if (handle.includes('e')) right = Math.max(left + minSize, Math.min(viewportW, right + dx));
  if (handle.includes('n')) top = Math.min(bottom - minSize, Math.max(0, top + dy));
  if (handle.includes('s')) bottom = Math.max(top + minSize, Math.min(viewportH, bottom + dy));
  return clampRectToViewport({ x: left, y: top, w: right - left, h: bottom - top }, viewportW, viewportH, minSize);
}

/**
 * Place the compact recording floating bar strictly outside the capture rectangle whenever space allows.
 * When fullscreen or tightly bounded, `insideCrop` is true so the host enables content protection
 * to exclude the floating bar from OS screen capture.
 */
export function placeFloatingBarOutsideRect(
  rect: CaptureRect,
  barW: number,
  barH: number,
  viewportW: number,
  viewportH: number,
  gap = 10,
): { left: number; top: number; insideCrop: boolean } {
  const maxLeft = Math.max(8, viewportW - barW - 8);
  const centeredLeft = Math.min(Math.max(8, rect.x + (rect.w - barW) / 2), maxLeft);
  if (rect.y + rect.h + gap + barH <= viewportH - 8) {
    return { left: centeredLeft, top: rect.y + rect.h + gap, insideCrop: false };
  }
  if (rect.y - gap - barH >= 8) {
    return { left: centeredLeft, top: rect.y - gap - barH, insideCrop: false };
  }
  if (rect.x + rect.w + gap + barW <= viewportW - 8) {
    return {
      left: rect.x + rect.w + gap,
      top: Math.min(Math.max(8, rect.y + 8), Math.max(8, viewportH - barH - 8)),
      insideCrop: false,
    };
  }
  if (rect.x - gap - barW >= 8) {
    return {
      left: rect.x - gap - barW,
      top: Math.min(Math.max(8, rect.y + 8), Math.max(8, viewportH - barH - 8)),
      insideCrop: false,
    };
  }
  return { left: Math.max(8, Math.round((viewportW - barW) / 2)), top: 14, insideCrop: true };
}
