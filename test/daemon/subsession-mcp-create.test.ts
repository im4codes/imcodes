import { afterEach, describe, expect, it, vi } from 'vitest';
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
  __resetPendingSubSessionCleanupsForTests,
  createSubSessionFromMcp,
  getPendingSubSessionCleanupsForTests,
  retryPendingSubSessionCleanups,
  type CreateSubSessionFromMcpDeps,
} from '../../src/daemon/subsession-mcp-create.js';
import { profilesForSession } from '../../src/daemon/session-identity-resolver.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';

afterEach(() => {
  __resetPendingSubSessionCleanupsForTests();
});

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

  it('persists session-scoped identity under unbound scopeKey (:<sessionName>) matching resolver on first turn & reload', async () => {
    const h = makeDeps([makeBrain()], { resolveServerId: async () => '' });
    const rolePrompt = 'Independent UX reviewer focused on mobile ergonomics.';
    const res = await createSubSessionFromMcp({
      callerName: 'deck_alpha_brain',
      identity: rolePrompt,
    }, h.deps);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const expectedScopeKey = sessionIdentitySessionKey('', res.sessionName);
    expect(expectedScopeKey).toBe(`:${res.sessionName}`);
    expect(res.identityApplied).toBe(true);
    expect(h.startedSubs[0]?.identityPrompt).toBeUndefined();
    expect([...h.identities.entries()]).toEqual([
      [`${SESSION_IDENTITY_SCOPES.SESSION}:${expectedScopeKey}`, rolePrompt],
    ]);

    // Verify resolver finds the persisted profile for the new sub-session (first turn & reload)
    // and never leaks it onto the parent Brain session.
    const profiles = [
      { scope: SESSION_IDENTITY_SCOPES.USER, scopeKey: '', contentHash: 'u', content: 'user-rule' },
      { scope: SESSION_IDENTITY_SCOPES.PROJECT, scopeKey: 'alpha', contentHash: 'p', content: 'proj-rule' },
      { scope: SESSION_IDENTITY_SCOPES.SESSION, scopeKey: expectedScopeKey, contentHash: 's', content: rolePrompt },
    ];
    const subMatches = profilesForSession(profiles, { name: res.sessionName, projectName: 'alpha' }, '');
    expect(subMatches.map((p) => p.scope)).toEqual(['user', 'project', 'session']);
    expect(subMatches.find((p) => p.scope === 'session')?.content).toBe(rolePrompt);
    const parentMatches = profilesForSession(profiles, { name: 'deck_alpha_brain', projectName: 'alpha' }, '');
    expect(parentMatches.map((p) => p.scope)).toEqual(['user', 'project']);
  });

  it('fails closed without launching or persisting identity when resolveServerId throws', async () => {
    const h = makeDeps([makeBrain()], {
      resolveServerId: async () => { throw new Error('credentials file unreadable'); },
    });
    const res = await createSubSessionFromMcp({
      callerName: 'deck_alpha_brain',
      identity: 'Role that must not launch without known binding',
    }, h.deps);
    expect(res.ok).toBe(false);
    expect(res).toMatchObject({ error: SESSION_CREATE_ERROR.INTERNAL_ERROR });
    expect(h.startedSubs).toHaveLength(0);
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
  it('retains pending cleanup & reports failures when stop returns ok:false, throws, leaves record, or identity delete fails', async () => {
    const sibling = makeBrain({ name: 'deck_sub_sibling', role: 'sibling', parentSession: 'deck_alpha_brain' });
    const siblingKey = sessionIdentitySessionKey('srv-local', sibling.name);

    // 1. stopSubSession returns { ok: false } -> identity must NOT be deleted; pending cleanup retained.
    const h1 = makeDeps([makeBrain(), sibling], {
      announce: async () => 'failed',
      stopSubSession: async () => ({ ok: false, failed: [{ sessionName: 'target', message: 'kill timeout' }] }),
    });
    h1.identities.set(`${SESSION_IDENTITY_SCOPES.SESSION}:${siblingKey}`, 'sibling role');
    const r1 = await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', identity: 'Role stop-false' }, h1.deps);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.message).toContain('cleanup pending');
    expect(h1.removedIdentities).toHaveLength(0);
    const pending1 = getPendingSubSessionCleanupsForTests();
    expect(pending1).toHaveLength(1);
    const createdName1 = pending1[0]!.sessionName;
    expect(pending1[0]!.stopConfirmed).toBe(false);

    // Retry succeeds -> cleans ONLY the created session & its identity; sibling untouched!
    const retry1 = await retryPendingSubSessionCleanups({
      ...h1.deps,
      stopSubSession: async (name) => {
        h1.stopped.push(name);
        h1.store.delete(name);
        return { ok: true };
      },
    });
    expect(retry1).toEqual({ cleaned: [createdName1], remaining: [] });
    expect(h1.stopped).toEqual([createdName1]);
    expect(h1.identities.get(`${SESSION_IDENTITY_SCOPES.SESSION}:${siblingKey}`)).toBe('sibling role');
    expect(h1.store.has(sibling.name)).toBe(true);
    expect(getPendingSubSessionCleanupsForTests()).toHaveLength(0);

    // 2. stopSubSession throws -> identity NOT deleted; failure reported.
    const h2 = makeDeps([makeBrain()], {
      setPin: async () => ({ ok: false, error: 'internal_error', message: 'pin failed' }),
      stopSubSession: async () => { throw new Error('transport hang'); },
    });
    const r2 = await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', identity: 'Role stop-throw' }, h2.deps);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.message).toContain('cleanup pending');
      expect(r2.message).toContain('transport hang');
    }
    expect(h2.removedIdentities).toHaveLength(0);
    expect(getPendingSubSessionCleanupsForTests()).toHaveLength(1);
    __resetPendingSubSessionCleanupsForTests();

    // 3. stopSubSession succeeds but leaves an error record -> treated as incomplete stop; identity kept.
    const h3 = makeDeps([makeBrain()], {
      announce: async () => 'failed',
      stopSubSession: async (name) => {
        const cur = h3.store.get(name);
        if (cur) h3.store.set(name, { ...cur, state: 'error' });
        return { ok: true };
      },
    });
    const r3 = await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', identity: 'Role leftover-record' }, h3.deps);
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.message).toContain('still present');
    expect(h3.removedIdentities).toHaveLength(0);
    expect(getPendingSubSessionCleanupsForTests()).toHaveLength(1);
    __resetPendingSubSessionCleanupsForTests();

    // 4. stop succeeds & record removed, then removeIdentity throws -> stopConfirmed=true retained; retry skips stop!
    let retryStopCalls = 0;
    const h4 = makeDeps([makeBrain()], {
      announce: async () => 'failed',
      removeIdentity: async () => { throw new Error('sqlite busy'); },
    });
    const r4 = await createSubSessionFromMcp({ callerName: 'deck_alpha_brain', identity: 'Role id-del-fail' }, h4.deps);
    expect(r4.ok).toBe(false);
    if (!r4.ok) {
      expect(r4.message).toContain('identity cleanup failed');
      expect(r4.message).toContain('sqlite busy');
    }
    const pending4 = getPendingSubSessionCleanupsForTests();
    expect(pending4).toHaveLength(1);
    expect(pending4[0]!.stopConfirmed).toBe(true);
    const retry4 = await retryPendingSubSessionCleanups({
      ...h4.deps,
      stopSubSession: async () => { retryStopCalls += 1; return { ok: true }; },
      removeIdentity: async (scope, scopeKey) => {
        h4.removedIdentities.push({ scope, scopeKey });
        h4.identities.delete(`${scope}:${scopeKey}`);
      },
    });
    expect(retryStopCalls).toBe(0);
    expect(retry4.cleaned).toEqual([pending4[0]!.sessionName]);
    expect(h4.identities.size).toBe(0);
  });

  it('recovers transient removeIdentity failure via normal createSubSessionFromMcp path & bounded timer (no helper call)', async () => {
    vi.useFakeTimers();
    try {
      const existingSubs = Array.from({ length: TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT - 1 }, (_, i) =>
        makeBrain({ name: `deck_sub_rec${i}`, role: `rec${i}`, parentSession: 'deck_alpha_brain' }),
      );
      const h = makeDeps([makeBrain(), ...existingSubs]);
      let announceCalls = 0;
      let deleteCalls = 0;
      let stopCalls = 0;
      const deps: CreateSubSessionFromMcpDeps = {
        ...h.deps,
        announce: async (link, id) => {
          announceCalls += 1;
          // Only the first creation attempt fails announce.
          if (announceCalls === 1) return 'failed';
          return h.deps.announce!(link, id);
        },
        stopSubSession: async (name, link) => {
          stopCalls += 1;
          return h.deps.stopSubSession!(name, link);
        },
        removeIdentity: async (scope, scopeKey) => {
          deleteCalls += 1;
          if (deleteCalls === 1) throw new Error('sqlite busy');
          await h.deps.removeIdentity!(scope, scopeKey);
        },
      };

      const failRes = await createSubSessionFromMcp({
        callerName: 'deck_alpha_brain',
        identity: 'Transient failed role',
      }, deps);
      expect(failRes.ok).toBe(false);
      expect(getPendingSubSessionCleanupsForTests()).toHaveLength(1);
      expect(h.identities.size).toBe(1);
      expect(deleteCalls).toBe(1);

      // Advance timers so the bounded background retry runs automatically without calling any test helper.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(deleteCalls).toBe(2);
      expect(stopCalls).toBe(1); // stopConfirmed=true skips repeating stop!
      expect(h.identities.size).toBe(0);
      expect(getPendingSubSessionCleanupsForTests()).toHaveLength(0);

      // Now normal creation of the 30th sub-session succeeds!
      const okRes = await createSubSessionFromMcp({
        callerName: 'deck_alpha_brain',
        label: 'Thirtieth',
        identity: 'Final 30th role',
      }, deps);
      expect(okRes.ok).toBe(true);
      expect(h.identities.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers transient stop & removeIdentity failures before capacity check on next same-project create without touching other projects', async () => {
    const betaBrain = makeBrain({ name: 'deck_beta_brain', projectName: 'beta', projectDir: '/workspace/beta' });
    const existingAlpha = Array.from({ length: TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT - 1 }, (_, i) =>
      makeBrain({ name: `deck_sub_slot${i}`, role: `slot${i}`, parentSession: 'deck_alpha_brain' }),
    );
    const h = makeDeps([makeBrain(), betaBrain, ...existingAlpha]);

    let betaStops = 0;
    const betaFail = await createSubSessionFromMcp({
      callerName: 'deck_beta_brain',
      identity: 'Beta pending role',
    }, {
      ...h.deps,
      startSubSession: async (sub) => {
        h.store.set(`deck_sub_${sub.id}`, {
          name: `deck_sub_${sub.id}`,
          projectName: 'beta',
          role: sub.id,
          agentType: sub.type as SessionRecord['agentType'],
          projectDir: sub.cwd ?? '/workspace/beta',
          state: 'idle',
          restarts: 0,
          createdAt: 2,
          updatedAt: 2,
          parentSession: 'deck_beta_brain',
        });
      },
      announce: async () => 'failed',
      stopSubSession: async () => { betaStops += 1; return { ok: false }; },
    });
    expect(betaFail.ok).toBe(false);
    expect(getPendingSubSessionCleanupsForTests().map((e) => e.projectName)).toEqual(['beta']);

    // Alpha fails once with transient stop ok:false.
    let alphaAnnounce = 0;
    let alphaStop = 0;
    const alphaDeps: CreateSubSessionFromMcpDeps = {
      ...h.deps,
      announce: async (link, id) => {
        alphaAnnounce += 1;
        return alphaAnnounce === 1 ? 'failed' : h.deps.announce!(link, id);
      },
      stopSubSession: async (name, link) => {
        alphaStop += 1;
        if (alphaStop === 1) return { ok: false, failed: [{ sessionName: name, message: 'busy' }] };
        return h.deps.stopSubSession!(name, link);
      },
    };
    const alphaFail = await createSubSessionFromMcp({
      callerName: 'deck_alpha_brain',
      identity: 'Alpha transient role',
    }, alphaDeps);
    expect(alphaFail.ok).toBe(false);
    expect(getPendingSubSessionCleanupsForTests()).toHaveLength(2);
    // While alpha stop failed, alpha identity must still be preserved!
    expect(h.identities.size).toBe(2);

    // Next normal alpha creation reclaims alpha's pending cleanup BEFORE capacity check, frees slot 30,
    // removes alpha's old role identity, and does NOT touch beta's pending cleanup!
    const alphaOk = await createSubSessionFromMcp({
      callerName: 'deck_alpha_brain',
      label: 'Recovered 30th',
      identity: 'Fresh 30th role',
    }, alphaDeps);
    expect(alphaOk.ok).toBe(true);
    expect(alphaStop).toBe(2);
    expect(betaStops).toBe(1);
    expect(getPendingSubSessionCleanupsForTests().map((e) => e.projectName)).toEqual(['beta']);
    expect([...h.identities.values()].sort()).toEqual(['Beta pending role', 'Fresh 30th role']);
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
