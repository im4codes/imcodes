// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DIRECT_CONNECTIVITY_PROBE_STAGE,
  DIRECT_FILE_TRANSFER_DATA_MSG,
  DIRECT_FILE_CONNECTION_STATUS,
  DIRECT_FILE_TRANSFER_DIRECTION,
  DIRECT_FILE_TRANSFER_DIRECTORY_UPLOAD_CAPABILITY,
  DIRECT_FILE_TRANSFER_ERROR,
  DIRECT_FILE_TRANSFER_ERROR_SCOPE,
  DIRECT_FILE_TRANSFER_LEASE_CAPABILITY,
  DIRECT_FILE_TRANSFER_LIMITS,
  DIRECT_FILE_TRANSFER_MSG,
  DIRECT_FILE_TRANSFER_PREVIEW_DOWNLOAD_CAPABILITY,
  DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
  DIRECT_FILE_TRANSFER_UPLOAD_RECOVERY_CAPABILITY,
} from '../../shared/direct-file-transfer.js';
import type { ServerMessage, WsClient } from '../src/ws-client.js';
import { FILE_RELAY_MODE } from '../../shared/r2-relay.js';
import { FILE_TRANSFER_HTTP_RELAY_ERROR } from '../../shared/transport/file-transfer.js';

const apiMocks = vi.hoisted(() => ({
  ApiError: class ApiError extends Error {
    code: string | null;

    constructor(public status: number, public body: string) {
      super(`API ${status}: ${body}`);
      try {
        const parsed = JSON.parse(body) as { error?: unknown };
        this.code = typeof parsed.error === 'string' ? parsed.error : null;
      } catch {
        this.code = null;
      }
    }
  },
  uploadFile: vi.fn(),
  tryUploadR2File: vi.fn(),
  downloadAttachment: vi.fn(),
  streamAttachmentDownloadToWritable: vi.fn(),
  prepareR2AttachmentDownload: vi.fn(),
  handoffR2Download: vi.fn(),
}));

const browserDownloadMocks = vi.hoisted(() => ({
  canUseNativeFileShare: vi.fn(() => true),
  saveBlobViaDownloadAnchor: vi.fn(),
  shareBlobOrDownload: vi.fn().mockResolvedValue('shared'),
}));

vi.mock('../src/api.js', () => apiMocks);
vi.mock('../src/browser-download.js', () => browserDownloadMocks);

class FakeDataChannel extends EventTarget {
  constructor(readonly label = '') { super(); }

  binaryType = 'arraybuffer';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readyState: RTCDataChannelState = 'connecting';
  sent: unknown[] = [];
  onSend: ((value: unknown) => void) | null = null;

  send(value: unknown): void {
    this.sent.push(value);
    this.onSend?.(value);
  }

  open(): void {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }

  close(): void {
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}

class FakePeerConnection extends EventTarget {
  static instances: FakePeerConnection[] = [];
  static onDataChannel: ((channel: FakeDataChannel, value: unknown) => void) | null = null;
  static selectedCandidateType = 'host';
  static keepConnectingAfterAnswer = false;
  /** How long a newly created data channel takes to report `open`. */
  static channelOpenDelayMs = 0;
  static hangCreateOffer = false;
  static hangSetLocalDescription = false;
  static hangSetRemoteDescription = false;
  static hangGetStats = false;
  static rejectIceBeforeFreshAnswer = false;
  remoteDescription: RTCSessionDescription | null = null;
  private awaitingFreshAnswer = false;
  connectionState: RTCPeerConnectionState = 'new';
  /** A stale SCTP association can still leave WebRTC reporting `connected`. */
  acceptsNewDataChannels = true;
  channels: FakeDataChannel[] = [];
  offerChannelLabels: string[][] = [];

  constructor() {
    super();
    FakePeerConnection.instances.push(this);
  }

  createDataChannel(label?: string): RTCDataChannel {
    const channel = new FakeDataChannel(label);
    this.channels.push(channel);
    channel.onSend = (value) => FakePeerConnection.onDataChannel?.(channel, value);
    // A LAN channel opens as good as immediately; a relayed one has to finish
    // ICE checks and a DTLS handshake first, which is what the delay models.
    if (!this.acceptsNewDataChannels) {
      return channel as unknown as RTCDataChannel;
    }
    if (FakePeerConnection.channelOpenDelayMs > 0) {
      setTimeout(() => channel.open(), FakePeerConnection.channelOpenDelayMs);
    } else {
      queueMicrotask(() => channel.open());
    }
    return channel as unknown as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    if (FakePeerConnection.hangCreateOffer) return new Promise(() => undefined);
    if (FakePeerConnection.rejectIceBeforeFreshAnswer) this.awaitingFreshAnswer = true;
    this.offerChannelLabels.push(this.channels.map((channel) => channel.label));
    if (this.channels.length === 0) throw new Error('cold offer has no data-channel application section');
    return { type: 'offer', sdp: 'browser-lease-offer' };
  }

  async setLocalDescription(): Promise<void> {
    if (FakePeerConnection.hangSetLocalDescription) return new Promise(() => undefined);
  }
  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    if (FakePeerConnection.hangSetRemoteDescription) return new Promise(() => undefined);
    this.remoteDescription = description as RTCSessionDescription;
    this.awaitingFreshAnswer = false;
    if (!FakePeerConnection.keepConnectingAfterAnswer) {
      this.connectionState = 'connected';
      this.dispatchEvent(new Event('connectionstatechange'));
    }
  }
  addedCandidates: RTCIceCandidateInit[] = [];
  emitIceCandidate(candidate: string, sdpMid = '0'): void {
    this.dispatchEvent(Object.assign(new Event('icecandidate'), {
      candidate: { candidate, sdpMid },
    }));
  }
  async addIceCandidate(candidate?: RTCIceCandidateInit): Promise<void> {
    if (FakePeerConnection.rejectIceBeforeFreshAnswer && this.awaitingFreshAnswer) {
      throw new Error('candidate belongs to the previous remote description');
    }
    if (candidate) this.addedCandidates.push(candidate);
  }
  async getStats(): Promise<RTCStatsReport> {
    if (FakePeerConnection.hangGetStats) return new Promise(() => undefined);
    return new Map([
      ['selected-pair', {
        type: 'candidate-pair', selected: true, state: 'succeeded',
        localCandidateId: 'local-candidate', remoteCandidateId: 'remote-candidate',
      }],
      ['local-candidate', { type: 'local-candidate', candidateType: FakePeerConnection.selectedCandidateType }],
      ['remote-candidate', { type: 'remote-candidate', candidateType: 'host' }],
    ]) as unknown as RTCStatsReport;
  }
  restartIce = vi.fn();
  close(): void { this.connectionState = 'closed'; }
}

const opaque = (char: string) => char.repeat(32);
const id = () => crypto.randomUUID();

function controlBinding(message: Record<string, unknown>) {
  return {
    serverId: message.serverId,
    browserTabId: message.browserTabId,
    leaseId: message.leaseId,
    leaseGeneration: message.leaseGeneration,
    daemonGeneration: message.daemonGeneration,
    requestId: message.requestId,
    attemptId: message.attemptId,
    attempt: message.attempt,
    direction: message.direction,
    operationId: message.operationId,
  };
}

function createWs(
  capabilities: string[],
  mode: 'success' | 'operation_failure' | 'terminal_failed' | 'lease_signal_failure' | 'runtime_recovering_once' | 'hold' | 'authorized_hold' | 'status_committed' | 'commit_ack_lost_status_committed' | 'commit_ack_lost_status_committed_late_credit' | 'commit_ack_lost_status_attempting_then_committed' | 'terminal_committed' | 'ack_then_late_terminal' | 'download_hold_rebind' | 'download_size_mismatch' | 'error_after_expiry' | 'drop_first_lease_ready' | 'drop_first_lease_answer' | 'control_socket_closed' | 'lease_init_recovering_once' = 'success',
  leaseTiming: { readyDelayMs?: number; idleWindowMs?: number; terminalDelayMs?: number; rebindDaemonGeneration?: number; secondLeaseDaemonGeneration?: number; secondOfferAnswerDelayMs?: number } = {},
) {
  const handlers = new Set<(message: ServerMessage) => void>();
  const capabilityHandlers = new Set<(snapshot: { capabilities: string[] } | null) => void>();
  const sent: Array<Record<string, unknown>> = [];
  const emit = (message: Record<string, unknown>) => {
    for (const handler of handlers) handler(message as ServerMessage);
  };
  const completedDownloads = new WeakSet<FakeDataChannel>();
  let leaseInitCount = 0;
  let leaseOfferCount = 0;
  let statusQueryCount = 0;
  const handleData = (channel: FakeDataChannel, value: unknown) => {
    if (typeof value !== 'string') return;
    const payload = JSON.parse(value) as Record<string, unknown>;
    if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PROBE) {
      queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({
          type: DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PONG,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          serverId: payload.serverId,
          browserTabId: payload.browserTabId,
          leaseId: payload.leaseId,
          leaseGeneration: payload.leaseGeneration,
          daemonGeneration: payload.daemonGeneration,
          nonce: payload.nonce,
          rttMs: 1,
          localCandidate: { address: '192.168.1.20', port: 5000, type: 'host', transportType: 'udp' },
          remoteCandidate: { address: '192.168.1.21', port: 5001, type: 'host', transportType: 'udp' },
        }),
      })));
      return;
    }
    if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.START) {
      if (mode === 'error_after_expiry') {
        const common = controlBinding(payload);
        setTimeout(() => emit({
          type: DIRECT_FILE_TRANSFER_MSG.ERROR,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
          ...common,
          error: DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED,
          retryable: false,
          idleExpiresAt: Date.now() + (leaseTiming.idleWindowMs ?? DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS),
        }), leaseTiming.terminalDelayMs ?? 0);
        return;
      }
      if (mode === 'terminal_committed') {
        const common = controlBinding(payload);
        setTimeout(() => emit({
          type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          ...common,
          state: 'committed',
          idleExpiresAt: Date.now() + (leaseTiming.idleWindowMs ?? DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS),
          attachment: {
            id: 'terminal-committed', source: 'upload', serverId: 'server-1', daemonPath: '/tmp/terminal.txt',
            createdAt: '2026-01-01T00:00:00.000Z', downloadable: true,
          },
        }), leaseTiming.terminalDelayMs ?? 0);
        return;
      }
      if (mode === 'terminal_failed') {
        const common = controlBinding(payload);
        queueMicrotask(() => emit({
          type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          ...common,
          state: 'failed',
          error: DIRECT_FILE_TRANSFER_ERROR.CHECKSUM_MISMATCH,
          idleExpiresAt: Date.now() + (leaseTiming.idleWindowMs ?? DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS),
        }));
        return;
      }
      if (mode === 'authorized_hold' || mode === 'status_committed') return;
      const common = controlBinding(payload);
      if (payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) {
        queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            ...common,
          }),
        })));
      } else {
        queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            ...common,
            filename: 'preview.bin',
            size: 3,
          }),
        })));
      }
      return;
    }
    if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.FINISH && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) {
      const common = controlBinding(payload);
      if (mode === 'commit_ack_lost_status_committed') return;
      if (mode === 'commit_ack_lost_status_committed_late_credit') {
        // A duplicate/delayed CREDIT echo for bytes already sent, arriving
        // well after the upload source finished (a macrotask, unlike the
        // microtask-timed CREDIT other scenarios use, so it lands strictly
        // after `uploadSourceFinished` is set) -- distinct from the "commit
        // ACK lost" case in that something DID arrive, but it is stale
        // progress, not the missing commit acknowledgement.
        setTimeout(() => channel.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            ...common,
            creditBytes: DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES,
            committedBytes: payload.totalBytes,
          }),
        })), 5_000);
        return;
      }
      if (mode === 'commit_ack_lost_status_attempting_then_committed') {
        queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            ...common,
            creditBytes: DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES,
            committedBytes: payload.totalBytes,
          }),
        })));
        return;
      }
      queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({
          type: DIRECT_FILE_TRANSFER_DATA_MSG.UPLOAD_COMMITTED,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          ...common,
          attachment: { id: 'direct-attachment', source: 'upload', serverId: 'server-1', daemonPath: '/tmp/direct.txt', createdAt: '2026-01-01T00:00:00.000Z', downloadable: true },
        }),
      })));
      if (mode === 'ack_then_late_terminal') {
        setTimeout(() => emit({
          type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          ...common,
          state: 'committed',
          idleExpiresAt: Date.now() + (leaseTiming.idleWindowMs ?? DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS),
          attachment: { id: 'direct-attachment', source: 'upload', serverId: 'server-1', daemonPath: '/tmp/direct.txt', createdAt: '2026-01-01T00:00:00.000Z', downloadable: true },
        }), leaseTiming.terminalDelayMs ?? 0);
      }
      return;
    }
    if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD) {
      if (mode === 'download_hold_rebind') return;
      if (completedDownloads.has(channel)) return;
      completedDownloads.add(channel);
      const common = controlBinding(payload);
      queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([1, 2, 3]) })));
      setTimeout(() => channel.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({
          type: DIRECT_FILE_TRANSFER_DATA_MSG.FINISH,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          ...common,
          totalBytes: mode === 'download_size_mismatch' ? 2 : 3,
        }),
      })), 0);
    }
  };
  FakePeerConnection.onDataChannel = handleData;
  let capabilitySnapshot: string[] | null = capabilities;
  const sendControlMessage = (message: Record<string, unknown>) => {
    if (mode === 'control_socket_closed') throw new Error('WebSocket not connected');
    sent.push(message);
    if (message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT) {
        if (++leaseInitCount === 1 && mode === 'drop_first_lease_ready') return;
        if (leaseInitCount === 2 && mode === 'lease_init_recovering_once') {
          // The daemon is inside its own replacement-child backoff: it answers
          // the rebuild retryably instead of granting a lease.
          queueMicrotask(() => emit({
            type: DIRECT_FILE_TRANSFER_MSG.ERROR,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.LEASE,
            requestId: message.requestId,
            error: DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED,
            retryable: true,
            detail: 'direct_runtime_child_recovering',
          }));
          return;
        }
        // The idle deadline is issued at LEASE_INIT, not when the browser
        // receives the delayed READY. This makes the test catch a browser
        // implementation that incorrectly starts a fresh five-minute timer
        // after SDP/ICE negotiation.
        const issuedAt = Date.now();
        const respond = () => emit({
          type: DIRECT_FILE_TRANSFER_MSG.LEASE_READY,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          requestId: message.requestId,
          serverId: message.serverId,
          browserTabId: message.browserTabId,
          leaseId: id(),
          leaseGeneration: 1,
          daemonGeneration: leaseInitCount >= 2 && leaseTiming.secondLeaseDaemonGeneration !== undefined
            ? leaseTiming.secondLeaseDaemonGeneration
            : 1,
          resumeTicket: `${opaque('r')}.${opaque('s')}.${opaque('t')}`,
          idleExpiresAt: issuedAt + (leaseTiming.idleWindowMs ?? DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS),
          expiresAt: issuedAt + 10 * 60_000,
          iceServers: [],
        });
        if (leaseInitCount === 1 && leaseTiming.readyDelayMs) setTimeout(respond, leaseTiming.readyDelayMs);
        else queueMicrotask(respond);
    } else if (message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER) {
        if (++leaseOfferCount === 1 && mode === 'drop_first_lease_answer') return;
        if (mode === 'lease_signal_failure' || (mode === 'runtime_recovering_once' && leaseOfferCount === 1)) {
          queueMicrotask(() => emit({
            type: DIRECT_FILE_TRANSFER_MSG.ERROR,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.LEASE,
            requestId: message.requestId,
            error: mode === 'runtime_recovering_once'
              ? DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED
              : DIRECT_FILE_TRANSFER_ERROR.STALE_DAEMON_GENERATION,
            retryable: true,
            ...(mode === 'runtime_recovering_once' ? { detail: 'direct_runtime_child_recovering' } : {}),
          }));
        } else {
          const respond = () => emit({ ...message, type: DIRECT_FILE_TRANSFER_MSG.LEASE_ANSWER, sdp: 'daemon-lease-answer' });
          if (leaseOfferCount >= 2 && leaseTiming.secondOfferAnswerDelayMs) {
            setTimeout(respond, leaseTiming.secondOfferAnswerDelayMs);
          } else {
            queueMicrotask(respond);
          }
        }
    } else if (message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND) {
        queueMicrotask(() => emit({
          type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBOUND,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          requestId: message.requestId,
          serverId: message.serverId,
          browserTabId: message.browserTabId,
          leaseId: message.leaseId,
          leaseGeneration: message.leaseGeneration,
          daemonGeneration: leaseTiming.rebindDaemonGeneration ?? 1,
          resumeTicket: `${opaque('u')}.${opaque('v')}.${opaque('w')}`,
          idleExpiresAt: Date.now() + DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS,
          expiresAt: Date.now() + 10 * 60_000,
          iceServers: [],
        }));
    } else if (message.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY
      && (mode === 'status_committed' || mode === 'commit_ack_lost_status_committed'
        || mode === 'commit_ack_lost_status_committed_late_credit'
        || mode === 'commit_ack_lost_status_attempting_then_committed')) {
        statusQueryCount += 1;
        const stillAttempting = mode === 'commit_ack_lost_status_attempting_then_committed'
          && statusQueryCount === 1;
        queueMicrotask(() => emit({
          type: DIRECT_FILE_TRANSFER_MSG.STATUS,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          ...controlBinding(message),
          state: stillAttempting ? 'attempting' : 'committed',
          ...(!stillAttempting ? {
            idleExpiresAt: Date.now() + DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS,
          } : {}),
          ...(!stillAttempting ? { attachment: {
            id: 'status-committed', source: 'upload', serverId: 'server-1', daemonPath: '/tmp/status.txt',
            createdAt: '2026-01-01T00:00:00.000Z', downloadable: true,
          } } : {}),
        }));
    } else if (message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT) {
        if (mode === 'operation_failure') {
          queueMicrotask(() => emit({
            type: DIRECT_FILE_TRANSFER_MSG.ERROR,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
            ...controlBinding(message),
            error: DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED,
            retryable: true,
          }));
        } else if (mode !== 'hold') {
          queueMicrotask(() => emit({
            ...message,
            type: DIRECT_FILE_TRANSFER_MSG.AUTHORIZED,
            authority: opaque('a'),
            authorityExpiresAt: Date.now() + 60_000,
            channelLabel: `imcodes-op-${String(message.operationId)}`,
            iceServers: [],
          }));
        }
    }
  };
  const ws = {
    getDaemonCapabilitySnapshot: () => capabilitySnapshot ? ({
      daemonId: 'daemon-1', capabilities: capabilitySnapshot, helloEpoch: 1, sentAt: Date.now(), observedAt: Date.now(),
    }) : null,
    onDaemonCapabilitySnapshot: (handler: (snapshot: { capabilities: string[] } | null) => void) => {
      capabilityHandlers.add(handler);
      handler(capabilitySnapshot ? { capabilities: capabilitySnapshot } : null);
      return () => capabilityHandlers.delete(handler);
    },
    onMessage: (handler: (message: ServerMessage) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    send: vi.fn(),
    sendUrgent: sendControlMessage,
  } as unknown as WsClient;
  return {
    ws,
    sent,
    emit,
    emitCapabilitySnapshot: (snapshot: string[] | null = capabilities) => {
      capabilitySnapshot = snapshot;
      for (const handler of capabilityHandlers) handler(snapshot ? { capabilities: snapshot } : null);
    },
  };
}

const directCapabilities = [
  DIRECT_FILE_TRANSFER_LEASE_CAPABILITY,
  DIRECT_FILE_TRANSFER_UPLOAD_RECOVERY_CAPABILITY,
  DIRECT_FILE_TRANSFER_PREVIEW_DOWNLOAD_CAPABILITY,
  DIRECT_FILE_TRANSFER_DIRECTORY_UPLOAD_CAPABILITY,
];

function createUploadFile(name: string, content: string): File {
  const bytes = new TextEncoder().encode(content);
  return {
    name,
    type: 'text/plain',
    size: bytes.byteLength,
    slice: (start: number, end: number) => ({
      arrayBuffer: async () => bytes.slice(start, end).buffer,
    }),
  } as unknown as File;
}


/**
 * A large upload file whose slices are produced without materialising the whole
 * buffer, so a 50 MB / 100 MB case stays cheap in CI.
 */
function createLargeUploadFile(name: string, size: number): File {
  return {
    name,
    type: 'application/octet-stream',
    size,
    slice: (start: number, end: number) => ({
      arrayBuffer: async () => new ArrayBuffer(Math.max(0, end - start)),
    }),
  } as unknown as File;
}

/**
 * `createLargeUploadFile` with the pump's byte ranges recorded. The DATA frames
 * on the wire are opaque ArrayBuffers, so the only faithful way to prove "the
 * prefix was not re-sent" is to observe which ranges the pump actually read.
 */
function createRecordingUploadFile(name: string, size: number) {
  const file = createLargeUploadFile(name, size);
  const slices: Array<{ start: number; end: number }> = [];
  const innerSlice = (file as unknown as { slice: (s: number, e: number) => unknown }).slice;
  Object.defineProperty(file, 'slice', {
    value: (start: number, end: number) => {
      slices.push({ start, end });
      return innerSlice(start, end);
    },
    configurable: true,
    writable: true,
  });
  return { file, slices };
}

/** Large enough that the pump is still running after several receiver ticks,
 *  so an injected counterexample actually reaches a live attempt. */
const ACK_FILE_BYTES = 50 * 1024 * 1024;

/** Inputs a commit-report counterexample is built from. */
type BadAck = { lastGood: number; sent: number };

