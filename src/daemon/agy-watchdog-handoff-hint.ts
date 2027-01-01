import type { CrossVendorHandoffCutoff, CrossVendorHandoffPack } from '../../shared/cross-vendor-handoff.js';
import type { TimelineEvent } from './timeline-event.js';

const DEFAULT_RECENT_TOOL_CALL_MAX_ITEMS = 5;
const DEFAULT_RECENT_TOOL_CALL_MAX_CHARS = 220;

const PRIORITY_TOOL_INPUT_KEYS = [
  'Path',
  'path',
  'file_path',
  'VideoOptions',
  'AudioOptions',
  'StartTime',
  'EndTime',
  'ContentLayers',
  'CommandLine',
  'command',
  'machine',
  'nodeId',
  'target',
  'targetSession',
  'url',
  'query',
] as const;

export interface AgyWatchdogHandoffHintInput {
  minutes: number;
  streamTimeoutCount?: number;
  retryableErrorCount?: number;
  recentToolCalls?: readonly string[];
}

function toNonNegativeInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function clipLine(raw: string, maxChars: number): string {
  const collapsed = collapseWhitespace(raw);
  const limit = Math.max(1, maxChars);
  const chars = Array.from(collapsed);
  if (chars.length <= limit) return collapsed;
  if (limit === 1) return '…';
  return `${chars.slice(0, limit - 1).join('')}…`;
}

function safeCompactJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

function extractToolCallName(payload: Record<string, unknown>): string {
  if (typeof payload.tool === 'string' && payload.tool.trim()) {
    return collapseWhitespace(payload.tool);
  }
  if (isRecord(payload.raw) && typeof payload.raw.title === 'string' && payload.raw.title.trim()) {
    return collapseWhitespace(payload.raw.title);
  }
  return 'tool';
}

function extractToolCallInput(payload: Record<string, unknown>): unknown {
  if (payload.input !== undefined) return payload.input;
  if (isRecord(payload.detail) && payload.detail.input !== undefined) return payload.detail.input;
  if (isRecord(payload.raw) && payload.raw.rawInput !== undefined) return payload.raw.rawInput;
  return undefined;
}

function formatToolInputSummary(input: unknown): string {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return collapseWhitespace(input);
  if (isRecord(input)) {
    const parts: string[] = [];
    for (const key of PRIORITY_TOOL_INPUT_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
      const val = input[key];
      if (val === undefined || val === null) continue;
      const rendered = typeof val === 'string' ? collapseWhitespace(val) : safeCompactJson(val);
      if (rendered) parts.push(`${key}=${rendered}`);
    }
    if (parts.length > 0) return parts.join(' ');
    return collapseWhitespace(safeCompactJson(input));
  }
  return collapseWhitespace(safeCompactJson(input));
}

/**
 * Format up to the last `maxItems` non-hidden `tool.call` events into concise,
 * unredacted same-session handoff lines (real paths, commands, and key options
 * are intentionally preserved so the fresh conversation knows the exact stall
 * context; never write these lines to `daemon.log`).
 */
export function formatRecentToolCallsForHandoff(
  events: readonly TimelineEvent[],
  options?: { maxItems?: number; maxCharsPerItem?: number },
): string[] {
  const maxItems = Math.max(0, Math.trunc(options?.maxItems ?? DEFAULT_RECENT_TOOL_CALL_MAX_ITEMS));
  const maxCharsPerItem = Math.max(16, Math.trunc(options?.maxCharsPerItem ?? DEFAULT_RECENT_TOOL_CALL_MAX_CHARS));
  if (maxItems === 0 || events.length === 0) return [];

  const toolCalls = events.filter((event) => event.type === 'tool.call' && event.hidden !== true);
  const selected = toolCalls.slice(-maxItems);
  return selected.map((event) => {
    const payload = isRecord(event.payload) ? event.payload : {};
    const name = extractToolCallName(payload);
    const inputSummary = formatToolInputSummary(extractToolCallInput(payload));
    const line = inputSummary ? `${name}: ${inputSummary}` : name;
    return clipLine(line, maxCharsPerItem);
  });
}

/**
 * Build a concise recovery note appended to watchdog-triggered AGY handoff
 * packs so the fresh session avoids repeating the same oversized media or
 * single-turn tool batch stall loop and checks live status before re-running
 * interrupted long-running commands. When `recentToolCalls` is supplied,
 * exact same-session tool calls are included verbatim (never log this note).
 */
export function buildAgyWatchdogHandoffNote(input: AgyWatchdogHandoffHintInput): string {
  const minutes = Math.max(1, Math.round(Number.isFinite(input.minutes) ? input.minutes : 1));
  const streamTimeoutCount = toNonNegativeInt(input.streamTimeoutCount);
  const retryableErrorCount = toNonNegativeInt(input.retryableErrorCount);

  const observations: string[] = [];
  if (streamTimeoutCount > 0) {
    observations.push(
      `observed ${streamTimeoutCount} upstream stream idle timeout${streamTimeoutCount === 1 ? '' : 's'}`,
    );
  }
  if (retryableErrorCount > 0) {
    observations.push(
      `observed ${retryableErrorCount} retryable API error${retryableErrorCount === 1 ? '' : 's'}`,
    );
  }
  const observationClause = observations.length > 0 ? ` (${observations.join('; ')})` : '';
  const summary = [
    `Watchdog recovery note: the previous conversation stalled and was handed off after ${minutes} minute(s) without output${observationClause}.`,
    'Do not reload large raw video/media files or repeat the same oversized single-turn tool batch in one shot (prefer contact sheets, keyframes, transcripts, <=15s slices, or smaller incremental batches), and do not blindly re-run an interrupted long-running command without checking its live status first.',
  ].join(' ');

  const recentLines = (input.recentToolCalls ?? [])
    .map((line) => clipLine(line, DEFAULT_RECENT_TOOL_CALL_MAX_CHARS))
    .filter((line) => line.length > 0)
    .slice(-DEFAULT_RECENT_TOOL_CALL_MAX_ITEMS);
  if (recentLines.length === 0) return summary;
  return [
    summary,
    'Recent tool calls immediately before the stall:',
    ...recentLines.map((line) => `- ${line}`),
  ].join('\n');
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Append a non-empty recovery note onto a handoff pack (creating a minimal
 * note-only pack when the prior pack build yielded empty/failed so preserved
 * queued-message drains still carry the recovery hint).
 */
export function appendHandoffNoteToPack(
  pack: CrossVendorHandoffPack | undefined,
  note: string | undefined,
  fallback: {
    sourceAgentType: string;
    sourceRuntimeType: 'process' | 'transport';
    cutoff: CrossVendorHandoffCutoff;
    sourceConversationKey?: string;
  },
): CrossVendorHandoffPack | undefined {
  const trimmed = note?.trim();
  if (!trimmed) return pack;
  if (!pack) {
    return {
      text: trimmed,
      sourceAgentType: fallback.sourceAgentType,
      sourceRuntimeType: fallback.sourceRuntimeType,
      ...(fallback.sourceConversationKey ? { sourceConversationKey: fallback.sourceConversationKey } : {}),
      cutoff: fallback.cutoff,
      createdAt: Date.now(),
      tokenCount: estimateTokens(trimmed),
    };
  }
  return {
    ...pack,
    text: `${pack.text}\n\n${trimmed}`,
    tokenCount: pack.tokenCount + estimateTokens(trimmed),
  };
}
