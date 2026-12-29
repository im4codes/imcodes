import { useEffect, useRef } from 'preact/hooks';
import {
  PC_SCREEN_CAPTURE_LIMITS,
  getCaptureTargetKey,
  sanitizeTargetSessions,
  type PcCaptureDeliveryAck,
  type PcCaptureDeliveryRequest,
  type PcCaptureTargetSession,
} from '@shared/pc-screen-capture.js';
import { formatLabel } from '../format-label.js';
import { normalizeRelayOrigin } from '../multi-relay.js';
import { getPcAppScreenCaptureBridge, type PcAppScreenCaptureBridge } from '../native-platform.js';
import { isSubSessionName } from '@shared/session-scope.js';
import type { PendingSharedSessionUpload } from '../services/share-receiver.js';

export const PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS = 300;
export const PC_SCREEN_CAPTURE_ACK_WAIT_TIMEOUT_MS = Math.max(
  1_000,
  PC_SCREEN_CAPTURE_LIMITS.deliveryAckTimeoutMs - 3_000,
);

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

export interface BuildCaptureTargetsInput {
  authenticated: boolean;
  selectedServerId: string | null;
  selectedServerName: string | null;
  accountUserId: string | null;
  relayOrigin: string | null;
  manualDashboard: boolean;
  activeSession: string | null;
  focusedSubId: string | null;
  openSubIds: ReadonlySet<string>;
  sessions: readonly CaptureSessionLike[];
  subSessions: readonly CaptureSubSessionLike[];
  aggregateTabs?: readonly CaptureAggregateTabLike[];
}

