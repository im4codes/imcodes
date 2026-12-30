import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_IDENTITY_SCOPES,
  sessionIdentitySessionKey,
} from '../../shared/session-identity.js';
import {
  SESSION_CREATE_ERROR,
  SESSION_CREATE_KINDS,
} from '../../shared/session-mcp-control.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT } from '../../shared/task-pair.js';
import {
  QUICK_COLLAB_ERRORS,
  buildQuickCollabGroupContract,
  buildQuickCollabSystemContract,
} from '../../shared/quick-collab-agents.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import type { SubSessionRecord } from '../../src/daemon/subsession-manager.js';
import {
  SUBSESSION_IDENTITY_HINT,
  createSubSessionFromMcp,
  type CreateSubSessionFromMcpDeps,
} from '../../src/daemon/subsession-mcp-create.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';

function makeBrain(overrides?: Partial<SessionRecord>): SessionRecord {
  return {
    name: 'deck_alpha_brain',
    projectName: 'alpha',
    role: 'brain',
    agentType: 'claude-code-sdk',
    projectDir: '/workspace/alpha',
    state: 'idle',
    restarts: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeDeps(initial: SessionRecord[], overrides?: Partial<CreateSubSessionFromMcpDeps>) {
  const store = new Map<string, SessionRecord>(initial.map((s) => [s.name, { ...s }]));
  const callOrder: string[] = [];
  const identities = new Map<string, string>();
  const startedSubs: SubSessionRecord[] = [];
  const stopped: string[] = [];
  const pinnedCalls: Array<{ callerName: string; target: string; pinned: boolean }> = [];
  const announced: string[] = [];
  const removedIdentities: Array<{ scope: string; scopeKey: string }> = [];

  const deps: CreateSubSessionFromMcpDeps = {
    getSession: (name) => store.get(name),
    listSessions: () => [...store.values()],
    resolveServerId: async () => 'srv-local',
    getServerLink: () => ({ send: vi.fn() }),
    putIdentity: async (input) => {
      callOrder.push(`putIdentity:${input.scope}:${input.scopeKey}`);
      identities.set(`${input.scope}:${input.scopeKey}`, input.content);
    },
    removeIdentity: async (scope, scopeKey) => {
      callOrder.push(`removeIdentity:${scope}:${scopeKey}`);
      removedIdentities.push({ scope, scopeKey });
      identities.delete(`${scope}:${scopeKey}`);
    },
    startSubSession: async (sub) => {
      callOrder.push(`startSubSession:${sub.id}`);
      startedSubs.push(sub);
      store.set(`deck_sub_${sub.id}`, {
        name: `deck_sub_${sub.id}`,
        projectName: 'alpha',
        role: sub.id,
        agentType: sub.type as SessionRecord['agentType'],
        projectDir: sub.cwd ?? '/workspace/alpha',
        state: 'idle',
        restarts: 0,
        createdAt: 2,
        updatedAt: 2,
        parentSession: sub.parentSession ?? 'deck_alpha_brain',
        label: sub.label ?? undefined,
      });
    },
    stopSubSession: async (sessionName) => {
      callOrder.push(`stopSubSession:${sessionName}`);
      stopped.push(sessionName);
      store.delete(sessionName);
      return { ok: true };
    },
    setPin: async (input) => {
      callOrder.push(`setPin:${input.target}:${String(input.pinned)}`);
      pinnedCalls.push({ callerName: input.callerName, target: input.target ?? '', pinned: Boolean(input.pinned) });
      return {
        ok: true,
        sessionName: input.target ?? '',
        pinned: Boolean(input.pinned),
        changed: true,
        syncPending: false,
      };
    },
    announce: async (_link, id) => {
      callOrder.push(`announce:${id}`);
      announced.push(id);
      return 'announced';
    },
    ...overrides,
  };

  return { store, callOrder, identities, startedSubs, stopped, pinnedCalls, announced, removedIdentities, deps };
}

describe('createSubSessionFromMcp', () => {
  it('creates a dedicated sub-session inheriting parent projectDir, default pin=true, and identityHint when identity omitted', async () => {
    const h = makeDeps([makeBrain()]);
    const res = await createSubSessionFromMcp({
      callerName: 'deck_alpha_brain',
      label: 'QA 顾问',
      model: 'claude-sonnet-4-6',
      effort: 'high',
    }, h.deps);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res).toMatchObject({
      kind: SESSION_CREATE_KINDS.SUB,
      parentSession: 'deck_alpha_brain',
      projectName: 'alpha',
      projectDir: '/workspace/alpha',
      agentType: 'claude-code-sdk',
      label: 'QA 顾问',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      pinned: true,
      identityApplied: false,
      identityHint: SUBSESSION_IDENTITY_HINT,
    });
    expect(res.sessionName).toMatch(/^deck_sub_[a-f0-9]{12}$/);
    expect(h.pinnedCalls).toEqual([{ callerName: 'deck_alpha_brain', target: res.sessionName, pinned: true }]);
    expect(h.announced).toEqual([res.id]);
    expect(h.identities.size).toBe(0);
  });

  it('writes real session-scoped identity BEFORE startSubSession without touching parent/project/user scopes', async () => {
    const h = makeDeps([makeBrain()]);
    const rolePrompt = 'You are the security reviewer. Flag auth and isolation flaws only.';
    const res = await createSubSessionFromMcp({
      callerName: 'deck_alpha_brain',
      label: 'Security Reviewer',
      identity: rolePrompt,
      pin: false,
    }, h.deps);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const expectedScopeKey = sessionIdentitySessionKey('srv-local', res.sessionName);
    expect(res.pinned).toBe(false);
    expect(res.identityApplied).toBe(true);
    expect(res.identityHint).toBeUndefined();
    expect(h.pinnedCalls).toHaveLength(0);
    // Only the new sub-session's `session` key is written.
    expect([...h.identities.entries()]).toEqual([
      [`${SESSION_IDENTITY_SCOPES.SESSION}:${expectedScopeKey}`, rolePrompt],
    ]);
    // Ordered BEFORE startSubSession so turn 1 loads user -> project -> session cleanly.
    expect(h.callOrder[0]).toBe(`putIdentity:${SESSION_IDENTITY_SCOPES.SESSION}:${expectedScopeKey}`);
    expect(h.callOrder[1]).toBe(`startSubSession:${res.id}`);
    expect(h.startedSubs[0]?.identityPrompt).toBeUndefined();
  });

  it('falls back to identityPrompt on startSubSession when local serverId is unavailable', async () => {
    const h = makeDeps([makeBrain()], { resolveServerId: async () => '' });
    const res = await createSubSessionFromMcp({
      callerName: 'deck_alpha_brain',
      identity: 'Independent UX reviewer focused on mobile ergonomics.',
    }, h.deps);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.identityApplied).toBe(true);
    expect(h.startedSubs[0]?.identityPrompt).toBe('Independent UX reviewer focused on mobile ergonomics.');
    expect(h.identities.size).toBe(0);
  });

  it('rejects blank identity, non-boolean pin, unsupported agentType, invalid dir, and non-Brain/remote callers', async () => {
    const brain = makeBrain();
    const sub = makeBrain({ name: 'deck_sub_existing', role: 'existing', parentSession: 'deck_alpha_brain' });
    const worker = makeBrain({ name: 'deck_alpha_w1', role: 'w1' });
    const h = makeDeps([brain, sub, worker]);

    expect((await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', identity: '   ' }, h.deps))).toMatchObject({
      ok: false,
      error: SESSION_CREATE_ERROR.INVALID_REQUEST,
    });
    expect((await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', pin: 'yes' as unknown as boolean }, h.deps))).toMatchObject({
      ok: false,
      error: SESSION_CREATE_ERROR.INVALID_REQUEST,
    });
    expect((await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', agentType: 'gemini' }, h.deps))).toMatchObject({
      ok: false,
      error: SESSION_CREATE_ERROR.UNSUPPORTED_AGENT_TYPE,
    });
    expect((await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', dir: 'relative/path' }, h.deps))).toMatchObject({
      ok: false,
      error: SESSION_CREATE_ERROR.INVALID_REQUEST,
    });
    expect((await createSubSessionFromMcp({ callerName: 'deck_sub_existing' }, h.deps))).toMatchObject({
      ok: false,
      error: SESSION_CREATE_ERROR.SCOPE_FORBIDDEN,
    });
    expect((await createSubSessionFromMcp({ callerName: 'deck_alpha_w1' }, h.deps))).toMatchObject({
      ok: false,
      error: SESSION_CREATE_ERROR.SCOPE_FORBIDDEN,
    });
    expect((await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', targetServerId: 'srv-remote' }, h.deps))).toMatchObject({
      ok: false,
      error: SESSION_CREATE_ERROR.SCOPE_FORBIDDEN,
    });
  });

  it('enforces the per-project cap of 30 active sub-sessions including concurrent launches', async () => {
    const existingSubs = Array.from({ length: TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT - 1 }, (_, i) =>
      makeBrain({
        name: `deck_sub_cap${i}`,
        role: `cap${i}`,
        parentSession: 'deck_alpha_brain',
      }),
    );
    const h = makeDeps([makeBrain(), ...existingSubs]);
    const [r1, r2] = await Promise.all([
      createSubSessionFromMcp({ callerName: 'deck_alpha_brain', label: 'One' }, h.deps),
      createSubSessionFromMcp({ callerName: 'deck_alpha_brain', label: 'Two' }, h.deps),
    ]);
    const successes = [r1, r2].filter((r) => r.ok);
    const failures = [r1, r2].filter((r) => !r.ok);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ error: SESSION_CREATE_ERROR.INVALID_REQUEST });
  });

  it('atomically rolls back session and written identity on start, pin, or announce failure', async () => {
    // 1. startSubSession throws
    const h1 = makeDeps([makeBrain()], {
      startSubSession: async () => { throw new Error('tmux boom'); },
    });
    const r1 = await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', identity: 'Role A for testing' }, h1.deps);
    expect(r1).toMatchObject({ ok: false, error: SESSION_CREATE_ERROR.INTERNAL_ERROR });
    expect(h1.removedIdentities).toHaveLength(1);
    expect(h1.identities.size).toBe(0);
    expect(h1.stopped).toHaveLength(1);

    // 2. setPin fails
    const h2 = makeDeps([makeBrain()], {
      setPin: async () => ({ ok: false, error: 'internal_error', message: 'pin failed' }),
    });
    const r2 = await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', identity: 'Role B for testing' }, h2.deps);
    expect(r2).toMatchObject({ ok: false, error: SESSION_CREATE_ERROR.INTERNAL_ERROR });
    expect(h2.removedIdentities).toHaveLength(1);
    expect(h2.stopped).toHaveLength(1);

    // 3. announce returns failed
    const h3 = makeDeps([makeBrain()], {
      announce: async () => 'failed',
    });
    const r3 = await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', identity: 'Role C for testing' }, h3.deps);
    expect(r3).toMatchObject({ ok: false, error: SESSION_CREATE_ERROR.INTERNAL_ERROR });
    expect(h3.removedIdentities).toHaveLength(1);
    expect(h3.stopped).toHaveLength(1);
  });
});

