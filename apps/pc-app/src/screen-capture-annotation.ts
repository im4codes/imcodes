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
