import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE, MCP_TOOL_GROUPS } from '../../shared/mcp-tool-discovery.js';
import {
  MEMORY_MCP_SESSION_CREATE_HOOK_PATH,
  MEMORY_MCP_SESSION_RENAME_HOOK_PATH,
  MEMORY_MCP_TOOL_NAMES,
} from '../../shared/memory-mcp-contracts.js';
import {
  SESSION_CONTROL_COLLAB_PATHS,
  SESSION_CONTROL_RPC_MSG,
  SESSION_CREATE_ERROR,
  SESSION_LABEL_MAX_CHARS,
  SESSION_RENAME_ERROR,
  normalizeSessionLabelInput,
  type SessionCreateResult,
  type SessionRenameResult,
} from '../../shared/session-mcp-control.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import { finalizeRemoteLabelOnDaemon, renameSessionOnDaemon, peekSessionLabelVersion } from '../../src/daemon/session-rename.js';
import { mergeWorkerSessionSnapshot } from '../../src/daemon/session-bootstrap.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import { mergeDefaultToolDeps } from '../../src/daemon/memory-mcp-server.js';
import { startHookServer } from '../../src/daemon/hook-server.js';
import { collabCreateSession, collabRenameSession } from '../../src/daemon/collab-client.js';
import { createMainSessionFromMcp } from '../../src/daemon/command-handler.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';

const brainCaller: McpRuntimeCaller = {
  userId: 'user-1',
  namespace: { scope: 'user_private', userId: 'user-1', projectId: 'proj-alpha' },
  sessionName: 'deck_alpha_brain',
  projectName: 'alpha',
  projectRoot: '/tmp/imcodes-test-alpha',
  serverId: 'srv-local',
  providerId: 'claude-code-sdk',
  transport: 'in_process',
};

const subCaller: McpRuntimeCaller = {
  ...brainCaller,
  sessionName: 'deck_sub_w1',
};

function makeRecord(overrides: Partial<SessionRecord>): SessionRecord {
  return {
    name: 'deck_alpha_brain',
    projectName: 'alpha',
    role: 'brain',
    agentType: 'claude-code-sdk',
    projectDir: '/tmp/imcodes-test-alpha',
    state: 'idle',
    restarts: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('normalizeSessionLabelInput', () => {
  it('handles valid labels, Unicode/CJK, clearing, trimming, and rejects invalid extremes', () => {
    expect(normalizeSessionLabelInput('  主控会话 🚀  ')).toEqual({ ok: true, label: '主控会话 🚀' });
    expect(normalizeSessionLabelInput(null)).toEqual({ ok: true, label: null });
    expect(normalizeSessionLabelInput('')).toEqual({ ok: true, label: null });
    expect(normalizeSessionLabelInput('   ')).toEqual({ ok: true, label: null });
    const exactMax = 'x'.repeat(SESSION_LABEL_MAX_CHARS);
    expect(normalizeSessionLabelInput(exactMax)).toEqual({ ok: true, label: exactMax });
    expect(normalizeSessionLabelInput('x'.repeat(SESSION_LABEL_MAX_CHARS + 1))).toMatchObject({ ok: false });
    expect(normalizeSessionLabelInput('bad\nlabel')).toMatchObject({ ok: false });
    expect(normalizeSessionLabelInput('bad\x00label')).toMatchObject({ ok: false });
    expect(normalizeSessionLabelInput(42)).toMatchObject({ ok: false });
  });
});

describe('session_rename & session_create discovery', () => {
  it('places both tools in supervision group and keeps them out of default active bootstrap', () => {
    const supervisionTools = MCP_TOOL_GROUPS.find((g) => g.id === 'supervision')?.tools ?? [];
    expect(supervisionTools).toContain(MEMORY_MCP_TOOL_NAMES.SESSION_RENAME);
    expect(supervisionTools).toContain(MEMORY_MCP_TOOL_NAMES.SESSION_CREATE);
    expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).not.toContain(MEMORY_MCP_TOOL_NAMES.SESSION_RENAME);
    expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).not.toContain(MEMORY_MCP_TOOL_NAMES.SESSION_CREATE);
  });
});

