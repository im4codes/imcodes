import { describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { createTurnIceServerAuthority } from '../src/ws/turn-credentials.js';
import { REMOTE_DESKTOP_RELAY_CAP_CAPABILITY } from '../../shared/remote-desktop-access.js';
import type { Database } from '../src/db/client.js';
import type { ControlledMachineAccessRow } from '../src/share/machine-access.js';
import {
  RemoteDesktopRouter,
  postgresRouteRegistry,
  type RemoteDesktopAutoUnlockEvent,
  type RemoteDesktopIceRelayLifecycleEvent,
  type RemoteDesktopIceServerRequestContext,
  type RemoteDesktopRouterHooks,
  type RemoteDesktopRouteRegistry,
  type RemoteDesktopRouteRegistryIdentity,
} from '../src/ws/remote-desktop-router.js';
import * as enterpriseHost from '../src/enterprise-host.js';
import { MachineGroupInvalidationRuntime } from '../src/services/machine-group-invalidation.js';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_AUDIT_EVENT,
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_DATA_MSG,
  REMOTE_DESKTOP_ERROR,
  REMOTE_DESKTOP_LIMITS,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_MODE_REASON,
  REMOTE_DESKTOP_PROTOCOL_VERSION,
  REMOTE_DESKTOP_STATE,
  REMOTE_DESKTOP_STOP_ORIGIN,
  REMOTE_DESKTOP_TERMINAL_REASON,
  validateRemoteDesktopDaemonMessage,
} from '../../shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
  REMOTE_DESKTOP_UNSUPPORTED_PROFILE_CAPABILITY,
} from '../../shared/remote-desktop-platform.js';
import { parseAdvertisedControlledNodeCapabilities } from '../../shared/controlled-node-capabilities.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import {
  REMOTE_DESKTOP_ACTOR_SOURCE,
  REMOTE_DESKTOP_INPUT_CAPABILITY,
  REMOTE_DESKTOP_LINK_LIMITS,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
  type RemoteDesktopOutboxEvent,
} from '../../shared/remote-desktop-access.js';
import {
  PRIVACY_REFUSAL,
  PrivacyBarrierError,
  admitAccountRouteTx,
} from '../src/services/remote-desktop-management-privacy.js';

const requestId = 'request_12345678';
const start = {
  type: REMOTE_DESKTOP_MSG.START,
  protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
  requestId,
} as const;

/** A share participant WITH the owner's execute grant: the only non-owner who may drive the desktop (GUI input is execute-class). */
const GRANTED_PARTICIPANT = { access_role: 'participant', access_source: 'share', exec_granted: true } as const;
/** Operate access without the grant: a share participant the owner never trusted with execute, and any group member. */
const UNGRANTED_PARTICIPANTS = {
  'a share participant without the execute grant': { access_role: 'participant', access_source: 'share', exec_granted: false },
  'a group member (any group role)': { access_role: 'participant', access_source: 'group', exec_granted: false },
} as const;

function validAccess(now = Date.now()): ControlledMachineAccessRow {
  return {
    id: 'controlled-win',
    user_id: 'owner-user',
    ref_name: 'winbox',
    display_name: 'Windows box',
    status: 'online',
    last_heartbeat_at: now,
    exec_enabled: true,
    os: 'win',
    revoked_at: null,
    access_role: 'owner',
    access_expires_at: null,
    access_source: 'owner',
    exec_granted: false,
    controlled_capabilities: [REMOTE_DESKTOP_CAPABILITY],
    node_role: NODE_ROLE.CONTROLLED,
  };
}

/**
 * A normal Windows daemon serving remote control. None of the controlled-node
 * columns describe it: `exec_enabled` is the controlled exec switch and is
 * false on daemon rows created before its default flipped, `os` is only
 * recorded at controlled-node enrolment, and `controlled_capabilities` is
 * stored for controlled nodes alone.
 */
function daemonHostAccess(now = Date.now()): ControlledMachineAccessRow {
  return {
    ...validAccess(now),
    id: 'daemon-win',
    node_role: NODE_ROLE.FULL,
    exec_enabled: false,
    os: null,
    controlled_capabilities: null,
  };
}

