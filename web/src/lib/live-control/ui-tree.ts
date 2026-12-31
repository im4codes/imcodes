/**
 * Pure parser and matcher for accessibility-tree responses returned by RCU
 * (`accessibility_tree` tool). Supports both structured JSON payloads and
 * native text formats emitted by macOS AX, Windows UIA, and Linux AT-SPI.
 */

export interface UiTreeElementBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UiTreeElement {
  element_id: string;
  native_id?: string;
  role: string;
  name: string;
  bounds?: UiTreeElementBounds;
}

const MAX_COMPACT_ELEMENTS = 80;

function toFiniteNumber(raw: unknown): number | null {
  const num = typeof raw === 'number' ? raw : (typeof raw === 'string' ? Number(raw) : Number.NaN);
  return Number.isFinite(num) ? num : null;
}

function parseBoundsObject(raw: unknown): UiTreeElementBounds | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const x = toFiniteNumber(obj.x ?? obj.left);
  const y = toFiniteNumber(obj.y ?? obj.top);
  const width = toFiniteNumber(obj.width ?? obj.w);
  const height = toFiniteNumber(obj.height ?? obj.h);
  if (x !== null && y !== null && width !== null && height !== null && width > 0 && height > 0) {
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  }
  const right = toFiniteNumber(obj.right);
  const bottom = toFiniteNumber(obj.bottom);
  if (x !== null && y !== null && right !== null && bottom !== null && right > x && bottom > y) {
    return { x: Math.round(x), y: Math.round(y), width: Math.round(right - x), height: Math.round(bottom - y) };
  }
  return undefined;
}

function collectJsonElements(raw: unknown, out: UiTreeElement[], fallbackIdx: { value: number }): void {
  if (Array.isArray(raw)) {
    for (const item of raw) collectJsonElements(item, out, fallbackIdx);
    return;
  }
  if (!raw || typeof raw !== 'object') return;
  const obj = raw as Record<string, unknown>;
  const nestedList = obj.elements ?? obj.nodes ?? obj.items;
  if (Array.isArray(nestedList)) {
    collectJsonElements(nestedList, out, fallbackIdx);
    return;
  }
  const role = typeof obj.role === 'string' ? obj.role.trim() : '';
  const name = typeof obj.name === 'string'
    ? obj.name.trim()
    : (typeof obj.title === 'string' ? obj.title.trim() : (typeof obj.label === 'string' ? obj.label.trim() : ''));
  const rawId = obj.element_id ?? obj.element_index ?? obj.id ?? obj.index;
  const bounds = parseBoundsObject(obj.bounds ?? obj.frame ?? obj.rect ?? obj);
  if (role || name || bounds) {
    const id = rawId !== undefined && rawId !== null && String(rawId).trim()
      ? String(rawId).trim()
      : String(fallbackIdx.value++);
    out.push({
      element_id: id,
      role: role || 'element',
      name,
      ...(bounds ? { bounds } : {}),
    });
  }
  if (Array.isArray(obj.children)) {
    collectJsonElements(obj.children, out, fallbackIdx);
  }
}

function parseBoundsFromLine(line: string): UiTreeElementBounds | undefined {
  const xywh = line.match(/\bx\s*[:=]\s*(-?\d+(?:\.\d+)?)\s*[,;\s]+\s*y\s*[:=]\s*(-?\d+(?:\.\d+)?)\s*[,;\s]+\s*(?:w|width)\s*[:=]\s*(\d+(?:\.\d+)?)\s*[,;\s]+\s*(?:h|height)\s*[:=]\s*(\d+(?:\.\d+)?)/i);
  if (xywh) {
    const x = Number(xywh[1]);
    const y = Number(xywh[2]);
    const width = Number(xywh[3]);
    const height = Number(xywh[4]);
    if (width > 0 && height > 0) {
      return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
    }
  }
  const atSize = line.match(/at\s*\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)\s*size\s*\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)/i);
  if (atSize) {
    const x = Number(atSize[1]);
    const y = Number(atSize[2]);
    const width = Number(atSize[3]);
    const height = Number(atSize[4]);
    if (width > 0 && height > 0) {
      return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
    }
  }
  const bracket = line.match(/\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\]\s*$/);
  if (bracket) {
    const x = Number(bracket[1]);
    const y = Number(bracket[2]);
    const width = Number(bracket[3]);
    const height = Number(bracket[4]);
    if (width > 0 && height > 0) {
      return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
    }
  }
  // Native macOS AX (macos_native_ax_2.rs) & Windows UIA (windows_sendinput_script.ps1) trailing format: " (x,y wxh)".
  const compactTuple = line.match(/\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*\)\s*$/i);
  if (compactTuple) {
    const x = Number(compactTuple[1]);
    const y = Number(compactTuple[2]);
    const width = Number(compactTuple[3]);
    const height = Number(compactTuple[4]);
    if (width > 0 && height > 0) {
      return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
    }
  }
  return undefined;
}