describe('renameSessionOnDaemon', () => {
  function setupStore(initial: SessionRecord[]) {
    const map = new Map(initial.map((r) => [r.name, { ...r }]));
    const sent: Array<Record<string, unknown>> = [];
    const syncSubSessionLabel = vi.fn(async () => {});
    const pushSessionList = vi.fn(async () => {});
    const serverLink = { send: vi.fn((msg: Record<string, unknown>) => sent.push(msg)) };
    const deps = {
      getSession: (name: string) => map.get(name),
      listSessions: () => [...map.values()],
      upsertSession: (rec: SessionRecord) => { map.set(rec.name, rec); },
      serverLink: serverLink as never,
      syncSubSessionLabel,
      pushSessionList,
    };
    return { map, sent, syncSubSessionLabel, pushSessionList, deps };
  }

  it('allows Brain to rename itself, its project sub-session, and another local main session, and clear with null', async () => {
    const { map, sent, syncSubSessionLabel, pushSessionList, deps } = setupStore([
      makeRecord({ name: 'deck_alpha_brain', projectName: 'alpha' }),
      makeRecord({ name: 'deck_sub_w1', projectName: 'alpha', role: 'w1', parentSession: 'deck_alpha_brain' }),
      makeRecord({ name: 'deck_beta_brain', projectName: 'beta' }),
    ]);

    const r1 = await renameSessionOnDaemon({ callerName: 'deck_alpha_brain', target: 'deck_sub_w1', label: '代码审查员' }, deps);
    expect(r1).toMatchObject({ ok: true, sessionName: 'deck_sub_w1', sessionKind: 'sub', label: '代码审查员' });
    expect((r1 as { labelVersion?: { epoch: string; seq: number } }).labelVersion?.seq).toBeGreaterThan(0);
    expect(map.get('deck_sub_w1')?.label).toBe('代码审查员');
    expect(syncSubSessionLabel).toHaveBeenCalledWith('w1', 'deck_sub_w1', '代码审查员', expect.objectContaining({ epoch: expect.any(String), seq: expect.any(Number) }));

    const rClear = await renameSessionOnDaemon({ callerName: 'deck_alpha_brain', target: 'deck_sub_w1', label: null }, deps);
    expect(rClear).toMatchObject({ ok: true, sessionName: 'deck_sub_w1', sessionKind: 'sub', label: null });
    expect(map.get('deck_sub_w1')?.label).toBeUndefined();
    expect(syncSubSessionLabel).toHaveBeenLastCalledWith('w1', 'deck_sub_w1', undefined, expect.objectContaining({ epoch: expect.any(String), seq: expect.any(Number) }));

    const rMain = await renameSessionOnDaemon({ callerName: 'deck_alpha_brain', target: 'deck_beta_brain', label: 'Beta 主脑' }, deps);
    expect(rMain).toMatchObject({ ok: true, sessionName: 'deck_beta_brain', sessionKind: 'main', label: 'Beta 主脑' });
    expect(sent).toContainEqual({
      type: SESSION_CONTROL_RPC_MSG.RELABEL_SYNC,
      sessionName: 'deck_beta_brain',
      label: 'Beta 主脑',
      labelVersion: expect.objectContaining({ epoch: expect.any(String), seq: expect.any(Number) }),
    });
    expect(pushSessionList).toHaveBeenCalledTimes(1);

    // Two-phase remote RPC: prepare MUST NOT mutate SQLite, emit sync frames, OR advance committed peekSessionLabelVersion()
    sent.length = 0;
    syncSubSessionLabel.mockClear();
    pushSessionList.mockClear();
    const prepLabelBefore = map.get('deck_sub_w1')?.label;
    const committedBefore = peekSessionLabelVersion('deck_sub_w1');
    const rPrep = await renameSessionOnDaemon({ target: 'deck_sub_w1', label: 'PreparedOnly', bypassCallerAuth: true, phase: 'prepare' }, deps);
    expect(rPrep).toMatchObject({ ok: true, label: 'PreparedOnly' });
    expect(map.get('deck_sub_w1')?.label).toBe(prepLabelBefore);
    // Critical Round 3 P0 #1 invariant: ordinary subsession.sync during prepare sees the COMMITTED version, NOT the candidate!
    expect(peekSessionLabelVersion('deck_sub_w1')).toEqual(committedBefore);
    expect(sent).toHaveLength(0);
    expect(syncSubSessionLabel).not.toHaveBeenCalled();
    expect(pushSessionList).not.toHaveBeenCalled();

    const prepVer = (rPrep as { labelVersion?: { epoch: string; seq: number } }).labelVersion!;
    const prepInst = (rPrep as { sessionInstanceId?: string | null }).sessionInstanceId ?? null;
    expect(prepVer.seq).toBeGreaterThan(committedBefore.seq);

    // Late commit from a different daemon epoch (post-restart) MUST be rejected with CONFLICT
    const rWrongEpoch = await renameSessionOnDaemon({ target: 'deck_sub_w1', label: 'WrongEpoch', bypassCallerAuth: true, skipServerSync: true, phase: 'commit', labelVersion: { epoch: 'old-daemon-epoch', seq: 999 }, expectedSessionInstanceId: prepInst }, deps);
    expect(rWrongEpoch).toMatchObject({ ok: false, error: SESSION_RENAME_ERROR.CONFLICT });
    expect(map.get('deck_sub_w1')?.label).toBe(prepLabelBefore);

    // Commit after session restart (sessionInstanceId changed) MUST be rejected with CONFLICT
    const rWrongInst = await renameSessionOnDaemon({ target: 'deck_sub_w1', label: 'WrongInst', bypassCallerAuth: true, skipServerSync: true, phase: 'commit', labelVersion: prepVer, expectedSessionInstanceId: 'replaced-instance-id' }, deps);
    expect(rWrongInst).toMatchObject({ ok: false, error: SESSION_RENAME_ERROR.CONFLICT });
    expect(map.get('deck_sub_w1')?.label).toBe(prepLabelBefore);

    const rCommit = await renameSessionOnDaemon({ target: 'deck_sub_w1', label: 'PreparedOnly', bypassCallerAuth: true, skipServerSync: true, phase: 'commit', labelVersion: prepVer, expectedSessionInstanceId: prepInst }, deps);
    expect(rCommit).toMatchObject({ ok: true, label: 'PreparedOnly' });
    // Staged two-phase commit MUST NOT mutate SQLite or committed peekSessionLabelVersion()
    // before Server confirms persistence via RENAME_FINALIZE (prevents post-504 ordinary sync leak).
    expect(map.get('deck_sub_w1')?.label).toBe(prepLabelBefore);
    expect(peekSessionLabelVersion('deck_sub_w1')).toEqual(committedBefore);
    expect(sent).toHaveLength(0);
    expect(syncSubSessionLabel).not.toHaveBeenCalled();

    // Idempotent retry with exact same version and label succeeds; conflicting pending label returns CONFLICT
    const rRetry = await renameSessionOnDaemon({ target: 'deck_sub_w1', label: 'PreparedOnly', bypassCallerAuth: true, skipServerSync: true, phase: 'commit', labelVersion: prepVer, expectedSessionInstanceId: prepInst }, deps);
    expect(rRetry).toMatchObject({ ok: true, label: 'PreparedOnly' });
    const rConflictPending = await renameSessionOnDaemon({ target: 'deck_sub_w1', label: 'DifferentAtSameSeq', bypassCallerAuth: true, skipServerSync: true, phase: 'commit', labelVersion: prepVer, expectedSessionInstanceId: prepInst }, deps);
    expect(rConflictPending).toMatchObject({ ok: false, error: SESSION_RENAME_ERROR.CONFLICT });

    // Server finalize with committed=false drops staged entry cleanly without mutating SQLite or committed version
    expect(finalizeRemoteLabelOnDaemon({ target: 'deck_sub_w1', labelVersion: prepVer, committed: false }, deps)).toBe(false);
    expect(map.get('deck_sub_w1')?.label).toBe(prepLabelBefore);
    expect(peekSessionLabelVersion('deck_sub_w1')).toEqual(committedBefore);

    // Re-stage and finalize with committed=true; failed upsert MUST NOT advance committed version OR drop staged entry
    const rRestage = await renameSessionOnDaemon({ target: 'deck_sub_w1', label: 'PreparedOnly', bypassCallerAuth: true, skipServerSync: true, phase: 'commit', labelVersion: prepVer, expectedSessionInstanceId: prepInst }, deps);
    expect(rRestage).toMatchObject({ ok: true, label: 'PreparedOnly' });
    const failingDeps = { ...deps, upsertSession: () => { throw new Error('sqlite busy'); } };
    expect(() => finalizeRemoteLabelOnDaemon({ target: 'deck_sub_w1', labelVersion: prepVer, committed: true }, failingDeps)).toThrow('sqlite busy');
    expect(map.get('deck_sub_w1')?.label).toBe(prepLabelBefore);
    expect(peekSessionLabelVersion('deck_sub_w1')).toEqual(committedBefore);

    // Replayed finalize WITHOUT re-staging recovers because staged entry was retained after SQLite failure!
    expect(finalizeRemoteLabelOnDaemon({ target: 'deck_sub_w1', labelVersion: prepVer, committed: true }, deps)).toBe(true);
    expect(map.get('deck_sub_w1')?.label).toBe('PreparedOnly');
    expect(peekSessionLabelVersion('deck_sub_w1')).toEqual(prepVer);

    // Self-contained finalize replay carrying label + expectedSessionInstanceId converges even with no staged entry in memory
    const nextPrep = await renameSessionOnDaemon({ target: 'deck_beta_brain', label: 'ReplayMain', bypassCallerAuth: true, phase: 'prepare' }, deps);
    const nextVer = (nextPrep as { labelVersion: { epoch: string; seq: number } }).labelVersion;
    const nextInst = (nextPrep as { sessionInstanceId?: string | null }).sessionInstanceId ?? null;
    expect(finalizeRemoteLabelOnDaemon({ target: 'deck_beta_brain', label: 'ReplayMain', labelVersion: nextVer, expectedSessionInstanceId: nextInst, committed: true }, deps)).toBe(true);
    expect(map.get('deck_beta_brain')?.label).toBe('ReplayMain');
    expect(peekSessionLabelVersion('deck_beta_brain')).toEqual(nextVer);

    // Close + recreate same-name session: repeated stale finalize MUST NOT mutate the replacement session (even after staged entry is cleared)
    const oldSub = makeRecord({ name: 'deck_sub_reborn', projectName: 'alpha', role: 'w1', parentSession: 'deck_alpha_brain', sessionInstanceId: 'inst-old', label: 'OldName' });
    map.set(oldSub.name, oldSub);
    const rebornPrep = await renameSessionOnDaemon({ target: 'deck_sub_reborn', label: 'StaleRename', bypassCallerAuth: true, phase: 'prepare' }, deps);
    const rebornVer = (rebornPrep as { labelVersion: { epoch: string; seq: number } }).labelVersion;
    await renameSessionOnDaemon({ target: 'deck_sub_reborn', label: 'StaleRename', bypassCallerAuth: true, skipServerSync: true, phase: 'commit', labelVersion: rebornVer, expectedSessionInstanceId: 'inst-old' }, deps);
    map.set('deck_sub_reborn', makeRecord({ name: 'deck_sub_reborn', projectName: 'alpha', role: 'w1', parentSession: 'deck_alpha_brain', sessionInstanceId: 'inst-new', label: 'NewName' }));
    // First finalize detects instance mismatch and clears staged entry
    expect(finalizeRemoteLabelOnDaemon({ target: 'deck_sub_reborn', label: 'StaleRename', labelVersion: rebornVer, expectedSessionInstanceId: 'inst-old', committed: true }, deps)).toBe(false);
    // Repeated replay with no staged entry MUST still reject replaced instance
    expect(finalizeRemoteLabelOnDaemon({ target: 'deck_sub_reborn', label: 'StaleRename', labelVersion: rebornVer, expectedSessionInstanceId: 'inst-old', committed: true }, deps)).toBe(false);
    // Replay missing expectedSessionInstanceId when no staged entry exists MUST fail closed
    expect(finalizeRemoteLabelOnDaemon({ target: 'deck_sub_reborn', label: 'StaleRename', labelVersion: rebornVer, committed: true }, deps)).toBe(false);
    expect(map.get('deck_sub_reborn')?.label).toBe('NewName');

    // Snapshot merge: explicit label:null clears local label; omitted label (legacy server) preserves local label
    const existingMain = makeRecord({ name: 'deck_alpha_brain', projectName: 'alpha', label: 'KeepMe' });
    const clearedSnap = mergeWorkerSessionSnapshot(existingMain, {
      name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code-sdk', project_dir: '/tmp/imcodes-test-alpha', state: 'idle', label: null,
    });
    expect(clearedSnap.label).toBeUndefined();
    const legacySnap = mergeWorkerSessionSnapshot(existingMain, {
      name: 'deck_alpha_brain', project_name: 'alpha', role: 'brain', agent_type: 'claude-code-sdk', project_dir: '/tmp/imcodes-test-alpha', state: 'idle',
    });
    expect(legacySnap.label).toBe('KeepMe');

    // Conflicting same version with different label OR older seq MUST be rejected with CONFLICT after commit
    const rConflictSame = await renameSessionOnDaemon({ target: 'deck_sub_w1', label: 'DifferentAtSameSeq', bypassCallerAuth: true, skipServerSync: true, phase: 'commit', labelVersion: prepVer, expectedSessionInstanceId: prepInst }, deps);
    expect(rConflictSame).toMatchObject({ ok: false, error: SESSION_RENAME_ERROR.CONFLICT });
    const rStale = await renameSessionOnDaemon({ target: 'deck_sub_w1', label: 'StaleOld', bypassCallerAuth: true, skipServerSync: true, phase: 'commit', labelVersion: { epoch: prepVer.epoch, seq: Math.max(0, prepVer.seq - 1) }, expectedSessionInstanceId: prepInst }, deps);
    expect(rStale).toMatchObject({ ok: false, error: SESSION_RENAME_ERROR.CONFLICT });
    expect(map.get('deck_sub_w1')?.label).toBe('PreparedOnly');

    // Direct local rename: failed SQLite write MUST NOT advance peekSessionLabelVersion()
    await expect(renameSessionOnDaemon({ callerName: 'deck_alpha_brain', target: 'deck_sub_w1', label: 'LocalFail' }, failingDeps))
      .rejects.toThrow('sqlite busy');
    expect(map.get('deck_sub_w1')?.label).toBe('PreparedOnly');
    expect(peekSessionLabelVersion('deck_sub_w1')).toEqual(prepVer);

    // Remote RPC mode (skipServerSync: true) MUST NOT emit premature sync frames before Server confirm/recheck
    sent.length = 0;
    syncSubSessionLabel.mockClear();
    pushSessionList.mockClear();
    const rRemoteSub = await renameSessionOnDaemon({ target: 'deck_sub_w1', label: 'RemoteSub', bypassCallerAuth: true, skipServerSync: true }, deps);
    const rRemoteMain = await renameSessionOnDaemon({ target: 'deck_beta_brain', label: 'RemoteMain', bypassCallerAuth: true, skipServerSync: true }, deps);
    expect(rRemoteSub).toMatchObject({ ok: true, label: 'RemoteSub' });
    expect(rRemoteMain).toMatchObject({ ok: true, label: 'RemoteMain' });
    expect((rRemoteSub as { labelVersion?: { seq: number } }).labelVersion!.seq)
      .toBeGreaterThan((rClear as { labelVersion?: { seq: number } }).labelVersion!.seq);
    expect(sent).toHaveLength(0);
    expect(syncSubSessionLabel).not.toHaveBeenCalled();
    expect(pushSessionList).not.toHaveBeenCalled();
  });

  it('enforces auth matrix: sub self OK, sub->sibling/brain forbidden, Brain->other-project-sub forbidden, stopped rejected', async () => {
    const { map, deps } = setupStore([
      makeRecord({ name: 'deck_alpha_brain', projectName: 'alpha' }),
      makeRecord({ name: 'deck_beta_brain', projectName: 'beta' }),
      makeRecord({ name: 'deck_sub_w1', projectName: 'alpha', role: 'w1', parentSession: 'deck_alpha_brain' }),
      makeRecord({ name: 'deck_sub_w2', projectName: 'alpha', role: 'w2', parentSession: 'deck_alpha_brain' }),
      makeRecord({ name: 'deck_sub_b1', projectName: 'beta', role: 'b1', parentSession: 'deck_beta_brain' }),
      makeRecord({ name: 'deck_sub_dead', projectName: 'alpha', role: 'dead', parentSession: 'deck_alpha_brain', state: 'stopped' }),
    ]);

    expect(await renameSessionOnDaemon({ callerName: 'deck_sub_w1', target: 'deck_sub_w1', label: 'Self' }, deps))
      .toMatchObject({ ok: true, sessionName: 'deck_sub_w1', sessionKind: 'sub', label: 'Self' });
    expect(await renameSessionOnDaemon({ callerName: 'deck_sub_w1', target: 'deck_sub_w2', label: 'No' }, deps))
      .toMatchObject({ ok: false, error: SESSION_RENAME_ERROR.SCOPE_FORBIDDEN });
    expect(await renameSessionOnDaemon({ callerName: 'deck_sub_w1', target: 'deck_alpha_brain', label: 'No' }, deps))
      .toMatchObject({ ok: false, error: SESSION_RENAME_ERROR.SCOPE_FORBIDDEN });
    expect(await renameSessionOnDaemon({ callerName: 'deck_alpha_brain', target: 'deck_sub_b1', label: 'No' }, deps))
      .toMatchObject({ ok: false, error: SESSION_RENAME_ERROR.SCOPE_FORBIDDEN });
    expect(await renameSessionOnDaemon({ callerName: 'deck_alpha_brain', target: 'deck_sub_dead', label: 'No' }, deps))
      .toMatchObject({ ok: false, error: SESSION_RENAME_ERROR.SESSION_NOT_FOUND });
    expect(await renameSessionOnDaemon({ target: 'deck_sub_b1', label: 'ServerAuthorized', bypassCallerAuth: true }, deps))
      .toMatchObject({ ok: true, sessionName: 'deck_sub_b1', sessionKind: 'sub', label: 'ServerAuthorized' });
    expect(map.get('deck_sub_w2')?.label).toBeUndefined();
    expect(map.get('deck_sub_b1')?.label).toBe('ServerAuthorized');
  });
});

