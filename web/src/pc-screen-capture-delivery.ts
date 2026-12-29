import { FS_READ_ERROR_CODES } from '@shared/fs-read-error-codes.js';
import {
  PC_SCREEN_CAPTURE_LIMITS,
  getCaptureTargetKey,
  sanitizeTargetSessions,
  type PcCaptureDeliveryAck,
  type PcCaptureDeliveryRequest,
  type PcCaptureTargetSession,
} from '@shared/pc-screen-capture.js';
import { isSubSessionName } from '@shared/session-scope.js';
import { formatLabel } from './format-label.js';
import { normalizeRelayOrigin } from './multi-relay.js';
import type { PcAppScreenCaptureBridge } from './native-platform.js';
import type { PendingSharedSessionUpload } from './services/share-receiver.js';

export const PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS = 300;
export const PC_SCREEN_CAPTURE_ACK_WAIT_TIMEOUT_MS = Math.max(
  1_000,
  PC_SCREEN_CAPTURE_LIMITS.deliveryAckTimeoutMs - 3_000,
);
const MAX_SEEN_REQUEST_IDS = 500;

export interface CaptureSessionLike {
  name: string;
  label?: string | null;
  project?: string | null;
  state?: string | null;
}

export interface CaptureSubSessionLike {
  id: string;
  sessionName: string;
  label?: string | null;
  parentSession?: string | null;
  state?: string | null;
  closedAt?: number | null;
}

export interface CaptureServerLike {
  id: string;
  name?: string | null;
  accountUserId?: string | null;
}

export interface CaptureAggregateTabLike {
  serverId: string;
  serverName?: string | null;
  sessionName: string;
  label?: string | null;
  state?: string | null;
  isSub?: boolean;
  parentSessionName?: string | null;
  isExternalRelay?: boolean;
  externalRelayUnsupported?: boolean;
  relayOrigin?: string | null;
  accountUserId?: string | null;
  serverMissing?: boolean;
  sessionMissing?: boolean;
}

export interface CaptureDirectoryEntryLike {
  serverId: string;
  serverName?: string | null;
  sessionName: string;
  label?: string | null;
  state?: string | null;
  isSub?: boolean;
  parentSessionName?: string | null;
  relayOrigin?: string | null;
  accountUserId?: string | null;
}

export interface BuildCaptureTargetsInput {
  authenticated: boolean;
  selectedServerId: string | null;
  selectedServerName: string | null;
  /** Bound account scope for the currently selected primary server. */
  selectedAccountUserId: string | null;
  /** Signed-in primary auth user ID (fallback only when no explicit server scope exists). */
  authUserId: string | null;
  relayOrigin: string | null;
  manualDashboard: boolean;
  activeSession: string | null;
  focusedSubId: string | null;
  openSubIds: ReadonlySet<string>;
  sessions: readonly CaptureSessionLike[];
  subSessions: readonly CaptureSubSessionLike[];
  aggregateTabs?: readonly CaptureAggregateTabLike[];
  directoryEntries?: readonly CaptureDirectoryEntryLike[];
}

export interface CaptureSharedEntryLike {
  status?: string | null;
  role?: string | null;
  serverId: string;
  serverName?: string | null;
  accountUserId?: string | null;
  sessionState?: string | null;
  parentSessionName?: string | null;
  targetLabel?: string | null;
  target: {
    kind: string;
    sessionName?: string;
    subSessionId?: string;
  };
}

export interface CaptureDeliveryScope {
  authenticated: boolean;
  selectedServerId: string | null;
  /** Effective bound account scope of the currently active primary server. */
  selectedAccountUserId: string | null;
  /** Signed-in primary auth user ID. */
  authUserId: string | null;
  relayOrigin: string | null;
  servers: readonly CaptureServerLike[];
  /** Authorized shared entries (primary + companion accounts) allowed for delivery. */
  sharedEntries?: readonly CaptureSharedEntryLike[];
  /** Known external-relay origins from active/aggregate tabs allowed for delivery. */
  knownTargets?: readonly PcCaptureTargetSession[];
}

export function isWritableCaptureSharedEntry<T extends CaptureSharedEntryLike>(
  entry: T | null | undefined,
): entry is T {
  if (!entry || entry.status !== 'active' || entry.role !== 'participant') return false;
  return entry.target?.kind === 'main' || entry.target?.kind === 'subsession';
}

export function resolveSharedEntryEffectiveAccountUserId(
  entry: Pick<CaptureSharedEntryLike, 'accountUserId'>,
  authUserId: string | null | undefined,
): string | null {
  return normalizeCaptureOptionalString(entry.accountUserId)
    ?? normalizeCaptureOptionalString(authUserId);
}

/**
 * Single authoritative lookup for active, writable shared capture targets.
 * Primary `/api/shares` entries omit `accountUserId` and inherit `authUserId`;
 * companion-account entries carry their explicit `accountUserId`.
 */
