import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const isDarwin = process.platform === 'darwin';
import { mkdir, readFile, readdir, rm, appendFile, writeFile, utimes, access } from 'node:fs/promises';
import { execFile, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const {
  sendKeysDelayedEnterMock,
  processSessionSendMock,
  capturePaneMock,
  sendKeyMock,
  getSessionMock,
  detectStatusMock,
  detectStatusAsyncMock,
  launchTransportSessionMock,
  stopTransportRuntimeSessionMock,
  serverLinkMock,
} = vi.hoisted(() => ({
  sendKeysDelayedEnterMock: vi.fn().mockResolvedValue(undefined),
  processSessionSendMock: vi.fn().mockResolvedValue(undefined),
  capturePaneMock: vi.fn().mockResolvedValue(['$']),
  sendKeyMock: vi.fn().mockResolvedValue(undefined),
  getSessionMock: vi.fn(),
  detectStatusMock: vi.fn().mockReturnValue('idle'),
  detectStatusAsyncMock: vi.fn().mockResolvedValue('idle'),
  launchTransportSessionMock: vi.fn().mockResolvedValue(undefined),
  stopTransportRuntimeSessionMock: vi.fn().mockResolvedValue(undefined),
  serverLinkMock: { send: vi.fn() },
}));

vi.mock('../../src/agent/tmux.js', () => ({
  sendKeysDelayedEnter: sendKeysDelayedEnterMock,
  sendKeys: sendKeysDelayedEnterMock,
  capturePane: capturePaneMock,
  sendKey: sendKeyMock,
}));

vi.mock('../../src/daemon/command-handler.js', () => ({
  sendProcessSessionMessageForAutomation: processSessionSendMock,
}));

vi.mock('../../src/store/session-store.js', () => ({
  getSession: getSessionMock,
}));

vi.mock('../../src/agent/detect.js', () => ({
  detectStatus: detectStatusMock,
  detectStatusAsync: detectStatusAsyncMock,
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  getTransportRuntime: vi.fn(),
  launchTransportSession: launchTransportSessionMock,
  stopTransportRuntimeSession: stopTransportRuntimeSessionMock,
}));

vi.mock('../../src/util/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { getTransportRuntime } from '../../src/agent/session-manager.js';
import { getP2pMode } from '../../shared/p2p-modes.js';
import {
  buildHopPrompt,
  buildPostSummaryExecutionPrompt,
  shouldUsePairExecutionForP2pRun,
  startP2pRun,
  cancelP2pRun,
  getP2pRun,
  getP2pRunOrRecent,
  listP2pRuns,
  listP2pRunsWithRecent,
  notifySessionIdle,
  serializeP2pRun,
  extractOpenSpecAutoDeliverStrictSegment,
  __resetRecentTerminalP2pRunsForTests,
  _setFileSettleCycles,
  _setGracePeriodMs,
  _setIdlePollMs,
  _setMarkerPromptRetryAfterMs,
  _setMinProcessingMs,
  _setPairExecutionWaitTimingForTests,
  _setQueueStuckStopAfterMs,
  _setQueuedPromptStopAfterMs,
  _setRoundHopCleanupDelayMs,
  type P2pRun,
  type P2pRunStatus,
} from '../../src/daemon/p2p-orchestrator.js';
import { TaskPairStore, setTaskPairStoreForTests } from '../../src/daemon/task-pairs/store.js';
import { resetIntegrationDriftCachesForTests, setIntegrationDriftDepsForTests } from '../../src/daemon/task-pairs/integration-drift.js';
import { EXECUTION_ROUTING_APPENDIX_MARKER } from '../../src/daemon/execution-routing-appendix.js';
import { embedSessionSupervisionSnapshot } from '../../shared/supervision-config.js';
import {
  clearAutoDeliverP2pLocksForTests,
  registerAutoDeliverP2pLock,
  releaseAutoDeliverP2pLock,
} from '../../src/daemon/p2p-launch-admission.js';

let tempProjectDir: string;
let autoWriteExecutionMarkers = true;
const TEST_CLEANUP_SETTLE_MS = 50;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
let trackedTestTimers = new Set<ReturnType<typeof setTimeout>>();
let pendingTestTasks = new Set<Promise<unknown>>();

function installTestTimerTracking(): void {
  trackedTestTimers = new Set();
  pendingTestTasks = new Set();
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    let handle: ReturnType<typeof setTimeout>;
    const wrapped = (...callbackArgs: unknown[]) => {
      trackedTestTimers.delete(handle);
      if (typeof handler === 'function') {
        return (handler as (...innerArgs: unknown[]) => unknown)(...callbackArgs);
      }
      return undefined;
    };
    handle = realSetTimeout(wrapped, timeout, ...args);
    trackedTestTimers.add(handle);
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    if (handle) trackedTestTimers.delete(handle);
    return realClearTimeout(handle);
  }) as typeof clearTimeout;
}

function trackTestTask(task: Promise<unknown>): void {
  const tracked = task.finally(() => {
    pendingTestTasks.delete(tracked);
  });
  pendingTestTasks.add(tracked);
}

async function settleAndClearTestBackgroundWork(): Promise<void> {
  await new Promise((r) => realSetTimeout(r, TEST_CLEANUP_SETTLE_MS));
  if (pendingTestTasks.size > 0) {
    const results = await Promise.allSettled([...pendingTestTasks]);
    const rejected = results.find((result) => result.status === 'rejected');
    if (rejected?.status === 'rejected') throw rejected.reason;
  }
  for (const timer of trackedTestTimers) {
    realClearTimeout(timer);
  }
  trackedTestTimers.clear();
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
}

function pathFromPrompt(prompt: string): string {
  const match = prompt.match(/\/\S+?\.md/);
  const extracted = match?.[0];
  if (!extracted) throw new Error(`No file path found in prompt: ${prompt}`);
  return extracted;
}

function headingFromPrompt(prompt: string): string {
  const match = prompt.match(/Add a new heading "## ([^"]+)"/) ?? prompt.match(/under "?## ([^"\n]+)"?/);
  return match?.[1] ?? 'Automated Test Output';
}

async function writeExecutionMarkerFromPrompt(prompt: string, force = false): Promise<boolean> {
  if ((!autoWriteExecutionMarkers && !force) || !prompt.includes('Execution proof required')) return false;
  const markerPath = prompt.match(/write this exact JSON marker to: ([^\n]+)/)?.[1]?.trim();
  const markerBody = prompt.match(/(?:Completed marker|Review-only completed marker):\n```json\n([\s\S]*?)\n```/)?.[1];
  if (!markerPath || !markerBody) throw new Error(`No execution marker contract found in prompt: ${prompt}`);
  JSON.parse(markerBody);
  await writeFile(markerPath, `${markerBody.trim()}\n`, 'utf8');
  return true;
}

async function writeFailedExecutionMarkerFromPrompt(prompt: string, error = 'agent failed'): Promise<boolean> {
  if (!prompt.includes('Execution proof required')) return false;
  const markerPath = prompt.match(/write this exact JSON marker to: ([^\n]+)/)?.[1]?.trim();
  const markerBody = prompt.match(/Failed marker:\n```json\n([\s\S]*?)\n```/)?.[1];
  if (!markerPath || !markerBody) throw new Error(`No failed execution marker contract found in prompt: ${prompt}`);
  const parsed = JSON.parse(markerBody) as Record<string, unknown>;
  parsed.error = error;
  await writeFile(markerPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  return true;
}

function makeFakeTransportRuntime(sessionName: string): Record<string, unknown> {
  return {
    providerSessionId: `${sessionName}:provider`,
    pendingCount: 0,
    pendingVersion: 0,
    pendingMessages: [],
    pendingEntries: [],
    drainPendingIfIdle: vi.fn().mockReturnValue(false),
    getDiagnosticSnapshot: vi.fn().mockReturnValue({
      status: 'idle',
      sending: false,
      pendingCount: 0,
      pendingVersion: 0,
      activeDispatchCount: 0,
      stalePendingRecoveryActive: false,
      providerSessionBound: true,
      lastActivityAt: Date.now(),
      lastActivityAgeMs: 0,
    }),
    cancelStaleActiveTurnWithPending: vi.fn().mockReturnValue(false),
    cancel: vi.fn().mockResolvedValue(undefined),
    send: vi.fn((prompt: string) => {
      const filePath = [...prompt.matchAll(/\/\S+?\.md/g)].at(-1)?.[0] ?? pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      trackTestTask(appendFile(filePath, `\n## ${heading}\n\nTransport output from ${sessionName}.\n`, 'utf8')
        .then(() => writeExecutionMarkerFromPrompt(prompt))
        .then(() => setTimeout(() => notifySessionIdle(sessionName), 20)));
      return 'sent';
    }),
  };
}

async function waitForStatus(runId: string, expected: P2pRunStatus[], maxMs = 10000): Promise<P2pRun> {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const run = getP2pRun(runId);
    if (run && expected.includes(run.status)) return run;
    await new Promise((r) => setTimeout(r, 25));
  }
  const run = getP2pRun(runId);
  if (!run) throw new Error(`Run ${runId} disappeared before reaching ${expected.join(', ')}`);
  throw new Error(`Run ${runId} ended in ${run.status}, expected ${expected.join(', ')}${run.error ? `; error=${run.error}` : ''}`);
}