describe('session_rename & session_create MCP tool handlers', () => {
  it('routes local and exact-own-serverId locally, and routes conflicting/remote server remotely', async () => {
    const renameSession = vi.fn(async (req): Promise<SessionRenameResult> => ({
      ok: true,
      sessionName: req.target ?? 'deck_alpha_brain',
      sessionKind: 'main',
      label: req.label,
    }));
    const collabRename = vi.fn(async (): Promise<SessionRenameResult> => ({
      ok: true,
      sessionName: 'deck_remote_brain',
      sessionKind: 'main',
      label: 'Remote',
      serverId: 'srv-remote',
      serverName: 'mini',
    }));
    const createSession = vi.fn(async (req): Promise<SessionCreateResult> => ({
      ok: true,
      sessionName: `deck_${req.project}_brain`,
      projectName: req.project,
      projectDir: req.dir ?? `/tmp/${req.project}`,
      agentType: req.agentType ?? 'claude-code-sdk',
      label: req.label ?? null,
    }));
    const collabCreate = vi.fn(async (): Promise<SessionCreateResult> => ({
      ok: true,
      sessionName: 'deck_remote_brain',
      projectName: 'remote',
      projectDir: '/tmp/remote',
      agentType: 'claude-code',
      label: 'Remote Brain',
      serverId: 'srv-remote',
      serverName: 'mini',
    }));

    const handlers = createMemoryMcpToolHandlers(brainCaller, {
      sendDeps: { listSessions: () => [] },
      renameSession,
      createSession,
      collabDeps: {
        renameSession: collabRename,
        createSession: collabCreate,
        clientDeps: {
          loadCredential: async () => ({ serverId: 'srv-local', token: 'tok', serverUrl: 'https://srv.test' }),
        },
      },
    });

    // Local rename
    expect(await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_RENAME]({ label: '本地' }))
      .toEqual({ status: 'ok', sessionName: 'deck_alpha_brain', sessionKind: 'main', label: '本地' });
    // Explicit own serverId -> local
    expect(await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_RENAME]({ target: 'deck_alpha_brain', label: '本机', targetServerId: 'srv-local' }))
      .toEqual({ status: 'ok', sessionName: 'deck_alpha_brain', sessionKind: 'main', label: '本机' });
    expect(collabRename).not.toHaveBeenCalled();

    // Conflicting targetServer name with own serverId -> must go to server for validation, NOT silently run locally
    await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_RENAME]({
      target: 'deck_remote_brain',
      label: 'Remote',
      targetServerId: 'srv-local',
      targetServer: 'mini',
    });
    expect(collabRename).toHaveBeenCalledTimes(1);

    // Remote create
    expect(await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]({
      project: 'remote',
      targetServer: 'mini',
      label: 'Remote Brain',
    })).toMatchObject({ status: 'ok', sessionName: 'deck_remote_brain', serverId: 'srv-remote' });
    expect(collabCreate).toHaveBeenCalledTimes(1);

    // Local create with own serverId
    expect(await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]({
      project: 'gamma',
      targetServerId: 'srv-local',
      label: 'Gamma',
    })).toMatchObject({ status: 'ok', sessionName: 'deck_gamma_brain', label: 'Gamma' });
    expect(createSession).toHaveBeenCalledTimes(1);

    // Validation rejections
    expect(await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]({ project: 'bad', agentType: 'gemini-sdk' }))
      .toMatchObject({ status: 'error', reason: 'validation_failed' });
    expect(await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]({ project: 'bad', dir: '/tmp/a\0b' }))
      .toMatchObject({ status: 'error', reason: 'validation_failed' });
  });

  it('forbids sub-session callers from remote rename and any create, while routing own serverId in targetServer locally', async () => {
    const renameSession = vi.fn(async (req): Promise<SessionRenameResult> => ({
      ok: true,
      sessionName: req.target ?? 'deck_sub_w1',
      sessionKind: 'sub',
      label: req.label,
    }));
    const createSession = vi.fn();
    const collabRename = vi.fn();
    const handlers = createMemoryMcpToolHandlers(subCaller, {
      sendDeps: { listSessions: () => [] },
      renameSession,
      createSession,
      collabDeps: {
        renameSession: collabRename,
        clientDeps: {
          loadCredential: async () => ({ serverId: 'srv-local', token: 'tok', serverUrl: 'https://srv.test' }),
        },
      },
    });
    // Own canonical serverId passed in targetServer MUST route locally (not remote)
    expect(await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_RENAME]({
      target: 'deck_sub_w1',
      label: 'SelfById',
      targetServer: 'srv-local',
    })).toMatchObject({ status: 'ok', sessionName: 'deck_sub_w1', label: 'SelfById' });
    expect(renameSession).toHaveBeenCalledTimes(1);
    expect(collabRename).not.toHaveBeenCalled();

    // Explicit remote canonical serverId is blocked locally for sub-session callers
    expect(await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_RENAME]({
      target: 'deck_remote_brain',
      label: 'Nope',
      targetServerId: 'srv-remote',
    })).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    // Non-ID display name (could be local alias!) forwards to Server with callerSessionName & default target for authoritative check
    collabRename.mockResolvedValueOnce({ ok: true, sessionName: 'deck_sub_w1', sessionKind: 'sub', label: 'AliasSelf' });
    expect(await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_RENAME]({
      label: 'AliasSelf',
      targetServer: 'local-alias',
    })).toMatchObject({ status: 'ok', sessionName: 'deck_sub_w1', label: 'AliasSelf' });
    expect(collabRename).toHaveBeenCalledWith(expect.objectContaining({
      targetSession: 'deck_sub_w1',
      targetServer: 'local-alias',
      callerSessionName: 'deck_sub_w1',
    }), expect.anything());
    expect(await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]({ project: 'nope' }))
      .toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('rejects concurrent duplicate startMainSessionOnDaemon calls for the same project and releases the lock on failure', async () => {
    vi.resetModules();
    let releasePreset!: () => void;
    const presetGate = new Promise<Record<string, string>>((resolve) => {
      releasePreset = () => resolve({});
    });
    const listSessionsMock = vi.fn(() => []);
    const clearResendMock = vi.fn();
    const removeSessionMock = vi.fn();
    const launchCalls = vi.fn();
    vi.doMock('../../shared/test-session-guard.js', async () => {
      const actual = await vi.importActual<typeof import('../../shared/test-session-guard.js')>('../../shared/test-session-guard.js');
      return {
        ...actual,
        isKnownTestSessionName: () => false,
        isKnownTestProjectName: () => false,
        isKnownTestSessionLike: () => false,
      };
    });
    vi.doMock('../../src/store/session-store.js', async () => {
      const actual = await vi.importActual<typeof import('../../src/store/session-store.js')>('../../src/store/session-store.js');
      return {
        ...actual,
        listSessions: listSessionsMock,
        removeSession: removeSessionMock,
        getSession: () => undefined,
      };
    });
    vi.doMock('../../src/daemon/cc-presets.js', () => ({
      getPreset: async () => undefined,
      resolvePresetEnv: () => presetGate,
    }));
    vi.doMock('../../src/daemon/transport-resend-queue.js', async () => {
      const actual = await vi.importActual<typeof import('../../src/daemon/transport-resend-queue.js')>('../../src/daemon/transport-resend-queue.js');
      return { ...actual, clearResend: clearResendMock };
    });
    const { startMainSessionOnDaemon: startIsolated } = await import('../../src/daemon/command-handler.js');
    const first = startIsolated(
      { project: 'imcodes-r2-conc', dir: '/tmp/imcodes-r2-conc', agentType: 'claude-code-sdk', ccPreset: 'slow' },
      null,
      { strictAgentType: true },
    );
    // Second call enters synchronously while first awaits resolvePresetEnv.
    const second = await startIsolated(
      { project: 'imcodes-r2-conc', dir: '/tmp/imcodes-r2-conc', agentType: 'claude-code-sdk', ccPreset: 'slow' },
      null,
      { strictAgentType: true },
    );
    expect(second).toMatchObject({ ok: false, error: SESSION_CREATE_ERROR.DUPLICATE_ACTIVE_SESSION });
    expect(clearResendMock).not.toHaveBeenCalled();
    expect(removeSessionMock).not.toHaveBeenCalled();
    expect(launchCalls).not.toHaveBeenCalled();

    // Unblock first (fails cleanly without real daemon/dir) and confirm lock is released.
    releasePreset();
    await first;
    // Third call is no longer blocked by the in-flight lock (will proceed past DUPLICATE_ACTIVE_SESSION).
    const third = await startIsolated(
      { project: 'imcodes-r2-conc', dir: '/tmp/imcodes-r2-conc/\0bad', agentType: 'claude-code-sdk' },
      null,
      { strictAgentType: true },
    );
    expect(third).toMatchObject({ ok: false, error: SESSION_CREATE_ERROR.INVALID_REQUEST });
    vi.doUnmock('../../shared/test-session-guard.js');
    vi.doUnmock('../../src/store/session-store.js');
    vi.doUnmock('../../src/daemon/cc-presets.js');
    vi.doUnmock('../../src/daemon/transport-resend-queue.js');
    vi.resetModules();
  });

  it('validates createMainSessionFromMcp preconditions without spawning real sessions', async () => {
    expect(await createMainSessionFromMcp({ callerName: 'deck_sub_w1', project: 'proj' }, null))
      .toMatchObject({ ok: false, error: SESSION_CREATE_ERROR.SCOPE_FORBIDDEN });
    expect(await createMainSessionFromMcp({ bypassCallerAuth: true, project: '   ' }, null))
      .toMatchObject({ ok: false, error: SESSION_CREATE_ERROR.INVALID_REQUEST });
    expect(await createMainSessionFromMcp({ bypassCallerAuth: true, project: 'proj', dir: '/tmp/a\0b' }, null))
      .toMatchObject({ ok: false, error: SESSION_CREATE_ERROR.INVALID_REQUEST });
    expect(await createMainSessionFromMcp({ bypassCallerAuth: true, project: 'proj', agentType: 'gemini-sdk' }, null))
      .toMatchObject({ ok: false, error: SESSION_CREATE_ERROR.UNSUPPORTED_AGENT_TYPE });
    expect(await createMainSessionFromMcp({ bypassCallerAuth: true, project: 'imcodes-e2e-guard-check', dir: '/tmp/imcodes-e2e-guard' }, null))
      .toMatchObject({ ok: false, error: SESSION_CREATE_ERROR.TEST_SESSION_BLOCKED });
  });
});

