import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import {
  DirectFileTransferRouter,
  type DirectFileTransferIceServerRequestContext,
} from '../src/ws/direct-file-transfer-router.js';
import { createTurnIceServerAuthority } from '../src/ws/turn-credentials.js';
import logger from '../src/util/logger.js';
import { getCounter, resetMetricsForTests, snapshotCounters } from '../src/util/metrics.js';
import {
  DIRECT_FILE_TRANSFER_DIRECTION,
  DIRECT_FILE_TRANSFER_ERROR,
  DIRECT_FILE_TRANSFER_ERROR_SCOPE,
  DIRECT_FILE_TRANSFER_LIMITS,
  DIRECT_FILE_TRANSFER_MSG,
  DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
  DIRECT_FILE_TRANSFER_TERMINAL_STATE,
  DIRECT_FILE_TRANSFER_OPERATION_STATE,
  validateDirectFileTransferServerMessage,
  type DirectFileTransferLeaseReady,
} from '../../shared/direct-file-transfer.js';
import { encodeSessionIdentityDirectHandle } from '../../shared/session-identity.js';

const SERVER_ID = 'server-1';
const TAB_A = 'browser-tab-a1';
const LEASE_REQUEST = 'lease-request-1';
const OPERATION_ID = 'operation-id-1';
const ATTEMPT_ID = 'attempt-id-1';
const ATTEMPT_REQUEST = 'attempt-request-1';

function fixture(nowFn?: () => number) {
  const browserA = {} as WebSocket;
  const browserB = {} as WebSocket;
  const browserMessages = new Map<WebSocket, Array<Record<string, unknown>>>();
  const daemonMessages: Array<Record<string, unknown>> = [];
  let generation = 3;
  let available = true;
  let supported = true;
  let identityAllowed = true;
  const identityChecks: Array<{ scope: string; scopeKey: string; sessionName: string | undefined }> = [];
  const sendDaemon = vi.fn((message: Record<string, unknown>, expectedGeneration: number) => {
    if (!available || expectedGeneration !== generation) return false;
    daemonMessages.push(message);
    return true;
  });
  const router = new DirectFileTransferRouter({
    serverId: () => SERVER_ID,
    daemonAvailable: () => available,
    daemonSupportsDirect: () => supported,
    daemonGeneration: () => generation,
    resumeTicketSigningKey: () => 'test-direct-file-transfer-resume-signing-key',
    sendDaemon,
    sendBrowser: (socket, message) => {
      const rows = browserMessages.get(socket) ?? [];
      rows.push(message);
      browserMessages.set(socket, rows);
    },
    authorizeIdentityOperation: (_socket, scope, scopeKey, sessionName) => {
      identityChecks.push({ scope, scopeKey, sessionName });
      return identityAllowed;
    },
    ...(nowFn ? { now: nowFn } : {}),
  });
  return {
    router,
    browserA,
    browserB,
    daemonMessages,
    sendDaemon,
    messages: (socket: WebSocket) => browserMessages.get(socket) ?? [],
    setGeneration: (value: number) => { generation = value; router.setDaemonGeneration(value); },
    setAvailable: (value: boolean) => { available = value; },
    setSupported: (value: boolean) => { supported = value; },
    identityChecks,
    setIdentityAllowed: (value: boolean) => { identityAllowed = value; },
  };
}

function leaseInit(requestId = LEASE_REQUEST, browserTabId = TAB_A) {
  return {
    type: DIRECT_FILE_TRANSFER_MSG.LEASE_INIT,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    requestId,
    serverId: SERVER_ID,
    browserTabId,
  } as const;
}

function readyLease(f: ReturnType<typeof fixture>, socket = f.browserA, userId = 'user-a') {
  expect(f.router.handleBrowser(socket, userId, leaseInit())).toBe(true);
  const prepare = f.daemonMessages.at(-1)!;
  expect(prepare).toMatchObject({
    type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE,
    requestId: LEASE_REQUEST,
    serverId: SERVER_ID,
    browserTabId: TAB_A,
  });
  expect(f.messages(socket)).toHaveLength(0);
  f.router.handleDaemon({
    type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    requestId: LEASE_REQUEST,
    serverId: SERVER_ID,
    browserTabId: TAB_A,
    leaseId: prepare.leaseId,
    leaseGeneration: prepare.leaseGeneration,
    daemonGeneration: prepare.daemonGeneration,
  }, prepare.daemonGeneration as number);
  const ready = f.messages(socket).at(-1) as DirectFileTransferLeaseReady;
  expect(ready).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.LEASE_READY, requestId: LEASE_REQUEST });
  return ready;
}

function uploadInit(lease: DirectFileTransferLeaseReady, overrides: Record<string, unknown> = {}) {
  return {
    type: DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    serverId: SERVER_ID,
    browserTabId: TAB_A,
    leaseId: lease.leaseId,
    leaseGeneration: lease.leaseGeneration,
    daemonGeneration: lease.daemonGeneration,
    requestId: ATTEMPT_REQUEST,
    attemptId: ATTEMPT_ID,
    attempt: 1,
    direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
    operationId: OPERATION_ID,
    clientUploadId: OPERATION_ID,
    filename: 'large.bin',
    size: 9,
    sessionName: 'deck_project_brain',
    ...overrides,
  };
}

function downloadInit(lease: DirectFileTransferLeaseReady, overrides: Record<string, unknown> = {}) {
  return {
    type: DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    serverId: SERVER_ID,
    browserTabId: TAB_A,
    leaseId: lease.leaseId,
    leaseGeneration: lease.leaseGeneration,
    daemonGeneration: lease.daemonGeneration,
    requestId: ATTEMPT_REQUEST,
    attemptId: ATTEMPT_ID,
    attempt: 1,
    direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
    operationId: OPERATION_ID,
    clientDownloadId: OPERATION_ID,
    previewHandle: 'preview-handle-1',
    sessionName: 'deck_project_brain',
    ...overrides,
  };
}

