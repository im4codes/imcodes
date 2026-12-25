import { ASK_QUESTION_EVENT_ID_MAX_BYTES } from '../../../shared/push-notifications.js';
import { sha256Hex } from '../security/crypto.js';

/** Deterministic bounded digest (`qevt_<32hex>`) for an oversized ask.question eventId. */
export function hashAskQuestionEventId(raw: string): string {
  return `qevt_${sha256Hex(raw).slice(0, 32)}`;
}

/**
 * Encode an original ask.question eventId for delivery without mixing it with dedup IDs.
 * Inline values up to 512 UTF-8 bytes stay exact in `questionEventId`; larger values are
 * emitted as the deterministic 37-byte `questionEventIdHash` so matching never drops them.
 */
export function encodeAskQuestionEventIdFields(raw: string | undefined): {
  questionEventId?: string;
  questionEventIdHash?: string;
} {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return {};
  if (Buffer.byteLength(trimmed, 'utf8') <= ASK_QUESTION_EVENT_ID_MAX_BYTES) {
    return { questionEventId: trimmed };
  }
  return { questionEventIdHash: hashAskQuestionEventId(trimmed) };
}