export function resolveMatchingAuthorizedSharedEntry<T extends CaptureSharedEntryLike>(
  sharedEntries: readonly T[] | null | undefined,
  target: {
    serverId: string | null | undefined;
    sessionName: string | null | undefined;
    isSub?: boolean;
    subSessionId?: string | null;
    accountUserId?: string | null;
  },
  authUserId: string | null | undefined,
): T | undefined {
  if (!Array.isArray(sharedEntries)) return undefined;
  const targetServerId = normalizeCaptureOptionalString(target.serverId);
  const targetSessionName = normalizeCaptureOptionalString(target.sessionName);
  if (!targetServerId || !targetSessionName) return undefined;
  const isSub = target.isSub === true || isSubSessionName(targetSessionName);
  const targetSubId = normalizeCaptureOptionalString(target.subSessionId);
  const hasAccountFilter = target.accountUserId !== undefined;
  const expectedAccount = hasAccountFilter
    ? normalizeCaptureOptionalString(target.accountUserId)
    : null;
  for (const entry of sharedEntries) {
    if (!isWritableCaptureSharedEntry(entry)) continue;
    if (entry.serverId !== targetServerId) continue;
    const sessionMatches = isSub
      ? (entry.target.kind === 'subsession' && (
          `deck_sub_${entry.target.subSessionId}` === targetSessionName
          || Boolean(targetSubId && entry.target.subSessionId === targetSubId)
        ))
      : (entry.target.kind === 'main' && entry.target.sessionName === targetSessionName);
    if (!sessionMatches) continue;
    const entryAccount = resolveSharedEntryEffectiveAccountUserId(entry, authUserId);
    if (hasAccountFilter && entryAccount !== expectedAccount) continue;
    return entry;
  }
  return undefined;
}

export function normalizeCaptureOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function normalizeCaptureRelayOrigin(value: string | null | undefined): string | null {
  const cleaned = normalizeCaptureOptionalString(value);
  if (!cleaned) return null;
  return normalizeRelayOrigin(cleaned) ?? cleaned;
}

function formatSessionLabel(rawLabel: string | null | undefined, fallbackName: string): string {
  const trimmed = normalizeCaptureOptionalString(rawLabel);
  if (trimmed) return formatLabel(trimmed);
  return formatLabel(fallbackName) || fallbackName;
}

function sanitizeCaptureFileName(rawName: string | undefined, fallback: string): string {
  const trimmed = normalizeCaptureOptionalString(rawName);
  if (!trimmed) return fallback;
  return trimmed.replace(/[\\/\u0000-\u001f\u007f]+/g, '_').slice(0, 180) || fallback;
}

/** Resolve the authoritative account scope for a primary-relay server. */
export function resolvePrimaryServerAccountUserId(
  server: CaptureServerLike | undefined,
  authUserId: string | null,
  explicitSelectedAccountUserId?: string | null,
): string | null {
  const explicit = normalizeCaptureOptionalString(explicitSelectedAccountUserId);
  if (explicit) return explicit;
  const serverAccount = normalizeCaptureOptionalString(server?.accountUserId);
  if (serverAccount) return serverAccount;
  return normalizeCaptureOptionalString(authUserId);
}

/**
 * Build the sanitized target-session list with the active target guaranteed
 * to survive `PC_SCREEN_CAPTURE_LIMITS.maxSessions` truncation.
 */
export function buildPcCaptureTargetSessions(input: BuildCaptureTargetsInput): PcCaptureTargetSession[] {
  if (!input.authenticated) return [];
  const currentRelay = normalizeCaptureRelayOrigin(input.relayOrigin);
  const currentAccount = currentRelay
    ? null
    : (normalizeCaptureOptionalString(input.selectedAccountUserId) ?? normalizeCaptureOptionalString(input.authUserId));
  const serverId = normalizeCaptureOptionalString(input.selectedServerId);
  const serverName = normalizeCaptureOptionalString(input.selectedServerName) ?? serverId ?? '';
  const focusedSubOpen = Boolean(input.focusedSubId && input.openSubIds.has(input.focusedSubId));
  const activeEntries: PcCaptureTargetSession[] = [];
  const secondaryEntries: PcCaptureTargetSession[] = [];

  const pushEntry = (entry: PcCaptureTargetSession) => {
    if (entry.isActive) activeEntries.push(entry);
    else secondaryEntries.push(entry);
  };

  if (serverId) {
    for (const session of input.sessions) {
      if (!session?.name || isSubSessionName(session.name)) continue;
      pushEntry({
        serverId,
        serverName,
        sessionName: session.name,
        label: formatSessionLabel(session.label, session.name),
        isSub: false,
        isActive: !input.manualDashboard && !focusedSubOpen && session.name === input.activeSession,
        state: normalizeCaptureOptionalString(session.state) ?? 'unknown',
        relayOrigin: currentRelay,
        accountUserId: currentAccount,
      });
    }

    const sortedSubs = [...input.subSessions]
      .filter((sub) => Boolean(sub?.sessionName) && !sub.closedAt)
      .sort((a, b) => Number(input.openSubIds.has(b.id)) - Number(input.openSubIds.has(a.id)));

    for (const sub of sortedSubs) {
      pushEntry({
        serverId,
        serverName,
        sessionName: sub.sessionName,
        label: formatSessionLabel(sub.label, sub.sessionName),
        isSub: true,
        isActive: !input.manualDashboard && focusedSubOpen && input.focusedSubId === sub.id,
        state: normalizeCaptureOptionalString(sub.state) ?? 'unknown',
        parentSessionName: normalizeCaptureOptionalString(sub.parentSession),
        relayOrigin: currentRelay,
        accountUserId: currentAccount,
      });
    }
  }

  if (Array.isArray(input.aggregateTabs)) {
    for (const tab of input.aggregateTabs) {
      if (!tab?.serverId || !tab.sessionName || tab.serverMissing || tab.sessionMissing) continue;
      if (tab.externalRelayUnsupported) continue;
      const tabRelay = tab.isExternalRelay ? normalizeCaptureRelayOrigin(tab.relayOrigin) : null;
      const tabAccount = tabRelay
        ? null
        : (normalizeCaptureOptionalString(tab.accountUserId) ?? normalizeCaptureOptionalString(input.authUserId));
      pushEntry({
        serverId: tab.serverId,
        serverName: normalizeCaptureOptionalString(tab.serverName) ?? tab.serverId,
        sessionName: tab.sessionName,
        label: formatSessionLabel(tab.label, tab.sessionName),
        isSub: tab.isSub === true || isSubSessionName(tab.sessionName),
        isActive: false,
        state: normalizeCaptureOptionalString(tab.state) ?? 'unknown',
        parentSessionName: normalizeCaptureOptionalString(tab.parentSessionName),
        relayOrigin: tabRelay,
        accountUserId: tabAccount,
      });
    }
  }

  if (Array.isArray(input.directoryEntries)) {
    for (const item of input.directoryEntries) {
      if (!item?.serverId || !item.sessionName) continue;
      const itemRelay = normalizeCaptureRelayOrigin(item.relayOrigin);
      const itemAccount = itemRelay
        ? null
        : (normalizeCaptureOptionalString(item.accountUserId) ?? normalizeCaptureOptionalString(input.authUserId));
      pushEntry({
        serverId: item.serverId,
        serverName: normalizeCaptureOptionalString(item.serverName) ?? item.serverId,
        sessionName: item.sessionName,
        label: formatSessionLabel(item.label, item.sessionName),
        isSub: item.isSub === true || isSubSessionName(item.sessionName),
        isActive: false,
        state: normalizeCaptureOptionalString(item.state) ?? 'unknown',
        parentSessionName: normalizeCaptureOptionalString(item.parentSessionName),
        relayOrigin: itemRelay,
        accountUserId: itemAccount,
      });
    }
  }

  // Deduplicate with active entries placed FIRST before sanitizeTargetSessions applies maxSessions cap.
  return sanitizeTargetSessions([...activeEntries, ...secondaryEntries]);
}