async function waitForNoRoundHopArtifacts(projectDir: string, runId: string, maxMs = 1000): Promise<void> {
  const discussionsDir = join(projectDir, '.imc', 'discussions');
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const remainingArtifacts = (await readdir(discussionsDir).catch(() => [] as string[]))
      .filter((name) => name.startsWith(runId) && /\.round\d+\.hop\d+\.md$/.test(name));
    if (remainingArtifacts.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const remainingArtifacts = (await readdir(discussionsDir).catch(() => [] as string[]))
    .filter((name) => name.startsWith(runId) && /\.round\d+\.hop\d+\.md$/.test(name));
  expect(remainingArtifacts).toEqual([]);
}

beforeEach(async () => {
  installTestTimerTracking();
  vi.clearAllMocks();
  clearAutoDeliverP2pLocksForTests();
  _setIdlePollMs(20);
  _setGracePeriodMs(80);
  _setMarkerPromptRetryAfterMs(0);
  _setMinProcessingMs(0);
  _setFileSettleCycles(1);
  _setQueueStuckStopAfterMs(40);
  _setQueuedPromptStopAfterMs(40);
  _setRoundHopCleanupDelayMs(0);
  vi.mocked(getTransportRuntime).mockReset();
  vi.mocked(getTransportRuntime).mockReturnValue(undefined);
  autoWriteExecutionMarkers = true;

  tempProjectDir = join(tmpdir(), `p2p-par-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(tempProjectDir, { recursive: true });

  getSessionMock.mockImplementation((name: string) => {
    if (name === 'deck_proj_brain') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
    if (name === 'deck_proj_w1') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
    if (name === 'deck_proj_w2') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'w2' };
    if (name === 'deck_sub_worker') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: 'deck_proj_brain', label: 'sub' };
    if (name === 'deck_other_w2') return { agentType: 'claude-code', projectDir: join(tempProjectDir, 'other'), parentSession: undefined, label: 'w2x' };
    return null;
  });

  detectStatusMock.mockReturnValue('idle');
  detectStatusAsyncMock.mockResolvedValue('idle');

  sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (prompt.includes('[P2P Discussion Task')) {
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
      await writeExecutionMarkerFromPrompt(prompt);
      setTimeout(() => notifySessionIdle(session), 30);
      return;
    }
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
  });
  processSessionSendMock.mockImplementation(async (session: string, prompt: string) => {
    await sendKeysDelayedEnterMock(session, prompt);
  });
});

afterEach(async () => {
  // Cancel all active runs BEFORE deleting the temp dir to prevent background
  // async ops (file reads, idle polls) from throwing ENOENT on deleted files.
  await Promise.allSettled(listP2pRuns().map((r) => cancelP2pRun(r.id, serverLinkMock as any)));
  await settleAndClearTestBackgroundWork();

  _setIdlePollMs(1000);
  _setGracePeriodMs(45000);
  _setMarkerPromptRetryAfterMs(30000);
  _setMinProcessingMs(8000);
  _setFileSettleCycles(2);
  _setQueueStuckStopAfterMs(120000);
  _setQueuedPromptStopAfterMs(20000);
  _setRoundHopCleanupDelayMs(0);
  await rm(tempProjectDir, { recursive: true, force: true }).catch(() => {});
  clearAutoDeliverP2pLocksForTests();
});

describe('P2P orchestrator — parallel rounds', () => {

  it('extracts the generic strict JSON segment from the final summary instead of prior transcript fences', () => {
    const finalJson = {
      auto_deliver: { runId: 'auto-1' },
      verdict: 'PASS',
      module_scores: [],
      unchecked_tasks: [],
      required_changes: [],
      repairs_applied: [],
      evidence: [],
    };
    const discussion = [
      '## Earlier Spec Section',
      '```json',
      '{"example":true}',
      '```',
      '```ts',
      'const example = 1;',
      '```',
      '## brain:codex-sdk:implementation_audit — Final Summary',
      '```json',
      JSON.stringify(finalJson, null, 2),
      '```',
      '## P2P Original Request Execution Confirmed',
      'Marker file: .imc/discussions/run.cycle1.execution-marker.json',
    ].join('\n');

    const segment = extractOpenSpecAutoDeliverStrictSegment(discussion);
    expect(segment).toContain('"runId": "auto-1"');
    expect(segment).not.toContain('"example":true');
  });

  it('fails closed when the final summary contains multiple strict JSON candidates', () => {
    const discussion = [
      '```json',
      '{"earlier":true}',
      '```',
      '## brain:codex-sdk:implementation_audit — Final Summary',
      '```json',
      '{"verdict":"PASS"}',
      '```',
      '```json',
      '{"verdict":"REWORK"}',
      '```',
    ].join('\n');

    expect(extractOpenSpecAutoDeliverStrictSegment(discussion)).toBeNull();
  });

  it('creates round-scoped hop artifact names with run id, round, and hop index', async () => {
    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'artifact naming',
      [],
      serverLinkMock as any,
    );

    const done = await waitForStatus(run.id, ['completed']);
    expect(done.hopStates).toHaveLength(1);
    expect(done.hopStates[0].artifact_path).toContain(`${done.id}.round1.hop1.md`);
    expect(processSessionSendMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({
        userMessageMetadata: expect.objectContaining({
          memoryExcluded: true,
          p2pRunId: done.id,
          p2pDiscussionId: done.discussionId,
        }),
      }),
    );
  });

  it('restores transport initiator runtime instead of falling back to tmux dispatch', async () => {
    const runtimeBySession = new Map<string, any>();
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_sdk_brain') {
        return {
          name,
          projectName: 'demo',
          role: 'brain',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          providerId: 'codex-sdk',
          providerSessionId: 'provider-old',
          codexSessionId: 'codex-resume-id',
          projectDir: tempProjectDir,
          parentSession: undefined,
          label: 'brain',
        };
      }
      if (name === 'deck_sub_peer') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: 'deck_sdk_brain', label: 'peer' };
      return null;
    });
    vi.mocked(getTransportRuntime).mockImplementation((session: string) => runtimeBySession.get(session));
    launchTransportSessionMock.mockImplementation(async (opts: { name: string }) => {
      runtimeBySession.set(opts.name, makeFakeTransportRuntime(opts.name));
    });

    const run = await startP2pRun(
      'deck_sdk_brain',
      [{ session: 'deck_sub_peer', mode: 'audit' }],
      'transport restore p2p prompt',
      [],
      serverLinkMock as any,
    );

    await waitForStatus(run.id, ['completed'], 5_000);
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'deck_sdk_brain',
      agentType: 'codex-sdk',
      codexSessionId: 'codex-resume-id',
    }));
    expect(sendKeysDelayedEnterMock.mock.calls.some((call) => call[0] === 'deck_sdk_brain')).toBe(false);
    expect(runtimeBySession.get('deck_sdk_brain')?.send).toHaveBeenCalled();
  });

  it('nudges stale active transport work when a P2P prompt is queued behind it', async () => {
    const cancelStaleActiveTurnWithPending = vi.fn().mockReturnValue(true);
    const fakeRuntime = {
      send: vi.fn().mockReturnValue('queued'),
      pendingCount: 1,
      pendingVersion: 7,
      pendingMessages: ['queued p2p prompt'],
      pendingEntries: [{ clientMessageId: 'queued-p2p-1', text: 'queued p2p prompt' }],
      drainPendingIfIdle: vi.fn().mockReturnValue(false),
      getDiagnosticSnapshot: vi.fn().mockReturnValue({
        status: 'thinking',
        sending: true,
        pendingCount: 1,
        pendingVersion: 7,
        activeDispatchCount: 1,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: Date.now() - 1_000,
        lastActivityAgeMs: 1_000,
      }),
      cancelStaleActiveTurnWithPending,
      cancel: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(getTransportRuntime).mockImplementation((session: string) =>
      session === 'deck_proj_w1' ? fakeRuntime as any : undefined,
    );

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'queued transport p2p prompt',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      180,
    );

    await waitForStatus(run.id, ['completed', 'timed_out'], 3_000);

    expect(fakeRuntime.send).toHaveBeenCalled();
    expect(fakeRuntime.drainPendingIfIdle).toHaveBeenCalledWith('p2p-discussion_section_prompt-post-send');
    expect(cancelStaleActiveTurnWithPending).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'p2p-discussion_section_missing',
      staleMs: 40,
    }));
    expect(fakeRuntime.cancel).not.toHaveBeenCalled();
  });

  it('removes its queued transport prompt when a P2P hop times out before drain', async () => {
    const pending: Array<{ clientMessageId: string; text: string }> = [];
    const removePendingMessage = vi.fn((clientMessageId: string) => {
      const index = pending.findIndex((entry) => entry.clientMessageId === clientMessageId);
      if (index < 0) return null;
      const [removed] = pending.splice(index, 1);
      return removed;
    });
    const fakeRuntime = {
      send: vi.fn((prompt: string, commandId?: string) => {
        pending.push({ clientMessageId: commandId ?? 'missing-command-id', text: prompt });
        return 'queued';
      }),
      get pendingCount() { return pending.length; },
      pendingVersion: 1,
      get pendingMessages() { return pending.map((entry) => entry.text); },
      get pendingEntries() { return pending.map((entry) => ({ ...entry })); },
      removePendingMessage,
      drainPendingIfIdle: vi.fn().mockReturnValue(false),
      getDiagnosticSnapshot: vi.fn().mockReturnValue({
        status: 'thinking',
        sending: true,
        pendingCount: 1,
        pendingVersion: 1,
        activeDispatchCount: 1,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: Date.now() - 1_000,
        lastActivityAgeMs: 1_000,
      }),
      cancelStaleActiveTurnWithPending: vi.fn().mockReturnValue(false),
      cancel: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(getTransportRuntime).mockImplementation((session: string) =>
      session === 'deck_proj_w1' ? fakeRuntime as any : undefined,
    );

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'queued transport p2p prompt should not survive timeout',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      180,
    );

    await waitForStatus(run.id, ['completed', 'timed_out'], 3_000);

    const commandId = fakeRuntime.send.mock.calls[0]?.[1];
    expect(commandId).toMatch(new RegExp(`^p2p:${run.id}:`));
    expect(removePendingMessage).toHaveBeenCalledWith(commandId);
    expect(pending).toEqual([]);
  });

  it('does not cancel an active P2P transport turn just because discussion output has not appeared yet', async () => {
    const cancelStaleActiveTurnWithPending = vi.fn().mockReturnValue(false);
    const fakeRuntime = {
      send: vi.fn().mockReturnValue('sent'),
      pendingCount: 0,
      pendingVersion: 3,
      pendingMessages: [],
      pendingEntries: [],
      drainPendingIfIdle: vi.fn().mockReturnValue(false),
      getDiagnosticSnapshot: vi.fn().mockReturnValue({
        status: 'thinking',
        sending: true,
        pendingCount: 0,
        pendingVersion: 3,
        activeDispatchCount: 1,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: Date.now() - 1_000,
        lastActivityAgeMs: 1_000,
      }),
      cancelStaleActiveTurnWithPending,
      cancel: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(getTransportRuntime).mockImplementation((session: string) =>
      session === 'deck_proj_w1' ? fakeRuntime as any : undefined,
    );

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'slow active transport p2p prompt',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      180,
    );

    await waitForStatus(run.id, ['completed', 'timed_out'], 3_000);

    expect(fakeRuntime.send).toHaveBeenCalled();
    expect(fakeRuntime.drainPendingIfIdle).toHaveBeenCalled();
    expect(cancelStaleActiveTurnWithPending).not.toHaveBeenCalled();
    expect(fakeRuntime.cancel).not.toHaveBeenCalled();
  });

  it('drains a queued P2P prompt immediately when the transport runtime is already idle', async () => {
    const cancelStaleActiveTurnWithPending = vi.fn().mockReturnValue(false);
    const fakeRuntime = {
      send: vi.fn().mockReturnValue('queued'),
      pendingCount: 1,
      pendingVersion: 11,
      pendingMessages: ['queued p2p prompt'],
      pendingEntries: [{ clientMessageId: 'queued-p2p-2', text: 'queued p2p prompt' }],
      drainPendingIfIdle: vi.fn()
        .mockReturnValueOnce(true)
        .mockReturnValue(false),
      getDiagnosticSnapshot: vi.fn().mockReturnValue({
        status: 'idle',
        sending: false,
        pendingCount: 0,
        pendingVersion: 12,
        activeDispatchCount: 0,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: Date.now(),
        lastActivityAgeMs: 0,
      }),
      cancelStaleActiveTurnWithPending,
      cancel: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(getTransportRuntime).mockImplementation((session: string) =>
      session === 'deck_proj_w1' ? fakeRuntime as any : undefined,
    );

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'idle queued transport p2p prompt',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      180,
    );

    await waitForStatus(run.id, ['completed', 'timed_out'], 3_000);

    expect(fakeRuntime.send).toHaveBeenCalled();
    expect(fakeRuntime.drainPendingIfIdle).toHaveBeenCalledWith('p2p-discussion_section_prompt-post-send');
    expect(cancelStaleActiveTurnWithPending).not.toHaveBeenCalled();
    expect(fakeRuntime.cancel).not.toHaveBeenCalled();
  });

  it('serializes shared actor and share scope metadata for shared P2P runs', async () => {
    const sharedActor = {
      actorUserId: 'shared-user',
      actorDisplayName: 'Shared User',
      effectiveActorRole: 'participant',
      origin: 'shared-tab',
      actionId: 'share-p2p-serialize',
      primaryShareId: 'share-1',
      authorizedAt: 1_000,
      queuedAt: 1_001,
      snapshot: {
        target: { kind: 'main', serverId: 'srv-main', sessionName: 'deck_proj_brain' },
        effectiveRole: 'participant',
        historyCutoffAt: 900,
        authorizedAt: 1_000,
        primaryShareId: 'share-1',
        coveringShareIds: ['share-1'],
        nextCoverageRecheckAt: null,
      },
    };
    const shareScope = {
      target: { kind: 'main', serverId: 'srv-main', sessionName: 'deck_proj_brain' },
      historyCutoffAt: 900,
      primaryShareId: 'share-1',
      coveringShareIds: ['share-1'],
    };

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'shared projection',
      fileContents: [],
      serverLink: serverLinkMock as any,
      sharedActor: sharedActor as any,
      shareScope: shareScope as any,
    });

    expect(serializeP2pRun(run)).toMatchObject({
      sharedActor,
      shareScope,
    });
  });

  it('blocks manual P2P launch while the owning main session has an Auto Deliver lock', async () => {
    registerAutoDeliverP2pLock({
      runId: 'auto-run-1',
      owningMainSessionName: 'deck_proj',
      generation: 3,
      selectedTeamComboId: 'audit>review>plan',
    });

    await expect(startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'manual while auto deliver is active',
      fileContents: [],
      serverLink: serverLinkMock as any,
      launchOrigin: { kind: 'manual', commandId: 'manual-1' },
    })).rejects.toThrow('p2p_launch_blocked:auto_deliver_active:auto-run-1');
  });

  it('blocks force-like manual and OpenSpec preset launches while Auto Deliver owns the Team lane', async () => {
    registerAutoDeliverP2pLock({
      runId: 'auto-run-force',
      owningMainSessionName: 'deck_proj',
      generation: 3,
      selectedTeamComboId: 'audit>review>plan',
    });

    await expect(startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'manual force while auto deliver is active',
      fileContents: [],
      serverLink: serverLinkMock as any,
      launchOrigin: { kind: 'manual', commandId: 'manual-force-command' },
    })).rejects.toThrow('p2p_launch_blocked:auto_deliver_active:auto-run-force');

    await expect(startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'manual openspec preset while auto deliver is active',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedPresetKey: 'openspec',
      launchOrigin: { kind: 'manual', commandId: 'manual-openspec-preset' },
    })).rejects.toThrow('p2p_launch_blocked:auto_deliver_active:auto-run-force');
  });

  it('blocks manual P2P launched from a sub-session when the owning main session is locked', async () => {
    registerAutoDeliverP2pLock({
      runId: 'auto-run-sub',
      owningMainSessionName: 'deck_proj',
      generation: 5,
      selectedTeamComboId: 'audit>review>plan',
    });

    await expect(startP2pRun({
      initiatorSession: 'deck_sub_worker',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'manual sub-session launch while auto deliver is active',
      fileContents: [],
      serverLink: serverLinkMock as any,
      launchOrigin: { kind: 'manual', commandId: 'manual-sub-1' },
    })).rejects.toThrow('p2p_launch_blocked:auto_deliver_active:auto-run-sub');
  });

  it('restores normal manual Team launch behavior after the Auto Deliver lock is released', async () => {
    registerAutoDeliverP2pLock({
      runId: 'auto-run-release',
      owningMainSessionName: 'deck_proj',
      generation: 1,
      selectedTeamComboId: 'audit>review>plan',
    });

    await expect(startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'manual launch before release',
      fileContents: [],
      serverLink: serverLinkMock as any,
      launchOrigin: { kind: 'manual', commandId: 'manual-before-release' },
    })).rejects.toThrow('p2p_launch_blocked:auto_deliver_active:auto-run-release');

    expect(releaseAutoDeliverP2pLock('deck_proj', 'auto-run-release')).toBe(true);

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'manual launch after release',
      fileContents: [],
      serverLink: serverLinkMock as any,
      launchOrigin: { kind: 'manual', commandId: 'manual-after-release' },
    });

    expect(run.launchOrigin).toEqual({ kind: 'manual', commandId: 'manual-after-release' });
    expect(run.mainSession).toBe('deck_proj');
  });

  it('allows Auto Deliver-owned P2P launch when metadata matches the active lock', async () => {
    registerAutoDeliverP2pLock({
      runId: 'auto-run-2',
      owningMainSessionName: 'deck_proj',
      generation: 7,
      stage: 'spec_audit_repair',
      roundIndex: 1,
      selectedTeamComboId: 'audit>review>plan',
      activeOpenSpecPromptId: 'proposal_audit',
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'auto deliver audit-repair',
      fileContents: [],
      serverLink: serverLinkMock as any,
      launchOrigin: {
        kind: 'openspec_auto_deliver',
        commandId: 'auto-command-1',
        autoDeliver: {
          runId: 'auto-run-2',
          changeName: 'openspec-auto-delivery',
          owningMainSessionName: 'deck_proj',
          generation: 7,
          stage: 'spec_audit_repair',
          roundIndex: 1,
          attemptId: 'attempt-1',
          selectedTeamComboId: 'audit>review>plan',
          activeOpenSpecPromptId: 'proposal_audit',
        },
      },
    });

    expect(serializeP2pRun(run)).toMatchObject({
      launch_origin: {
        kind: 'openspec_auto_deliver',
        commandId: 'auto-command-1',
        autoDeliver: {
          runId: 'auto-run-2',
          changeName: 'openspec-auto-delivery',
          owningMainSessionName: 'deck_proj',
          generation: 7,
          stage: 'spec_audit_repair',
          roundIndex: 1,
          attemptId: 'attempt-1',
          selectedTeamComboId: 'audit>review>plan',
          activeOpenSpecPromptId: 'proposal_audit',
        },
      },
    });
  });

  it('removes legacy round hop artifacts after merging them into the main discussion file', async () => {
    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'legacy artifact cleanup',
      [],
      serverLinkMock as any,
    );

    const done = await waitForStatus(run.id, ['completed']);
    await waitForNoRoundHopArtifacts(tempProjectDir, done.id);
  });

  it('keeps legacy single-mode runs on the legacy payload path without advanced fields', async () => {
    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'legacy single mode',
      [],
      serverLinkMock as any,
    );

    const done = await waitForStatus(run.id, ['completed']);
    const payload = serializeP2pRun(done);

    expect(done.advancedP2pEnabled).toBe(false);
    expect(payload.advanced_p2p_enabled).toBeUndefined();
    expect(payload.helper_diagnostics).toBeUndefined();
    expect(payload.all_nodes?.length).toBeGreaterThan(0);
    expect(payload.mode_key).toBe('audit');
    expect(done.completedHops.map((hop) => hop.session)).toEqual(['deck_proj_w1']);
    expect(done.skippedHops).toEqual([]);
    expect(done.remainingTargets).toEqual([]);
  });

  it('restarts the full legacy combo pipeline for each selected cycle without advanced fields', async () => {
    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'brainstorm>discuss' as any }],
      'legacy combo mode',
      [],
      serverLinkMock as any,
      2,
      undefined,
      'brainstorm>discuss',
    );

    const done = await waitForStatus(run.id, ['completed']);
    const comboHops = done.hopStates.filter((hop) => hop.session === 'deck_proj_w1');

    expect(done.advancedP2pEnabled).toBe(false);
    expect(comboHops.map((hop) => hop.round_index)).toEqual([1, 2, 3, 4]);
    expect(comboHops.map((hop) => hop.mode)).toEqual(['brainstorm', 'discuss', 'brainstorm', 'discuss']);
    expect(done.completedHops.map((hop) => hop.session)).toEqual(['deck_proj_w1', 'deck_proj_w1', 'deck_proj_w1', 'deck_proj_w1']);
    expect(done.skippedHops).toEqual([]);
    expect(done.remainingTargets).toEqual([]);
    expect(done.resultSummary).toContain('Final Summary');
    const payload = serializeP2pRun(done);
    expect(payload.current_round).toBe(4);
    expect(payload.total_rounds).toBe(4);
    expect(payload.flow_cycle_current).toBe(2);
    expect(payload.flow_cycle_total).toBe(2);
    expect(payload.flow_step_current).toBe(2);
    expect(payload.flow_step_total).toBe(2);
    const content = await readFile(done.contextFilePath, 'utf8');
    expect(content.match(/Initial Analysis/g)?.length).toBe(4);
  });

  it('inlines original-request execution into each complete legacy combo-cycle summary and follows up to confirm', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'brain', transportConfig: embedSessionSupervisionSnapshot(null, { mode: 'off', pairEngine: 'legacy' }) };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      return null;
    });
    const confirmationPrompts: string[] = [];
    const inlineExecutionPrompts: string[] = [];
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      if (!prompt.includes('[P2P Discussion Task') && session === 'deck_proj_brain') {
        confirmationPrompts.push(prompt);
      }
      if (prompt.includes('[P2P Discussion Task')) {
        if (session === 'deck_proj_brain' && prompt.includes('Execution proof required')) {
          inlineExecutionPrompts.push(prompt);
        }
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
        await writeExecutionMarkerFromPrompt(prompt);
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      if (await writeExecutionMarkerFromPrompt(prompt)) {
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'brainstorm>discuss' as any }],
      'implement after every full combo cycle',
      [],
      serverLinkMock as any,
      2,
      undefined,
      'brainstorm>discuss',
    );

    await waitForStatus(run.id, ['completed']);
    expect(inlineExecutionPrompts).toHaveLength(2);
    expect(inlineExecutionPrompts.every((prompt) => prompt.includes('implement after every full combo cycle'))).toBe(true);
    expect(inlineExecutionPrompts.every((prompt) => !prompt.includes('Do NOT implement fixes'))).toBe(true);
    expect(confirmationPrompts).toHaveLength(2);
    expect(confirmationPrompts.every((prompt) => prompt.includes('Team execution follow-up verification'))).toBe(true);
    expect(confirmationPrompts.every((prompt) => prompt.includes('Do not just say it is done'))).toBe(true);
  });

  it('includes the previous cycle output in the next cycle participant kickoff prompt', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'brain', transportConfig: embedSessionSupervisionSnapshot(null, { mode: 'off', pairEngine: 'legacy' }) };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      return null;
    });
    const initialPrompts: string[] = [];
    const nextCycleHopPrompts: string[] = [];
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      if (session === 'deck_proj_brain' && /Add a new heading "## [^"]+ — Initial Analysis/.test(prompt)) {
        initialPrompts.push(prompt);
      }
      if (session === 'deck_proj_w1' && prompt.includes('Previous cycle audit scope')) {
        nextCycleHopPrompts.push(prompt);
      }
      if (prompt.includes('[P2P Discussion Task')) {
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session} for ${heading}.\n`, 'utf8');
        if (prompt.includes('Execution proof required')) {
          const markerPath = prompt.match(/write this exact JSON marker to: ([^\n]+)/)?.[1]?.trim();
          const markerBody = prompt.match(/Completed marker:\n```json\n([\s\S]*?)\n```/)?.[1];
          if (!markerPath || !markerBody) throw new Error(`No execution marker contract found in prompt: ${prompt}`);
          const marker = JSON.parse(markerBody) as Record<string, unknown>;
          marker.summary = `Cycle ${marker.cycleIndex} execution result`;
          marker.changedFiles = [`src/cycle-${marker.cycleIndex}.ts`];
          marker.tests = [`vitest cycle ${marker.cycleIndex}`];
          await writeFile(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
        }
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      if (await writeExecutionMarkerFromPrompt(prompt)) {
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'audit each previous cycle result',
      [],
      serverLinkMock as any,
      2,
      undefined,
      undefined,
      240,
    );

    await waitForStatus(run.id, ['completed'], 5000);
    expect(initialPrompts).toHaveLength(2);
    expect(initialPrompts[0]).not.toContain('Previous cycle audit scope');
    expect(initialPrompts[1]).toContain('Previous cycle audit scope');
    expect(initialPrompts[1]).toContain('review all previous round outputs and any implementation/execution evidence');
    expect(nextCycleHopPrompts).toHaveLength(1);
    expect(nextCycleHopPrompts[0]).toContain('Previous cycle audit scope');
    expect(nextCycleHopPrompts[0]).toContain('Treat cycle 1/2 outputs as the primary audit scope');
    expect(nextCycleHopPrompts[0]).toContain('P2P Original Request Execution Confirmed (cycle 1/2)');
    expect(nextCycleHopPrompts[0]).toContain('Summary: Cycle 1 execution result');
    expect(nextCycleHopPrompts[0]).toContain('File changes were reported by the execution marker; inspect the workspace for details.');
    expect(nextCycleHopPrompts[0]).not.toContain('Changed files: src/cycle-1.ts');
    expect(nextCycleHopPrompts[0]).toContain('Tests: vitest cycle 1');
  });

  it('times out instead of hanging when the post-summary execution turn never returns idle', async () => {
    autoWriteExecutionMarkers = false;
    let waitingOnExecution = false;
    detectStatusAsyncMock.mockImplementation(async (session: string) => (
      session === 'deck_proj_brain' && waitingOnExecution ? 'thinking' : 'idle'
    ));
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      if (prompt.includes('[P2P Discussion Task')) {
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        await appendFile(filePath, `\n## ${heading}\n\n${'Output '.repeat(120)} from ${session}.\n`, 'utf8');
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      waitingOnExecution = true;
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'execution never idles',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      120,
    );

    const done = await waitForStatus(run.id, ['timed_out'], 3000);
    expect(done.error).toContain('post_summary_execution_timeout');
  });

  it('advances post-summary execution from matching markers without waiting for idle', async () => {
    autoWriteExecutionMarkers = false;
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      if (prompt.includes('[P2P Discussion Task')) {
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
        if (prompt.includes('Execution proof required')) {
          await writeExecutionMarkerFromPrompt(prompt, true);
          return;
        }
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      if (prompt.includes('Execution proof required')) {
        await writeExecutionMarkerFromPrompt(prompt, true);
        return;
      }
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'marker completes without idle',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      1_000,
    );

    const done = await waitForStatus(run.id, ['completed'], 3000);
    expect(done.status).toBe('completed');
  });

  it('retries the post-summary execution prompt after idle until the marker appears', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'brain', transportConfig: embedSessionSupervisionSnapshot(null, { mode: 'off', pairEngine: 'legacy' }) };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      return null;
    });
    autoWriteExecutionMarkers = false;
    let executionAttempts = 0;
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      if (prompt.includes('[P2P Discussion Task')) {
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      executionAttempts += 1;
      if (executionAttempts >= 2) {
        await writeExecutionMarkerFromPrompt(prompt, true);
      }
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'retry execution until marker exists',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      240,
    );

    const done = await waitForStatus(run.id, ['completed'], 5000);
    expect(executionAttempts).toBeGreaterThanOrEqual(2);
    const content = await readFile(done.contextFilePath, 'utf8');
    expect(content).toContain('P2P Original Request Execution Confirmed');
    expect(content).toContain('Attempts: 3');
    expect(content).toContain('P2P Original Request Execution Reconfirmed');
  });

  it('fails closed when the initiator writes a matching failed execution marker', async () => {
    autoWriteExecutionMarkers = false;
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      if (prompt.includes('[P2P Discussion Task')) {
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
      } else {
        await writeFailedExecutionMarkerFromPrompt(prompt, 'implementation failed');
      }
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'failed marker should fail run',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      240,
    );

    const done = await waitForStatus(run.id, ['failed'], 5000);
    expect(done.error).toContain('post_summary_execution_failed');
    expect(done.error).toContain('implementation failed');
  });

  it.skipIf(isDarwin)('cleans stale orphan hop artifacts when a new run starts', async () => {
    const discussionsDir = join(tempProjectDir, '.imc', 'discussions');
    await mkdir(discussionsDir, { recursive: true });
    const orphan = join(discussionsDir, 'orphan.round9.hop9.md');
    await writeFile(orphan, 'stale', 'utf8');
    const old = new Date(Date.now() - (8 * 60 * 60_000));
    await utimes(orphan, old, old);

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'cleanup stale orphan',
      [],
      serverLinkMock as any,
    );

    await waitForStatus(run.id, ['completed']);
    await expect(access(orphan)).rejects.toBeTruthy();
  });
  it.skipIf(isDarwin)('does not delete recent hop artifacts for interrupted runs during orphan cleanup', async () => {
    const discussionsDir = join(tempProjectDir, '.imc', 'discussions');
    await mkdir(discussionsDir, { recursive: true });
    const runId = 'recentrun';
    const artifact = join(discussionsDir, `${runId}.round1.hop1.md`);
    const main = join(discussionsDir, `${runId}.md`);
    await writeFile(artifact, 'artifact', 'utf8');
    await writeFile(main, 'main', 'utf8');
    const old = new Date(Date.now() - (8 * 60 * 60_000));
    await utimes(artifact, old, old);
    await utimes(main, new Date(), new Date());

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'preserve recent interrupted artifacts',
      [],
      serverLinkMock as any,
    );

    await waitForStatus(run.id, ['completed']);
    await expect(access(artifact)).resolves.toBeUndefined();
  });

  it('dispatches phase-2 hops in parallel and waits for the barrier before summary', async () => {
    const events: Array<{ session: string; kind: 'dispatch' | 'idle'; at: number; seq: number }> = [];
    const idleSessions = new Set<string>();
    let eventSeq = 0;
    const recordEvent = (session: string, kind: 'dispatch' | 'idle') => {
      events.push({ session, kind, at: Date.now(), seq: ++eventSeq });
    };
    detectStatusAsyncMock.mockImplementation(async (session: string) => (idleSessions.has(session) ? 'idle' : 'running'));

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      if (prompt.includes('[P2P Discussion Task')) {
        idleSessions.delete(session);
        recordEvent(session, 'dispatch');
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        const delay = session === 'deck_proj_w2' ? 140 : session === 'deck_proj_w1' ? 40 : 20;
        setTimeout(async () => {
          await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
          await writeExecutionMarkerFromPrompt(prompt);
          idleSessions.add(session);
          recordEvent(session, 'idle');
          notifySessionIdle(session);
        }, delay);
        return;
      }
      if (await writeExecutionMarkerFromPrompt(prompt)) {
        setTimeout(() => notifySessionIdle(session), 20);
      }
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [
        { session: 'deck_proj_w1', mode: 'audit' },
        { session: 'deck_proj_w2', mode: 'review' },
      ],
      'review this',
      [],
      serverLinkMock as any,
    );

    const done = await waitForStatus(run.id, ['completed']);
    expect(done.status).toBe('completed');

    const w1Dispatch = events.find((e) => e.session === 'deck_proj_w1' && e.kind === 'dispatch');
    const w2Dispatch = events.find((e) => e.session === 'deck_proj_w2' && e.kind === 'dispatch');
    const summaryDispatch = events.filter((e) => e.session === 'deck_proj_brain' && e.kind === 'dispatch')[1];
    const w2Idle = events.find((e) => e.session === 'deck_proj_w2' && e.kind === 'idle');

    expect(w1Dispatch).toBeDefined();
    expect(w2Dispatch).toBeDefined();
    expect(summaryDispatch).toBeDefined();
    expect(w2Idle).toBeDefined();
    expect(Math.abs((w1Dispatch?.at ?? 0) - (w2Dispatch?.at ?? 0))).toBeLessThan(80);
    expect((summaryDispatch?.seq ?? 0)).toBeGreaterThan((w2Idle?.seq ?? 0));
  });

  it('inlines the original user request execution into the final summary prompt, then confirms it', async () => {
    const prompts: Array<{ session: string; prompt: string }> = [];

    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'brain', transportConfig: embedSessionSupervisionSnapshot(null, { mode: 'off', pairEngine: 'legacy' }) };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      return null;
    });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      prompts.push({ session, prompt });
      if (prompt.includes('[P2P Discussion Task')) {
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
        await writeExecutionMarkerFromPrompt(prompt);
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      if (await writeExecutionMarkerFromPrompt(prompt)) {
        setTimeout(() => notifySessionIdle(session), 20);
      }
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'implement the requested feature after the discussion',
      [],
      serverLinkMock as any,
    );

    await waitForStatus(run.id, ['completed']);

    const finalSummaryPrompt = prompts.find((entry) => entry.session === 'deck_proj_brain' && entry.prompt.includes('Final Summary'));
    expect(finalSummaryPrompt?.prompt).toContain('implement the requested feature after the discussion');
    expect(finalSummaryPrompt?.prompt).toContain('Do not stop at another discussion summary');
    expect(finalSummaryPrompt?.prompt).toContain('Execution proof required');
    expect(finalSummaryPrompt?.prompt).toContain(run.contextFilePath);
    const confirmationPrompts = prompts.filter((entry) => entry.session === 'deck_proj_brain' && !entry.prompt.includes('[P2P Discussion Task'));
    expect(confirmationPrompts).toHaveLength(1);
    expect(confirmationPrompts[0].prompt).toContain('Team execution follow-up verification');
    expect(confirmationPrompts[0].prompt).toContain('Do not just say it is done');
  });

  it('skips the post-summary execution gate for Auto Deliver-launched audit discussions', async () => {
    // Auto Deliver audit discussions are analysis-only: the repair turn (with
    // the must-fix checklist) and the acceptance scoring are dispatched by the
    // auto-deliver orchestrator AFTER this run completes. The generic
    // "execute the original request" gate would burn an extra execution turn
    // plus a follow-up confirmation turn on an audit-only request.
    const prompts: Array<{ session: string; prompt: string }> = [];

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      prompts.push({ session, prompt });
      if (prompt.includes('[P2P Discussion Task')) {
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
        await writeExecutionMarkerFromPrompt(prompt);
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      if (await writeExecutionMarkerFromPrompt(prompt)) {
        setTimeout(() => notifySessionIdle(session), 20);
      }
    });

    registerAutoDeliverP2pLock({
      runId: 'auto-run-gate-skip',
      owningMainSessionName: 'deck_proj',
      generation: 1,
      stage: 'spec_audit_repair',
      roundIndex: 1,
      selectedTeamComboId: 'audit',
      activeOpenSpecPromptId: 'proposal_audit',
    });
    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'auto deliver audit discussion — analysis only',
      fileContents: [],
      serverLink: serverLinkMock as any,
      // With the gate gone there is no full request restatement on the final
      // summary turn — output contracts (e.g. the repair scorecard section)
      // must be restated here and MUST land in the final summary prompt.
      finalSummaryExtraInstruction: 'include the exact heading "repair scorecard" with per-module baselines',
      launchOrigin: {
        kind: 'openspec_auto_deliver',
        commandId: 'auto-command-gate-skip',
        autoDeliver: {
          runId: 'auto-run-gate-skip',
          changeName: 'demo-change',
          owningMainSessionName: 'deck_proj',
          generation: 1,
          stage: 'spec_audit_repair',
          roundIndex: 1,
          attemptId: 'attempt-gate-skip',
          selectedTeamComboId: 'audit',
          activeOpenSpecPromptId: 'proposal_audit',
        },
      },
    });

    const done = await waitForStatus(run.id, ['completed']);
    expect(done.status).toBe('completed');

    const finalSummaryPrompt = prompts.find((entry) => entry.session === 'deck_proj_brain' && entry.prompt.includes('Final Summary'));
    expect(finalSummaryPrompt).toBeDefined();
    // No inline execution block in the final summary…
    expect(finalSummaryPrompt?.prompt).not.toContain('Execution proof required');
    expect(finalSummaryPrompt?.prompt).not.toContain('directly execute the user');
    // …and no follow-up verification turn at all.
    expect(prompts.some((entry) => entry.prompt.includes('Team execution follow-up verification'))).toBe(false);
    // The caller-supplied output contract IS restated on the final summary.
    expect(finalSummaryPrompt?.prompt).toContain('include the exact heading "repair scorecard" with per-module baselines');
  });

  it('appends finalSummaryExtraInstruction to the legacy final summary alongside the inline execution block', async () => {
    // Manual runs keep the execution gate; the extra instruction must coexist
    // with (not replace) the inline execution block.
    const prompts: Array<{ session: string; prompt: string }> = [];

    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'brain', transportConfig: embedSessionSupervisionSnapshot(null, { mode: 'off', pairEngine: 'legacy' }) };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      return null;
    });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      prompts.push({ session, prompt });
      if (prompt.includes('[P2P Discussion Task')) {
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
        await writeExecutionMarkerFromPrompt(prompt);
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      if (await writeExecutionMarkerFromPrompt(prompt)) {
        setTimeout(() => notifySessionIdle(session), 20);
      }
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'manual run with a final summary output contract',
      fileContents: [],
      serverLink: serverLinkMock as any,
      finalSummaryExtraInstruction: 'final summary MUST include the section "output contract lock"',
    });

    const done = await waitForStatus(run.id, ['completed']);
    expect(done.status).toBe('completed');

    const finalSummaryPrompt = prompts.find((entry) => entry.session === 'deck_proj_brain' && entry.prompt.includes('Final Summary'));
    expect(finalSummaryPrompt?.prompt).toContain('final summary MUST include the section "output contract lock"');
    expect(finalSummaryPrompt?.prompt).toContain('Execution proof required');
  });

  it('appends finalSummaryExtraInstruction to the workflow-path final summary', async () => {
    // The advanced/workflow flow builds its final summary through a different
    // code path than the legacy combo loop — lock the restatement there too.
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      return null;
    });
    const prompts: Array<{ session: string; prompt: string }> = [];

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      prompts.push({ session, prompt });
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
      await writeExecutionMarkerFromPrompt(prompt);
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'workflow run with a final summary output contract',
      fileContents: [],
      serverLink: serverLinkMock as any,
      finalSummaryExtraInstruction: 'final summary MUST include the section "output contract lock"',
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
      ],
    });

    const done = await waitForStatus(run.id, ['completed'], 15_000);
    expect(done.status).toBe('completed');

    const finalSummaryPrompt = prompts.find((entry) => entry.session === 'deck_proj_brain' && entry.prompt.includes('Final Summary'));
    expect(finalSummaryPrompt?.prompt).toContain('final summary MUST include the section "output contract lock"');
  });

  it('retains completed hop evidence with best-effort fallback when exact baseline slicing is not possible', async () => {
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      if (session === 'deck_proj_w1') {
        await writeFile(filePath, `## ${heading}\n\n${'REWRITTEN-FINDING '.repeat(200)}\n`, 'utf8');
      } else {
        await appendFile(filePath, `\n## ${heading}\n\nSUMMARY:${session}\n`, 'utf8');
      }
      await writeExecutionMarkerFromPrompt(prompt);
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'fallback evidence',
      [],
      serverLinkMock as any,
    );

    const done = await waitForStatus(run.id, ['completed']);
    const content = await readFile(done.contextFilePath, 'utf8');
    expect(content).toContain('REWRITTEN-FINDING');
    expect(content).toMatch(/Final Summary|Round 1\/1 Summary/);
  });

  it('collects completed hop evidence into the main file in hop order before summary', async () => {
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      const body = session === 'deck_proj_w1'
        ? 'FIRST-HOP-FINDING'
        : session === 'deck_proj_w2'
          ? 'SECOND-HOP-FINDING'
          : `SUMMARY:${session}`;
      await appendFile(filePath, `\n## ${heading}\n\n${body}\n`, 'utf8');
      await writeExecutionMarkerFromPrompt(prompt);
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [
        { session: 'deck_proj_w1', mode: 'audit' },
        { session: 'deck_proj_w2', mode: 'audit' },
      ],
      'collect findings',
      [],
      serverLinkMock as any,
    );

    const done = await waitForStatus(run.id, ['completed']);
    const content = await readFile(done.contextFilePath, 'utf8');
    expect(content).toContain('FIRST-HOP-FINDING');
    expect(content).toContain('SECOND-HOP-FINDING');
    expect(content.indexOf('FIRST-HOP-FINDING')).toBeLessThan(content.indexOf('SECOND-HOP-FINDING'));
    expect(content).toMatch(/Final Summary|Round 1\/1 Summary/);
  });

  it('still enters summary when zero hops complete in a round', async () => {
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      if (await writeExecutionMarkerFromPrompt(prompt)) {
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      if (session === 'deck_proj_brain') {
        await appendFile(filePath, `\n## ${heading}\n\nEMPTY-EVIDENCE-SUMMARY\n`, 'utf8');
      }
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [
        { session: 'deck_proj_w1', mode: 'audit' },
        { session: 'deck_proj_w2', mode: 'audit' },
      ],
      'zero completed case',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      120,
    );

    const done = await waitForStatus(run.id, ['completed']);
    const content = await readFile(done.contextFilePath, 'utf8');
    expect(content).toContain('EMPTY-EVIDENCE-SUMMARY');
    expect(content).not.toContain('deck_proj_w1');
    expect(content).not.toContain('deck_proj_w2');
    expect(done.hopStates.every((h) => h.status !== 'completed')).toBe(true);
    expect(done.summaryPhase).toBe('completed');
  });

  it('completes the discussion when a single hop times out', async () => {
    detectStatusAsyncMock.mockImplementation(async (session: string) => (
      session === 'deck_proj_w1' ? 'running' : 'idle'
    ));
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      if (session === 'deck_proj_w1') return;
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nBRAIN-${session}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'single hop timeout should not fail the run',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      120,
    );

    const done = await waitForStatus(run.id, ['completed']);
    expect(done.status).toBe('completed');
    expect(done.hopStates).toHaveLength(1);
    expect(done.hopStates[0].status).toBe('timed_out');
    expect(done.summaryPhase).toBe('completed');
    const content = await readFile(done.contextFilePath, 'utf8');
    expect(content).toContain('BRAIN-deck_proj_brain');
  });

  it('preserves completed evidence and still summarizes on partial hop failure', async () => {
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      if (session === 'deck_proj_w2') {
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      await appendFile(filePath, `\n## ${heading}\n\nSUCCESS-${session}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    // A too-tight hopTimeoutMs doesn't just fail deck_proj_w2's hop fast (the
    // intent here) -- it also caps deck_proj_w1's post-summary execution
    // confirmation gate at hopTimeoutMs * 3 (see runPostSummaryExecutionConfirmationGate
    // in src/daemon/p2p-orchestrator.ts). At 120ms that gate's 360ms deadline
    // is well inside normal scheduling/polling overhead on a loaded CI runner
    // (observed up to ~0.5s, see the sibling "does not double the configured
    // timeout" fix), so deck_proj_w1's own successful hop can spuriously time
    // out the whole run before it ever reaches 'completed'. This test asserts
    // only final outcome, not wall-clock, so there's no reason to keep it
    // tight -- match the sibling test's contention-tolerant value.
    const hopTimeoutMs = 2000;
    const run = await startP2pRun(
      'deck_proj_brain',
      [
        { session: 'deck_proj_w1', mode: 'audit' },
        { session: 'deck_proj_w2', mode: 'audit' },
      ],
      'partial failure case',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      hopTimeoutMs,
    );

    const done = await waitForStatus(run.id, ['completed'], 15000);
    const content = await readFile(done.contextFilePath, 'utf8');
    expect(content).toContain('SUCCESS-deck_proj_w1');
    expect(content).not.toContain('SUCCESS-deck_proj_w2');

    const payload = serializeP2pRun(done);
    expect(payload.hop_counts?.completed).toBe(1);
    expect(payload.hop_counts?.failed || payload.hop_counts?.timed_out).toBeGreaterThanOrEqual(1);
    expect(payload.summary_phase).toBe('completed');
  });

  it('does not fail the whole run when the initiator goes idle without writing', async () => {
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      if (session === 'deck_proj_brain') {
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      await appendFile(filePath, `\n## ${heading}\n\nSUCCESS-${session}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'initiator idle without file change should not fail run',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      120,
    );

    const done = await waitForStatus(run.id, ['completed']);
    expect(done.status).toBe('completed');
    expect(done.skippedHops).toContain('deck_proj_brain');
    expect(done.hopStates.some((hop) => hop.session === 'deck_proj_w1' && hop.status === 'completed')).toBe(true);
    const content = await readFile(done.contextFilePath, 'utf8');
    expect(content).toContain('SUCCESS-deck_proj_w1');
  });

  it('does not double the configured timeout for required initiator hops', async () => {
    _setIdlePollMs(10);
    _setGracePeriodMs(20);
    _setMinProcessingMs(0);
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      if (await writeExecutionMarkerFromPrompt(prompt)) {
        setTimeout(() => notifySessionIdle(session), 5);
        return;
      }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      if (session === 'deck_proj_brain' && heading.includes('Initial Analysis')) {
        setTimeout(() => notifySessionIdle(session), 5);
        return;
      }
      await appendFile(filePath, `\n## ${heading}\n\nSUCCESS-${session}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 5);
    });

    // Regression: a required initiator hop that never writes its marker must
    // time out ONCE (hopTimeoutMs), not twice (an earlier bug doubled it). This
    // can only be observed via wall-clock, so use a LARGE hop timeout: fixed
    // scheduling/polling overhead on a loaded CI runner (observed up to ~0.5s,
    // occasionally more) must stay well below the 1×/2× gap. At 2s the correct
    // (1×) run lands near ~2s+overhead and the doubled (2×) bug near ~4s;
    // asserting < 1.7× (3.4s) leaves wide margin on both sides and is
    // contention-proof. The old 220ms/420ms bound flaked because fixed overhead
    // alone (~0.5s) already exceeded the 200ms 1×/2× gap.
    const hopTimeoutMs = 2000;
    const startedAt = Date.now();
    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'initiator timeout should not be multiplied',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      hopTimeoutMs,
    );

    // Cap comfortably above the doubled-timeout (buggy) duration so even a
    // regression still completes and is measured here, instead of tripping
    // this wait and masking the real assertion below.
    const done = await waitForStatus(run.id, ['completed'], 9000);
    const elapsedMs = Date.now() - startedAt;
    expect(done.skippedHops).toContain('deck_proj_brain');
    expect(elapsedMs).toBeLessThan(hopTimeoutMs * 1.7);
  });

  it('uses isolated cross-project hop copies and copies completed artifacts back to the main project hop file', async () => {
    await mkdir(join(tempProjectDir, 'other'), { recursive: true });
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      if (name === 'deck_proj_w2') return { agentType: 'claude-code', projectDir: join(tempProjectDir, 'other'), parentSession: undefined, label: 'w2' };
      return null;
    });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nCROSS-PROJECT-${session}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w2', mode: 'audit' }],
      'cross project',
      [],
      serverLinkMock as any,
    );

    const done = await waitForStatus(run.id, ['completed']);
    const hop = done.hopStates.find((h) => h.session === 'deck_proj_w2');
    expect(hop).toBeDefined();
    expect(hop?.working_path).toContain(join(tempProjectDir, 'other'));
    expect(hop?.artifact_path).toContain(tempProjectDir);
    await expect(access(hop!.artifact_path)).rejects.toBeTruthy();
    const main = await readFile(done.contextFilePath, 'utf8');
    expect(main).toContain('CROSS-PROJECT-deck_proj_w2');
  });

  it('cancellation preserves completed hop outcomes and cancels unfinished hops', async () => {
    let resolveW1Completed!: () => void;
    const w1Completed = new Promise<void>((resolve) => { resolveW1Completed = resolve; });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      if (session === 'deck_proj_w1') {
        setTimeout(async () => {
          await appendFile(filePath, `\n## ${heading}\n\nDONE-${session}\n`, 'utf8');
          notifySessionIdle(session);
          resolveW1Completed();
        }, 20);
        return;
      }
      if (session === 'deck_proj_w2') {
        return;
      }
      await appendFile(filePath, `\n## ${heading}\n\nINIT-${session}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [
        { session: 'deck_proj_w1', mode: 'audit' },
        { session: 'deck_proj_w2', mode: 'audit' },
      ],
      'cancel case',
      [],
      serverLinkMock as any,
    );

    await Promise.race([
      w1Completed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('w1 did not complete before cancellation test timeout')), 1000)),
    ]);
    const start = Date.now();
    while (Date.now() - start < 1000 && !run.hopStates.some((h) => h.session === 'deck_proj_w1' && h.status === 'completed')) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(run.hopStates.some((h) => h.session === 'deck_proj_w1' && h.status === 'completed')).toBe(true);
    const cancelled = await cancelP2pRun(run.id, serverLinkMock as any);
    expect(cancelled).toBe(true);

    await new Promise((r) => setTimeout(r, 80));
    expect(run.status).toBe('cancelled');
    const completedSessions = run.hopStates.filter((h) => h.status === 'completed').map((h) => h.session);
    const cancelledSessions = run.hopStates.filter((h) => h.status === 'cancelled').map((h) => h.session);
    expect(completedSessions).toContain('deck_proj_w1');
    expect(cancelledSessions).toContain('deck_proj_w2');
    expect(sendKeyMock).toHaveBeenCalled();
  });

  it('treats cancel on a terminal run as close and removes it from memory', async () => {
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      if (session === 'deck_proj_w1') return;
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nBRAIN-${session}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'close failed/timed-out p2p',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      120,
    );

    await waitForStatus(run.id, ['completed']);
    expect(getP2pRun(run.id)?.status).toBe('completed');

    const closed = await cancelP2pRun(run.id, serverLinkMock as any);
    expect(closed).toBe(true);
    expect(getP2pRun(run.id)).toBeUndefined();
  });

  it('emits additive hop/run payload fields without breaking legacy fields', async () => {
    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'payload shape',
      [],
      serverLinkMock as any,
    );

    const done = await waitForStatus(run.id, ['completed']);
    const payload = serializeP2pRun(done);

    expect(payload.status).toBe('completed');
    expect(payload.mode_key).toBe('audit');
    expect(payload.active_phase).toBeUndefined();
    expect(Array.isArray(payload.all_nodes)).toBe(true);
    expect(Array.isArray(payload.hop_states)).toBe(true);
    expect(payload.run_phase).toBe('completed');
    expect(payload.summary_phase).toBe('completed');
    expect(payload.hop_counts?.completed).toBeGreaterThanOrEqual(1);
  });

  it('waits for final idle content instead of completing on the first streamed heading', async () => {
    let pendingFinalWrites = 0;
    detectStatusAsyncMock.mockImplementation(async () => (pendingFinalWrites === 0 ? 'idle' : 'thinking'));
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      if (prompt.includes('[P2P Discussion Task')) {
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        pendingFinalWrites += 1;
        await appendFile(filePath, `\n## ${heading}\n\npartial streaming text\n`, 'utf8');
        await writeExecutionMarkerFromPrompt(prompt);
        setTimeout(() => {
          void appendFile(filePath, 'FINAL ANSWER TEXT\n', 'utf8').then(() => {
            pendingFinalWrites -= 1;
            notifySessionIdle(session);
          });
        }, 2400);
        return;
      }
      if (await writeExecutionMarkerFromPrompt(prompt)) {
        setTimeout(() => notifySessionIdle(session), 20);
      }
    });

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'wait for final text',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      5000,
    );

    const done = await waitForStatus(run.id, ['completed'], 10_000);
    const content = await readFile(done.contextFilePath, 'utf8');
    expect(content).toContain('FINAL ANSWER TEXT');
  }, 12_000);

  it('uses SDK transport runtime state instead of tmux detection when completing P2P hops', async () => {
    detectStatusAsyncMock.mockResolvedValue('thinking');
    const runtimes = new Map<string, Record<string, unknown>>([
      ['deck_proj_brain', makeFakeTransportRuntime('deck_proj_brain')],
      ['deck_proj_w1', makeFakeTransportRuntime('deck_proj_w1')],
    ]);
    vi.mocked(getTransportRuntime).mockImplementation((session: string) => runtimes.get(session) as any);

    const run = await startP2pRun(
      'deck_proj_brain',
      [{ session: 'deck_proj_w1', mode: 'audit' }],
      'transport runtime idle should settle p2p',
      [],
      serverLinkMock as any,
      1,
      undefined,
      undefined,
      500,
    );

    const done = await waitForStatus(run.id, ['completed'], 3000);
    expect(done.status).toBe('completed');
    expect(detectStatusAsyncMock).not.toHaveBeenCalled();
  });

  it('preserves the active run phase when an advanced whole-run timeout fires', async () => {
    let runId = '';
    sendKeysDelayedEnterMock.mockImplementationOnce(async (session: string, prompt: string) => {
      if (await writeExecutionMarkerFromPrompt(prompt)) {
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nSlow output from ${session}.\n`, 'utf8');
      setTimeout(() => {
        const current = getP2pRun(runId);
        if (current) current.deadlineAt = Date.now() - 1;
        notifySessionIdle(session);
      }, 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'timeout before final summary',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRunTimeoutMs: 10,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
      ],
    });
    runId = run.id;

    const done = await waitForStatus(run.id, ['timed_out'], 15_000);
    const payload = serializeP2pRun(done);

    expect(payload.status).toBe('timed_out');
    expect(payload.run_phase).toBe('round_execution');
    expect(payload.summary_phase).toBeNull();
    expect(payload.error).toContain('advanced_run_timeout');
  }, 20_000);

  it('serializes helper diagnostics only for advanced runs with the documented shape', () => {
    const timestamp = Date.now();
    const run: P2pRun = {
      id: 'run_helper_diag',
      discussionId: 'disc_helper_diag',
      mainSession: 'deck_proj_brain',
      initiatorSession: 'deck_proj_brain',
      currentTargetSession: null,
      finalReturnSession: 'deck_proj_brain',
      remainingTargets: [],
      totalTargets: 0,
      mode: 'plan',
      status: 'running',
      runPhase: 'round_execution',
      summaryPhase: null,
      activePhase: 'hop',
      contextFilePath: '/tmp/run_helper_diag.md',
      userText: 'helper diagnostics payload',
      timeoutMs: 120000,
      resultSummary: null,
      strictAuthoritativeResult: null,
      completedHops: [],
      skippedHops: [],
      error: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
      rounds: 1,
      currentRound: 1,
      allTargets: [],
      extraPrompt: '',
      hopStartedAt: Date.now(),
      hopStates: [],
      activeTargetSessions: [],
      advancedP2pEnabled: true,
      resolvedRounds: [],
      helperEligibleSnapshot: [],
      contextReducer: undefined,
      advancedRunTimeoutMs: undefined,
      deadlineAt: null,
      currentRoundId: 'implementation',
      currentExecutionStep: 2,
      currentRoundAttempt: 3,
      roundAttemptCounts: { implementation: 3 },
      roundJumpCounts: {},
      routingHistory: [],
      helperDiagnostics: [
        {
          code: 'P2P_HELPER_FALLBACK_FAILED',
          attempt: 3,
          sourceSession: 'deck_sub_helper',
          templateSession: 'deck_proj_brain',
          fallbackSession: 'deck_sub_helper',
          timestamp,
          message: 'fallback session timed out',
        },
      ],
      _cancelled: false,
    };

    const payload = serializeP2pRun(run);

    expect(payload.helper_diagnostics).toEqual([
      {
        code: 'P2P_HELPER_FALLBACK_FAILED',
        attempt: 3,
        sourceSession: 'deck_sub_helper',
        templateSession: 'deck_proj_brain',
        fallbackSession: 'deck_sub_helper',
        timestamp,
        message: 'fallback session timed out',
      },
    ]);

    const legacyPayload = serializeP2pRun({
      ...run,
      id: 'run_helper_diag_legacy',
      advancedP2pEnabled: false,
    });
    expect(legacyPayload.helper_diagnostics).toBeUndefined();
  });

  it('serializes the latest routing step for looped advanced rounds', () => {
    const run: P2pRun = {
      id: 'run_advanced_latest_step',
      discussionId: 'disc_latest_step',
      mainSession: 'deck_proj_brain',
      initiatorSession: 'deck_proj_brain',
      currentTargetSession: null,
      finalReturnSession: 'deck_proj_brain',
      remainingTargets: [],
      totalTargets: 0,
      mode: 'discuss',
      status: 'running',
      runPhase: 'round_execution',
      summaryPhase: null,
      activePhase: 'hop',
      contextFilePath: '/tmp/run_advanced_latest_step.md',
      userText: 'latest step serialization',
      timeoutMs: 120000,
      resultSummary: null,
      strictAuthoritativeResult: null,
      completedHops: [],
      skippedHops: [],
      error: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
      rounds: 2,
      currentRound: 1,
      allTargets: [],
      extraPrompt: '',
      hopStartedAt: Date.now(),
      hopStates: [],
      activeTargetSessions: [],
      advancedP2pEnabled: true,
      resolvedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'multi_dispatch',
          permissionScope: 'implementation',
          promptSuffix: '',
          timeoutMs: 60_000,
          requiresVerdict: false,
          allowRouting: false,
          jumpRule: null,
          output: { kind: 'discussion_append' },
          helperTask: null,
          modeKey: 'discuss',
          verdictPolicy: 'none',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'single_main',
          permissionScope: 'analysis_only',
          promptSuffix: '',
          timeoutMs: 60_000,
          requiresVerdict: true,
          allowRouting: true,
          jumpRule: {
            targetRoundId: 'implementation',
            marker: 'REWORK',
            minTriggers: 0,
            maxTriggers: 2,
          },
          output: { kind: 'discussion_append' },
          helperTask: null,
          modeKey: 'audit',
          verdictPolicy: 'smart_gate',
        },
      ],
      helperEligibleSnapshot: ['deck_proj_brain'],
      contextReducer: undefined,
      advancedRunTimeoutMs: undefined,
      deadlineAt: null,
      currentRoundId: 'implementation',
      currentExecutionStep: 5,
      currentRoundAttempt: 3,
      roundAttemptCounts: {
        implementation: 3,
        implementation_audit: 2,
      },
      roundJumpCounts: {
        implementation_audit: 2,
      },
      routingHistory: [
        {
          fromRoundId: 'implementation_audit',
          toRoundId: 'implementation',
          trigger: 'REWORK',
          atStep: 3,
          atAttempt: 1,
          timestamp: 1,
        },
        {
          fromRoundId: 'implementation_audit',
          toRoundId: 'implementation',
          trigger: 'REWORK',
          atStep: 5,
          atAttempt: 2,
          timestamp: 2,
        },
      ],
      helperDiagnostics: [],
      _cancelled: false,
    };

    const payload = serializeP2pRun(run);

    expect(payload.advanced_nodes?.find((node) => node.id === 'implementation')).toMatchObject({
      attempt: 3,
      step: 5,
    });
  });

  it('projects all active hops into all_nodes for parallel round progress', () => {
    const run: P2pRun = {
      id: 'run_parallel',
      discussionId: 'disc_parallel',
      mainSession: 'deck_proj_brain',
      initiatorSession: 'deck_proj_brain',
      currentTargetSession: 'deck_proj_w1',
      finalReturnSession: 'deck_proj_brain',
      remainingTargets: [
        { session: 'deck_proj_w1', mode: 'audit' },
        { session: 'deck_proj_w2', mode: 'review' },
      ],
      totalTargets: 2,
      mode: 'discuss',
      status: 'running',
      runPhase: 'round_execution',
      summaryPhase: null,
      activePhase: 'hop',
      contextFilePath: '/tmp/run_parallel.md',
      userText: 'parallel progress',
      timeoutMs: 120000,
      resultSummary: null,
      strictAuthoritativeResult: null,
      completedHops: [],
      skippedHops: [],
      error: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
      rounds: 1,
      currentRound: 1,
      allTargets: [
        { session: 'deck_proj_w1', mode: 'audit' },
        { session: 'deck_proj_w2', mode: 'review' },
      ],
      extraPrompt: '',
      hopStartedAt: Date.now(),
      hopStates: [
        {
          hop_index: 1,
          round_index: 1,
          session: 'deck_proj_w1',
          mode: 'audit',
          status: 'running',
          started_at: Date.now(),
          completed_at: null,
          error: null,
          output_path: null,
          section_header: 'W1',
          artifact_path: '/tmp/run_parallel.round1.hop1.md',
          working_path: null,
          baseline_size: 0,
          baseline_content: '',
        },
        {
          hop_index: 2,
          round_index: 1,
          session: 'deck_proj_w2',
          mode: 'review',
          status: 'dispatched',
          started_at: Date.now(),
          completed_at: null,
          error: null,
          output_path: null,
          section_header: 'W2',
          artifact_path: '/tmp/run_parallel.round1.hop2.md',
          working_path: null,
          baseline_size: 0,
          baseline_content: '',
        },
      ],
      activeTargetSessions: ['deck_proj_w1', 'deck_proj_w2'],
      _cancelled: false,
    };

    const payload = serializeP2pRun(run);
    const activeNodes = payload.all_nodes?.filter((node) => node.phase === 'hop' && node.status === 'active') ?? [];
    const pendingNodes = payload.all_nodes?.filter((node) => node.phase === 'hop' && node.status === 'pending') ?? [];

    expect(activeNodes.map((node) => node.session)).toEqual(['deck_proj_w1', 'deck_proj_w2']);
    expect(pendingNodes).toHaveLength(0);
    expect(payload.current_target_session).toBe('deck_proj_w1');
    expect(payload.active_hop_number).toBe(1);
  });

  it('falls back to an sdk child helper when the primary reducer session fails', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      if (name === 'deck_sub_helper') return { agentType: 'qwen', projectDir: tempProjectDir, parentSession: 'deck_proj_brain', label: 'helper' };
      return null;
    });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      if (prompt.includes('[P2P Helper Task') && session === 'deck_proj_brain') {
        throw new Error('primary reducer unavailable');
      }
      const filePath = [...prompt.matchAll(/\/\S+?\.md/g)].at(-1)?.[0] ?? pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_sub_helper', mode: 'audit' }],
      userText: 'x'.repeat(40_000),
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
      ],
      contextReducer: {
        mode: 'reuse_existing_session',
        sessionName: 'deck_proj_brain',
      },
    });

    const done = await waitForStatus(run.id, ['completed'], 15_000);
    expect(done.status).toBe('completed');
    expect(done.helperEligibleSnapshot).toEqual([
      { sessionName: 'deck_proj_brain', agentType: 'claude-code-sdk', parentSession: null },
      { sessionName: 'deck_sub_helper', agentType: 'qwen', parentSession: 'deck_proj_brain' },
    ]);
    expect(done.helperDiagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'P2P_HELPER_PRIMARY_FAILED',
        sourceSession: 'deck_proj_brain',
      }),
    ]));
    const reducerPath = join(tempProjectDir, '.imc', 'discussions', `${done.id}.reducer.1.md`);
    await expect(access(reducerPath)).rejects.toThrow();
    expect(done.error).toBeNull();
  }, 15_000);

  it('cleans up clone-mode temporary sdk helper sessions after reducer use', async () => {
    let helperName: string | null = null;
    const runtimeBySession = new Map<string, any>([
      ['deck_proj_brain', makeFakeTransportRuntime('deck_proj_brain')],
    ]);
    vi.mocked(getTransportRuntime).mockImplementation((session: string) => runtimeBySession.get(session));
    launchTransportSessionMock.mockImplementation(async (opts: any) => {
      helperName = opts.name;
      runtimeBySession.set(opts.name, makeFakeTransportRuntime(opts.name));
    });
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') {
        return {
          agentType: 'claude-code-sdk',
          runtimeType: 'transport',
          projectDir: tempProjectDir,
          projectName: 'proj',
          parentSession: undefined,
          label: 'brain',
          requestedModel: 'claude-sonnet',
          transportConfig: { source: 'test' },
        };
      }
      if (helperName && name === helperName) {
        return {
          agentType: 'claude-code-sdk',
          runtimeType: 'transport',
          projectDir: tempProjectDir,
          projectName: 'proj',
          parentSession: 'deck_proj_brain',
          label: helperName,
          requestedModel: 'claude-sonnet',
          transportConfig: { source: 'test' },
        };
      }
      return null;
    });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = [...prompt.matchAll(/\/\S+?\.md/g)].at(-1)?.[0] ?? pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: `clone sdk helper cleanup ${'x'.repeat(40_000)}`,
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
      ],
      contextReducer: {
        mode: 'clone_sdk_session',
        templateSession: 'deck_proj_brain',
      },
    });

    const done = await waitForStatus(run.id, ['completed'], 15_000);
    expect(done.status).toBe('completed');
    expect(launchTransportSessionMock).toHaveBeenCalledTimes(1);
    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith(helperName);
  }, 20_000);

  it('fails the run when both the primary reducer path and fallback child fail', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      if (name === 'deck_sub_helper') return { agentType: 'qwen', projectDir: tempProjectDir, parentSession: 'deck_proj_brain', label: 'helper' };
      return null;
    });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      if (prompt.includes('[P2P Helper Task')) {
        throw new Error(`helper failed for ${session}`);
      }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_sub_helper', mode: 'audit' }],
      userText: 'x'.repeat(40_000),
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
      ],
      contextReducer: {
        mode: 'reuse_existing_session',
        sessionName: 'deck_proj_brain',
      },
    });

    const done = await waitForStatus(run.id, ['failed'], 15_000);
    expect(done.error).toContain('helper_fallback_failed:deck_sub_helper');
    expect(done.helperDiagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'P2P_HELPER_PRIMARY_FAILED', sourceSession: 'deck_proj_brain' }),
      expect.objectContaining({ code: 'P2P_HELPER_FALLBACK_FAILED', sourceSession: 'deck_sub_helper' }),
    ]));
  }, 20_000);

  it('filters cli participants out of the advanced helper snapshot stored on the run', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      if (name === 'deck_sub_helper') return { agentType: 'qwen', projectDir: tempProjectDir, parentSession: 'deck_proj_brain', label: 'helper' };
      if (name === 'deck_proj_cli') return { agentType: 'codex', projectDir: tempProjectDir, parentSession: undefined, label: 'cli' };
      return null;
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [
        { session: 'deck_sub_helper', mode: 'audit' },
        { session: 'deck_proj_cli', mode: 'review' },
      ],
      userText: 'helper snapshot should stay sdk-only',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
      ],
      contextReducer: {
        mode: 'clone_sdk_session',
        templateSession: 'deck_proj_brain',
      },
    });

    expect(run.helperEligibleSnapshot).toEqual([
      { sessionName: 'deck_proj_brain', agentType: 'claude-code-sdk', parentSession: null },
      { sessionName: 'deck_sub_helper', agentType: 'qwen', parentSession: 'deck_proj_brain' },
    ]);

    await cancelP2pRun(run.id, serverLinkMock as any);
  });

  it('fails before creating a run when advanced config is rejected by the resolver', async () => {
    const beforeIds = listP2pRuns().map((run) => run.id);

    await expect(startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'invalid advanced config should not start',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'single_main',
          permissionScope: 'analysis_only',
          verdictPolicy: 'smart_gate',
          jumpRule: {
            targetRoundId: 'implementation_audit',
            marker: 'REWORK',
            minTriggers: 0,
            maxTriggers: 2,
          },
        },
      ],
    })).rejects.toThrow(/jump backward/i);

    expect(listP2pRuns().map((run) => run.id)).toEqual(beforeIds);
  });

  it('launches and tears down clone-mode helper sessions', async () => {
    const runtimeBySession = new Map<string, any>([
      ['deck_proj_brain', makeFakeTransportRuntime('deck_proj_brain')],
    ]);
    vi.mocked(getTransportRuntime).mockImplementation((session: string) => runtimeBySession.get(session));
    launchTransportSessionMock.mockImplementation(async (opts: any) => {
      runtimeBySession.set(opts.name, makeFakeTransportRuntime(opts.name));
    });
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return {
        agentType: 'claude-code-sdk',
        runtimeType: 'transport',
        projectDir: tempProjectDir,
        parentSession: undefined,
        label: 'brain',
        projectName: 'proj',
        requestedModel: 'claude-sonnet',
        activeModel: 'claude-sonnet',
        transportConfig: { baseUrl: 'http://localhost:1234' },
        effort: 'high',
      };
      if (name === 'deck_sub_helper') return { agentType: 'qwen', projectDir: tempProjectDir, parentSession: 'deck_proj_brain', label: 'helper' };
      return null;
    });

    let helperSessionName = '';
    launchTransportSessionMock.mockImplementation(async (opts: any) => {
      helperSessionName = opts.name;
      return undefined;
    });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = [...prompt.matchAll(/\/\S+?\.md/g)].at(-1)?.[0] ?? pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_sub_helper', mode: 'audit' }],
      userText: 'x'.repeat(40_000),
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
      ],
      contextReducer: {
        mode: 'clone_sdk_session',
        templateSession: 'deck_proj_brain',
      },
    });

    const done = await waitForStatus(run.id, ['completed'], 15_000);
    expect(done.status).toBe('completed');
    expect(launchTransportSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      agentType: 'claude-code-sdk',
      projectDir: tempProjectDir,
      requestedModel: 'claude-sonnet',
      transportConfig: { baseUrl: 'http://localhost:1234' },
      skipStore: true,
      fresh: true,
    }));
    expect(stopTransportRuntimeSessionMock).toHaveBeenCalledWith(helperSessionName);
  }, 15_000);

  it('treats missing advanced audit verdicts as rework and records jump history', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      return null;
    });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      const body = heading.includes('Implementation Audit')
        ? 'Audit completed without verdict marker.'
        : `Output from ${session}.`;
      await appendFile(filePath, `\n## ${heading}\n\n${body}\n`, 'utf8');
      await writeExecutionMarkerFromPrompt(prompt);
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'loop until the audit stabilizes',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'single_main',
          permissionScope: 'analysis_only',
          verdictPolicy: 'smart_gate',
          jumpRule: {
            targetRoundId: 'implementation',
            marker: 'REWORK',
            minTriggers: 0,
            maxTriggers: 2,
          },
        },
      ],
    });

    const done = await waitForStatus(run.id, ['completed'], 15_000);
    expect(done.status).toBe('completed');
    expect(done.roundJumpCounts.implementation_audit).toBe(2);
    expect(done.routingHistory).toHaveLength(2);
    expect(done.helperDiagnostics.filter((entry) => entry.code === 'P2P_VERDICT_MISSING').length).toBeGreaterThanOrEqual(1);
    expect(done.resultSummary).toContain('Final Summary');
  });

  it('forces the minimum rework loops before handing off to smart-gate evaluation', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      return null;
    });

    let auditCount = 0;
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      let body = `Output from ${session}.`;
      if (heading.includes('Implementation Audit')) {
        auditCount += 1;
        body = `Audit pass ${auditCount}.\n<!-- P2P_VERDICT: PASS -->`;
      }
      await appendFile(filePath, `\n## ${heading}\n\n${body}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'forced rework should ignore PASS until minTriggers is satisfied',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'single_main',
          permissionScope: 'analysis_only',
          verdictPolicy: 'forced_rework',
          jumpRule: {
            targetRoundId: 'implementation',
            marker: 'REWORK',
            minTriggers: 2,
            maxTriggers: 3,
          },
        },
      ],
    });

    const done = await waitForStatus(run.id, ['completed'], 15_000);
    expect(done.status).toBe('completed');
    expect(auditCount).toBe(3);
    expect(done.roundJumpCounts.implementation_audit).toBe(2);
    expect(done.routingHistory).toHaveLength(2);
    expect(done.routingHistory.every((entry) => entry.trigger === 'PASS')).toBe(true);
  });

  it('hands off forced_rework rounds to smart-gate behavior after minTriggers is satisfied', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      return null;
    });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      const body = heading.includes('Implementation Audit')
        ? '<!-- P2P_VERDICT: PASS -->\nAudit says pass.'
        : `Implementation output ${session}.`;
      await appendFile(filePath, `\n## ${heading}\n\n${body}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'forced rework should stop looping once the minimum rework count is satisfied and audit passes',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'single_main',
          permissionScope: 'analysis_only',
          verdictPolicy: 'forced_rework',
          jumpRule: {
            targetRoundId: 'implementation',
            marker: 'REWORK',
            minTriggers: 2,
            maxTriggers: 4,
          },
        },
      ],
    });

    const done = await waitForStatus(run.id, ['completed'], 15_000);
    expect(done.status).toBe('completed');
    expect(done.roundAttemptCounts.implementation).toBe(3);
    expect(done.roundAttemptCounts.implementation_audit).toBe(3);
    expect(done.roundJumpCounts.implementation_audit).toBe(2);
    expect(done.routingHistory).toHaveLength(2);
  }, 20_000);

  it('continues forced_rework routing on REWORK after minTriggers until maxTriggers is exhausted', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      return null;
    });

    let auditCount = 0;
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      let body = `Implementation output ${session}.`;
      if (heading.includes('Implementation Audit')) {
        auditCount += 1;
        body = `Audit says rework ${auditCount}.\n<!-- P2P_VERDICT: REWORK -->`;
      }
      await appendFile(filePath, `\n## ${heading}\n\n${body}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'keep reworking until the forced loop budget is exhausted',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'single_main',
          permissionScope: 'analysis_only',
          verdictPolicy: 'forced_rework',
          jumpRule: {
            targetRoundId: 'implementation',
            marker: 'REWORK',
            minTriggers: 1,
            maxTriggers: 2,
          },
        },
      ],
    });

    const done = await waitForStatus(run.id, ['completed'], 15_000);
    expect(done.status).toBe('completed');
    expect(auditCount).toBe(3);
    expect(done.roundAttemptCounts.implementation).toBe(3);
    expect(done.roundAttemptCounts.implementation_audit).toBe(3);
    expect(done.roundJumpCounts.implementation_audit).toBe(2);
    expect(done.routingHistory).toHaveLength(2);
    expect(done.routingHistory.every((entry) => entry.trigger === 'REWORK')).toBe(true);
  }, 20_000);

  it('uses initiator synthesis as the authoritative verdict source for multi-dispatch audit rounds', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      return null;
    });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      let body = `Output from ${session}.`;
      if (heading.includes('Implementation Audit Synthesis')) {
        body = 'Synthesis accepts the implementation.\n<!-- P2P_VERDICT: PASS -->';
      } else if (heading.includes('Implementation Audit (hop')) {
        body = 'Worker thinks this still needs work.\n<!-- P2P_VERDICT: REWORK -->';
      }
      await appendFile(filePath, `\n## ${heading}\n\n${body}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'worker verdicts must not override synthesis',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'multi_dispatch',
          permissionScope: 'analysis_only',
          verdictPolicy: 'smart_gate',
          jumpRule: {
            targetRoundId: 'implementation',
            marker: 'REWORK',
            minTriggers: 0,
            maxTriggers: 2,
          },
        },
      ],
    });

    const done = await waitForStatus(run.id, ['completed'], 15_000);
    expect(done.status).toBe('completed');
    expect(done.routingHistory).toEqual([]);
    expect(done.roundJumpCounts.implementation_audit).toBeUndefined();
  }, 20_000);

  it('rejects invalid advanced configs before creating or running a daemon run', async () => {
    await expect(startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'invalid advanced config',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'single_main',
          permissionScope: 'analysis_only',
          verdictPolicy: 'smart_gate',
          jumpRule: {
            targetRoundId: 'missing_round',
            marker: 'REWORK',
            minTriggers: 0,
            maxTriggers: 1,
          },
        },
      ],
    })).rejects.toThrow(/unknown target/i);

    expect(listP2pRuns()).toHaveLength(0);
    expect(serverLinkMock.send).not.toHaveBeenCalled();
  });

  it('times out if the whole-run deadline expires during final summary dispatch', async () => {
    let activeRunId = '';
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
      if (heading.includes('Final Summary')) {
        setTimeout(() => {
          const current = getP2pRun(activeRunId);
          if (current) current.deadlineAt = Date.now() - 1;
        }, 0);
        setTimeout(() => {
          const current = getP2pRun(activeRunId);
          if (current) current.deadlineAt = Date.now() - 1;
          notifySessionIdle(session);
        }, 50);
        return;
      }
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'summary timeout boundary',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRunTimeoutMs: 60_000,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
      ],
    });
    activeRunId = run.id;

    const done = await waitForStatus(run.id, ['timed_out'], 15_000);
    const payload = serializeP2pRun(done);

    expect(payload.status).toBe('timed_out');
    expect(payload.run_phase).toBe('summarizing');
    expect(payload.summary_phase).toBe('failed');
    expect(payload.error).toContain('advanced_run_timeout');
  }, 20_000);

  it('fails artifact_generation rounds when declared outputs are left stale', async () => {
    const stalePath = join(tempProjectDir, 'docs', 'plan.md');
    await mkdir(join(tempProjectDir, 'docs'), { recursive: true });
    await writeFile(stalePath, 'stale artifact\n', 'utf8');

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'artifact round must update the file',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'custom_artifact',
          title: 'Custom Artifact',
          preset: 'custom',
          executionMode: 'single_main',
          permissionScope: 'artifact_generation',
          artifactOutputs: ['docs/plan.md'],
        },
      ],
    });

    const done = await waitForStatus(run.id, ['failed'], 15_000);
    expect(done.error).toContain('Expected artifact not observably updated');
    expect(done.error).toContain('docs/plan.md');
  }, 20_000);

  it('accepts openspec_convention artifact rounds that modify files inside an existing change', async () => {
    const changeDir = join(tempProjectDir, 'openspec', 'changes', 'existing-change');
    await mkdir(join(changeDir, 'specs', 'demo'), { recursive: true });
    await writeFile(join(changeDir, 'proposal.md'), '# Proposal\n\nBefore\n', 'utf8');
    await writeFile(join(changeDir, 'tasks.md'), '- [ ] update\n', 'utf8');
    await writeFile(join(changeDir, 'specs', 'demo', 'spec.md'), '# Spec\n', 'utf8');

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await writeFile(join(changeDir, 'proposal.md'), '# Proposal\n\nAfter\n', 'utf8');
      await appendFile(filePath, `\n## ${heading}\n\nUpdated existing OpenSpec artifacts from ${session}.\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'artifact round updates an existing openspec change',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'openspec_artifact',
          title: 'OpenSpec Artifact',
          preset: 'custom',
          executionMode: 'single_main',
          permissionScope: 'artifact_generation',
          artifactConvention: 'openspec_convention',
        },
      ],
    });

    const done = await waitForStatus(run.id, ['completed'], 15_000);
    expect(done.error).toBeNull();
    await expect(readFile(join(changeDir, 'proposal.md'), 'utf8')).resolves.toContain('After');
  }, 20_000);

  it('completes the openspec preset after proposal artifacts are created and audit eventually passes', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      return null;
    });

    let auditCount = 0;
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      let body = `Output from ${session}.`;
      if (heading.includes('OpenSpec Propose')) {
        const changeDir = join(tempProjectDir, 'openspec', 'changes', 'smart-p2p-upgrade-e2e');
        await mkdir(join(changeDir, 'specs', 'smart-p2p-rounds'), { recursive: true });
        await writeFile(join(changeDir, 'proposal.md'), '# proposal\n', 'utf8');
        await writeFile(join(changeDir, 'design.md'), '# design\n', 'utf8');
        await writeFile(join(changeDir, 'tasks.md'), '# tasks\n', 'utf8');
        await writeFile(join(changeDir, 'specs', 'smart-p2p-rounds', 'spec.md'), '# spec\n', 'utf8');
        body = 'OpenSpec artifacts written.';
      } else if (heading.includes('Implementation Audit Synthesis') || heading.includes('Implementation Audit')) {
        auditCount += 1;
        body = auditCount === 1
          ? 'Audit requests another pass.\n<!-- P2P_VERDICT: REWORK -->'
          : 'Audit accepts the implementation.\n<!-- P2P_VERDICT: PASS -->';
      }
      await appendFile(filePath, `\n## ${heading}\n\n${body}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'run the openspec preset end to end',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedPresetKey: 'openspec',
    });

    const done = await waitForStatus(run.id, ['completed'], 20_000);
    expect(done.status).toBe('completed');
    expect(auditCount).toBe(2);
    expect(done.roundJumpCounts.implementation_audit).toBe(1);
    await expect(access(join(tempProjectDir, 'openspec', 'changes', 'smart-p2p-upgrade-e2e', 'proposal.md'))).resolves.toBeUndefined();
  }, 25_000);

  it('cleans up loop-generated hop artifacts after repeated advanced attempts settle', async () => {
    _setRoundHopCleanupDelayMs(20);

    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      return null;
    });

    let auditCount = 0;
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      let body = `Output from ${session}.`;
      if (heading.includes('Implementation Audit')) {
        auditCount += 1;
        body = auditCount < 3
          ? `Audit iteration ${auditCount}.\n<!-- P2P_VERDICT: REWORK -->`
          : 'Audit accepts the latest attempt.\n<!-- P2P_VERDICT: PASS -->';
      }
      await appendFile(filePath, `\n## ${heading}\n\n${body}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'loop cleanup regression',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'multi_dispatch',
          permissionScope: 'implementation',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'single_main',
          permissionScope: 'analysis_only',
          verdictPolicy: 'smart_gate',
          jumpRule: {
            targetRoundId: 'implementation',
            marker: 'REWORK',
            minTriggers: 0,
            maxTriggers: 3,
          },
        },
      ],
    });

    const done = await waitForStatus(run.id, ['completed'], 20_000);
    expect(done.roundJumpCounts.implementation_audit).toBe(2);

    await new Promise((resolve) => setTimeout(resolve, 120));

    const discussionsDir = join(tempProjectDir, '.imc', 'discussions');
    const files = await readdir(discussionsDir);
    expect(files).toContain(`${done.id}.md`);
    expect(files.filter((file) => file.includes('.round'))).toEqual([]);
  }, 25_000);

  it('applies per-round timeout budgets for advanced rounds', async () => {
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      await appendFile(filePath, `\n## ${heading}\n\nSlow output from ${session}.\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 50);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: 'per-round timeout should override the default hop timeout',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRunTimeoutMs: 60_000,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
          timeoutMinutes: 0,
        },
      ],
    });

    const done = await waitForStatus(run.id, ['timed_out'], 15_000);
    expect(done.status).toBe('timed_out');
    expect(done.runPhase).toBe('round_execution');
    expect(done.error).toContain('timed_out');
  }, 20_000);

  it('initializes advanced runs with deterministic bookkeeping fields', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      if (name === 'deck_sub_helper') return { agentType: 'qwen', projectDir: tempProjectDir, parentSession: 'deck_proj_brain', label: 'helper' };
      return null;
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_sub_helper', mode: 'audit' }],
      userText: 'bookkeeping init',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedPresetKey: 'openspec',
      contextReducer: {
        mode: 'clone_sdk_session',
        templateSession: 'deck_proj_brain',
      },
      advancedRunTimeoutMs: 120_000,
    });

    expect(run.advancedP2pEnabled).toBe(true);
    expect(run.currentRoundId).toBe('discussion');
    expect(run.currentExecutionStep).toBe(1);
    expect(run.currentRoundAttempt).toBe(1);
    expect(run.roundAttemptCounts).toEqual({ discussion: 1 });
    expect(run.roundJumpCounts).toEqual({});
    expect(run.routingHistory).toEqual([]);
    expect(run.helperEligibleSnapshot).toEqual([
      { sessionName: 'deck_proj_brain', agentType: 'claude-code-sdk', parentSession: null },
      { sessionName: 'deck_sub_helper', agentType: 'qwen', parentSession: 'deck_proj_brain' },
    ]);
    expect(run.deadlineAt).toBeTypeOf('number');
    expect(run.deadlineAt).toBeGreaterThan(Date.now());

    await cancelP2pRun(run.id, serverLinkMock as any);
  });

  it('keeps advanced loop bookkeeping deterministic while legacy projections remain compatibility-only', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      return null;
    });

    let auditCount = 0;
    let finalSummaryCount = 0;
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      let body = `Output from ${session}.`;
      if (heading.includes('Implementation Audit')) {
        auditCount += 1;
        body = auditCount === 1
          ? 'Needs one more pass.\n<!-- P2P_VERDICT: REWORK -->'
          : 'Looks good now.\n<!-- P2P_VERDICT: PASS -->';
      }
      if (heading.includes('Final Summary')) finalSummaryCount += 1;
      await appendFile(filePath, `\n## ${heading}\n\n${body}\n`, 'utf8');
      await writeExecutionMarkerFromPrompt(prompt);
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'compatibility bookkeeping under loop-back',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'multi_dispatch',
          permissionScope: 'implementation',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'single_main',
          permissionScope: 'analysis_only',
          verdictPolicy: 'smart_gate',
          jumpRule: {
            targetRoundId: 'implementation',
            marker: 'REWORK',
            minTriggers: 0,
            maxTriggers: 2,
          },
        },
      ],
    });

    const done = await waitForStatus(run.id, ['completed'], 20_000);
    const payload = serializeP2pRun(done);

    expect(finalSummaryCount).toBe(1);
    expect(done.roundAttemptCounts).toMatchObject({
      implementation: 2,
      implementation_audit: 2,
    });
    expect(done.currentExecutionStep).toBe(4);
    expect(done.routingHistory).toHaveLength(1);
    expect(done.remainingTargets).toEqual([]);
    expect(payload.remaining_count).toBe(0);
    expect(payload.completed_hops_count).toBe(1);
    expect(payload.hop_counts?.completed).toBe(1);
    expect(payload.advanced_p2p_enabled).toBe(true);
    expect(payload.advanced_nodes?.find((node) => node.id === 'implementation')?.attempt).toBe(2);
    expect(payload.all_nodes?.length).toBeGreaterThan(0);
  }, 25_000);

  it('injects reducer summaries into later loop prompts and keeps the helper prompt focused on the latest attempt context', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      return null;
    });

    const helperPrompts: string[] = [];
    const implementationPrompts: string[] = [];
    let auditCount = 0;
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const helperPath = [...prompt.matchAll(/\/\S+?\.md/g)].at(-1)?.[0];
      const heading = headingFromPrompt(prompt);
      if (prompt.includes('[P2P Helper Task')) {
        helperPrompts.push(prompt);
        if (!helperPath) throw new Error('missing helper summary path');
        await appendFile(helperPath, `\n## ${heading}\n\nREDUCED-CONTEXT-LATEST\n`, 'utf8');
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      if (heading.includes('Implementation (attempt')) implementationPrompts.push(prompt);
      const filePath = pathFromPrompt(prompt);
      let body = `Output from ${session}.`;
      if (heading.includes('Implementation Audit')) {
        auditCount += 1;
        body = auditCount === 1
          ? 'Try once more.\n<!-- P2P_VERDICT: REWORK -->'
          : 'Pass now.\n<!-- P2P_VERDICT: PASS -->';
      }
      await appendFile(filePath, `\n## ${heading}\n\n${body}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [],
      userText: `latest-attempt reducer focus ${'x'.repeat(40_000)}`,
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'single_main',
          permissionScope: 'implementation',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'single_main',
          permissionScope: 'analysis_only',
          verdictPolicy: 'smart_gate',
          jumpRule: {
            targetRoundId: 'implementation',
            marker: 'REWORK',
            minTriggers: 0,
            maxTriggers: 2,
          },
        },
      ],
      contextReducer: {
        mode: 'reuse_existing_session',
        sessionName: 'deck_proj_brain',
      },
    });

    const done = await waitForStatus(run.id, ['completed'], 20_000);
    expect(done.status).toBe('completed');
    expect(helperPrompts.length).toBeGreaterThan(0);
    expect(helperPrompts[0]).toContain('Focus on: latest implementation attempt, latest audit findings, declared artifact targets');
    const laterImplementationPrompt = implementationPrompts.find((entry) => entry.includes('attempt 2'));
    expect(laterImplementationPrompt).toContain('Reduced context for this attempt:');
    expect(laterImplementationPrompt).toContain('REDUCED-CONTEXT-LATEST');
  }, 25_000);

  it('cleans worker-hop artifacts after repeated loop attempts', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      return null;
    });

    let auditCount = 0;
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      let body = `Output from ${session}.`;
      if (heading.includes('Implementation Audit')) {
        auditCount += 1;
        body = auditCount < 3
          ? `Needs more work ${auditCount}.\n<!-- P2P_VERDICT: REWORK -->`
          : 'Approved.\n<!-- P2P_VERDICT: PASS -->';
      }
      await appendFile(filePath, `\n## ${heading}\n\n${body}\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'artifact cleanup across repeated loop attempts',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'multi_dispatch',
          permissionScope: 'implementation',
        },
        {
          id: 'implementation_audit',
          title: 'Implementation Audit',
          preset: 'implementation_audit',
          executionMode: 'single_main',
          permissionScope: 'analysis_only',
          verdictPolicy: 'smart_gate',
          jumpRule: {
            targetRoundId: 'implementation',
            marker: 'REWORK',
            minTriggers: 0,
            maxTriggers: 3,
          },
        },
      ],
    });

    const done = await waitForStatus(run.id, ['completed'], 25_000);
    expect(done.roundAttemptCounts.implementation).toBe(3);
    await waitForNoRoundHopArtifacts(tempProjectDir, done.id);
  }, 30_000);

  it('cleans worker-hop artifacts even when advanced synthesis fails before the run completes', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'brain' };
      if (name === 'deck_proj_w1') return { agentType: 'claude-code-sdk', projectDir: tempProjectDir, parentSession: undefined, label: 'w1' };
      return null;
    });

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
    if (await writeExecutionMarkerFromPrompt(prompt)) {
      setTimeout(() => notifySessionIdle(session), 20);
      return;
    }
      const filePath = pathFromPrompt(prompt);
      const heading = headingFromPrompt(prompt);
      if (heading.includes('Implementation Synthesis')) {
        throw new Error('synthesis unavailable');
      }
      await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'cleanup worker artifacts on synthesis failure',
      fileContents: [],
      serverLink: serverLinkMock as any,
      advancedRounds: [
        {
          id: 'implementation',
          title: 'Implementation',
          preset: 'implementation',
          executionMode: 'multi_dispatch',
          permissionScope: 'implementation',
        },
      ],
    });

    const done = await waitForStatus(run.id, ['failed'], 20_000);
    expect(done.error).toContain('synthesis unavailable');
    await waitForNoRoundHopArtifacts(tempProjectDir, done.id);
  }, 25_000);

  it('allows shared participant P2P runs targeting shell/script sessions while preserving dispatch-time abort propagation', async () => {
    const participantActor = {
      actorUserId: 'user-p1',
      actorDisplayName: 'Participant',
      effectiveActorRole: 'participant' as const,
      origin: 'shared-server' as const,
      actionId: 'p2p-1',
      primaryShareId: 'share-1',
      authorizedAt: 1000,
      snapshot: {
        target: { kind: 'server' as const, serverId: 'srv-1' },
        effectiveRole: 'participant' as const,
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-1'],
        primaryShareId: 'share-1',
        authorizedAt: 1000,
        serverParticipantAuthority: true,
      },
    };

    // 1. Mixed recipients (LLM + shell) allowed for participant and both targets execute cleanly
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') return { agentType: 'claude-code', projectDir: tempProjectDir, parentSession: undefined, label: 'brain', runtimeType: 'process', state: 'idle' };
      if (name === 'deck_proj_w1') return { agentType: 'codex', projectDir: tempProjectDir, parentSession: undefined, label: 'w1', runtimeType: 'process', state: 'idle' };
      if (name === 'deck_sub_sh1') return { agentType: 'shell', projectDir: tempProjectDir, parentSession: 'deck_proj_brain', label: 'sh1', runtimeType: 'process', state: 'idle' };
      return null;
    });
    processSessionSendMock.mockImplementation(async (session: string, prompt: string) => {
      await sendKeysDelayedEnterMock(session, prompt);
    });
    const mixRun = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [
        { session: 'deck_proj_w1', mode: 'audit' },
        { session: 'deck_sub_sh1', mode: 'audit' },
      ],
      userText: 'check mixed recipients',
      fileContents: [],
      serverLink: serverLinkMock as any,
      sharedActor: participantActor,
    });
    const mixDone = await waitForStatus(mixRun.id, ['completed'], 15_000);
    expect(mixDone.status).toBe('completed');
    expect(processSessionSendMock.mock.calls.some(([sess]) => sess === 'deck_proj_w1')).toBe(true);
    expect(processSessionSendMock.mock.calls.some(([sess]) => sess === 'deck_sub_sh1')).toBe(true);

    // 2. When dispatch-time abort fires inside automation send, queued onAborted fails run with aborted_before_typing
    sendKeysDelayedEnterMock.mockClear();
    serverLinkMock.send.mockClear();
    let capturedAbortOpts: { onAborted?: () => void } | undefined;
    processSessionSendMock.mockImplementation(async (session: string, prompt: string, opts?: { onAborted?: () => void }) => {
      if (session === 'deck_proj_w1') {
        capturedAbortOpts = opts;
        return 'queued';
      }
      await sendKeysDelayedEnterMock(session, prompt);
      return 'sent';
    });
    const queuedAbortedRun = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
      userText: 'queued abort settles terminal projection',
      fileContents: [],
      serverLink: serverLinkMock as any,
      sharedActor: participantActor,
    });
    await vi.waitFor(() => {
      expect(capturedAbortOpts?.onAborted).toBeDefined();
    });
    capturedAbortOpts!.onAborted!();
    const queuedAbortedDone = await waitForStatus(queuedAbortedRun.id, ['failed'], 10_000);
    expect(queuedAbortedDone.error).toContain('aborted_before_typing');
    expect(serverLinkMock.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'p2p.run_error',
      run: expect.objectContaining({
        id: queuedAbortedRun.id,
        status: 'failed',
      }),
    }));

    // 3. Owner run with shell target continues to succeed cleanly
    processSessionSendMock.mockClear();
    processSessionSendMock.mockImplementation(async (session: string, prompt: string) => {
      await sendKeysDelayedEnterMock(session, prompt);
    });
    const ownerRun = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_sub_sh1', mode: 'audit' }],
      userText: 'owner run with shell target',
      fileContents: [],
      serverLink: serverLinkMock as any,
    });
    const ownerDone = await waitForStatus(ownerRun.id, ['completed'], 15_000);
    expect(ownerDone.status).toBe('completed');
    expect(processSessionSendMock.mock.calls.some(([sess]) => sess === 'deck_sub_sh1')).toBe(true);
  }, 25_000);

  it('allows read-only inspection commands in analysis-only hops and forbids blanket command bans while preserving execution/final-summary paths', async () => {
    const prompts: Array<{ session: string; prompt: string }> = [];

    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      prompts.push({ session, prompt });
      if (prompt.includes('[P2P Discussion Task')) {
        const filePath = pathFromPrompt(prompt);
        const heading = headingFromPrompt(prompt);
        await appendFile(filePath, `\n## ${heading}\n\nAnalysis from ${session}.\n`, 'utf8');
        await writeExecutionMarkerFromPrompt(prompt);
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      if (await writeExecutionMarkerFromPrompt(prompt)) {
        setTimeout(() => notifySessionIdle(session), 20);
        return;
      }
      setTimeout(() => notifySessionIdle(session), 20);
    });

    const run = await startP2pRun({
      initiatorSession: 'deck_proj_brain',
      targets: [{ session: 'deck_proj_w1', mode: 'review>audit' }],
      userText: 'audit read-only command allowance',
      fileContents: [],
      serverLink: serverLinkMock as any,
      rounds: 1,
      modeOverride: 'review>audit',
    });
    await waitForStatus(run.id, ['completed']);

    const initialPrompts = prompts.filter((p) => /Add a new heading "## [^"]+ — Initial Analysis/.test(p.prompt));
    const participantHops = prompts.filter((p) => p.session === 'deck_proj_w1' && p.prompt.includes('[P2P Discussion Task'));
    const nonFinalSummaryPrompts = prompts.filter((p) => /Add a new heading "## [^"]+ — Round 1\/2 Summary"/.test(p.prompt));
    const finalSummaryPrompts = prompts.filter((p) => p.prompt.includes('This is the FINAL round of a multi-agent discussion.'));

    expect(initialPrompts).toHaveLength(2);
    expect(participantHops).toHaveLength(2);
    expect(nonFinalSummaryPrompts).toHaveLength(1);
    expect(finalSummaryPrompts).toHaveLength(1);

    for (const entry of [...initialPrompts, ...participantHops, ...nonFinalSummaryPrompts]) {
      expect(entry.prompt).toContain('IMPORTANT: This is ANALYSIS ONLY. Do NOT implement fixes, do NOT edit code files or any files other than this discussion file, and do NOT run mutating or side-effect commands');
      expect(entry.prompt).toContain('Read-only inspection commands');
      expect(entry.prompt).toContain('read-only inspection commands');
      expect(entry.prompt).toContain('Do NOT modify any other files or run mutating/side-effect commands');
      expect(entry.prompt).not.toMatch(/do not run commands/i);
      expect(entry.prompt).not.toMatch(/run any commands/i);
      const targetFilePath = pathFromPrompt(entry.prompt);
      expect(entry.prompt.split(targetFilePath).length - 1).toBe(1);
    }

    // Final Summary and allowsExecution=true preserve their existing contracts
    expect(finalSummaryPrompts[0].prompt).toContain('This is the FINAL round of a multi-agent discussion.');
    expect(finalSummaryPrompts[0].prompt).toContain('Execution proof required');
    expect(finalSummaryPrompts[0].prompt).not.toContain('All output MUST go into this file.');

    // Direct buildHopPrompt checks across modes + allowsExecution=true
    for (const modeKey of ['audit', 'review', 'plan', 'brainstorm', 'discuss'] as const) {
      const mode = getP2pMode(modeKey);
      const analysisPrompt = buildHopPrompt(run, mode, {
        session: 'deck_proj_w1',
        sectionHeader: `w1 — ${modeKey} (hop 1/1)`,
        instruction: `Read the discussion file and provide your ${modeKey} analysis.`,
        isInitial: false,
      });
      expect(analysisPrompt).toContain('read-only inspection commands');
      expect(analysisPrompt).not.toMatch(/do not run commands/i);
      expect(analysisPrompt).not.toMatch(/run any commands/i);
      expect(analysisPrompt.split(run.contextFilePath).length - 1).toBe(1);
    }

    const execPrompt = buildHopPrompt(run, getP2pMode('audit'), {
      session: 'deck_proj_brain',
      sectionHeader: 'brain — Round 1/1 Summary',
      instruction: 'Synthesize and execute.',
      isInitial: false,
      allowsExecution: true,
    });
    expect(execPrompt).toContain('Write the required discussion section into this file first.');
    expect(execPrompt).not.toContain('All output MUST go into this file.');
    expect(execPrompt).toContain('print a brief response summary of what you did, then say: Done');
  });

  describe('pair-backed post-summary execution and multi-round audit loop', () => {
    interface SeedPairOpts {
      status?: 'working' | 'done' | 'cancelled';
      title?: string;
      summary?: string;
      structuredSummary?: string;
      brainAcceptedAt?: number;
      integrationDismissedAt?: number;
      workspace?: { kind: 'worktree' | 'dir' | 'none'; path: string; base?: string; lastHead?: string; status: 'active' | 'kept' | 'removed' };
      material?: { worktree?: string; head?: string; base?: string; path?: string };
    }

    function seedPair(
      store: TaskPairStore,
      project: string,
      taskId: string,
      statusOrOpts: 'working' | 'done' | 'cancelled' | SeedPairOpts = 'working',
      title = `Title ${taskId}`,
      summary?: string,
    ) {
      const opts: SeedPairOpts = typeof statusOrOpts === 'string'
        ? { status: statusOrOpts, title, summary }
        : statusOrOpts;
      const existing = store.getPair(project, taskId);
      const effectiveSummary = opts.structuredSummary ?? opts.summary;
      store.savePair(project, {
        taskId,
        brain: 'deck_proj_brain',
        executor: 'deck_sub_w1',
        auditor: 'deck_sub_a1',
        title: opts.title ?? title,
        status: opts.status ?? 'working',
        flags: [],
        flagSides: {},
        round: 1,
        blocking: ['P0'],
        previousAuditors: [],
        capCounts: {},
        capRound: 1,
        createdAt: existing?.state.createdAt ?? Date.now(),
        updatedAt: Date.now(),
        ...(opts.brainAcceptedAt !== undefined ? { brainAcceptedAt: opts.brainAcceptedAt } : {}),
        ...(opts.integrationDismissedAt !== undefined ? { integrationDismissedAt: opts.integrationDismissedAt } : {}),
        ...(opts.workspace ? { workspace: opts.workspace } : {}),
        ...(opts.material ? { material: opts.material } : existing?.state.material ? { material: existing.state.material } : {}),
        ...(effectiveSummary ? {
          material: opts.material ?? existing?.state.material ?? { head: `deadbeef_${taskId}` },
          lastVerdict: {
            verb: 'PASS',
            counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
            judgement: 'consistent',
            round: 1,
            ...(opts.summary ? { noticeText: opts.summary } : {}),
            ...(opts.structuredSummary
              ? { structuredDetails: { summary: opts.structuredSummary, findings: [] }, auditDetails: { summary: 'fallback parser summary' } }
              : opts.summary ? { auditDetails: { summary: opts.summary } } : {}),
          },
        } : {}),
      }, existing?.revision ? { expectedRevision: existing.revision } : undefined);
    }

    function extractPromptMarkerSpec(prompt: string): { markerPath: string; template: Record<string, unknown> } {
      const markerPath = prompt.match(/write [^\n]*marker(?: below)? to: ([^\n]+)/)?.[1]?.trim()
        ?? prompt.match(/write this exact JSON marker to: ([^\n]+)/)?.[1]?.trim();
      const rawJson = prompt.match(/Task-pairs completed marker:\n```json\n([\s\S]*?)\n```/)?.[1]
        ?? prompt.match(/Completed marker:\n```json\n([\s\S]*?)\n```/)?.[1];
      if (!markerPath || !rawJson) throw new Error(`Missing marker contract in prompt:\n${prompt}`);
      return { markerPath, template: JSON.parse(rawJson) as Record<string, unknown> };
    }

    function gitExec(cwd: string, args: string[]): string {
      return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    }

    afterEach(() => {
      setTaskPairStoreForTests(undefined);
      setIntegrationDriftDepsForTests(undefined);
      resetIntegrationDriftCachesForTests();
      __resetRecentTerminalP2pRunsForTests();
      _setPairExecutionWaitTimingForTests({ timeoutMs: 6 * 60 * 60_000, pollMs: 5_000 });
    });

    it('detects Brain pair execution with authoritative snapshot > store precedence, freezes run policy, and emits pair-only examples', () => {
      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);

      expect(shouldUsePairExecutionForP2pRun({ initiatorSession: 'deck_proj_brain' })).toBe(true);
      expect(shouldUsePairExecutionForP2pRun({
        initiatorSession: 'deck_proj_brain',
        launchOrigin: { kind: 'openspec_auto_deliver' },
      })).toBe(false);
      expect(shouldUsePairExecutionForP2pRun({ initiatorSession: 'deck_proj_w1' })).toBe(false);

      // Precedence counterexample: Brain snapshot pairEngine='pairs' MUST override lower-priority stored 'legacy'.
      store.setProjectEngine('proj', 'legacy');
      getSessionMock.mockImplementation((name: string) => {
        if (name === 'deck_proj_brain') {
          return {
            agentType: 'claude-code',
            projectName: 'proj',
            role: 'brain',
            projectDir: tempProjectDir,
            transportConfig: embedSessionSupervisionSnapshot(null, { mode: 'off', pairEngine: 'pairs' }),
          };
        }
        return null;
      });
      expect(shouldUsePairExecutionForP2pRun({ initiatorSession: 'deck_proj_brain' })).toBe(true);

      // Conversely, Brain snapshot pairEngine='legacy' overrides stored 'pairs'.
      store.setProjectEngine('proj', 'pairs');
      getSessionMock.mockImplementation((name: string) => {
        if (name === 'deck_proj_brain') {
          return {
            agentType: 'claude-code',
            projectName: 'proj',
            role: 'brain',
            projectDir: tempProjectDir,
            transportConfig: embedSessionSupervisionSnapshot(null, { mode: 'off', pairEngine: 'legacy' }),
          };
        }
        return null;
      });
      expect(shouldUsePairExecutionForP2pRun({ initiatorSession: 'deck_proj_brain' })).toBe(false);

      // Frozen policy on run takes precedence even if underlying config flips later.
      expect(shouldUsePairExecutionForP2pRun({ initiatorSession: 'deck_proj_brain', pairExecutionPolicy: true })).toBe(true);

      const prompt = buildPostSummaryExecutionPrompt({
        contextFilePath: '/tmp/disc.md',
        userText: 'fix the auth bug and add tests',
        locale: 'en',
        initiatorSession: 'deck_proj_brain',
        pairExecutionPolicy: true,
        dedicatedExecutionRouting: { enabled: true, templateSessionName: 'deck_proj_exec' },
      }, {
        runId: 'run_1',
        cycleIndex: 1,
        cycleTotal: 2,
        nonce: 'n1',
        markerPath: '/tmp/marker.json',
      });
      expect(prompt).toContain('pair_create');
      expect(prompt).toContain('without asking for secondary user approval');
      expect(prompt).toContain('Task-pairs completed marker:');
      expect(prompt).toContain('Review-only completed marker:');
      expect(prompt).toContain('Failed marker:');
      expect(prompt).not.toMatch(/\nCompleted marker:\n/);
      expect(prompt).toContain('Multi-round audit loop (cycle 1/2)');
      expect(prompt).not.toContain(EXECUTION_ROUTING_APPENDIX_MARKER);
    });

    it('rejects bare/direct completion markers on Brain Pair gate and never enters legacy confirmation gate', async () => {
      for (const badMode of [undefined, 'direct'] as const) {
        const confirmationPrompts: string[] = [];
        const retryPrompts: string[] = [];
        sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
          if (!prompt.includes('[P2P Discussion Task') && session === 'deck_proj_brain') {
            if (prompt.includes('Team execution follow-up verification')) confirmationPrompts.push(prompt);
            else retryPrompts.push(prompt);
          }
          if (prompt.includes('[P2P Discussion Task')) {
            const filePath = pathFromPrompt(prompt);
            const heading = headingFromPrompt(prompt);
            await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
            if (prompt.includes('Execution proof required')) {
              expect(prompt).not.toMatch(/\nCompleted marker:\n/);
              expect(prompt).not.toContain('directly execute the user\'s original request');
              const { markerPath, template } = extractPromptMarkerSpec(prompt);
              delete template.executionMode;
              delete template.pairTaskIds;
              if (badMode) template.executionMode = badMode;
              await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
            }
            setTimeout(() => notifySessionIdle(session), 20);
          }
        });

        const run = await startP2pRun({
          initiatorSession: 'deck_proj_brain',
          targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
          userText: 'implement change without copying legacy direct marker',
          fileContents: [],
          serverLink: serverLinkMock as any,
        });

        const failed = await waitForStatus(run.id, ['failed'], 5000);
        expect(failed.error).toContain('pair_execution_mode_required');
        expect(confirmationPrompts).toHaveLength(0);
        expect(retryPrompts).toHaveLength(0);
      }
    });

    it('completes single-cycle task_pairs run immediately without a follow-up confirmation turn', async () => {
      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      seedPair(store, 'proj', 'tsk_single_1', 'working', 'Single-cycle pair');

      const confirmationPrompts: string[] = [];
      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (!prompt.includes('[P2P Discussion Task') && session === 'deck_proj_brain') {
          confirmationPrompts.push(prompt);
        }
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'task_pairs';
            template.pairTaskIds = ['tsk_single_1'];
            template.summary = 'Dispatched single-cycle pair';
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
        userText: 'audit and fix via pair',
        fileContents: [],
        serverLink: serverLinkMock as any,
        dedicatedExecutionRouting: { enabled: true, templateSessionName: 'deck_proj_w1' },
      });

      const done = await waitForStatus(run.id, ['completed'], 5000);
      expect(done.executionMode).toBe('task_pairs');
      expect(done.executionPairTaskIds).toEqual(['tsk_single_1']);
      expect(serializeP2pRun(done).execution_pair_task_ids).toEqual(['tsk_single_1']);
      expect(confirmationPrompts).toHaveLength(0);
    });

    it('rejects cross-project pairTaskIds in completed and failed task_pairs markers (fail closed)', async () => {
      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      seedPair(store, 'other_proj', 'tsk_foreign_1', 'done', 'Foreign pair');

      for (const status of ['completed', 'failed'] as const) {
        sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
          if (prompt.includes('[P2P Discussion Task')) {
            const filePath = pathFromPrompt(prompt);
            const heading = headingFromPrompt(prompt);
            await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
            if (prompt.includes('Execution proof required')) {
              const { markerPath, template } = extractPromptMarkerSpec(prompt);
              template.status = status;
              template.executionMode = 'task_pairs';
              template.pairTaskIds = ['tsk_foreign_1'];
              if (status === 'failed') template.error = 'attempted foreign pair';
              await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
            }
            setTimeout(() => notifySessionIdle(session), 20);
          }
        });

        const run = await startP2pRun({
          initiatorSession: 'deck_proj_brain',
          targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
          userText: `try foreign task id on ${status}`,
          fileContents: [],
          serverLink: serverLinkMock as any,
        });

        const failed = await waitForStatus(run.id, ['failed'], 5000);
        expect(failed.error).toContain('cross_project_pair_task_id:tsk_foreign_1');
        expect(failed.executionPairTaskIds).toBeUndefined();
      }
    });

    it('refuses runtime completion and avoids recording foreign pairTaskIds on non-task_pairs modes', async () => {
      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      seedPair(store, 'other_proj', 'tsk_foreign_1', 'done', 'Foreign pair');

      for (const mode of ['review_only', 'direct', undefined] as const) {
        sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
          if (prompt.includes('[P2P Discussion Task')) {
            const filePath = pathFromPrompt(prompt);
            const heading = headingFromPrompt(prompt);
            await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
            if (prompt.includes('Execution proof required')) {
              const { markerPath, template } = extractPromptMarkerSpec(prompt);
              delete template.executionMode;
              if (mode) template.executionMode = mode;
              template.pairTaskIds = ['tsk_foreign_1'];
              await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
            }
            setTimeout(() => notifySessionIdle(session), 20);
          }
        });

        const run = await startP2pRun({
          initiatorSession: 'deck_proj_brain',
          targets: [{ session: 'deck_proj_w1', mode: 'review' }],
          userText: `reject foreign pairTaskIds for mode=${String(mode)}`,
          fileContents: [],
          serverLink: serverLinkMock as any,
          hopTimeoutMs: 120,
        });

        const settled = await waitForStatus(run.id, ['timed_out', 'failed'], 3000);
        expect(settled.status).not.toBe('completed');
        expect(settled.executionPairTaskIds).toBeUndefined();
        const discussionText = await readFile(run.contextFilePath, 'utf8');
        expect(discussionText).not.toContain('tsk_foreign_1');
      }
    });

    it('completes review_only markers without creating pairs or sending confirmation turns', async () => {
      const confirmationPrompts: string[] = [];
      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (!prompt.includes('[P2P Discussion Task') && session === 'deck_proj_brain') {
          confirmationPrompts.push(prompt);
        }
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nReview report from ${session}.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'review_only';
            delete template.pairTaskIds;
            template.summary = 'Delivered analysis only.';
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'review' }],
        userText: 'review only, do not edit any code',
        fileContents: [],
        serverLink: serverLinkMock as any,
      });

      const done = await waitForStatus(run.id, ['completed'], 5000);
      expect(done.executionMode).toBe('review_only');
      expect(confirmationPrompts).toHaveLength(0);
    });

    it('waits on executor DONE until Brain accepts non-worktree deliverable and starts cycle 2 with structuredDetails.summary', async () => {
      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      _setPairExecutionWaitTimingForTests({ timeoutMs: 5_000, pollMs: 40 });
      seedPair(store, 'proj', 'tsk_c1', {
        status: 'done', // Executor DONE without Brain acceptance receipt yet!
        title: 'Fix race condition',
        structuredSummary: 'Structured verdict: guarded map mutation with lock',
      });

      const cycle2Prompts: string[] = [];
      let cycle2Started = false;
      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (prompt.includes('Previous cycle audit scope')) {
          cycle2Started = true;
          cycle2Prompts.push(prompt);
        }
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'task_pairs';
            template.pairTaskIds = template.cycleIndex === 1 ? ['tsk_c1'] : ['tsk_c2'];
            if (template.cycleIndex === 2) {
              seedPair(store, 'proj', 'tsk_c2', 'working', 'Cycle 2 follow-up');
            }
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
        userText: 'audit and fix in 2 cycles',
        fileContents: [],
        serverLink: serverLinkMock as any,
        rounds: 2,
      });

      const waitStart = Date.now();
      while (Date.now() - waitStart < 3000) {
        const live = getP2pRun(run.id);
        if (live?.executionPairTaskIds?.includes('tsk_c1')) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      // Executor DONE alone must NOT advance cycle 1 without Brain acceptance receipt.
      await new Promise((r) => setTimeout(r, 150));
      expect(getP2pRun(run.id)?.executionPairTaskIds).toEqual(['tsk_c1']);
      expect(cycle2Started).toBe(false);

      // Brain accepts -> cycle 2 starts automatically with structuredDetails.summary
      seedPair(store, 'proj', 'tsk_c1', {
        status: 'done',
        title: 'Fix race condition',
        structuredSummary: 'Structured verdict: guarded map mutation with lock',
        brainAcceptedAt: Date.now(),
      });

      const done = await waitForStatus(run.id, ['completed'], 5000);
      expect(cycle2Started).toBe(true);
      expect(cycle2Prompts.some((p) => p.includes('P2P Pair Execution Completed (cycle 1/2)'))).toBe(true);
      expect(cycle2Prompts.some((p) => p.includes('tsk_c1 (Fix race condition): status=done'))).toBe(true);
      expect(cycle2Prompts.some((p) => p.includes('Structured verdict: guarded map mutation with lock'))).toBe(true);
      expect(cycle2Prompts.some((p) => p.includes('fallback parser summary'))).toBe(false);
      expect(done.executionPairTaskIds).toEqual(['tsk_c2']);
    });

    it('for git worktree pairs, ignores side branches / missing Brain acceptance and advances only after both Brain acceptance and target branch integration', async () => {
      const repoDir = join(tempProjectDir, 'git-repo');
      const wtDir = join(tempProjectDir, 'wt-pair');
      await mkdir(repoDir, { recursive: true });
      gitExec(repoDir, ['init', '-b', 'dev']);
      gitExec(repoDir, ['config', 'user.email', 'test@example.com']);
      gitExec(repoDir, ['config', 'user.name', 'Test']);
      await writeFile(join(repoDir, 'a.txt'), 'base\n', 'utf8');
      gitExec(repoDir, ['add', 'a.txt']);
      gitExec(repoDir, ['commit', '-m', 'base']);
      const baseSha = gitExec(repoDir, ['rev-parse', 'HEAD']);
      gitExec(repoDir, ['worktree', 'add', '-b', 'pair/tsk_wt_1', wtDir, 'dev']);
      await writeFile(join(wtDir, 'a.txt'), 'fixed\n', 'utf8');
      gitExec(wtDir, ['add', 'a.txt']);
      gitExec(wtDir, ['commit', '-m', 'fix bug in worktree']);
      const headSha = gitExec(wtDir, ['rev-parse', 'HEAD']);

      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      _setPairExecutionWaitTimingForTests({ timeoutMs: 5_000, pollMs: 40 });
      // Side branch cherry-pick ONLY (dev still at base) + brainAcceptedAt + stale drift liveness -> MUST NOT advance!
      gitExec(repoDir, ['checkout', '-b', 'scratch-review', 'dev']);
      gitExec(repoDir, ['cherry-pick', headSha]);
      gitExec(repoDir, ['checkout', 'dev']);
      seedPair(store, 'proj', 'tsk_wt_1', {
        status: 'done',
        title: 'Worktree real fix',
        structuredSummary: 'Verified real worktree commit',
        brainAcceptedAt: Date.now(),
        workspace: { kind: 'worktree', path: wtDir, base: baseSha, lastHead: headSha, status: 'active' },
        material: { worktree: wtDir, head: headSha, base: baseSha },
      });
      const seeded = store.getPair('proj', 'tsk_wt_1')!;
      store.saveLiveness('proj', 'tsk_wt_1', {
        ...seeded.liveness,
        integrationKey: `${headSha}@${seeded.state.updatedAt}`,
        integrationIntegratedAt: Date.now(),
      });

      const cycle2Prompts: string[] = [];
      let cycle2Started = false;
      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (prompt.includes('Previous cycle audit scope')) {
          cycle2Started = true;
          cycle2Prompts.push(prompt);
        }
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'task_pairs';
            template.pairTaskIds = template.cycleIndex === 1 ? ['tsk_wt_1'] : ['tsk_wt_2'];
            if (template.cycleIndex === 2) {
              seedPair(store, 'proj', 'tsk_wt_2', 'working', 'Cycle 2 audit follow-up');
            }
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
        userText: 'fix worktree and re-audit after real merge',
        fileContents: [],
        serverLink: serverLinkMock as any,
        rounds: 2,
      });

      const waitStart = Date.now();
      while (Date.now() - waitStart < 3000) {
        if (getP2pRun(run.id)?.executionPairTaskIds?.includes('tsk_wt_1')) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 150));
      // Even with brainAcceptedAt + scratch-review side branch + liveness stamp, dev hasn't moved -> MUST stay waiting!
      expect(cycle2Started).toBe(false);

      // Now cherry-pick into dev, BUT temporarily clear Brain acceptance -> STILL MUST wait!
      seedPair(store, 'proj', 'tsk_wt_1', {
        status: 'done',
        title: 'Worktree real fix',
        structuredSummary: 'Verified real worktree commit',
        workspace: { kind: 'worktree', path: wtDir, base: baseSha, lastHead: headSha, status: 'active' },
        material: { worktree: wtDir, head: headSha, base: baseSha },
      });
      gitExec(repoDir, ['cherry-pick', headSha]);
      await new Promise((r) => setTimeout(r, 150));
      expect(cycle2Started).toBe(false);

      // Now record Brain acceptance as well -> BOTH conditions met -> Cycle 2 starts!
      seedPair(store, 'proj', 'tsk_wt_1', {
        status: 'done',
        title: 'Worktree real fix',
        structuredSummary: 'Verified real worktree commit',
        brainAcceptedAt: Date.now(),
        workspace: { kind: 'worktree', path: wtDir, base: baseSha, lastHead: headSha, status: 'active' },
        material: { worktree: wtDir, head: headSha, base: baseSha },
      });

      const done = await waitForStatus(run.id, ['completed'], 5000);
      expect(cycle2Started).toBe(true);
      expect(cycle2Prompts.some((p) => p.includes(`head=${headSha}`))).toBe(true);
      expect(cycle2Prompts.some((p) => p.includes('integratedInto=dev'))).toBe(true);
      expect(cycle2Prompts.some((p) => p.includes('Verified real worktree commit'))).toBe(true);
      expect(done.executionPairTaskIds).toEqual(['tsk_wt_2']);
    });

    it('refuses subject-only fake commits on dev and missing target integration ref for worktree pairs', async () => {
      const repoDir = join(tempProjectDir, 'subject-repo');
      const wtDir = join(tempProjectDir, 'subject-wt');
      await mkdir(repoDir, { recursive: true });
      gitExec(repoDir, ['init', '-b', 'dev']);
      gitExec(repoDir, ['config', 'user.email', 'test@example.com']);
      gitExec(repoDir, ['config', 'user.name', 'Test']);
      await writeFile(join(repoDir, 'a.txt'), 'base\n', 'utf8');
      gitExec(repoDir, ['add', 'a.txt']);
      gitExec(repoDir, ['commit', '-m', 'base']);
      const baseSha = gitExec(repoDir, ['rev-parse', 'HEAD']);
      gitExec(repoDir, ['worktree', 'add', '-b', 'pair/tsk_wt_subj', wtDir, 'dev']);
      await writeFile(join(wtDir, 'a.txt'), 'real-fix-content\n', 'utf8');
      gitExec(wtDir, ['add', 'a.txt']);
      gitExec(wtDir, ['commit', '-m', 'fix important bug']);
      const headSha = gitExec(wtDir, ['rev-parse', 'HEAD']);

      // Unrelated different-patch commit with same subject on dev
      await writeFile(join(repoDir, 'other.txt'), 'unrelated\n', 'utf8');
      gitExec(repoDir, ['add', 'other.txt']);
      gitExec(repoDir, ['commit', '-m', 'fix important bug']);

      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      _setPairExecutionWaitTimingForTests({ timeoutMs: 280, pollMs: 40 });
      seedPair(store, 'proj', 'tsk_wt_subj', {
        status: 'done',
        title: 'Subject only check',
        brainAcceptedAt: Date.now(),
        workspace: { kind: 'worktree', path: wtDir, base: baseSha, lastHead: headSha, status: 'active' },
        material: { worktree: wtDir, head: headSha, base: baseSha },
      });

      let cycle2Started = false;
      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (prompt.includes('Previous cycle audit scope')) cycle2Started = true;
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nOutput.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'task_pairs';
            template.pairTaskIds = ['tsk_wt_subj'];
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
        userText: 'subject-only must not advance',
        fileContents: [],
        serverLink: serverLinkMock as any,
        rounds: 2,
      });
      const timedOut = await waitForStatus(run.id, ['timed_out'], 4000);
      expect(timedOut.error).toContain('post_summary_pair_execution_timeout');
      expect(cycle2Started).toBe(false);
    });

    it('rejects cycle progression when a tracked pair is dismissed while an async git integration check is in-flight', async () => {
      const repoDir = join(tempProjectDir, 'async-git-repo');
      const wtDir = join(tempProjectDir, 'async-wt');
      await mkdir(repoDir, { recursive: true });
      gitExec(repoDir, ['init', '-b', 'dev']);
      gitExec(repoDir, ['config', 'user.email', 'test@example.com']);
      gitExec(repoDir, ['config', 'user.name', 'Test']);
      await writeFile(join(repoDir, 'a.txt'), 'base\n', 'utf8');
      gitExec(repoDir, ['add', 'a.txt']);
      gitExec(repoDir, ['commit', '-m', 'base']);
      const baseSha = gitExec(repoDir, ['rev-parse', 'HEAD']);
      gitExec(repoDir, ['worktree', 'add', '-b', 'pair/tsk_async_wt', wtDir, 'dev']);
      await writeFile(join(wtDir, 'a.txt'), 'fixed\n', 'utf8');
      gitExec(wtDir, ['add', 'a.txt']);
      gitExec(wtDir, ['commit', '-m', 'async fix']);
      const headSha = gitExec(wtDir, ['rev-parse', 'HEAD']);
      gitExec(repoDir, ['cherry-pick', headSha]);

      let releaseAncestorCheck: (() => void) | null = null;
      let ancestorCheckEntered = false;
      const runRealGit = (cwd: string, args: readonly string[], timeoutMs: number) => new Promise<{ ok: boolean; stdout: string; exitCode?: number }>((resolve) => {
        execFile('git', ['-C', cwd, ...args], { timeout: timeoutMs }, (err, stdout) => {
          resolve({
            ok: !err,
            stdout: String(stdout ?? ''),
            ...(err && typeof (err as { code?: unknown }).code === 'number' ? { exitCode: (err as { code: number }).code } : {}),
          });
        });
      });
      setIntegrationDriftDepsForTests({
        git: async (cwd, args, timeoutMs) => {
          if (args[0] === 'merge-base' && args[1] === '--is-ancestor' && !ancestorCheckEntered) {
            ancestorCheckEntered = true;
            await new Promise<void>((resolve) => { releaseAncestorCheck = resolve; });
          }
          return runRealGit(cwd, args, timeoutMs);
        },
      });

      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      _setPairExecutionWaitTimingForTests({ timeoutMs: 10_000, pollMs: 5_000 });
      seedPair(store, 'proj', 'tsk_async_wt', {
        status: 'done',
        title: 'Async integrated worktree',
        brainAcceptedAt: Date.now(),
        workspace: { kind: 'worktree', path: wtDir, base: baseSha, lastHead: headSha, status: 'active' },
        material: { worktree: wtDir, head: headSha, base: baseSha },
      });
      seedPair(store, 'proj', 'tsk_async_second', {
        status: 'done',
        title: 'Second pair dismissed during git check',
        brainAcceptedAt: Date.now(),
      });

      let cycle2Started = false;
      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (prompt.includes('Previous cycle audit scope')) cycle2Started = true;
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nOutput.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'task_pairs';
            template.pairTaskIds = ['tsk_async_wt', 'tsk_async_second'];
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
        userText: 'dismiss during in-flight async git check',
        fileContents: [],
        serverLink: serverLinkMock as any,
        rounds: 2,
      });

      const waitGate = Date.now();
      while (Date.now() - waitGate < 3000 && !releaseAncestorCheck) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(releaseAncestorCheck).not.toBeNull();

      // While async git check is still suspended (and before returning integrated=true), dismiss tsk_async_second!
      seedPair(store, 'proj', 'tsk_async_second', {
        status: 'done',
        title: 'Second pair dismissed during git check',
        integrationDismissedAt: Date.now(),
      });
      // Now let the suspended git check return integrated=true!
      releaseAncestorCheck!();

      const failed = await waitForStatus(run.id, ['failed'], 3000);
      expect(failed.error).toContain('pair_integration_dismissed:tsk_async_second');
      expect(cycle2Started).toBe(false);
    });

    it('fails multi-round cycle immediately on non-first-element cancel and integration dismissal without timing out', async () => {
      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      _setPairExecutionWaitTimingForTests({ timeoutMs: 30_000, pollMs: 5_000 });
      seedPair(store, 'proj', 'tsk_working_first', 'working', 'Still running first pair');
      seedPair(store, 'proj', 'tsk_cancel_second', 'working', 'Second pair to cancel');

      let cycle2Started = false;
      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (prompt.includes('Previous cycle audit scope')) cycle2Started = true;
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'task_pairs';
            template.pairTaskIds = ['tsk_working_first', 'tsk_cancel_second'];
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
        userText: 'non-first cancel test',
        fileContents: [],
        serverLink: serverLinkMock as any,
        rounds: 2,
      });

      const waitStart = Date.now();
      while (Date.now() - waitStart < 3000) {
        if (getP2pRun(run.id)?.executionPairTaskIds?.includes('tsk_cancel_second')) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const cancelAt = Date.now();
      seedPair(store, 'proj', 'tsk_cancel_second', 'cancelled', 'Second pair cancelled');
      const failed = await waitForStatus(run.id, ['failed'], 3000);
      expect(Date.now() - cancelAt).toBeLessThan(1500);
      expect(failed.error).toContain('pair_cancelled:tsk_cancel_second');
      expect(cycle2Started).toBe(false);

      // Counterexample 2: integration=dismiss on non-first done pair while first is still working
      seedPair(store, 'proj', 'tsk_working_first_2', 'working', 'Still working');
      seedPair(store, 'proj', 'tsk_dismiss_second', { status: 'done', title: 'Dismissed pair', integrationDismissedAt: Date.now() });
      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'task_pairs';
            template.pairTaskIds = ['tsk_working_first_2', 'tsk_dismiss_second'];
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run2 = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
        userText: 'dismissed pair stops cycle',
        fileContents: [],
        serverLink: serverLinkMock as any,
        rounds: 2,
      });
      const failed2 = await waitForStatus(run2.id, ['failed'], 3000);
      expect(failed2.error).toContain('pair_integration_dismissed:tsk_dismiss_second');
    });

    it('exits multi-round pair wait immediately when the P2P run itself is cancelled and retains recent summary', async () => {
      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      _setPairExecutionWaitTimingForTests({ timeoutMs: 60_000, pollMs: 30_000 });
      seedPair(store, 'proj', 'tsk_wait_cancel', 'working', 'Slow pair');

      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'task_pairs';
            template.pairTaskIds = ['tsk_wait_cancel'];
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
        userText: 'cancel during pair wait',
        fileContents: [],
        serverLink: serverLinkMock as any,
        rounds: 2,
      });

      const waitStart = Date.now();
      while (Date.now() - waitStart < 3000) {
        if (getP2pRun(run.id)?.executionPairTaskIds?.includes('tsk_wait_cancel')) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const cancelStart = Date.now();
      await expect(cancelP2pRun(run.id, serverLinkMock as any, { source: 'test', reason: 'user_cancel' })).resolves.toBe(true);
      expect(Date.now() - cancelStart).toBeLessThan(1000);
      expect(run.status).toBe('cancelled');
      expect(getP2pRun(run.id)).toBeUndefined();
      expect(getP2pRunOrRecent(run.id)).toMatchObject({ id: run.id, status: 'cancelled', runPhase: 'cancelled' });
      expect(listP2pRunsWithRecent().some((r) => r.id === run.id && r.status === 'cancelled')).toBe(true);
    });

    it('holds cycle 2 when a worktree merge commit carries conflict fixes missing from dev and starts once the merge result lands on dev', async () => {
      const repoDir = join(tempProjectDir, 'merge-gate-repo');
      const wtDir = join(tempProjectDir, 'merge-gate-wt');
      await mkdir(repoDir, { recursive: true });
      gitExec(repoDir, ['init', '-b', 'dev']);
      gitExec(repoDir, ['config', 'user.email', 'test@example.com']);
      gitExec(repoDir, ['config', 'user.name', 'Test']);
      await writeFile(join(repoDir, 'a.txt'), 'base\n', 'utf8');
      gitExec(repoDir, ['add', 'a.txt']);
      gitExec(repoDir, ['commit', '-m', 'base']);
      const baseSha = gitExec(repoDir, ['rev-parse', 'HEAD']);

      // Side parent branch with conflicting change
      gitExec(repoDir, ['checkout', '-b', 'side-parent', 'dev']);
      await writeFile(join(repoDir, 'a.txt'), 'parent2\n', 'utf8');
      gitExec(repoDir, ['add', 'a.txt']);
      gitExec(repoDir, ['commit', '-m', 'parent2 change']);
      const p2Sha = gitExec(repoDir, ['rev-parse', 'HEAD']);
      gitExec(repoDir, ['checkout', 'dev']);

      // Worktree parent1 commit + conflict merge commit M
      gitExec(repoDir, ['worktree', 'add', '-b', 'pair/tsk_wt_merge', wtDir, baseSha]);
      await writeFile(join(wtDir, 'a.txt'), 'parent1\n', 'utf8');
      gitExec(wtDir, ['add', 'a.txt']);
      gitExec(wtDir, ['commit', '-m', 'parent1 change']);
      const p1Sha = gitExec(wtDir, ['rev-parse', 'HEAD']);
      expect(() => gitExec(wtDir, ['merge', '--no-ff', '--no-commit', p2Sha])).toThrow();
      await writeFile(join(wtDir, 'a.txt'), 'merged-resolved\n', 'utf8');
      gitExec(wtDir, ['add', 'a.txt']);
      gitExec(wtDir, ['commit', '-m', 'merge parent2 with resolved conflict']);
      const mergeHeadSha = gitExec(wtDir, ['rev-parse', 'HEAD']);

      // Integrate BOTH parents into dev (p1 via clean cherry-pick, p2 via -X theirs merge) without M's resolved conflict content
      gitExec(repoDir, ['cherry-pick', p1Sha]);
      gitExec(repoDir, ['merge', '--no-ff', '-X', 'theirs', '-m', 'merge p2 without conflict fix', p2Sha]);
      expect(gitExec(repoDir, ['show', 'dev:a.txt'])).toBe('parent2');

      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      _setPairExecutionWaitTimingForTests({ timeoutMs: 5_000, pollMs: 40 });
      seedPair(store, 'proj', 'tsk_wt_merge', {
        status: 'done',
        title: 'Merge resolution fix',
        structuredSummary: 'Resolved merge conflict in a.txt',
        brainAcceptedAt: Date.now(),
        workspace: { kind: 'worktree', path: wtDir, base: baseSha, lastHead: mergeHeadSha, status: 'active' },
        material: { worktree: wtDir, head: mergeHeadSha, base: baseSha },
      });

      let cycle2Started = false;
      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (prompt.includes('Previous cycle audit scope')) cycle2Started = true;
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nOutput.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'task_pairs';
            template.pairTaskIds = template.cycleIndex === 1 ? ['tsk_wt_merge'] : ['tsk_wt_merge_c2'];
            if (template.cycleIndex === 2) {
              seedPair(store, 'proj', 'tsk_wt_merge_c2', 'working', 'Cycle 2 audit follow-up');
            }
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
        userText: 'merge resolution integration check',
        fileContents: [],
        serverLink: serverLinkMock as any,
        rounds: 2,
      });

      const waitStart = Date.now();
      while (Date.now() - waitStart < 3000) {
        if (getP2pRun(run.id)?.executionPairTaskIds?.includes('tsk_wt_merge')) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 150));
      expect(cycle2Started).toBe(false);

      // Now land the merged result onto dev -> Cycle 2 starts cleanly
      gitExec(repoDir, ['cherry-pick', '-m', '2', mergeHeadSha]);
      expect(gitExec(repoDir, ['show', 'dev:a.txt'])).toBe('merged-resolved');

      const done = await waitForStatus(run.id, ['completed'], 5000);
      expect(done.status).toBe('completed');
      expect(cycle2Started).toBe(true);
    });

    it('aborts in-flight async git checks immediately on run cancel, cleans wait listeners first, and skips later pairs', async () => {
      const repoDir = join(tempProjectDir, 'cancel-git-repo');
      const wt1Dir = join(tempProjectDir, 'cancel-git-wt1');
      const wt2Dir = join(tempProjectDir, 'cancel-git-wt2');
      await mkdir(repoDir, { recursive: true });
      gitExec(repoDir, ['init', '-b', 'dev']);
      gitExec(repoDir, ['config', 'user.email', 'test@example.com']);
      gitExec(repoDir, ['config', 'user.name', 'Test']);
      await writeFile(join(repoDir, 'a.txt'), 'base\n', 'utf8');
      gitExec(repoDir, ['add', 'a.txt']);
      gitExec(repoDir, ['commit', '-m', 'base']);
      const baseSha = gitExec(repoDir, ['rev-parse', 'HEAD']);

      gitExec(repoDir, ['worktree', 'add', '-b', 'pair/tsk_cg_1', wt1Dir, 'dev']);
      await writeFile(join(wt1Dir, 'a.txt'), 'fix1\n', 'utf8');
      gitExec(wt1Dir, ['add', 'a.txt']);
      gitExec(wt1Dir, ['commit', '-m', 'fix 1']);
      const head1Sha = gitExec(wt1Dir, ['rev-parse', 'HEAD']);

      gitExec(repoDir, ['worktree', 'add', '-b', 'pair/tsk_cg_2', wt2Dir, 'dev']);
      await writeFile(join(wt2Dir, 'b.txt'), 'fix2\n', 'utf8');
      gitExec(wt2Dir, ['add', 'b.txt']);
      gitExec(wt2Dir, ['commit', '-m', 'fix 2']);
      const head2Sha = gitExec(wt2Dir, ['rev-parse', 'HEAD']);
      gitExec(repoDir, ['cherry-pick', head1Sha, head2Sha]);

      let releaseGitCheck: (() => void) | null = null;
      let pair1GitBlocked = false;
      let pair2GitStarted = false;
      const runRealGit = (cwd: string, args: readonly string[], timeoutMs: number) => new Promise<{ ok: boolean; stdout: string; exitCode?: number }>((resolve) => {
        execFile('git', ['-C', cwd, ...args], { timeout: timeoutMs }, (err, stdout) => {
          resolve({
            ok: !err,
            stdout: String(stdout ?? ''),
            ...(err && typeof (err as { code?: unknown }).code === 'number' ? { exitCode: (err as { code: number }).code } : {}),
          });
        });
      });
      setIntegrationDriftDepsForTests({
        git: async (cwd, args, timeoutMs) => {
          if (cwd === wt2Dir) pair2GitStarted = true;
          if (cwd === wt1Dir && args[0] === 'merge-base' && args[1] === '--is-ancestor' && !pair1GitBlocked) {
            pair1GitBlocked = true;
            await new Promise<void>((resolve) => { releaseGitCheck = resolve; });
          }
          return runRealGit(cwd, args, timeoutMs);
        },
      });

      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      let activeWaitListeners = 0;
      const origOnPairSaved = store.onPairSaved.bind(store);
      vi.spyOn(store, 'onPairSaved').mockImplementation((listener) => {
        activeWaitListeners += 1;
        const unsubscribe = origOnPairSaved(listener);
        return () => {
          activeWaitListeners -= 1;
          unsubscribe();
        };
      });
      _setPairExecutionWaitTimingForTests({ timeoutMs: 30_000, pollMs: 5_000 });
      seedPair(store, 'proj', 'tsk_cg_1', {
        status: 'done',
        title: 'First pair',
        brainAcceptedAt: Date.now(),
        workspace: { kind: 'worktree', path: wt1Dir, base: baseSha, lastHead: head1Sha, status: 'active' },
        material: { worktree: wt1Dir, head: head1Sha, base: baseSha },
      });
      seedPair(store, 'proj', 'tsk_cg_2', {
        status: 'done',
        title: 'Second pair',
        brainAcceptedAt: Date.now(),
        workspace: { kind: 'worktree', path: wt2Dir, base: baseSha, lastHead: head2Sha, status: 'active' },
        material: { worktree: wt2Dir, head: head2Sha, base: baseSha },
      });

      let cycle2Started = false;
      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (prompt.includes('Previous cycle audit scope')) cycle2Started = true;
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nOutput.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'task_pairs';
            template.pairTaskIds = ['tsk_cg_1', 'tsk_cg_2'];
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
        userText: 'cancel during blocked git check',
        fileContents: [],
        serverLink: serverLinkMock as any,
        rounds: 2,
      });

      const waitStart = Date.now();
      while (Date.now() - waitStart < 3000) {
        if (pair1GitBlocked) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(pair1GitBlocked).toBe(true);
      expect(activeWaitListeners).toBe(1);

      // Cancel BEFORE releasing the blocked git check
      const cancelStart = Date.now();
      await expect(cancelP2pRun(run.id, serverLinkMock as any, { source: 'test', reason: 'user_cancel' })).resolves.toBe(true);
      expect(Date.now() - cancelStart).toBeLessThan(1000);
      await new Promise((r) => setTimeout(r, 30));

      // Wait listener cleanup must have run immediately without waiting on releaseGitCheck,
      // and the second pair must never have started its git check.
      expect(activeWaitListeners).toBe(0);
      expect(pair2GitStarted).toBe(false);
      expect(cycle2Started).toBe(false);

      // Now release the blocked git check -> still must NOT start cycle 2 or second pair git check.
      releaseGitCheck?.();
      await new Promise((r) => setTimeout(r, 80));
      expect(pair2GitStarted).toBe(false);
      expect(cycle2Started).toBe(false);
      expect(activeWaitListeners).toBe(0);
    });

    it('fails closed when non-Brain clone routing targets a session outside the caller project', async () => {
      const run = await startP2pRun({
        initiatorSession: 'deck_proj_w1',
        targets: [{ session: 'deck_proj_w2', mode: 'audit' }],
        userText: 'non-brain clone routing cross-project check',
        fileContents: [],
        serverLink: serverLinkMock as any,
        dedicatedExecutionRouting: { enabled: true, templateSessionName: 'deck_other_w2' },
      });

      const failed = await waitForStatus(run.id, ['failed'], 5000);
      expect(failed.error).toContain('template_outside_project:deck_other_w2');
    });

    it('advances cycle 2 after a clean upstream merge when Brain cherry-picks each pair commit onto moved dev', async () => {
      const repoDir = join(tempProjectDir, 'clean-merge-repo');
      const wtDir = join(tempProjectDir, 'clean-merge-wt');
      await mkdir(repoDir, { recursive: true });
      gitExec(repoDir, ['init', '-b', 'dev']);
      gitExec(repoDir, ['config', 'user.email', 'test@example.com']);
      gitExec(repoDir, ['config', 'user.name', 'Test']);
      await writeFile(join(repoDir, 'base.txt'), 'base\n', 'utf8');
      gitExec(repoDir, ['add', 'base.txt']);
      gitExec(repoDir, ['commit', '-m', 'base']);
      const baseSha = gitExec(repoDir, ['rev-parse', 'HEAD']);

      // Pair creates 2 commits on independent files, then cleanly merges upstream dev.
      gitExec(repoDir, ['worktree', 'add', '-b', 'pair/tsk_wt_clean_merge', wtDir, baseSha]);
      await writeFile(join(wtDir, 'f1.txt'), 'fix1\n', 'utf8');
      gitExec(wtDir, ['add', 'f1.txt']);
      gitExec(wtDir, ['commit', '-m', 'feat: f1']);
      const c1Sha = gitExec(wtDir, ['rev-parse', 'HEAD']);
      await writeFile(join(wtDir, 'f2.txt'), 'fix2\n', 'utf8');
      gitExec(wtDir, ['add', 'f2.txt']);
      gitExec(wtDir, ['commit', '-m', 'feat: f2']);
      const c2Sha = gitExec(wtDir, ['rev-parse', 'HEAD']);

      await writeFile(join(repoDir, 'upstream.txt'), 'u1\n', 'utf8');
      gitExec(repoDir, ['add', 'upstream.txt']);
      gitExec(repoDir, ['commit', '-m', 'chore: upstream 1']);
      const u1Sha = gitExec(repoDir, ['rev-parse', 'HEAD']);

      gitExec(wtDir, ['merge', '--no-ff', '-m', 'merge upstream dev cleanly', u1Sha]);
      const cleanMergeHeadSha = gitExec(wtDir, ['rev-parse', 'HEAD']);

      // Brain cherry-picks c1 and c2 individually onto dev (and another upstream commit lands later).
      gitExec(repoDir, ['cherry-pick', c1Sha, c2Sha]);
      await writeFile(join(repoDir, 'upstream2.txt'), 'u2\n', 'utf8');
      gitExec(repoDir, ['add', 'upstream2.txt']);
      gitExec(repoDir, ['commit', '-m', 'chore: upstream 2']);

      const store = new TaskPairStore(':memory:');
      setTaskPairStoreForTests(store);
      _setPairExecutionWaitTimingForTests({ timeoutMs: 5_000, pollMs: 40 });
      seedPair(store, 'proj', 'tsk_wt_clean_merge', {
        status: 'done',
        title: 'Clean upstream merge fix',
        structuredSummary: 'Merged upstream dev cleanly with f1 + f2 fixes',
        brainAcceptedAt: Date.now(),
        workspace: { kind: 'worktree', path: wtDir, base: baseSha, lastHead: cleanMergeHeadSha, status: 'active' },
        material: { worktree: wtDir, head: cleanMergeHeadSha, base: baseSha },
      });

      let cycle2Started = false;
      sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
        if (prompt.includes('Previous cycle audit scope')) cycle2Started = true;
        if (prompt.includes('[P2P Discussion Task')) {
          const filePath = pathFromPrompt(prompt);
          const heading = headingFromPrompt(prompt);
          await appendFile(filePath, `\n## ${heading}\n\nOutput.\n`, 'utf8');
          if (prompt.includes('Execution proof required')) {
            const { markerPath, template } = extractPromptMarkerSpec(prompt);
            template.executionMode = 'task_pairs';
            template.pairTaskIds = template.cycleIndex === 1 ? ['tsk_wt_clean_merge'] : ['tsk_wt_clean_merge_c2'];
            if (template.cycleIndex === 2) {
              seedPair(store, 'proj', 'tsk_wt_clean_merge_c2', 'working', 'Cycle 2 audit follow-up');
            }
            await writeFile(markerPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
          }
          setTimeout(() => notifySessionIdle(session), 20);
        }
      });

      const run = await startP2pRun({
        initiatorSession: 'deck_proj_brain',
        targets: [{ session: 'deck_proj_w1', mode: 'audit' }],
        userText: 'clean upstream merge individual cherry-pick cycle 2 check',
        fileContents: [],
        serverLink: serverLinkMock as any,
        rounds: 2,
      });

      const done = await waitForStatus(run.id, ['completed'], 5000);
      expect(done.status).toBe('completed');
      expect(cycle2Started).toBe(true);
    });
  });
});
