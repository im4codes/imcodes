/**
 * @vitest-environment jsdom
 */
import { h, render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportantMemoryRecord } from '@shared/important-memory.js';
import type { ConflictGroupSummary } from '@shared/important-memory-compaction.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts) return `${key}:${JSON.stringify(opts)}`;
      return key;
    },
  }),
}));

const apiFetchMock = vi.fn();
vi.mock('../../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/api.js')>('../../src/api.js');
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  };
});

import { ConflictBanner } from '../../src/components/memory-center/ConflictBanner.js';
import {
  CompactionStatusPanels,
  CompactionToolbarButtons,
  useCompactionController,
} from '../../src/components/memory-center/CompactionControls.js';
import { ApiError } from '../../src/api.js';
import { runManualCompactionViaServer } from '../../src/components/memory-center/important-memory-compaction-api.js';
import { LegacyPreferencesCleanupSection } from '../../src/components/memory-center/LegacyPreferencesCleanupModal.js';

function makeItem(overrides: Partial<ImportantMemoryRecord> & { id: string }): ImportantMemoryRecord {
  return {
    userId: 'u1',
    scopeType: 'project',
    scopeId: 'example/app',
    title: `Title ${overrides.id}`,
    content: `Content ${overrides.id}`,
    category: 'rule',
    topicKey: null,
    tier: 'always',
    status: 'active',
    locked: false,
    authority: 'user_explicit',
    expiresAt: null,
    sourceDocId: null,
    sourceDocVersion: null,
    sourceDocSha256: null,
    supersededById: null,
    conflictGroupId: null,
    legacySourceId: null,
    hitCount: 0,
    lastHitAt: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    trashedAt: null,
    ...overrides,
  };
}

function CompactionHarness({ scopeType, scopeId }: { scopeType: 'project' | 'user'; scopeId: string }) {
  const controller = useCompactionController({
    scopeType,
    scopeId,
    mutationOpts: { serverId: 'srv1' },
  });
  return h('div', null, [
    h(CompactionToolbarButtons, { controller }),
    h(CompactionStatusPanels, { controller }),
  ]);
}

async function flush() {
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 15));
}