export function computeCaptureTargetsFingerprint(sessions: readonly PcCaptureTargetSession[]): string {
  if (sessions.length === 0) return '';
  let out = '';
  for (let i = 0; i < sessions.length; i += 1) {
    const s = sessions[i]!;
    if (i > 0) out += '\n';
    out += `${getCaptureTargetKey(s)}|${s.serverName}|${s.label}|${s.state}|${s.isActive ? '1' : '0'}|${s.parentSessionName ?? ''}`;
  }
  return out;
}

export function computeActiveCaptureIdentity(sessions: readonly PcCaptureTargetSession[]): string {
  const active = sessions.find((item) => item.isActive);
  return active ? getCaptureTargetKey(active) : '';
}

export function decodeBase64ToBytes(
  rawBase64: string,
  maxBytes: number,
): { ok: true; bytes: Uint8Array } | { ok: false; error: string } {
  if (typeof rawBase64 !== 'string') return { ok: false, error: 'invalid_base64' };
  const strippedPrefix = rawBase64.replace(/^data:[^;]+;base64,/i, '');
  const clean = strippedPrefix.replace(/\s+/g, '');
  if (!clean) return { ok: false, error: 'empty_payload' };
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    return { ok: false, error: 'invalid_base64' };
  }
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const estimatedBytes = Math.floor((clean.length * 3) / 4) - padding;
  if (estimatedBytes <= 0) return { ok: false, error: 'empty_payload' };
  if (estimatedBytes > maxBytes) return { ok: false, error: FS_READ_ERROR_CODES.FILE_TOO_LARGE };
  try {
    const binary = atob(clean);
    if (binary.length > maxBytes) return { ok: false, error: FS_READ_ERROR_CODES.FILE_TOO_LARGE };
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { ok: true, bytes };
  } catch {
    return { ok: false, error: 'invalid_base64' };
  }
}

export function buildCaptureDeliveryFile(
  req: PcCaptureDeliveryRequest,
): { ok: true; file: File } | { ok: false; error: string } {
  if (req.kind !== 'image' && req.kind !== 'video') {
    return { ok: false, error: 'unsupported_kind' };
  }
  const maxBytes = req.kind === 'image'
    ? PC_SCREEN_CAPTURE_LIMITS.maxImageBytes
    : PC_SCREEN_CAPTURE_LIMITS.maxVideoBytes;
  const defaultMime = req.kind === 'image' ? 'image/png' : 'video/mp4';
  const defaultName = req.kind === 'image' ? 'screenshot.png' : 'recording.mp4';
  const decoded = decodeBase64ToBytes(req.bytesBase64 ?? '', maxBytes);
  if (!decoded.ok) return decoded;
  const mimeType = normalizeCaptureOptionalString(req.mimeType) ?? defaultMime;
  const fileName = sanitizeCaptureFileName(req.fileName, defaultName);
  const buffer = decoded.bytes.buffer.slice(
    decoded.bytes.byteOffset,
    decoded.bytes.byteOffset + decoded.bytes.byteLength,
  ) as ArrayBuffer;
  return { ok: true, file: new File([buffer], fileName, { type: mimeType }) };
}

