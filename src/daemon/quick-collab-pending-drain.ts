import {
  QUICK_COLLAB_API_PATH,
  QUICK_COLLAB_WS_MSG,
  type QuickCollabDeliverPayload,
  type QuickCollabMirrorReplyFrame,
  type QuickCollabMirrorReplyPayload,
} from '../../shared/quick-collab-agents.js';
import { loadDaemonCredential, type DaemonCredential } from './machine-mcp-deps.js';
import { resolveDaemonServerAuthHeaders } from './shared-machine-authority.js';

const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const DRAIN_PAGE_LIMIT = 50;
const MAX_DRAIN_PAGES = 20;

interface DrainCursor {
  afterCreatedAt: number;
  afterId: string;
}

export interface QuickCollabPendingDrainOptions {
  loadCredential?: () => Promise<DaemonCredential | null>;
  fetchImpl?: typeof fetch;
  deliverPayload: (payload: QuickCollabDeliverPayload) => Promise<string>;
  onMirrorReply: (frame: QuickCollabMirrorReplyFrame) => void;
}

/**
 * Drain offline-queued quick-collab deliveries AND unacknowledged 1-hop
 * mirrored replies for this daemon on reconnect using bounded cursor pagination
 * so failing entries never block later pages.
 */
export async function drainPendingQuickCollabMessagesFromServer(
  options: QuickCollabPendingDrainOptions,
): Promise<number> {
  const loadCred = options.loadCredential ?? loadDaemonCredential;
  const cred = await loadCred();
  if (!cred?.serverUrl || !cred?.serverId || !cred?.token) return 0;
  const fetchFn = options.fetchImpl ?? fetch;
  const baseUrl = `${cred.serverUrl.replace(/\/+$/, '')}${QUICK_COLLAB_API_PATH}/pending`;

  let delivered = 0;
  let msgCursor: DrainCursor | null = null;
  let replyCursor: DrainCursor | null = null;
  let moreMessages = true;
  let moreReplies = true;

  for (let page = 0; page < MAX_DRAIN_PAGES && (moreMessages || moreReplies); page += 1) {
    const params = new URLSearchParams();
    params.set('limit', String(DRAIN_PAGE_LIMIT));
    if (moreMessages && msgCursor) {
      params.set('afterCreatedAt', String(msgCursor.afterCreatedAt));
      params.set('afterId', msgCursor.afterId);
    }
    if (!moreMessages) {
      params.set('includeMessages', '0');
    }
    if (moreReplies && replyCursor) {
      params.set('replyAfterCreatedAt', String(replyCursor.afterCreatedAt));
      params.set('replyAfterId', replyCursor.afterId);
    }
    if (!moreReplies) {
      params.set('includeReplies', '0');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_HTTP_TIMEOUT_MS);
    let json: {
      messages?: QuickCollabDeliverPayload[];
      nextCursor?: DrainCursor | null;
      mirrorReplies?: QuickCollabMirrorReplyPayload[];
      mirrorRepliesNextCursor?: DrainCursor | null;
    } | null = null;
    try {
      const headers = await resolveDaemonServerAuthHeaders({
        serverId: cred.serverId,
        token: cred.token,
      });
      const res = await fetchFn(`${baseUrl}?${params.toString()}`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!res.ok) break;
      json = await res.json() as {
        messages?: QuickCollabDeliverPayload[];
        nextCursor?: DrainCursor | null;
        mirrorReplies?: QuickCollabMirrorReplyPayload[];
        mirrorRepliesNextCursor?: DrainCursor | null;
      };
    } catch {
      break;
    } finally {
      clearTimeout(timer);
    }

    const messages = Array.isArray(json?.messages) ? json.messages : [];
    for (const m of messages) {
      const outcome = await options.deliverPayload(m);
      if (outcome === 'delivered') delivered += 1;
    }
    const nextMsgCursor = json?.nextCursor ?? null;
    if (
      nextMsgCursor
      && typeof nextMsgCursor.afterCreatedAt === 'number'
      && typeof nextMsgCursor.afterId === 'string'
      && (
        !msgCursor
        || nextMsgCursor.afterCreatedAt !== msgCursor.afterCreatedAt
        || nextMsgCursor.afterId !== msgCursor.afterId
      )
    ) {
      msgCursor = nextMsgCursor;
      moreMessages = true;
    } else {
      moreMessages = false;
    }

    const mirrorReplies = Array.isArray(json?.mirrorReplies) ? json.mirrorReplies : [];
    for (const reply of mirrorReplies) {
      options.onMirrorReply({
        type: QUICK_COLLAB_WS_MSG.MIRROR_REPLY,
        payload: reply,
      });
    }
    const nextReplyCursor = json?.mirrorRepliesNextCursor ?? null;
    if (
      nextReplyCursor
      && typeof nextReplyCursor.afterCreatedAt === 'number'
      && typeof nextReplyCursor.afterId === 'string'
      && (
        !replyCursor
        || nextReplyCursor.afterCreatedAt !== replyCursor.afterCreatedAt
        || nextReplyCursor.afterId !== replyCursor.afterId
      )
    ) {
      replyCursor = nextReplyCursor;
      moreReplies = true;
    } else {
      moreReplies = false;
    }
  }

  return delivered;
}