export interface CaptureDeliveryScope {
  authenticated: boolean;
  selectedServerId: string | null;
  accountUserId: string | null;
  relayOrigin: string | null;
  servers: readonly CaptureServerLike[];
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalRelayOrigin(value: string | null | undefined): string | null {
  const cleaned = normalizeOptionalString(value);
  if (!cleaned) return null;
  return normalizeRelayOrigin(cleaned) ?? cleaned;
}

function formatSessionLabel(rawLabel: string | null | undefined, fallbackName: string): string {
  const trimmed = normalizeOptionalString(rawLabel);
  if (trimmed) return formatLabel(trimmed);
  return formatLabel(fallbackName) || fallbackName;
}

export function buildPcCaptureTargetSessions(input: BuildCaptureTargetsInput): PcCaptureTargetSession[] {
  if (!input.authenticated) return [];
  const relayOrigin = normalizeOptionalRelayOrigin(input.relayOrigin);
  const accountUserId = relayOrigin ? null : normalizeOptionalString(input.accountUserId);
  const serverId = normalizeOptionalString(input.selectedServerId);
  const serverName = normalizeOptionalString(input.selectedServerName) ?? serverId ?? '';
  const focusedSubOpen = Boolean(input.focusedSubId && input.openSubIds.has(input.focusedSubId));
  const raw: PcCaptureTargetSession[] = [];

  if (serverId) {
    for (const session of input.sessions) {
      if (!session?.name || isSubSessionName(session.name)) continue;
      raw.push({
        serverId,
        serverName,
        sessionName: session.name,
        label: formatSessionLabel(session.label, session.name),
        isSub: false,
        isActive: !input.manualDashboard && !focusedSubOpen && session.name === input.activeSession,
        state: normalizeOptionalString(session.state) ?? 'unknown',
        relayOrigin,
        accountUserId,
      });
    }

    // Prioritize open sub-sessions before other live sub-sessions.
    const sortedSubs = [...input.subSessions]
      .filter((sub) => Boolean(sub?.sessionName) && !sub.closedAt)
      .sort((a, b) => Number(input.openSubIds.has(b.id)) - Number(input.openSubIds.has(a.id)));

    for (const sub of sortedSubs) {
      raw.push({
        serverId,
        serverName,
        sessionName: sub.sessionName,
        label: formatSessionLabel(sub.label, sub.sessionName),
        isSub: true,
        isActive: !input.manualDashboard && focusedSubOpen && input.focusedSubId === sub.id,
        state: normalizeOptionalString(sub.state) ?? 'unknown',
        parentSessionName: normalizeOptionalString(sub.parentSession),
        relayOrigin,
        accountUserId,
      });
    }
  }

  if (Array.isArray(input.aggregateTabs)) {
    for (const tab of input.aggregateTabs) {
      if (!tab?.serverId || !tab.sessionName || tab.serverMissing || tab.sessionMissing) continue;
      if (tab.externalRelayUnsupported) continue;
      if (tab.serverId === serverId) continue;
      const tabRelayOrigin = tab.isExternalRelay ? normalizeOptionalRelayOrigin(tab.relayOrigin) : null;
      const tabAccountUserId = tabRelayOrigin ? null : normalizeOptionalString(tab.accountUserId) ?? accountUserId;
      raw.push({
        serverId: tab.serverId,
        serverName: normalizeOptionalString(tab.serverName) ?? tab.serverId,
        sessionName: tab.sessionName,
        label: formatSessionLabel(tab.label, tab.sessionName),
        isSub: tab.isSub === true || isSubSessionName(tab.sessionName),
        isActive: false,
        state: normalizeOptionalString(tab.state) ?? 'unknown',
        parentSessionName: normalizeOptionalString(tab.parentSessionName),
        relayOrigin: tabRelayOrigin,
        accountUserId: tabAccountUserId,
      });
    }
  }

  const sanitized = sanitizeTargetSessions(raw);
  // Keep the active target first so the PC App overlay pre-selects it cleanly.
  sanitized.sort((a, b) => Number(b.isActive) - Number(a.isActive));
  return sanitized;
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

function computeActiveIdentity(sessions: readonly PcCaptureTargetSession[]): string {
  const active = sessions.find((item) => item.isActive);
  return active ? getCaptureTargetKey(active) : '';
}

export function decodeBase64ToBytes(rawBase64: string, maxBytes: number): { ok: true; bytes: Uint8Array } | { ok: false; error: string } {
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
  if (estimatedBytes > maxBytes) return { ok: false, error: 'file_too_large' };
  try {
    const binary = atob(clean);
    if (binary.length > maxBytes) return { ok: false, error: 'file_too_large' };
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
  const mimeType = normalizeOptionalString(req.mimeType) ?? defaultMime;
  const rawName = normalizeOptionalString(req.fileName) ?? defaultName;
  const fileName = rawName.replace(/[\\/\u0000-\u001f\u007f]+/g, '_').slice(0, 180) || defaultName;
  const buffer = decoded.bytes.buffer.slice(
    decoded.bytes.byteOffset,
    decoded.bytes.byteOffset + decoded.bytes.byteLength,
  ) as ArrayBuffer;
  return { ok: true, file: new File([buffer], fileName, { type: mimeType }) };
}

export function validateCaptureDeliveryScope(
  req: PcCaptureDeliveryRequest,
  scope: CaptureDeliveryScope,
): { ok: true } | { ok: false; error: string } {
  if (!scope.authenticated) return { ok: false, error: 'unauthenticated' };
  const targetServerId = normalizeOptionalString(req.target?.serverId);
  const targetSessionName = normalizeOptionalString(req.target?.sessionName);
  if (!targetServerId || !targetSessionName) {
    return { ok: false, error: 'invalid_target' };
  }

  const targetRelay = normalizeOptionalRelayOrigin(req.target.relayOrigin);
  const currentRelay = normalizeOptionalRelayOrigin(scope.relayOrigin);
  if (targetRelay !== currentRelay) {
    return { ok: false, error: 'relay_origin_mismatch' };
  }

  const targetAccount = normalizeOptionalString(req.target.accountUserId);
  const currentAccount = currentRelay ? null : normalizeOptionalString(scope.accountUserId);
  if (targetAccount && targetAccount !== currentAccount) {
    return { ok: false, error: 'account_mismatch' };
  }

  if (
    targetServerId !== scope.selectedServerId
    && scope.servers.length > 0
    && !scope.servers.some((srv) => srv.id === targetServerId)
  ) {
    return { ok: false, error: 'target_server_not_found' };
  }

  return { ok: true };
}

export interface UsePcScreenCaptureBridgeOptions {
  authenticated: boolean;
  selectedServerId: string | null;
  selectedServerName: string | null;
  accountUserId: string | null;
  relayOrigin: string | null;
  manualDashboard: boolean;
  activeSession: string | null;
  focusedSubId: string | null;
  openSubIds: ReadonlySet<string>;
  sessions: readonly CaptureSessionLike[];
  subSessions: readonly CaptureSubSessionLike[];
  servers: readonly CaptureServerLike[];
  aggregateTabs?: readonly CaptureAggregateTabLike[];
  onEnqueueUpload: (upload: PendingSharedSessionUpload) => void;
  onFocusSubSession?: (subId: string) => void;
  bridgeOverride?: PcAppScreenCaptureBridge | null;
  ackTimeoutMs?: number;
}

export function usePcScreenCaptureBridge(options: UsePcScreenCaptureBridgeOptions): void {
  const bridge = options.bridgeOverride !== undefined
    ? options.bridgeOverride
    : getPcAppScreenCaptureBridge();

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const lastFingerprintRef = useRef<string | null>(null);
  const lastActiveIdentityRef = useRef<string>('');
  const lastPushAtRef = useRef<number>(0);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingAckTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // Compute target list fingerprint lazily only when the bridge is active (no-op in browser/mobile).
  const active = Boolean(bridge);
  const sessionsTrigger = active ? options.sessions.length : 0;
  const subSessionsTrigger = active ? options.subSessions.length : 0;
  const openSubsTrigger = active ? options.openSubIds.size : 0;
  const aggTabsTrigger = active ? (options.aggregateTabs?.length ?? 0) : 0;

  useEffect(() => {
    if (!bridge?.syncTargetSessions) return undefined;

    const pushNow = () => {
      if (throttleTimerRef.current !== null) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      const latest = optionsRef.current;
      const list = buildPcCaptureTargetSessions(latest);
      const fingerprint = computeCaptureTargetsFingerprint(list);
      if (fingerprint === lastFingerprintRef.current) return;
      lastFingerprintRef.current = fingerprint;
      lastActiveIdentityRef.current = computeActiveIdentity(list);
      lastPushAtRef.current = Date.now();
      try {
        void bridge.syncTargetSessions?.(list);
      } catch {
        // Ignore transient IPC errors during renderer teardown.
      }
    };

    const list = buildPcCaptureTargetSessions(optionsRef.current);
    const fingerprint = computeCaptureTargetsFingerprint(list);
    if (fingerprint === lastFingerprintRef.current) return undefined;
    const activeIdentity = computeActiveIdentity(list);
    const immediate =
      lastFingerprintRef.current === null
      || !optionsRef.current.authenticated
      || activeIdentity !== lastActiveIdentityRef.current;
    const elapsed = Date.now() - lastPushAtRef.current;

    if (immediate || elapsed >= PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS) {
      pushNow();
      return undefined;
    }

    if (throttleTimerRef.current === null) {
      const delay = Math.max(16, PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS - elapsed);
      throttleTimerRef.current = setTimeout(pushNow, delay);
    }
    return undefined;
  }, [
    bridge,
    options.authenticated,
    options.selectedServerId,
    options.selectedServerName,
    options.accountUserId,
    options.relayOrigin,
    options.manualDashboard,
    options.activeSession,
    options.focusedSubId,
    options.sessions,
    options.subSessions,
    options.openSubIds,
    options.aggregateTabs,
    sessionsTrigger,
    subSessionsTrigger,
    openSubsTrigger,
    aggTabsTrigger,
  ]);

  useEffect(() => () => {
    if (throttleTimerRef.current !== null) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!bridge?.onDeliverCapture) return undefined;
    const ackTimers = pendingAckTimersRef.current;

    const unsub = bridge.onDeliverCapture((req: PcCaptureDeliveryRequest) => {
      const requestId = typeof req?.requestId === 'string' ? req.requestId.trim() : '';
      let acked = false;
      const sendAck = (ack: Omit<PcCaptureDeliveryAck, 'requestId'>) => {
        if (acked || !requestId) return;
        acked = true;
        const timer = ackTimers.get(requestId);
        if (timer !== undefined) {
          clearTimeout(timer);
          ackTimers.delete(requestId);
        }
        try {
          void bridge.ackDelivery?.({ requestId, ...ack });
        } catch {
          // Ignore transient IPC errors.
        }
      };

      if (!requestId) return;
      const current = optionsRef.current;
      const scopeCheck = validateCaptureDeliveryScope(req, {
        authenticated: current.authenticated,
        selectedServerId: current.selectedServerId,
        accountUserId: current.accountUserId,
        relayOrigin: current.relayOrigin,
        servers: current.servers,
      });
      if (!scopeCheck.ok) {
        sendAck({ ok: false, error: scopeCheck.error });
        return;
      }

      const files: File[] = [];
      let text: string | undefined;
      if (req.kind === 'image' || req.kind === 'video') {
        const built = buildCaptureDeliveryFile(req);
        if (!built.ok) {
          sendAck({ ok: false, error: built.error });
          return;
        }
        files.push(built.file);
        const caption = normalizeOptionalString(req.caption);
        if (caption) text = caption.slice(0, PC_SCREEN_CAPTURE_LIMITS.maxCaptionLen);
      } else if (req.kind === 'text') {
        const rawText = normalizeOptionalString(req.text) ?? normalizeOptionalString(req.caption);
        if (!rawText) {
          sendAck({ ok: false, error: 'empty_text' });
          return;
        }
        text = rawText;
      } else {
        sendAck({ ok: false, error: 'unsupported_kind' });
        return;
      }

      const isSub = req.target.isSub === true || isSubSessionName(req.target.sessionName);
      const matchedSub = isSub && req.target.serverId === current.selectedServerId
        ? current.subSessions.find((item) => item.sessionName === req.target.sessionName)
        : undefined;
      const timeoutMs = current.ackTimeoutMs ?? PC_SCREEN_CAPTURE_ACK_WAIT_TIMEOUT_MS;
      const timer = setTimeout(() => {
        sendAck({ ok: false, error: 'delivery_timeout' });
      }, timeoutMs);
      ackTimers.set(requestId, timer);

      const upload: PendingSharedSessionUpload = {
        id: `pc-capture:${requestId}`,
        serverId: req.target.serverId,
        sessionName: req.target.sessionName,
        files,
        ...(text !== undefined ? { text } : {}),
        ...(isSub ? { isSub: true } : {}),
        ...(matchedSub ? { subSessionId: matchedSub.id } : {}),
        ...(req.target.parentSessionName ? { parentSessionName: req.target.parentSessionName } : {}),
        autoSend: req.mode === 'send_now',
        onDeliveryResult: (result) => {
          sendAck(result.ok ? { ok: true } : { ok: false, error: result.error ?? 'delivery_failed' });
        },
      };

      if (matchedSub) {
        current.onFocusSubSession?.(matchedSub.id);
      }
      current.onEnqueueUpload(upload);
    });

    return () => {
      unsub?.();
      for (const timer of ackTimers.values()) {
        clearTimeout(timer);
      }
      ackTimers.clear();
    };
  }, [bridge]);
}