/**
 * Stream a validated native video capture file over the requestId-scoped IPC channel.
 * Never accepts or exposes arbitrary local filesystem paths to the renderer.
 */
export async function readCaptureDeliveryVideoFile(
  bridge: PcAppScreenCaptureBridge,
  req: PcCaptureDeliveryRequest,
  signal: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
): Promise<{ ok: true; file: File } | { ok: false; error: string }> {
  if (typeof bridge.readDeliveryFile !== 'function') {
    return { ok: false, error: 'video_reader_unavailable' };
  }
  const maxBytes = PC_SCREEN_CAPTURE_LIMITS.maxVideoBytes;
  const chunkLen = PC_SCREEN_CAPTURE_LIMITS.maxDeliveryChunkBytes;
  const chunks: ArrayBuffer[] = [];
  let offset = 0;
  let totalBytes = 0;
  let expectedTotal: number | null = null;

  while (true) {
    if (signal.aborted) return { ok: false, error: 'delivery_aborted' };
    let res;
    try {
      res = await bridge.readDeliveryFile({ requestId: req.requestId, offset, length: chunkLen });
    } catch {
      return { ok: false, error: 'read_failed' };
    }
    if (signal.aborted) return { ok: false, error: 'delivery_aborted' };
    if (!res || !res.ok) {
      return { ok: false, error: res?.error || 'read_failed' };
    }
    if (!(res.data instanceof Uint8Array)) {
      return { ok: false, error: 'invalid_video_chunk' };
    }
    if (expectedTotal === null) {
      if (!Number.isFinite(res.totalBytes) || res.totalBytes <= 0) {
        return { ok: false, error: 'empty_payload' };
      }
      if (res.totalBytes > maxBytes) {
        return { ok: false, error: FS_READ_ERROR_CODES.FILE_TOO_LARGE };
      }
      expectedTotal = res.totalBytes;
    }
    totalBytes += res.data.byteLength;
    if (totalBytes > maxBytes) {
      return { ok: false, error: FS_READ_ERROR_CODES.FILE_TOO_LARGE };
    }
    if (res.data.byteLength > 0) {
      const copy = new ArrayBuffer(res.data.byteLength);
      new Uint8Array(copy).set(res.data);
      chunks.push(copy);
    }
    offset += res.data.byteLength;
    onProgress?.(offset, expectedTotal ?? offset);
    if (res.eof || (res.data.byteLength === 0)) break;
    if (expectedTotal !== null && offset >= expectedTotal) break;
  }

  if (totalBytes <= 0) return { ok: false, error: 'empty_payload' };
  const mimeType = normalizeCaptureOptionalString(req.mimeType) ?? 'video/mp4';
  const fileName = sanitizeCaptureFileName(req.fileName, 'recording.mp4');
  return { ok: true, file: new File(chunks, fileName, { type: mimeType }) };
}

export function validateCaptureDeliveryScope(
  req: PcCaptureDeliveryRequest,
  scope: CaptureDeliveryScope,
): { ok: true } | { ok: false; error: string } {
  if (!scope.authenticated) return { ok: false, error: 'unauthenticated' };
  const targetServerId = normalizeCaptureOptionalString(req.target?.serverId);
  const targetSessionName = normalizeCaptureOptionalString(req.target?.sessionName);
  if (!targetServerId || !targetSessionName) {
    return { ok: false, error: 'invalid_target' };
  }

  const targetRelay = normalizeCaptureRelayOrigin(req.target.relayOrigin);
  const currentRelay = normalizeCaptureRelayOrigin(scope.relayOrigin);
  const targetKey = getCaptureTargetKey(req.target);
  const matchedKnown = scope.knownTargets?.find((entry) => getCaptureTargetKey(entry) === targetKey);

  // External-relay deliveries require an exact relay match either against the active
  // relay scope or an authorized known aggregate target.
  if (targetRelay) {
    const relayMatchesCurrent = targetRelay === currentRelay;
    const relayMatchesKnown = Boolean(matchedKnown && normalizeCaptureRelayOrigin(matchedKnown.relayOrigin) === targetRelay);
    if (!relayMatchesCurrent && !relayMatchesKnown) {
      return { ok: false, error: 'relay_origin_mismatch' };
    }
    return { ok: true };
  }

  // Primary-relay deliveries require a present accountUserId matching the bound account.
  const targetAccount = normalizeCaptureOptionalString(req.target.accountUserId);
  if (!targetAccount) {
    return { ok: false, error: 'account_mismatch' };
  }

  const matchedSharedEntry = resolveMatchingAuthorizedSharedEntry(
    scope.sharedEntries,
    {
      serverId: targetServerId,
      sessionName: targetSessionName,
      isSub: req.target.isSub,
      accountUserId: targetAccount,
    },
    scope.authUserId,
  );
  if (matchedSharedEntry) {
    return { ok: true };
  }

  const matchedServer = scope.servers.find((srv) => srv.id === targetServerId);
  const isCurrentServer = targetServerId === scope.selectedServerId && !currentRelay;
  if (!isCurrentServer && !matchedServer && !matchedKnown) {
    return { ok: false, error: 'target_server_not_found' };
  }
  if (!isCurrentServer && !matchedServer) {
    return { ok: false, error: 'account_mismatch' };
  }

  const expectedAccount = isCurrentServer
    ? resolvePrimaryServerAccountUserId(matchedServer, scope.authUserId, scope.selectedAccountUserId)
    : resolvePrimaryServerAccountUserId(matchedServer, scope.authUserId, null);

  if (!expectedAccount || targetAccount !== expectedAccount) {
    return { ok: false, error: 'account_mismatch' };
  }

  return { ok: true };
}