describe('hook-server & mergeDefaultToolDeps forwarding for session_rename/session_create', () => {
  let closeHook: (() => Promise<void>) | undefined;
  let rawServer: http.Server | undefined;

  afterEach(async () => {
    if (closeHook) { await closeHook(); closeHook = undefined; }
    if (rawServer) { await new Promise<void>((resolve) => rawServer!.close(() => resolve())); rawServer = undefined; }
  });

  it('enforces x-imcodes-session === from and forwards valid payloads to seams', async () => {
    const renameSpy = vi.fn(async (callerName: string, req: { target?: string; label: unknown }): Promise<SessionRenameResult> => ({
      ok: true,
      sessionName: req.target ?? callerName,
      sessionKind: 'main',
      label: req.label as string | null,
    }));
    const createSpy = vi.fn(async (_callerName: string, req: { project: string; label?: string | null }): Promise<SessionCreateResult> => ({
      ok: true,
      sessionName: `deck_${req.project}_brain`,
      projectName: req.project,
      projectDir: `/tmp/${req.project}`,
      agentType: 'claude-code-sdk',
      label: req.label ?? null,
    }));
    const started = await startHookServer(vi.fn(), {
      renameSession: renameSpy,
      createSession: createSpy,
    });
    closeHook = () => new Promise<void>((resolve) => started.server.close(() => resolve()));

    const post = (path: string, body: unknown, headerSender = 'deck_alpha_brain', contentType = 'application/json') =>
      fetch(`http://127.0.0.1:${started.port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': contentType, 'x-imcodes-session': headerSender },
        body: JSON.stringify(body),
      });

    // Spoofed sender rejected
    expect((await post(MEMORY_MCP_SESSION_RENAME_HOOK_PATH, { from: 'deck_alpha_brain', label: 'X' }, 'deck_other')).status).toBe(400);
    expect((await post(MEMORY_MCP_SESSION_CREATE_HOOK_PATH, { from: 'deck_alpha_brain', project: 'p1' }, 'deck_other')).status).toBe(400);
    // Non-JSON Content-Type rejected
    expect((await post(MEMORY_MCP_SESSION_RENAME_HOOK_PATH, { from: 'deck_alpha_brain', label: 'X' }, 'deck_alpha_brain', 'text/plain')).status).toBe(415);
    expect((await post(MEMORY_MCP_SESSION_CREATE_HOOK_PATH, { from: 'deck_alpha_brain', project: 'p1' }, 'deck_alpha_brain', 'text/plain')).status).toBe(415);
    // Missing required fields rejected
    expect((await post(MEMORY_MCP_SESSION_RENAME_HOOK_PATH, { from: 'deck_alpha_brain' })).status).toBe(400);
    expect((await post(MEMORY_MCP_SESSION_CREATE_HOOK_PATH, { from: 'deck_alpha_brain', project: '   ' })).status).toBe(400);

    // Valid calls forwarded via mergeDefaultToolDeps
    const deps = mergeDefaultToolDeps(brainCaller, {}, null, { resolveHookPort: async () => started.port });
    expect(await deps.renameSession!({ target: 'deck_alpha_brain', label: 'Renamed' }))
      .toEqual({ ok: true, sessionName: 'deck_alpha_brain', sessionKind: 'main', label: 'Renamed' });
    expect(await deps.createSession!({ project: 'demo', label: 'Demo' }))
      .toEqual({ ok: true, sessionName: 'deck_demo_brain', projectName: 'demo', projectDir: '/tmp/demo', agentType: 'claude-code-sdk', label: 'Demo' });
    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it('reports clear upgrade error on 404 from older daemon', async () => {
    rawServer = http.createServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => rawServer!.listen(0, '127.0.0.1', resolve));
    const port = (rawServer.address() as { port: number }).port;
    const deps = mergeDefaultToolDeps(brainCaller, {}, null, { resolveHookPort: async () => port });
    await expect(deps.renameSession!({ label: 'X' })).rejects.toThrow(/upgrade the daemon/i);
    await expect(deps.createSession!({ project: 'demo' })).rejects.toThrow(/upgrade the daemon/i);
  });
});

describe('collab-client session control requests', () => {
  it('uses pod-sticky ?serverId= routing and sends structured rename/create bodies', async () => {
    const calls: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes(SESSION_CONTROL_COLLAB_PATHS.RENAME)) {
        return new Response(JSON.stringify({
          ok: true,
          targetServerId: 'srv-mini',
          targetServerName: 'mini',
          sessionName: 'deck_remote_brain',
          sessionKind: 'main',
          label: '新名字',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes(SESSION_CONTROL_COLLAB_PATHS.CREATE)) {
        return new Response(JSON.stringify({
          ok: true,
          targetServerId: 'srv-mini',
          targetServerName: 'mini',
          sessionName: 'deck_newproj_brain',
          projectName: 'newproj',
          projectDir: '/home/k/newproj',
          agentType: 'codex-sdk',
          label: '新项目',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ servers: [{ serverId: 'srv-mini', serverName: 'mini', online: true }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const clientDeps = {
      loadCredential: async () => ({ serverId: 'srv-local', token: 'tok', serverUrl: 'https://srv.test' }),
      fetchImpl,
    };

    const renameRes = await collabRenameSession({
      targetSession: 'deck_remote_brain',
      label: '新名字',
      targetServer: 'mini',
      callerSessionName: 'deck_alpha_brain',
    }, clientDeps);
    expect(renameRes).toEqual({
      ok: true,
      sessionName: 'deck_remote_brain',
      sessionKind: 'main',
      label: '新名字',
      serverId: 'srv-mini',
      serverName: 'mini',
    });
    const renameCall = calls.find((c) => c.url.includes(SESSION_CONTROL_COLLAB_PATHS.RENAME))!;
    expect(renameCall.url).toContain('serverId=srv-mini');
    expect(renameCall.body).toMatchObject({ targetSession: 'deck_remote_brain', label: '新名字', targetServer: 'mini' });

    const createRes = await collabCreateSession({
      project: 'newproj',
      dir: '/home/k/newproj',
      agentType: 'codex-sdk',
      label: '新项目',
      targetServerId: 'srv-mini',
      callerSessionName: 'deck_alpha_brain',
    }, clientDeps);
    expect(createRes).toEqual({
      ok: true,
      sessionName: 'deck_newproj_brain',
      projectName: 'newproj',
      projectDir: '/home/k/newproj',
      agentType: 'codex-sdk',
      label: '新项目',
      model: null,
      effort: null,
      serverId: 'srv-mini',
      serverName: 'mini',
    });
    const createCall = calls.find((c) => c.url.includes(SESSION_CONTROL_COLLAB_PATHS.CREATE))!;
    expect(createCall.url).toContain('serverId=srv-mini');
    expect(createCall.body).toMatchObject({ project: 'newproj', dir: '/home/k/newproj', agentType: 'codex-sdk', label: '新项目' });

    // When /targets cannot resolve a display name (e.g. sub-session-only share or local alias),
    // client MUST put creds.serverId (NOT the display name!) in ?serverId=.
    const unresolvedCalls: string[] = [];
    const unresolvedFetch: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      unresolvedCalls.push(url);
      if (url.includes('/targets')) {
        return new Response(JSON.stringify({ servers: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        ok: true,
        targetServerId: 'srv-sub',
        targetServerName: 'sub-host',
        sessionName: 'deck_sub_only1',
        sessionKind: 'sub',
        label: 'SubOk',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const unresolvedRes = await collabRenameSession({
      targetSession: 'deck_sub_only1',
      label: 'SubOk',
      targetServer: 'sub-host',
      callerSessionName: 'deck_alpha_brain',
    }, {
      loadCredential: async () => ({ serverId: 'srv-local', token: 'tok', serverUrl: 'https://srv.test' }),
      fetchImpl: unresolvedFetch,
    });
    expect(unresolvedRes).toMatchObject({ ok: true, serverId: 'srv-sub', label: 'SubOk' });
    const renameUnresolvedUrl = unresolvedCalls.find((u) => u.includes(SESSION_CONTROL_COLLAB_PATHS.RENAME))!;
    expect(renameUnresolvedUrl).toContain('serverId=srv-local');
    expect(renameUnresolvedUrl).not.toContain('serverId=sub-host');
  });
});
