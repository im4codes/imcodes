import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  projectP2pRunForPersistAndBroadcast,
  projectPublicP2pProgressSnapshot,
} from '../src/p2p-run-public-projection.js';

const mockRows: Array<Record<string, unknown>> = [];

vi.mock('../src/db/queries.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/queries.js')>();
  return {
    ...actual,
    getShareScopedRecentOrchestrationRuns: vi.fn(async (_db: unknown, serverId: string) =>
      mockRows.filter((r) => r.server_id === serverId && r.scope_kind != null && r.visible_after_ms != null)),
    getShareScopedOrchestrationRunById: vi.fn(async (_db: unknown, runId: string, serverId: string) =>
      mockRows.find((r) => r.id === runId && r.server_id === serverId && r.scope_kind != null && r.visible_after_ms != null) ?? null),
  };
});

vi.mock('../src/security/authorization.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/security/authorization.js')>();
  return {
    ...actual,
    requireAuth: () => async (c: any, next: any) => {
      c.set('userId', 'user-recipient');
      c.set('role', 'user');
      await next();
    },
    resolveServerMembershipRole: vi.fn(async () => 'none'),
    resolveServerRole: vi.fn(async () => 'none'),
  };
});

vi.mock('../src/db/tab-sharing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/tab-sharing.js')>();
  return {
    ...actual,
    listActiveSharesForUser: vi.fn(async () => [{
      id: 'share-1',
      serverId: 'srv-1',
      targetKind: 'main',
      targetServerId: 'srv-1',
      targetSessionName: 'deck_proj_brain',
      targetSubSessionId: null,
      targetUserId: 'user-recipient',
      role: 'participant',
      createdAt: 1_000,
      updatedAt: 1_000,
      revokedAt: null,
      expiresAt: null,
      historyCutoffAt: 1_000,
    }]),
    resolveEffectiveShareCoverage: vi.fn(async (_db: unknown, opts: { userId: string; target: any }) => {
      const matched = opts.userId === 'user-recipient'
        && opts.target?.kind === 'main'
        && opts.target?.serverId === 'srv-1'
        && opts.target?.sessionName === 'deck_proj_brain';
      return matched ? { effectiveRole: 'participant', primaryShareId: 'share-1', coveringShareIds: ['share-1'], historyCutoffAt: 1_000 } : null;
    }),
  };
});

import { discussionRoutes } from '../src/routes/discussions.js';