describe('MemoryCompactionUi', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    apiFetchMock.mockReset();
  });

  afterEach(() => {
    render(null, container);
    container.remove();
  });

  it('renders complete ConflictBanner groups preserving chronological order and expectedMembers', async () => {
    apiFetchMock.mockResolvedValue({ ok: true, groupId: 'cg_1', archivedIds: ['a_old', 'b_mid'], newRevision: 2 });
    const groups: ConflictGroupSummary[] = [{
      groupId: 'cg_1',
      scopeType: 'project',
      scopeId: 'example/app',
      members: [
        makeItem({ id: 'z_new', title: 'Region', content: 'eu-west', conflictGroupId: 'cg_1', updatedAt: 3_000 }),
        makeItem({ id: 'b_mid', title: 'Region', content: 'ap-east', conflictGroupId: 'cg_1', updatedAt: 2_000 }),
        makeItem({ id: 'a_old', title: 'Region', content: 'us-west', conflictGroupId: 'cg_1', updatedAt: 1_000 }),
      ],
    }];

    render(h(ConflictBanner, { groups, mutationOpts: { serverId: 'srv1' } }), container);
    await flush();

    expect(container.querySelector('[data-testid="mc-conflict-banner"]')).not.toBeNull();
    // All 3 members displayed!
    expect(container.querySelectorAll('.mc-conflict-side')).toHaveLength(3);

    (container.querySelector('[data-testid="mc-conflict-keep-new"]') as HTMLButtonElement).click();
    await flush();

    expect(apiFetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/conflicts/cg_1/resolve?serverId=srv1'),
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"keepId":"z_new"'),
      }),
    );
    const body = JSON.parse(String(apiFetchMock.mock.calls[0]?.[1]?.body ?? '{}'));
    expect(body.expectedMembers).toHaveLength(3);
  });

  it('renders localized structured counts in history and clears stale history on scope switch', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/compaction/runs') && url.includes('scopeType=project')) {
        return {
          runs: [{
            id: 'run_proj',
            userId: 'u1',
            scopeType: 'project',
            scopeId: 'example/app',
            baseRevision: 3,
            newRevision: 4,
            trigger: 'manual',
            status: 'applied',
            beforeIds: ['d1', 'd2'],
            afterIds: ['m_new'],
            supersededPairs: [],
            conflictGroups: [],
            counts: { kept: 1, merged: 1, compressed: 0, superseded: 0, conflicted: 0, demoted: 0 },
            summary: '',
            tokensBefore: 200,
            tokensAfter: 100,
            createdAt: Date.now(),
            revertedAt: null,
          }],
        };
      }
      if (url.includes('/compaction/runs')) {
        return { runs: [] };
      }
      return { ok: true };
    });

    render(h(CompactionHarness, { scopeType: 'project', scopeId: 'example/app' }), container);
    await flush();
    (container.querySelector('[data-testid="mc-compaction-history-btn"]') as HTMLButtonElement).click();
    await flush();
    await flush();
    expect(container.querySelector('[data-testid="mc-compaction-run-row"]')?.textContent).toContain('memoryCenter.compaction.runSummaryCounts');

    // Switch scope from project -> user: history panel MUST close & stale run_proj MUST disappear!
    render(h(CompactionHarness, { scopeType: 'user', scopeId: '' }), container);
    await flush();
    await flush();
    expect(container.querySelector('[data-testid="mc-compaction-run-row"]')).toBeNull();
  });

  it('keeps identical Chinese items independent by positional ID and applies atomically via /legacy-preferences/apply', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/legacy-preferences/preview')) {
        return {
          hasBlock: true,
          classifiedBy: 'deterministic',
          scopeKey: 'example/app',
          identityRevision: 7,
          identityContentHash: 'sha_7',
          content: '<!-- IMCODES_PROJECT_PREFERENCES_START -->\n- 需要用中文\n- 需要用中文\n- 不要用英文\n<!-- IMCODES_PROJECT_PREFERENCES_END -->',
          items: [
            { id: 'legacy_pref_0', rawText: '需要用中文', disposition: 'keep_identity', reasonCode: 'behavioral_rule', reason: 'rule', suggestedTitle: '需要用中文', suggestedCategory: 'rule' },
            { id: 'legacy_pref_1', rawText: '需要用中文', disposition: 'discard', reasonCode: 'duplicate', reason: 'dup', suggestedTitle: '需要用中文', suggestedCategory: 'other' },
            { id: 'legacy_pref_2', rawText: '不要用英文', disposition: 'keep_identity', reasonCode: 'behavioral_rule', reason: 'rule', suggestedTitle: '不要用英文', suggestedCategory: 'rule' },
          ],
        };
      }
      if (url.includes('/legacy-preferences/apply')) {
        return { ok: true, identityRevision: 8, identityContentHash: 'sha_8', migratedIds: [], memoryRevision: 1 };
      }
      return {};
    });

    render(h(LegacyPreferencesCleanupSection, { serverId: 'srv1', projectKey: 'example/app' }), container);
    await flush();
    await flush();

    (container.querySelector('[data-testid="mc-legacy-cleanup-open-btn"]') as HTMLButtonElement).click();
    await flush();
    const selects = document.querySelectorAll('.mc-legacy-select') as NodeListOf<HTMLSelectElement>;
    expect(selects).toHaveLength(3);

    // Change ONLY item #1 (duplicate); item #2 MUST stay keep_identity!
    selects[1]!.value = 'migrate_memory';
    selects[1]!.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(selects[2]!.value).toBe('keep_identity');

    (document.querySelector('[data-testid="mc-legacy-cleanup-confirm-btn"]') as HTMLButtonElement).click();
    await flush();
    await flush();

    const applyCall = apiFetchMock.mock.calls.find(([u]) => String(u).includes('/legacy-preferences/apply'));
    expect(applyCall).toBeTruthy();
    const payload = JSON.parse(String(applyCall?.[1]?.body ?? '{}'));
    expect(payload.expectedRevision).toBe(7);
    expect(payload.expectedContentHash).toBe('sha_7');
    expect(payload.items[1].disposition).toBe('migrate_memory');
    expect(payload.items[2].disposition).toBe('keep_identity');
  });

  it('does NOT double-commit via Web fallback on 504 daemon_outcome_unknown and resets ConflictBanner draft on scope switch', async () => {
    apiFetchMock.mockRejectedValueOnce(new ApiError(504, JSON.stringify({ errorCode: 'daemon_outcome_unknown' })));
    await expect(
      runManualCompactionViaServer('project', 'example/app', { serverId: 'srv1' }),
    ).rejects.toMatchObject({ errorCode: 'daemon_outcome_unknown' });
    // Only /compaction/run was called — never /acquire-lease or /commit!
    expect(apiFetchMock).toHaveBeenCalledTimes(1);

    const groupsA: ConflictGroupSummary[] = [{
      groupId: 'cg_scope_a',
      scopeType: 'project',
      scopeId: 'example/a',
      members: [
        makeItem({ id: 'a1', title: 'ScopeA', content: 'one', conflictGroupId: 'cg_scope_a', updatedAt: 2_000 }),
        makeItem({ id: 'a2', title: 'ScopeA', content: 'two', conflictGroupId: 'cg_scope_a', updatedAt: 1_000 }),
      ],
    }];
    render(h(ConflictBanner, { groups: groupsA, scopeToken: 'u1|0|project|example/a|0', mutationOpts: { serverId: 'srv1' } }), container);
    await flush();
    (container.querySelector('[data-testid="mc-conflict-merge-open"]') as HTMLButtonElement).click();
    await flush();
    expect(container.querySelector('.mc-conflict-merge-form')).not.toBeNull();

    // Switch scopeToken -> merge draft MUST close immediately!
    render(h(ConflictBanner, { groups: [], scopeToken: 'u1|0|project|example/b|0', mutationOpts: { serverId: 'srv1' } }), container);
    await flush();
    expect(container.querySelector('.mc-conflict-merge-form')).toBeNull();
    expect(container.querySelector('[data-testid="mc-conflict-banner"]')).toBeNull();
  });

  it('never falls back on HTTP 200 failed frame or 502 after dispatch, and converges 201 pairs when daemon is confirmed offline', async () => {
    // 1. HTTP 200 { ok: false, status: 'failed' } MUST throw and NEVER call /acquire-lease or /commit!
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValueOnce({ ok: false, status: 'failed', errorCode: 'commit_read_dropped' });
    await expect(
      runManualCompactionViaServer('project', 'example/app', { serverId: 'srv1' }),
    ).rejects.toMatchObject({ errorCode: 'commit_read_dropped' });
    expect(apiFetchMock).toHaveBeenCalledTimes(1);

    // 2. HTTP 502 daemon_outcome_unknown MUST throw and NEVER fall back!
    apiFetchMock.mockReset();
    apiFetchMock.mockRejectedValueOnce(new ApiError(502, JSON.stringify({ ok: false, status: 'failed', errorCode: 'daemon_outcome_unknown' })));
    await expect(
      runManualCompactionViaServer('project', 'example/app', { serverId: 'srv1' }),
    ).rejects.toMatchObject({ errorCode: 'daemon_outcome_unknown' });
    expect(apiFetchMock).toHaveBeenCalledTimes(1);

    // 3. Confirmed 409 daemon_offline falls back AND loops continuation batch #2 for 201 pairs (402 -> 201)!
    let pool: ImportantMemoryRecord[] = [];
    for (let i = 0; i < 201; i += 1) {
      pool.push(makeItem({ id: `wa_${i}`, title: `Dup ${i}`, content: `V ${i}`, tier: 'on_demand', updatedAt: 1_000 }));
      pool.push(makeItem({ id: `wb_${i}`, title: `Dup ${i}`, content: `V ${i}`, tier: 'on_demand', updatedAt: 1_000 }));
    }
    let rev = 1;
    let commits = 0;
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.includes('/compaction/run?')) {
        throw new ApiError(409, JSON.stringify({ ok: false, errorCode: 'daemon_offline' }));
      }
      if (url.includes('/compaction/acquire-lease')) {
        return { leased: true, leaseOwner: 'web', leaseExpiresAt: Date.now() + 90_000, baseRevision: rev, items: pool, combinedAlwaysTokens: 0 };
      }
      if (url.includes('/compaction/commit')) {
        commits += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        const archivedSet = new Set<string>();
        const created: ImportantMemoryRecord[] = [];
        for (const a of body.actions as Array<{ type: string; sourceIds: string[]; result?: { title: string; content: string } }>) {
          if (a.type === 'merge') {
            a.sourceIds.forEach((id) => archivedSet.add(id));
            created.push(makeItem({ id: `wm_${commits}_${created.length}`, title: a.result!.title, content: a.result!.content, tier: 'on_demand' }));
          }
        }
        pool = [...pool.filter((r) => !archivedSet.has(r.id)), ...created];
        rev += 1;
        return { ok: true, newRevision: rev, run: { id: `wr_${commits}`, tokensBefore: 1000, tokensAfter: 500 }, demotedIds: [] };
      }
      return { ok: true };
    });

    const summary = await runManualCompactionViaServer('project', 'example/app', { serverId: 'srv1' });
    expect(summary.status).toBe('committed');
    expect(commits).toBe(2);
    expect(summary.mergedCount).toBe(201);
    expect(pool).toHaveLength(201);

    // 4. All-keep lease within guaranteed 4,000 floor despite 30,000 identity MUST skip_no_change,
    // while poolAlwaysTokens > 4,000 MUST commit so server auto-demotes unlocked overflow.
    const singleItem = [makeItem({ id: 'floor_1', title: 'Floor', content: 'Value', tier: 'always', updatedAt: 1_000 })];
    let floorCommits = 0;
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/compaction/run?')) {
        throw new ApiError(409, JSON.stringify({ ok: false, errorCode: 'daemon_offline' }));
      }
      if (url.includes('/compaction/acquire-lease')) {
        return { leased: true, leaseOwner: 'web', leaseExpiresAt: Date.now() + 90_000, baseRevision: 10, items: singleItem, identityTokens: 30_000, poolAlwaysTokens: 3_500, combinedAlwaysTokens: 33_500 };
      }
      if (url.includes('/compaction/commit')) {
        floorCommits += 1;
        return { ok: true, newRevision: 11, run: { id: 'wr_floor', tokensBefore: 100, tokensAfter: 100 }, demotedIds: [] };
      }
      return { ok: true };
    });
    const skippedRes = await runManualCompactionViaServer('project', 'example/app', { serverId: 'srv1' });
    expect(skippedRes.status).toBe('skipped_no_change');
    expect(floorCommits).toBe(0);

    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/compaction/run?')) {
        throw new ApiError(409, JSON.stringify({ ok: false, errorCode: 'daemon_offline' }));
      }
      if (url.includes('/compaction/acquire-lease')) {
        return { leased: true, leaseOwner: 'web', leaseExpiresAt: Date.now() + 90_000, baseRevision: 10, items: singleItem, identityTokens: 30_000, poolAlwaysTokens: 4_500, combinedAlwaysTokens: 34_500 };
      }
      if (url.includes('/compaction/commit')) {
        floorCommits += 1;
        return { ok: true, newRevision: 11, run: { id: 'wr_over', tokensBefore: 4500, tokensAfter: 0 }, demotedIds: ['floor_1'] };
      }
      return { ok: true };
    });
    const overRes = await runManualCompactionViaServer('project', 'example/app', { serverId: 'srv1' });
    expect(overRes.status).toBe('committed');
    expect(floorCommits).toBe(1);
  });
});