export interface CaptureWindowTarget {
  serverId: string | null | undefined;
  sessionName: string;
  subSessionId?: string | null;
  isSub: boolean;
  relayOrigin?: string | null;
  accountUserId?: string | null;
}

/**
 * Strictly verify that a queued upload belongs to a specific main/sub window,
 * including `isSub`, `relayOrigin`, and `accountUserId` scope isolation.
 */
export function matchesPendingCaptureTarget(
  upload: PendingSharedSessionUpload | null | undefined,
  windowTarget: CaptureWindowTarget,
): boolean {
  if (!upload || upload.isTerminal?.()) return false;
  if (!windowTarget.serverId || upload.serverId !== windowTarget.serverId) return false;
  const uploadIsSub = upload.isSub === true;
  if (uploadIsSub !== windowTarget.isSub) return false;
  const sessionMatches = upload.sessionName === windowTarget.sessionName
    || (uploadIsSub && Boolean(upload.subSessionId && windowTarget.subSessionId && upload.subSessionId === windowTarget.subSessionId));
  if (!sessionMatches) return false;

  if (upload.relayOrigin !== undefined) {
    if (normalizeCaptureRelayOrigin(upload.relayOrigin) !== normalizeCaptureRelayOrigin(windowTarget.relayOrigin)) {
      return false;
    }
  }
  if (upload.accountUserId !== undefined) {
    const uploadAcct = normalizeCaptureOptionalString(upload.accountUserId);
    const windowAcct = normalizeCaptureRelayOrigin(windowTarget.relayOrigin)
      ? null
      : normalizeCaptureOptionalString(windowTarget.accountUserId);
    if (uploadAcct !== windowAcct) return false;
  }
  return true;
}

export interface CaptureRouteDecision {
  action: 'noop' | 'switch_aggregate' | 'switch_shared_entry' | 'switch_owned_server' | 'select_main' | 'open_sub' | 'wait_sub' | 'abort_scope';
  serverId?: string;
  sessionName?: string;
  subId?: string;
}

export function isCaptureSharedTargetCovered(params: {
  upload: PendingSharedSessionUpload;
  selectedShareTarget: { kind: string; sessionName?: string; subSessionId?: string } | null | undefined;
  /** Effective role of the currently open share connection (`'participant'` vs `'viewer'`). */
  activeCoverageRole?: string | null;
  /** Authorized sub-session IDs returned by the active share scope (`/api/shares/open`). */
  authorizedScopedSubIds?: ReadonlySet<string>;
  subSessions: readonly CaptureSubSessionLike[];
}): boolean {
  const { upload, selectedShareTarget, activeCoverageRole, authorizedScopedSubIds, subSessions } = params;
  if (!selectedShareTarget) return true;
  // A writable share capture requires write privilege (`participant`) on the active connection.
  if (activeCoverageRole !== 'participant') return false;
  if (upload.isSub) {
    if (selectedShareTarget.kind === 'subsession' && (
      `deck_sub_${selectedShareTarget.subSessionId}` === upload.sessionName
      || Boolean(upload.subSessionId && selectedShareTarget.subSessionId === upload.subSessionId)
    )) {
      return true;
    }
    const matchedSub = subSessions.find((item) => (
      item.sessionName === upload.sessionName
      || Boolean(upload.subSessionId && item.id === upload.subSessionId)
    ));
    if (!matchedSub) return false;
    if (authorizedScopedSubIds !== undefined) {
      return authorizedScopedSubIds.has(matchedSub.id);
    }
    return true;
  }
  return selectedShareTarget.kind === 'main'
    && selectedShareTarget.sessionName === upload.sessionName;
}

