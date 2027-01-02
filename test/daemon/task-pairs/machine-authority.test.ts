import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextNamespace } from '../../../shared/context-types.js';
import type { SessionRecord } from '../../../src/store/session-store.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../../shared/memory-mcp-contracts.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../../shared/memory-mcp-contracts.js';
import { OWNER_MACHINE_AUTHORITY_FIELD, SHARED_MACHINE_ACTIVITY_KIND, SHARED_MACHINE_AUTHORITY_FIELD } from '../../../shared/shared-machine-authority.js';
import { TASK_PAIR_DECISION_MSG } from '../../../shared/task-pair-decision.js';
import type { McpRuntimeCaller } from '../../../src/daemon/memory-mcp-caller.js';
import type { AgentProvider } from '../../../src/agent/provider.js';

const mocks = vi.hoisted(() => ({
  sessions: new Map<string, SessionRecord>(),
  runtimes: new Map<string, any>(),
  processSend: vi.fn(async (_name: string, _text: string, options?: { onTyped?: () => void }) => {
    options?.onTyped?.();
    return 'sent';
  }),
  timelineEvents: [] as Array<{ sessionId: string; type: string; payload: Record<string, unknown> }>,
}));

vi.mock('../../../src/daemon/command-handler.js', () => ({
  clearTransportConversation: vi.fn(),
  handoffSessionConversation: vi.fn(async () => undefined),
  supportsTransportClear: () => true,
  supportsProcessClear: () => false,
  switchSessionModelNow: vi.fn(),
  sendProcessSessionMessageForAutomation: mocks.processSend,
  stopSessionNow: vi.fn(() => true),
}));

vi.mock('../../../src/store/session-store.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSession: (name: string) => mocks.sessions.get(name),
  listSessions: () => [...mocks.sessions.values()],
  loadStore: async () => undefined,
}));

vi.mock('../../../src/agent/session-manager.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getTransportRuntime: (name: string) => mocks.runtimes.get(name),
  drainTransportResendQueueForDispatch: async (name: string) => {
    const rt = mocks.runtimes.get(name);
    if (!rt?.providerSessionId) return;
    const { drainResend } = await import('../../../src/daemon/transport-resend-queue.js');
    const { deliverTransportResendEntry } = await import('../../../src/agent/transport-resend-delivery.js');
    await drainResend(
      name,
      async (entry, ownership) => deliverTransportResendEntry(rt, entry, ownership),
      undefined,
      undefined,
      undefined,
      rt.recipientIdentity ?? null,
    );
  },
}));

vi.mock('../../../src/daemon/timeline-emitter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/daemon/timeline-emitter.js')>();
  return {
    ...actual,
    timelineEmitter: {
      ...actual.timelineEmitter,
      epoch: actual.timelineEmitter.epoch,
      emit: (sessionId: string, type: string, payload: Record<string, unknown>, opts?: unknown) => {
        mocks.timelineEvents.push({ sessionId, type, payload });
        return actual.timelineEmitter.emit(sessionId, type, payload, opts as never);
      },
      on: actual.timelineEmitter.on.bind(actual.timelineEmitter),
    },
  };
});

// session-dispatch first: it and session-manager import each other, and the mocked session-manager must be what both bind to.
await import('../../../src/daemon/session-dispatch.js');
const { TaskPairStore, getTaskPairStore, setTaskPairStoreForTests } = await import('../../../src/daemon/task-pairs/store.js');
const { taskPairService, captureTaskPairCallerAuthority } = await import('../../../src/daemon/task-pairs/service.js');
const { sendTaskPairMessage, setTaskPairDeliveryDepsForTests } = await import('../../../src/daemon/task-pairs/delivery.js');
const { createMemoryMcpToolHandlers } = await import('../../../src/daemon/memory-mcp-tools.js');
const { taskPairDecisionApi } = await import('../../../src/daemon/task-pairs/decision-api.js');
const { taskPairDecisionRevision } = await import('../../../src/daemon/task-pairs/decision-context.js');
const { clearResend, getResendEntries } = await import('../../../src/daemon/transport-resend-queue.js');
const { TransportSessionRuntime } = await import('../../../src/agent/transport-session-runtime.js');
const { clearProcessSharedMachineAuthoritiesForTests, readProcessSharedMachineAuthority } =
  await import('../../../src/daemon/shared-machine-authority-context.js');

const PROJECT = 'auth-proj';
const BRAIN = 'deck_auth_brain';
const EXEC = 'deck_sub_auth_exec';
const AUDIT = 'deck_sub_auth_aud';

function sessionRecord(name: string, role: SessionRecord['role'], patch: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name,
    projectName: PROJECT,
    projectDir: '/tmp/auth-proj',
    role,
    agentType: 'codex-sdk',
    runtimeType: 'transport',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 2,
    sessionInstanceId: `inst-${name}`,
    runtimeEpoch: `epoch-${name}`,
    ...patch,
  } as SessionRecord;
}

interface CapturedSend {
  target: string;
  mode: 'send' | 'append';
  text: string;
  metadata: Record<string, unknown>;
}

function makeMockTransportRuntime(
  sessionName: string,
  captured: CapturedSend[],
  options: {
    ownerAuthority?: string | null;
    participantActors?: string[];
    participantAuthority?: string | null;
  } = {},
) {
  const actors = options.participantActors ?? [];
  const runtime: any = {
    providerSessionId: `prov-${sessionName}`,
    recipientIdentity: { sessionInstanceId: `inst-${sessionName}`, runtimeEpoch: `epoch-${sessionName}` },
    pendingEntries: [] as Array<{ clientMessageId: string }>,
    pendingCount: 0,
    pendingVersion: 0,
    sending: false,
    requiresSharedMachineAuthority: () => actors.length > 0,
    activeTurnParticipantUserIds: () => actors,
    getActiveSharedMachineAuthority: () => (actors.length > 0 ? (options.participantAuthority ?? null) : null),
    getActiveOwnerMachineAuthority: () => (actors.length === 0 ? (options.ownerAuthority ?? null) : null),
    activeDispatchEntries: actors.map((actorUserId) => ({ sharedActor: { actorUserId, effectiveActorRole: 'participant' } })),
    send: vi.fn((text: string, clientMessageId?: string, _supervision?: unknown, _origin?: unknown, metadata?: Record<string, unknown>) => {
      captured.push({ target: sessionName, mode: 'send', text, metadata: metadata ?? {} });
      return 'sent';
    }),
    appendExternalMessageToActiveTurn: vi.fn(async (text: string, clientMessageId?: string, _supervision?: unknown, _origin?: unknown, metadata?: Record<string, unknown>) => {
      captured.push({ target: sessionName, mode: 'append', text, metadata: metadata ?? {} });
      return 'appended';
    }),
    setPendingResend: () => undefined,
  };
  return runtime;
}

function callerOf(over: Partial<McpRuntimeCaller> = {}): McpRuntimeCaller {
  return {
    userId: 'owner-1',
    namespace: { scope: 'user_private', userId: 'owner-1', projectId: PROJECT } as ContextNamespace,
    sessionName: BRAIN,
    projectName: PROJECT,
    projectRoot: '/tmp/auth-proj',
    serverId: 'srv-1',
    providerId: null,
    transport: 'in_process',
    ...over,
  };
}

