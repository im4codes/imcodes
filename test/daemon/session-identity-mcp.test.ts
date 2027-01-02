import { putTaskPairFixture } from '../helpers/task-pair-fixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resetDaemonCliControlState,
  setDaemonCliControlEnabled,
} from '../../src/daemon/cli-control-state.js';
import {
  getSessionIdentityProfile,
} from '../../src/daemon/session-identity-mcp-client.js';
import {
  resetIdentityStoreCacheForTests,
  setSessionIdentityReportSender,
} from '../../src/daemon/session-identity-local-store.js';
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import { getTaskPairStore, setTaskPairStoreForTests, TaskPairStore } from '../../src/daemon/task-pairs/store.js';
import {
  SESSION_IDENTITY_PROJECT_MAX_CHARS,
  SESSION_IDENTITY_PAIR_MAX_CHARS,
  SESSION_IDENTITY_SESSION_MAX_CHARS,
  SESSION_IDENTITY_USER_MAX_CHARS,
} from '../../shared/session-identity.js';
import type { SessionIdentityProfile } from '../../shared/session-identity.js';

const caller: McpRuntimeCaller = {
  userId: 'user-1',
  namespace: { scope: 'user_private', userId: 'user-1', projectId: 'repo-1' },
  sessionName: 'deck_proj_brain',
  projectName: 'proj',
  projectRoot: '/tmp/proj',
  serverId: 'srv-1',
  providerId: 'codex-sdk',
  transport: 'in_process',
};

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name: 'deck_proj_brain',
    projectName: 'proj',
    role: 'brain',
    agentType: 'codex-sdk',
    projectDir: '/tmp/proj',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: 'repo-1' },
    ...overrides,
  };
}

function identity(scope: SessionIdentityProfile['scope'], scopeKey: string, content: string): SessionIdentityProfile {
  return { scope, scopeKey, content, contentHash: `${scope}-hash`, revision: 1, updatedAt: 1, source: 'mcp' };
}

