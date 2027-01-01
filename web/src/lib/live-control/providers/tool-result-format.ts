/**
 * Shared live-control tool result sanitizer and vision frame extractor.
 *
 * Prevents raw base64 image payloads from overflowing realtime model text/tool
 * context windows across all providers while preserving structured metadata
 * and extracting valid `LiveVisionFrame` objects for native vision channels.
 */
import type { LiveVisionFrame } from '@shared/live-control.js';

const MAX_EXTRACTED_FRAMES = 4;
const MAX_SANITIZE_DEPTH = 12;
const IMAGE_DATA_URL_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{64,}/g;
const IMAGE_DATA_URL_OMITTED = '[image_base64_omitted]';

export interface PreparedToolResultPayload {
  sanitized: unknown;
  serialized: string;
  extractedFrames: LiveVisionFrame[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

function redactImageDataUrls(text: string): string {
  return text.replace(IMAGE_DATA_URL_RE, IMAGE_DATA_URL_OMITTED);
}

function isVisionFrameShape(rec: Record<string, unknown>): rec is Record<string, unknown> & {
  dataBase64: string;
  mimeType: string;
} {
  return (
    typeof rec.dataBase64 === 'string'
    && rec.dataBase64.trim().length > 0
    && typeof rec.mimeType === 'string'
    && rec.mimeType.trim().length > 0
  );
}

function recordExtractedFrame(frames: LiveVisionFrame[], frame: LiveVisionFrame): void {
  const existingIdx = frames.findIndex((entry) => entry.targetId === frame.targetId);
  if (existingIdx >= 0) {
    if (frame.capturedAt >= frames[existingIdx]!.capturedAt) {
      frames.splice(existingIdx, 1);
      frames.push(frame);
    }
    return;
  }
  if (frames.length >= MAX_EXTRACTED_FRAMES) {
    let oldestIdx = 0;
    for (let i = 1; i < frames.length; i += 1) {
      if (frames[i]!.capturedAt < frames[oldestIdx]!.capturedAt) {
        oldestIdx = i;
      }
    }
    if (frame.capturedAt < frames[oldestIdx]!.capturedAt) {
      return;
    }
    frames.splice(oldestIdx, 1);
  }
  frames.push(frame);
}

function extractFrameCopy(rec: Record<string, unknown> & { dataBase64: string; mimeType: string }): LiveVisionFrame {
  return {
    targetId: typeof rec.targetId === 'string' ? rec.targetId : '',
    width: typeof rec.width === 'number' ? rec.width : 0,
    height: typeof rec.height === 'number' ? rec.height : 0,
    mimeType: rec.mimeType.trim(),
    dataBase64: rec.dataBase64.trim(),
    capturedAt: typeof rec.capturedAt === 'number' ? rec.capturedAt : Date.now(),
    ...(typeof rec.label === 'string' ? { label: rec.label } : {}),
  };
}

function sanitizeValue(
  value: unknown,
  extractedFrames: LiveVisionFrame[],
  ancestors: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === 'string') {
    return redactImageDataUrls(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (depth > MAX_SANITIZE_DEPTH) {
    return '[max_depth]';
  }
  if (ancestors.has(value)) {
    return '[circular]';
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, extractedFrames, ancestors, depth + 1));
    }
    if (!isPlainRecord(value)) {
      return value;
    }

    const hasNonEmptyBase64 = typeof value.dataBase64 === 'string' && value.dataBase64.trim().length > 0;
    if (isVisionFrameShape(value)) {
      recordExtractedFrame(extractedFrames, extractFrameCopy(value));
    }

    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'dataBase64' && hasNonEmptyBase64) {
        continue;
      }
      out[key] = sanitizeValue(entry, extractedFrames, ancestors, depth + 1);
    }
    if (hasNonEmptyBase64) {
      out.omittedBase64 = true;
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function parsePotentialJsonString(text: string): { parsed: unknown } | null {
  if (!text.includes('dataBase64') && !text.includes('data:image/')) {
    return null;
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return null;
  }
  try {
    return { parsed: JSON.parse(trimmed) };
  } catch {
    return null;
  }
}

/**
 * Strip raw image base64 payloads from a tool result without mutating it,
 * extracting valid `LiveVisionFrame` objects for native vision channels.
 */
export function prepareToolResultPayload(result: unknown): PreparedToolResultPayload {
  const extractedFrames: LiveVisionFrame[] = [];
  const ancestors = new WeakSet<object>();

  let sanitized: unknown;
  if (typeof result === 'string') {
    const jsonCandidate = parsePotentialJsonString(result);
    if (jsonCandidate) {
      const cleaned = sanitizeValue(jsonCandidate.parsed, extractedFrames, ancestors, 0);
      const serialized = JSON.stringify(cleaned) ?? '';
      return { sanitized: serialized, serialized, extractedFrames };
    }
    const redacted = redactImageDataUrls(result);
    return { sanitized: redacted, serialized: redacted, extractedFrames };
  }

  sanitized = sanitizeValue(result, extractedFrames, ancestors, 0);
  const serialized = typeof sanitized === 'string' ? sanitized : (JSON.stringify(sanitized) ?? '');
  return { sanitized, serialized, extractedFrames };
}