function fixture(options: {
  turnEnv?: Record<string, string | undefined>;
  access?: ControlledMachineAccessRow | null;
  resolveAccess?: (userId: string) => Promise<ControlledMachineAccessRow | null>;
  credentialExpiresAt?: number;
  routeRegistry?: RemoteDesktopRouteRegistry;
  routeAuthority?: RemoteDesktopRouteRegistryIdentity['authority'];
  allocateRouteGeneration?: () => Promise<number>;
  autoUnlockSucceeded?: RemoteDesktopRouterHooks['autoUnlockSucceeded'];
  onIdle?: () => void;
  /** What the node advertises; none by default, like a node with no profile. */
  nodeCapabilities?: readonly string[];
} = {}) {
  const browserA = {} as WebSocket;
  const browserB = {} as WebSocket;
  const browserMessages = new Map<WebSocket, Array<Record<string, unknown>>>();
  const daemonMessages: Array<Record<string, unknown>> = [];
  const audits: Array<{ event: string; fields: Readonly<Record<string, string | number | boolean>> }> = [];
  const registryEvents: string[] = [];
  let generation = 7;
  let available = true;
  let supported = true;
  let featureEnabled = true;
  let access = options.access === undefined ? validAccess() : options.access;
  let resolver = options.resolveAccess ?? (async () => access);
  const routeRegistry: RemoteDesktopRouteRegistry = options.routeRegistry ?? {
    reserve: async (_db, input) => {
      registryEvents.push(`reserve:${input.routeId}:${input.routeGeneration}`);
      return {
        hostId: 'host-00000000000000000001',
        routeGeneration: input.routeGeneration,
        authority: options.routeAuthority ?? { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
      };
    },
    activate: async (_db, input) => {
      registryEvents.push(`activate:${input.routeId}:${input.routeGeneration}`);
    },
    close: async (_db, input) => {
      registryEvents.push(`close:${input.routeId}:${input.routeGeneration}`);
    },
  };
  const router = new RemoteDesktopRouter({
    serverId: () => 'controlled-win',
    database: () => ({}) as Database,
    daemonAvailable: () => available,
    daemonSupportsRemoteDesktop: () => supported,
    daemonRemoteDesktopCapabilities: () => options.nodeCapabilities ?? [],
    featureEnabled: () => featureEnabled,
    daemonGeneration: () => generation,
    allocateRouteGeneration: options.allocateRouteGeneration ?? (async () => generation),
    iceServers: (userId: string) => (options.turnEnv
      // The REAL authority, exactly as bridge.ts wires it.
      ? createTurnIceServerAuthority(userId, { env: options.turnEnv })
      : {
        iceServers: [
          'stun:stun.example.test:3478',
          { urls: ['turn:turn.example.test:3478?transport=udp'], username: 'temporary-user', credential: 'temporary-password' },
        ],
        ...(options.credentialExpiresAt === undefined ? {} : { credentialExpiresAt: options.credentialExpiresAt }),
      }),
    sendDaemon: vi.fn((message, expectedGeneration) => {
      if (!available || expectedGeneration !== generation) return false;
      daemonMessages.push(message);
      registryEvents.push(`daemon:${String(message.type)}`);
      return true;
    }),
    sendBrowser: (socket, message) => {
      const messages = browserMessages.get(socket) ?? [];
      messages.push(message);
      browserMessages.set(socket, messages);
    },
    resolveAccess: async (_db, userId) => resolver(userId),
    routeRegistry,
    audit: (event, fields) => { audits.push({ event, fields }); },
    ...(options.autoUnlockSucceeded ? { autoUnlockSucceeded: options.autoUnlockSucceeded } : {}),
    ...(options.onIdle ? { onIdle: options.onIdle } : {}),
  });
  return {
    router,
    browserA,
    browserB,
    daemonMessages,
    audits,
    registryEvents,
    messages: (socket: WebSocket) => browserMessages.get(socket) ?? [],
    setAccess: (value: ControlledMachineAccessRow | null) => { access = value; },
    setResolver: (value: (userId: string) => Promise<ControlledMachineAccessRow | null>) => { resolver = value; },
    setAvailable: (value: boolean) => { available = value; },
    setSupported: (value: boolean) => { supported = value; },
    setFeatureEnabled: (value: boolean) => { featureEnabled = value; },
    setGeneration: (value: number) => { generation = value; router.setDaemonGeneration(value); },
  };
}

async function authorize(
  f: ReturnType<typeof fixture>,
  socket = f.browserA,
  userId = 'owner-user',
  scopedRequestId = requestId,
) {
  await f.router.handleBrowser(socket, userId, { ...start, requestId: scopedRequestId });
  const authority = f.messages(socket).at(-1)!;
  expect(authority).toMatchObject({
    type: REMOTE_DESKTOP_MSG.AUTHORIZED,
    requestId: scopedRequestId,
    daemonGeneration: 7,
    mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    inputEpoch: 1,
  });
  return {
    requestId: authority.requestId as string,
    sessionId: authority.sessionId as string,
    capability: authority.capability as string,
  };
}

describe('RemoteDesktopRouter', () => {
  it('admits a node that cannot take input to View instead of failing every attempt', async () => {
    // pro.example.com: Screen Recording granted, Accessibility not. Its v3
    // profile has capture but no input, and it refuses a Control PREPARE.
    const mac = [
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
    ];
    const f = fixture({ nodeCapabilities: mac });
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
    });
    expect(f.daemonMessages.find((message) => message.type === REMOTE_DESKTOP_MSG.PREPARE))
      .toMatchObject({ mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW, inputEpoch: 0 });
  });

  describe('shared participants receive remote-desktop Control while exec remains separately gated', () => {
    for (const [label, row] of Object.entries(UNGRANTED_PARTICIPANTS)) {
      it(`${label}: participant can Control without inheriting machine-exec permission`, async () => {
        const f = fixture({ resolveAccess: async () => ({ ...validAccess(), ...row }) });
        await f.router.handleBrowser(f.browserA, 'someone', start);
        const authority = f.messages(f.browserA).at(-1)!;
        expect(authority).toMatchObject({ type: REMOTE_DESKTOP_MSG.AUTHORIZED, mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL });
        expect(f.daemonMessages.find((message) => message.type === REMOTE_DESKTOP_MSG.PREPARE))
          .toMatchObject({ mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL, inputEpoch: 1 });

        await f.router.handleBrowser(f.browserA, 'someone', {
          type: REMOTE_DESKTOP_MSG.MODE_SET,
          requestId: authority.requestId,
          sessionId: authority.sessionId,
          capability: authority.capability,
          mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        });
        expect(f.daemonMessages.some((message) => (
          message.type === REMOTE_DESKTOP_MSG.MODE_STATE && message.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL
        ))).toBe(true);
        expect(f.router.stats()).toMatchObject({ active: 1, controlling: 1 });
      });
    }

    it('the owner and a participant WITH the grant keep Control', async () => {
      await authorize(fixture());
      await authorize(fixture({ resolveAccess: async () => ({ ...validAccess(), ...GRANTED_PARTICIPANT }) }), undefined, 'granted-user');
    });

    it('revoking the grant does not change remote-desktop mode; role downgrade still drops it to View', async () => {
      let row: ControlledMachineAccessRow = { ...validAccess(), ...GRANTED_PARTICIPANT };
      const f = fixture({ resolveAccess: async () => row });
      const authority = await authorize(f, f.browserA, 'granted-user');
      expect(f.router.sessionsForUser('granted-user')[0]).toMatchObject({ mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL });
      row = { ...validAccess(), ...GRANTED_PARTICIPANT, exec_granted: false };
      await f.router.revalidateUser('granted-user');
      expect(f.router.sessionsForUser('granted-user')[0]).toMatchObject({ mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL, inputEpoch: 1 });
      expect(f.daemonMessages.filter((message) => message.type === REMOTE_DESKTOP_MSG.MODE_STATE)).toHaveLength(0);
      row = { ...validAccess(), access_role: 'viewer', access_source: 'share', exec_granted: false };
      await f.router.revalidateUser('granted-user');
      expect(f.router.sessionsForUser('granted-user')).toHaveLength(0);
      expect(f.messages(f.browserA).at(-1)).toMatchObject({ type: REMOTE_DESKTOP_MSG.TERMINAL });
      expect(f.router.stats()).toMatchObject({ active: 0, controlling: 0 });
    });
  });

  it('still admits input-capable and legacy Windows nodes to Control', async () => {
    const withInput = [
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      REMOTE_DESKTOP_INPUT_CAPABILITY,
    ];
    // A Windows daemon advertises only the legacy capability, and controls.
    for (const nodeCapabilities of [withInput, [REMOTE_DESKTOP_CAPABILITY]]) {
      const f = fixture({ nodeCapabilities });
      await authorize(f);
    }
  });

  it('applies exact durable downgrade/terminal effects and rejects a replacement generation', async () => {
    const downgraded = fixture({
      routeAuthority: {
        actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
        actorAuditId: 'audit-link-1',
        authorityGeneration: 1,
        expiryRevision: 1,
        commitRevision: 1,
      },
    });
    const authority = await authorize(downgraded);
    const event: RemoteDesktopOutboxEvent = {
      idempotencyKey: 'down:1', sequence: 1, authorityKind: 'link', effect: 'downgrade', scope: 'route',
      hostId: 'host-00000000000000000001', targetServerId: 'controlled-win',
      actorAuditId: 'audit-link-1', authorityGeneration: 2, expiryRevision: 1,
      commitRevision: 2, routeGeneration: 7,
    };
    const authorityMatch = {
      authorityKind: 'link' as const,
      actorAuditId: event.actorAuditId,
      authorityGeneration: event.authorityGeneration,
      expiryRevision: event.expiryRevision,
      commitRevision: event.commitRevision,
    };
    expect(downgraded.router.applyGuestOutboxEffect(event, authority.sessionId, 8, authorityMatch))
      .toEqual({ status: 'not_owner' });
    expect(downgraded.router.applyGuestOutboxEffect(event, authority.sessionId, 7, authorityMatch))
      .toEqual({ status: 'applied' });
    expect(downgraded.daemonMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.MODE_STATE,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 2,
      reason: REMOTE_DESKTOP_MODE_REASON.AUTHORITY_LOST,
    });
    expect(downgraded.router.applyGuestOutboxEffect(event, authority.sessionId, 7, authorityMatch))
      .toEqual({ status: 'duplicate' });

    const terminal = { ...event, idempotencyKey: 'term:2', sequence: 2, effect: 'terminal' } as const;
    expect(downgraded.router.applyGuestOutboxEffect(terminal, authority.sessionId, 7, authorityMatch))
      .toEqual({ status: 'applied' });
    expect(downgraded.daemonMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.STOP,
      sessionId: authority.sessionId,
    });
    expect(downgraded.messages(downgraded.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED,
    });
  });

  it('applies deadline updates as a minimum and expires the route at that absolute time', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const f = fixture({
        routeAuthority: {
          actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
          actorAuditId: 'audit-link-1',
          authorityGeneration: 1,
          expiryRevision: 1,
          commitRevision: 1,
        },
      });
      const authority = await authorize(f);
      const deadlineAt = Date.now() + 2_000;
      const event: RemoteDesktopOutboxEvent = {
        idempotencyKey: 'deadline:1', sequence: 1, authorityKind: 'link', effect: 'deadline_update', scope: 'route',
        hostId: 'host-00000000000000000001', targetServerId: 'controlled-win',
        actorAuditId: 'audit-link-1', authorityGeneration: 1, expiryRevision: 2,
        commitRevision: 2, routeGeneration: 7, deadlineAt,
      };
      const authorityMatch = {
        authorityKind: 'link' as const,
        actorAuditId: event.actorAuditId,
        authorityGeneration: event.authorityGeneration,
        expiryRevision: event.expiryRevision,
        commitRevision: event.commitRevision,
      };
      expect(f.router.applyGuestOutboxEffect(event, authority.sessionId, 7, authorityMatch))
        .toEqual({ status: 'applied' });
      expect(f.daemonMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.LEASE,
        leaseExpiresAt: deadlineAt,
      });
      expect(f.router.applyGuestOutboxEffect(
        { ...event, deadlineAt: deadlineAt + 10_000 },
        authority.sessionId,
        7,
        authorityMatch,
      )).toEqual({ status: 'duplicate' });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.messages(f.browserA).at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.TERMINAL,
        reason: REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts a password terminal only for the exact older in-memory actor generation', async () => {
    const f = fixture({
      routeAuthority: {
        actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD,
        actorAuditId: 'password-audit-1',
        sessionAuditId: 'password-session-1',
        passwordGeneration: 4,
      },
    });
    const authority = await authorize(f);
    const event: RemoteDesktopOutboxEvent = {
      idempotencyKey: 'password:5',
      sequence: 1,
      authorityKind: 'password',
      effect: 'terminal',
      scope: 'route',
      hostId: 'host-00000000000000000001',
      targetServerId: 'controlled-win',
      actorAuditId: 'password-audit-1',
      sessionAuditId: 'password-session-1',
      passwordGeneration: 5,
      routeGeneration: 7,
    };
    const match = {
      authorityKind: 'password' as const,
      actorAuditId: 'password-audit-1',
      sessionAuditId: 'password-session-1',
      passwordGeneration: 5,
    };
    expect(f.router.applyGuestOutboxEffect(
      event,
      authority.sessionId,
      7,
      { ...match, passwordGeneration: 6 },
    )).toEqual({ status: 'not_owner' });
    expect(f.router.applyGuestOutboxEffect(event, authority.sessionId, 7, match))
      .toEqual({ status: 'applied' });
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED,
    });
  });

  it('durably reserves and activates the canonical-host route before PREPARE, then closes it on Stop', async () => {
    const f = fixture();
    const authority = await authorize(f);
    expect(f.registryEvents.slice(0, 3)).toEqual([
      `reserve:${authority.sessionId}:7`,
      `activate:${authority.sessionId}:7`,
      `daemon:${REMOTE_DESKTOP_MSG.PREPARE}`,
    ]);

    await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.STOP,
      ...authority,
      stopOrigin: REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE,
    });
    await vi.waitFor(() => expect(f.registryEvents).toContain(`close:${authority.sessionId}:7`));
    expect(f.registryEvents.filter((event) => event === `close:${authority.sessionId}:7`)).toHaveLength(1);
  });

  it('uses a route incarnation that is independent from the daemon generation on PREPARE and LEASE', async () => {
    const f = fixture({ allocateRouteGeneration: async () => 101 });
    const authority = await authorize(f);
    expect(f.registryEvents[0]).toMatch(/reserve:.*:101$/);
    expect(f.daemonMessages[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      daemonGeneration: 7,
      routeGeneration: 101,
    });
    await f.router.revalidateUser('owner-user');
    expect(f.daemonMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.LEASE,
      daemonGeneration: 7,
      routeGeneration: 101,
    });
    await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.STOP,
      ...authority,
      stopOrigin: REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE,
    });
  });

  it('never dispatches PREPARE when the durable route cannot become active', async () => {
    const events: string[] = [];
    const routeRegistry: RemoteDesktopRouteRegistry = {
      reserve: async (_db, input) => {
        events.push(`reserve:${input.routeId}`);
        return {
          hostId: 'host-00000000000000000001',
          routeGeneration: input.routeGeneration,
          authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
        };
      },
      activate: async (_db, input) => {
        events.push(`activate:${input.routeId}`);
        throw new Error('synthetic_gate_closed');
      },
      close: async (_db, input) => { events.push(`close:${input.routeId}`); },
    };
    const f = fixture({ routeRegistry });

    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    await vi.waitFor(() => expect(events.some((event) => event.startsWith('close:'))).toBe(true));
    expect(f.daemonMessages).toHaveLength(0);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE,
      retryable: true,
    });
    expect(f.router.stats().active).toBe(0);
  });

  it('never forwards media or input data envelopes over the application WebSocket', async () => {
    const f = fixture();
    const authority = await authorize(f);
    const daemonCount = f.daemonMessages.length;

    expect(await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_DATA_MSG.KEYBOARD,
      ...authority,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sequence: 1,
      layoutRevision: 1,
      inputEpoch: 1,
      kind: 'key_down',
      code: 'KeyA',
      key: 'a',
      repeat: false,
    })).toBe(true);
    expect(f.daemonMessages).toHaveLength(daemonCount);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST,
    });
  });

  it('keeps new starts behind the operator feature flag', async () => {
    const f = fixture();
    f.setFeatureEnabled(false);
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    expect(f.daemonMessages).toHaveLength(0);
    expect(f.messages(f.browserA)[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE,
      retryable: false,
    });
  });

  it('bounds start attempts before authorization work and audit emission', async () => {
    const f = fixture();
    f.setFeatureEnabled(false);
    for (let index = 0; index <= REMOTE_DESKTOP_LIMITS.MAX_STARTS_PER_MINUTE; index++) {
      await f.router.handleBrowser(f.browserA, 'owner-user', {
        ...start,
        requestId: `request_rate_${String(index).padStart(4, '0')}`,
      });
    }
    expect(f.audits.filter((row) => row.event === REMOTE_DESKTOP_AUDIT_EVENT.REQUESTED))
      .toHaveLength(REMOTE_DESKTOP_LIMITS.MAX_STARTS_PER_MINUTE);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.SESSION_LIMIT,
      retryable: true,
    });
  });

  it('notifies built-in auto unlock success once per connection, never on replay or without the fact', async () => {
    const events: RemoteDesktopAutoUnlockEvent[] = [];
    const f = fixture({ autoUnlockSucceeded: (event) => { events.push(event); } });
    const first = await authorize(f);
    const status = (authority: typeof first, extra: Record<string, unknown> = {}) => f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: false,
      ...extra,
    }, 7);
    // Sign-in screen, unlock available, manual/local unlock: no fact, no notification.
    status(first, { signInScreen: true, unlockAvailable: true });
    status(first);
    expect(events).toEqual([]);
    // The worker reports success and then repeats it on every later status.
    status(first, { autoUnlockSucceeded: true });
    status(first, { autoUnlockSucceeded: true });
    status(first, { autoUnlockSucceeded: true, signInScreen: false });
    expect(events).toEqual([expect.objectContaining({
      serverId: 'controlled-win', sessionId: first.sessionId, userId: 'owner-user',
    })]);
    // A genuinely new connection notifies once again.
    const second = await authorize(f, f.browserB, 'owner-user', 'request_auto_unlock_second_000001');
    expect(second.sessionId).not.toBe(first.sessionId);
    status(second, { autoUnlockSucceeded: true });
    status(second, { autoUnlockSucceeded: true });
    expect(events.map((event) => event.sessionId)).toEqual([first.sessionId, second.sessionId]);
    // Only `true` is a valid fact.
    expect(validateRemoteDesktopDaemonMessage({
      type: REMOTE_DESKTOP_MSG.STATUS, ...first, mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1, state: REMOTE_DESKTOP_STATE.DIRECT, inputEnabled: false, autoUnlockSucceeded: false,
    }).ok).toBe(false);
  });

  it('caps audit output even when a worker churns bounded status metadata', async () => {
    const f = fixture();
    const authority = await authorize(f);
    for (let index = 0; index < REMOTE_DESKTOP_LIMITS.MAX_AUDITS_PER_MACHINE_PER_MINUTE + 20; index++) {
      f.router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.STATUS,
        ...authority,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        peerConnected: true,
        dataChannelsReady: true,
        mediaStarted: true,
        firstFramePresented: true,
        selectedDisplayId: index % 2 === 0 ? 'display_12345678' : 'display_87654321',
        layoutRevision: index + 1,
        inputEnabled: false,
      }, 7);
    }
    expect(f.audits).toHaveLength(REMOTE_DESKTOP_LIMITS.MAX_AUDITS_PER_MACHINE_PER_MINUTE);
  });

  it('does not treat a selected direct pair as connected before PC, channels, media, and first frame', async () => {
    const f = fixture();
    const authority = await authorize(f);
    const baseStatus = {
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      selectedDisplayId: 'display-primary',
      layoutRevision: 1,
      inputEnabled: false,
    } as const;

    expect(f.router.handleDaemon(baseStatus, 7)).toBe(true);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.STATUS,
      state: REMOTE_DESKTOP_STATE.CONNECTING,
      route: 'direct',
    });
    expect(f.audits).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ event: REMOTE_DESKTOP_AUDIT_EVENT.CONNECTED }),
    ]));

    expect(f.router.handleDaemon({
      ...baseStatus,
      peerConnected: true,
      dataChannelsReady: true,
      mediaStarted: true,
      firstFramePresented: true,
    }, 7)).toBe(true);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
    });
    expect(f.audits).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: REMOTE_DESKTOP_AUDIT_EVENT.CONNECTED,
        fields: expect.objectContaining({
          route: 'direct',
          peerConnected: true,
          dataChannelsReady: true,
          mediaStarted: true,
          firstFramePresented: true,
        }),
      }),
    ]));
  });

  it('forwards bounded reconnect intent only to the worker and audits aggregate bytes', async () => {
    const f = fixture();
    await f.router.handleBrowser(f.browserA, 'owner-user', {
      ...start,
      reconnectAttempt: 2,
    });
    const authority = f.messages(f.browserA).at(-1)!;
    expect(authority).not.toHaveProperty('reconnectAttempt');
    expect(f.daemonMessages[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      reconnectAttempt: 2,
    });
    expect(f.audits).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: REMOTE_DESKTOP_AUDIT_EVENT.RECONNECTING,
        fields: expect.objectContaining({ reconnectAttempt: 2 }),
      }),
    ]));
    await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.OFFER,
      requestId: authority.requestId,
      sessionId: authority.sessionId,
      capability: authority.capability,
      sdp: 'v=0\r\na=x-imcodes-secret-sdp-marker',
    });

    await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.STOP,
      requestId: authority.requestId,
      sessionId: authority.sessionId,
      capability: authority.capability,
      stopOrigin: REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE,
      aggregateBytesReceived: 98_765,
    });
    expect(f.daemonMessages.at(-1)).toEqual({
      type: REMOTE_DESKTOP_MSG.STOP,
      requestId: authority.requestId,
      sessionId: authority.sessionId,
      capability: authority.capability,
    });
    expect(f.audits.at(-1)).toMatchObject({
      event: REMOTE_DESKTOP_AUDIT_EVENT.STOPPED,
      fields: expect.objectContaining({
        controllerRequested: true,
        stopOrigin: REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE,
        aggregateBytesReceived: 98_765,
      }),
    });
    const serializedAudits = JSON.stringify(f.audits);
    expect(serializedAudits).not.toContain(authority.capability as string);
    expect(serializedAudits).not.toContain('x-imcodes-secret-sdp-marker');
    expect(serializedAudits).not.toContain('temporary-password');
    expect(serializedAudits).not.toContain('candidate:');
    expect(serializedAudits).not.toContain('KeyA');
  });

  it('permits eight lease-revalidated ICE restarts and rejects the ninth', async () => {
    const f = fixture();
    const authority = await authorize(f);
    const offer = {
      type: REMOTE_DESKTOP_MSG.OFFER,
      ...authority,
      sdp: 'v=0\r\na=ice-ufrag:first',
    } as const;
    await f.router.handleBrowser(f.browserA, 'owner-user', offer);
    expect(f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.ANSWER,
      ...authority,
      sdp: 'v=0\r\na=ice-ufrag:answer-first',
    }, 7)).toBe(true);

    for (let attempt = 1; attempt <= REMOTE_DESKTOP_LIMITS.MAX_ICE_RESTARTS; attempt++) {
      await f.router.handleBrowser(f.browserA, 'owner-user', {
        ...offer,
        sdp: `v=0\r\na=ice-ufrag:restart-${attempt}`,
      });
      expect(f.daemonMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.OFFER,
        sdp: expect.stringContaining(`restart-${attempt}`),
      });
      expect(f.daemonMessages.at(-2)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.MODE_STATE,
        inputEpoch: 1 + attempt,
      });
      expect(f.router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.ANSWER,
        ...authority,
        sdp: `v=0\r\na=ice-ufrag:answer-restart-${attempt}`,
      }, 7)).toBe(true);
    }
    expect(f.audits).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: REMOTE_DESKTOP_AUDIT_EVENT.RECONNECTING,
        fields: expect.objectContaining({
          iceRestartAttempt: REMOTE_DESKTOP_LIMITS.MAX_ICE_RESTARTS,
        }),
      }),
    ]));

    const daemonCount = f.daemonMessages.length;
    await f.router.handleBrowser(f.browserA, 'owner-user', {
      ...offer,
      sdp: 'v=0\r\na=ice-ufrag:restart-over-budget',
    });
    expect(f.daemonMessages).toHaveLength(daemonCount);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST,
    });
  });

  it('records bounded signaling progress when negotiation fails', async () => {
    const f = fixture();
    const authority = await authorize(f);
    await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.OFFER,
      ...authority,
      sdp: 'v=0\r\na=ice-ufrag:diagnostic-offer',
    });
    await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: 'candidate:browser-diagnostic',
      mid: '0',
    });
    expect(f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.ANSWER,
      ...authority,
      sdp: 'v=0\r\na=ice-ufrag:diagnostic-answer',
    }, 7)).toBe(true);
    expect(f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: 'candidate:daemon-diagnostic',
      mid: '0',
    }, 7)).toBe(true);

    f.router.stopAll(REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT);

    expect(f.audits.at(-1)).toMatchObject({
      event: REMOTE_DESKTOP_AUDIT_EVENT.FAILED,
      fields: expect.objectContaining({
        reason: REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT,
        state: REMOTE_DESKTOP_STATE.CONNECTING,
        offerCount: 1,
        answerCount: 1,
        browserIceCandidates: 1,
        daemonIceCandidates: 1,
      }),
    });
    const serializedAudit = JSON.stringify(f.audits.at(-1));
    expect(serializedAudit).not.toContain('diagnostic-offer');
    expect(serializedAudit).not.toContain('diagnostic-answer');
    expect(serializedAudit).not.toContain('candidate:');
  });
  it('admits an exact Owner authority and singlecasts prepare/signaling/status', async () => {
    const f = fixture();
    const authority = await authorize(f);

    expect(f.daemonMessages[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId,
      sessionId: authority.sessionId,
      capability: authority.capability,
      iceServers: expect.arrayContaining([expect.stringContaining('stun:')]),
    });
    expect(f.messages(f.browserB)).toHaveLength(0);
    expect(authority.capability).toMatch(/^[A-Za-z0-9_-]{43}$/);

    await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.OFFER,
      ...authority,
      sdp: 'v=0',
    });
    expect(f.daemonMessages.at(-1)).toMatchObject({ type: REMOTE_DESKTOP_MSG.OFFER, sdp: 'v=0' });

    expect(f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      peerConnected: true,
      dataChannelsReady: true,
      mediaStarted: true,
      firstFramePresented: true,
      selectedDisplayId: 'display-primary',
      layoutRevision: 1,
      inputEnabled: false,
      seq: 41,
    }, 7)).toBe(true);
    expect(f.messages(f.browserA).at(-1)).toEqual({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      peerConnected: true,
      dataChannelsReady: true,
      mediaStarted: true,
      firstFramePresented: true,
      selectedDisplayId: 'display-primary',
      layoutRevision: 1,
      inputEnabled: false,
      viewerCount: 1,
      controllerCount: 1,
    });
    expect(f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY,
      route: 'direct',
      peerConnected: true,
      dataChannelsReady: true,
      mediaStarted: true,
      firstFramePresented: true,
      selectedDisplayId: 'display-secondary',
      layoutRevision: 2,
      inputEnabled: false,
      seq: 42,
    }, 7)).toBe(true);
    expect(f.router.sessionsForUser('owner-user')).toEqual([
      expect.objectContaining({
        selectedDisplayId: 'display-secondary',
        layoutRevision: 2,
      }),
    ]);
    expect(f.audits).toContainEqual(expect.objectContaining({
      event: REMOTE_DESKTOP_AUDIT_EVENT.DISPLAY_CHANGED,
      fields: expect.objectContaining({
        selectedDisplayId: 'display-secondary',
        layoutRevision: 2,
      }),
    }));
    expect(f.messages(f.browserB)).toHaveLength(0);
    expect(f.audits.flatMap((row) => Object.keys(row.fields))).not.toEqual(expect.arrayContaining([
      'capability', 'sdp', 'credential',
    ]));
  });

  it('isolates a shared viewer terminal from another viewer on the same route', async () => {
    const f = fixture();
    const first = await authorize(f, f.browserA, 'owner-user', 'request_viewer_a');
    const second = await authorize(f, f.browserB, 'owner-user', 'request_viewer_b');

    await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.OFFER,
      ...first,
      sdp: 'v=0\r\na=ice-ufrag:viewer-a',
    });
    await f.router.handleBrowser(f.browserB, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.OFFER,
      ...second,
      sdp: 'v=0\r\na=ice-ufrag:viewer-b',
    });
    expect(f.daemonMessages.filter((message) => message.type === REMOTE_DESKTOP_MSG.OFFER))
      .toHaveLength(2);

    expect(f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      ...first,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR,
    }, 7)).toBe(true);

    // The failed viewer is closed, but the other shared viewer keeps its
    // authority and remains eligible for signaling.
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR,
    });
    expect(f.messages(f.browserB).some((message) => message.type === REMOTE_DESKTOP_MSG.TERMINAL))
      .toBe(false);
    expect(f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.ICE,
      ...second,
      candidate: 'candidate:viewer-b-still-live',
      mid: '0',
    }, 7)).toBe(true);
    expect(f.messages(f.browserB).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ICE,
      candidate: 'candidate:viewer-b-still-live',
    });
  });

  it.each([
    ['direct owner control', 'owner-user', {}, REMOTE_DESKTOP_ACCESS_MODE.CONTROL],
    ['direct share viewer', 'share-viewer', { access_role: 'viewer', access_source: 'share', exec_granted: false }, REMOTE_DESKTOP_ACCESS_MODE.VIEW],
    ['direct share participant', 'share-viewer', { access_role: 'participant', access_source: 'share', exec_granted: false }, REMOTE_DESKTOP_ACCESS_MODE.CONTROL],
    ['group inherited control', 'group-viewer', { access_role: 'participant', access_source: 'group', exec_granted: false }, REMOTE_DESKTOP_ACCESS_MODE.CONTROL],
    ['direct share control grant', 'share-controller', { access_role: 'participant', access_source: 'share', exec_granted: true }, REMOTE_DESKTOP_ACCESS_MODE.CONTROL],
  ] as const)('%s keeps per-viewer authority and mode boundaries', async (_label, userId, access, expectedMode) => {
    const f = fixture({ resolveAccess: async () => ({ ...validAccess(), ...access }) });
    await f.router.handleBrowser(f.browserA, userId, { ...start, requestId: 'request_viewer_a' });
    await f.router.handleBrowser(f.browserB, userId, { ...start, requestId: 'request_viewer_b' });
    const first = f.messages(f.browserA).at(-1)!;
    const second = f.messages(f.browserB).at(-1)!;
    expect(first).toMatchObject({ type: REMOTE_DESKTOP_MSG.AUTHORIZED, mode: expectedMode });
    expect(second).toMatchObject({ type: REMOTE_DESKTOP_MSG.AUTHORIZED, mode: expectedMode });
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(first.capability).not.toBe(second.capability);
    expect(first.daemonGeneration).toBe(second.daemonGeneration);
    expect(f.daemonMessages.filter((message) => message.type === REMOTE_DESKTOP_MSG.PREPARE)).toHaveLength(2);
  });

  it.each([
    ['viewer with disabled exec', { access_role: 'viewer', exec_enabled: false }, REMOTE_DESKTOP_ERROR.EXECUTION_DISABLED],
    ['disabled', { exec_enabled: false }, REMOTE_DESKTOP_ERROR.EXECUTION_DISABLED],
    // Enrolled as linux but still advertising the bare legacy Windows token
    // (validAccess()'s default capabilities) -- a genuine mismatch, not the
    // old blanket "linux is never supported" rejection. That blanket
    // rejection is what refused every real Linux node before its own
    // capabilities were ever read; see the dedicated admission test below
    // for a Linux node that actually advertises a matching v3 profile.
    ['enrolled-Linux node still advertising the Windows legacy token', { os: 'linux' }, REMOTE_DESKTOP_ERROR.UNSUPPORTED_PLATFORM],
    ['stale presence', { last_heartbeat_at: 1 }, REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE],
    ['unknown capability', { controlled_capabilities: ['remote.desktop.windows.h264.v3'] }, REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE],
    ['unsupported persisted profile', {
      controlled_capabilities: [
        REMOTE_DESKTOP_CAPABILITY,
        REMOTE_DESKTOP_UNSUPPORTED_PROFILE_CAPABILITY,
      ],
    }, REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE],
  ] as const)('rejects %s before signaling', async (_label, patch, error) => {
    const f = fixture({ access: { ...validAccess(), ...patch } as ControlledMachineAccessRow });
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    expect(f.daemonMessages).toHaveLength(0);
    expect(f.messages(f.browserA)[0]).toMatchObject({ type: REMOTE_DESKTOP_MSG.ERROR, error });
  });

  it('admits a macOS controlled node advertising a complete v3 profile and sends it PREPARE', async () => {
    // Every check here used to assume Windows: `os !== 'win'` refused the node
    // as unsupported_platform and the Windows v2 token was required on top of
    // the profile, so a Mac that advertised everything a session needs never
    // received PREPARE and the browser sat on "connecting".
    const macProfile = [
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      REMOTE_DESKTOP_INPUT_CAPABILITY,
    ];
    const f = fixture({
      access: { ...validAccess(), os: 'mac', controlled_capabilities: macProfile } as ControlledMachineAccessRow,
    });
    const authority = await authorize(f);
    expect(f.daemonMessages[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId,
      sessionId: authority.sessionId,
    });
  });

  it('admits a Linux controlled node advertising a complete v3 profile and sends it PREPARE', async () => {
    // Same production bug as the macOS case above, on the same early gate:
    // `os !== 'win' && os !== 'mac'` refused every Linux node as
    // unsupported_platform before its own capabilities (linux platform,
    // x11 capture, disclosure) were ever read -- confirmed live on a real
    // Linux controlled node whose session sat on "connecting" forever with
    // a `remote_desktop.error: unsupported_platform` frame the browser
    // never surfaced, and zero activity ever reaching its daemon.
    const linuxProfile = [
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.LINUX_X11,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
    ];
    const f = fixture({
      access: { ...validAccess(), os: 'linux', controlled_capabilities: linuxProfile } as ControlledMachineAccessRow,
    });
    const authority = await authorize(f);
    expect(f.daemonMessages[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId,
      sessionId: authority.sessionId,
    });
  });

  it('admits a Linux KVM controlled node advertising remote.desktop.capture.kvm.v1 and rejects unsupported refinements', async () => {
    const kvmProfile = [
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.KVM,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      REMOTE_DESKTOP_INPUT_CAPABILITY,
    ];
    const f = fixture({
      access: { ...validAccess(), os: 'linux', controlled_capabilities: kvmProfile } as ControlledMachineAccessRow,
    });
    const authority = await authorize(f);
    expect(f.daemonMessages[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      requestId,
      sessionId: authority.sessionId,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    });

    const fWin = fixture({
      access: { ...validAccess(), os: 'win', controlled_capabilities: kvmProfile } as ControlledMachineAccessRow,
    });
    await fWin.router.handleBrowser(fWin.browserA, 'owner-user', start);
    expect(fWin.daemonMessages).toHaveLength(0);
    expect(fWin.messages(fWin.browserA)[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.UNSUPPORTED_PLATFORM,
    });
  });

  it.each([
    ['a macOS profile on a node enrolled as Windows', 'win', [
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
    ]],
    ['the Windows token on a node enrolled as macOS', 'mac', [REMOTE_DESKTOP_CAPABILITY]],
    ['a Linux profile on a node enrolled as Windows', 'win', [
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.LINUX_X11,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
    ]],
    ['the Windows token on a node enrolled as linux', 'linux', [REMOTE_DESKTOP_CAPABILITY]],
  ] as const)('refuses %s as unsupported_platform', async (_label, os, capabilities) => {
    // The profile decides the platform, and the enrolled OS must agree with
    // it. A node whose record and advertisement disagree is not trusted to be
    // either.
    const f = fixture({
      access: { ...validAccess(), os, controlled_capabilities: [...capabilities] } as ControlledMachineAccessRow,
    });
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    expect(f.daemonMessages).toHaveLength(0);
    expect(f.messages(f.browserA)[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.UNSUPPORTED_PLATFORM,
    });
  });

  it('keeps an unknown remote-desktop advertisement fail-closed from ingress through admission', async () => {
    const parsed = parseAdvertisedControlledNodeCapabilities([
      REMOTE_DESKTOP_CAPABILITY,
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.WINDOWS,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.WINDOWS_DXGI,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      'remote.desktop.platform.plan9.v1',
      'future.unrelated.feature.v1',
    ]);
    expect(parsed).toEqual({
      ok: true,
      value: [
        REMOTE_DESKTOP_CAPABILITY,
        REMOTE_DESKTOP_SESSION_CAPABILITY,
        REMOTE_DESKTOP_PLATFORM_CAPABILITY.WINDOWS,
        REMOTE_DESKTOP_CAPTURE_CAPABILITY.WINDOWS_DXGI,
        REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
        REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
        REMOTE_DESKTOP_UNSUPPORTED_PROFILE_CAPABILITY,
      ],
    });
    if (!parsed.ok) throw new Error('capability fixture did not parse');
    const f = fixture({
      access: {
        ...validAccess(),
        controlled_capabilities: parsed.value,
      },
    });
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    expect(f.daemonMessages).toHaveLength(0);
    expect(f.messages(f.browserA)[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE,
    });
  });

  it('keeps rollback-era unknown extensions inert for a pure legacy Windows profile', async () => {
    const parsed = parseAdvertisedControlledNodeCapabilities([
      REMOTE_DESKTOP_CAPABILITY,
      'remote.desktop.future_adapter.v9',
    ]);
    expect(parsed).toEqual({ ok: true, value: [REMOTE_DESKTOP_CAPABILITY] });
    if (!parsed.ok) throw new Error('legacy capability fixture did not parse');
    const f = fixture({
      access: {
        ...validAccess(),
        controlled_capabilities: parsed.value,
      },
    });
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    expect(f.messages(f.browserA)[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId,
    });
    expect(f.daemonMessages).toHaveLength(1);
  });

  it('stamps authorization with the Server clock so peers can read its deadlines', async () => {
    const f = fixture({ access: daemonHostAccess() });
    const before = Date.now();
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    const after = Date.now();
    const authority = f.messages(f.browserA)[0] as { serverTime?: unknown; expiresAt?: unknown };
    expect(typeof authority.serverTime).toBe('number');
    expect(authority.serverTime as number).toBeGreaterThanOrEqual(before);
    expect(authority.serverTime as number).toBeLessThanOrEqual(after);
    // The deadline is on the same clock as the stamp, so its distance is exact.
    expect((authority.expiresAt as number) - (authority.serverTime as number)).toBeGreaterThan(0);
  });

  it('admits a normal Windows daemon whose controlled-node columns are unset', async () => {
    const f = fixture({ access: daemonHostAccess() });
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    expect(f.messages(f.browserA)[0]).toMatchObject({ type: REMOTE_DESKTOP_MSG.AUTHORIZED, requestId });
  });

  it('preserves normal FULL daemon group access without controlled-node grants', async () => {
    const f = fixture({ access: { ...daemonHostAccess(), access_role: 'participant', access_source: 'group', exec_granted: false } });
    await f.router.handleBrowser(f.browserA, 'group-user', start);
    expect(f.messages(f.browserA)[0]).toMatchObject({ type: REMOTE_DESKTOP_MSG.AUTHORIZED, requestId });
    await f.router.revalidateUser('group-user');
    expect(f.router.stats().active).toBe(1);
    f.router.stopAll();
  });

  it.each([
    ['a revoked share', { access_role: 'viewer' }, REMOTE_DESKTOP_ERROR.ACCESS_DENIED],
    ['stale presence', { last_heartbeat_at: 1 }, REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE],
  ] as const)('still rejects %s for a normal daemon', async (_label, patch, error) => {
    const f = fixture({ access: { ...daemonHostAccess(), ...patch } as ControlledMachineAccessRow });
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    expect(f.daemonMessages).toHaveLength(0);
    expect(f.messages(f.browserA)[0]).toMatchObject({ type: REMOTE_DESKTOP_MSG.ERROR, error });
  });

  it('keeps a daemon session alive across revalidation', async () => {
    // Admission and revalidation used to carry a copy each of these checks: the
    // daemon was admitted, its worker started, and the first revalidation tick
    // killed it with execution_disabled.
    const f = fixture({ access: daemonHostAccess() });
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    expect(f.messages(f.browserA)[0]).toMatchObject({ type: REMOTE_DESKTOP_MSG.AUTHORIZED });
    await f.router.revalidateUser('owner-user');
    expect(f.messages(f.browserA).some((message) => (
      message.type === REMOTE_DESKTOP_MSG.TERMINAL
    ))).toBe(false);
    expect(f.router.sessionsForUser('owner-user')).toHaveLength(1);
  });

  it('still terminates a controlled node whose exec switch is turned off', async () => {
    const f = fixture();
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    f.setAccess({ ...validAccess(), exec_enabled: false } as ControlledMachineAccessRow);
    await f.router.revalidateUser('owner-user');
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.EXECUTION_DISABLED,
    });
  });

  it('does not let a controlled node borrow the daemon exemptions', async () => {
    const f = fixture({
      access: { ...validAccess(), exec_enabled: false, controlled_capabilities: null } as ControlledMachineAccessRow,
    });
    await f.router.handleBrowser(f.browserA, 'owner-user', start);
    expect(f.daemonMessages).toHaveLength(0);
    expect(f.messages(f.browserA)[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.EXECUTION_DISABLED,
    });
  });

  it('rejects a Participant grant that expires while admission is awaiting the DB', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const expiring = {
        ...validAccess(Date.now()),
        access_role: 'participant',
        access_expires_at: Date.now() + 100,
      } as ControlledMachineAccessRow;
      const f = fixture({ resolveAccess: async () => {
        await gate;
        return expiring;
      } });
      const admission = f.router.handleBrowser(f.browserA, 'participant-user', start);
      await Promise.resolve();
      vi.setSystemTime(Date.now() + 101);
      release();
      await admission;
      expect(f.daemonMessages).toHaveLength(0);
      expect(f.messages(f.browserA)[0]).toMatchObject({
        type: REMOTE_DESKTOP_MSG.ERROR,
        error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('admits concurrent Participants and keeps each view/control mode independent', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const f = fixture({
      resolveAccess: async () => {
        await gate;
        return { ...validAccess(), ...GRANTED_PARTICIPANT };
      },
    });
    const first = f.router.handleBrowser(f.browserA, 'participant-user', start);
    const second = f.router.handleBrowser(f.browserB, 'participant-user', {
      ...start,
      requestId: 'request_abcdefgh',
    });
    release();
    await Promise.all([first, second]);

    expect(f.daemonMessages.filter((message) => message.type === REMOTE_DESKTOP_MSG.PREPARE)).toHaveLength(2);
    expect(f.messages(f.browserA)[0]).toMatchObject({ type: REMOTE_DESKTOP_MSG.AUTHORIZED });
    expect(f.messages(f.browserB)[0]).toMatchObject({ type: REMOTE_DESKTOP_MSG.AUTHORIZED });

    const authorityA = f.messages(f.browserA)[0];
    const authorityB = f.messages(f.browserB)[0];
    for (const [socket, userId, authority] of [
      [f.browserA, 'participant-user', authorityA],
      [f.browserB, 'participant-user', authorityB],
    ] as const) {
      await f.router.handleBrowser(socket, userId, {
        type: REMOTE_DESKTOP_MSG.MODE_SET,
        requestId: authority.requestId,
        sessionId: authority.sessionId,
        capability: authority.capability,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      });
    }

    const controlStates = f.daemonMessages.filter((message) => (
      message.type === REMOTE_DESKTOP_MSG.MODE_STATE
      && message.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL
    ));
    expect(controlStates).toHaveLength(2);
    expect(controlStates).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: authorityA.sessionId, inputEpoch: 1 }),
      expect.objectContaining({ sessionId: authorityB.sessionId, inputEpoch: 1 }),
    ]));
    expect(f.router.stats()).toMatchObject({ active: 2, controlling: 2 });

    for (const state of controlStates) expect(f.router.handleDaemon(state, 7)).toBe(true);
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.MODE_STATE,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
    });
    expect(f.messages(f.browserB).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.MODE_STATE,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
    });

    for (const authority of [authorityA, authorityB]) {
      expect(f.router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.STATUS,
        requestId: authority.requestId,
        sessionId: authority.sessionId,
        capability: authority.capability,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        peerConnected: true,
        dataChannelsReady: true,
        mediaStarted: true,
        firstFramePresented: true,
        inputEnabled: true,
      }, 7)).toBe(true);
    }
    expect(f.messages(f.browserA).at(-1)).toMatchObject({ viewerCount: 2, controllerCount: 2 });
    expect(f.messages(f.browserB).at(-1)).toMatchObject({ viewerCount: 2, controllerCount: 2 });

    await f.router.handleBrowser(f.browserA, 'participant-user', {
      type: REMOTE_DESKTOP_MSG.MODE_SET,
      requestId: authorityA.requestId,
      sessionId: authorityA.sessionId,
      capability: authorityA.capability,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
    });
    const viewState = f.daemonMessages.at(-1)!;
    expect(viewState).toMatchObject({
      type: REMOTE_DESKTOP_MSG.MODE_STATE,
      sessionId: authorityA.sessionId,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 2,
      reason: REMOTE_DESKTOP_MODE_REASON.USER_SELECTED,
    });
    expect(f.router.handleDaemon(viewState, 7)).toBe(true);
    expect(f.router.stats()).toMatchObject({ active: 2, controlling: 1 });
    expect(f.messages(f.browserB).at(-1)).toMatchObject({
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      viewerCount: 2,
      controllerCount: 1,
    });
  });

  it('bounds sessions per browser, per user, and per machine without a global controller lock', async () => {
    const f = fixture();
    await authorize(f, f.browserA, 'owner-user', 'request_machine01');

    await f.router.handleBrowser(f.browserA, 'owner-user', { ...start, requestId: 'request_machine02' });
    expect(f.messages(f.browserA).at(-1)).toMatchObject({ error: REMOTE_DESKTOP_ERROR.SESSION_LIMIT });

    const secondSocket = {} as WebSocket;
    await authorize(f, secondSocket, 'owner-user', 'request_machine03');
    const thirdSameUser = {} as WebSocket;
    await f.router.handleBrowser(thirdSameUser, 'owner-user', { ...start, requestId: 'request_machine04' });
    expect(f.messages(thirdSameUser).at(-1)).toMatchObject({ error: REMOTE_DESKTOP_ERROR.SESSION_LIMIT });

    await authorize(f, {} as WebSocket, 'participant-2', 'request_machine05');
    await authorize(f, {} as WebSocket, 'participant-3', 'request_machine06');
    const overMachineLimit = {} as WebSocket;
    await f.router.handleBrowser(overMachineLimit, 'participant-4', { ...start, requestId: 'request_machine07' });
    expect(f.messages(overMachineLimit).at(-1)).toMatchObject({ error: REMOTE_DESKTOP_ERROR.SESSION_LIMIT });
    expect(f.router.stats()).toMatchObject({
      active: REMOTE_DESKTOP_LIMITS.MAX_PER_MACHINE,
      controlling: REMOTE_DESKTOP_LIMITS.MAX_PER_MACHINE,
    });
  });

  it('evicts stale browserDetached routes for the user before enforcing MAX_PER_USER or machine limits while still rejecting live limits', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const f = fixture({ access: validAccess(Date.now()) });

      // 1. User fills MAX_PER_USER (2) on two separate sockets, then both drop -> detached.
      const sock1 = {} as WebSocket;
      const sock2 = {} as WebSocket;
      const authOld = await authorize(f, sock1, 'owner-user', 'request_detach01');
      vi.setSystemTime(1_800_000_005_000);
      const authNew = await authorize(f, sock2, 'owner-user', 'request_detach02');

      f.router.dropSocket(sock1);
      f.router.dropSocket(sock2);
      expect(f.router.stats().active).toBe(2);

      // Fresh start for same user evicts only the oldest detached route (`authOld`), admits new session,
      // and preserves `authNew` so resume still succeeds.
      const sock3 = {} as WebSocket;
      const authFresh = await authorize(f, sock3, 'owner-user', 'request_detach03');
      expect(f.daemonMessages).toContainEqual(expect.objectContaining({
        type: REMOTE_DESKTOP_MSG.STOP,
        sessionId: authOld.sessionId,
      }));
      expect(f.daemonMessages).not.toContainEqual(expect.objectContaining({
        type: REMOTE_DESKTOP_MSG.STOP,
        sessionId: authNew.sessionId,
      }));
      expect(authFresh.sessionId).not.toBe(authOld.sessionId);

      // Newer un-evicted detached route remains resumable.
      const sockResume = {} as WebSocket;
      await f.router.handleBrowser(sockResume, 'owner-user', {
        type: REMOTE_DESKTOP_MSG.RESUME,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        ...authNew,
      });
      expect(f.messages(sockResume).at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.RESUMED,
        sessionId: authNew.sessionId,
      });

      // Now user has MAX_PER_USER LIVE routes (`authFresh` + `authNew`); another start still fails with SESSION_LIMIT.
      const sockLiveRejected = {} as WebSocket;
      await f.router.handleBrowser(sockLiveRejected, 'owner-user', { ...start, requestId: 'request_detach04' });
      expect(f.messages(sockLiveRejected).at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.ERROR,
        error: REMOTE_DESKTOP_ERROR.SESSION_LIMIT,
      });

      // Fill remaining machine capacity with other users' live routes -> another user with no detached routes gets SESSION_LIMIT.
      await authorize(f, {} as WebSocket, 'other-user-1', 'request_detach05');
      await authorize(f, {} as WebSocket, 'other-user-2', 'request_detach06');
      expect(f.router.stats().active).toBe(REMOTE_DESKTOP_LIMITS.MAX_PER_MACHINE);

      const otherUserOverLimit = {} as WebSocket;
      await f.router.handleBrowser(otherUserOverLimit, 'other-user-3', { ...start, requestId: 'request_detach07' });
      expect(f.messages(otherUserOverLimit).at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.ERROR,
        error: REMOTE_DESKTOP_ERROR.SESSION_LIMIT,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('charges each daemon signal once against the shared machine budget', async () => {
    const f = fixture();
    const sessions = await Promise.all(Array.from(
      { length: REMOTE_DESKTOP_LIMITS.MAX_PER_MACHINE },
      async (_, index) => authorize(
        f,
        {} as WebSocket,
        `participant-signal-${index}`,
        `request_signal_${String(index).padStart(4, '0')}`,
      ),
    ));

    for (const authority of sessions) {
      for (let index = 0; index < REMOTE_DESKTOP_LIMITS.MAX_SIGNALING_PER_MINUTE; index++) {
        expect(f.router.handleDaemon({
          type: REMOTE_DESKTOP_MSG.MODE_STATE,
          ...authority,
          mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
          inputEpoch: 1,
          reason: REMOTE_DESKTOP_MODE_REASON.INITIAL,
        }, 7)).toBe(true);
      }
    }

    expect(f.router.stats()).toMatchObject({
      active: REMOTE_DESKTOP_LIMITS.MAX_PER_MACHINE,
      terminated: 0,
    });
  });

  it('immediately revalidates and terminates only the revoked participant sessions', async () => {
    const revokedUsers = new Set<string>();
    const f = fixture({
      resolveAccess: async (userId) => revokedUsers.has(userId)
        ? null
        : { ...validAccess(), user_id: userId, ...GRANTED_PARTICIPANT },
    });
    const authorityA = await authorize(f, f.browserA, 'participant-a', 'request_revoke_a1');
    const authorityB = await authorize(f, f.browserB, 'participant-b', 'request_revoke_b1');

    const summary = f.router.sessionsForUser('participant-a');
    expect(summary).toEqual([expect.objectContaining({
      sessionId: authorityA.sessionId,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    })]);
    expect(summary[0]).not.toHaveProperty('capability');

    revokedUsers.add('participant-a');
    await f.router.revalidateUser('participant-a');
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      sessionId: authorityA.sessionId,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED,
    });
    expect(f.router.sessionsForUser('participant-a')).toEqual([]);
    expect(f.router.sessionsForUser('participant-b')).toEqual([
      expect.objectContaining({ sessionId: authorityB.sessionId }),
    ]);
    expect(f.router.stopSessionForUser('participant-a', authorityB.sessionId)).toBe(false);
    expect(f.router.stopSessionForUser('participant-b', authorityB.sessionId)).toBe(true);
    expect(f.router.stats().active).toBe(0);
  });

  it('rejects wrong socket/capability and drops stale daemon generations without broadcast', async () => {
    const f = fixture();
    const authority = await authorize(f);
    await f.router.handleBrowser(f.browserB, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.OFFER,
      ...authority,
      sdp: 'forged-by-other-socket',
    });
    expect(f.messages(f.browserB).at(-1)).toMatchObject({ error: REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY });

    const before = f.messages(f.browserA).length;
    f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.ANSWER,
      ...authority,
      sdp: 'stale-answer',
    }, 6);
    expect(f.messages(f.browserA)).toHaveLength(before);

    f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.ANSWER,
      ...authority,
      capability: 'b'.repeat(43),
      sdp: 'wrong-capability',
    }, 7);
    expect(f.messages(f.browserA)).toHaveLength(before);
    expect(f.router.stats().dropped).toBeGreaterThanOrEqual(2);
  });

  it('revalidates short leases, sends a generation-bound renewal, and fails closed on revoke', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const f = fixture({ access: validAccess(Date.now()) });
      const authority = await authorize(f);

      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.LEASE_RENEW_INTERVAL_MS);
      expect(f.daemonMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.LEASE,
        ...authority,
        daemonGeneration: 7,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
      });

      f.setAccess(null);
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.LEASE_RENEW_INTERVAL_MS);
      expect(f.daemonMessages.at(-1)).toMatchObject({ type: REMOTE_DESKTOP_MSG.STOP, ...authority });
      expect(f.messages(f.browserA).at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.TERMINAL,
        ...authority,
        reason: REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED,
      });
      expect(f.router.stats().active).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the bounded controller lease alive through a brief revalidation stall', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      let resolveRenewal!: (value: ControlledMachineAccessRow | null) => void;
      let calls = 0;
      const f = fixture({
        resolveAccess: async () => {
          calls++;
          if (calls === 1) return validAccess(Date.now());
          return new Promise<ControlledMachineAccessRow | null>((resolve) => {
            resolveRenewal = resolve;
          });
        },
      });
      const authority = await authorize(f);
      const authorized = f.messages(f.browserA)[0]!;
      expect(authorized.leaseExpiresAt)
        .toBe(Date.now() + REMOTE_DESKTOP_LIMITS.LEASE_DURATION_MS);
      f.router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.STATUS,
        ...authority,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        peerConnected: true,
        dataChannelsReady: true,
        mediaStarted: true,
        firstFramePresented: true,
        inputEnabled: false,
      }, 7);

      // A slow permission lookup must not make a healthy controller lose its
      // worker lease before the lookup has a chance to complete.  This crossed
      // the old 15 s lease (and therefore caught the production failure) while
      // remaining below the new one-minute fail-closed bound.
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.LEASE_RENEW_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.router.stats().active).toBe(1);
      expect(f.messages(f.browserA)).not.toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: REMOTE_DESKTOP_MSG.TERMINAL,
          reason: REMOTE_DESKTOP_TERMINAL_REASON.LEASE_EXPIRED,
        }),
      ]));

      resolveRenewal(validAccess(Date.now()));
      await vi.advanceTimersByTimeAsync(0);
      expect(f.daemonMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.LEASE,
        ...authority,
        leaseExpiresAt: Date.now() + REMOTE_DESKTOP_LIMITS.LEASE_DURATION_MS,
      });
      f.router.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps lifetime before TURN expiry and lets the worker fail closed on Server registry loss', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const hardExpiry = Date.now() + 5 * 60_000;
      const f = fixture({ access: validAccess(Date.now()), credentialExpiresAt: hardExpiry });
      const authority = await authorize(f);
      const authorized = f.messages(f.browserA)[0];
      expect(authorized.expiresAt).toBe(hardExpiry - 60_000);
      expect(authorized.leaseExpiresAt).toBe(Date.now() + REMOTE_DESKTOP_LIMITS.LEASE_DURATION_MS);

      // A fresh per-pod registry cannot recognize or resurrect an old authority.
      const replacement = fixture({ access: validAccess(Date.now()) });
      await replacement.router.handleBrowser(replacement.browserA, 'owner-user', {
        type: REMOTE_DESKTOP_MSG.OFFER,
        ...authority,
        sdp: 'old-offer',
      });
      expect(replacement.daemonMessages).toHaveLength(0);
      expect(replacement.messages(replacement.browserA)[0]).toMatchObject({ error: REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY });

      f.router.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('suspends on daemon replacement and still tears down malformed frames', async () => {
    const replaced = fixture();
    const firstAuthority = await authorize(replaced);
    replaced.setGeneration(8);
    expect(replaced.router.stats().active).toBe(1);
    await replaced.router.handleBrowser(replaced.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.OFFER,
      ...firstAuthority,
      sdp: 'must-not-cross-suspended-generation',
    });
    expect(replaced.messages(replaced.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY,
    });
    expect(replaced.daemonMessages).toHaveLength(1);
    await expect(replaced.router.reconcileDaemonReplacement(8)).resolves.toBe(0);
    expect(replaced.messages(replaced.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED,
    });

    const malformed = fixture();
    const thirdAuthority = await authorize(malformed);
    malformed.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...thirdAuthority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: false,
      seq: 'invalid-sequence-envelope',
    }, 7);
    expect(malformed.messages(malformed.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      ...thirdAuthority,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR,
    });
  });

  it('keeps a dropped browser route inert and resumes it on the exact authority', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const f = fixture({ access: validAccess(Date.now()) });
      const authority = await authorize(f);
      const daemonBeforeDrop = f.daemonMessages.length;

      f.router.dropSocket(f.browserA);

      expect(f.router.stats().active).toBe(1);
      expect(f.router.stats().controlling).toBe(0);
      expect(f.daemonMessages).toHaveLength(daemonBeforeDrop + 1);
      expect(f.daemonMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.MODE_STATE,
        ...authority,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 2,
      });
      expect(f.daemonMessages.at(-1)?.type).not.toBe(REMOTE_DESKTOP_MSG.STOP);

      await f.router.handleBrowser(f.browserB, 'owner-user', {
        type: REMOTE_DESKTOP_MSG.RESUME,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        ...authority,
      });

      expect(f.messages(f.browserB).at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.RESUMED,
        ...authority,
        daemonGeneration: 7,
        inputEpoch: 2,
      });
      expect(f.router.stats().active).toBe(1);
      expect(f.router.stats().controlling).toBe(1);

      const browserC = {} as WebSocket;
      await f.router.handleBrowser(browserC, 'owner-user', {
        type: REMOTE_DESKTOP_MSG.RESUME,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        ...authority,
      });
      expect(f.messages(browserC).at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.ERROR,
        error: REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY,
      });

      const daemonBeforeOldSocket = f.daemonMessages.length;
      await f.router.handleBrowser(f.browserA, 'owner-user', {
        type: REMOTE_DESKTOP_MSG.OFFER,
        ...authority,
        sdp: 'v=0\r\na=stale-old-socket',
      });
      expect(f.daemonMessages).toHaveLength(daemonBeforeOldSocket);

      await f.router.handleBrowser(f.browserB, 'owner-user', {
        type: REMOTE_DESKTOP_MSG.OFFER,
        ...authority,
        sdp: 'v=0\r\na=resume-ice-restart',
      });
      expect(f.daemonMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.OFFER,
        sdp: expect.stringContaining('resume-ice-restart'),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('expires an unresumed browser route after the bounded signaling grace', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const f = fixture({
        // Keep presence independently fresh so this test isolates the browser
        // signaling grace rather than the shorter host-heartbeat policy.
        access: validAccess(Date.now() + REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS),
      });
      const authority = await authorize(f);
      expect(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS).toBe(5 * 60_000);
      f.router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.STATUS,
        ...authority,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        peerConnected: true,
        dataChannelsReady: true,
        mediaStarted: true,
        firstFramePresented: true,
        inputEnabled: true,
      }, 7);

      f.router.dropSocket(f.browserA);
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS - 1);
      expect(f.router.stats().active).toBe(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(f.router.stats().active).toBe(0);
      expect(f.daemonMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.STOP,
        ...authority,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses resume when durable account authority was revoked during the outage', async () => {
    const f = fixture();
    const authority = await authorize(f);
    f.router.dropSocket(f.browserA);
    f.setAccess(null);

    await f.router.handleBrowser(f.browserB, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.RESUME,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      ...authority,
    });

    expect(f.router.stats().active).toBe(0);
    expect(f.daemonMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.STOP,
      ...authority,
    });
    expect(f.messages(f.browserB).some((message) => (
      message.type === REMOTE_DESKTOP_MSG.RESUMED
    ))).toBe(false);
  });

  // Firefox ends gathering with a candidate event carrying an EMPTY candidate
  // line (measured on Firefox 156), then the null one; Chromium emits only
  // the null one. Refusing the empty one as a malformed message killed every
  // Firefox session with `invalid_request` the moment gathering finished.
  it('drops the end-of-candidates marker instead of ending the session', async () => {
    const f = fixture();
    const authority = await authorize(f);
    const daemonBefore = f.daemonMessages.length;

    await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: '',
      mid: '0',
    });

    expect(f.daemonMessages.length).toBe(daemonBefore);
    expect(f.messages(f.browserA).some((message) => (
      message.type === REMOTE_DESKTOP_MSG.ERROR || message.type === REMOTE_DESKTOP_MSG.TERMINAL
    ))).toBe(false);

    // The session is untouched: a real candidate still reaches the daemon.
    await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: 'candidate:real 1 UDP 1 10.0.0.1 1 typ host',
      mid: '0',
    });
    expect(f.daemonMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ICE,
      candidate: 'candidate:real 1 UDP 1 10.0.0.1 1 typ host',
    });
  });

  it('drops a daemon end-of-candidates marker without forwarding it', async () => {
    const f = fixture();
    const authority = await authorize(f);
    const browserBefore = f.messages(f.browserA).length;

    expect(f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: '',
      mid: '0',
    }, 7)).toBe(true);

    expect(f.messages(f.browserA).length).toBe(browserBefore);
  });

  it('enforces bounded ICE candidates and idempotent client Stop', async () => {
    const f = fixture();
    const authority = await authorize(f);
    for (let index = 0; index <= REMOTE_DESKTOP_LIMITS.MAX_ICE_CANDIDATES; index++) {
      await f.router.handleBrowser(f.browserA, 'owner-user', {
        type: REMOTE_DESKTOP_MSG.ICE,
        ...authority,
        candidate: `candidate:${index} 1 udp 1 192.0.2.1 ${10_000 + index} typ host`,
        mid: '0',
      });
    }
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR,
    });
    const stoppedCount = f.daemonMessages.filter((message) => message.type === REMOTE_DESKTOP_MSG.STOP).length;
    await f.router.handleBrowser(f.browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.STOP,
      ...authority,
      stopOrigin: REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE,
    });
    expect(f.daemonMessages.filter((message) => message.type === REMOTE_DESKTOP_MSG.STOP)).toHaveLength(stoppedCount);
  });

  it('resets browser and daemon ICE budgets for each offer generation', async () => {
    const f = fixture();
    const authority = await authorize(f);
    const offer = (sdp: string) => ({
      type: REMOTE_DESKTOP_MSG.OFFER,
      ...authority,
      sdp,
    } as const);
    const browserIce = (index: string | number) => ({
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: `candidate:browser-${index}`,
      mid: '0',
    } as const);
    const daemonIce = (index: string | number) => ({
      type: REMOTE_DESKTOP_MSG.ICE,
      ...authority,
      candidate: `candidate:daemon-${index}`,
      mid: '0',
    } as const);

    await f.router.handleBrowser(f.browserA, 'owner-user', offer('v=0\\r\\na=ice-ufrag:first'));
    for (let index = 0; index < REMOTE_DESKTOP_LIMITS.MAX_ICE_CANDIDATES - 1; index += 1) {
      await f.router.handleBrowser(f.browserA, 'owner-user', browserIce(index));
      expect(f.messages(f.browserA).at(-1)?.type).not.toBe(REMOTE_DESKTOP_MSG.TERMINAL);
      expect(f.router.handleDaemon(daemonIce(index), 7)).toBe(true);
    }

    // The second offer starts a new ICE generation on the same shared viewer
    // route. Two candidates now exceed the old cumulative budget but are legal
    // in the fresh generation and must not terminate the route.
    await f.router.handleBrowser(f.browserA, 'owner-user', offer('v=0\\r\\na=ice-ufrag:second'));
    for (let index = 0; index < 2; index += 1) {
      await f.router.handleBrowser(f.browserA, 'owner-user', browserIce(`restart-${index}`));
      expect(f.messages(f.browserA).at(-1)?.type).not.toBe(REMOTE_DESKTOP_MSG.TERMINAL);
      expect(f.router.handleDaemon(daemonIce(`restart-${index}`), 7)).toBe(true);
    }
    expect(f.router.stats().active).toBe(1);
  });

  it('bounds per-session mode churn without introducing a global controller lock', async () => {
    const f = fixture();
    const authority = await authorize(f);
    for (let index = 0; index <= REMOTE_DESKTOP_LIMITS.MAX_MODE_CHANGES_PER_MINUTE; index++) {
      await f.router.handleBrowser(f.browserA, 'owner-user', {
        type: REMOTE_DESKTOP_MSG.MODE_SET,
        ...authority,
        mode: index % 2 === 0
          ? REMOTE_DESKTOP_ACCESS_MODE.CONTROL
          : REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      });
    }
    expect(f.messages(f.browserA).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR,
    });
    expect(f.router.stats().active).toBe(0);
  });
});