describe('direct file transfer v2 browser broker', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    FakePeerConnection.instances = [];
    FakePeerConnection.selectedCandidateType = 'host';
    FakePeerConnection.keepConnectingAfterAnswer = false;
    FakePeerConnection.channelOpenDelayMs = 0;
    FakePeerConnection.hangCreateOffer = false;
    FakePeerConnection.hangSetLocalDescription = false;
    FakePeerConnection.hangSetRemoteDescription = false;
    FakePeerConnection.hangGetStats = false;
    FakePeerConnection.rejectIceBeforeFreshAnswer = false;
    vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
    apiMocks.uploadFile.mockResolvedValue({
      ok: true,
      attachment: { id: 'relay-attachment', serverId: 'server-1', daemonPath: '/tmp/relay.txt' },
    });
    browserDownloadMocks.canUseNativeFileShare.mockReturnValue(true);
    browserDownloadMocks.shareBlobOrDownload.mockResolvedValue('shared');
  });

  it('acquires the File System Access destination during the user action and classifies picker cancellation', async () => {
    const { selectPreviewDownloadDestination } = await import('../src/direct-file-transfer.js');
    const handle = { createWritable: vi.fn() };
    const picker = vi.fn().mockResolvedValueOnce(handle);
    vi.stubGlobal('showSaveFilePicker', picker);

    await expect(selectPreviewDownloadDestination('report.pdf')).resolves.toEqual({ handle });
    expect(picker).toHaveBeenCalledWith({ suggestedName: 'report.pdf' });
    expect(FakePeerConnection.instances).toHaveLength(0);

    picker.mockRejectedValueOnce(new DOMException('canceled', 'AbortError'));
    await expect(selectPreviewDownloadDestination('report.pdf')).rejects.toMatchObject({
      code: DIRECT_FILE_TRANSFER_ERROR.CANCELED,
      retryable: false,
    });

    picker.mockRejectedValueOnce(new DOMException('blocked extension', 'SecurityError'));
    await expect(selectPreviewDownloadDestination('brand.svg')).resolves.toBeNull();

    picker.mockRejectedValueOnce(new DOMException('user activation expired', 'NotAllowedError'));
    await expect(selectPreviewDownloadDestination('banner.svg')).resolves.toBeNull();

    picker.mockRejectedValueOnce(new TypeError('invalid suggestedName'));
    await expect(selectPreviewDownloadDestination('banner.svg')).resolves.toBeNull();
    expect(FakePeerConnection.instances).toHaveLength(0);
  });

  it('uses HTTP relay directly when the v2 upload capabilities are unavailable', async () => {
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs([]);
    const file = new File(['relay'], 'relay.txt', { type: 'text/plain' });

    await expect(uploadFileWithDirectFallback({ ws, serverId: 'server-1', file })).resolves.toMatchObject({
      attachment: { id: 'relay-attachment' },
    });

    expect(sent).toHaveLength(0);
    expect(apiMocks.uploadFile).toHaveBeenCalledTimes(1);
  });

  it('reuses a durable upload identity after page-level retry and clears it only after success', async () => {
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const file = new File(['resume'], 'resume.txt', { type: 'text/plain', lastModified: 1234 });
    apiMocks.uploadFile
      .mockRejectedValueOnce(new Error('network_down'))
      .mockResolvedValue({
        ok: true,
        attachment: { id: 'relay-attachment', serverId: 'server-1', daemonPath: '/tmp/relay.txt' },
      });

    await expect(uploadFileWithDirectFallback({ serverId: 'server-1', file })).rejects.toThrow('network_down');
    await expect(uploadFileWithDirectFallback({ serverId: 'server-1', file })).resolves.toMatchObject({
      attachment: { id: 'relay-attachment' },
    });
    const firstId = apiMocks.uploadFile.mock.calls[0]?.[3];
    const retryId = apiMocks.uploadFile.mock.calls[1]?.[3];
    expect(retryId).toBe(firstId);

    await uploadFileWithDirectFallback({ serverId: 'server-1', file });
    expect(apiMocks.uploadFile.mock.calls[2]?.[3]).not.toBe(firstId);
  });

  it('bounds and expires abandoned browser resume records without evicting unrelated storage', async () => {
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const now = Date.now();
    localStorage.setItem('unrelated.setting', 'keep');
    for (let index = 0; index < 70; index += 1) {
      localStorage.setItem(`imcodes.file_upload.resume.v1:stale-${index}`, JSON.stringify({
        clientUploadId: `stale-${index}`,
        updatedAt: now - (25 * 60 * 60 * 1000),
      }));
    }

    await uploadFileWithDirectFallback({
      serverId: 'server-1',
      file: new File(['fresh'], 'fresh.txt', { lastModified: 2345 }),
    });

    const resumeKeys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
      .filter((key): key is string => Boolean(key?.startsWith('imcodes.file_upload.resume.v1:')));
    expect(resumeKeys.length).toBeLessThanOrEqual(64);
    expect(localStorage.getItem('unrelated.setting')).toBe('keep');
  });

  it('sends a selected destination directory over direct transport only when the daemon advertises it', async () => {
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);

    await uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('report.txt', 'direct-directory'),
      destinationDirectory: 'C:\\Users\\admin\\Desktop',
    });

    expect(sent).toContainEqual(expect.objectContaining({
      type: DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      destinationDirectory: 'C:\\Users\\admin\\Desktop',
    }));
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
  });

  it('keeps selected-directory upload on HTTP for a rolling daemon without the optional direct capability', async () => {
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const legacyCapabilities = directCapabilities.filter(
      (capability) => capability !== DIRECT_FILE_TRANSFER_DIRECTORY_UPLOAD_CAPABILITY,
    );
    const { ws, sent } = createWs(legacyCapabilities);
    const file = createUploadFile('report.txt', 'relay-directory');

    await uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file,
      destinationDirectory: 'C:\\Users\\admin\\Desktop',
    });

    expect(sent).toHaveLength(0);
    expect(apiMocks.uploadFile).toHaveBeenCalledWith(
      'server-1',
      file,
      undefined,
      expect.any(String),
      undefined,
      undefined,
      'C:\\Users\\admin\\Desktop',
    );
  });

  it('waits out a healthy cross-region setup before falling back a small upload', async () => {
    // Measured on a real device: a 14.7 kB upload sat the entire 20 s ceiling in
    // the connecting state, failed having moved zero bytes, and the HTTP
    // fallback then delivered it in about 300 ms. The ceiling assumed a hung
    // path would report `failed` in well under a second; this one reported
    // nothing at all, so the whole budget was spent on a connection that was
    // never going to open.
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'hold');
    const modes: string[] = [];
    const upload = uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: new File(['relay'], 'relay.txt', { type: 'text/plain' }),
      onMode: (mode) => modes.push(mode),
    });

    const floor = DIRECT_FILE_TRANSFER_LIMITS.UPLOAD_DIRECT_CONNECT_MIN_FALLBACK_MS;
    expect(floor).toBeGreaterThanOrEqual(8_000);
    expect(Math.floor(floor / 300)).toBeGreaterThanOrEqual(26);
    await vi.advanceTimersByTimeAsync(floor - 1);
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(upload).resolves.toMatchObject({ attachment: { id: 'relay-attachment' } });
    // Well inside the old ceiling, which is the whole point.
    expect(floor).toBeLessThan(DIRECT_FILE_TRANSFER_LIMITS.UPLOAD_DIRECT_CONNECT_FALLBACK_MS);
    const directAttempts = sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT);
    expect(directAttempts.length).toBeGreaterThan(0);
    expect(directAttempts.length).toBeLessThanOrEqual(DIRECT_FILE_TRANSFER_LIMITS.MAX_ATTEMPTS);
    expect(apiMocks.uploadFile).toHaveBeenCalledTimes(1);
    expect(modes).toEqual(['connecting', 'falling_back', 'relay']);
  });

  it('still spends the full connect ceiling when the payload is worth a direct path', async () => {
    // The short deadline must be earned by the payload, not applied blanket:
    // for a large file a direct path is worth waiting tens of seconds for.
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    // Keep one authorized operation alive without accepting the data plane, so
    // the outer size-aware deadline — rather than three shorter authorization
    // retries — is the boundary under test.
    const { ws } = createWs(directCapabilities, 'authorized_hold');
    const file = new File(['big'], 'big.bin', { type: 'application/octet-stream' });
    // Declared size only: the direct path never connects in this test, and the
    // HTTP fallback is mocked, so no real bytes are needed.
    Object.defineProperty(file, 'size', { value: 512 * 1024 * 1024, configurable: true });
    const upload = uploadFileWithDirectFallback({ ws, serverId: 'server-1', file });

    await vi.advanceTimersByTimeAsync(DIRECT_FILE_TRANSFER_LIMITS.UPLOAD_DIRECT_CONNECT_FALLBACK_MS - 1);
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(upload).resolves.toMatchObject({ attachment: { id: 'relay-attachment' } });
    expect(apiMocks.uploadFile).toHaveBeenCalledTimes(1);
  });

  it('cancels immediately while authority-free lease setup is still pending', async () => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities, 'success', {
      readyDelayMs: DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS - 1,
    });
    const controller = new AbortController();
    const upload = uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: new File(['cancel'], 'cancel.txt', { type: 'text/plain' }),
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await expect(upload).rejects.toMatchObject({ code: DIRECT_FILE_TRANSFER_ERROR.CANCELED });
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
  });

  it('creates an authority-free data channel before the cold lease offer', async () => {
    const { uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const file = createUploadFile('direct.txt', 'direct');

    await uploadFileDirect(ws, file, id(), undefined, undefined, undefined, undefined, 'server-1');

    const peer = FakePeerConnection.instances.at(-1)!;
    expect(peer.offerChannelLabels).toHaveLength(1);
    expect(peer.offerChannelLabels[0]).toHaveLength(1);
    expect(peer.offerChannelLabels[0]?.[0]).toMatch(/^imcodes-health-/);
    expect(peer.offerChannelLabels[0]?.some((label) => label.startsWith('imcodes-op-'))).toBe(false);
    expect(peer.channels.some((channel) => channel.label.startsWith('imcodes-op-'))).toBe(true);
  });

  it('retries lease initialization when the first READY is lost after daemon preparation', async () => {
    vi.useFakeTimers();
    const { uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'drop_first_lease_ready');
    const upload = uploadFileDirect(ws, createUploadFile('retry.txt', 'retry'), id(), undefined, undefined, undefined, undefined, 'server-1');

    await vi.advanceTimersByTimeAsync(
      DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS + DIRECT_FILE_TRANSFER_LIMITS.RETRY_BACKOFF_MS[0] + 1_000,
    );

    await expect(upload).resolves.toMatchObject({ attachment: { id: 'direct-attachment' } });
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(1);
  });

  it('prewarms one lease-only peer and reuses it for two uploads without authority in SDP/ICE', async () => {
    const { prewarmDirectFileLease, uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);
    const release = prewarmDirectFileLease(ws, 'server-1');
    await vi.waitFor(() => expect(sent.some((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toBe(true));

    const file = (name: string, content: string) => {
      const bytes = new TextEncoder().encode(content);
      return {
        name,
        type: 'text/plain',
        size: bytes.byteLength,
        slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
      } as unknown as File;
    };
    await uploadFileDirect(ws, file('first.txt', 'first'), id(), undefined, undefined, undefined, undefined, 'server-1');
    await uploadFileDirect(ws, file('second.txt', 'second'), id(), undefined, undefined, undefined, undefined, 'server-1');

    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(1);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toHaveLength(2);
    expect(FakePeerConnection.instances).toHaveLength(1);
    for (const message of sent.filter((entry) => entry.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER || entry.type === DIRECT_FILE_TRANSFER_MSG.LEASE_ICE)) {
      expect(message).not.toHaveProperty('authority');
      expect(message).not.toHaveProperty('previewHandle');
      expect(message).not.toHaveProperty('sessionName');
    }
    release?.();
  });

  it('P4: rebuilds a lease the daemon reports lost, without waiting out ICE consent', async () => {
    const { prewarmDirectFileLease } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emit } = createWs(directCapabilities);
    const release = prewarmDirectFileLease(ws, 'server-1');
    await vi.waitFor(() => expect(sent.some((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toBe(true));
    const offer = sent.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)!;
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);

    // The daemon's transfer child was recycled and took this peer with it.
    emit({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_LOST,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: offer.serverId,
      browserTabId: offer.browserTabId,
      leaseId: offer.leaseId,
      leaseGeneration: offer.leaseGeneration,
      daemonGeneration: offer.daemonGeneration,
    });

    // No timer is advanced anywhere in this test. That is the point: the
    // rebuild must not be waiting on ICE consent freshness, which is what cost
    // production a median ~57s of dead direct connectivity per child recycle.
    await vi.waitFor(() => expect(
      sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT),
    ).toHaveLength(2));
    release?.();
  });

  it('P4: rebuilds within 2s when the first rebuild races the daemon\'s own recovery', async () => {
    // The timing this whole change exists for, end to end. LEASE_LOST is sent
    // the instant the child generation dies, but the daemon only spawns its
    // replacement after a backoff, so the browser's immediate rebuild can land
    // inside that window and be answered `retryable`. Nothing else would ever
    // retry it: the capability stays advertised on purpose (a crash loop must
    // not flap the feature), and the idle timer returns early because the
    // binding was just cleared. Without a bounded retry the lease parks at NONE
    // until an unrelated user action -- the very dead window LEASE_LOST removes.
    const { prewarmDirectFileLease } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emit } = createWs(directCapabilities, 'lease_init_recovering_once');
    const release = prewarmDirectFileLease(ws, 'server-1');
    await vi.waitFor(() => expect(sent.some((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toBe(true));
    const offer = sent.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)!;
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);

    const lostAt = Date.now();
    emit({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_LOST,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: offer.serverId,
      browserTabId: offer.browserTabId,
      leaseId: offer.leaseId,
      leaseGeneration: offer.leaseGeneration,
      daemonGeneration: offer.daemonGeneration,
    });

    // The second LEASE_INIT is the one the daemon refuses while recovering.
    await vi.waitFor(
      () => expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2),
      { timeout: 2_000, interval: 10 },
    );

    // No capability change, no user action: recovery must come from the client
    // honouring `retryable` on its own.
    await vi.waitFor(
      () => expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(3),
      { timeout: 2_000, interval: 10 },
    );
    await vi.waitFor(
      () => expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2),
      { timeout: 2_000, interval: 10 },
    );
    expect(
      Date.now() - lostAt,
      'the client-visible rebuild window is the p95 < 2s acceptance',
    ).toBeLessThan(2_000);
    release?.();
  });

  it('P4: rebuilds in under 2s when the recycle lands mid health-probe', async () => {
    // The window the other lost-lease tests could not reach: every one of them
    // emits after the fake has already answered the probe. If the worker
    // recycles WHILE the probe is outstanding, the pong wait used to be
    // uncancellable -- it could settle only on a pong that will never come or
    // on PROBE_TIMEOUT_MS (8s) -- and it holds `lease.warming` the whole time,
    // so the queued rebuild bounced straight off warmRetainedLease's guard.
    // The peer is already dead; there is nothing to wait for.
    const { prewarmDirectFileLease } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emit } = createWs(directCapabilities);
    const originalDataHandler = FakePeerConnection.onDataChannel;
    let probePayload: Record<string, unknown> | null = null;
    FakePeerConnection.onDataChannel = (channel, value) => {
      if (typeof value === 'string') {
        const payload = JSON.parse(value) as Record<string, unknown>;
        // Hold the probe: never answer it, and never let the fake answer it.
        if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PROBE) {
          probePayload = payload;
          return;
        }
      }
      originalDataHandler?.(channel, value);
    };
    const release = prewarmDirectFileLease(ws, 'server-1');
    try {
      await vi.waitFor(() => expect(probePayload).not.toBeNull());
      const offer = sent.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)!;
      expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);

      const lostAt = Date.now();
      emit({
        type: DIRECT_FILE_TRANSFER_MSG.LEASE_LOST,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        serverId: offer.serverId,
        browserTabId: offer.browserTabId,
        leaseId: offer.leaseId,
        leaseGeneration: offer.leaseGeneration,
        daemonGeneration: offer.daemonGeneration,
      });

      // No timer is advanced anywhere here. If recovery needed the 8s probe
      // timeout to fire, this could not pass -- which is exactly the point.
      await vi.waitFor(
        () => expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2),
        { timeout: 2_000, interval: 10 },
      );
      await vi.waitFor(
        () => expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2),
        { timeout: 2_000, interval: 10 },
      );
      expect(
        Date.now() - lostAt,
        'a recycle during the probe must not cost the full probe timeout',
      ).toBeLessThan(2_000);
    } finally {
      FakePeerConnection.onDataChannel = originalDataHandler;
      release?.();
    }
  });

  it('P4: abandons an outstanding probe when the data channel drops under it', async () => {
    // The other trigger. A dead child takes the SCTP association with it, so
    // the channel closes before any LEASE_LOST can arrive -- control has NOT
    // been invalidated and the abort listener cannot fire. Without a close
    // listener the pong wait would still sit out the full 8s PROBE_TIMEOUT_MS
    // holding `lease.warming`, which is the same stall by a different door.
    const { prewarmDirectFileLease } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const originalDataHandler = FakePeerConnection.onDataChannel;
    const probes: FakeDataChannel[] = [];
    FakePeerConnection.onDataChannel = (channel, value) => {
      if (typeof value === 'string') {
        const payload = JSON.parse(value) as Record<string, unknown>;
        if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PROBE) {
          probes.push(channel);
          return;
        }
      }
      originalDataHandler?.(channel, value);
    };
    const release = prewarmDirectFileLease(ws, 'server-1');
    try {
      await vi.waitFor(() => expect(probes).toHaveLength(1));
      const droppedAt = Date.now();
      probes[0]!.dispatchEvent(new Event('close'));

      // No timer advanced: recovery must not need the 8s probe timeout.
      await vi.waitFor(() => expect(probes.length).toBeGreaterThan(1), { timeout: 2_000, interval: 10 });
      expect(
        Date.now() - droppedAt,
        'a dropped channel must not cost the full probe timeout',
      ).toBeLessThan(2_000);
    } finally {
      FakePeerConnection.onDataChannel = originalDataHandler;
      release?.();
    }
  });

  it('P4: ignores a lost-lease notice that does not name this exact lease', async () => {
    const { prewarmDirectFileLease } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emit } = createWs(directCapabilities);
    const release = prewarmDirectFileLease(ws, 'server-1');
    await vi.waitFor(() => expect(sent.some((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toBe(true));
    const offer = sent.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)!;

    // Tearing down a live lease on a mismatched notice would turn this fix
    // into the outage it is meant to prevent, so every field is load-bearing.
    const lost = (overrides: Record<string, unknown>) => ({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_LOST,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: offer.serverId,
      browserTabId: offer.browserTabId,
      leaseId: offer.leaseId,
      leaseGeneration: offer.leaseGeneration,
      daemonGeneration: offer.daemonGeneration,
      ...overrides,
    });
    emit(lost({ leaseId: 'some-other-lease' }));
    emit(lost({ browserTabId: 'some-other-tab' }));
    emit(lost({ leaseGeneration: (offer.leaseGeneration as number) + 1 }));
    emit(lost({ daemonGeneration: (offer.daemonGeneration as number) + 1 }));

    await Promise.resolve();
    await Promise.resolve();
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    release?.();
  });

  it('P4: a relay-retired lease is not stranded, so resume\'s relay branch is not load-bearing here', async () => {
    // Acceptance asks whether resumeDirectFileTransfers' `connectionStatus ===
    // RELAY -> continue` blocks recovery. It does not, and this measures why
    // rather than asserting it: the relay verdict already retires the whole
    // lease (clearLeaseBinding, "node-datachannel cannot ICE-restart the
    // still-bound daemon peer"). A relay-status idle lease therefore holds no
    // binding at all -- there is nothing for a child recycle to strand, and a
    // LEASE_LOST naming a lease this browser no longer holds is correctly
    // ignored instead of forcing a pointless rebuild.
    const { prewarmDirectFileLease, subscribeDirectFileConnectionStatus, uploadFileWithDirectFallback } =
      await import('../src/direct-file-transfer.js');
    const { ws, sent, emit } = createWs(directCapabilities);
    const originalDataHandler = FakePeerConnection.onDataChannel;
    let probeChannel: FakeDataChannel | null = null;
    let probePayload: Record<string, unknown> | null = null;
    FakePeerConnection.onDataChannel = (channel, value) => {
      if (typeof value === 'string') {
        const payload = JSON.parse(value) as Record<string, unknown>;
        if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PROBE) {
          probeChannel = channel;
          probePayload = payload;
          return;
        }
      }
      originalDataHandler?.(channel, value);
    };
    let status = DIRECT_FILE_CONNECTION_STATUS.NONE;
    const unsubscribe = subscribeDirectFileConnectionStatus(ws, 'server-1', (next) => { status = next; });
    const release = prewarmDirectFileLease(ws, 'server-1');
    await vi.waitFor(() => expect(probePayload).not.toBeNull());
    const payload = probePayload!;
    probeChannel!.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        type: DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PONG,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        serverId: payload.serverId,
        browserTabId: payload.browserTabId,
        leaseId: payload.leaseId,
        leaseGeneration: payload.leaseGeneration,
        daemonGeneration: payload.daemonGeneration,
        nonce: payload.nonce,
        rttMs: 1,
        localCandidate: { address: '10.0.0.1', port: 5000, type: 'relay', transportType: 'udp' },
        remoteCandidate: { address: '10.0.0.2', port: 5001, type: 'host', transportType: 'udp' },
      }),
    }));
    await vi.waitFor(() => expect(status).toBe(DIRECT_FILE_CONNECTION_STATUS.RELAY));
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);

    emit({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_LOST,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: payload.serverId,
      browserTabId: payload.browserTabId,
      leaseId: payload.leaseId,
      leaseGeneration: payload.leaseGeneration,
      daemonGeneration: payload.daemonGeneration,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(
      sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT),
      'the lease was already retired by the relay verdict; nothing to rebuild',
    ).toHaveLength(1);

    // Not stranded: the next real use still mints a fresh lease, which is the
    // property that would be broken if the relay branch were load-bearing.
    FakePeerConnection.onDataChannel = originalDataHandler;
    await uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('after-relay.txt', 'after'),
    });
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
    unsubscribe();
    release?.();
  });

  it('reports prewarm ready only after an opened channel completes a health round trip', async () => {
    const {
      prewarmDirectFileLease,
      subscribeDirectFileConnectionStatus,
    } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const originalDataHandler = FakePeerConnection.onDataChannel;
    let probeChannel: FakeDataChannel | null = null;
    let probePayload: Record<string, unknown> | null = null;
    FakePeerConnection.onDataChannel = (channel, value) => {
      if (typeof value === 'string') {
        const payload = JSON.parse(value) as Record<string, unknown>;
        if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PROBE) {
          probeChannel = channel;
          probePayload = payload;
          return;
        }
      }
      originalDataHandler?.(channel, value);
    };
    const statuses: string[] = [];
    const unsubscribe = subscribeDirectFileConnectionStatus(ws, 'server-1', (status) => statuses.push(status));
    const release = prewarmDirectFileLease(ws, 'server-1');

    await vi.waitFor(() => expect(probePayload).not.toBeNull());
    expect(statuses.at(-1)).toBe(DIRECT_FILE_CONNECTION_STATUS.NONE);

    const payload = probePayload!;
    probeChannel!.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        type: DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PONG,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        serverId: payload.serverId,
        browserTabId: payload.browserTabId,
        leaseId: payload.leaseId,
        leaseGeneration: payload.leaseGeneration,
        daemonGeneration: payload.daemonGeneration,
        nonce: payload.nonce,
        rttMs: 1,
        localCandidate: { address: '192.168.1.20', port: 5000, type: 'host', transportType: 'udp' },
        remoteCandidate: { address: '192.168.1.21', port: 5001, type: 'host', transportType: 'udp' },
      }),
    }));

    await vi.waitFor(() => expect(statuses.at(-1)).toBe(DIRECT_FILE_CONNECTION_STATUS.DIRECT));
    expect(FakePeerConnection.instances[0]!.channels[0]!.readyState).toBe('open');
    release();
    unsubscribe();
  });

  it('marks a verified relay yellow, avoids idle prewarm, and still uses TURN P2P on upload', async () => {
    const {
      prewarmDirectFileLease,
      subscribeDirectFileConnectionStatus,
      uploadFileWithDirectFallback,
    } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);
    const originalDataHandler = FakePeerConnection.onDataChannel;
    let probeChannel: FakeDataChannel | null = null;
    let probePayload: Record<string, unknown> | null = null;
    FakePeerConnection.onDataChannel = (channel, value) => {
      if (typeof value === 'string') {
        const payload = JSON.parse(value) as Record<string, unknown>;
        if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PROBE) {
          probeChannel = channel;
          probePayload = payload;
          return;
        }
      }
      originalDataHandler?.(channel, value);
    };
    let status = DIRECT_FILE_CONNECTION_STATUS.NONE;
    const unsubscribe = subscribeDirectFileConnectionStatus(ws, 'server-1', (next) => { status = next; });
    const release = prewarmDirectFileLease(ws, 'server-1');
    await vi.waitFor(() => expect(probePayload).not.toBeNull());

    const payload = probePayload!;
    probeChannel!.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        type: DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PONG,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        serverId: payload.serverId,
        browserTabId: payload.browserTabId,
        leaseId: payload.leaseId,
        leaseGeneration: payload.leaseGeneration,
        daemonGeneration: payload.daemonGeneration,
        nonce: payload.nonce,
        rttMs: 1,
        localCandidate: { address: '10.0.0.1', port: 5000, type: 'relay', transportType: 'udp' },
        remoteCandidate: { address: '10.0.0.2', port: 5001, type: 'host', transportType: 'udp' },
      }),
    }));
    await vi.waitFor(() => expect(status).toBe(DIRECT_FILE_CONNECTION_STATUS.RELAY));
    expect(FakePeerConnection.instances[0]!.connectionState).toBe('closed');
    const releaseSecondSurface = prewarmDirectFileLease(ws, 'server-1');
    await Promise.resolve();
    expect(FakePeerConnection.instances).toHaveLength(1);

    await uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('relay.txt', 'relay'),
    });
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
    expect(sent.some((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toBe(true);
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
    releaseSecondSurface();
    release();
    unsubscribe();
  });

  it('retains prewarm until a delayed daemon capability handshake arrives', async () => {
    const { prewarmDirectFileLease } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emitCapabilitySnapshot } = createWs([]);

    const release = prewarmDirectFileLease(ws, 'server-1');
    expect(sent).toEqual([]);
    expect(FakePeerConnection.instances).toHaveLength(0);

    emitCapabilitySnapshot(directCapabilities);
    await vi.waitFor(() => expect(sent.some((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toBe(true));

    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    expect(FakePeerConnection.instances).toHaveLength(1);
    release();
  });

  it('does not allocate a peer if a retained surface unmounts before capabilities arrive', async () => {
    const { prewarmDirectFileLease } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emitCapabilitySnapshot } = createWs([]);

    const release = prewarmDirectFileLease(ws, 'server-1');
    release();
    emitCapabilitySnapshot(directCapabilities);
    await Promise.resolve();

    expect(sent).toEqual([]);
    expect(FakePeerConnection.instances).toHaveLength(0);
  });

  it('automatically restores a retained warm peer after daemon reconnect', async () => {
    const { prewarmDirectFileLease } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emitCapabilitySnapshot } = createWs(directCapabilities);

    const release = prewarmDirectFileLease(ws, 'server-1');
    await vi.waitFor(() => expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(1));
    const firstPeer = FakePeerConnection.instances.at(-1)!;

    emitCapabilitySnapshot(null);
    expect(firstPeer.connectionState).toBe('closed');
    emitCapabilitySnapshot(directCapabilities);

    await vi.waitFor(() => expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2));
    expect(FakePeerConnection.instances.at(-1)).not.toBe(firstPeer);
    release();
  });

  it('replaces an idle WebKit peer on app resume without requiring an app restart', async () => {
    const { prewarmDirectFileLease, resumeDirectFileTransfers } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);

    const release = prewarmDirectFileLease(ws, 'server-1');
    await vi.waitFor(() => expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(1));
    const frozenPeer = FakePeerConnection.instances.at(-1)!;

    resumeDirectFileTransfers(ws, 'server-1');
    expect(frozenPeer.connectionState).toBe('closed');
    await vi.waitFor(() => expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2));

    expect(FakePeerConnection.instances.at(-1)).not.toBe(frozenPeer);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
    release();
  });

  it('shares one broker peer when chat controls and File Browser retain the same daemon lease', async () => {
    const { prewarmDirectFileLease } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);

    const releaseChat = prewarmDirectFileLease(ws, 'server-1');
    const releaseBrowser = prewarmDirectFileLease(ws, 'server-1');
    await vi.waitFor(() => expect(sent.some((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toBe(true));

    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(1);
    expect(FakePeerConnection.instances).toHaveLength(1);
    releaseChat?.();
    releaseBrowser?.();
  });

  it('cold-rebuilds a silently dead warm SCTP peer before a second consecutive upload', async () => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);

    await uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('first.txt', 'first'),
    });
    const stalePeer = FakePeerConnection.instances.at(-1)!;
    const bootstrap = stalePeer.channels.find((channel) => channel.label.startsWith('imcodes-health-'))!;
    expect(stalePeer.connectionState).toBe('connected');
    expect(bootstrap.readyState).toBe('open');

    // WebKit can retain `connected` after the SCTP association has died. The
    // bootstrap channel is the earliest truthful signal; any new channel on
    // the stale peer would otherwise consume the full open timeout.
    stalePeer.acceptsNewDataChannels = false;
    bootstrap.close();
    const second = uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('second.txt', 'second'),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(FakePeerConnection.instances).toHaveLength(2);
    await expect(second).resolves.toMatchObject({ attachment: { id: 'direct-attachment' } });
    expect(stalePeer.connectionState).toBe('closed');
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2);
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
  });

  it('joins a cold rebuild before opening concurrent operation channels', async () => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const rebuildDelay = 500;
    const { ws, sent } = createWs(directCapabilities, 'success', {
      secondOfferAnswerDelayMs: rebuildDelay,
    });

    await uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('first.txt', 'first'),
    });
    const stalePeer = FakePeerConnection.instances.at(-1)!;
    stalePeer.acceptsNewDataChannels = false;
    stalePeer.channels.find((channel) => channel.label.startsWith('imcodes-health-'))!.close();

    const uploads = [
      uploadFileWithDirectFallback({ ws, serverId: 'server-1', file: createUploadFile('second-a.txt', 'a') }),
      uploadFileWithDirectFallback({ ws, serverId: 'server-1', file: createUploadFile('second-b.txt', 'b') }),
    ];
    await vi.advanceTimersByTimeAsync(0);

    const rebuildingPeer = FakePeerConnection.instances.at(-1)!;
    expect(rebuildingPeer).not.toBe(stalePeer);
    expect(rebuildingPeer.channels.filter((channel) => channel.label.startsWith('imcodes-op-'))).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(rebuildDelay);
    await expect(Promise.all(uploads)).resolves.toHaveLength(2);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2);
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
  });

  it('keeps upload-to-download direct after a cold rebuild and scopes late TURN ICE to its new offer', async () => {
    const { uploadFileDirect, downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emit } = createWs(directCapabilities);

    await uploadFileDirect(
      ws,
      createUploadFile('first.txt', 'first'),
      id(),
      undefined,
      undefined,
      undefined,
      undefined,
      'server-1',
    );
    const stalePeer = FakePeerConnection.instances.at(-1)!;
    stalePeer.acceptsNewDataChannels = false;
    stalePeer.channels.find((channel) => channel.label.startsWith('imcodes-health-'))!.close();

    const writer = {
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
    };
    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-handle-1',
      destination: { handle: { createWritable: vi.fn().mockResolvedValue(writer) } },
    });

    const rebuiltPeer = FakePeerConnection.instances.at(-1)!;
    expect(rebuiltPeer).not.toBe(stalePeer);
    expect(writer.close).toHaveBeenCalledOnce();
    expect(apiMocks.streamAttachmentDownloadToWritable).not.toHaveBeenCalled();

    const offers = sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER);
    expect(offers).toHaveLength(2);
    const [staleOffer, rebuiltOffer] = offers;
    const staleCandidate = 'candidate:20 1 UDP 1046015 198.51.100.95 49200 typ relay raddr 0.0.0.0 rport 0';
    const liveCandidate = 'candidate:21 1 UDP 1046015 198.51.100.95 49201 typ relay raddr 0.0.0.0 rport 0';
    const emitIce = (offer: Record<string, unknown>, candidate: string) => emit({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_ICE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: offer.serverId,
      browserTabId: offer.browserTabId,
      leaseId: offer.leaseId,
      leaseGeneration: offer.leaseGeneration,
      daemonGeneration: offer.daemonGeneration,
      requestId: offer.requestId,
      candidate,
      mid: '0',
    });
    emitIce(staleOffer!, staleCandidate);
    emitIce(rebuiltOffer!, liveCandidate);

    await vi.waitFor(() => expect(rebuiltPeer.addedCandidates)
      .toContainEqual(expect.objectContaining({ candidate: liveCandidate })));
    expect(rebuiltPeer.addedCandidates).not.toContainEqual(expect.objectContaining({ candidate: staleCandidate }));
  });

  it('opens a relayed data channel that needs longer than the signalling budget', async () => {
    // A phone on a carrier network reaches the daemon through TURN. The
    // allocation, permission, connectivity checks and DTLS handshake routinely
    // outlast the eight seconds a signalling round trip needs, and reusing that
    // budget here is what made every relayed transfer time out while the same
    // build worked on a LAN.
    const { uploadFileDirect } = await import('../src/direct-file-transfer.js');
    FakePeerConnection.channelOpenDelayMs = 12_000;
    expect(FakePeerConnection.channelOpenDelayMs)
      .toBeGreaterThan(DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS);
    expect(FakePeerConnection.channelOpenDelayMs)
      .toBeLessThan(DIRECT_FILE_TRANSFER_LIMITS.CHANNEL_OPEN_TIMEOUT_MS);

    vi.useFakeTimers();
    try {
      const { ws } = createWs(directCapabilities);
      const bytes = new TextEncoder().encode('relayed');
      const file = {
        name: 'relayed.txt',
        type: 'text/plain',
        size: bytes.byteLength,
        slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
      } as unknown as File;

      const upload = uploadFileDirect(ws, file, id(), undefined, undefined, undefined, undefined, 'server-1');
      const settled = vi.fn();
      void upload.then(() => settled('resolved'), () => settled('rejected'));

      await vi.advanceTimersByTimeAsync(DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS + 500);
      expect(settled).not.toHaveBeenCalled();

      // The bootstrap channel is now the readiness fence. Once it opens, a
      // sibling operation channel on the established SCTP association opens
      // immediately; model that rather than charging the cold delay twice.
      FakePeerConnection.channelOpenDelayMs = 0;
      await vi.advanceTimersByTimeAsync(12_000);
      await expect(upload).resolves.toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('abandons a data channel as soon as the peer reports failed, without spending the open budget', async () => {
    // The long open budget is only affordable because a path that cannot work
    // says so immediately. If this wait ignored the peer state it would hold
    // every doomed transfer for the full window before a retry or HTTP was
    // allowed, which is why the assertion is about how soon the next attempt
    // begins rather than about the upload's eventual outcome.
    const { uploadFileDirect } = await import('../src/direct-file-transfer.js');
    FakePeerConnection.channelOpenDelayMs = 10 * DIRECT_FILE_TRANSFER_LIMITS.CHANNEL_OPEN_TIMEOUT_MS;

    vi.useFakeTimers();
    try {
      const { ws } = createWs(directCapabilities);
      const bytes = new TextEncoder().encode('doomed');
      const file = {
        name: 'doomed.txt',
        type: 'text/plain',
        size: bytes.byteLength,
        slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
      } as unknown as File;

      const upload = uploadFileDirect(ws, file, id(), undefined, undefined, undefined, undefined, 'server-1');
      // Nothing here awaits the upload itself: with every channel held shut it
      // only settles after the whole retry budget, which is not what is
      // under test. Swallow it so the rejection is not unhandled.
      upload.catch(() => undefined);

      // vi.waitFor cannot be used here: it polls on real time while the clock
      // driving this flow is fake, so it would starve rather than wait.
      for (let tick = 0; tick < 200; tick++) {
        if ((FakePeerConnection.instances.at(-1)?.channels.length ?? 0) > 0) break;
        await vi.advanceTimersByTimeAsync(10);
      }
      const peer = FakePeerConnection.instances.at(-1)!;
      expect(peer.channels.length).toBeGreaterThan(0);
      const channelsBefore = FakePeerConnection.instances
        .reduce((total, instance) => total + instance.channels.length, 0);

      peer.connectionState = 'failed';
      peer.dispatchEvent(new Event('connectionstatechange'));

      // Well inside the open budget the attempt must already have been given
      // up and the next one begun — a retry reuses the peer with an ICE
      // restart, so the observable is a freshly allocated channel.
      await vi.advanceTimersByTimeAsync(DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS);
      const channelsAfter = FakePeerConnection.instances
        .reduce((total, instance) => total + instance.channels.length, 0);
      expect(channelsAfter).toBeGreaterThan(channelsBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts a daemon ICE candidate that arrives after the answer', async () => {
    // Host candidates come from local interfaces and arrive with the answer; a
    // server-reflexive candidate costs a STUN round trip and a relay candidate
    // a TURN allocation, so both land later. Dropping them left the remote peer
    // holding nothing but private addresses, which a LAN can route and a phone
    // cannot — the connection then failed with no visible cause.
    const { prewarmDirectFileLease } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emit } = createWs(directCapabilities);
    const release = prewarmDirectFileLease(ws, 'server-1');

    await vi.waitFor(() => expect(sent.some((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toBe(true));
    const offer = sent.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)!;
    // The answer must already be applied: this pins what happens *after* it.
    await vi.waitFor(() => expect(FakePeerConnection.instances.at(-1)?.remoteDescription).toBeTruthy());

    const relay = 'candidate:11 1 UDP 1046015 198.51.100.95 49201 typ relay raddr 0.0.0.0 rport 0';
    emit({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_ICE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: offer.serverId,
      browserTabId: offer.browserTabId,
      leaseId: offer.leaseId,
      leaseGeneration: offer.leaseGeneration,
      daemonGeneration: offer.daemonGeneration,
      requestId: offer.requestId,
      candidate: relay,
      mid: '0',
    });

    await vi.waitFor(() => expect(FakePeerConnection.instances.at(-1)!.addedCandidates)
      .toContainEqual(expect.objectContaining({ candidate: relay })));

    // And it must survive an operation. Every transfer waits on its own control
    // messages; if that shared wait tore the ICE subscription down, the daemon's
    // late candidates would start being dropped again from the first upload on
    // — which is precisely the state this fix exists to prevent.
    const { uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const bytes = new TextEncoder().encode('after');
    await uploadFileDirect(ws, {
      name: 'after.txt',
      type: 'text/plain',
      size: bytes.byteLength,
      slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
    } as unknown as File, id(), undefined, undefined, undefined, undefined, 'server-1');

    const srflx = 'candidate:10 1 UDP 1678767871 124.90.108.198 55944 typ srflx raddr 0.0.0.0 rport 0';
    emit({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_ICE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: offer.serverId,
      browserTabId: offer.browserTabId,
      leaseId: offer.leaseId,
      leaseGeneration: offer.leaseGeneration,
      daemonGeneration: offer.daemonGeneration,
      requestId: offer.requestId,
      candidate: srflx,
      mid: '0',
    });
    await vi.waitFor(() => expect(FakePeerConnection.instances.at(-1)!.addedCandidates)
      .toContainEqual(expect.objectContaining({ candidate: srflx })));
    release?.();
  });

  it('queues a daemon ICE candidate until the current restart answer replaces a stale description', async () => {
    // During an ICE restart Chromium keeps the previous answer in
    // remoteDescription while the new answer is in flight.  A candidate for
    // the new request must not be offered to that stale description: Chromium
    // rejects it, and swallowing that rejection removes the only relay path.
    const { probeDirectConnectivity } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emit } = createWs(directCapabilities, 'success', { secondOfferAnswerDelayMs: 50 });

    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });
    const peer = FakePeerConnection.instances.at(-1)!;
    expect(peer.remoteDescription).toBeTruthy();
    peer.connectionState = 'disconnected';
    FakePeerConnection.rejectIceBeforeFreshAnswer = true;
    const restarting = probeDirectConnectivity(ws, undefined, 'server-1');
    await vi.waitFor(() => expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2));

    const offer = sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER).at(-1)!;
    const relay = 'candidate:77 1 UDP 1046015 198.51.100.95 49277 typ relay raddr 0.0.0.0 rport 0';
    emit({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_ICE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: offer.serverId,
      browserTabId: offer.browserTabId,
      leaseId: offer.leaseId,
      leaseGeneration: offer.leaseGeneration,
      daemonGeneration: offer.daemonGeneration,
      requestId: offer.requestId,
      candidate: relay,
      mid: '0',
    });

    await expect(restarting).resolves.toMatchObject({ route: 'lan_direct' });
    expect(peer.addedCandidates).toContainEqual(expect.objectContaining({ candidate: relay }));
  });

  it('reuses one lease peer for an upload followed by a preview download', async () => {
    const { uploadFileDirect, downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);
    const uploadBytes = new TextEncoder().encode('upload');
    const file = {
      name: 'upload.txt',
      type: 'text/plain',
      size: uploadBytes.byteLength,
      slice: (start: number, end: number) => ({ arrayBuffer: async () => uploadBytes.slice(start, end).buffer }),
    } as unknown as File;
    await uploadFileDirect(ws, file, id(), undefined, undefined, undefined, undefined, 'server-1');

    const writer = {
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
    };
    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-handle-1',
      destination: { handle: { createWritable: vi.fn().mockResolvedValue(writer) } },
    });

    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(1);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toHaveLength(2);
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(writer.close).toHaveBeenCalledOnce();
  });

  it('streams a direct preview into a File System Access writer without Blob/HTTP fallback', async () => {
    const { downloadPreviewWithDirectFallback, FILE_DOWNLOAD_TRANSPORT_MODE } = await import('../src/direct-file-transfer.js');
    const writer = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
    const destination = { handle: { createWritable: vi.fn().mockResolvedValue(writer) } };
    const { ws } = createWs(directCapabilities);
    const onProgress = vi.fn();
    const onMode = vi.fn();

    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-handle-1',
      destination,
      onProgress,
      onMode,
    });

    expect(writer.write).toHaveBeenCalledTimes(1);
    expect(writer.close).toHaveBeenCalledTimes(1);
    expect(onMode).toHaveBeenCalledWith(FILE_DOWNLOAD_TRANSPORT_MODE.CONNECTING);
    expect(onMode).toHaveBeenCalledWith(FILE_DOWNLOAD_TRANSPORT_MODE.DIRECT);
    expect(onProgress).toHaveBeenCalledWith({ loadedBytes: 0, totalBytes: 3 });
    expect(onProgress).toHaveBeenLastCalledWith({ loadedBytes: 3, totalBytes: 3 });
    expect(apiMocks.streamAttachmentDownloadToWritable).not.toHaveBeenCalled();
  });

  it('resumes a direct preview at the locally committed byte after a channel loss', async () => {
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const starts: Array<number | undefined> = [];
    const served = new WeakSet<FakeDataChannel>();
    const inner = FakePeerConnection.onDataChannel;
    FakePeerConnection.onDataChannel = (channel, value) => {
      if (typeof value === 'string') {
        const payload = JSON.parse(value) as Record<string, unknown>;
        if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.START
          && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD) {
          starts.push(payload.resumeOffset as number | undefined);
        }
        if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT
          && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD) {
          if (served.has(channel)) return;
          served.add(channel);
          const common = controlBinding(payload);
          if (starts.length === 1) {
            queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([1]) })));
            setTimeout(() => channel.close(), 0);
          } else {
            queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([2, 3]) })));
            setTimeout(() => channel.dispatchEvent(new MessageEvent('message', {
              data: JSON.stringify({
                type: DIRECT_FILE_TRANSFER_DATA_MSG.FINISH,
                protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
                ...common,
                totalBytes: 3,
              }),
            })), 0);
          }
          return;
        }
      }
      inner?.(channel, value);
    };

    let committed = new Uint8Array(0);
    const createWritable = vi.fn(async (options?: { keepExistingData?: boolean }) => {
      let working = options?.keepExistingData ? committed.slice() : new Uint8Array(0);
      let position = 0;
      return {
        async seek(next: number) { position = next; },
        async write(data: BufferSource) {
          const bytes = data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          const expanded = new Uint8Array(Math.max(working.length, position + bytes.length));
          expanded.set(working);
          expanded.set(bytes, position);
          working = expanded;
          position += bytes.length;
        },
        async close() { committed = working; },
        async abort() { working = new Uint8Array(0); },
      };
    });
    const destination = {
      handle: {
        createWritable,
        getFile: async () => new File([committed], 'preview.bin'),
      },
    };

    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-handle-1',
      destination,
    });

    expect(starts).toEqual([undefined, 1]);
    expect([...committed]).toEqual([1, 2, 3]);
    expect(createWritable).toHaveBeenNthCalledWith(1, { keepExistingData: false });
    expect(createWritable).toHaveBeenNthCalledWith(2, { keepExistingData: true });
    expect(apiMocks.streamAttachmentDownloadToWritable).not.toHaveBeenCalled();
  });

  it('recovers a reselected download after a page-level retry from its durable local byte boundary', async () => {
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const starts: number[] = [];
    let secondInvocation = false;
    const served = new WeakSet<FakeDataChannel>();
    let committed = new Uint8Array(0);
    const destination = {
      handle: {
        async getFile() { return new File([committed], 'preview.bin'); },
        async createWritable(options?: { keepExistingData?: boolean }) {
          let working = options?.keepExistingData ? committed.slice() : new Uint8Array(0);
          let position = 0;
          return {
            async seek(next: number) { position = next; },
            async write(data: BufferSource) {
              const bytes = data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
              const expanded = new Uint8Array(Math.max(working.length, position + bytes.length));
              expanded.set(working);
              expanded.set(bytes, position);
              working = expanded;
              position += bytes.length;
            },
            async close() { committed = working; },
            async abort() {},
          };
        },
      },
    };
    const firstWs = createWs(directCapabilities).ws;
    const inner = FakePeerConnection.onDataChannel;
    FakePeerConnection.onDataChannel = (channel, value) => {
      if (typeof value === 'string') {
        const payload = JSON.parse(value) as Record<string, unknown>;
        if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.START
          && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD) {
          starts.push((payload.resumeOffset as number | undefined) ?? 0);
        }
        if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT
          && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD) {
          if (served.has(channel)) return;
          served.add(channel);
          const common = controlBinding(payload);
          if (!secondInvocation) {
            if (committed.length === 0) {
              queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([1]) })));
            }
            setTimeout(() => channel.close(), 0);
          } else {
            queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([2, 3]) })));
            setTimeout(() => channel.dispatchEvent(new MessageEvent('message', {
              data: JSON.stringify({
                type: DIRECT_FILE_TRANSFER_DATA_MSG.FINISH,
                protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
                ...common,
                totalBytes: 3,
              }),
            })), 0);
          }
          return;
        }
      }
      inner?.(channel, value);
    };
    apiMocks.streamAttachmentDownloadToWritable.mockRejectedValueOnce(new Error('relay_offline'));

    await expect(downloadPreviewWithDirectFallback({
      ws: firstWs,
      serverId: 'server-1',
      previewHandle: 'page-retry-preview',
      destination,
    })).rejects.toThrow('relay_offline');
    expect([...committed]).toEqual([1]);

    secondInvocation = true;
    const secondWs = createWs(directCapabilities).ws;
    // createWs installs its own data handler; restore the page-retry handler.
    const secondInner = FakePeerConnection.onDataChannel;
    FakePeerConnection.onDataChannel = (channel, value) => {
      if (typeof value === 'string') {
        const payload = JSON.parse(value) as Record<string, unknown>;
        if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.START
          && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD) {
          starts.push((payload.resumeOffset as number | undefined) ?? 0);
        }
        if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT
          && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD) {
          if (served.has(channel)) return;
          served.add(channel);
          const common = controlBinding(payload);
          queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([2, 3]) })));
          setTimeout(() => channel.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({
              type: DIRECT_FILE_TRANSFER_DATA_MSG.FINISH,
              protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
              ...common,
              totalBytes: 3,
            }),
          })), 0);
          return;
        }
      }
      secondInner?.(channel, value);
    };
    await downloadPreviewWithDirectFallback({
      ws: secondWs,
      serverId: 'server-1',
      previewHandle: 'page-retry-preview',
      destination,
    });
    expect(starts.at(-1)).toBe(1);
    expect([...committed]).toEqual([1, 2, 3]);
  });

  it('persists an interrupted HTTP-only prefix and resumes it after page-level retry', async () => {
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    let committed = new Uint8Array(0);
    const destination = {
      handle: {
        async getFile() { return new File([committed], 'preview.bin'); },
        async createWritable(options?: { keepExistingData?: boolean }) {
          let working = options?.keepExistingData ? committed.slice() : new Uint8Array(0);
          let position = 0;
          return {
            async seek(next: number) { position = next; },
            async write(data: BufferSource) {
              const bytes = data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
              const expanded = new Uint8Array(Math.max(working.length, position + bytes.length));
              expanded.set(working);
              expanded.set(bytes, position);
              working = expanded;
              position += bytes.length;
            },
            async close() { committed = working; },
            async abort() {},
          };
        },
      },
    };
    apiMocks.streamAttachmentDownloadToWritable
      .mockImplementationOnce(async (...args: unknown[]) => {
        const writer = args[2] as { write(data: BufferSource): Promise<void> };
        const progress = args[5] as (value: { loadedBytes: number; totalBytes: number | null }) => void;
        progress({ loadedBytes: 0, totalBytes: 3 });
        await writer.write(new Uint8Array([1]));
        progress({ loadedBytes: 1, totalBytes: 3 });
        throw new TypeError('network_down');
      })
      .mockImplementationOnce(async (...args: unknown[]) => {
        const writer = args[2] as { write(data: BufferSource): Promise<void> };
        const progress = args[5] as (value: { loadedBytes: number; totalBytes: number | null }) => void;
        expect(args[6]).toBe(1);
        await writer.write(new Uint8Array([2, 3]));
        progress({ loadedBytes: 3, totalBytes: 3 });
      });

    await expect(downloadPreviewWithDirectFallback({
      ws: createWs([]).ws, serverId: 'server-1', previewHandle: 'http-page-retry', destination,
    })).rejects.toThrow('network_down');
    expect([...committed]).toEqual([1]);

    await downloadPreviewWithDirectFallback({
      ws: createWs([]).ws, serverId: 'server-1', previewHandle: 'http-page-retry', destination,
    });
    expect([...committed]).toEqual([1, 2, 3]);
  });

  it('waits for a slow writer before replenishing credit or committing a finished download', async () => {
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    let resolveWrite!: () => void;
    const writeSettled = new Promise<void>((resolve) => { resolveWrite = resolve; });
    const writer = {
      write: vi.fn(() => writeSettled),
      close: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
    };
    const { ws } = createWs(directCapabilities);
    vi.stubGlobal('Blob', class BlobForbidden {
      constructor() { throw new Error('direct download must not construct a Blob'); }
    });

    const pending = downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'slow-preview-handle',
      destination: { handle: { createWritable: vi.fn().mockResolvedValue(writer) } },
    });
    await vi.waitFor(() => expect(writer.write).toHaveBeenCalledOnce());
    const channel = FakePeerConnection.instances.at(-1)!.channels.find((candidate) => candidate.label.startsWith('imcodes-op-'))!;
    const messagesBeforeWrite = channel.sent
      .filter((value): value is string => typeof value === 'string')
      .map((value) => JSON.parse(value) as Record<string, unknown>);
    expect(messagesBeforeWrite.filter((message) => message.type === DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT)).toHaveLength(1);
    expect(messagesBeforeWrite).not.toContainEqual(expect.objectContaining({
      type: DIRECT_FILE_TRANSFER_DATA_MSG.DOWNLOAD_COMMITTED,
    }));
    expect(writer.close).not.toHaveBeenCalled();

    resolveWrite();
    await expect(pending).resolves.toBeUndefined();
    const messagesAfterWrite = channel.sent
      .filter((value): value is string => typeof value === 'string')
      .map((value) => JSON.parse(value) as Record<string, unknown>);
    expect(messagesAfterWrite.filter((message) => message.type === DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT)).toHaveLength(2);
    expect(messagesAfterWrite).toContainEqual(expect.objectContaining({
      type: DIRECT_FILE_TRANSFER_DATA_MSG.DOWNLOAD_COMMITTED,
      totalBytes: 3,
    }));
    expect(writer.close).toHaveBeenCalledOnce();
  });

  it('rejects a download whose FINISH byte count differs from accepted and written bytes', async () => {
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const writer = {
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
    };
    const { ws } = createWs(directCapabilities, 'download_size_mismatch');

    await expect(downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'mismatched-preview',
      destination: { handle: { createWritable: vi.fn().mockResolvedValue(writer) } },
    })).rejects.toMatchObject({ code: DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, retryable: false });

    expect(writer.write).toHaveBeenCalledOnce();
    expect(writer.close).not.toHaveBeenCalled();
    expect(writer.abort).toHaveBeenCalledOnce();
    expect(apiMocks.streamAttachmentDownloadToWritable).not.toHaveBeenCalled();
  });

  it('reports direct exhaustion and HTTP sink progress through the same download callbacks', async () => {
    const { downloadPreviewWithDirectFallback, FILE_DOWNLOAD_TRANSPORT_MODE } = await import('../src/direct-file-transfer.js');
    const writers = Array.from({ length: 4 }, () => ({
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
    }));
    const destination = { handle: { createWritable: vi.fn().mockImplementation(() => Promise.resolve(writers.shift()!)) } };
    const { ws } = createWs(directCapabilities, 'operation_failure');
    const onProgress = vi.fn();
    const onMode = vi.fn();
    apiMocks.streamAttachmentDownloadToWritable.mockImplementationOnce(async (...args: unknown[]) => {
      const progress = args[5] as ((value: { loadedBytes: number; totalBytes: number | null }) => void) | undefined;
      progress?.({ loadedBytes: 0, totalBytes: 8 });
      progress?.({ loadedBytes: 8, totalBytes: 8 });
    });

    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-handle-1',
      destination,
      onProgress,
      onMode,
    });

    expect(destination.handle.createWritable).toHaveBeenCalledTimes(4);
    expect(onMode.mock.calls.map(([mode]) => mode)).toEqual([
      FILE_DOWNLOAD_TRANSPORT_MODE.CONNECTING,
      FILE_DOWNLOAD_TRANSPORT_MODE.RECOVERING,
      FILE_DOWNLOAD_TRANSPORT_MODE.RECOVERING,
      FILE_DOWNLOAD_TRANSPORT_MODE.FALLING_BACK,
      FILE_DOWNLOAD_TRANSPORT_MODE.HTTP,
    ]);
    expect(onProgress).toHaveBeenLastCalledWith({ loadedBytes: 8, totalBytes: 8 });
    expect(apiMocks.streamAttachmentDownloadToWritable).toHaveBeenCalledOnce();
  });

  it('labels an unobservable native/browser download as handed off without fabricated progress', async () => {
    const { downloadPreviewWithDirectFallback, FILE_DOWNLOAD_TRANSPORT_MODE } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs([]);
    const httpFallback = vi.fn().mockResolvedValue(undefined);
    const onProgress = vi.fn();
    const onMode = vi.fn();

    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-handle-1',
      destination: null,
      httpFallback,
      onProgress,
      onMode,
    });

    expect(onMode).toHaveBeenCalledOnce();
    expect(onMode).toHaveBeenCalledWith(FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER);
    expect(onProgress).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it('uses the visible browser download path on native WebViews without embedded file-share plugins', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    browserDownloadMocks.canUseNativeFileShare.mockReturnValue(false);
    const { downloadPreviewWithDirectFallback, FILE_DOWNLOAD_TRANSPORT_MODE } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);
    const httpFallback = vi.fn().mockResolvedValue(undefined);
    const onMode = vi.fn();

    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-handle-1',
      suggestedName: 'mobile-report.pdf',
      destination: null,
      httpFallback,
      onMode,
    });

    expect(onMode).toHaveBeenCalledOnce();
    expect(onMode).toHaveBeenCalledWith(FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER);
    expect(httpFallback).toHaveBeenCalledOnce();
    expect(browserDownloadMocks.shareBlobOrDownload).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it('downloads through P2P inside the native WebView before opening save or share', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    const { downloadPreviewWithDirectFallback, FILE_DOWNLOAD_TRANSPORT_MODE } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);
    const onProgress = vi.fn();
    const onMode = vi.fn();
    const httpFallback = vi.fn();

    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-handle-1',
      suggestedName: 'mobile-report.pdf',
      destination: null,
      httpFallback,
      onProgress,
      onMode,
    });

    expect(onMode.mock.calls.map(([mode]) => mode)).toEqual([
      FILE_DOWNLOAD_TRANSPORT_MODE.CONNECTING,
      FILE_DOWNLOAD_TRANSPORT_MODE.DIRECT,
    ]);
    expect(onProgress).toHaveBeenCalledWith({ loadedBytes: 0, totalBytes: 3 });
    expect(onProgress).toHaveBeenLastCalledWith({ loadedBytes: 3, totalBytes: 3 });
    expect(browserDownloadMocks.shareBlobOrDownload).toHaveBeenCalledOnce();
    const [blob, fileName] = browserDownloadMocks.shareBlobOrDownload.mock.calls[0]!;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.size).toBe(3);
    expect(fileName).toBe('mobile-report.pdf');
    expect(apiMocks.streamAttachmentDownloadToWritable).not.toHaveBeenCalled();
    expect(apiMocks.downloadAttachment).not.toHaveBeenCalled();
    expect(httpFallback).not.toHaveBeenCalled();
    expect(sent).toContainEqual(expect.objectContaining({ type: DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT }));
    expect(FakePeerConnection.instances).toHaveLength(1);
  });

  it('falls back from mobile P2P to HTTP before opening save or share', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    apiMocks.streamAttachmentDownloadToWritable.mockImplementationOnce(async (...args: unknown[]) => {
      const writable = args[2] as { write(data: BufferSource): Promise<void> };
      const progress = args[5] as ((value: { loadedBytes: number; totalBytes: number | null }) => void) | undefined;
      progress?.({ loadedBytes: 0, totalBytes: 4 });
      await writable.write(new Uint8Array([4, 5, 6, 7]));
      progress?.({ loadedBytes: 4, totalBytes: 4 });
    });
    const { downloadPreviewWithDirectFallback, FILE_DOWNLOAD_TRANSPORT_MODE } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities, 'operation_failure');
    const onMode = vi.fn();

    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-handle-1',
      suggestedName: 'mobile-fallback.pdf',
      destination: null,
      onMode,
    });

    expect(onMode.mock.calls.map(([mode]) => mode)).toEqual([
      FILE_DOWNLOAD_TRANSPORT_MODE.CONNECTING,
      FILE_DOWNLOAD_TRANSPORT_MODE.RECOVERING,
      FILE_DOWNLOAD_TRANSPORT_MODE.RECOVERING,
      FILE_DOWNLOAD_TRANSPORT_MODE.FALLING_BACK,
      FILE_DOWNLOAD_TRANSPORT_MODE.HTTP,
    ]);
    expect(apiMocks.streamAttachmentDownloadToWritable).toHaveBeenCalledOnce();
    expect(browserDownloadMocks.shareBlobOrDownload).toHaveBeenCalledOnce();
    const [blob, fileName] = browserDownloadMocks.shareBlobOrDownload.mock.calls[0]!;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.size).toBe(4);
    expect(fileName).toBe('mobile-fallback.pdf');
  });

  it('keeps completed native P2P bytes for a fresh save tap when automatic sharing loses activation', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    browserDownloadMocks.shareBlobOrDownload
      .mockRejectedValueOnce(new DOMException('gesture expired', 'NotAllowedError'))
      .mockResolvedValueOnce('shared');
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    let save: (() => Promise<void>) | undefined;

    await expect(downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-handle-1',
      suggestedName: 'mobile-report.pdf',
      destination: null,
      onSaveReady: (action) => { save = action; },
    })).resolves.toBeUndefined();

    expect(save).toBeTypeOf('function');
    await expect(save!()).resolves.toBeUndefined();
    expect(browserDownloadMocks.shareBlobOrDownload).toHaveBeenCalledTimes(2);
    expect(browserDownloadMocks.shareBlobOrDownload.mock.calls[1]?.[1]).toBe('mobile-report.pdf');
  });

  it('classifies daemon preview-handle expiry as the File Browser one-refresh condition', async () => {
    const { DirectFileTransferFailure, isDirectFileTransferStaleHandleError } = await import('../src/direct-file-transfer.js');
    expect(isDirectFileTransferStaleHandleError(new DirectFileTransferFailure(
      DIRECT_FILE_TRANSFER_ERROR.PREVIEW_HANDLE_INVALID,
      false,
    ))).toBe(true);
    expect(isDirectFileTransferStaleHandleError(new DirectFileTransferFailure(
      DIRECT_FILE_TRANSFER_ERROR.CANCELED,
      false,
    ))).toBe(false);
  });

  it('records a redacted relay route when the selected peer pair uses TURN', async () => {
    const { uploadFileDirect, DIRECT_FILE_TRANSFER_CLIENT_METRIC } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    FakePeerConnection.selectedCandidateType = 'relay';
    const bytes = new TextEncoder().encode('relay');
    const file = {
      name: 'relay.txt', type: 'text/plain', size: bytes.byteLength,
      slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
    } as unknown as File;
    try {
      await uploadFileDirect(ws, file, id(), undefined, undefined, undefined, undefined, 'server-1');
      // The route lookup that produces this metric is deliberately
      // fire-and-forget (not awaited by uploadFileDirect itself, so a stalled
      // getStats() can never block an already-finished upload) -- wait for it
      // instead of asserting on whatever landed synchronously.
      await vi.waitFor(() => expect(debug.mock.calls.some(([prefix]) => prefix === '[direct-file-transfer]')).toBe(true));
      const metrics = debug.mock.calls
        .filter(([prefix]) => prefix === '[direct-file-transfer]')
        .map(([, fields]) => fields as Record<string, unknown>);
      expect(metrics).toContainEqual(expect.objectContaining({
        metric: DIRECT_FILE_TRANSFER_CLIENT_METRIC.DIRECT_SUCCESS,
        direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
        route: 'relay',
      }));
      for (const metric of metrics) {
        expect(metric).not.toHaveProperty('serverId');
        expect(metric).not.toHaveProperty('operationId');
        expect(metric).not.toHaveProperty('authority');
        expect(metric).not.toHaveProperty('path');
      }
    } finally {
      debug.mockRestore();
    }
  });

  it('retries direct transport three times then performs exactly one relay fallback', async () => {
    const { uploadFileWithDirectFallback, FILE_UPLOAD_TRANSPORT_MODE } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'operation_failure');
    const file = new File(['retry'], 'retry.txt', { type: 'text/plain' });
    const modes: string[] = [];
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    try {
      await expect(uploadFileWithDirectFallback({ ws, serverId: 'server-1', file, onMode: (mode) => modes.push(mode) })).resolves.toMatchObject({
        attachment: { id: 'relay-attachment' },
      });

      expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toHaveLength(3);
      expect(apiMocks.uploadFile).toHaveBeenCalledTimes(1);
      const delays = timeout.mock.calls.map((call) => call[1]);
      expect(delays).toContain(DIRECT_FILE_TRANSFER_LIMITS.RETRY_BACKOFF_MS[0]);
      expect(delays).toContain(DIRECT_FILE_TRANSFER_LIMITS.RETRY_BACKOFF_MS[1]);
      expect(modes.filter((mode) => mode === FILE_UPLOAD_TRANSPORT_MODE.RECOVERING)).toHaveLength(2);
    } finally {
      random.mockRestore();
      timeout.mockRestore();
    }
  }, 10_000);

  it('does not retry or relay-fallback a terminal integrity failure', async () => {
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'terminal_failed');
    const file = new File(['invalid'], 'invalid.txt', { type: 'text/plain' });

    await expect(uploadFileWithDirectFallback({ ws, serverId: 'server-1', file }))
      .rejects.toMatchObject({
        code: DIRECT_FILE_TRANSFER_ERROR.CHECKSUM_MISMATCH,
        retryable: false,
      });
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toHaveLength(1);
  });

  it('falls back once after three retryable lease-signal races instead of multiplying lease retries', async () => {
    // Only the retry clock is faked; the fake peer/socket plumbing keeps its
    // own real scheduling.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'lease_signal_failure');
    // Large enough to earn the full direct-connect budget: a tiny upload
    // rightly gives up on P2P sooner than any link recovery could take.
    const file = new File([new Uint8Array(6 * 1024 * 1024)], 'retry.bin');
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const offers = () => sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER).length;
    try {
      const pending = uploadFileWithDirectFallback({ ws, serverId: 'server-1', file });
      let settled = false;
      void pending.finally(() => { settled = true; }).catch(() => undefined);
      // Step the retry clock, letting the fake socket/peer settle between
      // steps, and note when each direct offer went out.
      const offerTimes: number[] = [];
      let elapsed = 0;
      while (!settled && elapsed < 30_000) {
        for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
        while (offerTimes.length < offers()) offerTimes.push(elapsed);
        await vi.advanceTimersByTimeAsync(250);
        elapsed += 250;
      }
      while (offerTimes.length < offers()) offerTimes.push(elapsed);
      await expect(pending).resolves.toMatchObject({
        attachment: { id: 'relay-attachment' },
      });
      // A stale node generation means the node's server link was just
      // replaced: each retry waits out a reconnect instead of burning the
      // whole budget inside it and dropping to HTTP.
      const [firstWait, secondWait] = DIRECT_FILE_TRANSFER_LIMITS.LINK_RECOVERY_BACKOFF_MS;
      expect(offerTimes).toHaveLength(3);
      expect(offerTimes[1]! - offerTimes[0]!).toBeGreaterThanOrEqual(firstWait);
      expect(offerTimes[2]! - offerTimes[1]!).toBeGreaterThanOrEqual(secondWait);
      // The first direct attempt initializes the lease. Each of the three
      // bounded transport attempts offers against that same matching lease;
      // after the shared budget the normal HTTP upload is invoked exactly once.
      expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
      expect(offers()).toBe(3);
      expect(apiMocks.uploadFile).toHaveBeenCalledTimes(1);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it('isolates daemon scopes and disposes released peers at the authoritative idle deadline', async () => {
    vi.useFakeTimers();
    const { prewarmDirectFileLease } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);
    const releaseA = prewarmDirectFileLease(ws, 'server-a');
    const releaseB = prewarmDirectFileLease(ws, 'server-b');
    await vi.advanceTimersByTimeAsync(0);

    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
    expect(FakePeerConnection.instances).toHaveLength(2);
    releaseA?.();
    releaseB?.();
    await vi.advanceTimersByTimeAsync(DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS);
    expect(FakePeerConnection.instances.every((peer) => peer.connectionState === 'closed')).toBe(true);
  });

  it('rebind recovery settles a committed status without retransmitting START or authority', async () => {
    const { uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emitCapabilitySnapshot } = createWs(directCapabilities, 'status_committed');
    const pending = uploadFileDirect(
      ws,
      new File(['hold'], 'hold.txt'),
      id(),
      undefined,
      undefined,
      undefined,
      undefined,
      'server-1',
    );
    await vi.waitFor(() => expect(
      FakePeerConnection.instances.at(-1)?.channels.some((channel) => channel.sent.some((value) => (
        typeof value === 'string' && JSON.parse(value).type === DIRECT_FILE_TRANSFER_DATA_MSG.START
      ))),
    ).toBe(true));

    emitCapabilitySnapshot();
    await vi.waitFor(() => expect(sent.some((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY)).toBe(true));
    const statusQuery = sent.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY)!;
    expect(statusQuery).not.toHaveProperty('authority');
    await expect(pending).resolves.toMatchObject({ attachment: { id: 'status-committed' } });
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toHaveLength(1);
    expect(FakePeerConnection.instances.at(-1)?.channels.filter((channel) => channel.label.startsWith('imcodes-op-'))).toHaveLength(1);
  });

  it('holds upload progress below 100 and recovers a lost commit ACK before HTTP retransmission', async () => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback, FILE_UPLOAD_TRANSPORT_MODE } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'commit_ack_lost_status_committed');
    const progress: number[] = [];
    const modes: string[] = [];

    const pending = uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('commit-recovery.txt', 'already durable'),
      onProgress: (value) => progress.push(value),
      onMode: (mode) => modes.push(mode),
    });
    await vi.advanceTimersByTimeAsync(0);
    // Filling the browser SCTP queue is not receiver progress.  Without a
    // durable CREDIT this must not jump to the misleading 99% reported by the
    // old implementation.
    expect(progress).not.toContain(99);
    expect(progress).not.toContain(100);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(DIRECT_FILE_TRANSFER_LIMITS.STATUS_RECOVERY_DEADLINE_MS);
    await expect(pending).resolves.toMatchObject({ attachment: { id: 'status-committed' } });

    expect(progress.at(-1)).toBe(100);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY)).toHaveLength(1);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toHaveLength(1);
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
    // A composer row sitting at 100% for the whole recovery window with no
    // visible state change reads as stuck rather than self-healing.
    expect(modes).toContain(FILE_UPLOAD_TRANSPORT_MODE.RECOVERING);
  });

  it('keeps a 99%-phase upload alive while durable status remains attempting, then commits', async () => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'commit_ack_lost_status_attempting_then_committed');
    const progress: number[] = [];

    const pending = uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('slow-commit.txt', 'durably transferred'),
      onProgress: (value) => progress.push(value),
    });
    for (let index = 0; index < 10 && !progress.includes(99); index += 1) {
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
    }
    expect(progress).toContain(99);

    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY)).toHaveLength(1);
    expect(progress).not.toContain(100);

    await vi.runOnlyPendingTimersAsync();
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY)).toHaveLength(2);
    expect(progress.at(-1)).toBe(100);
    await expect(pending).resolves.toMatchObject({ attachment: { id: 'status-committed' } });
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toHaveLength(1);
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
  });

  it('a late duplicate CREDIT after the source finished does not push the recovery deadline back out to the long default', async () => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback, FILE_UPLOAD_TRANSPORT_MODE } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'commit_ack_lost_status_committed_late_credit');
    const progress: number[] = [];
    const modes: string[] = [];

    const pending = uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('late-credit.txt', 'already durable'),
      onProgress: (value) => progress.push(value),
      onMode: (mode) => modes.push(mode),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY)).toHaveLength(0);

    // The mock's late CREDIT lands 5s after the source finished -- comfortably
    // inside STATUS_RECOVERY_DEADLINE_MS (15s) but far short of the long
    // NO_PROGRESS_TIMEOUT_MS (45s) default. If that CREDIT wrongly re-armed
    // with the long default (the bug), the status query would not appear
    // until 45s after it, not 15s.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(progress).toContain(99);
    await vi.advanceTimersByTimeAsync(DIRECT_FILE_TRANSFER_LIMITS.STATUS_RECOVERY_DEADLINE_MS);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY)).toHaveLength(1);
    expect(modes).toContain(FILE_UPLOAD_TRANSPORT_MODE.RECOVERING);

    await expect(pending).resolves.toMatchObject({ attachment: { id: 'status-committed' } });
    expect(progress.at(-1)).toBe(100);
    expect(apiMocks.uploadFile).not.toHaveBeenCalled();
  });

  it('resolves an upload whose commit already succeeded even when the post-hoc route lookup never settles', async () => {
    // The file has already reached 100% and the daemon already committed it
    // (both happen before this point) once retryDirect resolves -- everything
    // after that is diagnostics-only (a metric plus an advisory connection
    // status), not part of what the caller or the composer row is waiting on.
    // A getStats() call that stalls (a real, unbounded browser/WebRTC risk)
    // must never leave an already-finished upload's row stuck at 100% forever
    // instead of becoming a sendable attachment.
    FakePeerConnection.hangGetStats = true;
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const progress: number[] = [];

    const result = await uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('stalled-stats.txt', 'already committed'),
      onProgress: (value) => progress.push(value),
    });

    expect(result).toMatchObject({ ok: true, attachment: { id: 'direct-attachment' } });
    expect(progress.at(-1)).toBe(100);
  });

  it('establishes and then reuses an inert v2 lease for explicit diagnostics without file authority', async () => {
    const { probeDirectConnectivity } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);
    const stages: string[] = [];

    await expect(probeDirectConnectivity(
      ws,
      (diagnostics) => stages.push(diagnostics.stage),
      'server-1',
    )).resolves.toMatchObject({ route: 'lan_direct' });
    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });

    expect(stages).toEqual([
      DIRECT_CONNECTIVITY_PROBE_STAGE.CREATING_OFFER,
      DIRECT_CONNECTIVITY_PROBE_STAGE.EXCHANGING_CANDIDATES,
      DIRECT_CONNECTIVITY_PROBE_STAGE.CHECKING,
      DIRECT_CONNECTIVITY_PROBE_STAGE.DATA_CHANNEL_OPEN,
      DIRECT_CONNECTIVITY_PROBE_STAGE.VERIFYING,
      DIRECT_CONNECTIVITY_PROBE_STAGE.COMPLETE,
    ]);

    // Normal WsClient.send is deliberately a silent no-op while foreground
    // liveness is being probed. Direct request/response control must use the
    // open-socket throwing path instead, or LEASE_INIT disappears at stage 1.
    expect(ws.send).not.toHaveBeenCalled();
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    for (const message of sent.filter((entry) => entry.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER || entry.type === DIRECT_FILE_TRANSFER_MSG.LEASE_ICE)) {
      expect(message).not.toHaveProperty('authority');
      expect(message).not.toHaveProperty('previewHandle');
      expect(message).not.toHaveProperty('sessionName');
    }
  });

  it('reuses one bounded bootstrap health channel across repeated explicit probes', async () => {
    const { probeDirectConnectivity } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);

    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });
    const peer = FakePeerConnection.instances.at(-1)!;
    const bootstrap = peer.channels[0]!;

    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });

    expect(peer.connectionState).not.toBe('closed');
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(peer.channels.filter((channel) => channel.label.startsWith('imcodes-health-'))).toEqual([bootstrap]);
    expect(bootstrap.sent.filter((value) => (
      typeof value === 'string' && JSON.parse(value).type === DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PROBE
    ))).toHaveLength(2);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(1);
  });

  it('reinitializes once the isolated child reports transient recovery during peer replacement', async () => {
    vi.useFakeTimers();
    const { probeDirectConnectivity } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'runtime_recovering_once');

    const pending = probeDirectConnectivity(ws, undefined, 'server-1');
    await vi.advanceTimersByTimeAsync(Math.ceil(
      DIRECT_FILE_TRANSFER_LIMITS.RETRY_BACKOFF_MS[0]
        * (1 + DIRECT_FILE_TRANSFER_LIMITS.RETRY_MAX_POSITIVE_JITTER_RATIO),
    ));
    await expect(pending).resolves.toMatchObject({ route: 'lan_direct' });

    expect(FakePeerConnection.instances).toHaveLength(2);
    expect(FakePeerConnection.instances[0]?.connectionState).toBe('closed');
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2);
  });

  it('invalidates an unanswered LEASE_INIT on socket loss and immediately starts fresh after reconnect', async () => {
    const { probeDirectConnectivity, DirectFileTransferFailure } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emitCapabilitySnapshot } = createWs(directCapabilities, 'drop_first_lease_ready');

    const stale = probeDirectConnectivity(ws, undefined, 'server-1');
    await vi.waitFor(() => {
      expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    });

    emitCapabilitySnapshot(null);
    // Reconnect and retry before the stale promise's rejection/finally
    // microtasks run. This pins the ownership-slot race that previously let an
    // old finally erase the new creating promise.
    emitCapabilitySnapshot(directCapabilities);
    const fresh = probeDirectConnectivity(ws, undefined, 'server-1');
    await expect(stale).rejects.toEqual(expect.objectContaining({
      name: DirectFileTransferFailure.name,
      code: DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED,
      retryable: true,
    }));

    await expect(fresh).resolves.toMatchObject({ route: 'lan_direct' });
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
  });

  it('invalidates an unanswered lease SDP exchange instead of retaining peerCreating across reconnect', async () => {
    const { probeDirectConnectivity } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emitCapabilitySnapshot } = createWs(directCapabilities, 'drop_first_lease_answer');

    const stale = probeDirectConnectivity(ws, undefined, 'server-1');
    await vi.waitFor(() => {
      expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(1);
    });

    emitCapabilitySnapshot(null);
    emitCapabilitySnapshot(directCapabilities);
    const fresh = probeDirectConnectivity(ws, undefined, 'server-1');
    await expect(stale).rejects.toMatchObject({
      code: DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED,
      retryable: true,
    });

    await expect(fresh).resolves.toMatchObject({ route: 'lan_direct' });
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2);
    expect(FakePeerConnection.instances.at(0)?.connectionState).toBe('closed');
  });

  it('times out a WebKit createOffer stall and rebuilds without restarting the app', async () => {
    vi.useFakeTimers();
    const { probeDirectConnectivity } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);
    FakePeerConnection.hangCreateOffer = true;

    const stalled = probeDirectConnectivity(ws, undefined, 'server-1');
    const rejected = expect(stalled).rejects.toMatchObject({
      code: DIRECT_FILE_TRANSFER_ERROR.NEGOTIATION_TIMEOUT,
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS);
    await rejected;
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(FakePeerConnection.instances[0]?.connectionState).toBe('closed');
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(0);

    FakePeerConnection.hangCreateOffer = false;
    const recovered = probeDirectConnectivity(ws, undefined, 'server-1');
    await vi.advanceTimersByTimeAsync(0);
    await expect(recovered).resolves.toMatchObject({ route: 'lan_direct' });
    expect(FakePeerConnection.instances).toHaveLength(2);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(1);
  });

  it('times out a WebKit setRemoteDescription stall and rebuilds the poisoned peer', async () => {
    vi.useFakeTimers();
    const { probeDirectConnectivity } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);
    FakePeerConnection.hangSetRemoteDescription = true;

    const stalled = probeDirectConnectivity(ws, undefined, 'server-1');
    const rejected = expect(stalled).rejects.toMatchObject({
      code: DIRECT_FILE_TRANSFER_ERROR.NEGOTIATION_TIMEOUT,
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS);
    await rejected;
    expect(FakePeerConnection.instances[0]?.connectionState).toBe('closed');

    FakePeerConnection.hangSetRemoteDescription = false;
    const recovered = probeDirectConnectivity(ws, undefined, 'server-1');
    await vi.advanceTimersByTimeAsync(0);
    await expect(recovered).resolves.toMatchObject({ route: 'lan_direct' });
    expect(FakePeerConnection.instances).toHaveLength(2);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2);
  });

  it('replaces an established idle lease peer after daemon generation replacement', async () => {
    const { probeDirectConnectivity } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emitCapabilitySnapshot } = createWs(directCapabilities);

    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });
    const stalePeer = FakePeerConnection.instances.at(-1)!;

    // WsClient emits this null snapshot on daemon.disconnected/reconnected even
    // though the browser↔Server socket itself remains open during an upgrade.
    emitCapabilitySnapshot(null);
    expect(stalePeer.connectionState).toBe('closed');

    emitCapabilitySnapshot(directCapabilities);
    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });

    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2);
    expect(FakePeerConnection.instances.at(-1)).not.toBe(stalePeer);
  });

  it('falls back to HTTP when the control socket is absent instead of silently waiting for direct timeouts', async () => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback, FILE_UPLOAD_TRANSPORT_MODE } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities, 'control_socket_closed');
    const modes: string[] = [];

    const pending = uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('socket-closed.txt', 'relay me'),
      onMode: (mode) => modes.push(mode),
    });
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(pending).resolves.toMatchObject({ attachment: { id: 'relay-attachment' } });
    expect(modes).toEqual(expect.arrayContaining([
      FILE_UPLOAD_TRANSPORT_MODE.CONNECTING,
      FILE_UPLOAD_TRANSPORT_MODE.FALLING_BACK,
      FILE_UPLOAD_TRANSPORT_MODE.RELAY,
    ]));
    expect(apiMocks.uploadFile).toHaveBeenCalledOnce();
  });

  it('ICE-restarts a disconnected long-lived mobile peer instead of reusing its dead channel path', async () => {
    const { probeDirectConnectivity } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);

    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });
    const peer = FakePeerConnection.instances.at(-1)!;
    peer.connectionState = 'disconnected';
    peer.dispatchEvent(new Event('connectionstatechange'));

    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });

    expect(peer.restartIce).toHaveBeenCalledOnce();
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)).toHaveLength(2);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
  });

  it('re-initializes after a second mobile disconnect without awaiting its own peer promise', async () => {
    const { probeDirectConnectivity } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);

    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });
    const expiredPeer = FakePeerConnection.instances.at(-1)!;

    expiredPeer.connectionState = 'disconnected';
    expiredPeer.dispatchEvent(new Event('connectionstatechange'));
    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });
    expect(expiredPeer.restartIce).toHaveBeenCalledOnce();

    expiredPeer.connectionState = 'disconnected';
    expiredPeer.dispatchEvent(new Event('connectionstatechange'));
    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });

    expect(expiredPeer.connectionState).toBe('closed');
    expect(FakePeerConnection.instances).toHaveLength(2);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
  });

  it('does not misreport a lagging peer connection state as an unavailable runtime', async () => {
    const { probeDirectConnectivity } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    FakePeerConnection.keepConnectingAfterAnswer = true;

    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });
    expect(FakePeerConnection.instances.at(-1)?.connectionState).toBe('new');
  });

  it('renews a retained warm lease before idle expiry without replacing its healthy peer', async () => {
    vi.useFakeTimers();
    const { prewarmDirectFileLease, uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);
    const release = prewarmDirectFileLease(ws, 'server-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    const retainedPeer = FakePeerConnection.instances[0]!;

    await vi.advanceTimersByTimeAsync(
      DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS
        - DIRECT_FILE_TRANSFER_LIMITS.LEASE_RENEW_LEAD_MS + 1,
    );
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND)).toHaveLength(1);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    expect(retainedPeer.connectionState).not.toBe('closed');
    expect(FakePeerConnection.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(
      DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS
        - DIRECT_FILE_TRANSFER_LIMITS.LEASE_RENEW_LEAD_MS + 1,
    );
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND)).toHaveLength(2);
    expect(FakePeerConnection.instances).toHaveLength(1);

    const bytes = new TextEncoder().encode('after-idle');
    const file = {
      name: 'after-idle.txt', type: 'text/plain', size: bytes.byteLength,
      slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
    } as unknown as File;
    const pending = uploadFileDirect(ws, file, id(), undefined, undefined, undefined, undefined, 'server-1');
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toMatchObject({ ok: true });

    // The mounted surface retained the exact healthy lease+peer pair, so the
    // upload neither waits for expiry recovery nor opens another peer.
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    expect(FakePeerConnection.instances).toHaveLength(1);
    release?.();
  });

  it('binds trickled ICE to the renewed generation and never the retired peer', async () => {
    vi.useFakeTimers();
    const { prewarmDirectFileLease, uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emit } = createWs(directCapabilities, 'success', {
      idleWindowMs: DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS,
      rebindDaemonGeneration: 2,
    });
    const release = prewarmDirectFileLease(ws, 'server-1');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(
      DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS
        - DIRECT_FILE_TRANSFER_LIMITS.LEASE_RENEW_LEAD_MS + 1,
    );

    expect(FakePeerConnection.instances).toHaveLength(2);
    const expiredPeer = FakePeerConnection.instances[0]!;
    const peer = FakePeerConnection.instances[1]!;
    expect(expiredPeer.connectionState).toBe('closed');

    const second = uploadFileDirect(
      ws,
      createUploadFile('second.txt', 'second'),
      id(),
      undefined,
      undefined,
      undefined,
      undefined,
      'server-1',
    );
    await vi.advanceTimersByTimeAsync(0);
    await expect(second).resolves.toMatchObject({ ok: true });

    expect(FakePeerConnection.instances).toHaveLength(2);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND)).toHaveLength(1);
    const before = sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_ICE).length;
    peer.emitIceCandidate('candidate:31 1 UDP 1 10.0.0.2 5001 typ host');
    peer.emitIceCandidate('candidate:32 1 UDP 1 10.0.0.3 5002 typ host');
    await vi.advanceTimersByTimeAsync(0);
    const outbound = sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_ICE).slice(before);
    expect(outbound).toHaveLength(2);
    expect(new Set(outbound.map((message) => message.requestId)).size).toBe(1);

    const current = outbound[0]!;
    const liveCandidate = 'candidate:39 1 UDP 1 198.51.100.95 49201 typ relay raddr 0.0.0.0 rport 0';
    const emitCandidate = (leaseGeneration: number, candidate: string) => emit({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_ICE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: current.serverId,
      browserTabId: current.browserTabId,
      leaseId: current.leaseId,
      leaseGeneration,
      daemonGeneration: current.daemonGeneration,
      requestId: current.requestId,
      candidate,
      mid: '0',
    });
    emitCandidate(current.leaseGeneration as number, liveCandidate);
    await vi.advanceTimersByTimeAsync(0);
    expect(peer.addedCandidates).toContainEqual(expect.objectContaining({ candidate: liveCandidate }));

    const staleCandidate = 'candidate:40 1 UDP 1 10.9.9.9 6001 typ host';
    emitCandidate((current.leaseGeneration as number) + 1, staleCandidate);
    await vi.advanceTimersByTimeAsync(0);
    expect(peer.addedCandidates).not.toContainEqual(expect.objectContaining({ candidate: staleCandidate }));
    release?.();
  });

  it('uses the server idle deadline from LEASE_INIT even when READY/SDP are delayed', async () => {
    vi.useFakeTimers();
    const { prewarmDirectFileLease, uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'success', {
      readyDelayMs: 4 * 60 * 1000,
      idleWindowMs: 5 * 60 * 1000,
    });
    const release = prewarmDirectFileLease(ws, 'server-1');
    // READY reaches the browser after four minutes, leaving only one minute
    // of server authority. A client-relative timer here would incorrectly
    // keep this lease alive until minute nine.
    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(60_000);

    const bytes = new TextEncoder().encode('fresh-authority');
    const file = {
      name: 'fresh-authority.txt', type: 'text/plain', size: bytes.byteLength,
      slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
    } as unknown as File;
    const pending = uploadFileDirect(ws, file, id(), undefined, undefined, undefined, undefined, 'server-1');
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toMatchObject({ ok: true });

    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
    release?.();
  });

  it('retains a reusable peer through a fresh terminal idle deadline after a long active operation', async () => {
    vi.useFakeTimers();
    const { uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'terminal_committed', {
      // A short window models the real >5-minute case without allowing the
      // no-progress watchdog to fire during this focused fake-timer test.
      idleWindowMs: 100,
      terminalDelayMs: 101,
    });
    const makeFile = (name: string) => {
      const bytes = new TextEncoder().encode(name);
      return {
        name, type: 'text/plain', size: bytes.byteLength,
        slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
      } as unknown as File;
    };

    const first = uploadFileDirect(ws, makeFile('long.txt'), id(), undefined, undefined, undefined, undefined, 'server-1');
    await vi.advanceTimersByTimeAsync(101);
    await expect(first).resolves.toMatchObject({ attachment: { id: 'terminal-committed' } });

    // The original authority expired at t=100 while the operation was active.
    // The terminal's fresh t=201 deadline must preserve the current lease for
    // this next click rather than clearing it from the initial READY deadline.
    await vi.advanceTimersByTimeAsync(49);
    const second = uploadFileDirect(ws, makeFile('reused.txt'), id(), undefined, undefined, undefined, undefined, 'server-1');
    await vi.advanceTimersByTimeAsync(101);
    await expect(second).resolves.toMatchObject({ attachment: { id: 'terminal-committed' } });

    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    expect(FakePeerConnection.instances).toHaveLength(1);
  });

  it('keeps the lease alive for a late Server terminal after a data-plane upload ACK', async () => {
    vi.useFakeTimers();
    const { uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'ack_then_late_terminal', {
      idleWindowMs: 100,
      terminalDelayMs: 101,
    });
    const makeFile = (name: string) => {
      const bytes = new TextEncoder().encode(name);
      return {
        name, type: 'text/plain', size: bytes.byteLength,
        slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
      } as unknown as File;
    };

    const first = uploadFileDirect(ws, makeFile('ack.txt'), id(), undefined, undefined, undefined, undefined, 'server-1');
    await vi.advanceTimersByTimeAsync(0);
    await expect(first).resolves.toMatchObject({ attachment: { id: 'direct-attachment' } });
    // The data-plane ACK has already removed its per-attempt control listener.
    // The grace observer must own the terminal at t=101, after the original
    // authority deadline at t=100.
    await vi.advanceTimersByTimeAsync(101);

    const second = uploadFileDirect(ws, makeFile('reused-after-terminal.txt'), id(), undefined, undefined, undefined, undefined, 'server-1');
    await vi.advanceTimersByTimeAsync(0);
    await expect(second).resolves.toMatchObject({ attachment: { id: 'direct-attachment' } });

    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    expect(FakePeerConnection.instances).toHaveLength(1);
  });

  it('keeps authorized data-plane generation while rebind status uses the new control generation', async () => {
    const { downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const writer = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
    const destination = { handle: { createWritable: vi.fn().mockResolvedValue(writer) } };
    const { ws, sent, emitCapabilitySnapshot } = createWs(directCapabilities, 'download_hold_rebind', {
      rebindDaemonGeneration: 2,
    });
    const pending = downloadPreviewWithDirectFallback({
      ws, serverId: 'server-1', previewHandle: 'preview-old-generation', destination,
    });
    await vi.waitFor(() => expect(
      FakePeerConnection.instances.at(-1)?.channels.some((channel) => channel.label.startsWith('imcodes-op-') && channel.sent.some((value) => (
        typeof value === 'string' && JSON.parse(value).type === DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT
      ))),
    ).toBe(true));
    const init = sent.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)!;
    const channel = FakePeerConnection.instances.at(-1)!.channels.find((candidate) => candidate.label.startsWith('imcodes-op-'))!;

    emitCapabilitySnapshot();
    await vi.waitFor(() => expect(sent.some((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY)).toBe(true));
    const status = sent.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY)!;
    expect(status.daemonGeneration).toBe(2);

    // The old daemon peer continues the in-flight channel. A new control
    // generation must not rewrite its authority-bound CREDIT/COMMIT binding.
    channel.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([1, 2, 3]) }));
    await vi.waitFor(() => expect(writer.write).toHaveBeenCalledOnce());
    channel.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        type: DIRECT_FILE_TRANSFER_DATA_MSG.FINISH,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        ...controlBinding(init),
        totalBytes: 3,
      }),
    }));
    await expect(pending).resolves.toBeUndefined();

    const dataMessages = channel.sent
      .filter((value): value is string => typeof value === 'string')
      .map((value) => JSON.parse(value) as Record<string, unknown>);
    expect(dataMessages.filter((message) => message.type === DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT)).toEqual(
      expect.arrayContaining([expect.objectContaining({ daemonGeneration: 1 })]),
    );
    expect(dataMessages).toContainEqual(expect.objectContaining({
      type: DIRECT_FILE_TRANSFER_DATA_MSG.DOWNLOAD_COMMITTED,
      daemonGeneration: 1,
    }));
  });

  it('keeps cancellation grace through the original expiry for a late canceled terminal', async () => {
    vi.useFakeTimers();
    const { downloadPreviewWithDirectFallback, uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const writer = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
    const destination = { handle: { createWritable: vi.fn().mockResolvedValue(writer) } };
    const { ws, sent, emit } = createWs(directCapabilities, 'download_hold_rebind', { idleWindowMs: 100 });
    const controller = new AbortController();
    const canceled = downloadPreviewWithDirectFallback({
      ws, serverId: 'server-1', previewHandle: 'cancel-preview', destination, signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(sent.some((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toBe(true));
    controller.abort();
    await expect(canceled).rejects.toMatchObject({ code: DIRECT_FILE_TRANSFER_ERROR.CANCELED });
    const cancel = sent.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.CANCEL)!;
    expect(cancel.daemonGeneration).toBe(1);

    await vi.advanceTimersByTimeAsync(101);
    emit({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      ...controlBinding(cancel),
      state: 'canceled',
      idleExpiresAt: Date.now() + 100,
    });

    const bytes = new TextEncoder().encode('after-cancel');
    const file = {
      name: 'after-cancel.txt', type: 'text/plain', size: bytes.byteLength,
      slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
    } as unknown as File;
    const next = uploadFileDirect(ws, file, id(), undefined, undefined, undefined, undefined, 'server-1');
    await vi.advanceTimersByTimeAsync(0);
    await expect(next).resolves.toMatchObject({ attachment: { id: 'direct-attachment' } });
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
  });

  it('applies a server operation-error idle deadline before failing the attempt', async () => {
    vi.useFakeTimers();
    const { uploadFileDirect } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities, 'error_after_expiry', {
      idleWindowMs: 100,
      terminalDelayMs: 101,
    });
    const makeFile = (name: string) => {
      const bytes = new TextEncoder().encode(name);
      return {
        name, type: 'text/plain', size: bytes.byteLength,
        slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
      } as unknown as File;
    };

    const first = uploadFileDirect(ws, makeFile('first-error.txt'), id(), undefined, undefined, undefined, undefined, 'server-1');
    // Attach the rejection assertion before advancing fake time: the server error
    // is intentionally delivered by the timer below.
    const firstRejected = expect(first).rejects.toMatchObject({ code: DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED });
    await vi.advanceTimersByTimeAsync(101);
    await firstRejected;

    const second = uploadFileDirect(ws, makeFile('reuse-after-error.txt'), id(), undefined, undefined, undefined, undefined, 'server-1');
    const secondRejected = expect(second).rejects.toMatchObject({ code: DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED });
    await vi.advanceTimersByTimeAsync(101);
    await secondRejected;
    expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
  });


  /**
   * RED — upload-direction progress is invisible to the sender.
   *
   * CREDIT is the only receiver->sender signal in the protocol and its
   * validator rejects anything that is not DOWNLOAD
   * (shared/direct-file-transfer.ts, CREDIT branch). CREDIT is emitted only by
   * the browser and consumed only by the daemon, so on an UPLOAD the daemon
   * never tells the browser anything until FINISH. The sender's entire notion
   * of "is this still working" is therefore `channel.bufferedAmount`, and
   * `waitForBufferedAmount` fails the transfer if a single drain to the low
   * water mark takes longer than NO_PROGRESS_TIMEOUT_MS.
   *
   * That conflates "the peer is slow" with "the peer is gone". A receiver that
   * is steadily committing bytes — just slower than one timeout window per
   * drain — is killed even though the transfer is advancing the whole time.
   */
  it('does not fail an upload that is still making progress, only slower than one drain window', async () => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const file = createLargeUploadFile('large.bin', 50 * 1024 * 1024);

    // Model a receiver that never stops committing but drains slowly: each
    // send adds to the send queue, and the queue is relieved on a cadence
    // longer than one NO_PROGRESS window. Progress never actually stalls.
    const drainPeriodMs = DIRECT_FILE_TRANSFER_LIMITS.NO_PROGRESS_TIMEOUT_MS + 5_000;
    let drainTimer: ReturnType<typeof setInterval> | null = null;
    let commitTimer: ReturnType<typeof setInterval> | null = null;
    // Commits land well inside one no-progress window; drains do not.
    const commitPeriodMs = Math.floor(DIRECT_FILE_TRANSFER_LIMITS.NO_PROGRESS_TIMEOUT_MS / 5);
    let maxBufferedSeen = 0;
    let sendCount = 0;
    // Wrap, do not replace: createWs installed the control-plane responder on
    // this same hook, and dropping it silently pushes the upload onto the HTTP
    // fallback so the direct path under test never runs.
    const innerOnDataChannel = FakePeerConnection.onDataChannel;
    let uploadBinding: Record<string, unknown> | null = null;
    let committed = 0;
    FakePeerConnection.onDataChannel = (channel, value) => {
      innerOnDataChannel?.(channel, value);
      if (typeof value === 'string') {
        // Capture the attempt binding the browser is using so the fake daemon
        // can address its commit reports back at the same attempt.
        try {
          const payload = JSON.parse(value) as Record<string, unknown>;
          if (payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD && payload.attemptId) {
            uploadBinding = {
              serverId: payload.serverId,
              browserTabId: payload.browserTabId,
              leaseId: payload.leaseId,
              leaseGeneration: payload.leaseGeneration,
              daemonGeneration: payload.daemonGeneration,
              requestId: payload.requestId,
              attemptId: payload.attemptId,
              attempt: payload.attempt,
              direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
              operationId: payload.operationId,
            };
          }
        } catch { /* not a control frame */ }
        return;
      }
      sendCount += 1;
      channel.bufferedAmount += DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES;
      maxBufferedSeen = Math.max(maxBufferedSeen, channel.bufferedAmount);
      if (!commitTimer) {
        // A receiver that is committing steadily reports often — every durable
        // write — even while its send queue drains slowly. Tying the two
        // together would model a peer that only confirms once per drain, which
        // is not the reported situation.
        commitTimer = setInterval(() => {
          // A receiver that is genuinely committing keeps up with what it has
          // been handed; it is the QUEUE DRAIN that is slow here, not the disk.
          // Reporting a fixed trickle instead would model a receiver falling
          // permanently behind, which the in-flight bound is supposed to stop.
          committed = sendCount * DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES;
          if (uploadBinding) {
            const frame = {
              type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
              protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
              ...uploadBinding,
              creditBytes: DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES,
              committedBytes: committed,
            };
            channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
          }
        }, commitPeriodMs);
      }
      if (!drainTimer) {
        drainTimer = setInterval(() => {
          channel.bufferedAmount = 0;
          channel.bufferedAmountLowThreshold = 0;
          channel.dispatchEvent(new Event('bufferedamountlow'));
        }, drainPeriodMs);
      }
    };

    try {
      const upload = uploadFileWithDirectFallback({ ws, serverId: 'server-1', file });
      const settled = upload.then(() => 'resolved' as const, (error) => error);
      // Enough virtual time for every chunk to clear: each backpressure wait
      // costs one drain period, and 50 MB at 64 KiB is 800 chunks.
      for (let i = 0; i < 120; i++) await vi.advanceTimersByTimeAsync(drainPeriodMs);
      await settled;
      // The outcome alone proves nothing: when direct fails, HTTP relay picks
      // the upload up and the caller still sees success. What must be asserted
      // is that the DIRECT path survived — otherwise a 50 MB upload silently
      // re-sends every byte over the relay, which is the "it takes forever"
      // the user reports.
      expect(
        maxBufferedSeen,
        'the scenario must actually reach the upload backpressure high-water mark',
      ).toBeGreaterThan(DIRECT_FILE_TRANSFER_LIMITS.UPLOAD_CHANNEL_BUFFER_HIGH_WATER_BYTES);
      expect(
        apiMocks.uploadFile,
        'a receiver that keeps committing must not push the upload onto the HTTP relay',
      ).not.toHaveBeenCalled();
      expect(sendCount, 'the direct pump must deliver every chunk').toBe(file.size / DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES);
    } finally {
      if (drainTimer) clearInterval(drainTimer);
      if (commitTimer) clearInterval(commitTimer);
    }
  }, 30_000);


  /**
   * RED-A — a healthy peer left behind by a successful probe must carry the
   * next upload.
   *
   * Reported symptom: on the same machine the Daemon status view's direct
   * connectivity check completes in well under a second, but an upload started
   * right afterwards takes a long time to establish. That asymmetry points at
   * state reuse rather than the network: `brokers` is a
   * `WeakMap<WsClient, Map<serverId, Lease>>`, so reuse requires the SAME
   * WsClient object AND the same serverId string. The probe's `finally` only
   * calls `release()` and deliberately does not tear the peer down on success,
   * so the lease/peer should still be there for the upload.
   *
   * This test holds the identity inputs constant on purpose. If it passes, the
   * reuse contract itself is sound and the production gap must be that the two
   * call sites (SubSessionBar's probe vs SessionControls' upload) do not hand
   * in the same WsClient instance / serverId — which is a wiring defect, not a
   * protocol one. If it fails, reuse is broken in the broker itself.
   */
  /**
   * A — name the state that is lost between a fast probe and a slow upload.
   *
   * The daemon connectivity probe completes in well under a second on the same
   * machine, yet an upload started afterwards can take far longer to establish.
   * Establishment reported nothing between "lease reused" and "bytes flowing",
   * so the two cases were indistinguishable from the outside. This drives the
   * documented state transitions and asserts the REASON the peer was reused or
   * rebuilt, which is the thing that actually differs.
   */
  /** A new daemon generation makes the renewal peer boundary explicit. */
  it('rebuilds the transport when the renewed lease reports a different daemon generation', async () => {
    vi.useFakeTimers();
    const { prewarmDirectFileLease, uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { DIRECT_FILE_TRANSFER_CLIENT_METRIC, DIRECT_FILE_TRANSFER_PEER_REASON } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities, undefined, { rebindDaemonGeneration: 2 });

    const peerReasons: string[] = [];
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation((...args: unknown[]) => {
      const payload = args[1] as { metric?: string; reason?: string } | undefined;
      if (payload?.metric === DIRECT_FILE_TRANSFER_CLIENT_METRIC.PEER && payload.reason) peerReasons.push(payload.reason);
    });

    const release = prewarmDirectFileLease(ws, 'server-1');
    try {
      await vi.advanceTimersByTimeAsync(0);
      const peersAfterPrewarm = FakePeerConnection.instances.length;

      // The renewal observes that the daemon came back as a new generation.
      await vi.advanceTimersByTimeAsync(
        DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS
          - DIRECT_FILE_TRANSFER_LIMITS.LEASE_RENEW_LEAD_MS + 1_000,
      );
      expect(
        peerReasons,
        'generation replacement must cold-build the peer while the surface remains mounted',
      ).toContain(DIRECT_FILE_TRANSFER_PEER_REASON.BUILT_COLD);
      expect(FakePeerConnection.instances.length).toBeGreaterThan(peersAfterPrewarm);

      const before = peerReasons.length;
      await uploadFileWithDirectFallback({
        ws,
        serverId: 'server-1',
        file: createUploadFile('new-generation.txt', 'gen'),
      });

      expect(
        peerReasons.slice(before),
        'the upload should use the already-prewarmed replacement peer',
      ).toContain(DIRECT_FILE_TRANSFER_PEER_REASON.REUSED);
    } finally {
      debugSpy.mockRestore();
      release?.();
    }
  }, 20_000);

  /**
   * The reported failure: a 50 MB upload loses its transport partway and the
   * whole file is re-sent. Resume means the replacement attempt starts at the
   * offset the RECEIVER confirmed durable, and the prefix is never read again.
   *
   * The receiver here is deliberately asynchronous — commits are reported from
   * a timer, exactly as a real peer's `message` events arrive on a later task.
   * A synchronous commit report is not a faithful peer: it lands inside
   * `channel.send()`, before the pump has recorded what it handed over, and
   * makes the transfer fail on an ordering that no real transport can produce.
   */
  it('resumes an interrupted upload from the receiver-confirmed offset and never re-sends the prefix', async () => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const chunk = DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES;
    const { file, slices } = createRecordingUploadFile('resume.bin', 50 * 1024 * 1024);

    const starts: Array<number | undefined> = [];
    const sliceMarks: number[] = [];
    let binding: Record<string, unknown> | null = null;
    let currentChannel: FakeDataChannel | null = null;
    let attemptBase = 0;
    let attemptSent = 0;
    let committed = 0;
    let committedAtDrop = 0;
    let dropped = false;
    let tick: ReturnType<typeof setInterval> | null = null;

    // Wrap, do not replace: createWs installed the responder that answers
    // START with ACCEPTED and FINISH with UPLOAD_COMMITTED. Dropping it makes
    // the direct path fail and the assertions below pass for the wrong reason.
    const inner = FakePeerConnection.onDataChannel;
    FakePeerConnection.onDataChannel = (channel, value) => {
      inner?.(channel, value);
      if (typeof value === 'string') {
        try {
          const payload = JSON.parse(value) as Record<string, unknown>;
          if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.START
            && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) {
            starts.push(payload.resumeOffset as number | undefined);
            sliceMarks.push(slices.length);
            attemptBase = (payload.resumeOffset as number | undefined) ?? 0;
            attemptSent = 0;
            currentChannel = channel;
            binding = {
              serverId: payload.serverId, browserTabId: payload.browserTabId,
              leaseId: payload.leaseId, leaseGeneration: payload.leaseGeneration,
              daemonGeneration: payload.daemonGeneration, requestId: payload.requestId,
              attemptId: payload.attemptId, attempt: payload.attempt,
              direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, operationId: payload.operationId,
            };
          }
        } catch { /* not a control frame */ }
        return;
      }
      currentChannel = channel;
      attemptSent += chunk;
      channel.bufferedAmount += chunk;
      if (tick) return;
      tick = setInterval(() => {
        const ch = currentChannel;
        if (!ch || ch.readyState !== 'open' || !binding) return;
        ch.bufferedAmount = 0;
        ch.dispatchEvent(new Event('bufferedamountlow'));
        const next = Math.min(file.size, attemptBase + attemptSent);
        if (next <= committed) return;
        committed = next;
        ch.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            ...binding,
            creditBytes: DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES,
            committedBytes: committed,
          }),
        }));
        // Kill the transport exactly once: after a positive prefix is durable
        // on the far side, and before any terminal frame.
        if (!dropped && committed > 0 && committed < file.size) {
          dropped = true;
          committedAtDrop = committed;
          ch.close();
        }
      }, 5);
    };

    try {
      const upload = uploadFileWithDirectFallback({ ws, serverId: 'server-1', file });
      const settled = upload.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
      for (let i = 0; i < 1_200; i++) await vi.advanceTimersByTimeAsync(5);
      const outcome = await settled;

      expect(dropped, 'the scenario must actually lose the transport mid-transfer').toBe(true);
      expect(starts.length, 'the first attempt must be retryable — a replacement attempt must start').toBeGreaterThanOrEqual(2);
      expect(starts[0], 'a fresh upload must not advertise a resume offset').toBeUndefined();
      expect(starts[1], 'the replacement must resume at exactly what the receiver confirmed').toBe(committedAtDrop);

      const resumed = slices.slice(sliceMarks[1]);
      expect(resumed.length, 'the replacement attempt must actually send data').toBeGreaterThan(0);
      expect(resumed[0].start, 'the first byte of the replacement must be the resume boundary').toBe(committedAtDrop);
      expect(
        resumed.filter((r) => r.start < committedAtDrop),
        'no byte below the confirmed offset may be read again — that is the whole-file restart being fixed',
      ).toEqual([]);
      expect(
        Math.max(...resumed.map((r) => r.end)),
        'the replacement must carry the transfer to the end of the file',
      ).toBe(file.size);

      expect(apiMocks.uploadFile, 'a resumable direct failure must not fall back to the HTTP relay').not.toHaveBeenCalled();
      expect(outcome.ok, 'the resumed upload must succeed').toBe(true);
      expect(
        (outcome as { v: { attachment?: { id?: string } } }).v?.attachment?.id,
        'success must come from the direct path, not from a relay upload',
      ).toBe('direct-attachment');
    } finally {
      if (tick) clearInterval(tick);
      FakePeerConnection.onDataChannel = inner;
    }
  }, 60_000);

  /**
   * The reported symptom was throughput, not correctness: P2P uploads landed
   * at a small fraction of both the link's and the disk's actual speed (well
   * under a plain `scp` on the same link). `pumpUpload` read exactly one
   * chunk via `File.slice(...).arrayBuffer()`, awaited it, sent it, and only
   * THEN read the next chunk -- serializing each chunk's read latency behind
   * the previous chunk's send, on top of network time, every single chunk of
   * the whole file. That per-chunk round trip is not free for a real on-disk
   * File (a browser typically has to go fetch the bytes from its own file/
   * blob storage to satisfy it), and paying it serially, chunk after chunk,
   * is what capped this loop's throughput independent of how fast the
   * network or the disk actually are on their own.
   *
   * Proven by call order rather than by timing: the read for chunk N+1 must
   * already have been issued by the time chunk N is handed to the channel,
   * so that (in production) its latency overlaps chunk N's network time
   * instead of stacking after it. This is true regardless of how fast the
   * mocked `arrayBuffer()` resolves, because the ORDER of the synchronous
   * `file.slice(...)` call relative to `channel.send(...)` is a direct,
   * deterministic consequence of the pump's control flow around its `await`
   * points, not of any injected delay.
   */
  it('reads the next chunk while the current one is still in flight, instead of serializing disk reads behind network sends', async () => {
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const chunk = DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES;
    const file = createLargeUploadFile('pipeline.bin', chunk * 4);

    const events: string[] = [];
    let sliceIndex = 0;
    const innerSlice = (file as unknown as { slice: (s: number, e: number) => { arrayBuffer(): Promise<ArrayBuffer> } }).slice;
    Object.defineProperty(file, 'slice', {
      value: (start: number, end: number) => {
        events.push(`slice:${sliceIndex++}`);
        return innerSlice(start, end);
      },
      configurable: true,
      writable: true,
    });

    let sendIndex = 0;
    const inner = FakePeerConnection.onDataChannel;
    FakePeerConnection.onDataChannel = (channel, value) => {
      inner?.(channel, value);
      if (typeof value !== 'string') events.push(`send:${sendIndex++}`);
    };

    try {
      await expect(uploadFileWithDirectFallback({ ws, serverId: 'server-1', file })).resolves.toMatchObject({
        attachment: { id: 'direct-attachment' },
      });
    } finally {
      FakePeerConnection.onDataChannel = inner;
    }

    expect(events).toEqual([
      'slice:0',
      'slice:1', 'send:0',
      'slice:2', 'send:1',
      'slice:3', 'send:2',
      'send:3',
    ]);
  });

  /**
   * RED — the browser accepts a commit report on requestId + attemptId alone.
   *
   * The daemon validates the FULL attempt tuple before it acts on a frame
   * (`sameAttempt`), so the browser is the asymmetric weak side: a frame that
   * is well formed and carries the right requestId/attemptId but belongs to a
   * different daemon generation, lease, operation, direction or attempt is
   * still trusted, and its offset becomes the resume boundary a later attempt
   * starts from. That is an authorization bypass on the exact value that
   * decides which bytes are never sent again.
   *
   * Asserted through the resume boundary rather than through an internal
   * counter: the replacement attempt must resume at what the LEGITIMATE report
   * confirmed, never at what the mis-bound one claimed.
   */
  /**
   * Direction is guarded in two places: the shared attempt-binding comparison,
   * and an explicit `direction === UPLOAD` test inside the CREDIT branch. A
   * mis-directed CREDIT is therefore caught twice, and no single mutant on
   * either guard can be killed by it.
   *
   * This case can only be caught by the binding comparison, because it is not
   * a CREDIT at all: a well-formed ERROR frame belonging to the DOWNLOAD
   * direction must not be able to kill an upload that is progressing normally.
   */
  it('ignores a well-formed frame from the other direction instead of letting it fail the upload', async () => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const chunk = DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES;
    const file = createLargeUploadFile('cross-direction.bin', ACK_FILE_BYTES);

    let binding: Record<string, unknown> | null = null;
    let currentChannel: FakeDataChannel | null = null;
    let injected = false;
    let sent = 0;
    let committed = 0;
    let tick: ReturnType<typeof setInterval> | null = null;

    const inner = FakePeerConnection.onDataChannel;
    FakePeerConnection.onDataChannel = (channel, value) => {
      inner?.(channel, value);
      if (typeof value === 'string') {
        try {
          const payload = JSON.parse(value) as Record<string, unknown>;
          if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.START
            && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) {
            currentChannel = channel;
            binding = {
              serverId: payload.serverId, browserTabId: payload.browserTabId,
              leaseId: payload.leaseId, leaseGeneration: payload.leaseGeneration,
              daemonGeneration: payload.daemonGeneration, requestId: payload.requestId,
              attemptId: payload.attemptId, attempt: payload.attempt,
              direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, operationId: payload.operationId,
            };
          }
        } catch { /* not a control frame */ }
        return;
      }
      currentChannel = channel;
      sent += chunk;
      channel.bufferedAmount += chunk;
      if (tick) return;
      tick = setInterval(() => {
        const ch = currentChannel;
        if (!ch || ch.readyState !== 'open' || !binding) return;
        ch.bufferedAmount = 0;
        ch.dispatchEvent(new Event('bufferedamountlow'));
        // A healthy receiver keeps confirming; without this the in-flight
        // bound legitimately stalls the pump and the test proves nothing.
        const next = Math.min(file.size, sent);
        if (next > committed) {
          committed = next;
          ch.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({
              type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
              protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
              ...binding,
              creditBytes: DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES,
              committedBytes: committed,
            }),
          }));
        }
        if (!injected) {
          injected = true;
          ch.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({
              type: DIRECT_FILE_TRANSFER_DATA_MSG.ERROR,
              protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
              ...binding,
              direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
              error: DIRECT_FILE_TRANSFER_ERROR.WRITE_FAILED,
            }),
          }));
        }
      }, 5);
    };

    try {
      const upload = uploadFileWithDirectFallback({ ws, serverId: 'server-1', file });
      const settled = upload.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
      for (let i = 0; i < 400; i++) await vi.advanceTimersByTimeAsync(5);
      const outcome = await settled;

      expect(injected, 'the cross-direction frame must actually be delivered').toBe(true);
      expect(outcome.ok, 'a frame bound to the other direction must not settle this upload').toBe(true);
      expect(apiMocks.uploadFile, 'and must not push it onto the HTTP relay').not.toHaveBeenCalled();
    } finally {
      if (tick) clearInterval(tick);
      FakePeerConnection.onDataChannel = inner;
    }
  }, 60_000);

  it.each([
    // A LOWER generation is deliberately not used: the lease starts at
    // generation 1, so `- 1` is 0, which the shared schema already rejects as
    // a non-positive integer. That would make the test green on validation
    // rather than on authorization. A different well-formed generation is the
    // case authorization actually has to carry.
    { label: 'a wrong daemon generation', mutate: (b: Record<string, unknown>) => ({ daemonGeneration: (b.daemonGeneration as number) + 1 }) },
    { label: 'a different lease id', mutate: () => ({ leaseId: 'lease-from-another-tab' }) },
    { label: 'a wrong lease generation', mutate: (b: Record<string, unknown>) => ({ leaseGeneration: (b.leaseGeneration as number) + 1 }) },
    { label: 'a different operation id', mutate: () => ({ operationId: 'operation-from-another-upload' }) },
    { label: 'the wrong direction', mutate: () => ({ direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD }) },
    { label: 'a different attempt number', mutate: (b: Record<string, unknown>) => ({ attempt: (b.attempt as number) + 1 }) },
  ])('never advances the resume boundary from a commit report carrying $label', async ({ mutate }) => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const chunk = DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES;
    const file = createLargeUploadFile('misbound.bin', ACK_FILE_BYTES);

    const starts: Array<number | undefined> = [];
    let binding: Record<string, unknown> | null = null;
    let currentChannel: FakeDataChannel | null = null;
    let attemptBase = 0;
    let attemptSent = 0;
    let confirmedByLegitimateReport = 0;
    let spoofed = false;
    let dropped = false;
    let tick: ReturnType<typeof setInterval> | null = null;
    // Deliberately far ahead of anything legitimately acknowledged, so trusting
    // it would visibly skip bytes that were never durably written.
    const spoofedOffset = ACK_FILE_BYTES - chunk;

    const inner = FakePeerConnection.onDataChannel;
    FakePeerConnection.onDataChannel = (channel, value) => {
      inner?.(channel, value);
      if (typeof value === 'string') {
        try {
          const payload = JSON.parse(value) as Record<string, unknown>;
          if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.START
            && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) {
            starts.push(payload.resumeOffset as number | undefined);
            attemptBase = (payload.resumeOffset as number | undefined) ?? 0;
            attemptSent = 0;
            currentChannel = channel;
            binding = {
              serverId: payload.serverId, browserTabId: payload.browserTabId,
              leaseId: payload.leaseId, leaseGeneration: payload.leaseGeneration,
              daemonGeneration: payload.daemonGeneration, requestId: payload.requestId,
              attemptId: payload.attemptId, attempt: payload.attempt,
              direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, operationId: payload.operationId,
            };
          }
        } catch { /* not a control frame */ }
        return;
      }
      currentChannel = channel;
      attemptSent += chunk;
      channel.bufferedAmount += chunk;
      if (tick) return;
      tick = setInterval(() => {
        const ch = currentChannel;
        if (!ch || ch.readyState !== 'open' || !binding) return;
        ch.bufferedAmount = 0;
        ch.dispatchEvent(new Event('bufferedamountlow'));
        const emit = (frame: Record<string, unknown>) => ch.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            ...binding,
            creditBytes: DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES,
            ...frame,
          }),
        }));
        const next = Math.min(file.size, attemptBase + attemptSent);
        if (!spoofed) {
          // One legitimate report establishes the only boundary that may ever
          // be trusted.
          confirmedByLegitimateReport = next;
          emit({ committedBytes: next });
          // Then the same channel delivers a well-formed report whose binding
          // belongs somewhere else, claiming far more.
          emit({ committedBytes: spoofedOffset, ...mutate(binding) });
          spoofed = true;
          return;
        }
        if (!dropped) {
          dropped = true;
          ch.close();
          return;
        }
        if (next > attemptBase) emit({ committedBytes: next });
      }, 5);
    };

    try {
      const upload = uploadFileWithDirectFallback({ ws, serverId: 'server-1', file });
      const settled = upload.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
      for (let i = 0; i < 1_500; i++) await vi.advanceTimersByTimeAsync(5);
      await settled;

      expect(spoofed, 'the mis-bound report must actually be delivered').toBe(true);
      expect(dropped, 'the transport must actually be lost so a resume boundary is used').toBe(true);
      expect(starts.length, 'a replacement attempt must start').toBeGreaterThanOrEqual(2);
      expect(
        starts[1],
        'the replacement must resume at what the legitimate report confirmed, never at what the mis-bound one claimed',
      ).toBe(confirmedByLegitimateReport);
      expect(starts[1], 'a mis-bound report must never become the resume boundary').not.toBe(spoofedOffset);
    } finally {
      if (tick) clearInterval(tick);
      FakePeerConnection.onDataChannel = inner;
    }
  }, 60_000);

  /**
   * A commit report is the resume boundary a later attempt trusts. Anything
   * that is not forward progress inside what this attempt actually handed over
   * would corrupt that boundary, so it must fail closed rather than be
   * absorbed — and it must not be laundered into apparent success by the relay.
   */
  it.each([
    // `lastGood` is what the receiver already confirmed, so "backwards" is
    // measured against the boundary the sender is actually holding — measuring
    // it against the live send counter would still be forward progress and
    // would prove nothing.
    { label: 'a report that goes backwards', bad: ({ lastGood }: BadAck) => lastGood - DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES },
    { label: 'a report claiming more than was sent', bad: ({ sent }: BadAck) => sent + (DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES * 32) },
    { label: 'a report past the end of the file', bad: () => ACK_FILE_BYTES + DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES },
  ])('fails closed on $label instead of trusting it as a resume boundary', async ({ bad }) => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const chunk = DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES;
    const file = createLargeUploadFile('ack.bin', ACK_FILE_BYTES);

    let starts = 0;
    let binding: Record<string, unknown> | null = null;
    let currentChannel: FakeDataChannel | null = null;
    let sent = 0;
    let reportedGood = false;
    let lastGood = 0;
    let injected = false;
    let tick: ReturnType<typeof setInterval> | null = null;

    const inner = FakePeerConnection.onDataChannel;
    FakePeerConnection.onDataChannel = (channel, value) => {
      inner?.(channel, value);
      if (typeof value === 'string') {
        try {
          const payload = JSON.parse(value) as Record<string, unknown>;
          if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.START
            && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) {
            starts += 1;
            currentChannel = channel;
            binding = {
              serverId: payload.serverId, browserTabId: payload.browserTabId,
              leaseId: payload.leaseId, leaseGeneration: payload.leaseGeneration,
              daemonGeneration: payload.daemonGeneration, requestId: payload.requestId,
              attemptId: payload.attemptId, attempt: payload.attempt,
              direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, operationId: payload.operationId,
            };
          }
        } catch { /* not a control frame */ }
        return;
      }
      currentChannel = channel;
      sent += chunk;
      channel.bufferedAmount += chunk;
      if (tick) return;
      tick = setInterval(() => {
        const ch = currentChannel;
        if (!ch || ch.readyState !== 'open' || !binding) return;
        // Keep draining even after the injection: a hang would look like a
        // failure but would not prove the report was rejected.
        ch.bufferedAmount = 0;
        ch.dispatchEvent(new Event('bufferedamountlow'));
        const emit = (committedBytes: number) => ch.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            ...binding,
            creditBytes: DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES,
            committedBytes,
          }),
        }));
        if (!reportedGood) { reportedGood = true; lastGood = sent; emit(sent); return; }
        if (injected) return;
        injected = true;
        emit(bad({ lastGood, sent }));
      }, 5);
    };

    try {
      const upload = uploadFileWithDirectFallback({ ws, serverId: 'server-1', file });
      const settled = upload.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
      for (let i = 0; i < 600; i++) await vi.advanceTimersByTimeAsync(5);
      const outcome = await settled;

      expect(injected, 'the counterexample must actually be delivered').toBe(true);
      expect(outcome.ok, 'an impossible commit report must not be absorbed as success').toBe(false);
      expect(
        apiMocks.uploadFile,
        'a protocol violation must not be laundered into success by the HTTP relay',
      ).not.toHaveBeenCalled();
      expect(starts, 'failing closed means no replacement attempt is started').toBe(1);
    } finally {
      if (tick) clearInterval(tick);
      FakePeerConnection.onDataChannel = inner;
    }
  }, 60_000);

  it('treats a repeated commit report at the current offset as a harmless duplicate', async () => {
    vi.useFakeTimers();
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    const chunk = DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES;
    const file = createLargeUploadFile('idempotent.bin', ACK_FILE_BYTES);

    let binding: Record<string, unknown> | null = null;
    let currentChannel: FakeDataChannel | null = null;
    let sent = 0;
    let committed = 0;
    let replays = 0;
    let tick: ReturnType<typeof setInterval> | null = null;

    const inner = FakePeerConnection.onDataChannel;
    FakePeerConnection.onDataChannel = (channel, value) => {
      inner?.(channel, value);
      if (typeof value === 'string') {
        try {
          const payload = JSON.parse(value) as Record<string, unknown>;
          if (payload.type === DIRECT_FILE_TRANSFER_DATA_MSG.START
            && payload.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) {
            currentChannel = channel;
            binding = {
              serverId: payload.serverId, browserTabId: payload.browserTabId,
              leaseId: payload.leaseId, leaseGeneration: payload.leaseGeneration,
              daemonGeneration: payload.daemonGeneration, requestId: payload.requestId,
              attemptId: payload.attemptId, attempt: payload.attempt,
              direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, operationId: payload.operationId,
            };
          }
        } catch { /* not a control frame */ }
        return;
      }
      currentChannel = channel;
      sent += chunk;
      channel.bufferedAmount += chunk;
      if (tick) return;
      tick = setInterval(() => {
        const ch = currentChannel;
        if (!ch || ch.readyState !== 'open' || !binding) return;
        ch.bufferedAmount = 0;
        ch.dispatchEvent(new Event('bufferedamountlow'));
        const emit = (committedBytes: number) => ch.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            ...binding,
            creditBytes: DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES,
            committedBytes,
          }),
        }));
        committed = Math.min(file.size, sent);
        emit(committed);
        // The same offset restated — a retransmitted ACK, not a fault.
        emit(committed);
        replays += 1;
      }, 5);
    };

    try {
      const upload = uploadFileWithDirectFallback({ ws, serverId: 'server-1', file });
      const settled = upload.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
      for (let i = 0; i < 600; i++) await vi.advanceTimersByTimeAsync(5);
      const outcome = await settled;

      expect(replays, 'the duplicate must actually be delivered').toBeGreaterThan(0);
      expect(outcome.ok, 'a duplicate ACK must not fail the transfer').toBe(true);
      expect(apiMocks.uploadFile, 'a duplicate ACK must not push the upload onto the relay').not.toHaveBeenCalled();
    } finally {
      if (tick) clearInterval(tick);
      FakePeerConnection.onDataChannel = inner;
    }
  }, 60_000);

  it('reports why the upload peer was reused or rebuilt after a probe', async () => {
    const { probeDirectConnectivity, uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { DIRECT_FILE_TRANSFER_CLIENT_METRIC, DIRECT_FILE_TRANSFER_PEER_REASON } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);

    const peerReasons: string[] = [];
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation((...args: unknown[]) => {
      const payload = args[1] as { metric?: string; reason?: string } | undefined;
      if (payload?.metric === DIRECT_FILE_TRANSFER_CLIENT_METRIC.PEER && payload.reason) {
        peerReasons.push(payload.reason);
      }
    });

    try {
      await probeDirectConnectivity(ws, undefined, 'server-1');
      const afterProbe = peerReasons.length;

      await uploadFileWithDirectFallback({
        ws,
        serverId: 'server-1',
        file: createUploadFile('after-probe.txt', 'reuse'),
      });

      const duringUpload = peerReasons.slice(afterProbe);
      expect(
        duringUpload.length,
        'establishment must say why it reused or rebuilt the peer, otherwise a slow upload cannot be attributed',
      ).toBeGreaterThan(0);
      expect(
        duringUpload,
        'a healthy peer left by the probe must be REUSED, never rebuilt',
      ).not.toContain(DIRECT_FILE_TRANSFER_PEER_REASON.BUILT_COLD);
      expect(duringUpload).not.toContain(DIRECT_FILE_TRANSFER_PEER_REASON.LEASE_REINIT);
      expect(duringUpload).toContain(DIRECT_FILE_TRANSFER_PEER_REASON.REUSED);
    } finally {
      debugSpy.mockRestore();
    }
  });

  /**
   * A mounted surface must renew its exact lease before expiry and retain the
   * healthy peer. The daemon therefore does not delete the remote half while
   * the browser still advertises an explicit prewarm reference.
   */
  it('automatically renews the probe transport before authority expiry', async () => {
    vi.useFakeTimers();
    const { prewarmDirectFileLease, uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { DIRECT_FILE_TRANSFER_CLIENT_METRIC, DIRECT_FILE_TRANSFER_PEER_REASON } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);

    const peerReasons: string[] = [];
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation((...args: unknown[]) => {
      const payload = args[1] as { metric?: string; reason?: string } | undefined;
      if (payload?.metric === DIRECT_FILE_TRANSFER_CLIENT_METRIC.PEER && payload.reason) {
        peerReasons.push(payload.reason);
      }
    });

    // Opening a server holds the warm transport for as long as it stays open,
    // which is what `prewarmDirectFileLease`'s retained release represents.
    const release = prewarmDirectFileLease(ws, 'server-1');
    try {
      await vi.advanceTimersByTimeAsync(0);
      const peersAfterProbe = FakePeerConnection.instances.length;

      // The lease renews before authority expiry while the server stays open.
      await vi.advanceTimersByTimeAsync(DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS + 1_000);
      expect(
        FakePeerConnection.instances.length,
        'a successful exact-bound renewal must retain the healthy data plane',
      ).toBe(peersAfterProbe);

      const before = peerReasons.length;
      await uploadFileWithDirectFallback({
        ws,
        serverId: 'server-1',
        file: createUploadFile('after-idle.txt', 'idle'),
      });
      const duringUpload = peerReasons.slice(before);

      expect(
        duringUpload,
        `upload did not reuse the automatically refreshed peer (reasons=${JSON.stringify(duringUpload)})`,
      ).toContain(DIRECT_FILE_TRANSFER_PEER_REASON.REUSED);
      expect(duringUpload).not.toContain(DIRECT_FILE_TRANSFER_PEER_REASON.BUILT_COLD);
    } finally {
      debugSpy.mockRestore();
      release?.();
    }
  }, 20_000);

  it('reuses the probe peer for an upload on the same WsClient and serverId', async () => {
    const { probeDirectConnectivity, uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws, sent } = createWs(directCapabilities);

    await expect(probeDirectConnectivity(ws, undefined, 'server-1')).resolves.toMatchObject({ route: 'lan_direct' });
    const peersAfterProbe = FakePeerConnection.instances.length;
    const leaseInitsAfterProbe = sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT).length;

    await uploadFileWithDirectFallback({
      ws,
      serverId: 'server-1',
      file: createUploadFile('after-probe.txt', 'reuse'),
    });

    expect(
      FakePeerConnection.instances.length,
      'the upload must not build a second RTCPeerConnection when the probe left a healthy one',
    ).toBe(peersAfterProbe);
    expect(
      sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT).length,
      'the upload must not re-run LEASE_INIT after a successful probe',
    ).toBe(leaseInitsAfterProbe);
  });

  it('evicts an idle reused peer whose bootstrap health probe stalls and recovers direct upload on a cold peer within the connect budget', async () => {
    vi.useFakeTimers();
    try {
      const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
      const { ws } = createWs(directCapabilities);

      await uploadFileWithDirectFallback({
        ws,
        serverId: 'server-1',
        file: createUploadFile('first.png', 'first-image'),
      });
      expect(FakePeerConnection.instances).toHaveLength(1);
      const stalePeer = FakePeerConnection.instances[0];
      const bootstrapChannel = stalePeer.channels[0];
      expect(bootstrapChannel).toBeTruthy();

      // Simulate silent NAT/UDP death after 12s idle: JS still reports connected/open,
      // but HEALTH_PROBE frames on bootstrapChannel never receive HEALTH_PONG.
      bootstrapChannel.onSend = (value) => {
        if (typeof value === 'string' && JSON.parse(value).type === DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PROBE) {
          return;
        }
      };

      await vi.advanceTimersByTimeAsync(12_000);

      const upload2 = uploadFileWithDirectFallback({
        ws,
        serverId: 'server-1',
        file: createUploadFile('image.png', 'second-image'),
      });

      // After the bounded 1s idle health-probe timeout, the stale peer is evicted
      // and a fresh cold peer is built to deliver the upload directly without relay fallback.
      await vi.advanceTimersByTimeAsync(1_100);
      await expect(upload2).resolves.toMatchObject({ ok: true, attachment: { id: 'direct-attachment' } });
      expect(FakePeerConnection.instances.length).toBeGreaterThanOrEqual(2);
      expect(apiMocks.uploadFile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('session identity over the lease (phase 2: chunked reuse)', () => {
    // jsdom's Blob (File extends Blob) does not implement arrayBuffer() --
    // real browsers do; this polyfill (via the FileReader jsdom DOES fully
    // implement) exists only so setSessionIdentityDirect (which constructs
    // a real Blob-backed File) can be exercised here.
    const originalArrayBuffer = Blob.prototype.arrayBuffer;
    beforeEach(() => {
      if (!originalArrayBuffer) {
        Blob.prototype.arrayBuffer = function arrayBufferPolyfill(this: Blob) {
          return new Promise<ArrayBuffer>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as ArrayBuffer);
            reader.onerror = () => reject(reader.error);
            reader.readAsArrayBuffer(this);
          });
        };
      }
    });
    afterEach(() => {
      if (!originalArrayBuffer) delete (Blob.prototype as { arrayBuffer?: unknown }).arrayBuffer;
    });

    it('SET sends an upload OPERATION_INIT whose filename carries the identity handle, and parses the daemon reply', async () => {
      const { setSessionIdentityDirect } = await import('../src/direct-file-transfer.js');
      const { ws, sent } = createWs(directCapabilities);

      const result = await setSessionIdentityDirect(ws, 'server-1', 'session', 'srv-1:deck_proj_brain', 'session rules content', 'deck_proj_brain');

      expect(result).toMatchObject({ contentHash: expect.any(String), revision: expect.any(Number), updatedAt: expect.any(Number) });
      const init = sent.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT);
      expect(init).toMatchObject({ direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, filename: 'imcodes-identity-session-7372762d313a6465636b5f70726f6a5f627261696e', sessionName: 'deck_proj_brain' });
    });

    it('GET sends a download OPERATION_INIT whose previewHandle carries the identity handle, and decodes the received bytes', async () => {
      const { getSessionIdentityDirect } = await import('../src/direct-file-transfer.js');
      const { ws, sent } = createWs(directCapabilities);

      const result = await getSessionIdentityDirect(ws, 'server-1', 'project', 'repo-1', 'deck_proj_brain');

      expect(result.content.length).toBeGreaterThan(0);
      const init = sent.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT);
      expect(init).toMatchObject({ direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD, previewHandle: 'imcodes-identity-project-7265706f2d31', sessionName: 'deck_proj_brain' });
    });

    it('rejects when the daemon has not advertised the required capabilities, without ever attempting a lease', async () => {
      const { setSessionIdentityDirect, getSessionIdentityDirect } = await import('../src/direct-file-transfer.js');
      const { ws, sent } = createWs([]);

      await expect(setSessionIdentityDirect(ws, 'server-1', 'session', 'srv-1:deck_proj_brain', 'x')).rejects.toThrow();
      await expect(getSessionIdentityDirect(ws, 'server-1', 'session', 'srv-1:deck_proj_brain')).rejects.toThrow();
      expect(sent.filter((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(0);
    });
  });

  it('wakes waitForBufferedAmount immediately on CREDIT when bufferedAmount is already 0 and cleans up on abort', async () => {
    const { __waitForUploadBufferedAmountForTests } = await import('../src/direct-file-transfer.js');
    const channel = new FakeDataChannel('imcodes-file-upload-credit-wake');
    channel.open();
    channel.bufferedAmount = 0;

    const waiters = new Set<() => void>();
    const commit = {
      committedBytes: 0,
      advances: 0,
      sentBytes: DIRECT_FILE_TRANSFER_LIMITS.UPLOAD_MAX_INFLIGHT_BYTES + DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES,
      totalBytes: 10 * 1024 * 1024,
      lastReportedProgress: -1,
      onAdvanceWaiters: waiters,
    };

    let resolved = false;
    const waitPromise = __waitForUploadBufferedAmountForTests(channel as unknown as RTCDataChannel, commit).then((didWait) => {
      resolved = true;
      return didWait;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(waiters.size).toBe(1);

    // Advance committedBytes via CREDIT while bufferedAmount remains 0: must resolve immediately
    commit.committedBytes = DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES;
    commit.advances += 1;
    for (const wake of [...waiters]) wake();
    await expect(waitPromise).resolves.toBe(true);
    expect(waiters.size).toBe(0);

    // Abort mid-wait cleans up waiters without leaking
    const ac = new AbortController();
    commit.sentBytes = commit.committedBytes + DIRECT_FILE_TRANSFER_LIMITS.UPLOAD_MAX_INFLIGHT_BYTES + 1;
    const abortedWait = __waitForUploadBufferedAmountForTests(channel as unknown as RTCDataChannel, commit, ac.signal);
    expect(waiters.size).toBe(1);
    ac.abort();
    await expect(abortedWait).rejects.toMatchObject({ code: DIRECT_FILE_TRANSFER_ERROR.CANCELED });
    expect(waiters.size).toBe(0);
  });

  it('yields pumpUpload to the macrotask queue periodically and deduplicates repeated CREDIT progress notifications', async () => {
    const { uploadFileWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws } = createWs(directCapabilities);
    // 1.5 MiB upload = 24 chunks (< UPLOAD_MAX_INFLIGHT_BYTES so CREDIT won't block pump)
    const file = createLargeUploadFile('yield.bin', 24 * DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES);
    const progressEvents: number[] = [];
    let macrotaskRanMidPump = false;
    let timerScheduled = false;
    let sendCount = 0;

    let nowMs = 1_000;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const innerOnDataChannel = FakePeerConnection.onDataChannel;
    FakePeerConnection.onDataChannel = (channel, value) => {
      innerOnDataChannel?.(channel, value);
      if (typeof value === 'string') return;
      sendCount += 1;
      // Simulate time advancing past the 16ms macrotask yield interval on chunk 5
      if (sendCount === 5) {
        nowMs += 20;
        if (!timerScheduled) {
          timerScheduled = true;
          setTimeout(() => {
            if (sendCount < 24) macrotaskRanMidPump = true;
          }, 0);
        }
      }
      // Emit duplicate integer percentages on small advances if parsed from binding
      const bindingSource = channel.sent.find((m) => typeof m === 'string' && m.includes('"operationId"')) as string | undefined;
      if (bindingSource && (sendCount === 1 || sendCount === 2)) {
        const parsed = JSON.parse(bindingSource) as Record<string, unknown>;
        const committedBytes = sendCount === 1 ? 1024 : 2048;
        queueMicrotask(() => {
          channel.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({
              type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
              protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
              serverId: parsed.serverId,
              browserTabId: parsed.browserTabId,
              leaseId: parsed.leaseId,
              leaseGeneration: parsed.leaseGeneration,
              daemonGeneration: parsed.daemonGeneration,
              requestId: parsed.requestId,
              attemptId: parsed.attemptId,
              attempt: parsed.attempt,
              direction: parsed.direction,
              operationId: parsed.operationId,
              creditBytes: DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES,
              committedBytes,
            }),
          }));
        });
      }
    };

    try {
      await uploadFileWithDirectFallback({
        ws,
        serverId: 'server-1',
        file,
        onProgress: (pct) => progressEvents.push(pct),
      });
      expect(sendCount).toBe(24);
      expect(macrotaskRanMidPump).toBe(true);
      // Both 1024 and 2048 bytes round to 0%, so 0 must only be reported once, and 100 once
      expect(progressEvents.filter((p) => p === 0)).toHaveLength(1);
      expect(progressEvents.filter((p) => p === 100)).toHaveLength(1);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it('clears the stale lease binding on LEASE_EXPIRED OPERATION_INIT and negotiates a fresh lease for download', async () => {
    const { probeDirectConnectivity, downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');
    const { ws, sent, emit } = createWs(directCapabilities);

    await probeDirectConnectivity(ws, undefined, 'server-1');
    const firstLeaseInits = sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT);
    expect(firstLeaseInits).toHaveLength(1);

    const originalSendUrgent = ws.sendUrgent.bind(ws);
    let evictedOnce = false;
    ws.sendUrgent = ((message: Record<string, unknown>) => {
      if (message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT && !evictedOnce) {
        evictedOnce = true;
        sent.push(message);
        queueMicrotask(() => emit({
          type: DIRECT_FILE_TRANSFER_MSG.ERROR,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
          serverId: message.serverId,
          browserTabId: message.browserTabId,
          leaseId: message.leaseId,
          leaseGeneration: message.leaseGeneration,
          daemonGeneration: message.daemonGeneration,
          requestId: message.requestId,
          attemptId: message.attemptId,
          attempt: message.attempt,
          direction: message.direction,
          operationId: message.operationId,
          error: DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED,
          retryable: true,
        }));
        return;
      }
      originalSendUrgent(message as never);
    }) as typeof ws.sendUrgent;

    const createWriter = () => ({
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
    });
    const writers = [createWriter(), createWriter()];
    let writerIndex = 0;
    const httpFallback = vi.fn().mockResolvedValue(undefined);
    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-svg-1',
      suggestedName: 'brand.svg',
      destination: { handle: { createWritable: vi.fn().mockImplementation(async () => writers[writerIndex++]!) } },
      httpFallback,
    });

    expect(evictedOnce).toBe(true);
    expect(writers[0]!.write).not.toHaveBeenCalled();
    expect(writers[0]!.close).toHaveBeenCalledOnce();
    expect(writers[1]!.write).toHaveBeenCalledOnce();
    expect(writers[1]!.close).toHaveBeenCalledOnce();
    expect(httpFallback).not.toHaveBeenCalled();
    const leaseInits = sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT);
    expect(leaseInits).toHaveLength(2);
    const opInits = sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT);
    expect(opInits).toHaveLength(2);
    expect(opInits[1]!.leaseId).not.toBe(opInits[0]!.leaseId);
  });

  it('clears the stale lease binding when capability rebind or retryDirect receives LEASE_REBIND_FAILED (retryable=false), preserving terminal INVALID_AUTHORITY', async () => {
    const { probeDirectConnectivity, downloadPreviewWithDirectFallback } = await import('../src/direct-file-transfer.js');

    // 1. Capability rebind fails with LEASE_REBIND_FAILED (retryable: false) -> clears stale leaseId so next download sends fresh LEASE_INIT
    const { ws, sent, emit, emitCapabilitySnapshot } = createWs(directCapabilities);
    await probeDirectConnectivity(ws, undefined, 'server-1');
    const firstOffer = sent.find((m) => m.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER)!;
    const deadLeaseId = firstOffer.leaseId;

    const originalSendUrgent = ws.sendUrgent.bind(ws);
    let rebindFailedOnce = false;
    ws.sendUrgent = ((message: Record<string, unknown>) => {
      if (message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND && !rebindFailedOnce) {
        rebindFailedOnce = true;
        sent.push(message);
        queueMicrotask(() => emit({
          type: DIRECT_FILE_TRANSFER_MSG.ERROR,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.LEASE,
          requestId: message.requestId,
          error: DIRECT_FILE_TRANSFER_ERROR.LEASE_REBIND_FAILED,
          retryable: false,
        }));
        return;
      }
      originalSendUrgent(message as never);
    }) as typeof ws.sendUrgent;

    emitCapabilitySnapshot(directCapabilities);
    await vi.waitFor(() => {
      expect(sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND)).toHaveLength(1);
    });
    await Promise.resolve();
    await Promise.resolve();

    const writer1 = {
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
    };
    const httpFallback1 = vi.fn().mockResolvedValue(undefined);
    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'preview-rebind-1',
      suggestedName: 'brand.svg',
      destination: { handle: { createWritable: vi.fn().mockResolvedValue(writer1) } },
      httpFallback: httpFallback1,
    });
    expect(rebindFailedOnce).toBe(true);
    expect(writer1.close).toHaveBeenCalledOnce();
    expect(httpFallback1).not.toHaveBeenCalled();
    expect(sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
    const opInitsAfterRebind = sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT);
    expect(opInitsAfterRebind).toHaveLength(1);
    expect(opInitsAfterRebind[0]!.leaseId).not.toBe(deadLeaseId);

    // 2. retryDirect receiving LEASE_REBIND_FAILED (retryable: false) clears stale lease and retries with fresh LEASE_INIT
    const opWs = createWs(directCapabilities);
    await probeDirectConnectivity(opWs.ws, undefined, 'server-1');
    const opOrigSendUrgent = opWs.ws.sendUrgent.bind(opWs.ws);
    let opRebindFailedOnce = false;
    opWs.ws.sendUrgent = ((message: Record<string, unknown>) => {
      if (message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT && !opRebindFailedOnce) {
        opRebindFailedOnce = true;
        opWs.sent.push(message);
        queueMicrotask(() => opWs.emit({
          type: DIRECT_FILE_TRANSFER_MSG.ERROR,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
          serverId: message.serverId,
          browserTabId: message.browserTabId,
          leaseId: message.leaseId,
          leaseGeneration: message.leaseGeneration,
          daemonGeneration: message.daemonGeneration,
          requestId: message.requestId,
          attemptId: message.attemptId,
          attempt: message.attempt,
          direction: message.direction,
          operationId: message.operationId,
          error: DIRECT_FILE_TRANSFER_ERROR.LEASE_REBIND_FAILED,
          retryable: false,
        }));
        return;
      }
      opOrigSendUrgent(message as never);
    }) as typeof opWs.ws.sendUrgent;

    const createWriter = () => ({
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
    });
    const retryWriters = [createWriter(), createWriter()];
    let retryIdx = 0;
    const httpFallback2 = vi.fn().mockResolvedValue(undefined);
    await downloadPreviewWithDirectFallback({
      ws: opWs.ws,
      serverId: 'server-1',
      previewHandle: 'preview-rebind-2',
      suggestedName: 'banner.svg',
      destination: { handle: { createWritable: vi.fn().mockImplementation(async () => retryWriters[retryIdx++]!) } },
      httpFallback: httpFallback2,
    });
    expect(opRebindFailedOnce).toBe(true);
    expect(retryWriters[1]!.close).toHaveBeenCalledOnce();
    expect(httpFallback2).not.toHaveBeenCalled();
    expect(opWs.sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(2);
    const retryOps = opWs.sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT);
    expect(retryOps).toHaveLength(2);
    expect(retryOps[1]!.leaseId).not.toBe(retryOps[0]!.leaseId);

    // 3. Positive control: terminal INVALID_AUTHORITY (retryable: false) still fails terminally without retry or HTTP fallback
    const authWs = createWs(directCapabilities);
    const authOrigSendUrgent = authWs.ws.sendUrgent.bind(authWs.ws);
    authWs.ws.sendUrgent = ((message: Record<string, unknown>) => {
      if (message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT) {
        authWs.sent.push(message);
        queueMicrotask(() => authWs.emit({
          type: DIRECT_FILE_TRANSFER_MSG.ERROR,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
          serverId: message.serverId,
          browserTabId: message.browserTabId,
          leaseId: message.leaseId,
          leaseGeneration: message.leaseGeneration,
          daemonGeneration: message.daemonGeneration,
          requestId: message.requestId,
          attemptId: message.attemptId,
          attempt: message.attempt,
          direction: message.direction,
          operationId: message.operationId,
          error: DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY,
          retryable: false,
        }));
        return;
      }
      authOrigSendUrgent(message as never);
    }) as typeof authWs.ws.sendUrgent;

    const httpFallbackAuth = vi.fn().mockResolvedValue(undefined);
    await expect(downloadPreviewWithDirectFallback({
      ws: authWs.ws,
      serverId: 'server-1',
      previewHandle: 'preview-auth-denied',
      destination: { handle: { createWritable: vi.fn().mockResolvedValue(createWriter()) } },
      httpFallback: httpFallbackAuth,
    })).rejects.toMatchObject({
      code: DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY,
      retryable: false,
    });
    expect(httpFallbackAuth).not.toHaveBeenCalled();
    expect(authWs.sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.LEASE_INIT)).toHaveLength(1);
    expect(authWs.sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toHaveLength(1);
  });

  it('falls back to browser download when File System Access createWritable or close refuses a restricted destination, without masking quota or size errors', async () => {
    const {
      downloadPreviewWithDirectFallback,
      FILE_DOWNLOAD_TRANSPORT_MODE,
    } = await import('../src/direct-file-transfer.js');

    // 1. Direct enabled + createWritable() throws NotAllowedError at byte 0 -> falls back to BROWSER
    const { ws, sent } = createWs(directCapabilities);
    const modes1: string[] = [];
    const httpFallback1 = vi.fn().mockResolvedValue(undefined);
    await downloadPreviewWithDirectFallback({
      ws,
      serverId: 'server-1',
      previewHandle: 'svg-1',
      suggestedName: 'brand.svg',
      destination: {
        handle: {
          createWritable: vi.fn().mockRejectedValue(new DOMException('blocked svg', 'NotAllowedError')),
        },
      },
      httpFallback: httpFallback1,
      onMode: (mode) => modes1.push(mode),
    });
    expect(httpFallback1).toHaveBeenCalledOnce();
    expect(modes1).toContain(FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER);
    expect(sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toHaveLength(0);

    // 2. Direct disabled (HTTP-to-writable) + writer.close() throws SecurityError -> aborts writer & falls back to BROWSER
    const { ws: httpOnlyWs } = createWs([]);
    apiMocks.streamAttachmentDownloadToWritable.mockResolvedValue(undefined);
    const closeRefusalWriter = {
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockRejectedValue(new DOMException('safe move blocked .svg', 'SecurityError')),
      abort: vi.fn().mockResolvedValue(undefined),
    };
    const modes2: string[] = [];
    const httpFallback2 = vi.fn().mockResolvedValue(undefined);
    await downloadPreviewWithDirectFallback({
      ws: httpOnlyWs,
      serverId: 'server-1',
      previewHandle: 'svg-2',
      suggestedName: 'banner.svg',
      destination: { handle: { createWritable: vi.fn().mockResolvedValue(closeRefusalWriter) } },
      httpFallback: httpFallback2,
      onMode: (mode) => modes2.push(mode),
    });
    expect(closeRefusalWriter.abort).toHaveBeenCalledOnce();
    expect(httpFallback2).toHaveBeenCalledOnce();
    expect(modes2.at(-1)).toBe(FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER);

    // 3. Direct path + writer.close() throws NotAllowedError on .svg commit -> aborts writer & falls back to BROWSER
    const { ws: directWs } = createWs(directCapabilities);
    const directCloseRefusalWriter = {
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockRejectedValue(new DOMException('safe move blocked .svg', 'NotAllowedError')),
      abort: vi.fn().mockResolvedValue(undefined),
    };
    const modes3: string[] = [];
    const httpFallback3 = vi.fn().mockResolvedValue(undefined);
    await downloadPreviewWithDirectFallback({
      ws: directWs,
      serverId: 'server-1',
      previewHandle: 'svg-3',
      suggestedName: 'brand.svg',
      destination: { handle: { createWritable: vi.fn().mockResolvedValue(directCloseRefusalWriter) } },
      httpFallback: httpFallback3,
      onMode: (mode) => modes3.push(mode),
    });
    expect(directCloseRefusalWriter.abort).toHaveBeenCalledOnce();
    expect(httpFallback3).toHaveBeenCalledOnce();
    expect(modes3.at(-1)).toBe(FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER);

    // 4. Positive control: QuotaExceededError (disk full) must NOT fall back to browser download
    const httpFallbackQuota = vi.fn().mockResolvedValue(undefined);
    await expect(downloadPreviewWithDirectFallback({
      ws: httpOnlyWs,
      serverId: 'server-1',
      previewHandle: 'disk-full',
      destination: {
        handle: {
          createWritable: vi.fn().mockRejectedValue(new DOMException('disk full', 'QuotaExceededError')),
        },
      },
      httpFallback: httpFallbackQuota,
    })).rejects.toMatchObject({
      code: DIRECT_FILE_TRANSFER_ERROR.INSUFFICIENT_CAPACITY,
      retryable: false,
    });
    expect(httpFallbackQuota).not.toHaveBeenCalled();

    // 5. Positive control: SIZE_MISMATCH integrity error must NOT fall back to browser download
    const { ws: mismatchWs } = createWs(directCapabilities, 'download_size_mismatch');
    const mismatchWriter = {
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
    };
    const httpFallbackMismatch = vi.fn().mockResolvedValue(undefined);
    await expect(downloadPreviewWithDirectFallback({
      ws: mismatchWs,
      serverId: 'server-1',
      previewHandle: 'mismatch-1',
      destination: { handle: { createWritable: vi.fn().mockResolvedValue(mismatchWriter) } },
      httpFallback: httpFallbackMismatch,
    })).rejects.toMatchObject({
      code: DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH,
      retryable: false,
    });
    expect(httpFallbackMismatch).not.toHaveBeenCalled();
  });

  it('prevents double save dialogs on older and newer Electron PC App destinations across Direct, HTTP, and R2 paths', async () => {
    const {
      downloadPreviewWithDirectFallback,
      selectPreviewDownloadDestination,
      isPcAppDownloadDestination,
    } = await import('../src/direct-file-transfer.js');
    const { setServerR2RelayEnabled, setFileRelayUser, saveFileRelayMode } = await import('../src/r2-relay-preference.js');

    // 1. Older Electron PC App (missing .downloads) with showSaveFilePicker present: must NOT call showSaveFilePicker, uses single httpFallback
    const showSaveFilePicker = vi.fn();
    vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);
    vi.stubGlobal('__IMCODES_PC_APP__', { isElectron: true });
    const oldPcFallback = vi.fn().mockResolvedValue(undefined);
    const { ws: httpWs } = createWs([]);
    await downloadPreviewWithDirectFallback({
      ws: httpWs,
      serverId: 'server-1',
      previewHandle: 'old-pc-1',
      suggestedName: 'report.pdf',
      httpFallback: oldPcFallback,
    });
    expect(showSaveFilePicker).not.toHaveBeenCalled();
    expect(oldPcFallback).toHaveBeenCalledOnce();

    // 2. Newer PC App destination where openWriter fails on Direct and HTTP: must NOT fall back to browser anchor
    const failingOpenDownloads = {
      pickSaveFile: vi.fn(async () => ({ canceled: false as const, handleId: 'h-pc-1', name: 'video.mp4' })),
      openWriter: vi.fn(async () => {
        throw new DOMException('open blocked', 'NotAllowedError');
      }),
      writeChunk: vi.fn(),
      closeWriter: vi.fn(),
      abortWriter: vi.fn(async () => undefined),
      getFileSize: vi.fn(async () => ({ size: 0, name: 'video.mp4' })),
    };
    vi.stubGlobal('__IMCODES_PC_APP__', { isElectron: true, downloads: failingOpenDownloads });
    const pcDest = await selectPreviewDownloadDestination('video.mp4');
    expect(isPcAppDownloadDestination(pcDest)).toBe(true);

    const pcHttpFallback = vi.fn().mockResolvedValue(undefined);
    const { ws: directWs } = createWs(directCapabilities);
    await expect(downloadPreviewWithDirectFallback({
      ws: directWs,
      serverId: 'server-1',
      previewHandle: 'pc-direct-1',
      suggestedName: 'video.mp4',
      destination: pcDest,
      httpFallback: pcHttpFallback,
    })).rejects.toThrow('open blocked');
    expect(pcHttpFallback).not.toHaveBeenCalled();

    await expect(downloadPreviewWithDirectFallback({
      ws: httpWs,
      serverId: 'server-1',
      previewHandle: 'pc-http-1',
      suggestedName: 'video.mp4',
      destination: pcDest,
      httpFallback: pcHttpFallback,
    })).rejects.toThrow('open blocked');
    expect(pcHttpFallback).not.toHaveBeenCalled();

    // 3. Newer PC App destination on R2 relay path: must NOT fall back to handoffR2Download on open or close refusal
    try {
      setServerR2RelayEnabled(true);
      setFileRelayUser('r2-user');
      saveFileRelayMode('r2-user', FILE_RELAY_MODE.R2);
      apiMocks.prepareR2AttachmentDownload.mockResolvedValue('https://r2.example.com/file');
      apiMocks.handoffR2Download.mockResolvedValue(undefined);

      await expect(downloadPreviewWithDirectFallback({
        ws: httpWs,
        serverId: 'server-1',
        previewHandle: 'pc-r2-open',
        suggestedName: 'video.mp4',
        destination: pcDest,
      })).rejects.toThrow('open blocked');
      expect(apiMocks.handoffR2Download).not.toHaveBeenCalled();

      const closeRefusalDownloads = {
        pickSaveFile: vi.fn(async () => ({ canceled: false as const, handleId: 'h-pc-2', name: 'brand.svg' })),
        openWriter: vi.fn(async () => ({ writerId: 'w-pc-2' })),
        writeChunk: vi.fn(async ({ chunk }: { chunk: Uint8Array | ArrayBuffer }) => ({
          bytesWritten: chunk.byteLength,
          position: chunk.byteLength,
        })),
        closeWriter: vi.fn(async () => {
          throw new DOMException('close blocked', 'NotAllowedError');
        }),
        abortWriter: vi.fn(async () => undefined),
        getFileSize: vi.fn(async () => ({ size: 0, name: 'brand.svg' })),
      };
      vi.stubGlobal('__IMCODES_PC_APP__', { isElectron: true, downloads: closeRefusalDownloads });
      const pcCloseDest = await selectPreviewDownloadDestination('brand.svg');
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(new TextEncoder().encode('SVG'), { status: 200, headers: { 'content-length': '3' } }),
      );
      await expect(downloadPreviewWithDirectFallback({
        ws: httpWs,
        serverId: 'server-1',
        previewHandle: 'pc-r2-close',
        suggestedName: 'brand.svg',
        destination: pcCloseDest,
      })).rejects.toThrow('close blocked');
      expect(closeRefusalDownloads.closeWriter).toHaveBeenCalledWith({ writerId: 'w-pc-2' });
      expect(closeRefusalDownloads.abortWriter).not.toHaveBeenCalled();
      expect(apiMocks.handoffR2Download).not.toHaveBeenCalled();
    } finally {
      setServerR2RelayEnabled(false);
      setFileRelayUser(null);
    }
  });

  it('treats AUTHORITY_EXPIRED (including older-daemon retryable=false) as recoverable with lease clearing and HTTP fallback while keeping permission denials terminal', async () => {
    const { isPreviewHandleRefreshableFailure } = await import('../../shared/direct-file-transfer.js');
    const {
      probeDirectConnectivity,
      downloadPreviewWithDirectFallback,
      DirectFileTransferFailure,
      isDirectFileTransferStaleHandleError,
    } = await import('../src/direct-file-transfer.js');

    // 0. Non-handle DirectFileTransferFailure errors must NOT trigger stale-handle refreshes via "expired" substring
    expect(isPreviewHandleRefreshableFailure(new DirectFileTransferFailure(DIRECT_FILE_TRANSFER_ERROR.AUTHORITY_EXPIRED, false), isDirectFileTransferStaleHandleError)).toBe(false);
    expect(isPreviewHandleRefreshableFailure(new DirectFileTransferFailure(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED, true), isDirectFileTransferStaleHandleError)).toBe(false);
    expect(isPreviewHandleRefreshableFailure(new Error('authority_expired'), isDirectFileTransferStaleHandleError)).toBe(false);
    expect(isPreviewHandleRefreshableFailure(new DirectFileTransferFailure(DIRECT_FILE_TRANSFER_ERROR.PREVIEW_HANDLE_INVALID, false), isDirectFileTransferStaleHandleError)).toBe(true);
    expect(isPreviewHandleRefreshableFailure(new Error('handle_expired'), isDirectFileTransferStaleHandleError)).toBe(true);

    // 1. Single AUTHORITY_EXPIRED (retryable: false from older daemon) clears stale lease, acquires fresh lease, and succeeds directly
    {
      const { ws, sent, emit } = createWs(directCapabilities);
      await probeDirectConnectivity(ws, undefined, 'server-1');

      const originalSendUrgent = ws.sendUrgent.bind(ws);
      let expiredOnce = false;
      ws.sendUrgent = ((message: Record<string, unknown>) => {
        if (message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT && !expiredOnce) {
          expiredOnce = true;
          sent.push(message);
          queueMicrotask(() => emit({
            type: DIRECT_FILE_TRANSFER_MSG.ERROR,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
            serverId: message.serverId,
            browserTabId: message.browserTabId,
            leaseId: message.leaseId,
            leaseGeneration: message.leaseGeneration,
            daemonGeneration: message.daemonGeneration,
            requestId: message.requestId,
            attemptId: message.attemptId,
            attempt: message.attempt,
            direction: message.direction,
            operationId: message.operationId,
            error: DIRECT_FILE_TRANSFER_ERROR.AUTHORITY_EXPIRED,
            retryable: false,
          }));
          return;
        }
        originalSendUrgent(message as never);
      }) as typeof ws.sendUrgent;

      const writers = [
        { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) },
        { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) },
      ];
      let wIdx = 0;
      const httpFallback = vi.fn().mockResolvedValue(undefined);
      await downloadPreviewWithDirectFallback({
        ws,
        serverId: 'server-1',
        previewHandle: 'preview-auth-expired-1',
        suggestedName: 'report.pdf',
        sessionName: 'deck_shared_main',
        destination: { handle: { createWritable: vi.fn().mockImplementation(async () => writers[wIdx++]!) } },
        httpFallback,
      });

      expect(expiredOnce).toBe(true);
      expect(httpFallback).not.toHaveBeenCalled();
      expect(writers[1]!.write).toHaveBeenCalledOnce();
      const opInits = sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT);
      expect(opInits).toHaveLength(2);
      expect(opInits[1]!.leaseId).not.toBe(opInits[0]!.leaseId);
    }

    // 2. Repeated AUTHORITY_EXPIRED (retryable: false across MAX_ATTEMPTS) negotiates fresh leases and falls back to HTTP cleanly
    {
      const { ws, sent, emit } = createWs(directCapabilities);
      await probeDirectConnectivity(ws, undefined, 'server-1');
      const originalSendUrgent = ws.sendUrgent.bind(ws);
      ws.sendUrgent = ((message: Record<string, unknown>) => {
        if (message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT) {
          sent.push(message);
          queueMicrotask(() => emit({
            type: DIRECT_FILE_TRANSFER_MSG.ERROR,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
            serverId: message.serverId,
            browserTabId: message.browserTabId,
            leaseId: message.leaseId,
            leaseGeneration: message.leaseGeneration,
            daemonGeneration: message.daemonGeneration,
            requestId: message.requestId,
            attemptId: message.attemptId,
            attempt: message.attempt,
            direction: message.direction,
            operationId: message.operationId,
            error: DIRECT_FILE_TRANSFER_ERROR.AUTHORITY_EXPIRED,
            retryable: false,
          }));
          return;
        }
        originalSendUrgent(message as never);
      }) as typeof ws.sendUrgent;

      apiMocks.streamAttachmentDownloadToWritable.mockClear();
      apiMocks.streamAttachmentDownloadToWritable.mockResolvedValueOnce(undefined);
      const writers: Array<{ write: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; abort: ReturnType<typeof vi.fn> }> = [];
      await downloadPreviewWithDirectFallback({
        ws,
        serverId: 'server-1',
        previewHandle: 'preview-auth-expired-exhausted',
        suggestedName: 'report.pdf',
        sessionName: 'deck_shared_main',
        destination: {
          handle: {
            createWritable: vi.fn().mockImplementation(async () => {
              const w = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
              writers.push(w);
              return w;
            }),
          },
        },
      });
      expect(sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toHaveLength(DIRECT_FILE_TRANSFER_LIMITS.MAX_ATTEMPTS);
      expect(apiMocks.streamAttachmentDownloadToWritable).toHaveBeenCalledOnce();
      expect(apiMocks.streamAttachmentDownloadToWritable.mock.calls[0]?.slice(0, 2)).toEqual([
        'server-1',
        'preview-auth-expired-exhausted',
      ]);
      expect(apiMocks.streamAttachmentDownloadToWritable.mock.calls[0]?.[3]).toBe('deck_shared_main');
    }

    // 3. Genuine permission denials remain TERMINAL with NO direct retry and NO HTTP fallback
    for (const terminalErr of [
      DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY,
      DIRECT_FILE_TRANSFER_ERROR.PREVIEW_POLICY_DENIED,
    ]) {
      const { ws, sent, emit } = createWs(directCapabilities);
      await probeDirectConnectivity(ws, undefined, 'server-1');
      const originalSendUrgent = ws.sendUrgent.bind(ws);
      ws.sendUrgent = ((message: Record<string, unknown>) => {
        if (message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT) {
          sent.push(message);
          queueMicrotask(() => emit({
            type: DIRECT_FILE_TRANSFER_MSG.ERROR,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
            serverId: message.serverId,
            browserTabId: message.browserTabId,
            leaseId: message.leaseId,
            leaseGeneration: message.leaseGeneration,
            daemonGeneration: message.daemonGeneration,
            requestId: message.requestId,
            attemptId: message.attemptId,
            attempt: message.attempt,
            direction: message.direction,
            operationId: message.operationId,
            error: terminalErr,
            retryable: false,
          }));
          return;
        }
        originalSendUrgent(message as never);
      }) as typeof ws.sendUrgent;

      apiMocks.streamAttachmentDownloadToWritable.mockClear();
      const httpFallback = vi.fn().mockResolvedValue(undefined);
      const writer = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
      await expect(downloadPreviewWithDirectFallback({
        ws,
        serverId: 'server-1',
        previewHandle: `preview-terminal-${terminalErr}`,
        suggestedName: 'secret.txt',
        destination: { handle: { createWritable: vi.fn().mockResolvedValue(writer) } },
        httpFallback,
      })).rejects.toMatchObject({ code: terminalErr });
      expect(sent.filter((m) => m.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toHaveLength(1);
      expect(apiMocks.streamAttachmentDownloadToWritable).not.toHaveBeenCalled();
      expect(httpFallback).not.toHaveBeenCalled();
    }
  });

  it('prefers Direct P2P first for normal uploads, falls back to R2 before HTTP on direct failure, and honors preferRelay=true', async () => {
    const {
      uploadFileWithDirectFallback,
      downloadPreviewWithDirectFallback,
      FILE_UPLOAD_TRANSPORT_MODE,
      FILE_DOWNLOAD_TRANSPORT_MODE,
    } = await import('../src/direct-file-transfer.js');
    const { setServerR2RelayEnabled, setFileRelayUser, saveFileRelayMode } = await import('../src/r2-relay-preference.js');

    try {
      setServerR2RelayEnabled(true);
      setFileRelayUser('r2-direct-first');

      // 1. Normal upload with R2RelayToggle ON STILL uses Direct P2P first and succeeds without calling R2
      saveFileRelayMode('r2-direct-first', FILE_RELAY_MODE.R2);
      apiMocks.tryUploadR2File.mockReset();
      apiMocks.uploadFile.mockReset();
      const { ws: upWs } = createWs(directCapabilities);
      const upModes: string[] = [];
      const directUpRes = await uploadFileWithDirectFallback({
        ws: upWs,
        serverId: 'server-1',
        file: createUploadFile('direct-even-when-toggle-on.txt', 'hello'),
        onMode: (m) => upModes.push(m),
      });
      expect(directUpRes.ok).toBe(true);
      expect(upModes).toContain(FILE_UPLOAD_TRANSPORT_MODE.DIRECT);
      expect(apiMocks.tryUploadR2File).not.toHaveBeenCalled();
      expect(apiMocks.uploadFile).not.toHaveBeenCalled();

      // 2. Normal upload when Direct P2P fails + R2 enabled (toggle OFF) falls back to R2 before HTTP
      saveFileRelayMode('r2-direct-first', FILE_RELAY_MODE.DIRECT);
      apiMocks.tryUploadR2File.mockResolvedValueOnce({
        ok: true,
        attachment: { id: 'att-r2-fallback', serverId: 'server-1', daemonPath: '/tmp/r2-fb.txt', downloadable: true },
      });
      const { ws: failUpWs } = createWs(directCapabilities);
      failUpWs.sendUrgent = vi.fn(); // hangs/fails direct connect
      vi.useFakeTimers();
      const fallbackUpPromise = uploadFileWithDirectFallback({
        ws: failUpWs,
        serverId: 'server-1',
        file: createUploadFile('fallback-r2.txt', 'data'),
      });
      await vi.advanceTimersByTimeAsync(25_000);
      const fallbackUpRes = await fallbackUpPromise;
      vi.useRealTimers();
      expect(fallbackUpRes.attachment.id).toBe('att-r2-fallback');
      expect(apiMocks.tryUploadR2File).toHaveBeenCalledWith(
        'server-1',
        expect.objectContaining({ name: 'fallback-r2.txt' }),
        undefined,
        expect.any(String),
        undefined,
        undefined,
        undefined,
        { allowServerR2: true },
      );
      expect(apiMocks.uploadFile).not.toHaveBeenCalled();

      // 3. When R2 fallback returns null (204/404) or retryable error, upload falls through to HTTP with skipR2Fallback=true
      apiMocks.tryUploadR2File.mockRejectedValueOnce(new apiMocks.ApiError(502, 'bad_gateway'));
      apiMocks.uploadFile.mockResolvedValueOnce({
        ok: true,
        attachment: { id: 'att-http-fb', serverId: 'server-1', daemonPath: '/tmp/http-fb.txt', downloadable: true },
      });
      const { ws: legacyUpWs } = createWs([]);
      const httpUpRes = await uploadFileWithDirectFallback({
        ws: legacyUpWs,
        serverId: 'server-1',
        file: createUploadFile('http-fb.txt', 'data'),
      });
      expect(httpUpRes.attachment.id).toBe('att-http-fb');
      expect(apiMocks.uploadFile).toHaveBeenCalledWith(
        'server-1',
        expect.objectContaining({ name: 'http-fb.txt' }),
        undefined,
        expect.any(String),
        undefined,
        undefined,
        undefined,
        { skipR2Fallback: true },
      );

      // 4. Explicit preferRelay=true upload skips Direct P2P even when Direct capabilities are present
      apiMocks.tryUploadR2File.mockReset();
      apiMocks.uploadFile.mockReset();
      apiMocks.tryUploadR2File.mockResolvedValueOnce({
        ok: true,
        attachment: { id: 'att-r2-explicit', serverId: 'server-1', daemonPath: '/tmp/r2-ex.txt', downloadable: true },
      });
      const prevPcCount = FakePeerConnection.instances.length;
      const explicitUp = await uploadFileWithDirectFallback({
        ws: upWs,
        serverId: 'server-1',
        file: createUploadFile('explicit-relay.txt', 'payload'),
        preferRelay: true,
      });
      expect(explicitUp.attachment.id).toBe('att-r2-explicit');
      expect(FakePeerConnection.instances.length).toBe(prevPcCount);
      expect(apiMocks.tryUploadR2File).toHaveBeenCalledTimes(1);

      // 4b. When destinationDirectory is set or server R2 is disabled, preferRelay=true MUST still use Direct P2P (even > MAX_FILE_SIZE)
      apiMocks.tryUploadR2File.mockReset();
      apiMocks.uploadFile.mockReset();
      const oversizedForHttp = new File([new Uint8Array(64)], 'huge.bin');
      Object.defineProperty(oversizedForHttp, 'size', { value: 2 * 1024 * 1024 * 1024 + 1, configurable: true });
      const { ws: dirWs, sent: dirSent } = createWs(directCapabilities);
      const dirRes = await uploadFileWithDirectFallback({
        ws: dirWs,
        serverId: 'server-1',
        file: createUploadFile('controlled-node.txt', 'hello'),
        destinationDirectory: '/tmp/target',
        preferRelay: true,
      });
      expect(dirRes.ok).toBe(true);
      expect(apiMocks.tryUploadR2File).not.toHaveBeenCalled();
      expect(dirSent.some((m) => m.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT)).toBe(true);

      setServerR2RelayEnabled(false);
      apiMocks.tryUploadR2File.mockReset();
      apiMocks.uploadFile.mockReset();
      const { ws: noR2Ws, sent: noR2Sent } = createWs(directCapabilities, 'terminal_failed');
      await expect(uploadFileWithDirectFallback({
        ws: noR2Ws,
        serverId: 'server-1',
        file: oversizedForHttp,
        preferRelay: true,
      })).rejects.toThrow();
      expect(noR2Sent.some((m) => m.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT && m.size === oversizedForHttp.size)).toBe(true);
      expect(apiMocks.tryUploadR2File).not.toHaveBeenCalled();
      expect(apiMocks.uploadFile).not.toHaveBeenCalled();
      setServerR2RelayEnabled(true);
    } finally {
      vi.useRealTimers();
      setServerR2RelayEnabled(false);
      setFileRelayUser(null);
    }
  });

  it('prefers Direct P2P first for normal downloads, falls back to R2 before HTTP on direct failure, and honors preferRelay=true', async () => {
    const {
      probeDirectConnectivity,
      downloadPreviewWithDirectFallback,
      FILE_DOWNLOAD_TRANSPORT_MODE,
    } = await import('../src/direct-file-transfer.js');
    const { setServerR2RelayEnabled, setFileRelayUser, saveFileRelayMode } = await import('../src/r2-relay-preference.js');

    try {
      setServerR2RelayEnabled(true);
      setFileRelayUser('r2-direct-first-dl');
      saveFileRelayMode('r2-direct-first-dl', FILE_RELAY_MODE.DIRECT);

      // 5. Normal download (toggle OFF, preferRelay unset) tries Direct P2P first without calling R2
      apiMocks.prepareR2AttachmentDownload.mockReset();
      apiMocks.streamAttachmentDownloadToWritable.mockReset();
      const writer1 = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
      const { ws: dlWs } = createWs(directCapabilities);
      await downloadPreviewWithDirectFallback({
        ws: dlWs,
        serverId: 'server-1',
        previewHandle: 'dl-direct-first',
        destination: { handle: { createWritable: vi.fn().mockResolvedValue(writer1) } },
      });
      expect(writer1.close).toHaveBeenCalledTimes(1);
      expect(apiMocks.prepareR2AttachmentDownload).not.toHaveBeenCalled();

      // 6. Normal download when Direct P2P fails (non-terminal) falls back to R2 before HTTP
      apiMocks.prepareR2AttachmentDownload.mockResolvedValueOnce('https://r2.example.com/dl-fallback');
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(new TextEncoder().encode('r2-bytes'), { status: 200, headers: { 'content-length': '8' } }),
      );
      const { ws: failDlWs, emit: failDlEmit } = createWs(directCapabilities);
      await probeDirectConnectivity(failDlWs, undefined, 'server-1');
      const origFailSendUrgent = failDlWs.sendUrgent.bind(failDlWs);
      failDlWs.sendUrgent = ((message: Record<string, unknown>) => {
        if (message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT) {
          queueMicrotask(() => failDlEmit({
            type: DIRECT_FILE_TRANSFER_MSG.ERROR,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
            serverId: message.serverId,
            browserTabId: message.browserTabId,
            leaseId: message.leaseId,
            leaseGeneration: message.leaseGeneration,
            daemonGeneration: message.daemonGeneration,
            requestId: message.requestId,
            attemptId: message.attemptId,
            attempt: message.attempt,
            direction: message.direction,
            operationId: message.operationId,
            error: DIRECT_FILE_TRANSFER_ERROR.AUTHORITY_EXPIRED,
            retryable: false,
          }));
          return;
        }
        origFailSendUrgent(message as never);
      }) as typeof failDlWs.sendUrgent;
      const writer2 = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
      const dlModes: string[] = [];
      await downloadPreviewWithDirectFallback({
        ws: failDlWs,
        serverId: 'server-1',
        previewHandle: 'dl-r2-fallback',
        destination: { handle: { createWritable: vi.fn().mockResolvedValue(writer2) } },
        onMode: (m) => dlModes.push(m),
      });
      expect(dlModes).toContain(FILE_DOWNLOAD_TRANSPORT_MODE.FALLING_BACK);
      expect(apiMocks.prepareR2AttachmentDownload).toHaveBeenCalledWith(
        'server-1',
        'dl-r2-fallback',
        undefined,
        undefined,
        expect.any(Function),
        { allowServerR2: true },
      );
      expect(apiMocks.streamAttachmentDownloadToWritable).not.toHaveBeenCalled();

      // 7. Explicit preferRelay=true download (toggle OFF) skips Direct P2P and downloads via R2
      apiMocks.prepareR2AttachmentDownload.mockReset();
      apiMocks.prepareR2AttachmentDownload.mockResolvedValueOnce('https://r2.example.com/dl-explicit');
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(new TextEncoder().encode('r2-ex'), { status: 200, headers: { 'content-length': '5' } }),
      );
      const writer3 = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
      const pcBeforeExplicitDl = FakePeerConnection.instances.length;
      await downloadPreviewWithDirectFallback({
        ws: dlWs,
        serverId: 'server-1',
        previewHandle: 'dl-explicit-r2',
        destination: { handle: { createWritable: vi.fn().mockResolvedValue(writer3) } },
        preferRelay: true,
      });
      expect(FakePeerConnection.instances.length).toBe(pcBeforeExplicitDl);
      expect(writer3.close).toHaveBeenCalledTimes(1);

      // 8. Terminal direct error never falls back to R2 or HTTP even when R2 is enabled
      apiMocks.prepareR2AttachmentDownload.mockReset();
      const { ws: termWs, emit: termEmit } = createWs(directCapabilities);
      await probeDirectConnectivity(termWs, undefined, 'server-1');
      const origTermSendUrgent = termWs.sendUrgent.bind(termWs);
      termWs.sendUrgent = ((message: Record<string, unknown>) => {
        if (message.type === DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT) {
          queueMicrotask(() => termEmit({
            type: DIRECT_FILE_TRANSFER_MSG.ERROR,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
            serverId: message.serverId,
            browserTabId: message.browserTabId,
            leaseId: message.leaseId,
            leaseGeneration: message.leaseGeneration,
            daemonGeneration: message.daemonGeneration,
            requestId: message.requestId,
            attemptId: message.attemptId,
            attempt: message.attempt,
            direction: message.direction,
            operationId: message.operationId,
            error: DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY,
            retryable: false,
          }));
          return;
        }
        origTermSendUrgent(message as never);
      }) as typeof termWs.sendUrgent;
      const writer4 = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
      await expect(downloadPreviewWithDirectFallback({
        ws: termWs,
        serverId: 'server-1',
        previewHandle: 'dl-terminal-no-r2',
        destination: { handle: { createWritable: vi.fn().mockResolvedValue(writer4) } },
      })).rejects.toMatchObject({ code: DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY });
      expect(apiMocks.prepareR2AttachmentDownload).not.toHaveBeenCalled();
      expect(apiMocks.streamAttachmentDownloadToWritable).not.toHaveBeenCalled();

      // 9. Controlled node returning 204 on R2 download still uses Direct P2P (for both toggle ON and preferRelay=true),
      //    and keeps r2FallbackAttempted=true so a subsequent Direct failure goes straight to HTTP with only 1 R2 POST
      apiMocks.prepareR2AttachmentDownload.mockReset();
      apiMocks.streamAttachmentDownloadToWritable.mockReset();
      saveFileRelayMode('r2-direct-first-dl', FILE_RELAY_MODE.R2);
      apiMocks.prepareR2AttachmentDownload.mockResolvedValueOnce(null);
      const writerCtrl204 = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
      await downloadPreviewWithDirectFallback({
        ws: dlWs,
        serverId: 'server-1',
        previewHandle: 'dl-controlled-204',
        destination: { handle: { createWritable: vi.fn().mockResolvedValue(writerCtrl204) } },
      });
      expect(apiMocks.prepareR2AttachmentDownload).toHaveBeenCalledTimes(1);
      expect(writerCtrl204.close).toHaveBeenCalledTimes(1);

      apiMocks.prepareR2AttachmentDownload.mockReset();
      apiMocks.prepareR2AttachmentDownload.mockResolvedValueOnce(null);
      apiMocks.streamAttachmentDownloadToWritable.mockResolvedValueOnce(undefined);
      const writerCtrlFail = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
      await downloadPreviewWithDirectFallback({
        ws: failDlWs,
        serverId: 'server-1',
        previewHandle: 'dl-controlled-204-http',
        destination: { handle: { createWritable: vi.fn().mockResolvedValue(writerCtrlFail) } },
        preferRelay: true,
      });
      expect(apiMocks.prepareR2AttachmentDownload).toHaveBeenCalledTimes(1);
      expect(apiMocks.streamAttachmentDownloadToWritable).toHaveBeenCalledTimes(1);

      // 10. Explicit preferRelay=true download when server R2 is disabled still uses Direct P2P cleanly
      setServerR2RelayEnabled(false);
      apiMocks.prepareR2AttachmentDownload.mockReset();
      const writerR2Off = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), abort: vi.fn().mockResolvedValue(undefined) };
      await downloadPreviewWithDirectFallback({
        ws: dlWs,
        serverId: 'server-1',
        previewHandle: 'dl-prefer-r2-off',
        destination: { handle: { createWritable: vi.fn().mockResolvedValue(writerR2Off) } },
        preferRelay: true,
      });
      expect(apiMocks.prepareR2AttachmentDownload).not.toHaveBeenCalled();
      expect(writerR2Off.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      setServerR2RelayEnabled(false);
      setFileRelayUser(null);
    }
  }, 15_000);

  it('blocks direct->HTTP fallback with 403 http_file_relay_disabled when HTTP relay is disabled while preserving direct->R2 fallback', async () => {
    const {
      uploadFileWithDirectFallback,
      downloadPreviewWithDirectFallback,
    } = await import('../src/direct-file-transfer.js');
    const {
      setServerHttpFileRelayEnabled,
      setServerR2RelayEnabled,
      setFileRelayUser,
    } = await import('../src/r2-relay-preference.js');

    setFileRelayUser('http-relay-off-user');
    try {
      // 1. Direct upload unavailable + HTTP relay disabled + R2 enabled (no destinationDirectory) -> R2 succeeds
      setServerHttpFileRelayEnabled(false);
      setServerR2RelayEnabled(true);
      apiMocks.tryUploadR2File.mockReset().mockResolvedValueOnce({ ok: true, attachment: { id: 'r2-ok' } });
      apiMocks.uploadFile.mockReset();
      const file = new File(['hello'], 'hello.txt', { type: 'text/plain' });
      await expect(uploadFileWithDirectFallback({
        ws: null,
        serverId: 'server-1',
        file,
      })).resolves.toMatchObject({ attachment: { id: 'r2-ok' } });
      expect(apiMocks.tryUploadR2File).toHaveBeenCalledTimes(1);
      expect(apiMocks.uploadFile).not.toHaveBeenCalled();

      // 2. Direct upload unavailable + destinationDirectory + HTTP relay disabled -> immediate 403 without uploadFile or R2
      apiMocks.tryUploadR2File.mockReset();
      apiMocks.uploadFile.mockReset();
      await expect(uploadFileWithDirectFallback({
        ws: null,
        serverId: 'server-1',
        file,
        destinationDirectory: '/tmp/dest',
      })).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      expect(apiMocks.tryUploadR2File).not.toHaveBeenCalled();
      expect(apiMocks.uploadFile).not.toHaveBeenCalled();

      // 3. Direct download unavailable + HTTP relay disabled + R2 disabled -> fails closed BEFORE opening writer or hitting HTTP
      setServerR2RelayEnabled(false);
      apiMocks.prepareR2AttachmentDownload.mockReset();
      apiMocks.streamAttachmentDownloadToWritable.mockReset();
      apiMocks.downloadAttachment.mockReset();
      const { ws: noDirectWs } = createWs(null);
      const createWritable = vi.fn();
      await expect(downloadPreviewWithDirectFallback({
        ws: noDirectWs,
        serverId: 'server-1',
        previewHandle: 'dl-no-http-relay',
        destination: { handle: { createWritable } },
      })).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      expect(createWritable).not.toHaveBeenCalled();
      expect(apiMocks.streamAttachmentDownloadToWritable).not.toHaveBeenCalled();
      expect(apiMocks.downloadAttachment).not.toHaveBeenCalled();

      // 4. Direct download unavailable without destination (browser fallback) -> uses R2 if ready, or fails closed with 403 if R2 unavailable
      setServerR2RelayEnabled(true);
      apiMocks.prepareR2AttachmentDownload.mockResolvedValueOnce('https://r2.example/dl-ok');
      apiMocks.handoffR2Download.mockResolvedValueOnce(undefined);
      await downloadPreviewWithDirectFallback({
        ws: noDirectWs,
        serverId: 'server-1',
        previewHandle: 'dl-r2-fallback-ok',
        destination: null,
      });
      expect(apiMocks.handoffR2Download).toHaveBeenCalledWith('https://r2.example/dl-ok', undefined);
      expect(apiMocks.downloadAttachment).not.toHaveBeenCalled();

      apiMocks.prepareR2AttachmentDownload.mockResolvedValueOnce(null);
      await expect(downloadPreviewWithDirectFallback({
        ws: noDirectWs,
        serverId: 'server-1',
        previewHandle: 'dl-r2-none-http-off',
        destination: null,
      })).rejects.toMatchObject({
        status: 403,
        code: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED,
      });
      expect(apiMocks.downloadAttachment).not.toHaveBeenCalled();
    } finally {
      setServerHttpFileRelayEnabled(true);
      setServerR2RelayEnabled(false);
      setFileRelayUser(null);
    }
  });
});
