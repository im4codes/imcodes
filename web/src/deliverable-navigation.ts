import type { DeliverableItem, DeliverableRecord, DeliverableSource } from '@shared/deliverables.js';

const DELIVERABLE_SOURCE_JUMP_EVENT = 'imcodes:deliverable-source-jump';
const DELIVERABLE_OPEN_REMOTE_EVENT = 'imcodes:deliverable-open-remote';
const DELIVERABLES_CHANGED_EVENT = 'imcodes:deliverables-changed';
const DELIVERABLE_ACTION_NOTICE_EVENT = 'imcodes:deliverable-action-notice';

const PENDING_REQUEST_TTL_MS = 30_000;

const SOURCE_JUMP_REQUEST_PREFIX = 'djump_';
let nextNavRequestSeq = 1;
function createNavRequestId(prefix: string): string {
  return `${prefix}_${Date.now()}_${nextNavRequestSeq++}`;
}

export interface DeliverableSourceJumpRequest {
  requestId: string;
  createdAt: number;
  serverId: string;
  sessionName: string;
  eventId?: string | null;
  eventTs?: number | null;
  /** Optional secondary anchor tried when primary eventId is missing or unrenderable. */
  fallbackEventId?: string | null;
  /** Timestamp strictly paired with fallbackEventId (or secondary timestamp fallback). */
  fallbackEventTs?: number | null;
  /** When true, missing exact eventIds degrade to fallback anchor and nearest visible message by timestamp. */
  allowTimestampFallback?: boolean;
  sourceSessionName?: string | null;
  deliverableId?: string;
  source?: DeliverableSource;
  recordCreatedAt?: number;
  /** When true, only ChatView consumes the anchor locate; App-level deliverable navigation skips it. */
  chatLocateOnly?: boolean;
}

export interface DeliverableSessionTarget {
  serverId: string;
  sessionName: string;
  isMainSessionRedirect: boolean;
  eventId: string | null;
  eventTs: number | null;
}

export function resolveDeliverableSessionTarget(
  rec: Pick<DeliverableRecord, 'serverId' | 'sessionName' | 'mainSessionName' | 'sourceEventId' | 'sourceEventTs'>,
): DeliverableSessionTarget | null {
  const serverId = rec.serverId?.trim() || '';
  const mainName = rec.mainSessionName?.trim() || '';
  const origName = rec.sessionName?.trim() || '';
  const sessionName = mainName || origName;
  if (!serverId || !sessionName) return null;
  const isMainSessionRedirect = Boolean(mainName && origName && mainName !== origName);
  const exactSourceMatch = Boolean(origName && origName === sessionName);
  const eventId = exactSourceMatch && typeof rec.sourceEventId === 'string' && rec.sourceEventId.trim().length > 0
    ? rec.sourceEventId.trim()
    : null;
  const eventTs = exactSourceMatch && typeof rec.sourceEventTs === 'number' && Number.isFinite(rec.sourceEventTs) && rec.sourceEventTs > 0
    ? rec.sourceEventTs
    : null;
  return { serverId, sessionName, isMainSessionRedirect, eventId, eventTs };
}

export function canOpenDeliverableSession(
  rec: Pick<DeliverableRecord, 'serverId' | 'sessionName' | 'mainSessionName'>,
): boolean {
  const serverId = rec.serverId?.trim() || '';
  const target = rec.mainSessionName?.trim() || rec.sessionName?.trim() || '';
  return Boolean(serverId && target);
}

export function canJumpToDeliverableSource(
  rec: Pick<DeliverableRecord, 'sourceEventId' | 'sourceEventTs' | 'serverId' | 'sessionName'>,
): boolean {
  const hasEventId = typeof rec.sourceEventId === 'string' && rec.sourceEventId.trim().length > 0;
  const hasEventTs = typeof rec.sourceEventTs === 'number' && Number.isFinite(rec.sourceEventTs) && rec.sourceEventTs > 0;
  return Boolean((hasEventId || hasEventTs) && rec.sessionName && rec.serverId);
}

export interface DeliverableOpenRemoteRequest {
  requestId: string;
  createdAt: number;
  serverId: string;
  item: DeliverableItem;
  deliverable: DeliverableRecord;
  mode: 'preview' | 'reveal' | 'download';
}

export interface DeliverablesChangedDetail {
  action: 'record' | 'update' | 'delete';
  deliverable?: DeliverableRecord;
  id?: string;
}

export interface DeliverableActionNoticeDetail {
  message: string;
  tone?: 'info' | 'error';
  serverId?: string | null;
  sessionName?: string | null;
}

let pendingSourceJump: DeliverableSourceJumpRequest | null = null;
let latestSourceJumpRequestId: string | null = null;
let pendingOpenRemote: DeliverableOpenRemoteRequest | null = null;

function isExpired(createdAt: number): boolean {
  return Date.now() - createdAt > PENDING_REQUEST_TTL_MS;
}

export function broadcastDeliverablesChanged(detail: DeliverablesChangedDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<DeliverablesChangedDetail>(DELIVERABLES_CHANGED_EVENT, { detail }));
}