describe('DirectFileTransferRouter v2', () => {
  beforeEach(() => {
    resetMetricsForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });


  it('P4: a not_found status reaches the browser as a VALID frame', () => {
    // daemon -> router -> shared validator, end to end. `not_found` discharges
    // an attempt, so the daemon settles its obligation on it -- but its STATUS
    // is NOT terminal-shaped: isServerStatus forbids idleExpiresAt on it.
    // Reusing the discharge predicate as a wire-shape predicate made the router
    // append that field, the frame failed validation, and the browser dropped
    // it in parseMatchingControl before it could reach its own non-retryable
    // OPERATION_NOT_FOUND branch -- leaving recovery to a 15s deadline.
    const f = fixture();
    const lease = readyLease(f);
    expect(f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease))).toBe(true);
    const authorized = f.daemonMessages.at(-1)!;

    const before = f.messages(f.browserA).length;
    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.STATUS,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      requestId: authorized.requestId,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      state: DIRECT_FILE_TRANSFER_OPERATION_STATE.NOT_FOUND,
    }, lease.daemonGeneration);

    const routed = f.messages(f.browserA).slice(before)
      .find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS);
    expect(routed, 'the not_found status must reach the browser at all').toBeDefined();
    expect(routed, 'a not_found STATUS may not carry idleExpiresAt').not.toHaveProperty('idleExpiresAt');
    expect(
      validateDirectFileTransferServerMessage(routed).ok,
      'the browser drops anything the shared validator rejects',
    ).toBe(true);
  });

  it('P4: not_found releases its attempt route, so the next operation is still authorized', () => {
    // Wire validity is not lifecycle discharge. The router released an attempt
    // only for TERMINAL / ERROR / committed|canceled|failed -- an INLINE copy
    // of the terminal-SHAPE set deciding a lifecycle question. `not_found` ends
    // an operation, but its route survived until the two-hour authority timer,
    // counting against MAX_ACTIVE_CHANNELS_PER_LEASE the whole time. The
    // previous regression checked only that the frame validated, so it could
    // not see this.
    const f = fixture();
    const lease = readyLease(f);
    const cap = DIRECT_FILE_TRANSFER_LIMITS.MAX_ACTIVE_CHANNELS_PER_LEASE;

    for (let i = 0; i < cap; i += 1) {
      expect(
        f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease, {
          requestId: `not-found-attempt-request-${i}`,
          attemptId: `not-found-attempt-${i}`,
          operationId: `not-found-operation-${i}`,
          clientUploadId: `not-found-operation-${i}`,
        })),
        `operation ${i} must be authorized`,
      ).toBe(true);
      const authorized = f.daemonMessages.at(-1)!;
      f.router.handleDaemon({
        type: DIRECT_FILE_TRANSFER_MSG.STATUS,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        serverId: SERVER_ID,
        browserTabId: TAB_A,
        leaseId: lease.leaseId,
        leaseGeneration: lease.leaseGeneration,
        daemonGeneration: lease.daemonGeneration,
        requestId: authorized.requestId,
        attemptId: `not-found-attempt-${i}`,
        attempt: 1,
        direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
        operationId: `not-found-operation-${i}`,
        state: DIRECT_FILE_TRANSFER_OPERATION_STATE.NOT_FOUND,
      }, lease.daemonGeneration);
    }

    // Every route must have been released; a further distinct operation is
    // admitted rather than refused as too_many_channels.
    const before = f.messages(f.browserA).length;
    expect(
      f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease, {
        requestId: 'after-not-found-request',
        attemptId: 'after-not-found-attempt',
        operationId: 'after-not-found-operation',
        clientUploadId: 'after-not-found-operation',
      })),
      'four ended operations must not keep the lease at its channel ceiling',
    ).toBe(true);
    expect(
      f.messages(f.browserA).slice(before).filter((message) => (
        message.type === DIRECT_FILE_TRANSFER_MSG.ERROR
      )),
      'no too_many_channels refusal',
    ).toEqual([]);
  });

  it('P4: a committed status still carries idleExpiresAt and still validates', () => {
    // The boundary assertion the consumer-impact checklist requires: narrowing
    // the shape predicate must not stop terminal-SHAPED outcomes from carrying
    // the field the validator requires of them.
    const f = fixture();
    const lease = readyLease(f);
    expect(f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease))).toBe(true);
    const authorized = f.daemonMessages.at(-1)!;

    const before = f.messages(f.browserA).length;
    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.STATUS,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      requestId: authorized.requestId,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.CANCELED,
    }, lease.daemonGeneration);

    const routed = f.messages(f.browserA).slice(before)
      .find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.STATUS);
    expect(routed).toBeDefined();
    expect(routed, 'a terminal-shaped STATUS must carry it').toHaveProperty('idleExpiresAt');
    expect(validateDirectFileTransferServerMessage(routed).ok).toBe(true);
  });

  it('P4: routes a lost-lease notice to exactly its own lease socket', () => {
    const f = fixture();
    const leaseA = readyLease(f, f.browserA, 'user-a');

    // A second live lease on another socket. LEASE_LOST carries no requestId,
    // so nothing but the lease id can decide where it goes; cross-talk here
    // would tear down a lease whose peer is perfectly healthy.
    expect(f.router.handleBrowser(f.browserB, 'user-b', {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_INIT,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'lease-request-2',
      serverId: SERVER_ID,
      browserTabId: 'browser-tab-b1',
    })).toBe(true);
    const prepareB = f.daemonMessages.at(-1)!;
    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'lease-request-2',
      serverId: SERVER_ID,
      browserTabId: 'browser-tab-b1',
      leaseId: prepareB.leaseId,
      leaseGeneration: prepareB.leaseGeneration,
      daemonGeneration: prepareB.daemonGeneration,
    }, prepareB.daemonGeneration as number);

    const beforeB = f.messages(f.browserB).length;
    expect(f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_LOST,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: leaseA.leaseId,
      leaseGeneration: leaseA.leaseGeneration,
      daemonGeneration: leaseA.daemonGeneration,
    }, leaseA.daemonGeneration)).toBe(true);

    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_LOST,
      leaseId: leaseA.leaseId,
      leaseGeneration: leaseA.leaseGeneration,
      daemonGeneration: leaseA.daemonGeneration,
    });
    expect(f.messages(f.browserB), 'another lease must not be disturbed').toHaveLength(beforeB);
  });

  it('P4: drops a lost-lease notice for an unknown or superseded lease', () => {
    const f = fixture();
    const leaseA = readyLease(f, f.browserA, 'user-a');
    const before = f.messages(f.browserA).length;
    const lost = (overrides: Record<string, unknown>) => ({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_LOST,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: leaseA.leaseId,
      leaseGeneration: leaseA.leaseGeneration,
      daemonGeneration: leaseA.daemonGeneration,
      ...overrides,
    });
    f.router.handleDaemon(lost({ leaseId: 'lease-that-never-existed' }), leaseA.daemonGeneration);
    f.router.handleDaemon(lost({ browserTabId: 'browser-tab-b1' }), leaseA.daemonGeneration);
    f.router.handleDaemon(lost({ leaseGeneration: leaseA.leaseGeneration + 1 }), leaseA.daemonGeneration);
    // A notice stamped by a daemon generation this Server pod has moved past
    // must not reach the browser either.
    f.router.handleDaemon(lost({}), leaseA.daemonGeneration - 1);
    expect(f.messages(f.browserA)).toHaveLength(before);
  });

  it('waits for daemon LEASE_PREPARED before ready or lease-scoped signaling', () => {
    const f = fixture();
    expect(f.router.handleBrowser(f.browserA, 'user-a', leaseInit())).toBe(true);
    const prepare = f.daemonMessages[0]!;
    expect(prepare.type).toBe(DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE);
    expect(f.messages(f.browserA)).toEqual([]);

    const earlyOffer = {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'offer-request-1',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: prepare.leaseId,
      leaseGeneration: prepare.leaseGeneration,
      daemonGeneration: prepare.daemonGeneration,
      sdp: 'v=0\r\no=browser 1 1 IN IP4 127.0.0.1',
    };
    f.router.handleBrowser(f.browserA, 'user-a', earlyOffer);
    expect(f.daemonMessages).toHaveLength(1);
    // A signal from the bound lease before PREPARE completes is not an
    // authority forgery. It must be retryable so the browser reaches the
    // guaranteed retry-then-HTTP fallback instead of terminally stalling.
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.LEASE,
      error: DIRECT_FILE_TRANSFER_ERROR.STALE_DAEMON_GENERATION,
      retryable: true,
    });

    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: LEASE_REQUEST,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: prepare.leaseId,
      leaseGeneration: prepare.leaseGeneration,
      daemonGeneration: prepare.daemonGeneration,
    }, 3);
    const ready = f.messages(f.browserA).at(-1) as DirectFileTransferLeaseReady;
    expect(ready.type).toBe(DIRECT_FILE_TRANSFER_MSG.LEASE_READY);

    f.router.handleBrowser(f.browserA, 'user-a', earlyOffer);
    expect(f.daemonMessages).toHaveLength(2);
    expect(f.daemonMessages.at(-1)).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER, sdp: earlyOffer.sdp });
    expect(f.daemonMessages.at(-1)).not.toHaveProperty('authority');
  });

  it('re-prepares an existing Server route before declaring it reusable', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const f = fixture();
    const original = readyLease(f);

    // Browser socket loss extends only the Server route. The daemon does not
    // observe that event and will independently evict its peer at the original
    // idle deadline. A later LEASE_INIT must therefore prove the daemon peer
    // exists again instead of returning an immediately-stale LEASE_READY.
    vi.advanceTimersByTime(DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - 1_000);
    f.router.dropSocket(f.browserA);
    vi.advanceTimersByTime(2_000);

    const daemonCount = f.daemonMessages.length;
    f.router.handleBrowser(f.browserB, 'user-a', leaseInit('lease-request-reuse-1'));
    expect(f.daemonMessages).toHaveLength(daemonCount + 1);
    const prepare = f.daemonMessages.at(-1)!;
    expect(prepare).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE,
      requestId: 'lease-request-reuse-1',
      leaseId: original.leaseId,
    });
    expect(f.messages(f.browserB)).toEqual([]);

    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'lease-request-reuse-1',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: prepare.leaseId,
      leaseGeneration: prepare.leaseGeneration,
      daemonGeneration: prepare.daemonGeneration,
    }, prepare.daemonGeneration as number);
    expect(f.messages(f.browserB).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_READY,
      requestId: 'lease-request-reuse-1',
      leaseId: original.leaseId,
    });
  });

  it('routes a daemon missing-lease signal error back to the exact browser offer', () => {
    const f = fixture();
    const lease = readyLease(f);
    const offer = {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'missing-lease-offer-1',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      sdp: 'v=0\r\no=browser 1 1 IN IP4 127.0.0.1',
    } as const;
    f.router.handleBrowser(f.browserA, 'user-a', offer);

    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.LEASE,
      requestId: offer.requestId,
      error: DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED,
      retryable: true,
    }, lease.daemonGeneration);

    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.LEASE,
      requestId: offer.requestId,
      error: DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED,
      retryable: true,
    });
  });

  it('renews an attached prepared lease on Server even when the browser timer is suspended', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const f = fixture();
    const lease = readyLease(f);
    const daemonCount = f.daemonMessages.length;
    const browserCount = f.messages(f.browserA).length;

    vi.advanceTimersByTime(
      DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS
        - DIRECT_FILE_TRANSFER_LIMITS.LEASE_RENEW_LEAD_MS + 1,
    );

    expect(f.daemonMessages).toHaveLength(daemonCount + 1);
    const renewal = f.daemonMessages.at(-1)!;
    expect(renewal).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
    });
    expect(renewal.requestId).not.toBe(LEASE_REQUEST);
    expect(f.messages(f.browserA)).toHaveLength(browserCount);

    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: renewal.requestId,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: renewal.leaseId,
      leaseGeneration: renewal.leaseGeneration,
      daemonGeneration: renewal.daemonGeneration,
    }, renewal.daemonGeneration as number);

    // Server-owned keepalive refreshes daemon state only. The browser gets a
    // rotated ticket on its next normal INIT/REBIND, not an unsolicited frame.
    expect(f.messages(f.browserA)).toHaveLength(browserCount);
  });

  it('stops Server-owned renewal as soon as the browser socket is gone', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const f = fixture();
    readyLease(f);
    const daemonCount = f.daemonMessages.length;

    f.router.dropSocket(f.browserA);
    vi.advanceTimersByTime(
      DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS
        - DIRECT_FILE_TRANSFER_LIMITS.LEASE_RENEW_LEAD_MS + 1,
    );

    expect(f.daemonMessages).toHaveLength(daemonCount);
  });

  it('marks matching lease signaling during daemon rebind as retryable without forwarding it', () => {
    const f = fixture();
    const lease = readyLease(f);
    f.setGeneration((lease.daemonGeneration ?? 0) + 1);
    const staleOffer = {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'offer-during-rebind',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      sdp: 'v=0\r\no=browser 1 1 IN IP4 127.0.0.1',
    } as const;
    const daemonCount = f.daemonMessages.length;
    f.router.handleBrowser(f.browserA, 'user-a', staleOffer);

    expect(f.daemonMessages).toHaveLength(daemonCount);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.LEASE,
      requestId: staleOffer.requestId,
      error: DIRECT_FILE_TRANSFER_ERROR.STALE_DAEMON_GENERATION,
      retryable: true,
    });
  });

  it('relays validated lease answer only to the bound browser socket', () => {
    const f = fixture();
    const lease = readyLease(f);
    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_ANSWER,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'answer-request-1',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      sdp: 'v=0\r\no=daemon 1 1 IN IP4 127.0.0.1',
    }, lease.daemonGeneration);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.LEASE_ANSWER });
    expect(f.messages(f.browserB)).toEqual([]);
  });

  it('maps a stable upload operation to a fresh exact authority without carrying bytes', () => {
    const f = fixture();
    const lease = readyLease(f);
    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease, {
      destinationDirectory: 'C:\\Users\\admin\\Desktop',
    }));
    const prepare = f.daemonMessages.at(-1)!;
    const authorized = f.messages(f.browserA).at(-1)!;
    expect(prepare).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.PREPARE,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      clientUploadId: OPERATION_ID,
      destinationDirectory: 'C:\\Users\\admin\\Desktop',
    });
    expect(authorized).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.AUTHORIZED,
      authority: expect.any(String),
      destinationDirectory: 'C:\\Users\\admin\\Desktop',
    });
    for (const frame of [prepare, authorized]) {
      expect(frame).not.toHaveProperty('chunk');
      expect(frame).not.toHaveProperty('content');
      expect(frame).not.toHaveProperty('bytes');
    }

    f.router.handleBrowser(f.browserB, 'user-a', uploadInit(lease));
    expect(f.messages(f.browserB).at(-1)).toMatchObject({ error: DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY });
  });

  it('classifies evicted or stale-generation OPERATION_INIT as retryable LEASE_EXPIRED while keeping cross-owner mismatches INVALID_AUTHORITY', () => {
    const f = fixture();
    const lease = readyLease(f);
    const daemonBefore = f.daemonMessages.length;

    // Evicted / unknown leaseId on server -> retryable LEASE_EXPIRED
    f.router.handleBrowser(f.browserA, 'user-a', downloadInit(lease, {
      leaseId: 'evicted-lease-id',
      requestId: 'req-evicted',
    }));
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
      requestId: 'req-evicted',
      error: DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED,
      retryable: true,
    });

    // Matching owner/socket/tab/server with stale leaseGeneration -> retryable LEASE_EXPIRED
    f.router.handleBrowser(f.browserA, 'user-a', downloadInit(lease, {
      leaseGeneration: lease.leaseGeneration + 1,
      requestId: 'req-stale-gen',
    }));
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
      requestId: 'req-stale-gen',
      error: DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED,
      retryable: true,
    });

    // Security boundary: wrong socket/user/tab/server MUST still return terminal INVALID_AUTHORITY,
    // even if the caller also supplies a wrong leaseGeneration.
    const mismatches = [
      { socket: f.browserB, userId: 'user-a', overrides: { requestId: 'req-wrong-socket', leaseGeneration: lease.leaseGeneration + 1 } },
      { socket: f.browserA, userId: 'user-b', overrides: { requestId: 'req-wrong-user', leaseGeneration: lease.leaseGeneration + 1 } },
      { socket: f.browserA, userId: 'user-a', overrides: { requestId: 'req-wrong-tab', browserTabId: 'other-tab', leaseGeneration: lease.leaseGeneration + 1 } },
      { socket: f.browserA, userId: 'user-a', overrides: { requestId: 'req-wrong-server', serverId: 'other-server', leaseGeneration: lease.leaseGeneration + 1 } },
    ];
    for (const mismatch of mismatches) {
      f.router.handleBrowser(mismatch.socket, mismatch.userId, downloadInit(lease, mismatch.overrides));
      expect(f.messages(mismatch.socket).at(-1)).toMatchObject({
        type: DIRECT_FILE_TRANSFER_MSG.ERROR,
        scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
        requestId: mismatch.overrides.requestId,
        error: DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY,
        retryable: false,
      });
    }
    expect(f.daemonMessages).toHaveLength(daemonBefore);
  });

  it('P0: asks the bridge to authorize every identity OPERATION_INIT with its decoded scope, key and session, and stamps identityAuthorized only when allowed', () => {
    // Defense in depth for tsk_cd_identity_p2p_authz: share-policy.ts already
    // refuses viewers before the router sees the frame; the router re-asks
    // (owner/member, or covered participant on the canonical key -- see
    // WsBridge.canonicalIdentityScopeKeyForSocket) and stamps the marker the
    // daemon worker requires.
    const identityHandle = encodeSessionIdentityDirectHandle('project', 'the-project');
    const f = fixture();
    const lease = readyLease(f);

    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease, { filename: identityHandle }));
    expect(f.identityChecks.at(-1)).toEqual({ scope: 'project', scopeKey: 'the-project', sessionName: 'deck_project_brain' });
    expect(f.daemonMessages.at(-1)).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.PREPARE, identityAuthorized: true });
    expect(f.messages(f.browserA).at(-1)).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.AUTHORIZED, identityAuthorized: true });

    const downloadLease = readyLease(f, f.browserB, 'user-a');
    f.router.handleBrowser(f.browserB, 'user-a', downloadInit(downloadLease, {
      previewHandle: encodeSessionIdentityDirectHandle('session', 'srv:deck_project_brain'),
      requestId: 'attempt-request-2',
      attemptId: 'attempt-id-2',
      operationId: 'operation-id-2',
      clientDownloadId: 'operation-id-2',
    }));
    expect(f.identityChecks.at(-1)).toEqual({ scope: 'session', scopeKey: 'srv:deck_project_brain', sessionName: 'deck_project_brain' });
    expect(f.daemonMessages.at(-1)).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.PREPARE, identityAuthorized: true });
  });

  it('P0: refuses an identity-flavored OPERATION_INIT the bridge does not authorize, before it ever reaches the daemon', () => {
    const identityHandle = encodeSessionIdentityDirectHandle('project', 'someone-elses-project');
    const f = fixture();
    f.setIdentityAllowed(false);
    const lease = readyLease(f);

    const daemonMessagesBefore = f.daemonMessages.length;
    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease, { filename: identityHandle }));
    expect(f.daemonMessages.length).toBe(daemonMessagesBefore);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({ error: DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY });

    const downloadLease = readyLease(f, f.browserB, 'user-a');
    const daemonMessagesBeforeDownload = f.daemonMessages.length;
    f.router.handleBrowser(f.browserB, 'user-a', downloadInit(downloadLease, { previewHandle: identityHandle }));
    expect(f.daemonMessages.length).toBe(daemonMessagesBeforeDownload);
    expect(f.messages(f.browserB).at(-1)).toMatchObject({ error: DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY });
  });

  it('does not consult the identity gate, or stamp anything, for an ordinary (non-identity) file', () => {
    const f = fixture();
    f.setIdentityAllowed(false);
    const lease = readyLease(f);
    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease));
    const prepare = f.daemonMessages.at(-1)!;
    expect(prepare).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.PREPARE });
    expect(prepare).not.toHaveProperty('identityAuthorized');
    expect(f.identityChecks).toHaveLength(0);
  });

  it('emits bounded redacted lifecycle telemetry for cancel and retry exhaustion', () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const f = fixture();
    const lease = readyLease(f);
    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease));
    const authorized = f.messages(f.browserA).at(-1)!;
    expect(getCounter('direct_file_transfer_lease_total', { event: 'created' })).toBe(1);
    expect(getCounter('direct_file_transfer_lease_total', { event: 'ready' })).toBe(1);
    expect(getCounter('direct_file_transfer_attempt_total', {
      event: 'authorized', direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, attempt: '1',
    })).toBe(1);

    f.router.handleBrowser(f.browserA, 'user-a', {
      type: DIRECT_FILE_TRANSFER_MSG.CANCEL,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      requestId: ATTEMPT_REQUEST,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      authority: authorized.authority as string,
      reason: DIRECT_FILE_TRANSFER_ERROR.CANCELED,
    });
    expect(getCounter('direct_file_transfer_attempt_total', {
      event: 'canceled', direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, attempt: '1',
    })).toBe(1);
    expect(getCounter('direct_file_transfer_control_relay_total', {
      direction: 'browser_to_daemon', family: 'cancel',
    })).toBe(1);

    const exhausted = uploadInit(lease, {
      requestId: 'attempt-request-2',
      attemptId: 'attempt-id-2',
      attempt: DIRECT_FILE_TRANSFER_LIMITS.MAX_ATTEMPTS,
      operationId: 'operation-id-2',
      clientUploadId: 'operation-id-2',
    });
    f.router.handleBrowser(f.browserA, 'user-a', exhausted);
    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      requestId: 'attempt-request-2',
      attemptId: 'attempt-id-2',
      attempt: DIRECT_FILE_TRANSFER_LIMITS.MAX_ATTEMPTS,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: 'operation-id-2',
      error: DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED,
      retryable: true,
    }, lease.daemonGeneration);
    expect(getCounter('direct_file_transfer_attempt_total', {
      event: 'retry_exhausted',
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      attempt: String(DIRECT_FILE_TRANSFER_LIMITS.MAX_ATTEMPTS),
    })).toBe(1);

    const metricKeys = Object.keys(snapshotCounters()).join('\n');
    expect(metricKeys).not.toContain(lease.leaseId);
    expect(metricKeys).not.toContain(OPERATION_ID);
    expect(metricKeys).not.toContain(ATTEMPT_REQUEST);
    expect(metricKeys).not.toContain('large.bin');
    expect(metricKeys).not.toContain('deck_project_brain');
    expect(metricKeys).not.toContain(authorized.authority as string);

    const logContexts = infoSpy.mock.calls.map(([context]) => context);
    const logText = JSON.stringify(logContexts);
    expect(logContexts).toContainEqual({ event: 'created' });
    expect(logText).not.toContain(lease.leaseId);
    expect(logText).not.toContain(OPERATION_ID);
    expect(logText).not.toContain(ATTEMPT_REQUEST);
    expect(logText).not.toContain('large.bin');
    expect(logText).not.toContain('deck_project_brain');
    expect(logText).not.toContain(authorized.authority as string);
  });

  it('does not arm or churn an idle expiry timer while an attempt is active', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'));
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const f = fixture();
    const lease = readyLease(f);
    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease));
    const callsWhileActive = timeoutSpy.mock.calls.length;
    // The only remaining timer is the authority deadline; the five-minute
    // lease idle deadline must not keep rescheduling while this attempt lives.
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS * 3);

    expect(timeoutSpy).toHaveBeenCalledTimes(callsWhileActive);
    expect(vi.getTimerCount()).toBe(1);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.AUTHORIZED });
  });

  it('keeps init/rebind idle deadlines fixed across delayed peer preparation and lease signaling', () => {
    vi.useFakeTimers();
    const startedAt = new Date('2025-01-01T00:00:00.000Z').valueOf();
    vi.setSystemTime(startedAt);
    const f = fixture();
    f.router.handleBrowser(f.browserA, 'user-a', leaseInit());
    const initialPrepare = f.daemonMessages.at(-1)!;

    vi.advanceTimersByTime(DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - 60_000);
    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: LEASE_REQUEST,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: initialPrepare.leaseId,
      leaseGeneration: initialPrepare.leaseGeneration,
      daemonGeneration: initialPrepare.daemonGeneration,
    }, initialPrepare.daemonGeneration as number);
    const ready = f.messages(f.browserA).at(-1) as DirectFileTransferLeaseReady;
    expect(ready.idleExpiresAt).toBe(startedAt + DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS);

    const offer = {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'offer-request-1',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: ready.leaseId,
      leaseGeneration: ready.leaseGeneration,
      daemonGeneration: ready.daemonGeneration,
      sdp: 'v=0\r\no=browser 1 1 IN IP4 127.0.0.1',
    } as const;
    f.router.handleBrowser(f.browserA, 'user-a', offer);
    f.router.handleDaemon({
      ...offer,
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_ANSWER,
      sdp: 'v=0\r\no=daemon 1 1 IN IP4 127.0.0.1',
    }, ready.daemonGeneration);

    // Lease-only SDP exchange is not activity. At the original deadline the
    // lease expires instead of acquiring another five-minute window.
    vi.advanceTimersByTime(60_000);
    const daemonCountBeforeNewInit = f.daemonMessages.length;
    f.router.handleBrowser(f.browserA, 'user-a', leaseInit('lease-request-2'));
    expect(f.daemonMessages).toHaveLength(daemonCountBeforeNewInit + 1);
    expect(f.daemonMessages.at(-1)).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE });

    f.router.handleBrowser(f.browserB, 'user-a', {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'rebind-request-4',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: ready.leaseId,
      leaseGeneration: ready.leaseGeneration,
      resumeTicket: ready.resumeTicket,
    });
    const rebindPrepare = f.daemonMessages.at(-1)!;
    const rebindAt = Date.now();
    vi.advanceTimersByTime(DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - 60_000);
    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'rebind-request-4',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: ready.leaseId,
      leaseGeneration: ready.leaseGeneration,
      daemonGeneration: rebindPrepare.daemonGeneration,
    }, rebindPrepare.daemonGeneration as number);
    expect(f.messages(f.browserB).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBOUND,
      idleExpiresAt: rebindAt + DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS,
    });
  });

  it('restarts a fresh authoritative five-minute idle window after the last terminal attempt', () => {
    vi.useFakeTimers();
    const startedAt = new Date('2025-01-01T00:00:00.000Z').valueOf();
    vi.setSystemTime(startedAt);
    const f = fixture();
    const lease = readyLease(f);
    expect(lease.idleExpiresAt).toBe(startedAt + DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS);

    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease));
    vi.advanceTimersByTime(DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - 1_000);
    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      requestId: ATTEMPT_REQUEST,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.FAILED,
    }, lease.daemonGeneration);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      idleExpiresAt: startedAt
        + (DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - 1_000)
        + DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS,
    });

    const daemonCountBeforeReuse = f.daemonMessages.length;
    // This crosses the old authorization-time deadline. The terminal must
    // instead have armed a fresh 5-minute idle window at its own timestamp.
    vi.advanceTimersByTime(DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - 1);
    f.router.handleBrowser(f.browserA, 'user-a', leaseInit('lease-request-2'));

    // The attached socket also drives one Server-owned three-minute renewal
    // while this post-terminal idle window remains open.
    expect(f.daemonMessages).toHaveLength(daemonCountBeforeReuse + 2);
    const reusePrepare = f.daemonMessages.at(-1)!;
    expect(reusePrepare).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE,
      requestId: 'lease-request-2',
      leaseId: lease.leaseId,
    });
    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'lease-request-2',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: reusePrepare.leaseId,
      leaseGeneration: reusePrepare.leaseGeneration,
      daemonGeneration: reusePrepare.daemonGeneration,
    }, reusePrepare.daemonGeneration as number);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_READY,
      requestId: 'lease-request-2',
      idleExpiresAt: Date.now() + DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS,
    });
  });

  it('admits a fresh attempt after a terminal outcome for the same idempotent upload', () => {
    const f = fixture();
    const lease = readyLease(f);
    expect(f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease))).toBe(true);
    const first = f.daemonMessages.at(-1)!;

    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      requestId: first.requestId,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED,
      attachment: {
        id: 'committed-upload',
        source: 'upload',
        serverId: SERVER_ID,
        daemonPath: '/tmp/committed-upload',
        size: 9,
        createdAt: new Date().toISOString(),
        downloadable: true,
      },
    }, lease.daemonGeneration);

    const before = f.daemonMessages.length;
    expect(f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease, {
      requestId: 'attempt-request-2',
      attemptId: 'attempt-id-2',
      attempt: 2,
    }))).toBe(true);
    expect(f.daemonMessages).toHaveLength(before + 1);
    expect(f.daemonMessages.at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.PREPARE,
      requestId: 'attempt-request-2',
      attemptId: 'attempt-id-2',
      attempt: 2,
      operationId: OPERATION_ID,
    });
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.AUTHORIZED,
      requestId: 'attempt-request-2',
      attemptId: 'attempt-id-2',
      attempt: 2,
    });
  });

  it('propagates a fresh idle deadline on daemon error when its later terminal is dropped', () => {
    vi.useFakeTimers();
    const startedAt = new Date('2025-01-01T00:00:00.000Z').valueOf();
    vi.setSystemTime(startedAt);
    const f = fixture();
    const lease = readyLease(f);
    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease));

    vi.advanceTimersByTime(DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - 1_000);
    const error = {
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      requestId: ATTEMPT_REQUEST,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      error: DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED,
      retryable: true,
    } as const;
    f.router.handleDaemon(error, lease.daemonGeneration);
    const deadline = startedAt
      + (DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - 1_000)
      + DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS;
    const browserError = f.messages(f.browserA).at(-1)!;
    expect(browserError).toMatchObject({
      ...error,
      idleExpiresAt: deadline,
    });
    expect(validateDirectFileTransferServerMessage(browserError).ok).toBe(true);

    const messageCountAfterError = f.messages(f.browserA).length;
    f.router.handleDaemon({
      ...error,
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.FAILED,
    }, lease.daemonGeneration);
    // ERROR terminally removes the route. A late daemon TERMINAL is inert, so
    // the error frame must have carried the only fresh authoritative deadline.
    expect(f.messages(f.browserA)).toHaveLength(messageCountAfterError);

    const daemonCountBeforeReuse = f.daemonMessages.length;
    vi.advanceTimersByTime(DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - 1);
    f.router.handleBrowser(f.browserA, 'user-a', leaseInit('lease-request-2'));
    expect(f.daemonMessages).toHaveLength(daemonCountBeforeReuse + 2);
    const reusePrepare = f.daemonMessages.at(-1)!;
    expect(reusePrepare).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE,
      requestId: 'lease-request-2',
      leaseId: lease.leaseId,
    });
    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'lease-request-2',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: reusePrepare.leaseId,
      leaseGeneration: reusePrepare.leaseGeneration,
      daemonGeneration: reusePrepare.daemonGeneration,
    }, reusePrepare.daemonGeneration as number);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_READY,
      requestId: 'lease-request-2',
    });
  });

  it('synthesizes a canceled terminal with the fresh lease deadline before a late daemon acknowledgement', () => {
    vi.useFakeTimers();
    const startedAt = new Date('2025-01-01T00:00:00.000Z').valueOf();
    vi.setSystemTime(startedAt);
    const f = fixture();
    const lease = readyLease(f);
    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease));
    const authorized = f.messages(f.browserA).at(-1)!;

    vi.advanceTimersByTime(DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - 1_000);
    const cancel = {
      type: DIRECT_FILE_TRANSFER_MSG.CANCEL,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      requestId: ATTEMPT_REQUEST,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      authority: authorized.authority as string,
      reason: DIRECT_FILE_TRANSFER_ERROR.CANCELED,
    } as const;
    f.router.handleBrowser(f.browserA, 'user-a', cancel);
    const deadline = startedAt
      + (DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - 1_000)
      + DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS;
    expect(f.daemonMessages.at(-1)).toMatchObject(cancel);
    const browserTerminal = f.messages(f.browserA).at(-1)!;
    expect(browserTerminal).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: lease.daemonGeneration,
      requestId: ATTEMPT_REQUEST,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.CANCELED,
      idleExpiresAt: deadline,
    });
    expect(validateDirectFileTransferServerMessage(browserTerminal).ok).toBe(true);

    const messageCountAfterCancel = f.messages(f.browserA).length;
    f.router.handleDaemon({
      ...cancel,
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.CANCELED,
    }, lease.daemonGeneration);
    expect(f.messages(f.browserA)).toHaveLength(messageCountAfterCancel);
  });

  it('accepts a surviving active attempt terminal on its immutable generation after lease rebind', () => {
    const f = fixture();
    const lease = readyLease(f);
    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease));
    const originalGeneration = lease.daemonGeneration;

    f.setGeneration(originalGeneration + 1);
    f.router.handleBrowser(f.browserA, 'user-a', {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'rebind-request-active-1',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      resumeTicket: lease.resumeTicket,
    });
    const prepare = f.daemonMessages.at(-1)!;
    expect(prepare).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE,
      daemonGeneration: originalGeneration + 1,
    });
    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'rebind-request-active-1',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: originalGeneration + 1,
    }, originalGeneration + 1);

    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      // This is the generation in which the still-open data authority was
      // minted, not the newly rebound control generation.
      daemonGeneration: originalGeneration,
      requestId: ATTEMPT_REQUEST,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.FAILED,
    }, originalGeneration + 1);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      daemonGeneration: originalGeneration,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.FAILED,
      idleExpiresAt: expect.any(Number),
    });
  });

  it('accepts an old-generation active terminal while the lease rebind is still pending', () => {
    const f = fixture();
    const lease = readyLease(f);
    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease));
    const originalGeneration = lease.daemonGeneration;
    f.setGeneration(originalGeneration + 1);

    f.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: originalGeneration,
      requestId: ATTEMPT_REQUEST,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.FAILED,
    }, originalGeneration + 1);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      daemonGeneration: originalGeneration,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.FAILED,
      idleExpiresAt: expect.any(Number),
    });
  });

  it('relays cancel for an active pre-rebind authority over the current control generation', () => {
    const f = fixture();
    const lease = readyLease(f);
    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease));
    const authorized = f.messages(f.browserA).at(-1)!;
    const originalGeneration = lease.daemonGeneration;

    f.setGeneration(originalGeneration + 1);

    const cancel = {
      type: DIRECT_FILE_TRANSFER_MSG.CANCEL,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: originalGeneration,
      requestId: ATTEMPT_REQUEST,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
      authority: authorized.authority as string,
      reason: DIRECT_FILE_TRANSFER_ERROR.CANCELED,
    } as const;
    // New operation/status work is gated while REBINDING, but a stop must
    // still settle this already-authorized old-generation data attempt.
    f.router.handleBrowser(f.browserA, 'user-a', cancel);
    expect(f.daemonMessages.at(-1)).toMatchObject(cancel);
    expect(f.sendDaemon.mock.calls.at(-1)?.[1]).toBe(originalGeneration + 1);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      daemonGeneration: originalGeneration,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.CANCELED,
      idleExpiresAt: expect.any(Number),
    });
  });

  it('accepts handle-only download init and rejects a browser path before daemon dispatch', () => {
    const f = fixture();
    const lease = readyLease(f);
    f.router.handleBrowser(f.browserA, 'user-a', downloadInit(lease));
    expect(f.daemonMessages.at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.PREPARE,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
      previewHandle: 'preview-handle-1',
    });
    expect(f.daemonMessages.at(-1)).not.toHaveProperty('path');

    const before = f.daemonMessages.length;
    f.router.handleBrowser(f.browserA, 'user-a', downloadInit(lease, {
      requestId: 'attempt-request-2',
      attemptId: 'attempt-id-2',
      path: '/etc/shadow',
    }));
    expect(f.daemonMessages).toHaveLength(before);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.LEASE,
      error: DIRECT_FILE_TRANSFER_ERROR.INVALID_REQUEST,
    });
  });

  it('rebinds a signed ticket only for the exact user/tab/server/lease binding', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const first = fixture();
    const lease = readyLease(first);
    first.router.dropSocket(first.browserA);
    vi.advanceTimersByTime(1_000);

    const recovered = fixture();
    recovered.router.handleBrowser(recovered.browserA, 'user-a', {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'rebind-request-1',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      resumeTicket: lease.resumeTicket,
    });
    // The persistent signing key makes rebind work after a fresh pod-local map.
    const rebind = recovered.daemonMessages.at(-1)!;
    expect(rebind).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE, leaseId: lease.leaseId });
    recovered.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'rebind-request-1',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: 3,
    }, 3);
    const rebound = recovered.messages(recovered.browserA).at(-1) as DirectFileTransferLeaseReady;
    expect(rebound).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBOUND });
    expect(rebound.resumeTicket).not.toBe(lease.resumeTicket);
    expect(rebound.expiresAt).toBeGreaterThan(lease.expiresAt);

    const forged = fixture();
    forged.router.handleBrowser(forged.browserA, 'other-user', {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'rebind-request-2',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      resumeTicket: lease.resumeTicket,
    });
    expect(forged.daemonMessages).toEqual([]);
    expect(forged.messages(forged.browserA).at(-1)).toMatchObject({ error: DIRECT_FILE_TRANSFER_ERROR.LEASE_REBIND_FAILED });
  });

  it('keeps a retained route renewable after its original resume ticket expires', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const f = fixture();
    const original = readyLease(f);

    const renew = (requestId: string, ready: DirectFileTransferLeaseReady) => {
      f.router.handleBrowser(f.browserA, 'user-a', {
        type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        requestId,
        serverId: SERVER_ID,
        browserTabId: TAB_A,
        leaseId: ready.leaseId,
        leaseGeneration: ready.leaseGeneration,
        resumeTicket: ready.resumeTicket,
      });
      const prepare = f.daemonMessages.at(-1)!;
      expect(prepare).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE, requestId });
      f.router.handleDaemon({
        type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        requestId,
        serverId: SERVER_ID,
        browserTabId: TAB_A,
        leaseId: ready.leaseId,
        leaseGeneration: ready.leaseGeneration,
        daemonGeneration: prepare.daemonGeneration,
      }, prepare.daemonGeneration as number);
      return f.messages(f.browserA).at(-1) as DirectFileTransferLeaseReady;
    };

    vi.advanceTimersByTime(4 * 60 * 1000);
    const first = renew('rebind-request-1', original);
    vi.advanceTimersByTime(4 * 60 * 1000);
    const second = renew('rebind-request-2', first);
    vi.advanceTimersByTime(4 * 60 * 1000);

    // The original ten-minute ticket is now stale, but the last rotated ticket
    // still authorizes this exact live route and advances it another window.
    const beforeExpired = f.daemonMessages.length;
    f.router.handleBrowser(f.browserA, 'user-a', {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'expired-ticket-request',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: original.leaseId,
      leaseGeneration: original.leaseGeneration,
      resumeTicket: original.resumeTicket,
    });
    expect(f.daemonMessages).toHaveLength(beforeExpired);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({ error: DIRECT_FILE_TRANSFER_ERROR.LEASE_REBIND_FAILED });

    const third = renew('rebind-request-3', second);
    expect(third.resumeTicket).not.toBe(second.resumeTicket);
    expect(third.expiresAt).toBeGreaterThan(second.expiresAt);
  });

  it('forwards an exact status query after Server-memory-loss rebind to the daemon ledger', () => {
    const first = fixture();
    const lease = readyLease(first);
    first.router.dropSocket(first.browserA);

    const recovered = fixture();
    recovered.router.handleBrowser(recovered.browserA, 'user-a', {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'rebind-request-3',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      resumeTicket: lease.resumeTicket,
    });
    const prepare = recovered.daemonMessages.at(-1)!;
    recovered.router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'rebind-request-3',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: prepare.daemonGeneration,
    }, prepare.daemonGeneration as number);
    expect(recovered.messages(recovered.browserA).at(-1)).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBOUND });

    const query = {
      type: DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      daemonGeneration: prepare.daemonGeneration,
      requestId: ATTEMPT_REQUEST,
      attemptId: ATTEMPT_ID,
      attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: OPERATION_ID,
    } as const;
    recovered.router.handleBrowser(recovered.browserA, 'user-a', query);
    expect(recovered.daemonMessages.at(-1)).toEqual(query);
    expect(getCounter('direct_file_transfer_status_recovery_total', { event: 'queried' })).toBe(1);

    recovered.router.handleDaemon({
      ...query,
      type: DIRECT_FILE_TRANSFER_MSG.STATUS,
      state: 'committed',
    }, prepare.daemonGeneration as number);
    expect(recovered.messages(recovered.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.STATUS,
      state: 'committed',
      operationId: OPERATION_ID,
      idleExpiresAt: expect.any(Number),
    });
    expect(getCounter('direct_file_transfer_status_recovery_total', { event: 'responded' })).toBe(1);
    expect(getCounter('direct_file_transfer_control_relay_total', {
      direction: 'daemon_to_browser', family: 'status',
    })).toBe(1);
  });

  it('blocks new operation authorization after daemon generation changes until rebind', () => {
    const f = fixture();
    const lease = readyLease(f);
    f.setGeneration(4);
    f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease, { daemonGeneration: 4 }));
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
      error: DIRECT_FILE_TRANSFER_ERROR.STALE_DAEMON_GENERATION,
      retryable: true,
    });
  });

  it('rejects unknown and legacy direct frames without any daemon dispatch', () => {
    const f = fixture();
    f.router.handleBrowser(f.browserA, 'user-a', {
      type: 'direct_file.init',
      requestId: 'legacy-request-1',
    });
    f.router.handleBrowser(f.browserA, 'user-a', {
      ...leaseInit('lease-request-2'),
      iceServers: ['stun:attacker.invalid'],
    });
    expect(f.daemonMessages).toEqual([]);
    expect(f.messages(f.browserA)).toHaveLength(2);
    expect(f.messages(f.browserA).every((message) => message.error === DIRECT_FILE_TRANSFER_ERROR.INVALID_REQUEST)).toBe(true);
  });

  it('does not grant a lease when the direct v2 capability set is unavailable', () => {
    const f = fixture();
    f.setSupported(false);
    f.router.handleBrowser(f.browserA, 'user-a', leaseInit());
    expect(f.daemonMessages).toEqual([]);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      error: DIRECT_FILE_TRANSFER_ERROR.CAPABILITY_UNAVAILABLE,
      retryable: true,
    });
  });

  it('refreshes authorityExpiresAt on keepalive renewal and initLease reuse past AUTHORITY_TTL_MS (2h+)', async () => {
    vi.useFakeTimers();
    try {
      const startTime = 1_700_000_000_000;
      vi.setSystemTime(startTime);
      const f = fixture();
      const lease = readyLease(f);

      const renewIntervalMs = DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS - DIRECT_FILE_TRANSFER_LIMITS.LEASE_RENEW_LEAD_MS;
      const cycles = Math.ceil((DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS + 15 * 60_000) / renewIntervalMs);
      let handledPrepareCount = f.daemonMessages.length;

      for (let i = 0; i < cycles; i++) {
        await vi.advanceTimersByTimeAsync(renewIntervalMs);
        while (handledPrepareCount < f.daemonMessages.length) {
          const msg = f.daemonMessages[handledPrepareCount++]!;
          if (msg.type === DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE) {
            f.router.handleDaemon({
              type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
              protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
              requestId: msg.requestId,
              serverId: SERVER_ID,
              browserTabId: TAB_A,
              leaseId: msg.leaseId,
              leaseGeneration: msg.leaseGeneration,
              daemonGeneration: msg.daemonGeneration,
            }, msg.daemonGeneration as number);
          }
        }
      }

      const nowAfter2h = Date.now();
      expect(nowAfter2h - startTime).toBeGreaterThan(DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS);

      // 1) Download and upload on the keepalive-renewed warm lease MUST authorize with fresh authorityExpiresAt > now
      f.router.handleBrowser(f.browserA, 'user-a', downloadInit(lease, {
        requestId: 'req-after-2h-dl',
        attemptId: 'att-after-2h-dl',
        operationId: 'op-after-2h-dl',
        clientDownloadId: 'op-after-2h-dl',
      }));
      const dlAuth = f.messages(f.browserA).at(-1)!;
      expect(dlAuth.type).toBe(DIRECT_FILE_TRANSFER_MSG.AUTHORIZED);
      expect(dlAuth.authorityExpiresAt as number).toBeGreaterThan(nowAfter2h + DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS - 10_000);

      // Cleanly complete/cancel the active attempt so we can also exercise initLease reuse on a warm lease >2h old
      f.router.handleDaemon({
        type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        requestId: 'req-after-2h-dl',
        attemptId: 'att-after-2h-dl',
        operationId: 'op-after-2h-dl',
        direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
        leaseId: lease.leaseId,
        leaseGeneration: lease.leaseGeneration,
        daemonGeneration: lease.daemonGeneration,
        serverId: SERVER_ID,
        browserTabId: TAB_A,
        state: DIRECT_FILE_TRANSFER_OPERATION_STATE.COMPLETED,
        terminalState: DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMPLETED,
      }, lease.daemonGeneration);

      // Advance another 30m and reuse the warm lease via LEASE_INIT (simulates browser re-probing / reopening)
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      while (handledPrepareCount < f.daemonMessages.length) {
        const msg = f.daemonMessages[handledPrepareCount++]!;
        if (msg.type === DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE) {
          f.router.handleDaemon({
            type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            requestId: msg.requestId,
            serverId: SERVER_ID,
            browserTabId: TAB_A,
            leaseId: msg.leaseId,
            leaseGeneration: msg.leaseGeneration,
            daemonGeneration: msg.daemonGeneration,
          }, msg.daemonGeneration as number);
        }
      }
      const beforeReuseNow = Date.now();
      f.router.handleBrowser(f.browserA, 'user-a', leaseInit('lease-init-reuse-2h'));
      const reusePrepare = f.daemonMessages.at(-1)!;
      expect(reusePrepare.leaseId).toBe(lease.leaseId);
      f.router.handleDaemon({
        type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        requestId: 'lease-init-reuse-2h',
        serverId: SERVER_ID,
        browserTabId: TAB_A,
        leaseId: reusePrepare.leaseId,
        leaseGeneration: reusePrepare.leaseGeneration,
        daemonGeneration: reusePrepare.daemonGeneration,
      }, reusePrepare.daemonGeneration as number);

      await vi.advanceTimersByTimeAsync(1_000);
      f.router.handleBrowser(f.browserA, 'user-a', uploadInit(lease, {
        requestId: 'req-after-reuse-ul',
        attemptId: 'att-after-reuse-ul',
        operationId: 'op-after-reuse-ul',
        clientUploadId: 'op-after-reuse-ul',
      }));
      const ulAuth = f.messages(f.browserA).at(-1)!;
      expect(ulAuth.type).toBe(DIRECT_FILE_TRANSFER_MSG.AUTHORIZED);
      expect(ulAuth.authorityExpiresAt as number).toBeGreaterThanOrEqual(
        beforeReuseNow + DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
      );
      expect(f.messages(f.browserA).some((m) => m.error === DIRECT_FILE_TRANSFER_ERROR.AUTHORITY_EXPIRED)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects OPERATION_INIT with retryable LEASE_EXPIRED and never emits expired PREPARE when lease authorityExpiresAt <= now', () => {
    let clock = 1_700_000_000_000;
    const f = fixture(() => clock);
    const lease = readyLease(f);
    const daemonBefore = f.daemonMessages.length;

    // Jump clock past AUTHORITY_TTL_MS without keepalive/eviction timer firing yet
    clock += DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS + 1;
    f.router.handleBrowser(f.browserA, 'user-a', downloadInit(lease, {
      requestId: 'req-expired-auth-guard',
      attemptId: 'att-expired-auth-guard',
    }));

    expect(f.daemonMessages).toHaveLength(daemonBefore);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
      requestId: 'req-expired-auth-guard',
      error: DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED,
      retryable: true,
    });

    // Stale lease was deleted so subsequent LEASE_INIT allocates a fresh lease
    f.router.handleBrowser(f.browserA, 'user-a', leaseInit('lease-init-fresh-after-expired'));
    const freshPrepare = f.daemonMessages.at(-1)!;
    expect(freshPrepare.type).toBe(DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE);
    expect(freshPrepare.leaseId).not.toBe(lease.leaseId);
  });
});