export function resolvePendingSharedUploadRoute(params: {
  upload: PendingSharedSessionUpload;
  selectedServerId: string | null;
  selectedAccountUserId: string | null;
  authUserId: string | null;
  activeRelayOrigin: string | null;
  activeSession: string | null;
  aggregateViewActive: boolean;
  showTaskMode: boolean;
  focusedSubId: string | null;
  openSubIds: ReadonlySet<string>;
  subSessions: readonly CaptureSubSessionLike[];
  servers: readonly CaptureServerLike[];
  hasMatchingAggregateTab: boolean;
  hasMatchingSharedEntry?: boolean;
  /** False when the active shared scope (same server/account) does not cover this target share. */
  currentSharedTargetCovered?: boolean;
}): CaptureRouteDecision {
  const { upload } = params;
  if (upload.isTerminal?.()) return { action: 'abort_scope' };

  const uploadRelay = normalizeCaptureRelayOrigin(upload.relayOrigin);
  const currentRelay = normalizeCaptureRelayOrigin(params.activeRelayOrigin);
  const uploadAcct = uploadRelay ? null : normalizeCaptureOptionalString(upload.accountUserId);
  const matchedServer = params.servers.find((s) => s.id === upload.serverId);
  const expectedAcct = uploadRelay
    ? null
    : resolvePrimaryServerAccountUserId(
        matchedServer,
        params.authUserId,
        upload.serverId === params.selectedServerId ? params.selectedAccountUserId : null,
      );

  // Active writable shared entries carry their own authorized account scope (companion
  // account or primary authUserId when raw /api/shares omits accountUserId).
  if (!uploadRelay && upload.accountUserId !== undefined && !params.hasMatchingSharedEntry && uploadAcct !== expectedAcct) {
    return { action: 'abort_scope' };
  }

  // External-relay captures must route via aggregate tab switcher, never owned handleSelectServer.
  if (uploadRelay) {
    if (upload.serverId !== params.selectedServerId || uploadRelay !== currentRelay || params.showTaskMode) {
      return params.hasMatchingAggregateTab
        ? { action: 'switch_aggregate', serverId: upload.serverId, sessionName: upload.sessionName }
        : { action: 'abort_scope' };
    }
  } else if (
    upload.serverId !== params.selectedServerId
    || currentRelay !== null
    || params.aggregateViewActive
    || params.showTaskMode
    || (
      upload.accountUserId !== undefined
      && normalizeCaptureOptionalString(
        upload.serverId === params.selectedServerId ? (params.selectedAccountUserId ?? params.authUserId) : null,
      ) !== uploadAcct
    )
  ) {
    if (params.hasMatchingSharedEntry) {
      return {
        action: 'switch_shared_entry',
        serverId: upload.serverId,
        sessionName: upload.sessionName,
      };
    }
    return {
      action: 'switch_owned_server',
      serverId: upload.serverId,
      sessionName: upload.isSub ? (upload.parentSessionName ?? undefined) : upload.sessionName,
    };
  }

  // Same server & account, but active shared scope only covers a different independent share.
  if (!uploadRelay && params.hasMatchingSharedEntry && params.currentSharedTargetCovered === false) {
    return {
      action: 'switch_shared_entry',
      serverId: upload.serverId,
      sessionName: upload.sessionName,
    };
  }

  if (upload.isSub) {
    const sub = params.subSessions.find((item) => (
      item.sessionName === upload.sessionName
      || (upload.subSessionId && item.id === upload.subSessionId)
    ));
    if (!sub) return { action: 'wait_sub' };
    if (sub.parentSession && sub.parentSession !== params.activeSession) {
      return { action: 'select_main', sessionName: sub.parentSession };
    }
    if (!params.openSubIds.has(sub.id) || params.focusedSubId !== sub.id) {
      return { action: 'open_sub', subId: sub.id };
    }
    return { action: 'noop' };
  }

  if (upload.sessionName !== params.activeSession) {
    return { action: 'select_main', sessionName: upload.sessionName };
  }
  return { action: 'noop' };
}

export function executePendingCaptureRoute<TAggTab, TSharedEntry>(params: {
  upload: PendingSharedSessionUpload;
  launchKey: string;
  hasPendingSharedModal: boolean;
  currentLaunchKey: string | null;
  setLaunchKey: (key: string) => void;
  selectedServerId: string | null;
  selectedAccountUserId: string | null;
  authUserId: string | null;
  activeRelayOrigin: string | null;
  activeSession: string | null;
  aggregateViewActive: boolean;
  showTaskMode: boolean;
  focusedSubId: string | null;
  openSubIds: ReadonlySet<string>;
  subSessions: readonly CaptureSubSessionLike[];
  servers: readonly CaptureServerLike[];
  matchingAggTab: TAggTab | undefined;
  matchingSharedEntry: TSharedEntry | undefined;
  currentSharedTargetCovered?: boolean;
  hideTaskMode: () => void;
  onSelectAggregateTab: (tab: TAggTab) => void;
  onOpenSharedEntry: (entry: TSharedEntry) => void;
  onSelectOwnedServer: (serverId: string, serverName: string | undefined, targetSessionName?: string) => void;
  onSelectMainTab: (sessionName: string) => void;
  onOpenSubSession: (subId: string) => void;
  onAbortUpload: (upload: PendingSharedSessionUpload) => void;
}): CaptureRouteDecision {
  const decision = resolvePendingSharedUploadRoute({
    upload: params.upload,
    selectedServerId: params.selectedServerId,
    selectedAccountUserId: params.selectedAccountUserId,
    authUserId: params.authUserId,
    activeRelayOrigin: params.activeRelayOrigin,
    activeSession: params.activeSession,
    aggregateViewActive: params.aggregateViewActive,
    showTaskMode: params.showTaskMode,
    focusedSubId: params.focusedSubId,
    openSubIds: params.openSubIds,
    subSessions: params.subSessions,
    servers: params.servers,
    hasMatchingAggregateTab: Boolean(params.matchingAggTab),
    hasMatchingSharedEntry: Boolean(params.matchingSharedEntry),
    currentSharedTargetCovered: params.currentSharedTargetCovered,
  });
  if (decision.action === 'abort_scope') {
    params.onAbortUpload(params.upload);
    return decision;
  }
  if (decision.action === 'switch_aggregate' && params.matchingAggTab) {
    if (params.hasPendingSharedModal || params.currentLaunchKey === params.launchKey) return decision;
    if (params.showTaskMode) params.hideTaskMode();
    params.setLaunchKey(params.launchKey);
    params.onSelectAggregateTab(params.matchingAggTab);
    return decision;
  }
  if (decision.action === 'switch_shared_entry' && params.matchingSharedEntry) {
    if (params.hasPendingSharedModal || params.currentLaunchKey === params.launchKey) return decision;
    if (params.showTaskMode) params.hideTaskMode();
    params.setLaunchKey(params.launchKey);
    params.onOpenSharedEntry(params.matchingSharedEntry);
    return decision;
  }
  if (decision.action === 'switch_owned_server' && decision.serverId) {
    if (params.hasPendingSharedModal) return decision;
    if (params.showTaskMode) params.hideTaskMode();
    const serverName = params.servers.find((s) => s.id === decision.serverId)?.name ?? undefined;
    params.onSelectOwnedServer(decision.serverId, serverName, decision.sessionName);
    return decision;
  }
  if (decision.action === 'select_main' && decision.sessionName) {
    if (params.hasPendingSharedModal) return decision;
    params.onSelectMainTab(decision.sessionName);
    return decision;
  }
  if (decision.action === 'open_sub' && decision.subId) {
    params.onOpenSubSession(decision.subId);
    return decision;
  }
  return decision;
}