export function subscribeDeliverablesChanged(
  listener: (detail: DeliverablesChangedDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<DeliverablesChangedDetail>).detail;
    if (detail) listener(detail);
  };
  window.addEventListener(DELIVERABLES_CHANGED_EVENT, handler);
  return () => window.removeEventListener(DELIVERABLES_CHANGED_EVENT, handler);
}

export function emitDeliverableActionNotice(detail: DeliverableActionNoticeDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<DeliverableActionNoticeDetail>(DELIVERABLE_ACTION_NOTICE_EVENT, { detail }));
}

export function subscribeDeliverableActionNotice(
  listener: (detail: DeliverableActionNoticeDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<DeliverableActionNoticeDetail>).detail;
    if (detail?.message) listener(detail);
  };
  window.addEventListener(DELIVERABLE_ACTION_NOTICE_EVENT, handler);
  return () => window.removeEventListener(DELIVERABLE_ACTION_NOTICE_EVENT, handler);
}

export function requestDeliverableSourceJump(
  request: Omit<DeliverableSourceJumpRequest, 'requestId' | 'createdAt'>,
): DeliverableSourceJumpRequest {
  const full: DeliverableSourceJumpRequest = {
    ...request,
    requestId: createNavRequestId('djump'),
    createdAt: Date.now(),
  };
  pendingSourceJump = full;
  latestSourceJumpRequestId = full.requestId;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<DeliverableSourceJumpRequest>(DELIVERABLE_SOURCE_JUMP_EVENT, {
      detail: full,
    }));
  }
  return full;
}

export function peekPendingDeliverableSourceJump(): DeliverableSourceJumpRequest | null {
  if (!pendingSourceJump) return null;
  if (isExpired(pendingSourceJump.createdAt)) {
    pendingSourceJump = null;
    return null;
  }
  return pendingSourceJump;
}

export function clearPendingDeliverableSourceJump(eventIdOrRequestId: string | null | undefined): void {
  if (!pendingSourceJump || !eventIdOrRequestId) return;
  if (
    pendingSourceJump.requestId === eventIdOrRequestId
    || (pendingSourceJump.eventId && pendingSourceJump.eventId === eventIdOrRequestId)
  ) {
    pendingSourceJump = null;
  }
}

export function isLatestDeliverableSourceJumpRequest(requestId: string | null | undefined): boolean {
  if (!requestId || !requestId.startsWith(`${SOURCE_JUMP_REQUEST_PREFIX}`)) return true;
  return latestSourceJumpRequestId === null || requestId === latestSourceJumpRequestId;
}

export function subscribeDeliverableSourceJump(
  listener: (request: DeliverableSourceJumpRequest) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<DeliverableSourceJumpRequest>).detail;
    if (detail) listener(detail);
  };
  window.addEventListener(DELIVERABLE_SOURCE_JUMP_EVENT, handler);
  return () => window.removeEventListener(DELIVERABLE_SOURCE_JUMP_EVENT, handler);
}

export function requestDeliverableOpenRemote(
  request: Omit<DeliverableOpenRemoteRequest, 'requestId' | 'createdAt'>,
): DeliverableOpenRemoteRequest {
  const full: DeliverableOpenRemoteRequest = {
    ...request,
    requestId: createNavRequestId('dopen'),
    createdAt: Date.now(),
  };
  pendingOpenRemote = full;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<DeliverableOpenRemoteRequest>(DELIVERABLE_OPEN_REMOTE_EVENT, {
      detail: full,
    }));
  }
  return full;
}

export function peekPendingDeliverableOpenRemote(): DeliverableOpenRemoteRequest | null {
  if (!pendingOpenRemote) return null;
  if (isExpired(pendingOpenRemote.createdAt)) {
    pendingOpenRemote = null;
    return null;
  }
  return pendingOpenRemote;
}

export function consumePendingDeliverableOpenRemote(
  serverId: string,
  expectedRequestId?: string,
): DeliverableOpenRemoteRequest | null {
  const req = peekPendingDeliverableOpenRemote();
  if (req && req.serverId === serverId && (!expectedRequestId || req.requestId === expectedRequestId)) {
    pendingOpenRemote = null;
    return req;
  }
  return null;
}

export function clearPendingDeliverableOpenRemote(requestId?: string): void {
  if (!requestId || pendingOpenRemote?.requestId === requestId) {
    pendingOpenRemote = null;
  }
}

export function subscribeDeliverableOpenRemote(
  listener: (request: DeliverableOpenRemoteRequest) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<DeliverableOpenRemoteRequest>).detail;
    if (detail) listener(detail);
  };
  window.addEventListener(DELIVERABLE_OPEN_REMOTE_EVENT, handler);
  return () => window.removeEventListener(DELIVERABLE_OPEN_REMOTE_EVENT, handler);
}

export function __resetDeliverableNavigationForTests(): void {
  pendingSourceJump = null;
  latestSourceJumpRequestId = null;
  pendingOpenRemote = null;
}

export function formatDeliverableCountSup(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return count > 99 ? '99+' : String(Math.floor(count));
}
