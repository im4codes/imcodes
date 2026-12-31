/**
 * Pure runtime-neutral helpers shared between server and daemon office channel plugins.
 * Uses only Web Crypto (`globalThis.crypto.subtle`) — safe for Node 22, server Docker image, and web bundle.
 */

export interface MattermostApprovalContext {
  imcodesApprovalToken: string;
  optionIndex: number;
  imcodesApprovalSig: string;
}

const MM_APPROVAL_SIG_DOMAIN = 'imcodes-mm-approval-v1';

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function canonicalMattermostApprovalPayload(input: {
  botId: string;
  channelId: string;
  token: string;
  optionIndex: number;
}): string {
  return [
    MM_APPROVAL_SIG_DOMAIN,
    encodeURIComponent(input.botId),
    encodeURIComponent(input.channelId),
    encodeURIComponent(input.token),
    String(input.optionIndex),
  ].join('\n');
}

export function resolveMattermostApprovalSecret(config: Record<string, string | undefined>): string {
  const webhookSecret = (config.webhookSecret ?? '').trim();
  if (webhookSecret) return webhookSecret;
  return (config.botToken ?? '').trim();
}

export async function signMattermostApprovalContext(input: {
  secret: string;
  botId: string;
  channelId: string;
  token: string;
  optionIndex: number;
}): Promise<string> {
  const secret = input.secret.trim();
  if (!secret) throw new Error('missing_mattermost_approval_secret');
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await globalThis.crypto.subtle.sign(
    'HMAC',
    key,
    enc.encode(canonicalMattermostApprovalPayload(input)),
  );
  return bytesToHex(new Uint8Array(sig));
}

export async function verifyMattermostApprovalContext(input: {
  secret: string;
  botId: string;
  channelId: string;
  token: string;
  optionIndex: number;
  signature: string;
}): Promise<boolean> {
  const secret = input.secret.trim();
  const provided = input.signature.trim().toLowerCase();
  if (!secret || !provided || !/^[0-9a-f]{64}$/.test(provided)) return false;
  if (!input.botId || !input.channelId || !input.token) return false;
  if (!Number.isInteger(input.optionIndex) || input.optionIndex < 0) return false;
  const expected = await signMattermostApprovalContext({
    secret,
    botId: input.botId,
    channelId: input.channelId,
    token: input.token,
    optionIndex: input.optionIndex,
  });
  return constantTimeEqualHex(provided, expected);
}

export interface MatrixRelatesToInput {
  threadId?: string | null;
  replyToId?: string | null;
}

/**
 * Builds Matrix MSC3440 `m.relates_to` payload distinguishing true threads from ordinary replies.
 * - True thread (`threadId` present): emits `rel_type: 'm.thread'` with `event_id: threadId`;
 *   when `replyToId` differs from `threadId`, sets `is_falling_back: false` and `m.in_reply_to: replyToId`;
 *   otherwise sets `is_falling_back: true` and `m.in_reply_to: threadId`.
 * - Ordinary reply (`replyToId` only, no `threadId`): emits only `{ 'm.in_reply_to': { event_id: replyToId } }`.
 * - Standalone message: returns `undefined`.
 */
export function buildMatrixRelatesTo(input: MatrixRelatesToInput): Record<string, unknown> | undefined {
  const threadId = typeof input.threadId === 'string' ? input.threadId.trim() : '';
  const replyToId = typeof input.replyToId === 'string' ? input.replyToId.trim() : '';
  if (threadId) {
    if (replyToId && replyToId !== threadId) {
      return {
        rel_type: 'm.thread',
        event_id: threadId,
        is_falling_back: false,
        'm.in_reply_to': { event_id: replyToId },
      };
    }
    return {
      rel_type: 'm.thread',
      event_id: threadId,
      is_falling_back: true,
      'm.in_reply_to': { event_id: threadId },
    };
  }
  if (replyToId) {
    return {
      'm.in_reply_to': { event_id: replyToId },
    };
  }
  return undefined;
}