/**
 * The same production environment, the other surface. Remote desktop consumes
 * the identical authority through the identical bridge hook, so the STUN-only
 * downgrade broke it the same way and at the same stage: prepare_ready and an
 * SDP answer, then nothing to nominate.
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

describe('a relay-required remote desktop receives real relay material', () => {
  it('carries UDP + TCP TURN from the production relay range to daemon and browser', async () => {
    const f = fixture({ turnEnv: PRODUCTION_TURN_ENV });
    await authorize(f);

    const relayUrls = (servers: readonly unknown[]): string[] => servers
      .filter((entry): entry is { urls: string[] } => typeof entry === 'object' && entry !== null)
      .flatMap((entry) => entry.urls)
      .filter((url) => url.startsWith('turn:') || url.startsWith('turns:'));

    const prepare = f.daemonMessages.find((message) => message.type === REMOTE_DESKTOP_MSG.PREPARE)!;
    expect(relayUrls(prepare.iceServers as unknown[])).toEqual([
      'turn:deck.example.com:3480?transport=udp',
      'turn:deck.example.com:3480?transport=tcp',
    ]);
    const authorized = f.messages(f.browserA).find((message) => (
      message.type === REMOTE_DESKTOP_MSG.AUTHORIZED
    ))!;
    expect(relayUrls(authorized.iceServers as unknown[])).toEqual([
      'turn:deck.example.com:3480?transport=udp',
      'turn:deck.example.com:3480?transport=tcp',
    ]);
    expect(JSON.stringify(f.daemonMessages)).not.toContain(PRODUCTION_TURN_ENV.TURN_SHARED_SECRET);
    // No cap configured: nothing about a cap on either leg.
    expect(prepare).not.toHaveProperty('relayBitrateCapBps');
    expect(authorized).not.toHaveProperty('relayBitrateCapBps');
  });

  it('passes an operator relay cap to capable nodes only, and always tells the browser', async () => {
    const turnEnv = { ...PRODUCTION_TURN_ENV, TURN_BITRATE_CAP_BPS: '500000' };
    const capable = fixture({ turnEnv, nodeCapabilities: [REMOTE_DESKTOP_RELAY_CAP_CAPABILITY] });
    await authorize(capable);
    expect(capable.daemonMessages.find((message) => message.type === REMOTE_DESKTOP_MSG.PREPARE))
      .toMatchObject({ relayBitrateCapBps: 500_000 });
    expect(capable.messages(capable.browserA).find((message) => message.type === REMOTE_DESKTOP_MSG.AUTHORIZED))
      .toMatchObject({ relayBitrateCapBps: 500_000 });

    // An older node rejects unknown PREPARE keys, so it must not see one.
    const legacy = fixture({ turnEnv });
    await authorize(legacy);
    expect(legacy.daemonMessages.find((message) => message.type === REMOTE_DESKTOP_MSG.PREPARE))
      .not.toHaveProperty('relayBitrateCapBps');
    expect(legacy.messages(legacy.browserA).find((message) => message.type === REMOTE_DESKTOP_MSG.AUTHORIZED))
      .toMatchObject({ relayBitrateCapBps: 500_000 });

    // Extended operator relay caps (30 Mbps and 80 Mbps = MAX_VIEWER_BPS) flow through unchanged.
    for (const extendedCap of [30_000_000, 80_000_000]) {
      const extFixture = fixture({
        turnEnv: { ...PRODUCTION_TURN_ENV, TURN_BITRATE_CAP_BPS: String(extendedCap) },
        nodeCapabilities: [REMOTE_DESKTOP_RELAY_CAP_CAPABILITY],
      });
      await authorize(extFixture);
      expect(extFixture.daemonMessages.find((message) => message.type === REMOTE_DESKTOP_MSG.PREPARE))
        .toMatchObject({ relayBitrateCapBps: extendedCap });
      expect(extFixture.messages(extFixture.browserA).find((message) => message.type === REMOTE_DESKTOP_MSG.AUTHORIZED))
        .toMatchObject({ relayBitrateCapBps: extendedCap });
    }
  });
});

it('a revalidation fences a pending START SQL snapshot, retaining an independent legal grant', async () => {
  for (const remains of [false,true]) {
    let release!: (access:ControlledMachineAccessRow|null)=>void; let initial=true;
    const group={...validAccess(),...UNGRANTED_PARTICIPANTS['a group member (any group role)']};
    const f=fixture({resolveAccess:async()=>{ if(initial){initial=false;return new Promise(r=>{release=r;});}return remains?group:null; }});
    try {
      const admission=f.router.handleBrowser(f.browserA,'participant',start);
      await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
      const fenced=f.router.revalidateUser('participant');release(group);await Promise.all([admission,fenced]);
      expect(f.daemonMessages.some(m=>m.type===REMOTE_DESKTOP_MSG.PREPARE)).toBe(remains);
      expect(f.router.stats().active).toBe(remains?1:0);
    }finally{f.router.stopAll();}
  }
});
it('a second revalidation cannot reuse an already-running lease SQL snapshot after revocation', async () => {
  let release!: (access:ControlledMachineAccessRow|null)=>void;let calls=0;
  const group={...validAccess(),...UNGRANTED_PARTICIPANTS['a group member (any group role)']};
  const f=fixture({resolveAccess:async()=>{ if(++calls===2)return new Promise(r=>{release=r;});return calls===1?group:null; }});
  try {
    await f.router.handleBrowser(f.browserA,'participant',start);
    const first=f.router.revalidateUser('participant');await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
    const second=f.router.revalidateUser('participant');release(group);await Promise.all([first,second]);
    expect(f.router.stats().active).toBe(0);expect(f.daemonMessages.some(m=>m.type===REMOTE_DESKTOP_MSG.LEASE)).toBe(false);
  }finally{f.router.stopAll();}
});
it('reservation/activation awaits cannot revive revoked Desktop authority or a route already removed', async () => {
  for(const phase of ['reserve','activate']) {
    let release!: ()=>void;let granted=true;const closed=vi.fn();
    const group={...validAccess(),...UNGRANTED_PARTICIPANTS['a group member (any group role)']};
    const f=fixture({resolveAccess:async()=>granted?group:null,routeRegistry:{
      reserve:async(_db,input)=>{if(phase==='reserve')await new Promise<void>(r=>{release=r;});return {hostId:'host-00000000000000000001',routeGeneration:input.routeGeneration,authority:{actorSource:REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT}};},
      activate:async()=>{if(phase==='activate')await new Promise<void>(r=>{release=r;});},close:async()=>{closed();},
    }});
    try {
      const admission=f.router.handleBrowser(f.browserA,'participant',start);await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
      granted=false;await f.router.revalidateUser('participant');release();await admission;
      expect(f.router.stats().active).toBe(0);expect(f.daemonMessages.some(m=>m.type===REMOTE_DESKTOP_MSG.PREPARE)).toBe(false);
      expect(closed).toHaveBeenCalledTimes(1);
    }finally{f.router.stopAll();}
  }
});
  it('valid owner and ordinary FULL pending admissions survive an unrelated actor fence', async () => {
  for(const access of [validAccess(),daemonHostAccess()]) {
    let release!: (access:ControlledMachineAccessRow|null)=>void;let initial=true;
    const f=fixture({resolveAccess:async()=>{if(initial){initial=false;return new Promise(r=>{release=r;});}return access;}});
    try {
      const admission=f.router.handleBrowser(f.browserA,'owner-user',start);await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
      const fence=f.router.revalidateUser('another-actor');release(access);await Promise.all([admission,fence]);
      expect(f.router.stats().active).toBe(1);expect(f.daemonMessages.some(m=>m.type===REMOTE_DESKTOP_MSG.PREPARE)).toBe(true);
    }finally{f.router.stopAll();}
  }
});

describe('Relay restart re-attachment and transient WS survival', () => {
  it('re-attaches a live account route after Relay restart and returns retryable DAEMON_OFFLINE until node reconnects', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const oldServer = fixture();
      const authority = await authorize(oldServer);
      await oldServer.router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.STATUS,
        ...authority,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        inputEnabled: true,
      }, 7);

      // Simulate a restarted Relay Server with an empty in-memory RemoteDesktopRouter
      // before the controlled node has finished authenticating.
      const restarted = fixture({ resolveAccess: async () => validAccess(Date.now()) });
      restarted.setGeneration(1);
      restarted.setAvailable(false);
      try {
        const earlyBrowser = {} as WebSocket;
        await restarted.router.handleBrowser(earlyBrowser, 'owner-user', {
          type: REMOTE_DESKTOP_MSG.RESUME,
          protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
          ...authority,
        });
        expect(restarted.messages(earlyBrowser).at(-1)).toMatchObject({
          type: REMOTE_DESKTOP_MSG.ERROR,
          requestId: authority.requestId,
          error: REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE,
          retryable: true,
        });

        // Node reconnects and advertises its live P2P route (via ACTIVE_ROUTES or auth summary).
        expect(restarted.router.handleDaemon({
          type: REMOTE_DESKTOP_MSG.ACTIVE_ROUTES,
          protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
          routes: [{
            requestId: authority.requestId,
            sessionId: authority.sessionId,
            capability: authority.capability,
            expiresAt: Date.now() + 180_000,
            leaseExpiresAt: Date.now() + 30_000,
            mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
            inputEpoch: 1,
            peerConnected: true,
            state: REMOTE_DESKTOP_STATE.DIRECT,
          }],
        }, 1)).toBe(true);
        restarted.setAvailable(true);

        const resumedBrowser = {} as WebSocket;
        await restarted.router.handleBrowser(resumedBrowser, 'owner-user', {
          type: REMOTE_DESKTOP_MSG.RESUME,
          protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
          ...authority,
        });
        expect(restarted.messages(resumedBrowser).at(-1)).toMatchObject({
          type: REMOTE_DESKTOP_MSG.RESUMED,
          requestId: authority.requestId,
          sessionId: authority.sessionId,
          capability: authority.capability,
          mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
          inputEpoch: 1,
          daemonGeneration: 1,
        });
        expect(restarted.daemonMessages).toContainEqual(expect.objectContaining({
          type: REMOTE_DESKTOP_MSG.LEASE,
          requestId: authority.requestId,
          sessionId: authority.sessionId,
          capability: authority.capability,
          daemonGeneration: 1,
        }));
        expect(restarted.router.stats().active).toBe(1);
        expect(restarted.router.stats().controlling).toBe(1);

        // peerConnected cleared negotiationTimer, so advancing past 120s does not tear down the live session
        await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.NEGOTIATION_TIMEOUT_MS + 1_000);
        expect(restarted.router.stats().active).toBe(1);
      } finally {
        restarted.router.stopAll();
        oldServer.router.stopAll();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows slow cold-boot START/PREPARE routes to connect at 90s and terminates stalled routes accurately at 120s', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const f = fixture({ resolveAccess: async () => validAccess(Date.now()) });
      try {
        const authority = await authorize(f);
        expect(f.daemonMessages[0]).toMatchObject({
          type: REMOTE_DESKTOP_MSG.PREPARE,
          sessionId: authority.sessionId,
        });
        await f.router.handleBrowser(f.browserA, 'owner-user', {
          type: REMOTE_DESKTOP_MSG.OFFER,
          ...authority,
          sdp: 'v=0',
        });

        // Slow cold startup at 90s (> legacy 45s) keeps the START/PREPARE route alive and connects smoothly.
        await vi.advanceTimersByTimeAsync(90_000);
        expect(f.router.stats().active).toBe(1);

        expect(f.router.handleDaemon({
          type: REMOTE_DESKTOP_MSG.ANSWER,
          ...authority,
          sdp: 'v=0',
        }, 7)).toBe(true);
        expect(f.router.handleDaemon({
          type: REMOTE_DESKTOP_MSG.STATUS,
          ...authority,
          mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
          inputEpoch: 1,
          state: REMOTE_DESKTOP_STATE.DIRECT,
          route: 'direct',
          peerConnected: true,
          dataChannelsReady: true,
          mediaStarted: true,
          firstFramePresented: true,
          inputEnabled: true,
        }, 7)).toBe(true);
        expect(f.router.stats().active).toBe(1);

        // Once connected, advancing past 120s NEGOTIATION_TIMEOUT_MS does not expire the route.
        await vi.advanceTimersByTimeAsync(35_000);
        expect(f.router.stats().active).toBe(1);
        expect(f.messages(f.browserA).some((m) => m.type === REMOTE_DESKTOP_MSG.TERMINAL)).toBe(false);
      } finally {
        f.router.stopAll();
      }

      // A genuinely stalled START/PREPARE route survives at 119_999ms and terminates cleanly at 120_000ms.
      const onIdle = vi.fn();
      const stalled = fixture({ resolveAccess: async () => validAccess(Date.now()), onIdle });
      try {
        const stalledAuth = await authorize(stalled, stalled.browserA, 'owner-user', 'request_stalled_120s');
        expect(stalled.router.stats().active).toBe(1);

        await vi.advanceTimersByTimeAsync(119_999);
        expect(stalled.router.stats().active).toBe(1);
        expect(stalled.messages(stalled.browserA).some((m) => m.type === REMOTE_DESKTOP_MSG.TERMINAL)).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        expect(stalled.router.stats().active).toBe(0);
        expect(stalled.daemonMessages.at(-1)).toMatchObject({
          type: REMOTE_DESKTOP_MSG.STOP,
          sessionId: stalledAuth.sessionId,
        });
        expect(stalled.messages(stalled.browserA).at(-1)).toMatchObject({
          type: REMOTE_DESKTOP_MSG.TERMINAL,
          requestId: stalledAuth.requestId,
          sessionId: stalledAuth.sessionId,
          reason: REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT,
        });
        expect(stalled.audits.at(-1)).toMatchObject({
          event: REMOTE_DESKTOP_AUDIT_EVENT.FAILED,
          fields: expect.objectContaining({
            reason: REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT,
          }),
        });
      } finally {
        stalled.router.stopAll();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses re-attachment on Relay restart when account access was revoked and stops daemon route', async () => {
    const restarted = fixture({ access: null });
    restarted.setGeneration(1);
    const capability = 'z'.repeat(43);
    restarted.router.registerReattachableRoutes([{
      requestId: 'request_revoked1234',
      sessionId: 'session_revoked1234',
      capability,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 30_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      peerConnected: true,
    }], 1);
    const browser = {} as WebSocket;
    await restarted.router.handleBrowser(browser, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.RESUME,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId: 'request_revoked1234',
      sessionId: 'session_revoked1234',
      capability,
    });
    expect(restarted.router.stats().active).toBe(0);
    expect(restarted.messages(browser).at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
      retryable: false,
    });
    expect(restarted.daemonMessages).toContainEqual({
      type: REMOTE_DESKTOP_MSG.STOP,
      requestId: 'request_revoked1234',
      sessionId: 'session_revoked1234',
      capability,
    });
  });

  it('re-attaches a guest session on resumeGuestBrowser using durable DB guest validation', async () => {
    const browserMessages: Array<Record<string, unknown>> = [];
    const daemonMessages: Array<Record<string, unknown>> = [];
    const now = 1_800_000_000_000;
    const capability = 'g'.repeat(43);
    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonGeneration: () => 2,
      iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
      sendDaemon: (msg, gen) => {
        if (gen !== 2) return false;
        daemonMessages.push(msg);
        return true;
      },
      sendBrowser: (_socket, msg) => {
        browserMessages.push(msg);
      },
      routeRegistry: {
        reserve: async (_db, input) => ({
          hostId: 'host-1',
          routeGeneration: input.routeGeneration,
          authority: {
            actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.UNATTENDED_LINK,
            actorAuditId: 'link-1',
            authorityGeneration: 1,
            expiryRevision: 1,
            commitRevision: 1,
          },
        }),
        activate: async () => {},
        close: async () => {},
      },
      resolveGuestActor: async (actor) => ({ ...actor, endpointGeneration: 2 }),
      resolveActiveGuestRouteForResume: async ({ sessionId }) => (
        sessionId === 'session_guest_reattach'
          ? {
            principalId: 'guest:link-1',
            actor: {
              source: REMOTE_DESKTOP_ACTOR_SOURCE.UNATTENDED_LINK,
              auditId: 'link-1',
              hostId: 'host-1',
              endpointGeneration: 2,
              modeCeiling: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
              authorityGeneration: 1,
              expiryRevision: 1,
              expiresAt: now + 120_000,
              linkId: 'link-1',
              browserKeyThumbprint: 'thumbprint',
            },
            registryIdentity: {
              hostId: 'host-1',
              routeGeneration: 9,
              guestSessionId: 'session_guest_reattach',
              authority: {
                actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.UNATTENDED_LINK,
                actorAuditId: 'link-1',
                authorityGeneration: 1,
                expiryRevision: 1,
                commitRevision: 1,
              },
            },
          }
          : null
      ),
      now: () => now,
    });
    try {
      router.registerReattachableRoutes([{
        requestId: 'request_guest_reattach1',
        sessionId: 'session_guest_reattach',
        capability,
        expiresAt: now + 120_000,
        leaseExpiresAt: now + 45_000,
        mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
        inputEpoch: 0,
        routeGeneration: 9,
        peerConnected: true,
        state: REMOTE_DESKTOP_STATE.DIRECT,
      }], 2);
      const guestSocket = {} as WebSocket;
      const resumed = await router.resumeGuestBrowser(guestSocket, {
        type: REMOTE_DESKTOP_MSG.RESUME,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        requestId: 'request_guest_reattach1',
        sessionId: 'session_guest_reattach',
        capability,
      });
      expect(resumed).toBe(true);
      expect(browserMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.RESUMED,
        requestId: 'request_guest_reattach1',
        sessionId: 'session_guest_reattach',
        capability,
        mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      });
      expect(daemonMessages).toContainEqual(expect.objectContaining({
        type: REMOTE_DESKTOP_MSG.LEASE,
        sessionId: 'session_guest_reattach',
        capability,
      }));
      expect(router.stats().active).toBe(1);
    } finally {
      router.stopAll();
    }
  });

  it('keeps an existing suspended route alive when same-server node reconnects reporting it', async () => {
    const f = fixture();
    try {
      const authority = await authorize(f);
      f.router.suspendDaemonGeneration(7);
      f.setGeneration(8);
      f.router.registerReattachableRoutes([{
        ...authority,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        leaseExpiresAt: Date.now() + 30_000,
        peerConnected: true,
      }], 8);
      await expect(f.router.reconcileDaemonReplacement(8)).resolves.toBe(1);
      expect(f.router.stats().active).toBe(1);
      expect(f.daemonMessages).toContainEqual(expect.objectContaining({
        type: REMOTE_DESKTOP_MSG.LEASE,
        sessionId: authority.sessionId,
        daemonGeneration: 8,
      }));
    } finally {
      f.router.stopAll();
    }
  });

  it('tracks hasActiveSessions across active routes and pending guests without spurious onIdle during guest promotion', async () => {
    const onIdle = vi.fn();
    const f = fixture({ onIdle });
    expect(f.router.hasActiveSessions()).toBe(false);

    const authority = await authorize(f);
    expect(f.router.hasActiveSessions()).toBe(true);
    expect(onIdle).not.toHaveBeenCalled();

    f.router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      requestId: authority.requestId,
      sessionId: authority.sessionId,
      capability: authority.capability,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_LOCAL_USER,
    }, 7);
    expect(f.router.hasActiveSessions()).toBe(false);
    expect(onIdle).toHaveBeenCalledTimes(1);

    // Guest bootstrap -> start promotion must keep hasActiveSessions() true continuously with 0 spurious onIdle.
    const guestRouter = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonGeneration: () => 2,
      allocateRouteGeneration: async () => 3,
      iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
      sendDaemon: () => true,
      sendBrowser: () => {},
      onIdle,
      routeRegistry: {
        reserve: async (_db, input) => ({
          hostId: 'host-1',
          routeGeneration: input.routeGeneration,
          authority: {
            actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.UNATTENDED_LINK,
            actorAuditId: 'link-1',
            authorityGeneration: 1,
            expiryRevision: 1,
            commitRevision: 1,
          },
        }),
        activate: async () => {},
        close: async () => {},
      },
      redeemGuestBootstrap: async () => ({
        sessionId: 'guest_sess_idle_1',
        routeGeneration: 3,
        registryAuthority: {
          actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.UNATTENDED_LINK,
          actorAuditId: 'link-1',
          authorityGeneration: 1,
          expiryRevision: 1,
          commitRevision: 1,
        },
        actor: {
          source: REMOTE_DESKTOP_ACTOR_SOURCE.UNATTENDED_LINK,
          auditId: 'link-1',
          hostId: 'host-1',
          endpointGeneration: 2,
          modeCeiling: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
          authorityGeneration: 1,
          expiryRevision: 1,
          expiresAt: Date.now() + 120_000,
          linkId: 'link-1',
          browserKeyThumbprint: 'thumbprint',
        },
      }),
    });
    const guestSocket = {} as WebSocket;
    await guestRouter.redeemGuestBootstrap(guestSocket, {
      ticket: 'A'.repeat(43),
      browserKeyThumbprint: 'B'.repeat(43),
      signature: 'C'.repeat(86),
    }, '203.0.113.10');
    expect(guestRouter.hasActiveSessions()).toBe(true);
    await guestRouter.handleGuestBrowser(guestSocket, {
      type: REMOTE_DESKTOP_MSG.START,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId: 'guest_req_12345678',
    });
    expect(guestRouter.hasActiveSessions()).toBe(true);
    expect(onIdle).toHaveBeenCalledTimes(1); // still only from the earlier route teardown!

    guestRouter.stopAll(REMOTE_DESKTOP_TERMINAL_REASON.DAEMON_REPLACED);
    expect(guestRouter.hasActiveSessions()).toBe(false);
    expect(onIdle).toHaveBeenCalledTimes(2);
  });

  it('counts reattachableRoutes as active until RESUME promotes cleanly, TERMINAL clears, or lease expires (0 spurious onIdle)', async () => {
    vi.useFakeTimers();
    try {
      const baseNow = 1_700_000_000_000;
      vi.setSystemTime(baseNow);
      const onIdle = vi.fn();
      const browserMessages: Array<Record<string, unknown>> = [];
      const browserSocket = {} as WebSocket;
      const capability = 'R'.repeat(43);
      const router = new RemoteDesktopRouter({
        serverId: () => 'ctrl-reattach-active',
        database: () => ({}) as Database,
        daemonAvailable: () => true,
        daemonSupportsRemoteDesktop: () => true,
        daemonGeneration: () => 5,
        iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
        sendDaemon: () => true,
        sendBrowser: (_socket, msg) => { browserMessages.push(msg); },
        onIdle,
        now: () => Date.now(),
        resolveAccess: async () => validAccess(Date.now()),
        routeRegistry: {
          reserve: async (_db, input) => ({
            hostId: 'host-00000000000000000001',
            routeGeneration: input.routeGeneration,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
          }),
          activate: async () => {},
          close: async () => {},
        },
      });

      // 1) Daemon reconnects with an active peerConnected reattachable route -> immediately active BEFORE RESUME.
      router.registerReattachableRoutes([{
        sessionId: 'reattach_sess_001',
        requestId: 'reattach_req_1234',
        capability,
        expiresAt: baseNow + 60_000,
        leaseExpiresAt: baseNow + 30_000,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: 'connected',
        peerConnected: true,
        routeGeneration: 3,
      }], 5);
      expect(router.hasActiveSessions()).toBe(true);
      expect(onIdle).not.toHaveBeenCalled();

      // 2) RESUME promotes into routesBySession without dipping hasActiveSessions() or firing onIdle.
      await router.handleBrowser(browserSocket, 'owner-user', {
        type: REMOTE_DESKTOP_MSG.RESUME,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        requestId: 'reattach_req_1234',
        sessionId: 'reattach_sess_001',
        capability,
      });
      expect(browserMessages.at(-1)).toMatchObject({ type: REMOTE_DESKTOP_MSG.RESUMED, sessionId: 'reattach_sess_001' });
      expect(router.hasActiveSessions()).toBe(true);
      expect(onIdle).not.toHaveBeenCalled();

      // Clean terminal tears down once.
      router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.TERMINAL,
        requestId: 'reattach_req_1234',
        sessionId: 'reattach_sess_001',
        capability,
        reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_LOCAL_USER,
      }, 5);
      expect(router.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(1);

      // 3) Reattachable candidate that never gets RESUME expires cleanly and fires onIdle once.
      router.registerReattachableRoutes([{
        sessionId: 'reattach_sess_exp1',
        requestId: 'reattach_req_exp1',
        capability,
        expiresAt: Date.now() + 60_000,
        leaseExpiresAt: Date.now() + 5_000,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: 'connected',
        peerConnected: true,
        routeGeneration: 3,
      }], 5);
      expect(router.hasActiveSessions()).toBe(true);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(router.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(2);

      // 4) Matching TERMINAL arriving BEFORE RESUME removes reattachable candidate and fires onIdle once.
      router.registerReattachableRoutes([{
        sessionId: 'reattach_sess_term1',
        requestId: 'reattach_req_term1',
        capability,
        expiresAt: Date.now() + 60_000,
        leaseExpiresAt: Date.now() + 30_000,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: 'connected',
        peerConnected: true,
        routeGeneration: 3,
      }], 5);
      expect(router.hasActiveSessions()).toBe(true);
      router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.TERMINAL,
        requestId: 'reattach_req_term1',
        sessionId: 'reattach_sess_term1',
        capability,
        reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_LOCAL_USER,
      }, 5);
      expect(router.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(3);
      router.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('expires redeemed-but-unstarted pending guest admissions (even expiresAt=0) and clears stale generation guests on generation change', async () => {
    vi.useFakeTimers();
    try {
      const baseNow = 1_700_000_000_000;
      vi.setSystemTime(baseNow);
      const onIdle = vi.fn();
      let gen = 2;
      const browserErrors: Array<Record<string, unknown>> = [];
      const guestRouter = new RemoteDesktopRouter({
        serverId: () => 'guest-deadline-srv',
        database: () => ({}) as Database,
        daemonAvailable: () => true,
        daemonSupportsRemoteDesktop: () => true,
        daemonGeneration: () => gen,
        allocateRouteGeneration: async () => 3,
        iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
        sendDaemon: () => true,
        sendBrowser: (_socket, msg) => { browserErrors.push(msg); },
        onIdle,
        now: () => Date.now(),
        routeRegistry: {
          reserve: async (_db, input) => ({
            hostId: 'host-1',
            routeGeneration: input.routeGeneration,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD, actorAuditId: 'pw-1', sessionAuditId: 's', passwordGeneration: 1 },
          }),
          activate: async () => {},
          close: async () => {},
        },
        redeemGuestBootstrap: async () => ({
          sessionId: 'guest_pw_never_starts',
          routeGeneration: 3,
          registryAuthority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD, actorAuditId: 'pw-1', sessionAuditId: 's', passwordGeneration: 1 },
          actor: {
            source: REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD,
            auditId: 'pw-1',
            hostId: 'host-1',
            endpointGeneration: gen,
            modeCeiling: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
            authorityGeneration: 1,
            expiryRevision: 0,
            expiresAt: 0, // Password guest has actor.expiresAt === 0!
            publicNodeId: '1234567890',
          },
        }),
      });

      const sock1 = { close: vi.fn() } as unknown as WebSocket;
      expect(await guestRouter.redeemGuestBootstrap(sock1, {
        ticket: 'A'.repeat(43),
        browserKeyThumbprint: 'B'.repeat(43),
        signature: 'C'.repeat(86),
      }, '203.0.113.10')).toBe(true);
      expect(guestRouter.hasActiveSessions()).toBe(true);

      // Slow owner/host negotiation survives past legacy 45s up to 115s, expires cleanly at 120s if stalled.
      await vi.advanceTimersByTimeAsync(45_001);
      expect(guestRouter.hasActiveSessions()).toBe(true);
      await vi.advanceTimersByTimeAsync(70_000); // total 115_001ms < 120_000ms
      expect(guestRouter.hasActiveSessions()).toBe(true);

      // Socket stays open without sending START -> expires cleanly at NEGOTIATION_TIMEOUT_MS (120s) and fires onIdle.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(guestRouter.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(1);
      expect(browserErrors.at(-1)).toMatchObject({ error: REMOTE_DESKTOP_ERROR.NEGOTIATION_TIMEOUT });

      // Second guest redeems on gen 2, then daemon generation advances to 3 -> cleared & fires onIdle.
      const sock2 = { close: vi.fn() } as unknown as WebSocket;
      expect(await guestRouter.redeemGuestBootstrap(sock2, {
        ticket: 'A'.repeat(43),
        browserKeyThumbprint: 'B'.repeat(43),
        signature: 'C'.repeat(86),
      }, '203.0.113.10')).toBe(true);
      expect(guestRouter.hasActiveSessions()).toBe(true);
      gen = 3;
      guestRouter.setDaemonGeneration(3);
      expect(guestRouter.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(2);
      guestRouter.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps attended guest admission active across START consent deadline (> 45s and < 60s) and fires onIdle once on consent failure or timeout', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_700_000_000_000);
      const onIdle = vi.fn();
      const browserMessages: Array<Record<string, unknown>> = [];
      let resolveConsent!: (outcome: 'approved' | 'denied' | 'timeout' | 'cancelled' | 'unavailable') => void;
      const consentRouter = new RemoteDesktopRouter({
        serverId: () => 'attended-consent-srv',
        database: () => ({}) as Database,
        daemonAvailable: () => true,
        daemonSupportsRemoteDesktop: () => true,
        daemonGeneration: () => 2,
        allocateRouteGeneration: async () => 7,
        iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
        sendDaemon: () => true,
        sendBrowser: (_socket, msg) => { browserMessages.push(msg); },
        onIdle,
        now: () => Date.now(),
        routeRegistry: {
          reserve: async (_db, input) => ({
            hostId: 'host-1',
            routeGeneration: input.routeGeneration,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK, actorAuditId: 'lnk-1', sessionAuditId: 's', passwordGeneration: 0 },
          }),
          activate: async () => {},
          close: async () => {},
        },
        redeemGuestBootstrap: async () => ({
          sessionId: 'guest_attended_consent_1',
          routeGeneration: 7,
          registryAuthority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK, actorAuditId: 'lnk-1', sessionAuditId: 's', passwordGeneration: 0 },
          actor: {
            source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
            auditId: 'lnk-1',
            hostId: 'host-1',
            endpointGeneration: 2,
            modeCeiling: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
            authorityGeneration: 1,
            expiryRevision: 0,
            expiresAt: Date.now() + 10 * 60_000,
            browserKeyThumbprint: 'B'.repeat(43),
          },
        }),
        requestAttendedConsent: () => new Promise((resolve) => { resolveConsent = resolve; }),
      });

      const sock = { close: vi.fn() } as unknown as WebSocket;
      expect(await consentRouter.redeemGuestBootstrap(sock, {
        ticket: 'A'.repeat(43),
        browserKeyThumbprint: 'B'.repeat(43),
        signature: 'C'.repeat(86),
      }, '203.0.113.10')).toBe(true);

      const startPromise = consentRouter.handleGuestBrowser(sock, {
        ...start,
        requestId: 'attended_req_0001',
      });
      await Promise.resolve();

      // Up to 58s (< 60s CONSENT_DEADLINE_MS, > legacy 45s): still protected, NOT cut off at 45s or stretched to 120s!
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LINK_LIMITS.CONSENT_DEADLINE_MS - 2_000);
      expect(consentRouter.hasActiveSessions()).toBe(true);
      expect(onIdle).not.toHaveBeenCalled();

      // Consent denied -> clears pending admission immediately and notifies onIdle ONCE.
      resolveConsent('denied');
      await startPromise;
      expect(consentRouter.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(1);
      expect(browserMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.ERROR,
        error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
      });

      // Second attended guest whose consent stalls past CONSENT_DEADLINE_MS expires cleanly via watchdog once.
      const sock2 = { close: vi.fn() } as unknown as WebSocket;
      let lateResolveConsent!: (outcome: 'approved' | 'denied') => void;
      consentRouter.hooks.requestAttendedConsent = () => new Promise((resolve) => { lateResolveConsent = resolve; });
      expect(await consentRouter.redeemGuestBootstrap(sock2, {
        ticket: 'A'.repeat(43),
        browserKeyThumbprint: 'B'.repeat(43),
        signature: 'C'.repeat(86),
      }, '203.0.113.10')).toBe(true);
      const hungPromise = consentRouter.handleGuestBrowser(sock2, {
        ...start,
        requestId: 'attended_req_0002',
      });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LINK_LIMITS.CONSENT_DEADLINE_MS + 1_000);
      expect(consentRouter.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(2);
      // Late approval after expiry does not double-notify or admit.
      lateResolveConsent('approved');
      await hungPromise;
      expect(consentRouter.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(2);
      consentRouter.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves reattachableRoutes on transient DB lookup failure and handles interleaved concurrent RESUME with single admission and zero spurious STOP', async () => {
    const onIdle = vi.fn();
    const daemonMessages: Array<Record<string, unknown>> = [];
    const browserMessages: Array<Record<string, unknown>> = [];
    let accountLookupCall = 0;
    let firstLookupGate: (() => void) | null = null;
    const cap = 'R'.repeat(43);

    const router = new RemoteDesktopRouter({
      serverId: () => 'reattach-race-srv',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonGeneration: () => 5,
      iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
      sendDaemon: (msg) => { daemonMessages.push(msg); return true; },
      sendBrowser: (_socket, msg) => { browserMessages.push(msg); },
      onIdle,
      resolveAccess: async () => {
        accountLookupCall += 1;
        if (accountLookupCall === 1) {
          throw new Error('transient_db_timeout');
        }
        if (accountLookupCall === 2) {
          await new Promise<void>((resolve) => { firstLookupGate = resolve; });
          return null; // Simulate slower caller resolving with null/denial after winner took over!
        }
        return validAccess(Date.now());
      },
      routeRegistry: {
        reserve: async (_db, input) => ({
          hostId: 'host-00000000000000000001',
          routeGeneration: input.routeGeneration,
          authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
        }),
        activate: async () => {},
        close: async () => {},
      },
    });

    router.registerReattachableRoutes([{
      sessionId: 'reattach_race_sess1',
      requestId: 'reattach_race_req01',
      capability: cap,
      expiresAt: Date.now() + 60_000,
      leaseExpiresAt: Date.now() + 30_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      peerConnected: true,
      routeGeneration: 3,
    }], 5);

    const sock1 = { close: vi.fn() } as unknown as WebSocket;
    // 1) Transient DB error -> retryable INTERNAL_ERROR, candidate retained, zero STOP, zero onIdle.
    await router.handleBrowser(sock1, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.RESUME,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId: 'reattach_race_req01',
      sessionId: 'reattach_race_sess1',
      capability: cap,
    });
    expect(router.hasActiveSessions()).toBe(true);
    expect(onIdle).not.toHaveBeenCalled();
    expect(daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.STOP)).toHaveLength(0);
    expect(browserMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.INTERNAL_ERROR,
      retryable: true,
    });

    // 2) Interleaved concurrent RESUME: sockA pauses in resolveStableAccountAccess; sockB finishes first & succeeds;
    // then sockA resumes -> sockA must NOT emit STOP or clobber sockB's live route!
    const sockA = { close: vi.fn() } as unknown as WebSocket;
    const sockB = { close: vi.fn() } as unknown as WebSocket;
    const resumePayload = {
      type: REMOTE_DESKTOP_MSG.RESUME,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId: 'reattach_race_req01',
      sessionId: 'reattach_race_sess1',
      capability: cap,
    };
    const pendingA = router.handleBrowser(sockA, 'owner-user', resumePayload);
    await vi.waitFor(() => { expect(firstLookupGate).not.toBeNull(); });
    await router.handleBrowser(sockB, 'owner-user', resumePayload);
    expect(browserMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.RESUMED,
      sessionId: 'reattach_race_sess1',
    });

    firstLookupGate!();
    await pendingA;
    expect(daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.STOP)).toHaveLength(0);
    expect(router.hasActiveSessions()).toBe(true);
    expect(onIdle).not.toHaveBeenCalled();
    expect(browserMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY,
    });
    router.stopAll();
  });

  it('keeps rejected reattachableRoutes active until TERMINAL or lease expiry even when STOP send fails, and rejects repeat RESUME immediately', async () => {
    vi.useFakeTimers();
    try {
      const baseNow = 1_700_000_000_000;
      vi.setSystemTime(baseNow);
      const onIdle = vi.fn();
      const daemonMessages: Array<Record<string, unknown>> = [];
      const browserMessages: Array<Record<string, unknown>> = [];
      let stopShouldSucceed = false;
      const cap = 'R'.repeat(43);

      const router = new RemoteDesktopRouter({
        serverId: () => 'reattach-reject-hold-srv',
        database: () => ({}) as Database,
        daemonAvailable: () => true,
        daemonSupportsRemoteDesktop: () => true,
        daemonGeneration: () => 5,
        iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
        sendDaemon: (msg) => {
          daemonMessages.push(msg);
          return stopShouldSucceed;
        },
        sendBrowser: (_socket, msg) => { browserMessages.push(msg); },
        onIdle,
        now: () => Date.now(),
        resolveAccess: async () => null, // explicit access denial
      });

      router.registerReattachableRoutes([{
        sessionId: 'reattach_reject_sess1',
        requestId: 'reattach_reject_req01',
        capability: cap,
        expiresAt: baseNow + 60_000,
        leaseExpiresAt: baseNow + 30_000,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        peerConnected: true,
        routeGeneration: 3,
      }], 5);

      const sock1 = { close: vi.fn() } as unknown as WebSocket;
      const resumeMsg = {
        type: REMOTE_DESKTOP_MSG.RESUME,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        requestId: 'reattach_reject_req01',
        sessionId: 'reattach_reject_sess1',
        capability: cap,
      };
      await router.handleBrowser(sock1, 'revoked-user', resumeMsg);

      // Even though access was denied and sendDaemon(STOP) returned false, entry stays terminating+active!
      expect(daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.STOP)).toHaveLength(1);
      expect(router.hasActiveSessions()).toBe(true);
      expect(onIdle).not.toHaveBeenCalled();

      // Repeat RESUME while terminating is immediately rejected without duplicate STOP.
      const sock2 = { close: vi.fn() } as unknown as WebSocket;
      await router.handleBrowser(sock2, 'revoked-user', resumeMsg);
      expect(daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.STOP)).toHaveLength(1);
      expect(browserMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.ERROR,
        error: REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY,
      });

      // Lease expires -> entry clears and fires onIdle once.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(router.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(1);

      // Second test: STOP succeeds, still waits for TERMINAL before releasing idle.
      stopShouldSucceed = true;
      daemonMessages.length = 0;
      const now2 = Date.now();
      router.registerReattachableRoutes([{
        sessionId: 'reattach_reject_sess2',
        requestId: 'reattach_reject_req02',
        capability: cap,
        expiresAt: now2 + 60_000,
        leaseExpiresAt: now2 + 30_000,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        peerConnected: true,
        routeGeneration: 4,
      }], 5);
      await router.handleBrowser(sock1, 'revoked-user', {
        ...resumeMsg,
        requestId: 'reattach_reject_req02',
        sessionId: 'reattach_reject_sess2',
      });
      expect(daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.STOP)).toHaveLength(1);
      expect(router.hasActiveSessions()).toBe(true);
      expect(onIdle).toHaveBeenCalledTimes(1);

      router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.TERMINAL,
        requestId: 'reattach_reject_req02',
        sessionId: 'reattach_reject_sess2',
        capability: cap,
        reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER,
      }, 5);
      expect(router.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(2);
      router.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps online stopAll(EXECUTION_DISABLED) reattachableRoutes active until TERMINAL or lease expiry while emitting STOP', async () => {
    vi.useFakeTimers();
    try {
      const baseNow = 1_700_000_000_000;
      vi.setSystemTime(baseNow);
      const onIdle = vi.fn();
      const daemonMessages: Array<Record<string, unknown>> = [];
      const cap = 'S'.repeat(43);

      const router = new RemoteDesktopRouter({
        serverId: () => 'stopall-reattach-srv',
        database: () => ({}) as Database,
        daemonAvailable: () => true,
        daemonSupportsRemoteDesktop: () => true,
        daemonGeneration: () => 5,
        iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
        sendDaemon: (msg) => { daemonMessages.push(msg); return true; },
        sendBrowser: () => {},
        onIdle,
        now: () => Date.now(),
      });

      router.registerReattachableRoutes([{
        sessionId: 'stopall_reattach_01',
        requestId: 'stopall_reattach_r1',
        capability: cap,
        expiresAt: baseNow + 60_000,
        leaseExpiresAt: baseNow + 30_000,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        peerConnected: true,
        routeGeneration: 3,
      }], 5);

      router.stopAll(REMOTE_DESKTOP_TERMINAL_REASON.EXECUTION_DISABLED);
      expect(daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.STOP && m.sessionId === 'stopall_reattach_01')).toHaveLength(1);
      expect(router.hasActiveSessions()).toBe(true);
      expect(onIdle).not.toHaveBeenCalled();

      // New RESUME while terminating is refused immediately.
      await router.handleBrowser({ close: vi.fn() } as unknown as WebSocket, 'owner-user', {
        type: REMOTE_DESKTOP_MSG.RESUME,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        requestId: 'stopall_reattach_r1',
        sessionId: 'stopall_reattach_01',
        capability: cap,
      });
      expect(daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.STOP)).toHaveLength(1);

      // TERMINAL completes termination and fires onIdle once.
      router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.TERMINAL,
        requestId: 'stopall_reattach_r1',
        sessionId: 'stopall_reattach_01',
        capability: cap,
        reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER,
      }, 5);
      expect(router.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps live DIRECT route active after dropSocket + online stopAll(EXECUTION_DISABLED) and reconnect timeout until TERMINAL or lease expiry', async () => {
    vi.useFakeTimers();
    try {
      const baseNow = 1_700_000_000_000;
      vi.setSystemTime(baseNow);
      const onIdle = vi.fn();
      const f = fixture({
        onIdle,
        // Keep presence fresh past SIGNALING_RECONNECT_GRACE_MS so renewalTimer
        // keeps the live route alive until browserReconnectTimer fires.
        access: validAccess(baseNow + REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS),
      });

      // 1) Admitted DIRECT route -> browser drops -> online stopAll(EXECUTION_DISABLED) -> stays active until TERMINAL.
      const authority = await authorize(f);
      f.router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.STATUS,
        requestId: authority.requestId,
        sessionId: authority.sessionId,
        capability: authority.capability,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        peerConnected: true,
        dataChannelsReady: true,
        mediaStarted: true,
        firstFramePresented: true,
        inputEnabled: true,
      }, 7);
      f.router.dropSocket(f.browserA);
      f.daemonMessages.length = 0;

      f.router.stopAll(REMOTE_DESKTOP_TERMINAL_REASON.EXECUTION_DISABLED);
      expect(f.daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.STOP && m.sessionId === authority.sessionId)).toHaveLength(1);
      expect(f.router.hasActiveSessions()).toBe(true);
      expect(onIdle).not.toHaveBeenCalled();

      f.router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.TERMINAL,
        requestId: authority.requestId,
        sessionId: authority.sessionId,
        capability: authority.capability,
        reason: REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER,
      }, 7);
      expect(f.router.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(1);

      // 2) Live route whose browser disconnects until SIGNALING_RECONNECT_GRACE_MS timeout:
      // sends STOP, keeps terminating protection past grace timeout until lease expiry (when TERMINAL never arrives).
      const sock2 = {} as WebSocket;
      const req2 = 'request_12345679';
      await f.router.handleBrowser(sock2, 'owner-user', {
        type: REMOTE_DESKTOP_MSG.START,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        requestId: req2,
      });
      const prep2 = f.daemonMessages.at(-1) as { type: string; sessionId: string; capability: string; leaseExpiresAt: number };
      expect(prep2.type).toBe(REMOTE_DESKTOP_MSG.PREPARE);
      f.router.handleDaemon({
        type: REMOTE_DESKTOP_MSG.STATUS,
        requestId: req2,
        sessionId: prep2.sessionId,
        capability: prep2.capability,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        inputEpoch: 1,
        state: REMOTE_DESKTOP_STATE.DIRECT,
        route: 'direct',
        peerConnected: true,
        dataChannelsReady: true,
        mediaStarted: true,
        firstFramePresented: true,
        inputEnabled: true,
      }, 7);
      f.router.dropSocket(sock2);
      f.daemonMessages.length = 0;

      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS);
      expect(f.daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.STOP && m.sessionId === prep2.sessionId)).toHaveLength(1);
      expect(f.router.hasActiveSessions()).toBe(true);
      expect(onIdle).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_LIMITS.LEASE_DURATION_MS);
      expect(f.router.hasActiveSessions()).toBe(false);
      expect(onIdle).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RemoteDesktopRouter fast admitAccountRoute path', () => {
  it('uses single-step admitAccountRoute without separate reserve/activate/allocateRouteGeneration calls and emits PREPARE + AUTHORIZED synchronously', async () => {
    const events: string[] = [];
    const daemonMessages: Array<Record<string, unknown>> = [];
    const browserMessages: Array<Record<string, unknown>> = [];
    const browserA = {} as WebSocket;
    let resolveAccessCalls = 0;

    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => 7,
      iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
      sendDaemon: (message) => {
        events.push(`daemon:${String(message.type)}`);
        daemonMessages.push(message);
        return true;
      },
      sendBrowser: (_socket, message) => {
        events.push(`browser:${String(message.type)}`);
        browserMessages.push(message);
      },
      resolveAccess: async () => {
        resolveAccessCalls++;
        events.push(`resolveAccess:${resolveAccessCalls}`);
        return validAccess();
      },
      routeRegistry: {
        admitAccountRoute: async (_db, input) => {
          events.push(`admitAccountRoute:${String(input.routeGeneration ?? 'inline')}`);
          return {
            hostId: 'host-00000000000000000001',
            routeGeneration: 42,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
          };
        },
        reserve: async () => {
          events.push('unexpected:reserve');
          throw new Error('reserve must not be called when admitAccountRoute is present');
        },
        activate: async () => {
          events.push('unexpected:activate');
          throw new Error('activate must not be called when admitAccountRoute is present');
        },
        close: async (_db, input) => {
          events.push(`close:${input.routeId}:${input.routeGeneration}`);
        },
      },
      audit: () => {},
    });

    await router.handleBrowser(browserA, 'owner-user', start);

    expect(events).toEqual([
      'resolveAccess:1',
      'admitAccountRoute:inline',
      `daemon:${REMOTE_DESKTOP_MSG.PREPARE}`,
      `browser:${REMOTE_DESKTOP_MSG.AUTHORIZED}`,
    ]);
    expect(daemonMessages.find((m) => m.type === REMOTE_DESKTOP_MSG.PREPARE)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      daemonGeneration: 7,
      routeGeneration: 42,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
    });
    expect(browserMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      daemonGeneration: 7,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
    });
  });

  it('closes route and never emits PREPARE if user access is concurrently revoked during admitAccountRoute', async () => {
    const events: string[] = [];
    const browserMessages: Array<Record<string, unknown>> = [];
    const daemonMessages: Array<Record<string, unknown>> = [];
    const browserA = {} as WebSocket;
    let access: ControlledMachineAccessRow | null = validAccess();

    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => 7,
      iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
      sendDaemon: (message) => {
        daemonMessages.push(message);
        return true;
      },
      sendBrowser: (_socket, message) => {
        browserMessages.push(message);
      },
      resolveAccess: async () => access,
      routeRegistry: {
        admitAccountRoute: async () => {
          // Concurrent revoke lands while admitAccountRoute awaits PG, fencing pending START.
          access = null;
          void router.revalidateUser('owner-user');
          return {
            hostId: 'host-00000000000000000001',
            routeGeneration: 19,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
          };
        },
        reserve: async () => { throw new Error('unexpected reserve'); },
        activate: async () => { throw new Error('unexpected activate'); },
        close: async (_db, input) => {
          events.push(`close:${input.routeId}:${input.routeGeneration}`);
        },
      },
      audit: () => {},
    });

    await router.handleBrowser(browserA, 'owner-user', start);

    expect(daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.PREPARE)).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatch(/:19$/);
    expect(browserMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
    });
    expect(router.hasActiveSessions()).toBe(false);
  });

  it('closes route and rejects without PREPARE if daemon generation changes during admitAccountRoute', async () => {
    const closed: number[] = [];
    const daemonMessages: Array<Record<string, unknown>> = [];
    const browserMessages: Array<Record<string, unknown>> = [];
    const browserA = {} as WebSocket;
    let generation = 7;

    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => generation,
      iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
      sendDaemon: (message) => {
        daemonMessages.push(message);
        return true;
      },
      sendBrowser: (_socket, message) => {
        browserMessages.push(message);
      },
      resolveAccess: async () => validAccess(),
      routeRegistry: {
        admitAccountRoute: async () => {
          generation = 8;
          return {
            hostId: 'host-00000000000000000001',
            routeGeneration: 23,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
          };
        },
        reserve: async () => { throw new Error('unexpected reserve'); },
        activate: async () => { throw new Error('unexpected activate'); },
        close: async (_db, input) => {
          closed.push(input.routeGeneration);
        },
      },
      audit: () => {},
    });

    await router.handleBrowser(browserA, 'owner-user', start);

    expect(daemonMessages).toHaveLength(0);
    expect(closed).toEqual([23]);
    expect(browserMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE,
    });
  });

  it('rejects fail-closed on PrivacyBarrierError and ROUTE_LIMIT from admitAccountRoute', async () => {
    for (const [refusal, expectedError] of [
      [PRIVACY_REFUSAL.ADMISSION_CLOSED, REMOTE_DESKTOP_ERROR.CAPABILITY_UNAVAILABLE],
      [PRIVACY_REFUSAL.ROUTE_LIMIT, REMOTE_DESKTOP_ERROR.SESSION_LIMIT],
    ] as const) {
      const f = fixture({
        routeRegistry: {
          admitAccountRoute: async () => {
            throw new PrivacyBarrierError(refusal);
          },
          reserve: async () => { throw new Error('unexpected reserve'); },
          activate: async () => { throw new Error('unexpected activate'); },
          close: async () => {},
        },
      });
      await f.router.handleBrowser(f.browserA, 'owner-user', start);
      expect(f.daemonMessages).toHaveLength(0);
      expect(f.messages(f.browserA).at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.ERROR,
        error: expectedError,
      });
    }
  });

  it('admitAccountRouteTx inserts active route with inline or explicit generation under lock and rejects closed gate / route limit', async () => {
    let admissionOpen = true;
    let liveCount = 0;
    const executedSql: string[] = [];
    const tx = {
      queryOne: vi.fn(async <T>(sql: string): Promise<T | null> => {
        executedSql.push(sql);
        if (sql.includes('FROM remote_desktop_management_privacy')) {
          return { admission_open: admissionOpen } as unknown as T;
        }
        if (sql.includes('COUNT(*)::int AS count')) {
          return { count: liveCount } as unknown as T;
        }
        if (sql.includes("nextval('remote_desktop_route_generation_seq')")) {
          return { route_generation: 88 } as unknown as T;
        }
        if (sql.includes('INSERT INTO remote_desktop_host_routes')) {
          return { route_generation: 5 } as unknown as T;
        }
        return null;
      }),
      execute: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        return { changes: 0 };
      }),
    } as unknown as Database;

    // Inline generation allocation
    const gen1 = await admitAccountRouteTx(tx, {
      hostId: 'host-tx-1',
      routeId: 'route-tx-1',
      executionServerId: 'srv-1',
      now: 1_000_000,
    });
    expect(gen1).toBe(88);
    expect(executedSql.some((s) => s.includes("nextval('remote_desktop_route_generation_seq')") && s.includes("'active'"))).toBe(true);

    // Explicit generation branch
    executedSql.length = 0;
    const gen2 = await admitAccountRouteTx(tx, {
      hostId: 'host-tx-1',
      routeId: 'route-tx-2',
      routeGeneration: 5,
      now: 1_000_001,
    });
    expect(gen2).toBe(5);
    expect(executedSql.some((s) => s.includes('INSERT INTO remote_desktop_host_routes') && !s.includes('nextval'))).toBe(true);

    // Rejects closed gate and host route limit
    admissionOpen = false;
    await expect(admitAccountRouteTx(tx, {
      hostId: 'host-tx-1',
      routeId: 'route-tx-3',
      now: 1_000_002,
    })).rejects.toThrow(PRIVACY_REFUSAL.ADMISSION_CLOSED);

    admissionOpen = true;
    liveCount = REMOTE_DESKTOP_LIMITS.MAX_PER_MACHINE;
    await expect(admitAccountRouteTx(tx, {
      hostId: 'host-tx-1',
      routeId: 'route-tx-4',
      now: 1_000_003,
    })).rejects.toThrow(PRIVACY_REFUSAL.ROUTE_LIMIT);

    await expect(admitAccountRouteTx(tx, {
      hostId: 'host-tx-1',
      routeId: 'route-tx-5',
      routeGeneration: -1,
      now: 1_000_004,
    })).rejects.toThrow('invalid_route_generation');
  });

  it('rejects revoke during async presence wait before admitting and handles VIEW downgrade safely', async () => {
    let access: ControlledMachineAccessRow | null = { ...validAccess(), ...GRANTED_PARTICIPANT };
    let releasePresence!: () => void;
    let presenceGate = new Promise<void>((resolve) => { releasePresence = resolve; });
    let admitCalls = 0;
    const daemonMessages: Array<Record<string, unknown>> = [];
    const browserMessages: Array<Record<string, unknown>> = [];
    const browserA = {} as WebSocket;

    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => 7,
      iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
      sendDaemon: (message) => {
        daemonMessages.push(message);
        return true;
      },
      sendBrowser: (_socket, message) => {
        browserMessages.push(message);
      },
      resolveAccess: async () => access,
      routeRegistry: {
        admitAccountRoute: async () => {
          admitCalls++;
          return {
            hostId: 'host-00000000000000000001',
            routeGeneration: 30 + admitCalls,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
          };
        },
        reserve: async () => { throw new Error('unexpected reserve'); },
        activate: async () => { throw new Error('unexpected activate'); },
        close: async () => {},
      },
      audit: () => {},
    });

    let presenceCalls = 0;
    const presenceSpy = vi.spyOn(enterpriseHost, 'getPresenceRouteStore').mockReturnValue({
      recordLease: async () => {},
      clearLease: async () => {},
      getRoute: async () => {
        presenceCalls++;
        if (presenceCalls === 1) {
          await presenceGate;
        }
        return null;
      },
    });

    try {
      // 1. Revoke lands during async presenceStore.getRoute() wait -> never calls admitAccountRoute or PREPARE.
      const pending = router.handleBrowser(browserA, 'granted-user', start);
      await vi.waitFor(() => expect(presenceCalls).toBe(1));
      access = null;
      await router.revalidateUser('granted-user');
      releasePresence();
      await pending;

      expect(admitCalls).toBe(0);
      expect(daemonMessages).toHaveLength(0);
      expect(browserMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.ERROR,
        error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
      });

      // 2. Role downgrade to viewer during async presence wait -> re-evaluates and admits VIEW (inputEpoch=0), never CONTROL.
      access = { ...validAccess(), ...GRANTED_PARTICIPANT };
      presenceCalls = 0;
      presenceGate = new Promise<void>((resolve) => { releasePresence = resolve; });
      const pendingDowngrade = router.handleBrowser(browserA, 'granted-user', {
        ...start,
        requestId: 'request_presence_view_01',
      });
      await vi.waitFor(() => expect(presenceCalls).toBe(1));
      access = { ...validAccess(), access_role: 'viewer', access_source: 'share', exec_granted: false };
      await router.revalidateUser('granted-user');
      releasePresence();
      await pendingDowngrade;

      expect(admitCalls).toBe(1);
      expect(daemonMessages.find((m) => m.type === REMOTE_DESKTOP_MSG.PREPARE)).toMatchObject({
        mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
        inputEpoch: 0,
      });
      expect(browserMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.AUTHORIZED,
        mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
        inputEpoch: 0,
      });
    } finally {
      presenceSpy.mockRestore();
    }
  });

  it('closes first fast-admitted route and re-admits as VIEW when downgraded during admitAccountRoute', async () => {
    let access: ControlledMachineAccessRow = { ...validAccess(), ...GRANTED_PARTICIPANT };
    const closed: number[] = [];
    const daemonMessages: Array<Record<string, unknown>> = [];
    const browserMessages: Array<Record<string, unknown>> = [];
    const browserA = {} as WebSocket;
    let admitSeq = 0;

    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => 7,
      iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
      sendDaemon: (message) => {
        daemonMessages.push(message);
        return true;
      },
      sendBrowser: (_socket, message) => {
        browserMessages.push(message);
      },
      resolveAccess: async () => access,
      routeRegistry: {
        admitAccountRoute: async () => {
          admitSeq++;
          const gen = 50 + admitSeq;
          if (admitSeq === 1) {
            access = { ...validAccess(), access_role: 'viewer', access_source: 'share', exec_granted: false };
            void router.revalidateUser('granted-user');
          }
          return {
            hostId: 'host-00000000000000000001',
            routeGeneration: gen,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
          };
        },
        reserve: async () => { throw new Error('unexpected reserve'); },
        activate: async () => { throw new Error('unexpected activate'); },
        close: async (_db, input) => {
          closed.push(input.routeGeneration);
        },
      },
      audit: () => {},
    });

    await router.handleBrowser(browserA, 'granted-user', start);

    expect(closed).toEqual([51]);
    expect(daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.PREPARE)).toHaveLength(1);
    expect(daemonMessages[0]).toMatchObject({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      routeGeneration: 52,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
    });
    expect(browserMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
    });
  });

  it('aborts legacy reserve/activate path without resurrecting route if revoked during revalidationFailure presence await', async () => {
    let access: ControlledMachineAccessRow | null = validAccess();
    let releasePresence!: () => void;
    const presenceGate = new Promise<void>((resolve) => { releasePresence = resolve; });
    const daemonMessages: Array<Record<string, unknown>> = [];
    const browserMessages: Array<Record<string, unknown>> = [];
    const browserA = {} as WebSocket;
    let activateDone = false;
    let presenceCalls = 0;

    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => 7,
      allocateRouteGeneration: async () => 17,
      iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
      sendDaemon: (message) => {
        daemonMessages.push(message);
        return true;
      },
      sendBrowser: (_socket, message) => {
        browserMessages.push(message);
      },
      resolveAccess: async () => access,
      routeRegistry: {
        reserve: async (_db, input) => ({
          hostId: 'host-00000000000000000001',
          routeGeneration: input.routeGeneration,
          authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
        }),
        activate: async () => {
          activateDone = true;
        },
        close: async () => {},
      },
      audit: () => {},
    });

    const presenceSpy = vi.spyOn(enterpriseHost, 'getPresenceRouteStore').mockReturnValue({
      recordLease: async () => {},
      clearLease: async () => {},
      getRoute: async () => {
        presenceCalls++;
        if (activateDone) {
          await presenceGate;
        }
        return null;
      },
    });

    try {
      const pending = router.handleBrowser(browserA, 'owner-user', start);
      await vi.waitFor(() => expect(activateDone).toBe(true));
      await vi.waitFor(() => expect(presenceCalls).toBeGreaterThanOrEqual(2));
      // Stale snapshot in revalidationFailure stays valid, while revalidateUser removes route from routesBySession.
      access = null;
      await router.revalidateUser('owner-user');
      releasePresence();
      await pending;

      expect(daemonMessages.filter((m) => m.type === REMOTE_DESKTOP_MSG.PREPARE)).toHaveLength(0);
      expect(router.stats().active).toBe(0);
    } finally {
      presenceSpy.mockRestore();
    }
  });

  it('instruments exact SQL query/execute and BEGIN/COMMIT counts on postgresRouteRegistry (legacy base vs fast head)', async () => {
    const runAccountStart = async (mode: 'legacy' | 'fast', withGroupRuntime: boolean) => {
      const stats = {
        begin: 0,
        commit: 0,
        rollback: 0,
        query: 0,
        queryOne: 0,
        execute: 0,
      };
      let router!: RemoteDesktopRouter;
      const wrapTx = (txStats: typeof stats): Database => ({
        query: async () => {
          txStats.query++;
          return [];
        },
        queryOne: async <T>(sql: string): Promise<T | null> => {
          txStats.queryOne++;
          if (sql.includes('FROM machine_group_invalidation_epoch')) {
            return { revision: 11 } as unknown as T;
          }
          if (sql.includes('FROM remote_desktop_host_endpoints')) {
            return { host_id: 'host-bench-1' } as unknown as T;
          }
          if (sql.includes('FROM remote_desktop_management_privacy')) {
            return { admission_open: true, phase: 'idle' } as unknown as T;
          }
          if (sql.includes('COUNT(*)::int AS count')) {
            return { count: 0 } as unknown as T;
          }
          if (sql.includes('SELECT state FROM remote_desktop_host_routes')) {
            return { state: 'admitting' } as unknown as T;
          }
          if (sql.includes('nextval') || sql.includes('route_generation')) {
            return { generation: 77, route_generation: 77 } as unknown as T;
          }
          return null;
        },
        execute: async () => {
          txStats.execute++;
          return { changes: 1 };
        },
        transaction: async <R>(fn: (tx: Database) => Promise<R>): Promise<R> => fn(wrapTx(txStats)),
      } as unknown as Database);

      let metering = false;
      const db: Database = {
        query: async () => {
          if (metering) stats.query++;
          return [];
        },
        queryOne: async <T>(sql: string): Promise<T | null> => {
          if (metering) stats.queryOne++;
          if (sql.includes('FROM machine_group_invalidation_epoch')) {
            return { revision: 11 } as unknown as T;
          }
          if (sql.includes('nextval') || sql.includes('route_generation')) {
            return { generation: 77, route_generation: 77 } as unknown as T;
          }
          return null;
        },
        execute: async () => {
          if (metering) stats.execute++;
          return { changes: 1 };
        },
        transaction: async <R>(fn: (tx: Database) => Promise<R>): Promise<R> => {
          if (metering) stats.begin++;
          try {
            const dummyStats = { begin: 0, commit: 0, rollback: 0, query: 0, queryOne: 0, execute: 0 };
            const result = await fn(wrapTx(metering ? stats : dummyStats));
            if (metering) stats.commit++;
            return result;
          } catch (error) {
            if (metering) stats.rollback++;
            throw error;
          }
        },
      } as unknown as Database;

      let runtime: MachineGroupInvalidationRuntime | null = null;
      if (withGroupRuntime) {
        runtime = new MachineGroupInvalidationRuntime(db, async () => {}, async () => {});
        await runtime.start();
      }

      const registry: RemoteDesktopRouteRegistry = mode === 'fast'
        ? postgresRouteRegistry
        : {
          reserve: postgresRouteRegistry.reserve,
          activate: postgresRouteRegistry.activate,
          close: postgresRouteRegistry.close,
        };

      router = new RemoteDesktopRouter({
        serverId: () => 'controlled-win',
        database: () => db,
        daemonAvailable: () => true,
        daemonSupportsRemoteDesktop: () => true,
        daemonRemoteDesktopCapabilities: () => [],
        featureEnabled: () => true,
        daemonGeneration: () => 7,
        iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
        sendDaemon: () => true,
        sendBrowser: () => {},
        resolveAccess: async () => validAccess(),
        routeRegistry: registry,
        audit: () => {},
      });

      try {
        metering = true;
        await router.handleBrowser({} as WebSocket, 'owner-user', {
          ...start,
          requestId: `request_bench_${mode}_${withGroupRuntime ? 'rt' : 'nort'}_01`,
        });
        metering = false;
        const result = { ...stats };
        router.stopAll();
        return result;
      } finally {
        metering = false;
        await runtime?.stop();
      }
    };

    const legacyNoRt = await runAccountStart('legacy', false);
    const fastNoRt = await runAccountStart('fast', false);
    const legacyWithRt = await runAccountStart('legacy', true);
    const fastWithRt = await runAccountStart('fast', true);

    // Warm-host without group runtime:
    // Legacy: 1 standalone seq queryOne + 2 BEGIN/COMMIT TXs (3+1 queryOne, 2 execute) = 7 SQL, 11 wire ops.
    expect(legacyNoRt).toEqual({
      begin: 2, commit: 2, rollback: 0, query: 0, queryOne: 5, execute: 2,
    });
    // Fast: 1 BEGIN/COMMIT TX (4 queryOne: hostId, lockPrivacy, count, insert RETURNING nextval) = 4 SQL, 6 wire ops.
    expect(fastNoRt).toEqual({
      begin: 1, commit: 1, rollback: 0, query: 0, queryOne: 4, execute: 0,
    });

    // Warm-host WITH MachineGroupInvalidationRuntime active (counts include initial resolveStableAccountAccess's 2 revision checks):
    // Legacy adds 2 more standalone revision checks (after reserve & after activate) -> 9 queryOne + 2 execute + 2 BEGIN/COMMIT.
    expect(legacyWithRt).toEqual({
      begin: 2, commit: 2, rollback: 0, query: 0, queryOne: 9, execute: 2,
    });
    // Fast folds revision check inside its single TX and skips both post-reserve/post-activate refresh checks -> 7 queryOne + 0 execute + 1 BEGIN/COMMIT.
    expect(fastWithRt).toEqual({
      begin: 1, commit: 1, rollback: 0, query: 0, queryOne: 7, execute: 0,
    });
    expect(fastWithRt.begin).toBeLessThan(legacyWithRt.begin);
    expect(fastWithRt.queryOne + fastWithRt.execute).toBeLessThan(legacyWithRt.queryOne + legacyWithRt.execute);
  });

  it('rejects expired participant authorization across async presence, fast admitAccountRoute, and legacy activate using fake clock', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const participantAccess = (): ControlledMachineAccessRow => ({
        ...validAccess(Date.now()),
        ...GRANTED_PARTICIPANT,
        access_expires_at: 1_100,
      });

      // 1. Fast path: participant is valid at t=1000, expires at t=1100, admit finishes at t=1200 -> closes DB row, ZERO PREPARE!
      let closedInFast = 0;
      const fastDaemon: Array<Record<string, unknown>> = [];
      const fastBrowser: Array<Record<string, unknown>> = [];
      const fastRouter = new RemoteDesktopRouter({
        serverId: () => 'controlled-win',
        database: () => ({}) as Database,
        daemonAvailable: () => true,
        daemonSupportsRemoteDesktop: () => true,
        daemonRemoteDesktopCapabilities: () => [],
        featureEnabled: () => true,
        daemonGeneration: () => 7,
        iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
        sendDaemon: (m) => { fastDaemon.push(m); return true; },
        sendBrowser: (_s, m) => { fastBrowser.push(m); },
        resolveAccess: async () => participantAccess(),
        routeRegistry: {
          admitAccountRoute: async () => {
            vi.setSystemTime(1_200);
            return {
              hostId: 'host-exp-1',
              routeGeneration: 81,
              authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
            };
          },
          reserve: async () => { throw new Error('unexpected reserve'); },
          activate: async () => { throw new Error('unexpected activate'); },
          close: async () => { closedInFast++; },
        },
        audit: () => {},
      });

      await fastRouter.handleBrowser({} as WebSocket, 'participant-exp', start);
      expect(closedInFast).toBe(1);
      expect(fastDaemon).toHaveLength(0);
      expect(fastBrowser.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.ERROR,
        error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
      });
      expect(fastRouter.stats().active).toBe(0);

      // 2. Fast path across async presence wait -> advance clock past 1100 during presence -> never calls admitAccountRoute!
      vi.setSystemTime(1_000);
      let fastAdmitCalled = 0;
      const presDaemon: Array<Record<string, unknown>> = [];
      const presBrowser: Array<Record<string, unknown>> = [];
      const presRouter = new RemoteDesktopRouter({
        serverId: () => 'controlled-win',
        database: () => ({}) as Database,
        daemonAvailable: () => true,
        daemonSupportsRemoteDesktop: () => true,
        daemonRemoteDesktopCapabilities: () => [],
        featureEnabled: () => true,
        daemonGeneration: () => 7,
        iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
        sendDaemon: (m) => { presDaemon.push(m); return true; },
        sendBrowser: (_s, m) => { presBrowser.push(m); },
        resolveAccess: async () => participantAccess(),
        routeRegistry: {
          admitAccountRoute: async () => {
            fastAdmitCalled++;
            return { hostId: 'host-exp-2', routeGeneration: 82, authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT } };
          },
          reserve: async () => { throw new Error('unexpected'); },
          activate: async () => { throw new Error('unexpected'); },
          close: async () => {},
        },
        audit: () => {},
      });
      const presSpy = vi.spyOn(enterpriseHost, 'getPresenceRouteStore').mockReturnValue({
        recordLease: async () => {},
        clearLease: async () => {},
        getRoute: async () => {
          vi.setSystemTime(1_200);
          return null;
        },
      });
      try {
        await presRouter.handleBrowser({} as WebSocket, 'participant-exp', start);
        expect(fastAdmitCalled).toBe(0);
        expect(presDaemon).toHaveLength(0);
        expect(presBrowser.at(-1)).toMatchObject({
          type: REMOTE_DESKTOP_MSG.ERROR,
          error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
        });
      } finally {
        presSpy.mockRestore();
      }

      // 3. Legacy reserve/activate path: clock expires during final revalidationFailure presence await -> failRoute(AUTHORITY_REVOKED), ZERO PREPARE!
      vi.setSystemTime(1_000);
      const legacyDaemon: Array<Record<string, unknown>> = [];
      const legacyBrowser: Array<Record<string, unknown>> = [];
      let legacyActivateDone = false;
      const legacyRouter = new RemoteDesktopRouter({
        serverId: () => 'controlled-win',
        database: () => ({}) as Database,
        daemonAvailable: () => true,
        daemonSupportsRemoteDesktop: () => true,
        daemonRemoteDesktopCapabilities: () => [],
        featureEnabled: () => true,
        daemonGeneration: () => 7,
        allocateRouteGeneration: async () => 83,
        iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
        sendDaemon: (m) => { legacyDaemon.push(m); return true; },
        sendBrowser: (_s, m) => { legacyBrowser.push(m); },
        resolveAccess: async () => participantAccess(),
        routeRegistry: {
          reserve: async (_db, i) => ({
            hostId: 'host-exp-3',
            routeGeneration: i.routeGeneration,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
          }),
          activate: async () => { legacyActivateDone = true; },
          close: async () => {},
        },
        audit: () => {},
      });
      const legacyPresSpy = vi.spyOn(enterpriseHost, 'getPresenceRouteStore').mockReturnValue({
        recordLease: async () => {},
        clearLease: async () => {},
        getRoute: async () => {
          if (legacyActivateDone) {
            vi.setSystemTime(1_200);
          }
          return null;
        },
      });
      try {
        await legacyRouter.handleBrowser({} as WebSocket, 'participant-exp', start);
        expect(legacyDaemon.filter((m) => m.type === REMOTE_DESKTOP_MSG.PREPARE)).toHaveLength(0);
        expect(legacyBrowser.at(-1)).toMatchObject({
          type: REMOTE_DESKTOP_MSG.TERMINAL,
          reason: REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED,
        });
        expect(legacyRouter.stats().active).toBe(0);
      } finally {
        legacyPresSpy.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes DB route and rejects fail-closed if controlled-node invalidation runtime stops or loses readiness during admitAccountRoute', async () => {
    const db = {
      query: async () => [],
      queryOne: async <T>(sql: string): Promise<T | null> => {
        if (sql.includes('FROM machine_group_invalidation_epoch')) {
          return { revision: 15 } as unknown as T;
        }
        return null;
      },
      execute: async () => ({ changes: 1 }),
      transaction: async <R>(fn: (tx: Database) => Promise<R>): Promise<R> => fn(db),
    } as unknown as Database;

    const runtime = new MachineGroupInvalidationRuntime(db, async () => {}, async () => {});
    await runtime.start();
    let closedCount = 0;
    const daemonMessages: Array<Record<string, unknown>> = [];
    const browserMessages: Array<Record<string, unknown>> = [];

    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => db,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => 7,
      iceServers: () => ({ iceServers: ['stun:stun.example.test:3478'] }),
      sendDaemon: (m) => { daemonMessages.push(m); return true; },
      sendBrowser: (_s, m) => { browserMessages.push(m); },
      resolveAccess: async () => validAccess(),
      routeRegistry: {
        admitAccountRoute: async () => {
          // Runtime loses readiness/stops while admitAccountRoute awaits PG.
          await runtime.stop();
          return {
            hostId: 'host-rt-1',
            routeGeneration: 91,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
          };
        },
        reserve: async () => { throw new Error('unexpected'); },
        activate: async () => { throw new Error('unexpected'); },
        close: async () => { closedCount++; },
      },
      audit: () => {},
    });

    try {
      await router.handleBrowser({} as WebSocket, 'owner-user', start);
      expect(closedCount).toBe(1);
      expect(daemonMessages).toHaveLength(0);
      expect(browserMessages.at(-1)).toMatchObject({
        type: REMOTE_DESKTOP_MSG.ERROR,
        error: REMOTE_DESKTOP_ERROR.ACCESS_DENIED,
      });
      expect(router.stats().active).toBe(0);
    } finally {
      await runtime.stop();
    }
  });
});

describe('RemoteDesktopRouter async ICE authority, lifecycle events, and live ICE updates', () => {
  it('resolves async ICE authority before admitAccountRoute, passes route context, and emits lifecycle events without duplicates', async () => {
    const iceContexts: Array<{ userId: string; context?: RemoteDesktopIceServerRequestContext }> = [];
    const relayEvents: RemoteDesktopIceRelayLifecycleEvent[] = [];
    const callOrder: string[] = [];
    let currentTime = 50_000;
    const browserA = {} as WebSocket;
    const browserMessages: Array<Record<string, unknown>> = [];
    const daemonMessages: Array<Record<string, unknown>> = [];

    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => 7,
      allocateRouteGeneration: async () => 7,
      now: () => currentTime,
      iceServers: async (userId, context) => {
        callOrder.push('iceServers');
        iceContexts.push({ userId, context });
        return {
          iceServers: [
            'stun:stun.example.test:3478',
            { urls: ['turn:async-relay.example.test:3478?transport=udp'], username: 'u-async', credential: 'c-async' },
          ],
          credentialExpiresAt: currentTime + 1_200_000,
          relayBitrateCapBps: 3_000_000,
        };
      },
      onIceRelayEvent: (event) => {
        relayEvents.push(event);
      },
      sendDaemon: (message) => {
        daemonMessages.push(message);
        return true;
      },
      sendBrowser: (_socket, message) => {
        browserMessages.push(message);
      },
      resolveAccess: async () => validAccess(currentTime),
      routeRegistry: {
        admitAccountRoute: async () => {
          callOrder.push('admitAccountRoute');
          return {
            hostId: 'host-async-1',
            routeGeneration: 7,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
          };
        },
        reserve: async () => { throw new Error('unexpected reserve'); },
        activate: async () => {},
        close: async () => {},
      },
      audit: () => {},
    });

    await router.handleBrowser(browserA, 'owner-user', start);

    // Async ICE resolution MUST complete before admitAccountRoute commits.
    expect(callOrder).toEqual(['iceServers', 'admitAccountRoute']);
    expect(iceContexts).toHaveLength(1);
    expect(iceContexts[0]).toMatchObject({
      userId: 'owner-user',
      context: {
        userId: 'owner-user',
        serverId: 'controlled-win',
        routeMode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      },
    });
    expect(iceContexts[0]?.context?.sessionId).toEqual(expect.any(String));

    const authorized = browserMessages.find((m) => m.type === REMOTE_DESKTOP_MSG.AUTHORIZED);
    expect(authorized).toBeDefined();
    expect(authorized?.iceServers).toEqual([
      'stun:stun.example.test:3478',
      { urls: ['turn:async-relay.example.test:3478?transport=udp'], username: 'u-async', credential: 'c-async' },
    ]);
    expect(relayEvents).toEqual([]);

    const correlation = {
      requestId: authorized!.requestId as string,
      sessionId: authorized!.sessionId as string,
      capability: authorized!.capability as string,
    };

    // Duplicate STATUS with same settled pathKind emits route_connected only once;
    // transitioning direct -> relay emits again for the new pathKind.
    router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...correlation,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      peerConnected: true,
      dataChannelsReady: true,
      mediaStarted: true,
      firstFramePresented: true,
      inputEnabled: true,
    }, 7);
    router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...correlation,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      route: 'direct',
      peerConnected: true,
      dataChannelsReady: true,
      mediaStarted: true,
      firstFramePresented: true,
      inputEnabled: true,
    }, 7);
    router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.STATUS,
      ...correlation,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.RELAYED,
      route: 'relay',
      peerConnected: true,
      dataChannelsReady: true,
      mediaStarted: true,
      firstFramePresented: true,
      inputEnabled: true,
    }, 7);

    // live ICE update sends REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE ONLY to active browser sockets (not daemon)
    // and monotonically tightens expiresAt.
    const daemonCountBeforeUpdate = daemonMessages.length;
    const updatedCount = router.updateRouteIceServers(
      { sessionId: correlation.sessionId },
      {
        iceServers: [{ urls: ['turn:rebalanced.example.test:3478?transport=tcp'], username: 'u2', credential: 'c2' }],
        credentialExpiresAt: currentTime + 600_000,
        relayBitrateCapBps: 1_500_000,
      },
      { restartIce: true },
    );
    expect(updatedCount).toBe(1);
    expect(daemonMessages).toHaveLength(daemonCountBeforeUpdate);
    const liveUpdate = browserMessages.at(-1)!;
      expect(liveUpdate).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
      requestId: correlation.requestId,
      sessionId: correlation.sessionId,
      capability: correlation.capability,
      iceServers: [{ urls: ['turn:rebalanced.example.test:3478?transport=tcp'], username: 'u2', credential: 'c2' }],
      restartIce: true,
      relayBitrateCapBps: 1_500_000,
      expiresAt: currentTime + 540_000,
      serverTime: currentTime,
    });
    // Monotonic non-expansion: longer credentialExpiresAt cannot extend a tightened route deadline.
    expect(router.updateRouteIceServers(
      { sessionId: correlation.sessionId },
      {
        iceServers: [{ urls: ['turn:rebalanced-2.example.test:3478?transport=tcp'], username: 'u3', credential: 'c3' }],
        credentialExpiresAt: currentTime + 900_000,
      },
    )).toBe(1);
    expect(browserMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
      expiresAt: currentTime + 540_000,
    });

    // Duplicate TERMINAL + stop emits route_released AT MOST ONCE.
    router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      ...correlation,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.WORKER_FAILED,
    }, 7);
    router.handleDaemon({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      ...correlation,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.WORKER_FAILED,
    }, 7);
    await router.handleBrowser(browserA, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.STOP,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      ...correlation,
      origin: REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE,
    });

    expect(relayEvents).toEqual([
      {
        kind: 'route_connected',
        userId: 'owner-user',
        serverId: 'controlled-win',
        sessionId: correlation.sessionId,
        pathKind: 'direct',
        routeGeneration: 7,
      },
      {
        kind: 'route_connected',
        userId: 'owner-user',
        serverId: 'controlled-win',
        sessionId: correlation.sessionId,
        pathKind: 'relay',
        routeGeneration: 7,
      },
      {
        kind: 'route_released',
        userId: 'owner-user',
        serverId: 'controlled-win',
        sessionId: correlation.sessionId,
        routeGeneration: 7,
        reason: REMOTE_DESKTOP_TERMINAL_REASON.WORKER_FAILED,
      },
    ]);
  });

  it('aborts async authorization cleanly without calling admitAccountRoute when daemon disconnects mid-await', async () => {
    let available = true;
    let admitted = false;
    let resolveIce!: (value: { iceServers: ['stun:stun.example.test:3478'] }) => void;
    const browserA = {} as WebSocket;
    const browserMessages: Array<Record<string, unknown>> = [];

    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => available,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => 7,
      iceServers: () => new Promise((resolve) => { resolveIce = resolve; }),
      sendDaemon: () => true,
      sendBrowser: (_socket, message) => { browserMessages.push(message); },
      resolveAccess: async () => validAccess(),
      routeRegistry: {
        admitAccountRoute: async () => {
          admitted = true;
          return {
            hostId: 'host-late',
            routeGeneration: 7,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
          };
        },
        reserve: async () => { throw new Error('unexpected reserve'); },
        activate: async () => {},
        close: async () => {},
      },
      audit: () => {},
    });

    const pending = router.handleBrowser(browserA, 'owner-user', start);
    await vi.waitFor(() => expect(resolveIce).toBeDefined());
    available = false;
    resolveIce({ iceServers: ['stun:stun.example.test:3478'] });
    await pending;

    expect(admitted).toBe(false);
    expect(browserMessages.at(-1)).toMatchObject({
      type: REMOTE_DESKTOP_MSG.ERROR,
      error: REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE,
    });
    expect(router.stats().active).toBe(0);
  });

  it('closes committed DB admission cleanly and skips PREPARE when dropSocket runs mid-START or mid-admitAccountRoute', async () => {
    const browserA = {} as WebSocket;
    const browserMessages: Array<Record<string, unknown>> = [];
    const daemonMessages: Array<Record<string, unknown>> = [];
    const registryLog: string[] = [];
    let resolveAdmit!: (value: {
      hostId: string;
      routeGeneration: number;
      authority: { actorSource: typeof REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT };
    }) => void;

    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => 7,
      iceServers: async () => ({ iceServers: ['stun:stun.example.test:3478'] }),
      sendDaemon: (m) => { daemonMessages.push(m); return true; },
      sendBrowser: (_s, m) => { browserMessages.push(m); },
      resolveAccess: async () => validAccess(),
      routeRegistry: {
        admitAccountRoute: async () => new Promise((resolve) => { resolveAdmit = resolve; }),
        reserve: async () => { throw new Error('unexpected reserve'); },
        activate: async () => {},
        close: async (_db, input) => { registryLog.push(`close:${input.routeId}`); },
      },
      audit: () => {},
    });

    const pendingStart = router.handleBrowser(browserA, 'owner-user', { ...start, requestId: 'request_drop_mid_admit_01' });
    await vi.waitFor(() => expect(resolveAdmit).toBeDefined());
    router.dropSocket(browserA);
    resolveAdmit({
      hostId: 'host-drop-1',
      routeGeneration: 7,
      authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
    });
    await pendingStart;

    expect(registryLog).toHaveLength(1);
    expect(daemonMessages).toHaveLength(0);
    expect(browserMessages).toHaveLength(0);
    expect(router.stats().active).toBe(0);

    // Also verify START dropping while awaiting async iceServers never admits or reserves a route.
    let resolveStartIce!: (value: { iceServers: ['stun:stun.example.test:3478'] }) => void;
    let reserveCalls = 0;
    const browserB = {} as WebSocket;
    const fallbackRouter = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => 7,
      iceServers: () => new Promise((resolve) => { resolveStartIce = resolve; }),
      sendDaemon: (m) => { daemonMessages.push(m); return true; },
      sendBrowser: (_s, m) => { browserMessages.push(m); },
      resolveAccess: async () => validAccess(),
      routeRegistry: {
        reserve: async () => {
          reserveCalls++;
          return {
            hostId: 'host-drop-2',
            routeGeneration: 7,
            authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
          };
        },
        activate: async () => {},
        close: async () => {},
      },
      audit: () => {},
    });
    const pendingFallback = fallbackRouter.handleBrowser(browserB, 'owner-user', { ...start, requestId: 'request_drop_mid_ice_01' });
    await vi.waitFor(() => expect(resolveStartIce).toBeDefined());
    fallbackRouter.dropSocket(browserB);
    resolveStartIce({ iceServers: ['stun:stun.example.test:3478'] });
    await pendingFallback;

    expect(reserveCalls).toBe(0);
    expect(daemonMessages).toHaveLength(0);
    expect(fallbackRouter.stats().active).toBe(0);
  });

  it('prevents an earlier slow RESUME from hijacking a route already resumed by a newer socket', async () => {
    const browserA = {} as WebSocket;
    const browserB = {} as WebSocket;
    const browserC = {} as WebSocket;
    const sent = new Map<WebSocket, Array<Record<string, unknown>>>();
    const daemonMessages: Array<Record<string, unknown>> = [];
    const deferredResumeResolves: Array<(value: { iceServers: ['stun:stun.example.test:3478'] }) => void> = [];
    let deferResume = false;

    const router = new RemoteDesktopRouter({
      serverId: () => 'controlled-win',
      database: () => ({}) as Database,
      daemonAvailable: () => true,
      daemonSupportsRemoteDesktop: () => true,
      daemonRemoteDesktopCapabilities: () => [],
      featureEnabled: () => true,
      daemonGeneration: () => 7,
      iceServers: async () => {
        if (deferResume) {
          return new Promise((resolve) => { deferredResumeResolves.push(resolve); });
        }
        return { iceServers: ['stun:stun.example.test:3478'] };
      },
      sendDaemon: (m) => { daemonMessages.push(m); return true; },
      sendBrowser: (s, m) => {
        const list = sent.get(s) ?? [];
        list.push(m);
        sent.set(s, list);
      },
      resolveAccess: async () => validAccess(),
      routeRegistry: {
        admitAccountRoute: async () => ({
          hostId: 'host-resume-1',
          routeGeneration: 7,
          authority: { actorSource: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
        }),
        reserve: async () => { throw new Error('unexpected reserve'); },
        activate: async () => {},
        close: async () => {},
      },
      audit: () => {},
    });

    await router.handleBrowser(browserA, 'owner-user', { ...start, requestId: 'request_resume_race_01' });
    const auth = sent.get(browserA)?.find((m) => m.type === REMOTE_DESKTOP_MSG.AUTHORIZED)!;
    router.dropSocket(browserA);

    deferResume = true;
    const resumeMsg = {
      type: REMOTE_DESKTOP_MSG.RESUME,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId: auth.requestId as string,
      sessionId: auth.sessionId as string,
      capability: auth.capability as string,
    };
    const staleResumePromise = router.handleBrowser(browserB, 'owner-user', resumeMsg);
    await vi.waitFor(() => expect(deferredResumeResolves).toHaveLength(1));

    const winnerResumePromise = router.handleBrowser(browserC, 'owner-user', resumeMsg);
    await vi.waitFor(() => expect(deferredResumeResolves).toHaveLength(2));

    // Winner (browserC) settles FIRST; stale browserB settles AFTERWARD.
    deferredResumeResolves[1]!({ iceServers: ['stun:stun.example.test:3478'] });
    await winnerResumePromise;
    deferredResumeResolves[0]!({ iceServers: ['stun:stun.example.test:3478'] });
    await staleResumePromise;

    expect(sent.get(browserC)?.filter((m) => m.type === REMOTE_DESKTOP_MSG.RESUMED)).toHaveLength(1);
    expect(sent.get(browserB)?.filter((m) => m.type === REMOTE_DESKTOP_MSG.RESUMED) ?? []).toHaveLength(0);

    // Dropping stale browserB MUST NOT detach active winner browserC, and winner still owns signaling.
    const daemonBeforeDropB = daemonMessages.length;
    router.dropSocket(browserB);
    expect(daemonMessages).toHaveLength(daemonBeforeDropB);
    expect(await router.handleBrowser(browserC, 'owner-user', {
      type: REMOTE_DESKTOP_MSG.OFFER,
      requestId: auth.requestId as string,
      sessionId: auth.sessionId as string,
      capability: auth.capability as string,
      sdp: 'v=0\r\na=ice-ufrag:resume',
    })).toBe(true);
    expect(daemonMessages.at(-1)?.type).toBe(REMOTE_DESKTOP_MSG.OFFER);
  });
});