describe('p2p run public projection', () => {
  it('normalizes sharedActor and shareScope from daemon serializeP2pRun shape into persisted DB scope columns', () => {
    const raw = {
      id: 'run-shared-1',
      discussion_id: 'dsc-1',
      main_session: 'deck_proj_brain',
      initiator_session: 'deck_proj_brain',
      current_target_session: 'deck_proj_w1',
      final_return_session: 'deck_proj_brain',
      remaining_targets: JSON.stringify([{ session: 'deck_proj_w1', mode: 'audit' }]),
      mode_key: 'audit',
      status: 'running',
      context_ref: JSON.stringify({ type: 'file', path: '/tmp/dsc-1.md' }),
      timeout_ms: 300_000,
      result_summary: null,
      error: null,
      created_at: '2026-12-24T00:00:00.000Z',
      updated_at: '2026-12-24T00:00:05.000Z',
      completed_at: null,
      current_round: 1,
      total_rounds: 2,
      hop_states: [{ hop_index: 1, round_index: 1, session: 'deck_proj_w1', mode: 'audit', status: 'running', secret: 'drop-me' }],
      sharedActor: {
        actorUserId: 'user-recipient',
        actorDisplayName: 'Alice',
        actionId: 'act-1',
        origin: 'shared-tab',
        effectiveActorRole: 'participant',
        authorizedAt: 1_500,
        snapshot: {
          target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_proj_brain' },
          effectiveRole: 'participant',
          historyCutoffAt: 1_000,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-1'],
          primaryShareId: 'share-1',
          authorizedAt: 1_500,
        },
      },
      shareScope: {
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_proj_brain' },
        historyCutoffAt: 1_000,
        primaryShareId: 'share-1',
        coveringShareIds: ['share-1'],
      },
      rawPrompt: 'SECRET_PROMPT',
      rawScriptOutput: 'SECRET_SCRIPT_OUTPUT',
      compiledWorkflow: { nodes: [] },
      token: 'SECRET_TOKEN',
      env: { API_KEY: 'SECRET' },
      unrelatedLegacyField: 'SHOULD_NOT_LEAK',
    };

    const { persisted, broadcast } = projectP2pRunForPersistAndBroadcast(raw, { serverId: 'srv-1' });

    expect(persisted.scope_kind).toBe('main');
    expect(persisted.scope_server_id).toBe('srv-1');
    expect(persisted.scope_session_name).toBe('deck_proj_brain');
    expect(persisted.scope_sub_session_id).toBeNull();
    expect(persisted.created_by_user_id).toBe('user-recipient');
    expect(persisted.primary_share_id).toBe('share-1');
    expect(persisted.covering_share_ids).toEqual(['share-1']);
    expect(persisted.visible_after_ms).toBe(0);
    expect(persisted.history_cutoff_at_ms).toBe(1_000);
    expect(persisted.authorization_snapshot).toBeDefined();
    expect(persisted.share_target_snapshot).toEqual({
      kind: 'main',
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
    });

    expect(broadcast.current_round).toBe(1);
    expect(broadcast.total_rounds).toBe(2);
    expect(broadcast.hop_states).toEqual([
      { hop_index: 1, round_index: 1, session: 'deck_proj_w1', mode: 'audit', status: 'running' },
    ]);
    expect(broadcast.sharedActor).toBeDefined();
    expect(broadcast.shareScope).toBeDefined();
    expect(broadcast).not.toHaveProperty('rawPrompt');
    expect(broadcast).not.toHaveProperty('rawScriptOutput');
    expect(broadcast).not.toHaveProperty('compiledWorkflow');
    expect(broadcast).not.toHaveProperty('token');
    expect(broadcast).not.toHaveProperty('env');
    expect(broadcast).not.toHaveProperty('unrelatedLegacyField');

    const serializedAll = JSON.stringify({ persisted, broadcast });
    expect(serializedAll).not.toContain('SECRET_PROMPT');
    expect(serializedAll).not.toContain('SECRET_SCRIPT_OUTPUT');
    expect(serializedAll).not.toContain('SECRET_TOKEN');
    expect(serializedAll).not.toContain('drop-me');
  });

  it('strips retired/private fields from legacy progress_snapshot rows on HTTP read projection', () => {
    const legacySnapshot = JSON.stringify({
      runId: 'run-legacy-1',
      workflowId: 'dsc-legacy',
      status: 'completed',
      currentNodeId: 'summary',
      completedNodeIds: ['round-1'],
      rawPrompt: 'SECRET_PROMPT',
      rawScriptOutput: 'SECRET_SCRIPT_OUTPUT',
      scriptRawOutputs: { s1: 'secret' },
      artifactBaselines: { a: 'b' },
      env: { FOO: 'bar' },
      secret: 'top-secret',
    });

    const projected = projectPublicP2pProgressSnapshot(legacySnapshot, {
      runId: 'row-id',
      workflowId: 'row-dsc',
      status: 'completed',
      updatedAt: '2026-12-24T00:00:00.000Z',
    });

    expect(projected).toMatchObject({
      projectionVersion: 1,
      runId: 'run-legacy-1',
      workflowId: 'dsc-legacy',
      status: 'completed',
      currentNodeId: 'summary',
      completedNodeIds: ['round-1'],
      diagnostics: [],
    });
    const text = JSON.stringify(projected);
    expect(text).not.toContain('rawPrompt');
    expect(text).not.toContain('SECRET_PROMPT');
    expect(text).not.toContain('rawScriptOutput');
    expect(text).not.toContain('scriptRawOutputs');
    expect(text).not.toContain('artifactBaselines');
    expect(text).not.toContain('top-secret');
  });

  it('serves projected shared run through discussionRoutes list and detail endpoints while stripping legacy snapshot fields', async () => {
    mockRows.length = 0;
    const { persisted } = projectP2pRunForPersistAndBroadcast({
      id: 'run-route-1',
      discussion_id: 'dsc-route',
      main_session: 'deck_proj_brain',
      initiator_session: 'deck_proj_brain',
      final_return_session: 'deck_proj_brain',
      remaining_targets: '[]',
      mode_key: 'discuss',
      status: 'completed',
      context_ref: '{}',
      timeout_ms: 60_000,
      created_at: new Date(1_500).toISOString(),
      updated_at: new Date(2_000).toISOString(),
      rawPrompt: 'SECRET_PROMPT',
      sharedActor: {
        actorUserId: 'user-recipient',
        actorDisplayName: 'Alice',
        actionId: 'act-route',
        origin: 'shared-tab',
        effectiveActorRole: 'participant',
        authorizedAt: 1_500,
        snapshot: {
          target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_proj_brain' },
          effectiveRole: 'participant',
          historyCutoffAt: 1_000,
          nextCoverageRecheckAt: null,
          coveringShareIds: ['share-1'],
          primaryShareId: 'share-1',
          authorizedAt: 1_500,
        },
      },
      shareScope: {
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_proj_brain' },
        historyCutoffAt: 1_000,
        primaryShareId: 'share-1',
        coveringShareIds: ['share-1'],
      },
    }, { serverId: 'srv-1' });
    // Simulate a legacy DB row containing retired private fields in progress_snapshot.
    mockRows.push({
      ...persisted,
      progress_snapshot: JSON.stringify({
        runId: 'run-route-1',
        workflowId: 'dsc-route',
        status: 'completed',
        completedNodeIds: ['round-1'],
        rawPrompt: 'DB_LEGACY_PROMPT',
        rawScriptOutput: 'DB_LEGACY_SCRIPT',
      }),
    });

    const app = new Hono<{ Bindings: { DB: unknown } }>();
    app.route('/api/server', discussionRoutes as any);

    const listRes = await app.request('/api/server/srv-1/p2p/runs', {}, { DB: {} });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(JSON.parse(listText).runs.map((r: any) => r.id)).toEqual(['run-route-1']);
    expect(listText).not.toContain('DB_LEGACY_PROMPT');
    expect(listText).not.toContain('DB_LEGACY_SCRIPT');

    const detailRes = await app.request('/api/server/srv-1/p2p/runs/run-route-1', {}, { DB: {} });
    expect(detailRes.status).toBe(200);
    const detailText = await detailRes.text();
    expect(JSON.parse(detailText).run.id).toBe('run-route-1');
    expect(detailText).not.toContain('DB_LEGACY_PROMPT');
    expect(detailText).not.toContain('DB_LEGACY_SCRIPT');
  });
});