describe('session_create MCP tool & contract wiring', () => {
  it('routes kind="sub" without project, rejects remote kind="sub", and keeps kind="main" requiring project', async () => {
    const createSpy = vi.fn(async (req) => ({
      ok: true as const,
      kind: req.kind ?? SESSION_CREATE_KINDS.MAIN,
      id: 'sub123',
      sessionName: req.kind === 'sub' ? 'deck_sub_sub123' : 'deck_newproj_brain',
      parentSession: req.kind === 'sub' ? 'deck_alpha_brain' : undefined,
      projectName: req.project ?? 'alpha',
      projectDir: req.dir ?? '/workspace/alpha',
      agentType: req.agentType ?? 'claude-code-sdk',
      label: req.label ?? null,
      pinned: req.kind === 'sub' ? (req.pin !== false) : undefined,
      identityApplied: Boolean(req.identity),
    }));
    const handlers = createMemoryMcpToolHandlers(
      { userId: 'u1', sessionName: 'deck_alpha_brain' },
      { createSession: createSpy },
    );

    // kind="sub" succeeds without project and forwards identity/pin
    const subOk = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]({
      kind: 'sub',
      label: 'Cost Analyst',
      identity: 'Analyze unit economics and flag hidden infra costs.',
      pin: true,
    });
    expect(subOk).toMatchObject({
      status: 'ok',
      kind: 'sub',
      sessionName: 'deck_sub_sub123',
      pinned: true,
      identityApplied: true,
    });
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'sub',
      label: 'Cost Analyst',
      identity: 'Analyze unit economics and flag hidden infra costs.',
      pin: true,
    }));

    // kind="sub" rejects remote targetServer
    const remoteSub = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]({
      kind: 'sub',
      targetServerId: 'srv-other',
    });
    expect(remoteSub).toMatchObject({ status: 'error', reason: 'scope_forbidden' });

    // kind="sub" rejects blank identity
    const blankIdentity = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]({
      kind: 'sub',
      identity: '   ',
    });
    expect(blankIdentity).toMatchObject({ status: 'error', reason: 'validation_failed' });

    // Default / kind="main" still requires project and rejects sub-only identity/pin
    const missingProj = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]({ label: 'Main' });
    expect(missingProj).toMatchObject({ status: 'error', reason: 'validation_failed' });
    const mainWithIdentity = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]({
      project: 'newproj',
      identity: 'Not allowed on main',
    });
    expect(mainWithIdentity).toMatchObject({ status: 'error', reason: 'validation_failed' });
    const mainOk = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]({ project: 'newproj' });
    expect(mainOk).toMatchObject({ status: 'ok', sessionName: 'deck_newproj_brain' });
  });

  it('embeds own-zone, real session identity, and external-auth hard rules in quick_collab_group_v1 contracts', () => {
    const sys = buildQuickCollabSystemContract();
    const grp = buildQuickCollabGroupContract({
      hostLabel: 'Host',
      hostServerId: 'srv-1',
      hostSessionKey: 'deck_alpha_brain',
      isHost: true,
    });
    expect(QUICK_COLLAB_ERRORS.EXTERNAL_SESSION_NOT_ALLOWED).toBe('quick_collab_external_session_not_allowed');
    for (const text of [sys, grp]) {
      expect(text).toContain('session_create(kind="sub"');
      expect(text).toContain('session_identity_set');
      expect(text).toContain('pendingApproval=true');
      expect(text).not.toContain('allowExternal');
      expect(text).toMatch(/never just .*label\/customAlias/i);
    }
  });
});