describe('session identity MCP tools', () => {
  it('refreshes an exact sibling from online scopes and requests a Codex stable-context reload', async () => {
    const sessions = [session(), session({ name: 'deck_proj_cc1', role: 'w1' })];
    const getEffectiveIdentityProfiles = vi.fn(async () => ({
      status: 'ok' as const,
      profiles: [
        identity('user', '', 'user rules'),
        identity('project', 'repo-1', 'project rules'),
        identity('session', 'srv-1:deck_proj_cc1', 'session rules'),
      ],
    }));
    const applyEffectiveIdentity = vi.fn(async () => ({ applied: true, runtimeType: 'transport' }));
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => sessions },
      getEffectiveIdentityProfiles,
      applyEffectiveIdentity,
    });

    const result = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH]({ target: 'deck_proj_cc1' });

    expect(result).toMatchObject({ status: 'ok', target: 'deck_proj_cc1', codexThreadResumePending: true });
    expect(getEffectiveIdentityProfiles).toHaveBeenCalledWith({
      projectKey: 'repo-1',
      sessionKey: 'srv-1:deck_proj_cc1',
    }, {});
    expect(applyEffectiveIdentity).toHaveBeenCalledWith(
      'deck_proj_cc1',
      expect.stringMatching(/<user>[\s\S]*<project>[\s\S]*<session>/),
      { refresh: true },
    );
  });

  it('lets the Brain refresh every live project session and reports each runtime outcome', async () => {
    const sessions = [
      session(),
      session({ name: 'deck_proj_cc1', role: 'w1', agentType: 'codex-sdk' }),
      session({ name: 'deck_proj_process', role: 'w2', agentType: 'claude-code' }),
      session({ name: 'deck_other', role: 'brain', projectName: 'other', contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: 'repo-2' } }),
    ];
    const applyEffectiveIdentity = vi.fn(async (name: string) => (
      name === 'deck_proj_process' ? { applied: true, runtimeType: 'process' as const, refreshPending: true }
        : { applied: true, runtimeType: 'transport' as const, refreshPending: false }
    ));
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => sessions },
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity,
    });
    const result = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH]({ all: true });
    expect(result).toMatchObject({ status: 'ok', all: true });
    expect((result as { targets: Array<{ target: string; status: string; reason?: string }> }).targets)
      .toEqual(expect.arrayContaining([
        { target: 'deck_proj_brain', status: 'applied', runtimeType: 'transport' },
        { target: 'deck_proj_cc1', status: 'applied', runtimeType: 'transport' },
        { target: 'deck_proj_process', status: 'pending', runtimeType: 'process', reason: 'process runtime applies identity on its next turn' },
      ]));
    expect(applyEffectiveIdentity).not.toHaveBeenCalledWith('deck_other', expect.anything(), expect.anything());
  });

  it('lets the Brain refresh an explicit target list but rejects a non-Brain fan-out', async () => {
    const sessions = [session(), session({ name: 'deck_proj_cc1', role: 'w1' })];
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => sessions },
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity: vi.fn(async () => ({ applied: true, runtimeType: 'transport' as const })),
    });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH]({ targets: ['deck_proj_cc1'] }))
      .resolves.toMatchObject({ status: 'ok', targets: [{ target: 'deck_proj_cc1', status: 'applied' }] });
    const workerHandlers = createMemoryMcpToolHandlers({ ...caller, sessionName: 'deck_proj_cc1' }, {
      sendDeps: { listSessions: () => sessions },
    });
    await expect(workerHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH]({ all: true }))
      .resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
  });

  it('stores a session override online and refreshes only that session', async () => {
    const sessions = [session(), session({ name: 'deck_proj_cc1', role: 'w1' })];
    const setIdentityProfile = vi.fn(async (input: {
      scope: 'session'; scopeKey: string; content: string; expectedRevision?: number;
    }) => ({ status: 'ok' as const, profile: identity(input.scope, input.scopeKey, input.content) }));
    const applyEffectiveIdentity = vi.fn(async () => ({ applied: true }));
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => sessions },
      setIdentityProfile: setIdentityProfile as never,
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity,
    });

    const result = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session',
      target: 'deck_proj_cc1',
      content: 'You are the release engineer.',
      expectedRevision: 0,
    });

    expect(result).toMatchObject({ status: 'ok', saved: true, target: 'deck_proj_cc1' });
    expect(setIdentityProfile).toHaveBeenCalledWith({
      scope: 'session',
      scopeKey: 'srv-1:deck_proj_cc1',
      content: 'You are the release engineer.',
      expectedRevision: 0,
      requireBaseHashIfNonEmpty: true,
      requireReflection: true,
    }, {});
    expect(applyEffectiveIdentity).toHaveBeenCalledTimes(1);
  });

  it('fans a project identity change out to every project session concurrently by default', async () => {
    const sessions = [
      session(),
      session({ name: 'deck_proj_cc1', role: 'w1' }),
      session({ name: 'deck_proj_cc2', role: 'w2' }),
      session({
        name: 'deck_other_brain',
        role: 'brain',
        projectName: 'other',
        contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: 'repo-2' },
      }),
    ];
    const setIdentityProfile = vi.fn(async (input: {
      scope: SessionIdentityProfile['scope']; scopeKey: string; content: string;
    }) => ({ status: 'ok' as const, profile: identity(input.scope, input.scopeKey, input.content) }));
    let inFlight = 0;
    let maxInFlight = 0;
    const applyEffectiveIdentity = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { applied: true };
    });
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => sessions },
      setIdentityProfile: setIdentityProfile as never,
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity,
    });

    const result = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'project',
      content: 'Project rules.',
    });

    expect(result).toMatchObject({ status: 'ok', saved: true, all: true });
    // Every session in the project refreshes, but the sibling project's brain
    // does not -- and the three refreshes overlap instead of running in
    // sequence, one after another.
    expect(applyEffectiveIdentity).toHaveBeenCalledTimes(3);
    expect(maxInFlight).toBe(3);
    expect((result as { refreshed: string[] }).refreshed.sort()).toEqual(
      ['deck_proj_brain', 'deck_proj_cc1', 'deck_proj_cc2'],
    );
  });

  it('excludes a session with the same projectName but a different actual project key from the fan-out', async () => {
    const sessions = [
      session(),
      session({ name: 'deck_proj_cc1', role: 'w1' }),
      // Same displayed projectName ("proj"), but its contextNamespace resolves
      // to a DIFFERENT stored project key -- sessionIdentityProjectKey prefers
      // contextNamespace.projectId over the display name. Grouping this
      // session in with the others by projectName alone would report it as
      // refreshed while it actually read (and applied) an empty project layer.
      session({
        name: 'deck_proj_cc_other_ns',
        role: 'w2',
        contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: 'repo-2' },
      }),
    ];
    const setIdentityProfile = vi.fn(async (input: {
      scope: SessionIdentityProfile['scope']; scopeKey: string; content: string;
    }) => ({ status: 'ok' as const, profile: identity(input.scope, input.scopeKey, input.content) }));
    const applyEffectiveIdentity = vi.fn(async () => ({ applied: true }));
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => sessions },
      setIdentityProfile: setIdentityProfile as never,
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity,
    });

    const result = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'project',
      content: 'Project rules.',
    });

    expect(result).toMatchObject({ status: 'ok', saved: true, all: true });
    expect((result as { refreshed: string[] }).refreshed.sort()).toEqual(['deck_proj_brain', 'deck_proj_cc1']);
    expect(applyEffectiveIdentity).not.toHaveBeenCalledWith('deck_proj_cc_other_ns', expect.anything(), expect.anything());
  });

  it('lets a project identity change opt out of the fan-out with all=false', async () => {
    const sessions = [session(), session({ name: 'deck_proj_cc1', role: 'w1' })];
    const setIdentityProfile = vi.fn(async (input: {
      scope: SessionIdentityProfile['scope']; scopeKey: string; content: string;
    }) => ({ status: 'ok' as const, profile: identity(input.scope, input.scopeKey, input.content) }));
    const applyEffectiveIdentity = vi.fn(async () => ({ applied: true }));
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => sessions },
      setIdentityProfile: setIdentityProfile as never,
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity,
    });

    const result = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'project',
      content: 'Project rules.',
      all: false,
    });

    expect(result).toMatchObject({ status: 'ok', saved: true, all: false });
    expect(applyEffectiveIdentity).toHaveBeenCalledTimes(1);
    expect(applyEffectiveIdentity.mock.calls[0][0]).toBe('deck_proj_brain');
  });

  it('fans a session identity change out to its own sub-sessions only when all=true', async () => {
    const sessions = [
      session(),
      session({ name: 'deck_proj_cc1', role: 'w1', parentSession: 'deck_proj_brain' }),
      session({ name: 'deck_proj_cc2', role: 'w2' }),
    ];
    const setIdentityProfile = vi.fn(async (input: {
      scope: SessionIdentityProfile['scope']; scopeKey: string; content: string;
    }) => ({ status: 'ok' as const, profile: identity(input.scope, input.scopeKey, input.content) }));
    const applyEffectiveIdentity = vi.fn(async () => ({ applied: true }));
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => sessions },
      setIdentityProfile: setIdentityProfile as never,
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity,
    });

    const result = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session',
      target: 'deck_proj_brain',
      content: 'Brain-specific note.',
      all: true,
    });

    expect(result).toMatchObject({ status: 'ok', saved: true, all: true });
    expect((result as { refreshed: string[] }).refreshed.sort()).toEqual(['deck_proj_brain', 'deck_proj_cc1']);
    // Session scope is keyed per exact session name (unlike user/project,
    // which share one key every affected session already reads), so `all`
    // must WRITE the same content into the sub-session's own storage slot --
    // not just refresh it, which would silently re-apply its unrelated
    // pre-existing content and report the sub-session as "updated" for free.
    expect((result as { written: string[] }).written.sort()).toEqual(['deck_proj_brain', 'deck_proj_cc1']);
    expect(setIdentityProfile).toHaveBeenCalledWith({
      scope: 'session',
      scopeKey: 'srv-1:deck_proj_brain',
      content: 'Brain-specific note.',
      requireBaseHashIfNonEmpty: true,
      requireReflection: true,
    }, {});
    expect(setIdentityProfile).toHaveBeenCalledWith({
      scope: 'session',
      scopeKey: 'srv-1:deck_proj_cc1',
      content: 'Brain-specific note.',
      requireBaseHashIfNonEmpty: true,
      requireReflection: true,
    }, {});
    // The unrelated sibling (no parentSession match) never receives the write.
    expect(setIdentityProfile).not.toHaveBeenCalledWith(
      expect.objectContaining({ scopeKey: 'srv-1:deck_proj_cc2' }),
      expect.anything(),
    );
  });

  it('fans a session identity clear out to its own sub-sessions only when all=true', async () => {
    const sessions = [
      session(),
      session({ name: 'deck_proj_cc1', role: 'w1', parentSession: 'deck_proj_brain' }),
      session({ name: 'deck_proj_cc2', role: 'w2' }),
    ];
    const clearIdentityProfile = vi.fn(async () => ({ status: 'ok' as const, deleted: true }));
    const applyEffectiveIdentity = vi.fn(async () => ({ applied: true }));
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => sessions },
      clearIdentityProfile: clearIdentityProfile as never,
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity,
    });

    const result = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
      identityScope: 'session',
      target: 'deck_proj_brain',
      all: true,
    });

    expect(result).toMatchObject({ status: 'ok', all: true });
    expect((result as { cleared: string[] }).cleared.sort()).toEqual(['deck_proj_brain', 'deck_proj_cc1']);
    expect(clearIdentityProfile).toHaveBeenCalledWith('session', 'srv-1:deck_proj_brain', undefined, {});
    expect(clearIdentityProfile).toHaveBeenCalledWith('session', 'srv-1:deck_proj_cc1', undefined, {});
    expect(clearIdentityProfile).not.toHaveBeenCalledWith('session', 'srv-1:deck_proj_cc2', undefined, {});
  });

  it('exposes the same MCP set path for user, project, and exact-session scopes', async () => {
    const setIdentityProfile = vi.fn(async (input: {
      scope: SessionIdentityProfile['scope']; scopeKey: string; content: string;
    }) => ({ status: 'ok' as const, profile: identity(input.scope, input.scopeKey, input.content) }));
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => [session()] },
      setIdentityProfile: setIdentityProfile as never,
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity: vi.fn(async () => ({ applied: true })),
    });

    for (const identityScope of ['user', 'project', 'session'] as const) {
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope,
        content: `${identityScope} identity`,
      })).resolves.toMatchObject({ status: 'ok', saved: true });
    }

    expect(setIdentityProfile.mock.calls.map(([input]) => ({
      scope: input.scope,
      scopeKey: input.scopeKey,
    }))).toEqual([
      { scope: 'user', scopeKey: '' },
      { scope: 'project', scopeKey: 'repo-1' },
      { scope: 'session', scopeKey: 'srv-1:deck_proj_brain' },
    ]);
  });

  it.each(['project', 'session'] as const)('accepts 100k code points through MCP for %s and rejects one more', async (identityScope) => {
    const setIdentityProfile = vi.fn(async (input: {
      scope: SessionIdentityProfile['scope']; scopeKey: string; content: string;
    }) => ({ status: 'ok' as const, profile: identity(input.scope, input.scopeKey, input.content) }));
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => [session()] },
      setIdentityProfile: setIdentityProfile as never,
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity: vi.fn(async () => ({ applied: true })),
    });
    const limit = identityScope === 'project' ? SESSION_IDENTITY_PROJECT_MAX_CHARS : SESSION_IDENTITY_SESSION_MAX_CHARS;
    const content = '😀'.repeat(limit);
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope, content,
    })).resolves.toMatchObject({ status: 'ok', saved: true });
    expect(setIdentityProfile).toHaveBeenCalledWith(expect.objectContaining({
      scope: identityScope, content,
    }), {});

    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope, content: `${content}x`,
    })).resolves.toMatchObject({
      status: 'error', reason: 'validation_failed', message: 'identity_content_too_large',
    });
    expect(setIdentityProfile).toHaveBeenCalledTimes(1);
  });

  it('enforces the scope-specific character budget before online storage', async () => {
    const setIdentityProfile = vi.fn();
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => [session()] },
      setIdentityProfile,
    });

    // One past each scope's own cap, taken from the constants. Literals here
    // stop testing the boundary the moment a cap moves: they become an
    // in-budget value that is expected to be rejected.
    for (const [identityScope, length] of [
      ['user', SESSION_IDENTITY_USER_MAX_CHARS + 1],
      ['project', SESSION_IDENTITY_PROJECT_MAX_CHARS + 1],
      ['session', SESSION_IDENTITY_SESSION_MAX_CHARS + 1],
    ] as const) {
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope,
        content: 'x'.repeat(length),
      })).resolves.toMatchObject({
        status: 'error',
        reason: 'validation_failed',
        message: 'identity_content_too_large',
      });
    }
    expect(setIdentityProfile).not.toHaveBeenCalled();
  });

  it('allows only session scope to load an explicitly selected file outside the project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-identity-mcp-'));
    const projectDir = join(root, 'project');
    const externalPath = join(root, 'identity.md');
    await mkdir(projectDir);
    const externalIdentity = '中'.repeat(49_323);
    await writeFile(externalPath, externalIdentity);
    const target = session({ projectDir });
    const setIdentityProfile = vi.fn(async (input: {
      scope: 'session'; scopeKey: string; content: string;
    }) => ({ status: 'ok' as const, profile: identity(input.scope, input.scopeKey, input.content) }));
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => [target] },
      setIdentityProfile: setIdentityProfile as never,
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity: vi.fn(async () => ({ applied: true })),
    });

    try {
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'session',
        filePath: externalPath,
      })).resolves.toMatchObject({ status: 'ok', saved: true });
      expect(setIdentityProfile).toHaveBeenCalledWith(expect.objectContaining({
        content: externalIdentity,
      }), {});

      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'project',
        filePath: externalPath,
      })).resolves.toMatchObject({
        status: 'error',
        reason: 'validation_failed',
        message: 'identity_file_path_invalid',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps sibling and user/project writes Brain-only', async () => {
    const workerCaller = { ...caller, sessionName: 'deck_proj_cc1' };
    const sessions = [session(), session({ name: 'deck_proj_cc1', role: 'w1' })];
    const handlers = createMemoryMcpToolHandlers(workerCaller, {
      sendDeps: { listSessions: () => sessions },
    });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH]({ target: 'deck_proj_brain' }))
      .resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({ identityScope: 'user', content: 'x' }))
      .resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
  });
});

