import { describe, expect, it } from 'vitest';
import {
  COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS,
  IMPORTANT_MEMORY_ALWAYS_FLOOR_TOKENS,
  IMPORTANT_MEMORY_COMBINED_HARD_TOKENS,
  IMPORTANT_MEMORY_SCOPE_TYPES,
  IMPORTANT_MEMORY_STATUSES,
  IMPORTANT_MEMORY_TIERS,
  computeEffectiveAlwaysBudget,
  computeLexicalSimilarity,
  exportImportantMemoriesMarkdown,
  hasRenderableImportantMemoryReceiptPayload,
  isAlwaysMemoryPoolOverBudget,
  renderImportantMemoriesBlock,
  renderMemoryDeltaBlock,
  resolvePoolAlwaysTokens,
  selectEffectiveAlwaysMemories,
  type ImportantMemoryRecord,
} from '../../shared/important-memory.js';

function makeMemory(overrides: Partial<ImportantMemoryRecord> & { id: string }): ImportantMemoryRecord {
  return {
    userId: 'u1',
    scopeType: IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT,
    scopeId: 'repo/app',
    title: `Title ${overrides.id}`,
    content: 'Some durable content here.',
    category: 'rule',
    topicKey: null,
    tier: IMPORTANT_MEMORY_TIERS.ALWAYS,
    status: IMPORTANT_MEMORY_STATUSES.ACTIVE,
    locked: false,
    authority: 'agent_inferred',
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

describe('shared/important-memory', () => {
  it('computes dynamic always-pool budget with 25k ceiling and guaranteed 4k independent floor', () => {
    expect(COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS).toBe(25_000);
    expect(IMPORTANT_MEMORY_ALWAYS_FLOOR_TOKENS).toBe(4_000);
    expect(computeEffectiveAlwaysBudget(0)).toBe(IMPORTANT_MEMORY_COMBINED_HARD_TOKENS);
    expect(computeEffectiveAlwaysBudget(14_000)).toBe(7_500);
    expect(computeEffectiveAlwaysBudget(19_000)).toBe(6_000);
    expect(computeEffectiveAlwaysBudget(23_000)).toBe(4_000);
    expect(computeEffectiveAlwaysBudget(25_000)).toBe(4_000);
    expect(computeEffectiveAlwaysBudget(30_000)).toBe(4_000);
    expect(computeEffectiveAlwaysBudget(-100)).toBe(7_500);
    expect(computeEffectiveAlwaysBudget(Number.NaN)).toBe(7_500);
    expect(computeEffectiveAlwaysBudget(Number.POSITIVE_INFINITY)).toBe(7_500);

    // Explicit poolAlwaysTokens takes precedence; older servers without it fall back to combined - identity.
    expect(resolvePoolAlwaysTokens({ poolAlwaysTokens: 923, identityTokens: 14_039, combinedAlwaysTokens: 14_962 })).toBe(923);
    expect(resolvePoolAlwaysTokens({ identityTokens: 14_039, combinedAlwaysTokens: 14_962 })).toBe(923);
    expect(resolvePoolAlwaysTokens({ combinedAlwaysTokens: 5_700 })).toBe(5_700);
    expect(resolvePoolAlwaysTokens({ poolAlwaysTokens: -10 })).toBe(0);
    expect(isAlwaysMemoryPoolOverBudget({ poolAlwaysTokens: 3_900, identityTokens: 30_000 })).toBe(false);
    expect(isAlwaysMemoryPoolOverBudget({ poolAlwaysTokens: 4_100, identityTokens: 30_000 })).toBe(true);
    expect(isAlwaysMemoryPoolOverBudget({ poolAlwaysTokens: 6_500, identityTokens: 19_000 })).toBe(true);
    expect(isAlwaysMemoryPoolOverBudget({ poolAlwaysTokens: 6_000, identityTokens: 19_000 })).toBe(false);
  });

  it('enforces project > sub-org > parent-org > user precedence and excludes user scope in shared sessions', () => {
    const now = 10_000;
    const records: ImportantMemoryRecord[] = [
      makeMemory({ id: 'u-priv', scopeType: 'user', scopeId: '', topicKey: 'region', content: 'us-east' }),
      makeMemory({ id: 'org-root', scopeType: 'org_unit', scopeId: 'ou-root', topicKey: 'region', content: 'eu-west' }),
      makeMemory({ id: 'org-sub', scopeType: 'org_unit', scopeId: 'ou-sub', topicKey: 'region', content: 'ap-east' }),
      makeMemory({ id: 'proj', scopeType: 'project', scopeId: 'repo/app', topicKey: 'region', content: 'cn-hz' }),
      makeMemory({ id: 'u-only', scopeType: 'user', scopeId: '', topicKey: 'tone', content: 'concise' }),
    ];

    const normal = selectEffectiveAlwaysMemories(records, {
      orgUnitAncestorIds: ['ou-root', 'ou-sub'],
      projectKey: 'repo/app',
      identityTokens: 500,
      now,
    });
    expect(normal.effectiveAlways.map((m) => m.id)).toEqual(expect.arrayContaining(['proj', 'u-only']));
    expect(normal.overriddenIds).toEqual(expect.arrayContaining(['u-priv', 'org-root', 'org-sub']));

    const shared = selectEffectiveAlwaysMemories(records, {
      orgUnitAncestorIds: ['ou-root', 'ou-sub'],
      projectKey: 'repo/app',
      sharedSession: true,
      now,
    });
    expect(shared.effectiveAlways.map((m) => m.id)).toEqual(['proj']);
    expect(shared.effectiveOnDemand.some((m) => m.scopeType === 'user')).toBe(false);
  });

  it('auto-demotes expired always items and keeps locked items exempt from overflow demotion', () => {
    const now = 50_000;
    const bigUnlocked = 'x'.repeat(20_000); // ~5000 tokens > 4000 guaranteed floor
    const records: ImportantMemoryRecord[] = [
      makeMemory({ id: 'expired', expiresAt: now - 1, tier: 'always' }),
      makeMemory({ id: 'locked-1', locked: true, content: 'Always keep me even under heavy budget pressure.' }),
      makeMemory({ id: 'unlocked-big', locked: false, content: bigUnlocked }),
    ];
    const result = selectEffectiveAlwaysMemories(records, {
      projectKey: 'repo/app',
      identityTokens: 25_000,
      now,
    });
    expect(result.budgetTokens).toBe(IMPORTANT_MEMORY_ALWAYS_FLOOR_TOKENS);
    expect(result.expiredIds).toEqual(['expired']);
    expect(result.effectiveAlways.map((m) => m.id)).toContain('locked-1');
    expect(result.demotedIds).toContain('unlocked-big');
    expect(result.effectiveOnDemand.map((m) => m.id)).toEqual(expect.arrayContaining(['expired', 'unlocked-big']));
  });

  it('renders prefix, delta, markdown export, lexical similarity, and validates receipt payloads', () => {
    const item = makeMemory({ id: 'm1', title: 'Deploy Region', content: 'Always use Hangzhou', locked: true });
    const block = renderImportantMemoriesBlock([item]);
    expect(block).toContain('<important-memories>');
    expect(block).toContain('locked="true"');
    expect(block).toContain('Deploy Region');

    const delta = renderMemoryDeltaBlock([
      { id: 'm1', change: 'updated', scopeType: 'project', scopeId: 'repo/app', tier: 'always', title: 'Deploy Region', content: 'Updated' },
      { id: 'm2', change: 'removed', scopeType: 'project', scopeId: 'repo/app', tier: 'on_demand', title: 'Old' },
    ]);
    expect(delta).toContain('<memory-delta>');
    expect(delta).toContain('removed [project:repo/app] Old');

    expect(computeLexicalSimilarity('部署区域杭州', '部署区域北京')).toBeGreaterThan(0.2);
    expect(exportImportantMemoriesMarkdown([item])).toContain('**Deploy Region**');

    expect(hasRenderableImportantMemoryReceiptPayload({
      memoryId: 'm1',
      operation: 'save',
      scopeType: 'project',
      scopeId: 'repo/app',
      title: 'Deploy Region',
    })).toBe(true);
    expect(hasRenderableImportantMemoryReceiptPayload({
      memoryId: '',
      operation: 'save',
      scopeType: 'project',
      title: 'No ID',
    })).toBe(false);
    expect(hasRenderableImportantMemoryReceiptPayload({
      memoryId: 'm1',
      operation: 'invalid',
      scopeType: 'project',
      title: 'Bad Op',
    })).toBe(false);
  });
});
