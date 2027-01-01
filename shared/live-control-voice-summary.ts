/**
 * Shared standalone protocol contracts and sanitization helpers for persisting
 * chat realtime voice call summaries to the session timeline.
 *
 * Intentionally kept separate from `shared/live-control.ts` because daemon
 * builds include `shared/` files outside the controlled-node excluded list.
 * Never import `shared/live-control.ts` from this module.
 */

export const LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT = 'live_control.voice_summary' as const;
export const LIVE_CONTROL_VOICE_SUMMARY_COMMAND = 'live_control.append_voice_summary' as const;

export const LIVE_CONTROL_VOICE_SUMMARY_LIMITS = Object.freeze({
  maxTurns: 40,
  maxTurnChars: 600,
  maxSummaryChars: 2_000,
  maxTotalBytes: 16_384,
  maxCallIdChars: 96,
  maxProviderChars: 64,
  maxModelChars: 128,
} as const);

export const LIVE_CONTROL_VOICE_SUMMARY_ERRORS = Object.freeze({
  INVALID_REQUEST: 'invalid_request',
  EMPTY_CALL: 'empty_call',
  SESSION_NOT_FOUND: 'session_not_found',
  PAYLOAD_TOO_LARGE: 'payload_too_large',
  UNAUTHORIZED: 'unauthorized',
} as const);
export type LiveControlVoiceSummaryErrorCode =
  (typeof LIVE_CONTROL_VOICE_SUMMARY_ERRORS)[keyof typeof LIVE_CONTROL_VOICE_SUMMARY_ERRORS];

export type LiveControlVoiceSummaryRole = 'user' | 'assistant';
export type LiveControlVoiceSummaryMediaMode = 'audio' | 'camera' | 'screen';

export interface LiveControlVoiceSummaryTurn {
  role: LiveControlVoiceSummaryRole;
  text: string;
  ts: number;
}

export interface LiveControlVoiceSummaryPayload {
  callId: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  turnCount: number;
  truncatedTurns?: boolean;
  dispatchCount: number;
  usedMediaModes: LiveControlVoiceSummaryMediaMode[];
  provider?: string;
  model?: string;
  summary: string;
  turns: LiveControlVoiceSummaryTurn[];
  memoryExcluded: true;
}

export interface LiveControlVoiceSummaryCommandMessage {
  type: typeof LIVE_CONTROL_VOICE_SUMMARY_COMMAND;
  commandId?: string;
  sessionName: string;
  payload: LiveControlVoiceSummaryPayload;
}

export type SanitizeVoiceSummaryResult =
  | { ok: true; payload: LiveControlVoiceSummaryPayload }
  | { ok: false; error: LiveControlVoiceSummaryErrorCode; message: string };

const CALL_ID_RE = /^[A-Za-z0-9._:-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const ALLOWED_MEDIA_MODES = new Set<LiveControlVoiceSummaryMediaMode>(['audio', 'camera', 'screen']);

function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(value).length;
  }
  return value.length;
}

function cleanText(raw: string, maxChars: number): string {
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').replace(/\r\n?/g, '\n').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeFiniteTs(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function normalizeMediaModes(raw: unknown): LiveControlVoiceSummaryMediaMode[] {
  if (!Array.isArray(raw)) return ['audio'];
  const seen = new Set<LiveControlVoiceSummaryMediaMode>();
  for (const item of raw) {
    if (typeof item === 'string' && ALLOWED_MEDIA_MODES.has(item as LiveControlVoiceSummaryMediaMode)) {
      seen.add(item as LiveControlVoiceSummaryMediaMode);
    }
  }
  if (seen.size === 0) seen.add('audio');
  return [...seen];
}

function deriveSummaryFromTurns(turns: readonly LiveControlVoiceSummaryTurn[], maxChars: number): string {
  const firstUser = turns.find((t) => t.role === 'user')?.text;
  const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant')?.text;
  const parts: string[] = [];
  if (firstUser) parts.push(cleanText(firstUser, Math.min(240, maxChars)));
  if (lastAssistant && lastAssistant !== firstUser) {
    parts.push(cleanText(lastAssistant, Math.min(280, maxChars)));
  }
  if (parts.length === 0 && turns[0]) parts.push(cleanText(turns[0].text, Math.min(280, maxChars)));
  return cleanText(parts.join(' · '), maxChars);
}

