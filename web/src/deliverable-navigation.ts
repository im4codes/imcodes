import type { DeliverableItem, DeliverableRecord } from '@shared/deliverables.js';

const DELIVERABLE_SOURCE_JUMP_EVENT = 'imcodes:deliverable-source-jump';
const DELIVERABLE_OPEN_REMOTE_EVENT = 'imcodes:deliverable-open-remote';
const DELIVERABLES_CHANGED_EVENT = 'imcodes:deliverables-changed';

export interface DeliverableSourceJumpRequest {
  serverId: string;
  sessionName: string;
  eventId: string;
  eventTs?: number | null;
  sourceSessionName?: string | null;
}

export interface DeliverableOpenRemoteRequest {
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

let pendingSourceJump: DeliverableSourceJumpRequest | null = null;
let pendingOpenRemote: DeliverableOpenRemoteRequest | null = null;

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

export function requestDeliverableSourceJump(request: DeliverableSourceJumpRequest): void {
  pendingSourceJump = request;
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<DeliverableSourceJumpRequest>(DELIVERABLE_SOURCE_JUMP_EVENT, {
    detail: request,
  }));
}

export function peekPendingDeliverableSourceJump(): DeliverableSourceJumpRequest | null {
  return pendingSourceJump;
}

export function clearPendingDeliverableSourceJump(eventId: string): void {
  if (pendingSourceJump?.eventId === eventId) pendingSourceJump = null;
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

export function requestDeliverableOpenRemote(request: DeliverableOpenRemoteRequest): void {
  pendingOpenRemote = request;
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<DeliverableOpenRemoteRequest>(DELIVERABLE_OPEN_REMOTE_EVENT, {
    detail: request,
  }));
}

export function consumePendingDeliverableOpenRemote(serverId: string): DeliverableOpenRemoteRequest | null {
  if (pendingOpenRemote?.serverId === serverId) {
    const req = pendingOpenRemote;
    pendingOpenRemote = null;
    return req;
  }
  return null;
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
  pendingOpenRemote = null;
}

export function formatDeliverableCountSup(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return count > 99 ? '99+' : String(Math.floor(count));
}