export interface PcCaptureDeliveryCoordinatorDeps {
  bridge: PcAppScreenCaptureBridge;
  getScope: () => CaptureDeliveryScope;
  getSubSessions: () => readonly CaptureSubSessionLike[];
  onEnqueueUpload: (upload: PendingSharedSessionUpload) => void;
  onRemoveUpload: (uploadId: string) => void;
  onFocusSubSession?: (subId: string) => void;
  ackTimeoutMs?: number;
  progressTimeoutMs?: number;
  maxUploadMs?: number;
}

interface ActiveDeliveryEntry {
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  startedAt: number;
  uploadId: string;
  progressTimeoutMs: number;
  maxUploadMs: number;
  lastProgressIpcAt: number;
}

// Module-scoped bounded dedupe survives bridge effect remounts so replayed requestIds
// cannot re-enqueue after a remount.
const GLOBAL_SEEN_REQUEST_IDS = new Map<string, 'pending' | 'terminal'>();

export function __resetCaptureSeenRequestIdsForTests(): void {
  GLOBAL_SEEN_REQUEST_IDS.clear();
}

export function createPcCaptureDeliveryCoordinator(deps: PcCaptureDeliveryCoordinatorDeps) {
  const active = new Map<string, ActiveDeliveryEntry>();

  const rememberRequest = (id: string, state: 'pending' | 'terminal') => {
    if (GLOBAL_SEEN_REQUEST_IDS.size >= MAX_SEEN_REQUEST_IDS && !GLOBAL_SEEN_REQUEST_IDS.has(id)) {
      const oldest = GLOBAL_SEEN_REQUEST_IDS.keys().next().value;
      if (oldest !== undefined) GLOBAL_SEEN_REQUEST_IDS.delete(oldest);
    }
    GLOBAL_SEEN_REQUEST_IDS.set(id, state);
  };

  const sendAckRaw = (requestId: string, ack: Omit<PcCaptureDeliveryAck, 'requestId'>) => {
    try {
      void deps.bridge.ackDelivery?.({ requestId, ...ack });
    } catch {
      // Ignore transient IPC errors.
    }
  };

  const armSlidingTimeout = (requestId: string, entry: ActiveDeliveryEntry, durationMs: number) => {
    clearTimeout(entry.timer);
    const remainingHardCap = entry.maxUploadMs - (Date.now() - entry.startedAt);
    if (remainingHardCap <= 0) {
      settle(requestId, { ok: false, error: 'delivery_timeout' });
      return;
    }
    const waitMs = Math.min(durationMs, remainingHardCap);
    entry.timer = setTimeout(() => {
      settle(requestId, { ok: false, error: 'delivery_timeout' });
    }, waitMs);
  };

  const reportProgress = (
    requestId: string,
    phase: 'reading' | 'uploading' | 'sending' = 'uploading',
    loaded?: number,
    total?: number,
  ) => {
    const entry = active.get(requestId);
    if (!entry || entry.controller.signal.aborted || GLOBAL_SEEN_REQUEST_IDS.get(requestId) === 'terminal') {
      return;
    }
    armSlidingTimeout(requestId, entry, entry.progressTimeoutMs);
    const now = Date.now();
    if (now - entry.lastProgressIpcAt >= 500 || (loaded !== undefined && total !== undefined && loaded >= total)) {
      entry.lastProgressIpcAt = now;
      try {
        void deps.bridge.reportDeliveryProgress?.({ requestId, phase, loaded, total });
      } catch {
        // Ignore transient IPC errors.
      }
    }
  };

  const settle = (requestId: string, ack: Omit<PcCaptureDeliveryAck, 'requestId'>) => {
    if (!requestId) return;
    if (GLOBAL_SEEN_REQUEST_IDS.get(requestId) === 'terminal') return;
    rememberRequest(requestId, 'terminal');
    const entry = active.get(requestId);
    if (entry) {
      active.delete(requestId);
      clearTimeout(entry.timer);
      if (!ack.ok) {
        entry.controller.abort();
        deps.onRemoveUpload(entry.uploadId);
      }
    }
    sendAckRaw(requestId, ack);
  };

  const handleDeliver = async (req: PcCaptureDeliveryRequest): Promise<void> => {
    const requestId = typeof req?.requestId === 'string' ? req.requestId.trim() : '';
    if (!requestId) return;
    // Duplicate delivery event for a pending or already-settled requestId: never re-enqueue.
    if (GLOBAL_SEEN_REQUEST_IDS.has(requestId)) return;

    const scope = deps.getScope();
    const scopeCheck = validateCaptureDeliveryScope(req, scope);
    if (!scopeCheck.ok) {
      rememberRequest(requestId, 'terminal');
      sendAckRaw(requestId, { ok: false, error: scopeCheck.error });
      return;
    }

    const uploadId = `pc-capture:${requestId}`;
    const controller = new AbortController();
    const isFileTransfer = req.kind === 'video' || req.kind === 'image';
    const progressTimeoutMs = deps.progressTimeoutMs ?? PC_SCREEN_CAPTURE_LIMITS.deliveryProgressTimeoutMs;
    const maxUploadMs = deps.maxUploadMs ?? PC_SCREEN_CAPTURE_LIMITS.deliveryMaxUploadMs;
    const initialTimeoutMs = req.kind === 'video'
      ? progressTimeoutMs
      : (deps.ackTimeoutMs ?? PC_SCREEN_CAPTURE_ACK_WAIT_TIMEOUT_MS);
    const timer = setTimeout(() => {
      settle(requestId, { ok: false, error: 'delivery_timeout' });
    }, isFileTransfer ? Math.min(initialTimeoutMs, maxUploadMs) : initialTimeoutMs);

    rememberRequest(requestId, 'pending');
    active.set(requestId, {
      controller,
      timer,
      startedAt: Date.now(),
      uploadId,
      progressTimeoutMs,
      maxUploadMs,
      lastProgressIpcAt: 0,
    });

    const files: File[] = [];
    let text: string | undefined;
    if (req.kind === 'image' || req.kind === 'video') {
      const built = (req.kind === 'video' && !req.bytesBase64 && req.filePath)
        ? await readCaptureDeliveryVideoFile(
            deps.bridge,
            req,
            controller.signal,
            (loaded, total) => reportProgress(requestId, 'reading', loaded, total),
          )
        : buildCaptureDeliveryFile(req);
      if (controller.signal.aborted || GLOBAL_SEEN_REQUEST_IDS.get(requestId) === 'terminal') {
        return;
      }
      if (!built.ok) {
        settle(requestId, { ok: false, error: built.error });
        return;
      }
      files.push(built.file);
      const caption = normalizeCaptureOptionalString(req.caption);
      if (caption) text = caption.slice(0, PC_SCREEN_CAPTURE_LIMITS.maxCaptionLen);
    } else if (req.kind === 'text') {
      const rawText = normalizeCaptureOptionalString(req.text) ?? normalizeCaptureOptionalString(req.caption);
      if (!rawText) {
        settle(requestId, { ok: false, error: 'empty_text' });
        return;
      }
      text = rawText;
    } else {
      settle(requestId, { ok: false, error: 'unsupported_kind' });
      return;
    }

    const targetRelay = normalizeCaptureRelayOrigin(req.target.relayOrigin);
    const targetAccount = targetRelay ? null : normalizeCaptureOptionalString(req.target.accountUserId);
    const isSub = req.target.isSub === true || isSubSessionName(req.target.sessionName);
    const matchedSub = isSub && req.target.serverId === scope.selectedServerId
      ? deps.getSubSessions().find((item) => item.sessionName === req.target.sessionName)
      : undefined;

    const upload: PendingSharedSessionUpload = {
      id: uploadId,
      requestId,
      serverId: req.target.serverId,
      sessionName: req.target.sessionName,
      files,
      ...(text !== undefined ? { text } : {}),
      ...(isSub ? { isSub: true } : {}),
      ...(matchedSub ? { subSessionId: matchedSub.id } : {}),
      ...(req.target.parentSessionName ? { parentSessionName: req.target.parentSessionName } : {}),
      relayOrigin: targetRelay,
      accountUserId: targetAccount,
      signal: controller.signal,
      isTerminal: () => controller.signal.aborted || GLOBAL_SEEN_REQUEST_IDS.get(requestId) === 'terminal',
      onProgress: (phase, loaded, total) => reportProgress(requestId, phase, loaded, total),
      autoSend: req.mode === 'send_now',
      onDeliveryResult: (result) => {
        settle(requestId, result.ok ? { ok: true } : { ok: false, error: result.error ?? 'delivery_failed' });
      },
    };

    if (matchedSub && !targetRelay) {
      deps.onFocusSubSession?.(matchedSub.id);
    }
    deps.onEnqueueUpload(upload);
  };

  const dispose = () => {
    const ids = [...active.keys()];
    for (const id of ids) {
      settle(id, { ok: false, error: 'renderer_unmounted' });
    }
  };

  return {
    handleDeliver,
    reportProgress,
    settle,
    dispose,
    hasSeen: (id: string) => GLOBAL_SEEN_REQUEST_IDS.has(id),
    isTerminal: (id: string) => GLOBAL_SEEN_REQUEST_IDS.get(id) === 'terminal',
  };
}