export function hasRenderableVoiceSummaryPayload(
  raw: unknown,
): raw is LiveControlVoiceSummaryPayload {
  if (!isPlainObject(raw)) return false;
  if (typeof raw.callId !== 'string' || !raw.callId.trim()) return false;
  if (!Array.isArray(raw.turns) || raw.turns.length === 0) return false;
  return raw.turns.some(
    (item) => isPlainObject(item)
      && (item.role === 'user' || item.role === 'assistant')
      && typeof item.text === 'string'
      && item.text.trim().length > 0,
  );
}

export function sanitizeLiveControlVoiceSummaryPayload(raw: unknown): SanitizeVoiceSummaryResult {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: LIVE_CONTROL_VOICE_SUMMARY_ERRORS.INVALID_REQUEST,
      message: 'payload must be an object',
    };
  }
  const callId = typeof raw.callId === 'string' ? raw.callId.trim() : '';
  if (
    !callId
    || callId.length > LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxCallIdChars
    || !CALL_ID_RE.test(callId)
  ) {
    return {
      ok: false,
      error: LIVE_CONTROL_VOICE_SUMMARY_ERRORS.INVALID_REQUEST,
      message: 'callId is invalid',
    };
  }

  if (!Array.isArray(raw.turns)) {
    return {
      ok: false,
      error: LIVE_CONTROL_VOICE_SUMMARY_ERRORS.INVALID_REQUEST,
      message: 'turns must be an array',
    };
  }

  const now = Date.now();
  const endedAt = normalizeFiniteTs(raw.endedAt, now);
  const startedAt = Math.min(normalizeFiniteTs(raw.startedAt, endedAt), endedAt);
  const durationMs = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
    ? Math.floor(Math.min(raw.durationMs, Math.max(0, endedAt - startedAt) + 60_000))
    : Math.max(0, endedAt - startedAt);
  const dispatchCount = typeof raw.dispatchCount === 'number' && Number.isFinite(raw.dispatchCount) && raw.dispatchCount >= 0
    ? Math.floor(Math.min(raw.dispatchCount, 1_000))
    : 0;

  const normalizedTurns: LiveControlVoiceSummaryTurn[] = [];
  for (const entry of raw.turns) {
    if (!isPlainObject(entry)) continue;
    if (entry.role !== 'user' && entry.role !== 'assistant') continue;
    if (typeof entry.text !== 'string') continue;
    const text = cleanText(entry.text, LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxTurnChars);
    if (!text) continue;
    normalizedTurns.push({
      role: entry.role,
      text,
      ts: normalizeFiniteTs(entry.ts, endedAt),
    });
  }

  if (normalizedTurns.length === 0) {
    return {
      ok: false,
      error: LIVE_CONTROL_VOICE_SUMMARY_ERRORS.EMPTY_CALL,
      message: 'call has no non-empty user or assistant turns',
    };
  }

  const rawTurnCount = typeof raw.turnCount === 'number' && Number.isFinite(raw.turnCount) && raw.turnCount >= normalizedTurns.length
    ? Math.floor(Math.min(raw.turnCount, 10_000))
    : normalizedTurns.length;
  let truncatedTurns = raw.truncatedTurns === true || normalizedTurns.length > LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxTurns || rawTurnCount > normalizedTurns.length;
  let turns = normalizedTurns.length > LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxTurns
    ? normalizedTurns.slice(-LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxTurns)
    : normalizedTurns;

  const provider = typeof raw.provider === 'string'
    ? cleanText(raw.provider, LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxProviderChars) || undefined
    : undefined;
  const model = typeof raw.model === 'string'
    ? cleanText(raw.model, LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxModelChars) || undefined
    : undefined;
  const usedMediaModes = normalizeMediaModes(raw.usedMediaModes);

  let summary = typeof raw.summary === 'string'
    ? cleanText(raw.summary, LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxSummaryChars)
    : '';
  if (!summary) {
    summary = deriveSummaryFromTurns(turns, LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxSummaryChars);
  }

  const buildPayload = (
    currentTurns: LiveControlVoiceSummaryTurn[],
    currentSummary: string,
    isTruncated: boolean,
  ): LiveControlVoiceSummaryPayload => ({
    callId,
    startedAt,
    endedAt,
    durationMs,
    turnCount: Math.max(rawTurnCount, currentTurns.length),
    ...(isTruncated ? { truncatedTurns: true } : {}),
    dispatchCount,
    usedMediaModes,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    summary: currentSummary,
    turns: currentTurns,
    memoryExcluded: true,
  });

  let payload = buildPayload(turns, summary, truncatedTurns);
  while (
    utf8ByteLength(JSON.stringify(payload)) > LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxTotalBytes
    && turns.length > 1
  ) {
    turns = turns.slice(1);
    truncatedTurns = true;
    payload = buildPayload(turns, summary, truncatedTurns);
  }

  if (utf8ByteLength(JSON.stringify(payload)) > LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxTotalBytes) {
    summary = cleanText(summary, 500);
    const trimmedTurn = cleanText(turns[0]!.text, 240);
    turns = trimmedTurn ? [{ ...turns[0]!, text: trimmedTurn }] : turns;
    truncatedTurns = true;
    payload = buildPayload(turns, summary, truncatedTurns);
  }

  if (utf8ByteLength(JSON.stringify(payload)) > LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxTotalBytes) {
    return {
      ok: false,
      error: LIVE_CONTROL_VOICE_SUMMARY_ERRORS.PAYLOAD_TOO_LARGE,
      message: 'voice summary payload exceeds maxTotalBytes',
    };
  }

  return { ok: true, payload };
}

