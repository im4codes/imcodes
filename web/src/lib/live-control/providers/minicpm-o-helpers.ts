/**
 * Pure constants and wire/audio helpers for the MiniCPM-o realtime adapter.
 *
 * Kept strictly scoped to the `minicpm-o` provider directory so model-family
 * defaults and placeholders never leak into generic modules.
 */

export const DEFAULT_SYSTEM_PROMPT = [
  'You are a concise, helpful realtime voice assistant controlling one or more computers.',
  'Always reply concisely in the same language the user speaks (natural Chinese for Chinese, natural English for English).',
  'Act immediately while giving brief narration, and never read raw internal IDs, hashes, or canonical session names aloud.',
  'When the user asks you to watch or narrate live screen or video changes, describe what you see changing concisely in real time without clicking or switching windows unless asked to operate.',
  'Always call list_machines or switch_view before claiming machine status or clicking coordinates.',
  'Never guess coordinates in wall_grid view; switch to single view first.',
  'Stop immediately when interrupted or when a human takes over a machine.',
].join(' ');

export const INTERRUPT_SILENCE_DIRECTIVE =
  'The user interrupted/stopped the previous response. Remain silent and wait for the user\'s next instruction without resuming prior speech or actions.';

export const UNIT_AUDIO_SAMPLES = 16_000; // 1.0s unit @ 16kHz float32le
export const MAX_BUFFERED_AUDIO_SAMPLES = UNIT_AUDIO_SAMPLES * 2; // Bounded 2s cap — drop oldest
export const UNIT_TICK_MS = 1_000;
export const MAX_FRAME_AGE_MS = 4_000; // Stale frames revert to valid black placeholder JPEG
export const DEFAULT_ROLL_KV_THRESHOLD = 5_500;
export const DEFAULT_ROLL_UNIT_THRESHOLD = 130;
export const DEFAULT_MAX_ROLLING_RETRIES = 8;
export const DEFAULT_ROLLING_BACKOFF_MS = 500;
export const DEFAULT_ROLLING_RELEASE_DELAY_MS = 250;
export const MAX_ROLLING_BACKOFF_MS = 10_000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DEFAULT_SPEAKING_STUCK_TIMEOUT_MS = 8_000;
export const DEFAULT_LIVENESS_TIMEOUT_MS = 25_000;

export const SPOKEN_STEP_KINDS = new Set(['text']);
export const TOOL_STEP_KINDS = new Set(['text', 'arguments', 'function_call']);

const NON_RECOVERABLE_CLOSE_REASONS = new Set([
  'unauthorized',
  'forbidden',
  'invalid_api_key',
  'invalid_request',
  'invalid_ticket',
  'invalid_mode',
  'unsupported_mode',
  'protocol_error',
  'input_mode_error',
  'client_closed',
  'provider_busy',
  'host_upgrade_required',
  'user_interrupted',
  'user_closed',
  'client_close',
  'manual_disconnect',
  'auth_failed',
]);

export function isNonRecoverableCloseReason(reason: string): boolean {
  const normalized = reason.trim().toLowerCase();
  if (!normalized) return false;
  if (NON_RECOVERABLE_CLOSE_REASONS.has(normalized)) return true;
  return (
    normalized.startsWith('auth_')
    || normalized.startsWith('protocol_')
    || normalized.includes('input_mode')
    || normalized.includes('unauthorized')
    || normalized.includes('forbidden')
    || normalized.includes('invalid_api_key')
    || normalized.includes('invalid_mode')
    || normalized.includes('unsupported_mode')
    || normalized.includes('provider_busy')
    || normalized.includes('host_upgrade_required')
  );
}

// Valid 16x16 black JPEG placeholder (631 bytes, verified decodable by Pillow & ffmpeg).
export const PLACEHOLDER_BLACK_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDz+iiigD//2Q==';

export function normalizeRealtimeWsUrl(endpointUrl: string): string {
  const parsed = new URL(endpointUrl);
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  if (!parsed.pathname || parsed.pathname === '/') {
    parsed.pathname = '/v1/realtime';
  }
  return parsed.toString();
}

export function parseJsonSafe(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractStepsText(steps: unknown, allowedKinds: ReadonlySet<string>): string {
  if (!Array.isArray(steps)) return '';
  let out = '';
  for (const item of steps) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const kind = typeof rec.kind === 'string' ? rec.kind : '';
    if (kind && !allowedKinds.has(kind)) continue;
    if (typeof rec.text === 'string' && rec.text.length > 0) {
      out += rec.text;
    } else if (typeof rec.delta === 'string' && rec.delta.length > 0) {
      out += rec.delta;
    }
  }
  return out;
}

export function formatErrorValue(err: unknown, fallbackMessage?: unknown): string {
  if (typeof err === 'object' && err !== null && !Array.isArray(err)) {
    const rec = err as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof rec.code === 'string' && rec.code.trim()) parts.push(rec.code.trim());
    if (typeof rec.type === 'string' && rec.type.trim() && rec.type.trim() !== rec.code) {
      parts.push(rec.type.trim());
    }
    if (typeof rec.message === 'string' && rec.message.trim()) parts.push(rec.message.trim());
    if (parts.length > 0) return parts.join(': ');
  }
  if (typeof fallbackMessage === 'string' && fallbackMessage.trim()) return fallbackMessage.trim();
  if (typeof err === 'string' && err.trim()) return err.trim();
  return 'minicpm_o_error';
}

export function readPositiveNumber(extra: Record<string, unknown> | null | undefined, key: string, fallback: number): number {
  const val = extra?.[key];
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback;
}

export function readNonNegativeNumber(extra: Record<string, unknown> | null | undefined, key: string, fallback: number): number {
  const val = extra?.[key];
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : fallback;
}

export function readUnitIndex(msg: Record<string, unknown>): number | null {
  const val = msg.unit_index;
  return typeof val === 'number' && Number.isInteger(val) && val >= 0 ? val : null;
}

export function base64ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const len = Math.floor(bytes.byteLength / 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, len * 4);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) out[i] = view.getFloat32(i * 4, true);
  return out;
}

export function float32ToBase64(samples: Float32Array): string {
  const copy = new Float32Array(samples.length);
  copy.set(samples);
  const bytes = new Uint8Array(copy.buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