describe('pair identity in MCP tools', () => {
  const PROJECT = 'proj';
  const BRAIN = 'deck_proj_brain';
  const EXEC = 'deck_sub_exec';
  const AUD = 'deck_sub_aud';
  const SIBLING = 'deck_sub_sibling';

  const pairCaller = (sessionName: string): McpRuntimeCaller => ({
    userId: 'user-1',
    namespace: { scope: 'user_private', userId: 'user-1', projectId: 'repo-1' },
    sessionName,
    projectName: PROJECT,
    projectRoot: '/tmp/proj',
    serverId: 'srv-1',
    providerId: 'codex-sdk',
    transport: 'in_process',
  });

  const pairSessions = [
    session({ name: BRAIN, role: 'brain' }),
    session({ name: EXEC, role: 'w1' }),
    session({ name: AUD, role: 'w2' }),
    session({ name: SIBLING, role: 'w3' }),
  ];

  beforeEach(() => {
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      taskId: 'task-pair-1',
      brain: BRAIN,
      executor: EXEC,
      auditor: AUD,
      title: 'Test Pair',
      status: 'working',
      flags: [],
      flagSides: {},
      round: 1,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 1,
      createdAt: 10,
      updatedAt: 20,
    });
  });

  afterEach(() => {
    setTaskPairStoreForTests(undefined);
  });

  it('allows executor to set pair identity and fans out to both executor and auditor immediately', async () => {
    const applyEffectiveIdentity = vi.fn(async () => ({ applied: true, runtimeType: 'transport' as const }));
    const setIdentityProfile = vi.fn(async (input: { scope: string; scopeKey: string; content: string }) => ({
      status: 'ok' as const,
      profile: identity(input.scope as any, input.scopeKey, input.content),
    }));
    const getEffectiveIdentityProfiles = vi.fn(async (input: { projectKey: string; pairKey?: string }) => ({
      status: 'ok' as const,
      profiles: [
        identity('user', '', 'user rules'),
        identity('project', 'repo-1', 'project rules'),
        ...(input.pairKey ? [identity('pair', input.pairKey, 'shared pair rules from executor')] : []),
      ],
    }));

    const execHandlers = createMemoryMcpToolHandlers(pairCaller(EXEC), {
      sendDeps: { listSessions: () => pairSessions },
      setIdentityProfile: setIdentityProfile as never,
      getEffectiveIdentityProfiles,
      applyEffectiveIdentity,
    });

    const result = await execHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'pair',
      content: 'shared pair rules from executor',
    });

    expect(result).toMatchObject({
      status: 'ok',
      saved: true,
      taskId: 'task-pair-1',
    });
    expect(setIdentityProfile).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'pair',
      scopeKey: 'task-pair-1',
      content: 'shared pair rules from executor',
    }), {});
    // Instant two-sided sync: both EXEC and AUD refreshed
    expect(applyEffectiveIdentity).toHaveBeenCalledWith(EXEC, expect.stringContaining('<pair>\nshared pair rules from executor\n</pair>'), { refresh: true });
    expect(applyEffectiveIdentity).toHaveBeenCalledWith(AUD, expect.stringContaining('<pair>\nshared pair rules from executor\n</pair>'), { refresh: true });
    expect(applyEffectiveIdentity).not.toHaveBeenCalledWith(SIBLING, expect.anything(), expect.anything());
  });

  it('allows auditor to set and clear pair identity', async () => {
    const setIdentityProfile = vi.fn(async (input: { scope: string; scopeKey: string; content: string }) => ({
      status: 'ok' as const,
      profile: identity(input.scope as any, input.scopeKey, input.content),
    }));
    const clearIdentityProfile = vi.fn(async () => ({ status: 'ok' as const, deleted: true }));
    const audHandlers = createMemoryMcpToolHandlers(pairCaller(AUD), {
      sendDeps: { listSessions: () => pairSessions },
      setIdentityProfile: setIdentityProfile as never,
      clearIdentityProfile: clearIdentityProfile as never,
      getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
      applyEffectiveIdentity: vi.fn(async () => ({ applied: true })),
    });

    await expect(audHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'pair',
      content: 'auditor notes',
    })).resolves.toMatchObject({ status: 'ok', saved: true, taskId: 'task-pair-1' });

    await expect(audHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
      identityScope: 'pair',
    })).resolves.toMatchObject({ status: 'ok', deleted: true, taskId: 'task-pair-1' });
  });

  it('rejects an uninvolved sibling session from setting pair identity', async () => {
    const siblingHandlers = createMemoryMcpToolHandlers(pairCaller(SIBLING), {
      sendDeps: { listSessions: () => pairSessions },
    });

    await expect(siblingHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'pair',
      taskId: 'task-pair-1',
      content: 'malicious rules',
    })).resolves.toMatchObject({
      status: 'error',
      reason: 'scope_forbidden',
    });
  });

  it('enforces pair 200,000 character limit', async () => {
    const setIdentityProfile = vi.fn();
    const execHandlers = createMemoryMcpToolHandlers(pairCaller(EXEC), {
      sendDeps: { listSessions: () => pairSessions },
      setIdentityProfile,
    });

    await expect(execHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'pair',
      content: 'x'.repeat(SESSION_IDENTITY_PAIR_MAX_CHARS + 1),
    })).resolves.toMatchObject({
      status: 'error',
      reason: 'validation_failed',
      message: 'identity_content_too_large',
    });
    expect(setIdentityProfile).not.toHaveBeenCalled();
  });

  it('allows Brain to read pair identity via session_identity_get and pair_task_get', async () => {
    const brainHandlers = createMemoryMcpToolHandlers(pairCaller(BRAIN), {
      sendDeps: { listSessions: () => pairSessions },
      getEffectiveIdentityProfiles: async (input: { pairKey?: string }) => ({
        status: 'ok' as const,
        profiles: [
          identity('user', '', 'user rules'),
          identity('project', 'repo-1', 'project rules'),
          ...(input.pairKey ? [identity('pair', input.pairKey, 'consensus facts')] : []),
        ],
      }),
    });

    const identityGet = await brainHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_GET]({
      taskId: 'task-pair-1',
    });
    expect(identityGet).toMatchObject({
      status: 'ok',
      taskId: 'task-pair-1',
      pairIdentity: 'consensus facts',
      effectiveIdentity: expect.stringContaining('<pair>\nconsensus facts\n</pair>'),
    });

    const taskGet = await brainHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET]({
      taskId: 'task-pair-1',
    });
    expect(taskGet).toMatchObject({
      taskId: 'task-pair-1',
      executor: EXEC,
      auditor: AUD,
    });
  });

  it('rejects append: true and non-false append across all 4 scopes with actionable guidance', async () => {
    const setIdentityProfile = vi.fn(async (input: { scope: string; scopeKey: string; content: string }) => ({
      status: 'ok' as const,
      profile: identity(input.scope as 'user' | 'project' | 'pair' | 'session', input.scopeKey, input.content),
    }));
    const brainHandlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => [session()] },
      setIdentityProfile,
      applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
    });
    const execHandlers = createMemoryMcpToolHandlers(pairCaller(EXEC), {
      sendDeps: { listSessions: () => pairSessions },
      setIdentityProfile,
      applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
    });

    for (const [label, handler, args] of [
      ['user', brainHandlers, { identityScope: 'user', content: 'rule', append: true }],
      ['project', brainHandlers, { identityScope: 'project', content: 'rule', append: true }],
      ['session', brainHandlers, { identityScope: 'session', content: 'rule', append: true }],
      ['pair', execHandlers, { identityScope: 'pair', content: 'rule', append: true }],
      ['non-boolean truthy', brainHandlers, { identityScope: 'session', content: 'rule', append: 'true' }],
      ['null append', brainHandlers, { identityScope: 'session', content: 'rule', append: null }],
    ] as const) {
      const res = await handler[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET](args);
      expect(res, label).toMatchObject({
        status: 'error',
        reason: 'validation_failed',
      });
      expect(String((res as { message?: string }).message), label).toMatch(/append is disabled/i);
      expect(String((res as { message?: string }).message), label).toMatch(/deduplicat/i);
      expect(String((res as { message?: string }).message), label).toMatch(/overwrite/i);
    }
    expect(setIdentityProfile).not.toHaveBeenCalled();

    // Direct handler call with explicit append: false behaves like normal overwrite.
    const falseAppendRes = await brainHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session',
      content: 'clean compact rule',
      append: false,
    });
    expect(falseAppendRes).toMatchObject({ status: 'ok', saved: true, target: 'deck_proj_brain' });
    expect(setIdentityProfile).toHaveBeenCalledTimes(1);
    expect(setIdentityProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'session',
        scopeKey: 'srv-1:deck_proj_brain',
        content: 'clean compact rule',
      }),
      {},
    );
  });

  it('excludes append from the published MCP schema and rejects append: true/false with VALIDATION_FAILED and rewrite guidance on direct tools/call and discovery fallbackCall', async () => {
    const [{ Client }, { InMemoryTransport }, { createMemoryMcpServer }, { SESSION_IDENTITY_SET_APPEND_DISABLED_MESSAGE }, { MEMORY_MCP_TOOL_CONTRACTS }] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/inMemory.js'),
      import('../../src/daemon/memory-mcp-server.js'),
      import('../../shared/session-identity.js'),
      import('../../shared/memory-mcp-contracts.js'),
    ]);
    const setIdentityProfile = vi.fn(async (input: { scope: string; scopeKey: string; content: string }) => ({
      status: 'ok' as const,
      profile: identity(input.scope as 'user' | 'project' | 'pair' | 'session', input.scopeKey, input.content),
    }));

    // 1. Direct tools/call path (static_full catalog)
    const directServer = createMemoryMcpServer(
      caller,
      {
        sendDeps: { listSessions: () => [session()] },
        setIdentityProfile,
        applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
      },
      {},
      {},
      { toolCatalogMode: 'static_full' },
    );
    const directClient = new Client({ name: 'identity-no-append-direct', version: '1' });
    const [dct, dst] = InMemoryTransport.createLinkedPair();
    await Promise.all([directServer.connect(dst), directClient.connect(dct)]);
    try {
      const listed = await directClient.listTools();
      const tool = listed.tools.find((t) => t.name === MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET);
      expect(tool).toBeDefined();
      expect((tool?.inputSchema?.properties as Record<string, unknown> | undefined)?.append).toBeUndefined();

      for (const append of [true, false]) {
        const res = await directClient.callTool({
          name: MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET,
          arguments: { identityScope: 'session', content: 'rule', append },
        });
        expect(res.isError, `direct append=${String(append)}`).toBe(true);
        expect(res.structuredContent, `direct structuredContent append=${String(append)}`).toEqual({
          status: 'error',
          reason: 'validation_failed',
          message: SESSION_IDENTITY_SET_APPEND_DISABLED_MESSAGE,
        });
      }
      expect(setIdentityProfile).not.toHaveBeenCalled();
      expect(SESSION_IDENTITY_SET_APPEND_DISABLED_MESSAGE).toMatch(/deduplicat/i);
      expect(SESSION_IDENTITY_SET_APPEND_DISABLED_MESSAGE).toMatch(/do not over-compress/i);
      expect(SESSION_IDENTITY_SET_APPEND_DISABLED_MESSAGE).toMatch(/core semantics/i);
      expect(MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET].description).toMatch(/dedup & drop conflicts without over-compressing or losing core meaning/i);

      const ok = await directClient.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET,
        arguments: { identityScope: 'session', content: 'clean overwrite rule' },
      });
      expect(ok.isError).not.toBe(true);
      expect(setIdentityProfile).toHaveBeenCalledTimes(1);
    } finally {
      await directClient.close();
      await directServer.close();
    }

    // 2. Discovery fallbackCall path (default dynamic catalog)
    setIdentityProfile.mockClear();
    const dynServer = createMemoryMcpServer(caller, {
      sendDeps: { listSessions: () => [session()] },
      setIdentityProfile,
      applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
    });
    const dynClient = new Client({ name: 'identity-no-append-fallback', version: '1' });
    const [fct, fst] = InMemoryTransport.createLinkedPair();
    await Promise.all([dynServer.connect(fst), dynClient.connect(fct)]);
    try {
      for (const append of [true, false]) {
        const res = await dynClient.callTool({
          name: 'mcp_tool_search',
          arguments: {
            query: MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET,
            activate: true,
            fallbackCall: {
              name: MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET,
              arguments: { identityScope: 'session', content: 'rule', append },
            },
          },
        });
        expect(res.isError, `fallback append=${String(append)}`).toBe(true);
        expect(res.structuredContent, `fallback structuredContent append=${String(append)}`).toMatchObject({
          status: 'error',
          reason: 'validation_failed',
          message: SESSION_IDENTITY_SET_APPEND_DISABLED_MESSAGE,
        });
      }
      expect(setIdentityProfile).not.toHaveBeenCalled();
    } finally {
      await dynClient.close();
      await dynServer.close();
    }
  });

  it('preserves hidden synced project rules and marked blocks when localOverride masks <project> in context', async () => {
    const { profilesForSession } = await import('../../src/daemon/session-identity-resolver.js');
    const canonicalProjectId = 'github.com/im4codes/imcodes';
    const localKey = `local:srv-1:${canonicalProjectId}`;
    const canonicalSession = session({
      contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProjectId },
    });
    const canonicalCaller: McpRuntimeCaller = {
      ...caller,
      namespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProjectId },
    };
    const syncedInitial = 'Shared repo rule\n\n<!-- IMCODES_PROJECT_PREFERENCES_START -->\n- keep-pref\n<!-- IMCODES_PROJECT_PREFERENCES_END -->';
    const localInitial = 'Machine-local rule only';
    const store = new Map<string, SessionIdentityProfile>([
      [canonicalProjectId, identity('project', canonicalProjectId, syncedInitial)],
      [localKey, identity('project', localKey, localInitial)],
    ]);

    // When localOverride exists, effective context <project> resolves ONLY to localOverride (hiding synced).
    const effective = profilesForSession([...store.values()], canonicalSession, 'srv-1');
    expect(effective.map((p) => p.scopeKey)).toEqual([localKey]);

    const handlers = createMemoryMcpToolHandlers(canonicalCaller, {
      sendDeps: { listSessions: () => [canonicalSession] },
      getIdentityProfile: async (_scope, scopeKey) => {
        const hit = store.get(scopeKey);
        return { status: 'ok' as const, profile: hit ?? null };
      },
      getEffectiveIdentityProfiles: async () => ({
        status: 'ok' as const,
        profiles: profilesForSession([...store.values()], canonicalSession, 'srv-1'),
      }),
      setIdentityProfile: async (input) => {
        const next = identity(input.scope, input.scopeKey, input.content);
        store.set(input.scopeKey, next);
        return { status: 'ok' as const, profile: next };
      },
      applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
    });

    // Editing localOverride: true updates only localKey and leaves synced repo profile untouched.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'project',
      localOverride: true,
      expectedContentHash: store.get(localKey)!.contentHash,
      mode: 'compress',
      changeSummary: 'test local override update',
      content: 'Machine-local rule only\nMachine-local updated',
    })).resolves.toMatchObject({ status: 'ok', saved: true, localOverride: true });
    expect(store.get(canonicalProjectId)?.content).toBe(syncedInitial);
    expect(store.get(localKey)?.content).toBe('Machine-local rule only\nMachine-local updated');

    // Reading via session_identity_get exposes BOTH hidden synced profile and localOverride separately.
    const fetched = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_GET]({}) as {
      status: string;
      projectSyncedIdentity?: string;
      projectSyncedContentHash?: string;
      projectLocalOverride?: string;
      projectLocalOverrideActive?: boolean;
      effectiveIdentity?: string;
    };
    expect(fetched.status).toBe('ok');
    expect(fetched.projectSyncedIdentity).toBe(syncedInitial);
    expect(fetched.projectLocalOverride).toBe('Machine-local rule only\nMachine-local updated');
    expect(fetched.projectLocalOverrideActive).toBe(true);
    expect(fetched.effectiveIdentity).toContain('Machine-local updated');
    expect(fetched.effectiveIdentity).not.toContain('Shared repo rule');

    // Updating synced project after reading it preserves unrelated synced rules + marked block and keeps localOverride separate.
    const nextSynced = `${fetched.projectSyncedIdentity!}\n\nNew synced rule`;
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'project',
      localOverride: false,
      expectedContentHash: fetched.projectSyncedContentHash,
      content: nextSynced,
    })).resolves.toMatchObject({ status: 'ok', saved: true, localOverride: false });
    expect(store.get(canonicalProjectId)?.content).toContain('Shared repo rule');
    expect(store.get(canonicalProjectId)?.content).toContain('<!-- IMCODES_PROJECT_PREFERENCES_START -->');
    expect(store.get(canonicalProjectId)?.content).toContain('New synced rule');
    expect(store.get(canonicalProjectId)?.content).not.toContain('Machine-local');
    expect(store.get(localKey)?.content).toBe('Machine-local rule only\nMachine-local updated');
  });

  it('overwrites pair identity cleanly without reading or concatenating prior content', async () => {
    const setIdentityProfile = vi.fn(async (input: { content: string }) => ({
      status: 'ok' as const,
      profile: identity('pair', 'task-pair-1', input.content),
    }));
    const getIdentityProfile = vi.fn(async () => ({
      status: 'ok' as const,
      profile: identity('pair', 'task-pair-1', 'old conflicting rule'),
    }));

    const execHandlers = createMemoryMcpToolHandlers(pairCaller(EXEC), {
      sendDeps: { listSessions: () => pairSessions },
      setIdentityProfile,
      getIdentityProfile,
      applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
    });

    const res = await execHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'pair',
      content: 'deduplicated pair facts',
    });

    expect(res).toMatchObject({ status: 'ok', saved: true, taskId: 'task-pair-1' });
    expect(getIdentityProfile).not.toHaveBeenCalled();
    expect(setIdentityProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'pair',
        scopeKey: 'task-pair-1',
        content: 'deduplicated pair facts',
      }),
      {},
    );
  });

  it('overwrites session identity cleanly including all: true fanout without appending', async () => {
    const subSession = session({ name: 'deck_proj_w1', role: 'w1', parentSession: 'deck_proj_brain', userCreated: true });
    const setIdentityProfile = vi.fn(async (input: { scopeKey: string; content: string }) => ({
      status: 'ok' as const,
      profile: identity('session', input.scopeKey, input.content),
    }));
    const getIdentityProfile = vi.fn(async () => ({
      status: 'ok' as const,
      profile: identity('session', 'srv-1:deck_proj_brain', 'stale rule'),
    }));

    const brainHandlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => [session(), subSession] },
      setIdentityProfile,
      getIdentityProfile,
      applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
    });

    const res = await brainHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session',
      content: 'compact shared session rule',
      expectedContentHash: identity('session', 'srv-1:deck_proj_brain', 'stale rule').contentHash,
      all: true,
    });

    expect(res).toMatchObject({ status: 'ok', saved: true, target: 'deck_proj_brain', all: true });
    expect(getIdentityProfile).toHaveBeenCalledTimes(2);
    expect(setIdentityProfile).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'session', scopeKey: 'srv-1:deck_proj_brain', content: 'compact shared session rule' }),
      {},
    );
    // Non-empty sub-session must NOT be overwritten without per-slot CAS.
    expect(res).toMatchObject({ writeFailed: ['deck_proj_w1'] });
    expect(setIdentityProfile).not.toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'session', scopeKey: 'srv-1:deck_proj_w1' }),
      {},
    );
  });

  it('supports localOverride: true / false on project scope and exposes synced + local override in session_identity_get', async () => {
    const canonicalProjectId = 'github.com/im4codes/imcodes';
    const canonicalSession = session({
      contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProjectId },
    });
    const canonicalCaller: McpRuntimeCaller = {
      ...caller,
      namespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProjectId },
    };
    const setIdentityProfile = vi.fn(async (input: {
      scope: SessionIdentityProfile['scope']; scopeKey: string; content: string;
    }) => ({ status: 'ok' as const, profile: identity(input.scope, input.scopeKey, input.content) }));
    const clearIdentityProfile = vi.fn(async () => ({ status: 'ok' as const, deleted: true }));
    const getIdentityProfile = vi.fn(async (_scope: 'project', scopeKey: string) => ({
      status: 'ok' as const,
      profile: scopeKey === `local:srv-1:${canonicalProjectId}`
        ? identity('project', scopeKey, 'local-only rule')
        : identity('project', canonicalProjectId, 'cloud-synced rule'),
    }));

    const handlers = createMemoryMcpToolHandlers(canonicalCaller, {
      sendDeps: { listSessions: () => [canonicalSession] },
      setIdentityProfile: setIdentityProfile as never,
      clearIdentityProfile: clearIdentityProfile as never,
      getIdentityProfile: getIdentityProfile as never,
      getEffectiveIdentityProfiles: async () => ({
        status: 'ok',
        profiles: [identity('project', `local:srv-1:${canonicalProjectId}`, 'local-only rule')],
      }),
      applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
    });

    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'project',
      content: 'machine-local override',
      expectedContentHash: identity('project', `local:srv-1:${canonicalProjectId}`, 'local-only rule').contentHash,
      localOverride: true,
    })).resolves.toMatchObject({
      status: 'ok',
      saved: true,
      localOverride: true,
      profile: { scopeKey: `local:srv-1:${canonicalProjectId}` },
    });
    expect(setIdentityProfile).toHaveBeenLastCalledWith(expect.objectContaining({
      scope: 'project',
      scopeKey: `local:srv-1:${canonicalProjectId}`,
      content: 'machine-local override',
    }), {});

    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'project',
      content: 'cloud rule',
      expectedContentHash: identity('project', canonicalProjectId, 'cloud-synced rule').contentHash,
      localOverride: false,
    })).resolves.toMatchObject({
      status: 'ok',
      saved: true,
      localOverride: false,
      profile: { scopeKey: canonicalProjectId },
    });
    expect(setIdentityProfile).toHaveBeenLastCalledWith(expect.objectContaining({
      scope: 'project',
      scopeKey: canonicalProjectId,
      content: 'cloud rule',
    }), {});

    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_GET]({})).resolves.toMatchObject({
      status: 'ok',
      projectSyncedIdentity: 'cloud-synced rule',
      projectLocalOverride: 'local-only rule',
      projectLocalOverrideActive: true,
      effectiveIdentity: expect.stringContaining('local-only rule'),
    });

    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
      identityScope: 'project',
      localOverride: true,
    })).resolves.toMatchObject({
      status: 'ok',
      deleted: true,
      localOverride: true,
      cleared: ['deck_proj_brain'],
    });
    expect(clearIdentityProfile).toHaveBeenLastCalledWith(
      'project',
      `local:srv-1:${canonicalProjectId}`,
      undefined,
      {},
    );
  });

  describe('participant-turn & shared-host session_identity isolation', () => {
    let tempHome: string;

    beforeEach(() => {
      tempHome = mkdtempSync(join(tmpdir(), 'imcodes-identity-iso-'));
      vi.stubEnv('IMCODES_HOME', tempHome);
      resetIdentityStoreCacheForTests();
      resetDaemonCliControlState();
      setSessionIdentityReportSender(null);
    });

    afterEach(async () => {
      setSessionIdentityReportSender(null);
      resetDaemonCliControlState();
      resetIdentityStoreCacheForTests();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    it('rejects participant turns for user and canonical project set/clear while allowing pair/session and localOverride', async () => {
      const setIdentityProfile = vi.fn(async (input: {
        scope: SessionIdentityProfile['scope']; scopeKey: string; content: string;
      }) => ({
        status: 'ok' as const,
        profile: identity(input.scope, input.scopeKey, input.content),
      }));
      const clearIdentityProfile = vi.fn(async () => ({ status: 'ok' as const, deleted: true }));
      const handlers = createMemoryMcpToolHandlers(
        { ...pairCaller(BRAIN), isParticipantTurn: true, participantAuthority: 'sma.part.1' },
        {
          sendDeps: { listSessions: () => pairSessions },
          setIdentityProfile: setIdentityProfile as never,
          clearIdentityProfile: clearIdentityProfile as never,
          getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
          applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
        },
      );

      for (const scope of ['user', 'project'] as const) {
        await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
          identityScope: scope,
          content: 'participant overwrite attempt',
        })).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });

        await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
          identityScope: scope,
        })).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
      }
      expect(setIdentityProfile).not.toHaveBeenCalled();
      expect(clearIdentityProfile).not.toHaveBeenCalled();

      // Even on a shared host, participant turn without explicit localOverride must NOT downgrade & overwrite local override
      const sharedHandlers = createMemoryMcpToolHandlers(
        { ...pairCaller(BRAIN), isParticipantTurn: true, participantAuthority: 'sma.part.1' },
        {
          sendDeps: { listSessions: () => pairSessions },
          isSharedHost: () => true,
          setIdentityProfile: setIdentityProfile as never,
          clearIdentityProfile: clearIdentityProfile as never,
          getEffectiveIdentityProfiles: async () => ({ status: 'ok', profiles: [] }),
          applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
        },
      );
      await expect(sharedHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'project',
        content: 'blocked canonical project on shared host',
      })).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
      expect(setIdentityProfile).not.toHaveBeenCalled();

      // Authorized session, pair, and explicit localOverride remain allowed
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'session',
        content: 'session-local rule',
      })).resolves.toMatchObject({ status: 'ok', saved: true });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'pair',
        taskId: 'task-pair-1',
        content: 'pair consensus rule',
      })).resolves.toMatchObject({ status: 'ok', saved: true, taskId: 'task-pair-1' });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'project',
        localOverride: true,
        content: 'explicit local override',
      })).resolves.toMatchObject({ status: 'ok', saved: true, localOverride: true });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
        identityScope: 'session',
      })).resolves.toMatchObject({ status: 'ok', deleted: true });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
        identityScope: 'pair',
        taskId: 'task-pair-1',
      })).resolves.toMatchObject({ status: 'ok', deleted: true, taskId: 'task-pair-1' });
    });

    it('on a shared/contributed host rejects user scope with guidance, downgrades project set/clear to localOverride only, and emits zero USER_REPORT/PROJECT_REPORT', async () => {
      const canonicalProjectId = 'github.com/im4codes/imcodes';
      const sentReports: Array<Record<string, unknown>> = [];
      setSessionIdentityReportSender((report) => {
        sentReports.push(report as unknown as Record<string, unknown>);
        if ((report.type === SESSION_IDENTITY_WS.USER_REPORT || report.type === SESSION_IDENTITY_WS.PROJECT_REPORT) && typeof report.content === 'string') {
          return {
            type: SESSION_IDENTITY_WS.REPORT_ACK,
            requestId: String(report.requestId ?? ''),
            ok: true,
            status: 'saved',
            profile: {
              scope: report.type === SESSION_IDENTITY_WS.USER_REPORT ? 'user' : 'project',
              scopeKey: report.type === SESSION_IDENTITY_WS.USER_REPORT ? '' : String(report.scopeKey ?? ''),
              content: report.content,
              contentHash: 'h',
              revision: 1,
              updatedAt: Date.now(),
              source: 'mcp',
            },
          };
        }
        return undefined;
      });
      setDaemonCliControlEnabled(true, { sharedHost: true });

      const sharedSessions = [
        session({
          name: 'deck_proj_brain',
          role: 'brain',
          contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProjectId },
        }),
        session({
          name: 'deck_proj_w1',
          role: 'w1',
          contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProjectId },
        }),
      ];
      const handlers = createMemoryMcpToolHandlers(
        {
          ...caller,
          namespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProjectId },
        },
        {
          sendDeps: { listSessions: () => sharedSessions },
          applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
        },
      );

      // user set/clear rejected with web settings / local project/session guidance
      const userSet = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'user',
        content: 'cross-machine leak',
      }) as { status: string; reason: string; message: string };
      expect(userSet.status).toBe('error');
      expect(userSet.reason).toBe('scope_forbidden');
      expect(userSet.message).toMatch(/web settings/i);
      expect(userSet.message).toMatch(/local project\/session/i);

      const userClear = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
        identityScope: 'user',
      }) as { status: string; reason: string; message: string };
      expect(userClear.status).toBe('error');
      expect(userClear.reason).toBe('scope_forbidden');
      expect(userClear.message).toMatch(/web settings/i);

      // project set without localOverride downgrades to local:* override with notice and zero PROJECT_REPORT
      const projSet = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'project',
        content: 'shared host local rule',
      }) as Record<string, unknown>;
      expect(projSet).toMatchObject({
        status: 'ok',
        saved: true,
        localOverride: true,
        sharedHostLocalOnly: true,
        downgradedToLocalOverride: true,
        notice: expect.stringContaining('localOverride=true'),
        profile: { scopeKey: `local:srv-1:${canonicalProjectId}` },
      });

      const projClear = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
        identityScope: 'project',
      }) as Record<string, unknown>;
      expect(projClear).toMatchObject({
        status: 'ok',
        deleted: true,
        localOverride: true,
        sharedHostLocalOnly: true,
        downgradedToLocalOverride: true,
        notice: expect.stringContaining('localOverride=true'),
      });
      expect(sentReports).toEqual([]);

      // Unshared exclusive owner Brain retains canonical USER_REPORT & PROJECT_REPORT sync
      setDaemonCliControlEnabled(true, { sharedHost: false });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'user',
        content: 'exclusive owner user rule',
      })).resolves.toMatchObject({ status: 'ok', saved: true });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'project',
        content: 'exclusive owner project rule',
      })).resolves.toMatchObject({
        status: 'ok',
        saved: true,
        localOverride: false,
        profile: { scopeKey: canonicalProjectId },
      });
      expect(sentReports.map((r) => r.type)).toEqual([
        SESSION_IDENTITY_WS.USER_REPORT,
        SESSION_IDENTITY_WS.PROJECT_REPORT,
      ]);
    });

    it('fails closed on a bound machine during startup before CLI_CONTROL_POLICY arrives, and resolves via live policy confirmation', async () => {
      const canonicalProjectId = 'github.com/im4codes/imcodes';
      writeFileSync(
        join(tempHome, 'server.json'),
        JSON.stringify({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://control.example.test' }),
        'utf8',
      );
      let serverPolicy: { status: number; sharedHost?: boolean } = { status: 503 };
      vi.stubGlobal('fetch', vi.fn(async () => (
        serverPolicy.status === 200
          ? new Response(JSON.stringify({
              ok: true,
              serverId: 'srv-1',
              enabled: false,
              sharedHost: serverPolicy.sharedHost,
            }), { status: 200 })
          : new Response('unavailable', { status: serverPolicy.status })
      )) as unknown as typeof fetch);

      const sentReports: Array<Record<string, unknown>> = [];
      setSessionIdentityReportSender((report) => {
        sentReports.push(report as unknown as Record<string, unknown>);
        if ((report.type === SESSION_IDENTITY_WS.USER_REPORT || report.type === SESSION_IDENTITY_WS.PROJECT_REPORT) && typeof report.content === 'string') {
          return {
            type: SESSION_IDENTITY_WS.REPORT_ACK,
            requestId: String(report.requestId ?? ''),
            ok: true,
            status: 'saved',
            profile: {
              scope: report.type === SESSION_IDENTITY_WS.USER_REPORT ? 'user' : 'project',
              scopeKey: report.type === SESSION_IDENTITY_WS.USER_REPORT ? '' : String(report.scopeKey ?? ''),
              content: report.content,
              contentHash: 'h',
              revision: 1,
              updatedAt: Date.now(),
              source: 'mcp',
            },
          };
        }
        return undefined;
      });

      const boundSessions = [
        session({
          name: 'deck_proj_brain',
          role: 'brain',
          contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProjectId },
        }),
      ];
      const handlers = createMemoryMcpToolHandlers(
        {
          ...caller,
          namespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProjectId },
        },
        {
          sendDeps: { listSessions: () => boundSessions },
          applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
        },
      );

      // Startup window: state='unknown' + server unreachable -> user rejected, project downgraded to local:*, 0 canonical writes & 0 reports
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'user',
        content: 'startup window user leak',
      })).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
        identityScope: 'user',
      })).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });

      const startupProjSet = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'project',
        content: 'startup window local only',
      }) as Record<string, unknown>;
      expect(startupProjSet).toMatchObject({
        status: 'ok',
        saved: true,
        localOverride: true,
        sharedHostLocalOnly: true,
        downgradedToLocalOverride: true,
        profile: { scopeKey: `local:srv-1:${canonicalProjectId}` },
      });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
        identityScope: 'project',
      })).resolves.toMatchObject({
        status: 'ok',
        deleted: true,
        localOverride: true,
        sharedHostLocalOnly: true,
        downgradedToLocalOverride: true,
      });

      await expect(getSessionIdentityProfile('user', '')).resolves.toEqual({ status: 'ok', profile: null });
      await expect(getSessionIdentityProfile('project', canonicalProjectId)).resolves.toEqual({ status: 'ok', profile: null });
      expect(sentReports).toEqual([]);

      // Live confirmation returns sharedHost=false -> canonical user/project writes unlock cleanly
      serverPolicy = { status: 200, sharedHost: false };
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'user',
        content: 'confirmed exclusive user',
      })).resolves.toMatchObject({ status: 'ok', saved: true });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'project',
        content: 'confirmed exclusive project',
      })).resolves.toMatchObject({
        status: 'ok',
        saved: true,
        localOverride: false,
        profile: { scopeKey: canonicalProjectId },
      });
      expect(sentReports.map((r) => r.type)).toEqual([
        SESSION_IDENTITY_WS.USER_REPORT,
        SESSION_IDENTITY_WS.PROJECT_REPORT,
      ]);

      // Switching back to unknown (e.g. reconnect) with server returning sharedHost=true locks canonical writes again
      resetDaemonCliControlState();
      sentReports.length = 0;
      serverPolicy = { status: 200, sharedHost: true };
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'user',
        content: 'now shared user blocked',
      })).resolves.toMatchObject({ status: 'error', reason: 'scope_forbidden' });
      await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
        identityScope: 'project',
        content: 'now shared local only',
      })).resolves.toMatchObject({
        status: 'ok',
        localOverride: true,
        sharedHostLocalOnly: true,
        downgradedToLocalOverride: true,
        profile: { scopeKey: `local:srv-1:${canonicalProjectId}` },
      });
      expect(sentReports).toEqual([]);
    });
  });
});