function parseLineElements(text: string, out: UiTreeElement[], fallbackIdx: { value: number }): void {
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (
      !line
      || line.startsWith('Snapshot:')
      || line.startsWith('App:')
      || line.startsWith('Window:')
      || line.startsWith('Focused:')
      || line.startsWith('truncated:')
    ) continue;
    const bracketed = line.match(/^\[([^\]]+)\]\s+([A-Za-z0-9_.:-]+)(?:\s+"([^"]*)")?(.*)$/);
    if (bracketed) {
      const id = bracketed[1]!.trim();
      const role = bracketed[2]!.trim();
      const quotedName = bracketed[3]?.trim() ?? '';
      const rest = bracketed[4] ?? '';
      const bounds = parseBoundsFromLine(rest);
      const descMatch = rest.match(/\bdesc="([^"]*)"/);
      const idMatch = rest.match(/\bid="([^"]*)"/);
      const nativeId = idMatch?.[1]?.trim() || undefined;
      const fallbackName = quotedName
        || descMatch?.[1]?.trim()
        || rest
          .replace(/\b(?:desc|val|id)="[^"]*"/g, '')
          .replace(/\bdisabled\b/g, '')
          .replace(/\(.*?\)/g, '')
          .replace(/\[.*?\]/g, '')
          .trim();
      out.push({
        element_id: id,
        ...(nativeId ? { native_id: nativeId } : {}),
        role,
        name: fallbackName,
        ...(bounds ? { bounds } : {}),
      });
      continue;
    }
    const bounds = parseBoundsFromLine(line);
    if (bounds) {
      const quoted = line.match(/"([^"]+)"/);
      out.push({
        element_id: String(fallbackIdx.value++),
        role: 'element',
        name: quoted?.[1]?.trim() ?? '',
        bounds,
      });
    }
  }
}

export function parseAccessibilityTreeContent(
  content: ReadonlyArray<{ type: string; text?: string }>,
): UiTreeElement[] {
  const elements: UiTreeElement[] = [];
  const fallbackIdx = { value: 0 };
  for (const item of content) {
    if (item.type !== 'text' || typeof item.text !== 'string') continue;
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        const before = elements.length;
        collectJsonElements(parsed, elements, fallbackIdx);
        if (elements.length > before) continue;
      } catch {
        // Fall through to line-based parser (e.g. "[0] AXButton ...").
      }
    }
    parseLineElements(trimmed, elements, fallbackIdx);
  }
  return elements;
}

export function compactUiTreeElements(elements: readonly UiTreeElement[]): UiTreeElement[] {
  const prioritized = elements.filter((el) => el.name.length > 0 || el.bounds !== undefined);
  return (prioritized.length > 0 ? prioritized : elements).slice(0, MAX_COMPACT_ELEMENTS);
}

export interface UiTreeMatchResult {
  element: UiTreeElement | null;
  ambiguous?: boolean;
}

/**
 * Resolve a UI element strictly prioritizing snapshot `element_id` across the
 * whole tree before falling back to a unique `native_id` alias. Duplicate
 * `native_id` matches fail closed as ambiguous to prevent mis-clicks.
 */
export function resolveUiTreeElement(
  elements: readonly UiTreeElement[],
  query: { elementId?: string; targetText?: string },
): UiTreeMatchResult {
  const id = query.elementId?.trim();
  if (id) {
    const exactElementId = elements.find((el) => el.element_id === id);
    if (exactElementId) return { element: exactElementId };
    const nativeMatches = elements.filter((el) => el.native_id !== undefined && el.native_id === id);
    if (nativeMatches.length === 1) return { element: nativeMatches[0]! };
    if (nativeMatches.length > 1) return { element: null, ambiguous: true };
  }
  const text = query.targetText?.trim().toLowerCase();
  if (text) {
    const exact = elements.find((el) => el.name.trim().toLowerCase() === text);
    if (exact) return { element: exact };
    const partial = elements.find((el) => el.name.toLowerCase().includes(text));
    if (partial) return { element: partial };
  }
  return { element: null };
}

export function findUiTreeElement(
  elements: readonly UiTreeElement[],
  query: { elementId?: string; targetText?: string },
): UiTreeElement | null {
  return resolveUiTreeElement(elements, query).element;
}

export function uiTreeElementCenter(el: UiTreeElement): { x: number; y: number } | null {
  const b = el.bounds;
  if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y) || !Number.isFinite(b.width) || !Number.isFinite(b.height)) {
    return null;
  }
  if (b.width <= 0 || b.height <= 0) return null;
  return {
    x: Math.round(b.x + b.width / 2),
    y: Math.round(b.y + b.height / 2),
  };
}