export interface BuildVoiceCallSummaryInput {
  callId: string;
  startedAt: number;
  endedAt?: number;
  dispatchCount?: number;
  usedMediaModes?: readonly LiveControlVoiceSummaryMediaMode[];
  provider?: string | null;
  model?: string | null;
  turns: ReadonlyArray<{ role: string; text: string; timestamp?: number; ts?: number }>;
  summary?: string;
}

export function buildVoiceCallSummaryPayload(
  input: BuildVoiceCallSummaryInput,
): LiveControlVoiceSummaryPayload | null {
  const turns: LiveControlVoiceSummaryTurn[] = [];
  const endedAt = input.endedAt ?? Date.now();
  for (const item of input.turns) {
    if (item.role !== 'user' && item.role !== 'assistant') continue;
    const text = item.text.trim();
    if (!text) continue;
    turns.push({
      role: item.role,
      text,
      ts: normalizeFiniteTs(item.ts ?? item.timestamp, endedAt),
    });
  }
  if (turns.length === 0) return null;
  const startedAt = Math.min(normalizeFiniteTs(input.startedAt, endedAt), endedAt);
  const res = sanitizeLiveControlVoiceSummaryPayload({
    callId: input.callId,
    startedAt,
    endedAt,
    durationMs: Math.max(0, endedAt - startedAt),
    turnCount: turns.length,
    dispatchCount: input.dispatchCount ?? 0,
    usedMediaModes: input.usedMediaModes ? [...input.usedMediaModes] : ['audio'],
    provider: input.provider ?? undefined,
    model: input.model ?? undefined,
    summary: input.summary ?? '',
    turns,
  });
  return res.ok ? res.payload : null;
}

export function formatVoiceSummaryForHistory(payload: unknown): string {
  if (!hasRenderableVoiceSummaryPayload(payload)) return '';
  const durationSec = Math.max(0, Math.round((payload.durationMs ?? 0) / 1_000));
  const summary = cleanText(payload.summary ?? '', LIVE_CONTROL_VOICE_SUMMARY_LIMITS.maxSummaryChars);
  const metaParts: string[] = [`${payload.turnCount ?? payload.turns.length} turns`];
  if (durationSec > 0) metaParts.push(`${durationSec}s`);
  if ((payload.dispatchCount ?? 0) > 0) metaParts.push(`${payload.dispatchCount} dispatched`);
  const media = Array.isArray(payload.usedMediaModes) && payload.usedMediaModes.length > 0
    ? payload.usedMediaModes.filter((m) => m !== 'audio')
    : [];
  if (media.length > 0) metaParts.push(media.join('+'));
  const head = `[Voice Call Summary (${metaParts.join(', ')})]`;
  return summary ? `${head} ${summary}` : head;
}
