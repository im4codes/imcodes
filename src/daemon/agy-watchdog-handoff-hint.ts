import type { CrossVendorHandoffCutoff, CrossVendorHandoffPack } from '../../shared/cross-vendor-handoff.js';

export interface AgyWatchdogHandoffHintInput {
  minutes: number;
  streamTimeoutCount?: number;
  retryableErrorCount?: number;
}

function toNonNegativeInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

/**
 * Build a concise, redacted recovery note appended to watchdog-triggered AGY
 * handoff packs so the fresh session avoids repeating the same oversized media
 * or single-turn tool batch stall loop. Contains no raw error text, URLs, or IPs.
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
  return [
    `Watchdog recovery note: the previous conversation stalled and was handed off after ${minutes} minute(s) without output${observationClause}.`,
    'Do not reload large raw video/media files or repeat the same oversized single-turn tool batch in one shot; use contact sheets, sampled frames, or smaller incremental batches instead.',
  ].join(' ');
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