describe('task-pairs machine authority capture, private persistence, and delivery propagation', () => {
  let capturedSends: CapturedSend[];
  let tempDirs: string[];

  beforeEach(() => {
    capturedSends = [];
    tempDirs = [];
    mocks.sessions.clear();
    mocks.runtimes.clear();
    mocks.processSend.mockClear();
    mocks.timelineEvents.length = 0;
    for (const name of [BRAIN, EXEC, AUDIT]) clearResend(name, 'test_setup');
    clearProcessSharedMachineAuthoritiesForTests();
    setTaskPairDeliveryDepsForTests(undefined);
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
  });

  afterEach(async () => {
    await taskPairService.waitForIdle();
    for (const name of [BRAIN, EXEC, AUDIT]) clearResend(name, 'test_cleanup');
    setTaskPairDeliveryDepsForTests(undefined);
    setTaskPairStoreForTests(undefined);
    clearProcessSharedMachineAuthoritiesForTests();
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('captures ownerMachineAuthority in RAM without persisting owner JWTs to SQLite disk, scrubs legacy owner rows, and never leaks JWT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-auth-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'pairs.sqlite');
    setTaskPairStoreForTests(new TaskPairStore(dbPath));

    const ownerJwt = 'eyJ.owner.secret.jwt.token';
    mocks.sessions.set(BRAIN, sessionRecord(BRAIN, 'brain'));
    mocks.sessions.set(EXEC, sessionRecord(EXEC, 'w1'));
    mocks.sessions.set(AUDIT, sessionRecord(AUDIT, 'w2'));
    mocks.runtimes.set(BRAIN, makeMockTransportRuntime(BRAIN, capturedSends, { ownerAuthority: ownerJwt }));
    mocks.runtimes.set(EXEC, makeMockTransportRuntime(EXEC, capturedSends));
    mocks.runtimes.set(AUDIT, makeMockTransportRuntime(AUDIT, capturedSends));

    const handlers = createMemoryMcpToolHandlers(callerOf(), {
      sendDeps: { listSessions: () => [...mocks.sessions.values()] },
    });

    const created = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]!({
      taskId: 'tsk_owner_1',
      title: 'Verify owner authority propagation',
      brief: '- [ ][ ] 1. Test item',
      executor: EXEC,
      auditor: AUDIT,
    }) as Record<string, unknown>;
    expect(created.status).toBe('ok');

    // Executor and auditor initial briefs carry ownerMachineAuthority and no sharedActor.
    const execBrief = capturedSends.find((s) => s.target === EXEC);
    const audBrief = capturedSends.find((s) => s.target === AUDIT);
    expect(execBrief?.metadata.ownerMachineAuthority).toBe(ownerJwt);
    expect(execBrief?.metadata.sharedActor).toBeUndefined();
    expect(audBrief?.metadata.ownerMachineAuthority).toBe(ownerJwt);
    expect(audBrief?.metadata.sharedActor).toBeUndefined();

    // Same daemon lifetime in RAM: all Brain notices carry ownerMachineAuthority.
    capturedSends.length = 0;
    await sendTaskPairMessage(BRAIN, 'tsk_owner_1', 'brain-needs_input', 'Needs Brain ruling');
    taskPairService.recordDecision({
      project: PROJECT,
      taskId: 'tsk_owner_1',
      round: 1,
      kind: 'decision',
      conclusion: 'Approved',
      summary: 'Proceed',
      author: 'human',
      idempotencyKey: 'dec-1',
    });
    await taskPairService.waitForIdle();
    await sendTaskPairMessage(BRAIN, 'tsk_owner_1', 'brain-line-pass-done', 'PASS ready');
    await sendTaskPairMessage(
      BRAIN,
      '__aggregate__',
      'brain-heartbeat',
      '1 open pair',
      undefined,
      [{ project: PROJECT, taskId: 'tsk_owner_1', epoch: 0 }],
    );

    const brainDeliveries = capturedSends.filter((s) => s.target === BRAIN);
    expect(brainDeliveries).toHaveLength(4);
    for (const msg of brainDeliveries) {
      expect(msg.metadata.ownerMachineAuthority).toBe(ownerJwt);
      expect(msg.metadata.sharedActor).toBeUndefined();
    }

    // Verify SQLite on disk stores ZERO JWTs (both owner AND participant rows keep authority=NULL).
    const inspectDb = new DatabaseSync(dbPath);
    const ownerRowsBeforeRestart = inspectDb.prepare('SELECT kind, authority FROM task_pair_private_authority').all() as Array<{ kind: string; authority: string | null }>;
    expect(ownerRowsBeforeRestart.filter((r) => r.kind === 'owner')).toEqual([]);
    expect(JSON.stringify(ownerRowsBeforeRestart)).not.toContain(ownerJwt);
    inspectDb.close();

    // Verify participant authority JWT is also RAM-only while participant provenance survives restart and fails closed.
    const { readFileSync } = await import('node:fs');
    const partSentinel = 'SENTINEL_PAIR_PARTICIPANT_JWT_DO_NOT_PERSIST';
    const ownerSentinel = 'SENTINEL_PAIR_OWNER_JWT_DO_NOT_PERSIST';
    const partStore = getTaskPairStore();
    partStore.recordPrivateAuthority(PROJECT, 'tsk_part_ram_only', {
      kind: 'participant',
      actorUserId: 'part-ram-1',
      authority: partSentinel,
    });
    expect(partStore.getPrivateAuthority(PROJECT, 'tsk_part_ram_only')).toMatchObject({
      kind: 'participant',
      actorUserId: 'part-ram-1',
      authority: partSentinel,
    });
    // Force a legacy pre-patch SQLite DB + WAL with both owner & participant sentinel JWTs (including freed page/WAL bytes).
    partStore.close();
    const legacyWriter = new DatabaseSync(dbPath);
    legacyWriter.exec('PRAGMA journal_mode = WAL; PRAGMA secure_delete = OFF;');
    legacyWriter.prepare('DELETE FROM task_pair_meta WHERE key = ?').run('private_authority_ram_only_scrub_v1');
    legacyWriter.prepare('INSERT OR REPLACE INTO task_pair_private_authority (project, task_id, kind, actor_user_id, authority, updated_at) VALUES (?, ?, ?, NULL, ?, ?)')
      .run(PROJECT, 'tsk_legacy_owner', 'owner', ownerSentinel, 1);
    legacyWriter.prepare('INSERT OR REPLACE INTO task_pair_private_authority (project, task_id, kind, actor_user_id, authority, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(PROJECT, 'tsk_legacy_part', 'participant', 'legacy-actor', 'SENTINEL_LEGACY_PART_ON_DISK', 1);
    legacyWriter.close();

    // Simulate daemon restart: reopen TaskPairStore from disk.
    const reloaded = new TaskPairStore(dbPath);
    setTaskPairStoreForTests(reloaded);
    expect(reloaded.getPrivateAuthority(PROJECT, 'tsk_owner_1')).toBeUndefined();
    // Participant pair retains actorUserId & kind='participant', drops JWT (authority=null), and cannot upgrade to owner.
    expect(reloaded.getPrivateAuthority(PROJECT, 'tsk_part_ram_only')).toMatchObject({
      kind: 'participant',
      actorUserId: 'part-ram-1',
      authority: null,
    });
    expect(reloaded.getPrivateAuthority(PROJECT, 'tsk_legacy_part')).toMatchObject({
      kind: 'participant',
      actorUserId: 'legacy-actor',
      authority: null,
    });
    reloaded.recordPrivateAuthority(PROJECT, 'tsk_part_ram_only', { kind: 'owner', authority: 'upgrade-denied' });
    expect(reloaded.getPrivateAuthority(PROJECT, 'tsk_part_ram_only')?.kind).toBe('participant');

    const checkScrubbed = new DatabaseSync(dbPath);
    const remainingOwnerRows = checkScrubbed.prepare("SELECT * FROM task_pair_private_authority WHERE kind != 'participant'").all();
    const nonNullAuthorities = checkScrubbed.prepare('SELECT * FROM task_pair_private_authority WHERE authority IS NOT NULL').all();
    checkScrubbed.close();
    expect(remainingOwnerRows).toEqual([]);
    expect(nonNullAuthorities).toEqual([]);

    // Verify raw main SQLite file AND -wal file contain ZERO plaintext JWT bytes after VACUUM + checkpoint.
    const mainBytes = readFileSync(dbPath, 'utf8');
    expect(mainBytes).not.toContain(partSentinel);
    expect(mainBytes).not.toContain(ownerSentinel);
    expect(mainBytes).not.toContain('SENTINEL_LEGACY_PART_ON_DISK');
    const walPath = `${dbPath}-wal`;
    try {
      const walBytes = readFileSync(walPath, 'utf8');
      expect(walBytes).not.toContain(partSentinel);
      expect(walBytes).not.toContain(ownerSentinel);
      expect(walBytes).not.toContain('SENTINEL_LEGACY_PART_ON_DISK');
    } catch {
      // Truncated/absent WAL file is equally clean.
    }

    // Zero JWT leakage across store state, events, MCP projections, and timeline payloads.
    const pairGet = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_GET]!({ taskId: 'tsk_owner_1' });
    const pairList = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_LIST]!({});
    const taskGet = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET]!({ taskId: 'tsk_owner_1' });
    const storedPair = getTaskPairStore().getPair(PROJECT, 'tsk_owner_1');
    const events = getTaskPairStore().listEvents(PROJECT, 'tsk_owner_1', 50);

    for (const payload of [pairGet, pairList, taskGet, storedPair, events, mocks.timelineEvents]) {
      expect(JSON.stringify(payload)).not.toContain(ownerJwt);
    }
  });

  it('appending an owner-authorized pair nudge into Brain running turn preserves TransportSessionRuntime.getActiveOwnerMachineAuthority()', async () => {
    const ownerJwt = 'eyJ.owner.live.turn.jwt';
    const provider: AgentProvider = {
      id: 'fake',
      capabilities: {
        streaming: false,
        persistentSession: true,
        supportsAppendToActiveTurn: true,
        activeDelegationNotification: 'native',
        supportsTurnCancel: false,
        supportsStructuredMessages: false,
      } as any,
      createSession: async () => 'prov-session',
      send: async () => undefined,
      sendWithExternalAppend: async () => 'sent',
      appendToActiveTurn: async () => true,
      notifyActiveDelegation: async () => 'delivered',
      endSession: async () => undefined,
      killSession: async () => undefined,
      onDelta: () => () => undefined,
      onComplete: () => () => undefined,
      onError: () => () => undefined,
    } as any;

    const runtime = new TransportSessionRuntime(provider, BRAIN, {
      sessionInstanceId: `inst-${BRAIN}`,
      runtimeEpoch: `epoch-${BRAIN}`,
    });
    // Simulate active owner turn on Brain (active dispatch entry + turn state)
    (runtime as any)._status = 'streaming';
    (runtime as any)._sending = true;
    (runtime as any)._activeDispatchProviderAccepted = true;
    (runtime as any)._providerSessionId = 'prov-session';
    (runtime as any)._activeTurn = { resolve: () => undefined, reject: () => undefined };
    (runtime as any)._activeDispatchId = 'dispatch-owner-1';
    (runtime as any)._activeDispatchEntries = [{
      clientMessageId: 'owner-msg-1',
      text: 'Do owner work',
      ownerMachineAuthority: ownerJwt,
    }];

    mocks.sessions.set(BRAIN, sessionRecord(BRAIN, 'brain'));
    mocks.runtimes.set(BRAIN, runtime);

    expect(runtime.getActiveOwnerMachineAuthority()).toBe(ownerJwt);

    const store = getTaskPairStore();
    store.savePair(PROJECT, {
      taskId: 'tsk_live_owner',
      title: 'Live turn pair',
      brain: BRAIN,
      executor: EXEC,
      auditor: AUDIT,
      status: 'working',
      round: 1,
      flags: [],
      flagSides: {},
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      resourceClaims: [],
      createdAt: 10,
      updatedAt: 10,
    });
    store.recordPrivateAuthority(PROJECT, 'tsk_live_owner', { kind: 'owner', authority: ownerJwt });

    const delivery = await sendTaskPairMessage(BRAIN, 'tsk_live_owner', 'brain-needs_input', 'Worker finished step');
    expect(delivery).toBe('queued');
    // Delivery from owner-authorized pair carries ownerMachineAuthority (either queued or flushed into _appendedTurnOrigins),
    // never poisoning Brain's active owner turn!
    expect(runtime.getActiveOwnerMachineAuthority()).toBe(ownerJwt);
    const queuedForTurn = runtime.pendingEntriesForResend.find((entry: { clientMessageId?: string }) =>
      entry.clientMessageId?.includes('tsk_live_owner:brain-needs_input'),
    );
    const appendedOrigins = ((runtime as any)._appendedTurnOrigins?.entries ?? []) as Array<{ ownerMachineAuthority?: string }>;
    expect(
      queuedForTurn?.ownerMachineAuthority === ownerJwt
      || (appendedOrigins.length > 0 && appendedOrigins.every((entry) => entry.ownerMachineAuthority === ownerJwt)),
    ).toBe(true);

    // Direct append with ownerMachineAuthority also preserves getActiveOwnerMachineAuthority().
    await runtime.appendExternalMessageToActiveTurn('Worker follow-up', 'direct-owner-append', undefined, undefined, {
      ownerMachineAuthority: ownerJwt,
    });
    expect(runtime.getActiveOwnerMachineAuthority()).toBe(ownerJwt);

    // Contrast: an unstamped pre-upgrade pair natively appends without ownerMachineAuthority and fails closed to null.
    store.savePair(PROJECT, {
      taskId: 'tsk_legacy_unstamped',
      title: 'Legacy unstamped pair',
      brain: BRAIN,
      executor: EXEC,
      auditor: AUDIT,
      status: 'working',
      round: 1,
      flags: [],
      flagSides: {},
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      resourceClaims: [],
      createdAt: 11,
      updatedAt: 11,
    });
    await sendTaskPairMessage(BRAIN, 'tsk_legacy_unstamped', 'brain-needs_input', 'Legacy unstamped nudge');
    expect(runtime.getActiveOwnerMachineAuthority()).toBeNull();

    await runtime.kill();
  });

  it('binds process sessions safely without breaking non-participant owner or fail-closed participant delivery', async () => {
    const ownerJwt = 'eyJ.proc.owner.jwt';
    const partJwt = 'eyJ.proc.part.jwt';
    const procExec = sessionRecord(EXEC, 'w1', { runtimeType: 'process', agentType: 'claude-code', state: 'running' });
    mocks.sessions.set(BRAIN, sessionRecord(BRAIN, 'brain'));
    mocks.sessions.set(EXEC, procExec);

    const store = getTaskPairStore();
    store.savePair(PROJECT, {
      taskId: 'tsk_proc_owner',
      title: 'Process owner',
      brain: BRAIN,
      executor: EXEC,
      auditor: 'none',
      status: 'working',
      round: 1,
      flags: [],
      flagSides: {},
      blocking: [],
      previousAuditors: [],
      capCounts: {},
      resourceClaims: [],
      createdAt: 1,
      updatedAt: 1,
    });
    store.recordPrivateAuthority(PROJECT, 'tsk_proc_owner', { kind: 'owner', authority: ownerJwt });
    await sendTaskPairMessage(EXEC, 'tsk_proc_owner', 'pair-brief', 'Run check');
    expect(readProcessSharedMachineAuthority(EXEC, { sessionInstanceId: procExec.sessionInstanceId!, runtimeEpoch: procExec.runtimeEpoch! }))
      .toEqual({ required: false, actorKind: 'owner', authority: ownerJwt });

    clearProcessSharedMachineAuthoritiesForTests();
    store.savePair(PROJECT, {
      taskId: 'tsk_proc_part',
      title: 'Process participant',
      brain: BRAIN,
      executor: EXEC,
      auditor: 'none',
      status: 'working',
      round: 1,
      flags: [],
      flagSides: {},
      blocking: [],
      previousAuditors: [],
      capCounts: {},
      resourceClaims: [],
      createdAt: 2,
      updatedAt: 2,
    });
    store.recordPrivateAuthority(PROJECT, 'tsk_proc_part', { kind: 'participant', actorUserId: 'part-1', authority: partJwt });
    await sendTaskPairMessage(EXEC, 'tsk_proc_part', 'pair-brief', 'Run restricted check');
    // Participant pair uses deliveryMode='queue' (never auto-stops running process) and binds participant authority
    expect(mocks.processSend).toHaveBeenLastCalledWith(
      EXEC,
      'Run restricted check',
      expect.objectContaining({ deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE }),
    );
    expect(readProcessSharedMachineAuthority(EXEC, { sessionInstanceId: procExec.sessionInstanceId!, runtimeEpoch: procExec.runtimeEpoch! }))
      .toEqual({ required: true, authority: partJwt });
  });

  it('keeps participant pairs fail-closed, queues their deliveries, prevents upgrade to owner, and isolates aggregate notices', async () => {
    const partJwt = 'eyJ.participant.secret.jwt';
    const ownerJwt = 'eyJ.owner.should.never.upgrade';

    mocks.sessions.set(BRAIN, sessionRecord(BRAIN, 'brain'));
    mocks.sessions.set(EXEC, sessionRecord(EXEC, 'w1'));
    mocks.sessions.set(AUDIT, sessionRecord(AUDIT, 'w2'));
    mocks.runtimes.set(BRAIN, makeMockTransportRuntime(BRAIN, capturedSends, {
      participantActors: ['participant-u1'],
      participantAuthority: partJwt,
    }));
    mocks.runtimes.set(EXEC, makeMockTransportRuntime(EXEC, capturedSends));
    mocks.runtimes.set(AUDIT, makeMockTransportRuntime(AUDIT, capturedSends));

    const handlers = createMemoryMcpToolHandlers(callerOf(), {
      sendDeps: { listSessions: () => [...mocks.sessions.values()] },
    });

    const created = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]!({
      taskId: 'tsk_part_1',
      title: 'Participant pair',
      brief: '- [ ][ ] 1. Restricted work',
      executor: EXEC,
      auditor: AUDIT,
    }) as Record<string, unknown>;
    expect(created.status).toBe('ok');

    // Deliveries go through send (never append because deliveryMode='queue'), carry sharedActor + sharedMachineAuthority, and NO ownerMachineAuthority.
    const execSend = capturedSends.find((s) => s.target === EXEC);
    expect(execSend?.mode).toBe('send');
    expect(execSend?.metadata.ownerMachineAuthority).toBeUndefined();
    expect(execSend?.metadata.sharedMachineAuthority).toBe(partJwt);
    expect(execSend?.metadata.sharedActor).toMatchObject({ effectiveActorRole: 'participant', actorUserId: 'participant-u1' });

    // Switch Brain live runtime to an owner turn and invoke lifecycle updates — participant pair MUST NEVER upgrade to owner.
    mocks.runtimes.set(BRAIN, makeMockTransportRuntime(BRAIN, capturedSends, { ownerAuthority: ownerJwt }));
    await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE]!({ taskId: 'tsk_part_1', markdown: '- [ ][ ] 1. Updated by owner' });
    await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE]!({ taskId: 'tsk_part_1', mode: 'manual' });
    await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_RESUME]!({ taskId: 'tsk_part_1' });

    capturedSends.length = 0;
    await sendTaskPairMessage(EXEC, 'tsk_part_1', 'nudge-executor', 'Resumed ping');
    const nudgeSend = capturedSends.find((s) => s.target === EXEC);
    expect(nudgeSend?.mode).toBe('send');
    expect(nudgeSend?.metadata.ownerMachineAuthority).toBeUndefined();
    expect(nudgeSend?.metadata.sharedMachineAuthority).toBe(partJwt);
    expect(nudgeSend?.metadata.sharedActor).toMatchObject({ effectiveActorRole: 'participant', actorUserId: 'participant-u1' });

    // Verify ambiguous/null participant authority fails closed (no sharedMachineAuthority, still queued + sharedActor).
    getTaskPairStore().savePair(PROJECT, {
      taskId: 'tsk_part_null',
      title: 'Ambiguous participant pair',
      brain: BRAIN,
      executor: EXEC,
      auditor: 'none',
      status: 'working',
      round: 1,
      flags: [],
      flagSides: {},
      blocking: [],
      previousAuditors: [],
      capCounts: {},
      resourceClaims: [],
      createdAt: 15,
      updatedAt: 15,
    });
    getTaskPairStore().recordPrivateAuthority(PROJECT, 'tsk_part_null', {
      kind: 'participant',
      actorUserId: 'participant',
      authority: null,
    });
    capturedSends.length = 0;
    await sendTaskPairMessage(EXEC, 'tsk_part_null', 'nudge-executor', 'Ambiguous ping');
    expect(capturedSends[0]?.mode).toBe('send');
    expect(capturedSends[0]?.metadata.ownerMachineAuthority).toBeUndefined();
    expect(capturedSends[0]?.metadata.sharedMachineAuthority).toBeUndefined();
    expect(capturedSends[0]?.metadata.sharedActor).toMatchObject({ effectiveActorRole: 'participant', actorUserId: 'participant' });

    // Aggregate Brain notices: mixed owner + participant fails closed with ambiguous participant & queued delivery!
    getTaskPairStore().savePair(PROJECT, {
      taskId: 'tsk_owner_mix',
      title: 'Owner mix pair',
      brain: BRAIN,
      executor: 'deck_sub_other',
      auditor: 'none',
      status: 'working',
      round: 1,
      flags: [],
      flagSides: {},
      blocking: [],
      previousAuditors: [],
      capCounts: {},
      resourceClaims: [],
      createdAt: 20,
      updatedAt: 20,
    });
    getTaskPairStore().recordPrivateAuthority(PROJECT, 'tsk_owner_mix', { kind: 'owner', authority: ownerJwt, updatedAt: 500 });

    capturedSends.length = 0;
    const part1Epoch = getTaskPairStore().getPair(PROJECT, 'tsk_part_1')?.state.scheduling?.epoch ?? 0;
    await sendTaskPairMessage(
      BRAIN,
      '__aggregate__',
      'brain-heartbeat',
      'mixed digest',
      undefined,
      [
        { project: PROJECT, taskId: 'tsk_owner_mix', epoch: 0 },
        { project: PROJECT, taskId: 'tsk_part_1', epoch: part1Epoch },
      ],
    );
    expect(capturedSends[0]?.mode).toBe('send');
    expect(capturedSends[0]?.metadata.ownerMachineAuthority).toBeUndefined();
    expect(capturedSends[0]?.metadata.sharedMachineAuthority).toBeUndefined();
    expect(capturedSends[0]?.metadata.sharedActor).toMatchObject({ effectiveActorRole: 'participant', actorUserId: 'participant' });

    // Never expose JWTs in Brain / worker projections or timeline events.
    expect(JSON.stringify(mocks.timelineEvents)).not.toContain(partJwt);
    expect(JSON.stringify(mocks.timelineEvents)).not.toContain(ownerJwt);
  });

  it('captures stamped WS human feedback safely (participant stays participant even if owner field injected) and migrates/prunes legacy sqlite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-legacy-mig-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'legacy-pairs.sqlite');

    // Create a pre-migration DB without task_pair_private_authority
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE task_pairs (
        project TEXT NOT NULL,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL,
        brain TEXT NOT NULL,
        executor TEXT,
        auditor TEXT,
        queue_order INTEGER NOT NULL DEFAULT 0,
        legacy_task_id TEXT,
        state_json TEXT NOT NULL,
        liveness_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project, task_id)
      );
    `);
    const oldState = {
      taskId: 'tsk_old_done',
      title: 'Old terminal pair',
      brain: BRAIN,
      executor: EXEC,
      auditor: 'none',
      status: 'done',
      round: 1,
      flags: [],
      flagSides: {},
      blocking: [],
      previousAuditors: [],
      capCounts: {},
      resourceClaims: [],
      createdAt: 1,
      updatedAt: 1,
    };
    rawDb.prepare(`INSERT INTO task_pairs VALUES (?, ?, 'done', ?, ?, 'none', 1, NULL, ?, ?, 1)`).run(
      PROJECT, 'tsk_old_done', BRAIN, EXEC, JSON.stringify(oldState), JSON.stringify({
        silenceExecutor: 0, silenceAuditor: 0, progressExecutorAt: 1, progressAuditorAt: 1, lastTickAt: 1, notified: [],
      }),
    );
    rawDb.close();

    // Opening TaskPairStore migrates cleanly, keeps old pair, and allows unstamped delivery without crashing.
    const migrated = new TaskPairStore(dbPath);
    setTaskPairStoreForTests(migrated);
    expect(migrated.getPair(PROJECT, 'tsk_old_done')).toBeDefined();

    mocks.sessions.set(BRAIN, sessionRecord(BRAIN, 'brain'));
    mocks.runtimes.set(BRAIN, makeMockTransportRuntime(BRAIN, capturedSends));
    await expect(sendTaskPairMessage(BRAIN, 'tsk_old_done', 'brain-workspace-kept', 'Legacy kept')).resolves.toBe('queued');
    expect(capturedSends[0]?.metadata.ownerMachineAuthority).toBeUndefined();

    // Stamped WS feedback: participant stamp overrides any spurious ownerMachineAuthority field.
    const feedbackPair = {
      ...oldState,
      taskId: 'tsk_feedback',
      status: 'working' as const,
      flags: ['needs_input' as const],
      blockedNote: 'Clarify?',
    };
    migrated.savePair(PROJECT, feedbackPair);
    taskPairService.recordDecision({
      project: PROJECT,
      taskId: 'tsk_feedback',
      round: 1,
      kind: 'request',
      conclusion: 'Ask',
      summary: 'Need ruling',
      question: 'Proceed?',
      author: EXEC,
      idempotencyKey: 'req-fb-1',
    });
    await taskPairService.waitForIdle();
    capturedSends.length = 0;

    taskPairDecisionApi(
      { projectName: PROJECT, coordinatorSessionName: BRAIN },
      {
        type: TASK_PAIR_DECISION_MSG.FEEDBACK,
        taskId: 'tsk_feedback',
        requestId: 'fb-req-1',
        round: 1,
        revision: taskPairDecisionRevision(feedbackPair),
        questionId: getTaskPairStore().listDecisions(PROJECT, ['tsk_feedback'])[0]!.id,
        feedback: 'Use sandbox only',
        sharedActor: { effectiveActorRole: 'participant', actorUserId: 'ws-part-2' },
        [SHARED_MACHINE_AUTHORITY_FIELD]: 'ws-part-jwt-2',
        [OWNER_MACHINE_AUTHORITY_FIELD]: 'forged-owner-jwt',
      },
    );
    await taskPairService.waitForIdle();
    expect(capturedSends[0]?.mode).toBe('send');
    expect(capturedSends[0]?.metadata.ownerMachineAuthority).toBeUndefined();
    expect(capturedSends[0]?.metadata.sharedMachineAuthority).toBe('ws-part-jwt-2');
    expect(capturedSends[0]?.metadata.sharedActor).toMatchObject({ effectiveActorRole: 'participant', actorUserId: 'ws-part-2' });

    // Stamped owner feedback works on non-participant pairs, and prune() cleans private authority alongside pruned pairs.
    const ownerFbPair = { ...feedbackPair, taskId: 'tsk_owner_fb' };
    migrated.savePair(PROJECT, ownerFbPair);
    captureTaskPairCallerAuthority(PROJECT, 'tsk_owner_fb', undefined, {
      stamped: { [OWNER_MACHINE_AUTHORITY_FIELD]: 'stamped-owner-jwt' },
    });
    expect(migrated.getPrivateAuthority(PROJECT, 'tsk_owner_fb')).toMatchObject({ kind: 'owner', authority: 'stamped-owner-jwt' });

    migrated.recordPrivateAuthority(PROJECT, 'tsk_old_done', { kind: 'owner', authority: 'old-jwt-to-prune' });
    migrated.prune(Date.now());
    expect(migrated.getPair(PROJECT, 'tsk_old_done')).toBeUndefined();
    expect(migrated.getPrivateAuthority(PROJECT, 'tsk_old_done')).toBeUndefined();
    expect(getResendEntries(BRAIN)).toEqual([]);
  });

  it('keeps owner pair delivery free of participant poisoning during non-human external-CLI mixed tree while blocking real human participant trees', async () => {
    const ownerJwt = 'eyJ.owner.nonhuman.mixed';
    const partJwt = 'eyJ.human.participant.lock';
    const { bindTreeTurnAuthority } = await import('../../../src/daemon/shared-machine-authority-context.js');
    const { IMCODES_EXTERNAL_CLI_SENDER } = await import('../../../shared/imcodes-send.js');

    mocks.sessions.set(BRAIN, sessionRecord(BRAIN, 'brain', { state: 'idle' }));
    mocks.sessions.set(EXEC, sessionRecord(EXEC, 'w1', { parentSession: BRAIN, state: 'running' }));
    mocks.runtimes.set(BRAIN, makeMockTransportRuntime(BRAIN, capturedSends));
    mocks.runtimes.set(EXEC, makeMockTransportRuntime(EXEC, capturedSends));

    const store = getTaskPairStore();
    store.savePair(PROJECT, {
      taskId: 'tsk_owner_nonhuman_mix',
      title: 'Owner pair with external callback',
      brain: BRAIN,
      executor: EXEC,
      auditor: 'none',
      status: 'working',
      round: 1,
      flags: [],
      flagSides: {},
      blocking: [],
      previousAuditors: [],
      capCounts: {},
      resourceClaims: [],
      createdAt: 30,
      updatedAt: 30,
    });
    store.recordPrivateAuthority(PROJECT, 'tsk_owner_nonhuman_mix', { kind: 'owner', authority: ownerJwt });

    // Simulate active owner executor + local __external_cli__ mixed tree (NO human collaborator)
    bindTreeTurnAuthority(EXEC, { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: ownerJwt });
    bindTreeTurnAuthority(BRAIN, { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: IMCODES_EXTERNAL_CLI_SENDER });

    capturedSends.length = 0;
    await sendTaskPairMessage(BRAIN, 'tsk_owner_nonhuman_mix', 'brain-done', 'Worker finished');
    expect(capturedSends[0]?.metadata.ownerMachineAuthority).toBe(ownerJwt);
    expect(capturedSends[0]?.metadata.sharedActor).toBeUndefined();

    // Contrast: real human collaborator on tree MUST still force queued participant delivery with NO ownerMachineAuthority
    bindTreeTurnAuthority(EXEC, { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: 'human-p1', authority: partJwt });
    capturedSends.length = 0;
    await sendTaskPairMessage(BRAIN, 'tsk_owner_nonhuman_mix', 'brain-done', 'Blocked by real human', 'human-scope');
    expect(capturedSends[0]?.metadata.ownerMachineAuthority).toBeUndefined();
    expect(capturedSends[0]?.metadata.sharedActor).toMatchObject({ effectiveActorRole: 'participant', actorUserId: 'human-p1' });
  });

  it('prevents task-pair delivery & captureTaskPairCallerAuthority from poisoning pairs with "participant" on non-human external-CLI turns', async () => {
    const { bindTreeTurnAuthority, readActiveTreeAuthorityForSession } = await import('../../../src/daemon/shared-machine-authority-context.js');
    const { setDaemonCliControlEnabled, resetDaemonCliControlState } = await import('../../../src/daemon/cli-control-state.js');
    const { IMCODES_EXTERNAL_CLI_SENDER } = await import('../../../shared/imcodes-send.js');

    try {
      const store = getTaskPairStore();
      mocks.sessions.set(BRAIN, sessionRecord(BRAIN, 'brain', { state: 'running' }));
      mocks.sessions.set(EXEC, sessionRecord(EXEC, 'w1', { parentSession: BRAIN, state: 'idle' }));
      mocks.sessions.set('deck_other_target', sessionRecord('deck_other_target', 'brain', { projectName: 'other', state: 'idle' }));
      mocks.runtimes.set(BRAIN, makeMockTransportRuntime(BRAIN, capturedSends));
      mocks.runtimes.set(EXEC, makeMockTransportRuntime(EXEC, capturedSends));
      mocks.runtimes.set('deck_other_target', makeMockTransportRuntime('deck_other_target', capturedSends));

      // 1. Task-pair delivery during non-human mixed tree WITHOUT stored owner authority must stamp IMCODES_EXTERNAL_CLI_SENDER (not 'participant')
      store.savePair(PROJECT, {
        taskId: 'tsk_nonhuman_no_resolved',
        title: 'Mixed external CLI without resolved owner',
        brain: BRAIN,
        executor: EXEC,
        auditor: 'none',
        status: 'working',
        round: 1,
        flags: [],
        flagSides: {},
        blocking: [],
        previousAuditors: [],
        capCounts: {},
        resourceClaims: [],
        createdAt: 40,
        updatedAt: 40,
      });
      bindTreeTurnAuthority(BRAIN, { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: 'owner-jwt-1' });
      bindTreeTurnAuthority(EXEC, { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: IMCODES_EXTERNAL_CLI_SENDER });

      capturedSends.length = 0;
      await sendTaskPairMessage(EXEC, 'tsk_nonhuman_no_resolved', 'nudge', 'Check progress');
      expect(capturedSends[0]?.metadata.sharedActor).toMatchObject({
        actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
        effectiveActorRole: 'participant',
      });
      expect(readActiveTreeAuthorityForSession(EXEC)).toMatchObject({ kind: 'mixed', hasHumanParticipant: false });

      // 2. Bare caller.isParticipantTurn=false must NEVER bypass when CLI control is disabled/unconfirmed/revoked on sharedHost=true;
      //    only an active confirmed CLI-control (or confirmed unshared host) lease allows non-human bypass.
      const saveWorkingPair = (taskId: string, createdAt: number) => store.savePair(PROJECT, {
        taskId,
        title: taskId,
        brain: BRAIN,
        executor: EXEC,
        auditor: 'none',
        status: 'working',
        round: 1,
        flags: [],
        flagSides: {},
        blocking: [],
        previousAuditors: [],
        capCounts: {},
        resourceClaims: [],
        createdAt,
        updatedAt: createdAt,
      });

      resetDaemonCliControlState();
      saveWorkingPair('tsk_bare_false_disabled', 41);
      captureTaskPairCallerAuthority(PROJECT, 'tsk_bare_false_disabled', EXEC, {
        caller: { isParticipantTurn: false, userId: 'owner-1', participantAuthority: null },
      });
      // Non-human external-CLI turns never poison pairs with synthetic participant restriction.
      expect(store.getPrivateAuthority(PROJECT, 'tsk_bare_false_disabled')).toBeUndefined();

      setDaemonCliControlEnabled(true, { sharedHost: true });
      saveWorkingPair('tsk_bypassed_http', 42);
      captureTaskPairCallerAuthority(PROJECT, 'tsk_bypassed_http', EXEC, {
        caller: { isParticipantTurn: false, userId: 'owner-1', participantAuthority: null },
      });
      expect(store.getPrivateAuthority(PROJECT, 'tsk_bypassed_http')).toBeUndefined();

      saveWorkingPair('tsk_cli_enabled_internal', 43);
      captureTaskPairCallerAuthority(PROJECT, 'tsk_cli_enabled_internal', EXEC);
      expect(store.getPrivateAuthority(PROJECT, 'tsk_cli_enabled_internal')).toBeUndefined();

      setDaemonCliControlEnabled(false, { sharedHost: true });
      saveWorkingPair('tsk_revoked_bare_false', 44);
      captureTaskPairCallerAuthority(PROJECT, 'tsk_revoked_bare_false', EXEC, {
        caller: { isParticipantTurn: false, userId: 'owner-1', participantAuthority: null },
      });
      expect(store.getPrivateAuthority(PROJECT, 'tsk_revoked_bare_false')).toBeUndefined();

      const { refreshDaemonCliControlState } = await import('../../../src/daemon/cli-control-state.js');
      setDaemonCliControlEnabled(true, { sharedHost: true });
      await refreshDaemonCliControlState({ loadCreds: async () => null });
      saveWorkingPair('tsk_unconfirmed_bare_false', 45);
      captureTaskPairCallerAuthority(PROJECT, 'tsk_unconfirmed_bare_false', EXEC, {
        caller: { isParticipantTurn: false, userId: 'owner-1', participantAuthority: null },
      });
      expect(store.getPrivateAuthority(PROJECT, 'tsk_unconfirmed_bare_false')).toBeUndefined();

      // 3. Real human collaborator MUST fail closed even if CLI control is enabled and caller passes isParticipantTurn=false
      setDaemonCliControlEnabled(true, { sharedHost: true });
      saveWorkingPair('tsk_human_lock', 46);
      bindTreeTurnAuthority(BRAIN, {
        kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT,
        actorUserId: 'human-p1',
        authority: 'sma.human.p1',
      });
      captureTaskPairCallerAuthority(PROJECT, 'tsk_human_lock', EXEC, {
        caller: { isParticipantTurn: false, userId: 'owner-1', participantAuthority: null },
      });
      expect(store.getPrivateAuthority(PROJECT, 'tsk_human_lock')).toMatchObject({
        kind: 'participant',
        actorUserId: 'human-p1',
      });

      // 4. Persisted real-human restriction must stay monotonically locked against later non-human events (in RAM and across SQLite restart)
      const dir = mkdtempSync(join(tmpdir(), 'tp-human-lock-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'human-lock.sqlite');
      const diskStore = new TaskPairStore(dbPath);
      setTaskPairStoreForTests(diskStore);
      diskStore.savePair(PROJECT, {
        taskId: 'tsk_human_persisted',
        title: 'Persisted human lock',
        brain: BRAIN,
        executor: EXEC,
        auditor: 'none',
        status: 'working',
        round: 1,
        flags: [],
        flagSides: {},
        blocking: [],
        previousAuditors: [],
        capCounts: {},
        resourceClaims: [],
        createdAt: 47,
        updatedAt: 47,
      });
      diskStore.recordPrivateAuthority(PROJECT, 'tsk_human_persisted', {
        kind: 'participant',
        actorUserId: 'human-persisted-1',
        authority: 'sma.human.persisted',
      });

      // Subsequent non-human external-CLI capture (CLI control disabled) & direct store write must NOT overwrite human attribution
      resetDaemonCliControlState();
      clearProcessSharedMachineAuthoritiesForTests();
      bindTreeTurnAuthority(BRAIN, { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: 'owner-jwt-1' });
      bindTreeTurnAuthority(EXEC, { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: IMCODES_EXTERNAL_CLI_SENDER });
      captureTaskPairCallerAuthority(PROJECT, 'tsk_human_persisted', EXEC);
      // Non-human external-CLI capture must not clobber or downgrade an existing real-human lock
      expect(diskStore.getPrivateAuthority(PROJECT, 'tsk_human_persisted')).toMatchObject({
        kind: 'participant',
        actorUserId: 'human-persisted-1',
        authority: 'sma.human.persisted',
      });

      // Delivery during non-human mixed tree keeps locked real-human actorUserId
      capturedSends.length = 0;
      await sendTaskPairMessage(EXEC, 'tsk_human_persisted', 'nudge', 'Keep human lock');
      expect(capturedSends[0]?.metadata.sharedActor).toMatchObject({
        actorUserId: 'human-persisted-1',
        effectiveActorRole: 'participant',
      });

      // Simulate daemon restart: reopen SQLite, confirm lock survives and still rejects post-restart non-human downgrade
      diskStore.close();
      const restartedStore = new TaskPairStore(dbPath);
      setTaskPairStoreForTests(restartedStore);
      expect(restartedStore.getPrivateAuthority(PROJECT, 'tsk_human_persisted')).toMatchObject({
        kind: 'participant',
        actorUserId: 'human-persisted-1',
        authority: null,
      });
      restartedStore.recordPrivateAuthority(PROJECT, 'tsk_human_persisted', {
        kind: 'participant',
        actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
        authority: null,
      });
      expect(restartedStore.getPrivateAuthority(PROJECT, 'tsk_human_persisted')).toMatchObject({
        kind: 'participant',
        actorUserId: 'human-persisted-1',
        authority: null,
      });
      restartedStore.recordPrivateAuthority(PROJECT, 'tsk_human_persisted', { kind: 'owner', authority: 'owner-never' });
      expect(restartedStore.getPrivateAuthority(PROJECT, 'tsk_human_persisted')).toMatchObject({
        kind: 'participant',
        actorUserId: 'human-persisted-1',
        authority: null,
      });

      // Contrast: external-CLI pair monotonically escalates when a real human later participates, and distinct humans lock to 'participant'
      restartedStore.recordPrivateAuthority(PROJECT, 'tsk_ext_to_human', {
        kind: 'participant',
        actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
        authority: null,
      });
      restartedStore.recordPrivateAuthority(PROJECT, 'tsk_ext_to_human', {
        kind: 'participant',
        actorUserId: 'human-escalated-1',
        authority: 'sma.human.esc',
      });
      expect(restartedStore.getPrivateAuthority(PROJECT, 'tsk_ext_to_human')).toMatchObject({
        kind: 'participant',
        actorUserId: 'human-escalated-1',
        authority: null,
      });
      restartedStore.recordPrivateAuthority(PROJECT, 'tsk_ext_to_human', {
        kind: 'participant',
        actorUserId: 'human-escalated-2',
        authority: 'sma.human.esc2',
      });
      expect(restartedStore.getPrivateAuthority(PROJECT, 'tsk_ext_to_human')).toMatchObject({
        kind: 'participant',
        actorUserId: 'participant',
        authority: null,
      });

      // 5. Stored IMCODES_EXTERNAL_CLI_SENDER authority preserves external-CLI provenance across delivery & queuing
      //    (never stripped to owner), recovers dynamically via live CLI-control verification when active, and
      //    immediately fails closed if CLI control is revoked/expired/unconfirmed or a real human joins while queued or running.
      const {
        CLI_CONTROL_POSITIVE_CACHE_TTL_MS,
        isCliControlExternalTurnBypassable,
        verifyCliControlExternalTurnBypassable,
      } = await import('../../../src/daemon/cli-control-state.js');
      const { bindSdkTurnOriginsAuthority } = await import('../../../src/daemon/shared-machine-authority-context.js');
      const { readSenderParticipantTurn } = await import('../../../src/daemon/sender-participant-turn.js');
      const { listSessions } = await import('../../../src/store/session-store.js');

      clearProcessSharedMachineAuthoritiesForTests();
      const procExec = 'deck_sub_proc_ext_rec';
      mocks.sessions.set(procExec, sessionRecord(procExec, 'w1', {
        parentSession: BRAIN,
        runtimeType: 'process',
        agentType: 'claude-code',
        state: 'idle',
      }));
      restartedStore.savePair(PROJECT, {
        taskId: 'tsk_ext_recover',
        title: 'External CLI delivery recovery',
        brain: BRAIN,
        executor: EXEC,
        auditor: 'none',
        status: 'working',
        round: 1,
        flags: [],
        flagSides: {},
        blocking: [],
        previousAuditors: [],
        capCounts: {},
        resourceClaims: [],
        createdAt: 48,
        updatedAt: 48,
      });
      restartedStore.savePair(PROJECT, {
        taskId: 'tsk_ext_proc_recover',
        title: 'External CLI process delivery recovery',
        brain: BRAIN,
        executor: procExec,
        auditor: 'none',
        status: 'working',
        round: 1,
        flags: [],
        flagSides: {},
        blocking: [],
        previousAuditors: [],
        capCounts: {},
        resourceClaims: [],
        createdAt: 49,
        updatedAt: 49,
      });
      restartedStore.recordPrivateAuthority(PROJECT, 'tsk_ext_recover', {
        kind: 'participant',
        actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
        authority: null,
      });
      restartedStore.recordPrivateAuthority(PROJECT, 'tsk_ext_proc_recover', {
        kind: 'participant',
        actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
        authority: null,
      });

      // Even while CLI control is active at dispatch time, delivery keeps sharedActor=IMCODES_EXTERNAL_CLI_SENDER & queue semantics
      setDaemonCliControlEnabled(true, { sharedHost: true });
      capturedSends.length = 0;
      await sendTaskPairMessage(EXEC, 'tsk_ext_recover', 'nudge', 'Queued while CLI control active', 'ext-queued');
      expect(capturedSends[0]?.mode).toBe('send');
      expect(capturedSends[0]?.metadata.ownerMachineAuthority).toBeUndefined();
      expect(capturedSends[0]?.metadata.sharedActor).toMatchObject({
        actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
        effectiveActorRole: 'participant',
      });

      // Non-human external-CLI turns never block locally on disabled/stale/unconfirmed daemon CLI-control cache
      setDaemonCliControlEnabled(false, { sharedHost: true });
      bindSdkTurnOriginsAuthority(EXEC, [capturedSends[0]!.metadata]);
      const execTurn = readSenderParticipantTurn(EXEC);
      expect(execTurn).toMatchObject({ actorUserId: IMCODES_EXTERNAL_CLI_SENDER, pureExternalCli: true });
      expect(isCliControlExternalTurnBypassable(execTurn, listSessions(), readSenderParticipantTurn)).toBe(true);
      expect(await verifyCliControlExternalTurnBypassable(
        () => readSenderParticipantTurn(EXEC),
        listSessions,
        readSenderParticipantTurn,
        { verifyCliControl: async () => ({ enabled: false, sharedHost: true }) },
      )).toBe(true);

      // Process session delivery keeps working regardless of local CLI-control cache state,
      // while active real human collaborator turns still keep participant scoping.
      clearProcessSharedMachineAuthoritiesForTests();
      setDaemonCliControlEnabled(true, { sharedHost: true });
      await sendTaskPairMessage(procExec, 'tsk_ext_proc_recover', 'nudge', 'Run under active CLI control', 'ext-proc');
      expect(readSenderParticipantTurn(procExec)).toMatchObject({
        actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
        pureExternalCli: true,
      });
      expect(await verifyCliControlExternalTurnBypassable(
        () => readSenderParticipantTurn(procExec),
        listSessions,
        readSenderParticipantTurn,
        { verifyCliControl: async () => ({ enabled: true, sharedHost: true }) },
      )).toBe(true);

      expect(await verifyCliControlExternalTurnBypassable(
        () => readSenderParticipantTurn(procExec),
        listSessions,
        readSenderParticipantTurn,
        { verifyCliControl: async () => ({ enabled: false, sharedHost: true }) },
      )).toBe(true);
      setDaemonCliControlEnabled(true, { sharedHost: true, now: 1_000 });
      expect(isCliControlExternalTurnBypassable(
        readSenderParticipantTurn(procExec),
        listSessions(),
        readSenderParticipantTurn,
        { now: 1_000 + CLI_CONTROL_POSITIVE_CACHE_TTL_MS + 1 },
      )).toBe(true);
      await refreshDaemonCliControlState({ loadCreds: async () => null });
      expect(isCliControlExternalTurnBypassable(readSenderParticipantTurn(procExec), listSessions(), readSenderParticipantTurn)).toBe(true);

      // Active real human collaborator elsewhere on host -> keeps participant scoping
      setDaemonCliControlEnabled(true, { sharedHost: false });
      bindTreeTurnAuthority('deck_other_target', {
        kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT,
        actorUserId: 'human-other-host',
        authority: 'sma.other.1',
      });
      expect(await verifyCliControlExternalTurnBypassable(
        () => readSenderParticipantTurn(procExec),
        listSessions,
        readSenderParticipantTurn,
        { verifyCliControl: async () => ({ enabled: true, sharedHost: false }) },
      )).toBe(false);

      // Real-human stored lock stays monotonically immutable even when cliControlEnabled=true & sharedHost=false with zero live human turns!
      clearProcessSharedMachineAuthoritiesForTests();
      setDaemonCliControlEnabled(true, { sharedHost: false });
      capturedSends.length = 0;
      await sendTaskPairMessage(EXEC, 'tsk_human_persisted', 'nudge', 'Human lock never bypassed', 'hum-imm');
      expect(capturedSends[0]?.metadata.sharedActor).toMatchObject({
        actorUserId: 'human-persisted-1',
        effectiveActorRole: 'participant',
      });
      bindSdkTurnOriginsAuthority(EXEC, [capturedSends[0]!.metadata]);
      expect(await verifyCliControlExternalTurnBypassable(
        () => readSenderParticipantTurn(EXEC),
        listSessions,
        readSenderParticipantTurn,
        { verifyCliControl: async () => ({ enabled: true, sharedHost: false }) },
      )).toBe(false);
    } finally {
      resetDaemonCliControlState();
    }
  });

  it('retains and advances same-owner live tree authority cleanly across concurrent sub-session pairs and out-of-order token bindings', async () => {
    const {
      bindTreeTurnAuthority,
      readActiveTreeAuthorityForSession,
    } = await import('../../../src/daemon/shared-machine-authority-context.js');
    const W1 = EXEC;
    const W2 = AUDIT;
    mocks.sessions.set(BRAIN, sessionRecord(BRAIN, 'brain', { state: 'idle' }));
    mocks.sessions.set(W1, sessionRecord(W1, 'w1', { parentSession: BRAIN, state: 'running' }));
    mocks.sessions.set(W2, sessionRecord(W2, 'w2', { parentSession: BRAIN, state: 'running' }));
    mocks.runtimes.set(BRAIN, makeMockTransportRuntime(BRAIN, capturedSends));
    mocks.runtimes.set(W1, makeMockTransportRuntime(W1, capturedSends));
    mocks.runtimes.set(W2, makeMockTransportRuntime(W2, capturedSends));

    const store = getTaskPairStore();
    const basePair = {
      brain: BRAIN,
      auditor: 'none',
      status: 'working' as const,
      round: 1,
      flags: [],
      flagSides: {},
      blocking: [],
      previousAuditors: [],
      capCounts: {},
      resourceClaims: [],
      createdAt: 100,
      updatedAt: 100,
    };
    store.savePair(PROJECT, { ...basePair, taskId: 'tsk_concurrent_1', title: 'Concurrent Pair 1', executor: W1 });
    store.savePair(PROJECT, { ...basePair, taskId: 'tsk_concurrent_2', title: 'Concurrent Pair 2', executor: W2 });
    store.recordPrivateAuthority(PROJECT, 'tsk_concurrent_1', { kind: 'owner', authority: 'imta_owner_t1' });
    store.recordPrivateAuthority(PROJECT, 'tsk_concurrent_2', { kind: 'owner', authority: 'imta_owner_t1' });

    // Pair 1 binds T1 (seq 10), then Pair 2 advances same-owner tree to T2 (seq 20).
    bindTreeTurnAuthority(W1, { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: 'imta_owner_t1' }, { issueSeq: 10 });
    bindTreeTurnAuthority(W2, { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: 'imta_owner_t2' }, { issueSeq: 20 });

    // Out-of-order delayed admission with older T1 (seq 10) on BRAIN/W1 must NOT overwrite live T2.
    bindTreeTurnAuthority(W1, { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: 'imta_owner_t1_stale' }, { issueSeq: 10 });

    expect(readActiveTreeAuthorityForSession(BRAIN)).toMatchObject({ kind: 'owner', authority: 'imta_owner_t2' });
    expect(readActiveTreeAuthorityForSession(W1)).toMatchObject({ kind: 'owner', authority: 'imta_owner_t2' });
    expect(readActiveTreeAuthorityForSession(W2)).toMatchObject({ kind: 'owner', authority: 'imta_owner_t2' });

    // Both concurrent owner pairs deliver using live T2 without losing ownerMachineAuthority or poisoning into participant.
    capturedSends.length = 0;
    await sendTaskPairMessage(W1, 'tsk_concurrent_1', 'nudge', 'Check concurrent 1', 'c1');
    await sendTaskPairMessage(W2, 'tsk_concurrent_2', 'nudge', 'Check concurrent 2', 'c2');
    expect(capturedSends).toHaveLength(2);
    expect(capturedSends[0]?.metadata.ownerMachineAuthority).toBe('imta_owner_t2');
    expect(capturedSends[1]?.metadata.ownerMachineAuthority).toBe('imta_owner_t2');
    expect(capturedSends[0]?.metadata.sharedActor).toBeUndefined();
    expect(capturedSends[1]?.metadata.sharedActor).toBeUndefined();
  });

  it('coerces ambiguous caller.isParticipantTurn without authority to external CLI when live tree proves zero human participants', async () => {
    const { bindTreeTurnAuthority } = await import('../../../src/daemon/shared-machine-authority-context.js');
    const { IMCODES_EXTERNAL_CLI_SENDER } = await import('../../../shared/imcodes-send.js');
    clearProcessSharedMachineAuthoritiesForTests();
    mocks.sessions.set(BRAIN, sessionRecord(BRAIN, 'brain', { state: 'running' }));
    mocks.sessions.set(EXEC, sessionRecord(EXEC, 'w1', { parentSession: BRAIN, state: 'running' }));
    mocks.runtimes.set(BRAIN, makeMockTransportRuntime(BRAIN, capturedSends));
    mocks.runtimes.set(EXEC, makeMockTransportRuntime(EXEC, capturedSends));
    const store = getTaskPairStore();
    store.savePair(PROJECT, {
      taskId: 'tsk_nonhuman_ambig_caller',
      title: 'Non-human ambiguous caller guard',
      brain: BRAIN,
      executor: EXEC,
      auditor: 'none',
      status: 'working',
      round: 1,
      flags: [],
      flagSides: {},
      blocking: [],
      previousAuditors: [],
      capCounts: {},
      resourceClaims: [],
      createdAt: 101,
      updatedAt: 101,
    });

    // Mix owner + external CLI on BRAIN so live tree resolves actorUserId='participant' with hasHumanParticipant=false.
    bindTreeTurnAuthority(BRAIN, { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: 'owner-jwt-am' });
    bindTreeTurnAuthority(EXEC, { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: IMCODES_EXTERNAL_CLI_SENDER });

    captureTaskPairCallerAuthority(PROJECT, 'tsk_nonhuman_ambig_caller', BRAIN, {
      caller: {
        isParticipantTurn: true,
        userId: 'participant',
        participantAuthority: null,
      },
    });

    expect(store.getPrivateAuthority(PROJECT, 'tsk_nonhuman_ambig_caller')).toMatchObject({
      kind: 'participant',
      actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
      authority: null,
    });
  });

  it('keeps aggregate notices spanning external-CLI and owner/unstamped pairs non-human while failing closed on real humans', async () => {
    const { IMCODES_EXTERNAL_CLI_SENDER } = await import('../../../shared/imcodes-send.js');
    clearProcessSharedMachineAuthoritiesForTests();
    mocks.sessions.set(BRAIN, sessionRecord(BRAIN, 'brain', { state: 'running' }));
    mocks.runtimes.set(BRAIN, makeMockTransportRuntime(BRAIN, capturedSends));
    const store = getTaskPairStore();
    for (const taskId of ['tsk_agg_ext', 'tsk_agg_owner', 'tsk_agg_unstamped', 'tsk_agg_human']) {
      store.savePair(PROJECT, {
        taskId,
        title: `Pair ${taskId}`,
        brain: BRAIN,
        executor: EXEC,
        auditor: 'none',
        status: 'working',
        round: 1,
        flags: [],
        flagSides: {},
        blocking: [],
        previousAuditors: [],
        capCounts: {},
        resourceClaims: [],
        createdAt: 102,
        updatedAt: 102,
      });
    }
    store.recordPrivateAuthority(PROJECT, 'tsk_agg_ext', {
      kind: 'participant',
      actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
      authority: null,
      updatedAt: 102,
    });
    store.recordPrivateAuthority(PROJECT, 'tsk_agg_owner', {
      kind: 'owner',
      authority: 'owner-jwt-agg',
      updatedAt: 103,
    });

    // External-CLI + owner + unstamped (e.g. main-checkout-guard) must preserve IMCODES_EXTERNAL_CLI_SENDER and strip owner JWT.
    expect(store.getPrivateAuthorityForDelivery(
      BRAIN,
      '__main-checkout__',
      undefined,
      [
        { project: PROJECT, taskId: 'tsk_agg_ext' },
        { project: PROJECT, taskId: 'tsk_agg_owner' },
        { project: PROJECT, taskId: 'tsk_agg_unstamped' },
      ],
    )).toMatchObject({
      kind: 'participant',
      actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
      authority: null,
    });

    capturedSends.length = 0;
    await sendTaskPairMessage(
      BRAIN,
      '__main-checkout__',
      'main-checkout-guard',
      'Main checkout changed outside the pair workspace',
      undefined,
      undefined,
      [
        { project: PROJECT, taskId: 'tsk_agg_ext' },
        { project: PROJECT, taskId: 'tsk_agg_unstamped' },
      ],
    );
    expect(capturedSends[0]?.metadata.ownerMachineAuthority).toBeUndefined();
    expect(capturedSends[0]?.metadata.sharedMachineAuthority).toBeUndefined();
    expect(capturedSends[0]?.metadata.sharedActor).toMatchObject({
      effectiveActorRole: 'participant',
      actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
    });

    // Contrast: mixing any real human participant with external-CLI or owner/unstamped must stay fail-closed as 'participant'.
    store.recordPrivateAuthority(PROJECT, 'tsk_agg_human', {
      kind: 'participant',
      actorUserId: 'human-agg-1',
      authority: 'part-jwt-agg',
      updatedAt: 104,
    });
    expect(store.getPrivateAuthorityForDelivery(
      BRAIN,
      '__main-checkout__',
      undefined,
      [
        { project: PROJECT, taskId: 'tsk_agg_ext' },
        { project: PROJECT, taskId: 'tsk_agg_human' },
      ],
    )).toMatchObject({
      kind: 'participant',
      actorUserId: 'participant',
      authority: null,
    });
    expect(store.getPrivateAuthorityForDelivery(
      BRAIN,
      '__main-checkout__',
      undefined,
      [
        { project: PROJECT, taskId: 'tsk_agg_human' },
        { project: PROJECT, taskId: 'tsk_agg_unstamped' },
      ],
    )).toMatchObject({
      kind: 'participant',
      actorUserId: 'participant',
      authority: null,
    });
  });

  it('evicts only matching owner authority tokens from TaskPairStore and TransportSessionRuntime without touching participant or newer owner grants', () => {
    const store = getTaskPairStore();
    store.recordPrivateAuthority(PROJECT, 'tsk_ev_stale', { kind: 'owner', authority: 'trg_stale_ev', updatedAt: 1 });
    store.recordPrivateAuthority(PROJECT, 'tsk_ev_fresh', { kind: 'owner', authority: 'trg_fresh_ev', updatedAt: 2 });
    store.recordPrivateAuthority(PROJECT, 'tsk_ev_part', { kind: 'participant', actorUserId: 'p-1', authority: 'trg_stale_ev', updatedAt: 3 });

    expect(store.evictInMemoryOwnerAuthority('trg_stale_ev')).toBe(1);
    expect(store.getPrivateAuthority(PROJECT, 'tsk_ev_stale')).toBeUndefined();
    expect(store.getPrivateAuthority(PROJECT, 'tsk_ev_fresh')).toMatchObject({ kind: 'owner', authority: 'trg_fresh_ev' });
    expect(store.getPrivateAuthority(PROJECT, 'tsk_ev_part')).toMatchObject({ kind: 'participant', authority: 'trg_stale_ev' });

    const rt = Object.create(TransportSessionRuntime.prototype) as Record<string, unknown>;
    const staleEntry = { ownerMachineAuthority: 'trg_stale_ev' };
    const freshEntry = { ownerMachineAuthority: 'trg_fresh_ev' };
    const pendingStale = { ownerMachineAuthority: 'trg_stale_ev' };
    const pendingPart = { ownerMachineAuthority: 'trg_stale_ev', sharedMachineAuthority: 'trg_part_keep' };
    const unackEntry = { ownerMachineAuthority: 'trg_stale_ev' };
    const inflightEntry = { ownerMachineAuthority: 'trg_stale_ev' };
    const appendedEntry = { ownerMachineAuthority: 'trg_stale_ev' };
    rt._activeDispatchEntries = [staleEntry, freshEntry];
    rt._pendingMessages = [pendingStale];
    rt._unacknowledgedActiveAppends = [{ entry: unackEntry }];
    rt._inFlightActiveAppends = new Map([['b1', [inflightEntry]]]);
    rt._appendedTurnOrigins = { entries: [appendedEntry, pendingPart] };

    const scrub = (TransportSessionRuntime.prototype.scrubMatchingOwnerAuthority as (t: string) => boolean).bind(rt);
    expect(scrub('trg_stale_ev')).toBe(true);
    expect(staleEntry.ownerMachineAuthority).toBeUndefined();
    expect(freshEntry.ownerMachineAuthority).toBe('trg_fresh_ev');
    expect(pendingStale.ownerMachineAuthority).toBeUndefined();
    expect(unackEntry.ownerMachineAuthority).toBeUndefined();
    expect(inflightEntry.ownerMachineAuthority).toBeUndefined();
    expect(appendedEntry.ownerMachineAuthority).toBeUndefined();
    expect(pendingPart.sharedMachineAuthority).toBe('trg_part_keep');
    expect(scrub('trg_stale_ev')).toBe(false);
  });
});