/**
 * One production-shaped environment, both surfaces. deck.example.com publishes
 * relay UDP 49201-50200; the runtime rejected that span and served STUN only,
 * so neither feature could ever gather a relay candidate. The secret is a
 * correct-LENGTH placeholder: range validation never needs the real one.
 */
const PRODUCTION_TURN_ENV = {
  TURN_ENABLED: 'true',
  TURN_HOST: 'deck.example.com',
  TURN_PORT: '3480',
  TURN_EXTERNAL_IP: '198.51.100.95',
  TURN_SHARED_SECRET: 'x'.repeat(64),
  TURN_CREDENTIAL_TTL_SECONDS: '86400',
  TURN_RELAY_MIN_PORT: '49201',
  TURN_RELAY_MAX_PORT: '50200',
} as const;

const relayUrls = (servers: readonly unknown[]): string[] => servers
  .filter((entry): entry is { urls: string[] } => typeof entry === 'object' && entry !== null)
  .flatMap((entry) => entry.urls)
  .filter((url) => url.startsWith('turn:') || url.startsWith('turns:'));

describe('a relay-required browser receives real relay material', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  it('hands the lease UDP + TCP TURN from the production relay range', () => {
    const browser = {} as WebSocket;
    const messages: Array<Record<string, unknown>> = [];
    const daemonMessages: Array<Record<string, unknown>> = [];
    const router = new DirectFileTransferRouter({
      serverId: () => SERVER_ID,
      daemonAvailable: () => true,
      daemonSupportsDirect: () => true,
      daemonGeneration: () => 3,
      resumeTicketSigningKey: () => 'test-direct-file-transfer-resume-signing-key',
      // The REAL authority, exactly as bridge.ts wires it.
      iceServers: (userId) => createTurnIceServerAuthority(userId, { env: PRODUCTION_TURN_ENV }),
      sendDaemon: (message) => { daemonMessages.push(message as Record<string, unknown>); return true; },
      sendBrowser: (_socket, message) => { messages.push(message as Record<string, unknown>); },
      authorizeIdentityOperation: () => true,
    });

    expect(router.handleBrowser(browser, 'user-mobile', leaseInit())).toBe(true);
    const prepare = daemonMessages.at(-1)!;
    router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: LEASE_REQUEST,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: prepare.leaseId,
      leaseGeneration: prepare.leaseGeneration,
      daemonGeneration: prepare.daemonGeneration,
    }, prepare.daemonGeneration as number);
    const ready = messages.find((message) => message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_READY);
    expect(ready, 'the lease never became ready').toBeDefined();
    expect(relayUrls(ready!.iceServers as unknown[])).toEqual([
      'turn:deck.example.com:3480?transport=udp',
      'turn:deck.example.com:3480?transport=tcp',
    ]);
    expect(JSON.stringify(messages)).not.toContain(PRODUCTION_TURN_ENV.TURN_SHARED_SECRET);
  });

  it('supports async iceServers hooks with lease context and aborts cleanly if socket drops mid-await', async () => {
    const seenContexts: Array<{ userId: string; context?: DirectFileTransferIceServerRequestContext }> = [];
    const browserA = {} as WebSocket;
    const browserB = {} as WebSocket;
    const sentToBrowser: Array<{ socket: WebSocket; msg: Record<string, unknown> }> = [];
    const daemonMessages: Array<Record<string, unknown>> = [];
    let pendingResolve!: (value: { iceServers: ['stun:async-df.example.test:3478'] }) => void;
    let deferSecondCall = false;

    const router = new DirectFileTransferRouter({
      serverId: () => SERVER_ID,
      daemonAvailable: () => true,
      daemonSupportsDirect: () => true,
      daemonGeneration: () => 3,
      resumeTicketSigningKey: () => 'test-direct-file-transfer-resume-signing-key',
      iceServers: async (userId, context) => {
        seenContexts.push({ userId, context });
        if (deferSecondCall) {
          return new Promise((resolve) => { pendingResolve = resolve; });
        }
        return {
          iceServers: [
            'stun:stun.example.test:3478',
            { urls: ['turn:async-df.example.test:3478?transport=udp'], username: 'df-u', credential: 'df-c' },
          ],
          credentialExpiresAt: Date.now() + 60_000,
        };
      },
      sendDaemon: (message) => { daemonMessages.push(message as Record<string, unknown>); return true; },
      sendBrowser: (socket, message) => { sentToBrowser.push({ socket, msg: message as Record<string, unknown> }); },
      authorizeIdentityOperation: () => true,
    });

    expect(router.handleBrowser(browserA, 'user-async', leaseInit('req-async-1', TAB_A))).toBe(true);
    await vi.waitFor(() => expect(daemonMessages).toHaveLength(1));
    expect(seenContexts[0]).toMatchObject({
      userId: 'user-async',
      context: {
        userId: 'user-async',
        serverId: SERVER_ID,
        browserTabId: TAB_A,
      },
    });
    expect(seenContexts[0]?.context?.leaseId).toEqual(expect.any(String));

    const prepare = daemonMessages[0]!;
    router.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'req-async-1',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: prepare.leaseId,
      leaseGeneration: prepare.leaseGeneration,
      daemonGeneration: prepare.daemonGeneration,
    }, prepare.daemonGeneration as number);

    const ready = sentToBrowser.find((entry) => entry.msg.type === DIRECT_FILE_TRANSFER_MSG.LEASE_READY);
    expect(ready?.msg.iceServers).toEqual([
      'stun:stun.example.test:3478',
      { urls: ['turn:async-df.example.test:3478?transport=udp'], username: 'df-u', credential: 'df-c' },
    ]);

    // Drop socket mid-await before async iceServers resolves and drain full event loop: must not send LEASE_PREPARE.
    deferSecondCall = true;
    expect(router.handleBrowser(browserB, 'user-async-2', leaseInit('req-async-2', 'browser-tab-b1'))).toBe(true);
    await vi.waitFor(() => expect(pendingResolve).toBeDefined());
    router.dropSocket(browserB);
    pendingResolve({ iceServers: ['stun:async-df.example.test:3478'] });
    await flushMicrotasks();
    expect(daemonMessages).toHaveLength(1);
  });

  it('prevents out-of-order LEASE_REBIND, stale LEASE_INIT, and expired-ticket awaits from overwriting newer leases', async () => {
    let clock = 100_000;
    const base = fixture(() => clock);
    const ready = readyLease(base, base.browserA, 'user-a');

    // Simulate rebuilt pod router with no local lease map yet.
    const browserOld = {} as WebSocket;
    const browserWinner = {} as WebSocket;
    const sent = new Map<WebSocket, Array<Record<string, unknown>>>();
    const daemonMessages: Array<Record<string, unknown>> = [];
    const rebindResolvers: Array<(v: { iceServers: ['stun:df-rebind.example.test:3478'] }) => void> = [];

    const rebuiltRouter = new DirectFileTransferRouter({
      serverId: () => SERVER_ID,
      daemonAvailable: () => true,
      daemonSupportsDirect: () => true,
      daemonGeneration: () => 3,
      resumeTicketSigningKey: () => 'test-direct-file-transfer-resume-signing-key',
      iceServers: async () => new Promise((resolve) => { rebindResolvers.push(resolve); }),
      sendDaemon: (message) => { daemonMessages.push(message as Record<string, unknown>); return true; },
      sendBrowser: (socket, message) => {
        const list = sent.get(socket) ?? [];
        list.push(message as Record<string, unknown>);
        sent.set(socket, list);
      },
      authorizeIdentityOperation: () => true,
      now: () => clock,
    });

    const rebindPayload = (requestId: string) => ({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId,
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: ready.leaseId,
      leaseGeneration: ready.leaseGeneration,
      resumeTicket: ready.resumeTicket,
    });

    // Two concurrent REBINDs: browserOld enters first, browserWinner enters second and finishes FIRST.
    expect(rebuiltRouter.handleBrowser(browserOld, 'user-a', rebindPayload('req-rebind-old'))).toBe(true);
    expect(rebuiltRouter.handleBrowser(browserWinner, 'user-a', rebindPayload('req-rebind-win'))).toBe(true);
    await vi.waitFor(() => expect(rebindResolvers).toHaveLength(2));

    rebindResolvers[1]!({ iceServers: ['stun:df-rebind.example.test:3478'] });
    await vi.waitFor(() => expect(daemonMessages).toHaveLength(1));
    expect(daemonMessages[0]).toMatchObject({ requestId: 'req-rebind-win', leaseId: ready.leaseId });

    rebuiltRouter.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'req-rebind-win',
      serverId: SERVER_ID,
      browserTabId: TAB_A,
      leaseId: ready.leaseId,
      leaseGeneration: ready.leaseGeneration,
      daemonGeneration: 3,
    }, 3);
    expect(sent.get(browserWinner)?.at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBOUND,
      requestId: 'req-rebind-win',
    });

    // Delayed browserOld settles and full callback chain runs -> MUST NOT overwrite browserWinner or re-prepare!
    rebindResolvers[0]!({ iceServers: ['stun:df-rebind.example.test:3478'] });
    await flushMicrotasks();
    expect(daemonMessages).toHaveLength(1);
    expect(sent.get(browserOld) ?? []).toHaveLength(0);

    // Winner still owns the bound prepared lease and can immediately start OPERATION_INIT.
    expect(rebuiltRouter.handleBrowser(browserWinner, 'user-a', downloadInit(ready, {
      requestId: 'req-op-after-win',
      attemptId: 'att-op-after-win',
    }))).toBe(true);
    expect(daemonMessages).toHaveLength(2);
    expect(daemonMessages[1]).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.PREPARE,
      requestId: 'req-op-after-win',
    });

    // Mid-await ticket expiry when rebuilding on a pod with no current lease rejects cleanly with LEASE_REBIND_FAILED.
    let resolveExpiredIce!: (v: { iceServers: ['stun:df-exp.example.test:3478'] }) => void;
    const expiredRouter = new DirectFileTransferRouter({
      serverId: () => SERVER_ID,
      daemonAvailable: () => true,
      daemonSupportsDirect: () => true,
      daemonGeneration: () => 3,
      resumeTicketSigningKey: () => 'test-direct-file-transfer-resume-signing-key',
      iceServers: async () => new Promise((resolve) => { resolveExpiredIce = resolve; }),
      sendDaemon: (m) => { daemonMessages.push(m as Record<string, unknown>); return true; },
      sendBrowser: (socket, message) => {
        const list = sent.get(socket) ?? [];
        list.push(message as Record<string, unknown>);
        sent.set(socket, list);
      },
      authorizeIdentityOperation: () => true,
      now: () => clock,
    });
    const browserExpired = {} as WebSocket;
    expect(expiredRouter.handleBrowser(browserExpired, 'user-a', {
      ...rebindPayload('req-rebind-expired'),
    })).toBe(true);
    await vi.waitFor(() => expect(resolveExpiredIce).toBeDefined());
    clock = ready.expiresAt + 1;
    resolveExpiredIce({ iceServers: ['stun:df-exp.example.test:3478'] });
    await flushMicrotasks();
    expect(sent.get(browserExpired)?.at(-1)).toMatchObject({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      requestId: 'req-rebind-expired',
      error: DIRECT_FILE_TRANSFER_ERROR.LEASE_REBIND_FAILED,
    });
    expect(daemonMessages).toHaveLength(2);

    // Out-of-order delayed INIT on same (user, tab) cannot steal newer active lease via concurrentExisting.
    const initResolvers: Array<(v: { iceServers: ['stun:df-init.example.test:3478'] }) => void> = [];
    const initDaemon: Array<Record<string, unknown>> = [];
    const initRouter = new DirectFileTransferRouter({
      serverId: () => SERVER_ID,
      daemonAvailable: () => true,
      daemonSupportsDirect: () => true,
      daemonGeneration: () => 3,
      resumeTicketSigningKey: () => 'test-direct-file-transfer-resume-signing-key',
      iceServers: async () => new Promise((resolve) => { initResolvers.push(resolve); }),
      sendDaemon: (m) => { initDaemon.push(m as Record<string, unknown>); return true; },
      sendBrowser: (socket, message) => {
        const list = sent.get(socket) ?? [];
        list.push(message as Record<string, unknown>);
        sent.set(socket, list);
      },
      authorizeIdentityOperation: () => true,
      now: () => 10_000,
    });
    const initOldSock = {} as WebSocket;
    const initWinSock = {} as WebSocket;
    expect(initRouter.handleBrowser(initOldSock, 'user-init', leaseInit('req-init-old', 'browser-tab-z1'))).toBe(true);
    expect(initRouter.handleBrowser(initWinSock, 'user-init', leaseInit('req-init-win', 'browser-tab-z1'))).toBe(true);
    await vi.waitFor(() => expect(initResolvers).toHaveLength(2));

    initResolvers[1]!({ iceServers: ['stun:df-init.example.test:3478'] });
    await vi.waitFor(() => expect(initDaemon).toHaveLength(1));
    const winPrep = initDaemon[0]!;
    initRouter.handleDaemon({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'req-init-win',
      serverId: SERVER_ID,
      browserTabId: 'browser-tab-z1',
      leaseId: winPrep.leaseId,
      leaseGeneration: winPrep.leaseGeneration,
      daemonGeneration: winPrep.daemonGeneration,
    }, 3);
    const winReady = sent.get(initWinSock)?.at(-1) as DirectFileTransferLeaseReady;
    expect(winReady).toMatchObject({ type: DIRECT_FILE_TRANSFER_MSG.LEASE_READY, requestId: 'req-init-win' });

    initResolvers[0]!({ iceServers: ['stun:df-init.example.test:3478'] });
    await flushMicrotasks();
    expect(initDaemon).toHaveLength(1);
    expect(initRouter.handleBrowser(initWinSock, 'user-init', downloadInit(winReady, {
      browserTabId: 'browser-tab-z1',
      requestId: 'req-init-op',
      attemptId: 'att-init-op',
    }))).toBe(true);
    expect(initDaemon).toHaveLength(2);

    // Control sequence maps release entries cleanly after sync/async/expired settlement.
    for (const r of [rebuiltRouter, expiredRouter, initRouter]) {
      const internals = r as unknown as {
        latestControlSeqByTab: Map<string, number>;
        latestControlSeqByLease: Map<string, number>;
      };
      expect(internals.latestControlSeqByTab.size).toBe(0);
      expect(internals.latestControlSeqByLease.size).toBe(0);
    }
  });
});
