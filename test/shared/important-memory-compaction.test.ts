import { describe, expect, it } from 'vitest';
import { IMPORTANT_MEMORY_MAX_CONTENT_CHARS, type ImportantMemoryRecord } from '../../shared/important-memory.js';
import {
  applyLegacyPreferencesCleanupToIdentity,
  buildDeterministicCompactionPlan,
  buildLegacyPreferencesCleanupPreview,
  capCompactionMutatingActions,
  enforceUserLockedImmunity,
  extractProtectedEntities,
  isSemanticPreservingCompaction,
  sanitizeUnsafeCompactionActions,
  scoreAuthorityRecency,
  validateCompactionCommit,
  validateCompactionFullCoverage,
  validateEntityPreservation,
} from '../../shared/important-memory-compaction.js';

function makeMem(overrides: Partial<ImportantMemoryRecord> & { id: string }): ImportantMemoryRecord {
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

describe('shared important-memory compaction guardrails', () => {
  it('extracts and strictly preserves typed entities without accepting substring mutations or truncation', () => {
    const src = [
      makeMem({
        id: 'm1',
        title: 'Staging endpoints',
        content: 'Host 198.51.100.10:2222 and port 9, URL https://example.test/Api/v2, path /srv/api, win C:\\Example\\app.exe',
      }),
      makeMem({
        id: 'm2',
        title: 'Refs',
        content: 'Release v1.2.3, doc cdoc_sample123, task tsk_sample456, node 1000000001, retry 3 times, limit 1,500ms, quota 16, ratio 85%.',
      }),
    ];
    const entities = extractProtectedEntities(src.map((s) => `${s.title} ${s.content}`).join('\n'));
    expect(entities).toEqual(expect.arrayContaining([
      'ip:198.51.100.10',
      'port:2222',
      'port:9',
      'url:https://example.test/Api/v2',
      'path:/srv/api',
      'path:C:\\Example\\app.exe',
      'ver:1.2.3',
      'id:cdoc_sample123',
      'id:tsk_sample456',
      'id:1000000001',
      'num:3',
      'num:1500ms',
      'num:16',
      'num:85%',
    ]));

    // Exact match passes.
    expect(validateEntityPreservation(src, {
      title: 'Staging endpoints & refs',
      content: '198.51.100.10:2222 port 9 https://example.test/Api/v2 /srv/api C:\\Example\\app.exe v1.2.3 cdoc_sample123 tsk_sample456 1000000001 3 1500ms 16 85%',
    }, 'merge').ok).toBe(true);

    // Every previously-bypassed mutation MUST now fail strictly:
    const badCases = [
      // IP last octet 10 -> 100
      ['ip mutation', '198.51.100.100:2222 port 9 https://example.test/Api/v2 /srv/api C:\\Example\\app.exe v1.2.3 cdoc_sample123 tsk_sample456 1000000001 3 1500ms 16 85%'],
      // Semver 1.2.3 -> 1.2.30
      ['semver mutation', '198.51.100.10:2222 port 9 https://example.test/Api/v2 /srv/api C:\\Example\\app.exe v1.2.30 cdoc_sample123 tsk_sample456 1000000001 3 1500ms 16 85%'],
      // Path /srv/api -> /srv/api2
      ['path mutation', '198.51.100.10:2222 port 9 https://example.test/Api/v2 /srv/api2 C:\\Example\\app.exe v1.2.3 cdoc_sample123 tsk_sample456 1000000001 3 1500ms 16 85%'],
      // Number 16 -> 160
      ['number mutation', '198.51.100.10:2222 port 9 https://example.test/Api/v2 /srv/api C:\\Example\\app.exe v1.2.3 cdoc_sample123 tsk_sample456 1000000001 3 1500ms 160 85%'],
      // Canonical ID suffix added
      ['id mutation', '198.51.100.10:2222 port 9 https://example.test/Api/v2 /srv/api C:\\Example\\app.exe v1.2.3 cdoc_sample123_x tsk_sample456 1000000001 3 1500ms 16 85%'],
      // URL path case flip (/Api -> /api)
      ['url path case', '198.51.100.10:2222 port 9 https://example.test/api/v2 /srv/api C:\\Example\\app.exe v1.2.3 cdoc_sample123 tsk_sample456 1000000001 3 1500ms 16 85%'],
      // Deleted single digit 3
      ['single digit drop', '198.51.100.10:2222 port 9 https://example.test/Api/v2 /srv/api C:\\Example\\app.exe v1.2.3 cdoc_sample123 tsk_sample456 1000000001 1500ms 16 85%'],
      // Deleted single-digit port 9
      ['single digit port drop', '198.51.100.10:2222 https://example.test/Api/v2 /srv/api C:\\Example\\app.exe v1.2.3 cdoc_sample123 tsk_sample456 1000000001 3 1500ms 16 85%'],
    ] as const;

    for (const [label, content] of badCases) {
      expect(validateEntityPreservation(src, { title: 't', content }, 'compress').ok, label).toBe(false);
    }

    // Over-length result (>8000 chars) with entity past char 8000 MUST be rejected before persistence!
    const longContent = `${'a'.repeat(IMPORTANT_MEMORY_MAX_CONTENT_CHARS)} port 9`;
    expect(validateCompactionCommit(
      [makeMem({ id: 'long1', content: 'port 9' })],
      [{ type: 'compress', sourceIds: ['long1'], result: { title: 't', content: longContent }, reason: 'too long' }],
    ).ok).toBe(false);
  });

  it('preserves single-segment Unix, relative, home, Windows spaced paths, IPv6, and signed numbers', () => {
    const src = [
      makeMem({
        id: 'p2',
        title: 'Network and paths',
        content: 'Dir /tmp and ./config.json plus ~/notes, win C:\\Program Files\\Foo, quoted "D:\\My Apps\\Run Tool.exe", ipv6 2001:db8::1 and [fe80::1]:8443, temperature -5 and offset +10%.',
      }),
    ];
    const ents = extractProtectedEntities(`${src[0]!.title}\n${src[0]!.content}`);
    expect(ents).toEqual(expect.arrayContaining([
      'path:/tmp',
      'path:./config.json',
      'path:~/notes',
      'path:C:\\Program Files\\Foo',
      'path:D:\\My Apps\\Run Tool.exe',
      'ipv6:2001:db8::1',
      'ipv6:fe80::1',
      'port:8443',
      'num:-5',
      'num:+10%',
    ]));

    expect(validateEntityPreservation(src, {
      title: 'ok',
      content: '/tmp ./config.json ~/notes C:\\Program Files\\Foo "D:\\My Apps\\Run Tool.exe" 2001:DB8::1 [fe80::1]:8443 -5 +10%',
    }, 'merge').ok).toBe(true);

    const mutations = [
      ['drop /tmp', './config.json ~/notes C:\\Program Files\\Foo "D:\\My Apps\\Run Tool.exe" 2001:db8::1 [fe80::1]:8443 -5 +10%'],
      ['drop ./config.json', '/tmp ~/notes C:\\Program Files\\Foo "D:\\My Apps\\Run Tool.exe" 2001:db8::1 [fe80::1]:8443 -5 +10%'],
      ['win Foo->Bar', '/tmp ./config.json ~/notes C:\\Program Files\\Bar "D:\\My Apps\\Run Tool.exe" 2001:db8::1 [fe80::1]:8443 -5 +10%'],
      ['ipv6 db8->db9', '/tmp ./config.json ~/notes C:\\Program Files\\Foo "D:\\My Apps\\Run Tool.exe" 2001:db9::1 [fe80::1]:8443 -5 +10%'],
      ['signed -5->5', '/tmp ./config.json ~/notes C:\\Program Files\\Foo "D:\\My Apps\\Run Tool.exe" 2001:db8::1 [fe80::1]:8443 5 +10%'],
      ['signed +10%->10%', '/tmp ./config.json ~/notes C:\\Program Files\\Foo "D:\\My Apps\\Run Tool.exe" 2001:db8::1 [fe80::1]:8443 -5 10%'],
    ] as const;
    for (const [label, content] of mutations) {
      expect(validateEntityPreservation(src, { title: 'bad', content }, 'compress').ok, label).toBe(false);
    }
  });

  it('preserves Chinese/Unicode paths, full-width delimiters, quoted Unix paths with spaces, and IPv6 URLs', () => {
    const src = [
      makeMem({
        id: 'p3',
        title: 'Unicode paths & IPv6 URL',
        content: '文件路径：/srv/data，目录 /项目/测试，配置 "/Users/Dev/Project New/file.txt"，地址 https://[2001:db8::1]/a',
      }),
    ];
    const ents = extractProtectedEntities(src[0]!.content);
    expect(ents).toEqual(expect.arrayContaining([
      'path:/srv/data',
      'path:/项目/测试',
      'path:/Users/Dev/Project New/file.txt',
      'url:https://[2001:db8::1]/a',
    ]));
    expect(validateEntityPreservation(src, {
      title: 'ok',
      content: '文件路径：/srv/data /项目/测试 "/Users/Dev/Project New/file.txt" https://[2001:db8::1]/a',
    }, 'compress').ok).toBe(true);

    const bad = [
      ['full-width /srv/data -> /srv/x', '文件路径：/srv/x /项目/测试 "/Users/Dev/Project New/file.txt" https://[2001:db8::1]/a'],
      ['unicode /项目/测试 -> /项目/脚本', '文件路径：/srv/data /项目/脚本 "/Users/Dev/Project New/file.txt" https://[2001:db8::1]/a'],
      ['quoted space path altered', '文件路径：/srv/data /项目/测试 "/Users/Dev/Project Other/file.txt" https://[2001:db8::1]/a'],
      ['ipv6 url path /a -> /b', '文件路径：/srv/data /项目/测试 "/Users/Dev/Project New/file.txt" https://[2001:db8::1]/b'],
    ] as const;
    for (const [label, content] of bad) {
      expect(validateEntityPreservation(src, { title: 'bad', content }, 'compress').ok, label).toBe(false);
    }
  });

  it('never auto-supersedes distinct topicKey targets by lexical similarity and runs 600 Chinese rows in O(N)', () => {
    const t1 = makeMem({
      id: 't11',
      title: 'Nightly backup target 11',
      content: 'Nightly backup target endpoint 192.0.2.11 port 2222',
      topicKey: 'target11',
      authority: 'agent_inferred',
      updatedAt: 1_000,
    });
    const t2 = makeMem({
      id: 't12',
      title: 'Nightly backup target 12',
      content: 'Nightly backup target endpoint 192.0.2.12 port 2222',
      topicKey: 'target12',
      authority: 'agent_inferred',
      updatedAt: 10_000_000,
    });
    const pairPlan = buildDeterministicCompactionPlan([t1, t2]);
    expect(pairPlan.some((a) => a.type === 'supersede' || a.type === 'merge')).toBe(false);
    expect(pairPlan.find((a) => a.type === 'keep')?.sourceIds.sort()).toEqual(['t11', 't12']);

    // 600 distinct short Chinese records must plan in linear time (never multi-second O(N^2) block).
    const rows = Array.from({ length: 600 }, (_, i) => makeMem({
      id: `zh_${i}`,
      title: `规范条目编号_${i}`,
      content: `这是第 ${i} 条彼此独立的项目配置与业务约定记录，端口 ${2000 + i}。`,
    }));
    const start = Date.now();
    const bigPlan = buildDeterministicCompactionPlan(rows);
    const elapsedMs = Date.now() - start;
    expect(bigPlan).toHaveLength(1);
    expect(bigPlan[0]?.type).toBe('keep');
    expect(elapsedMs).toBeLessThan(200);
  });

  it('caps 201 duplicate pairs (402 items) into a valid 200-action batch with deferred follow-up flag', () => {
    const pairs: ImportantMemoryRecord[] = [];
    for (let i = 0; i < 201; i += 1) {
      pairs.push(makeMem({ id: `a_${i}`, title: `Pair ${i}`, content: `Unique val ${i}` }));
      pairs.push(makeMem({ id: `b_${i}`, title: `Pair ${i}`, content: `Unique val ${i}` }));
    }
    const raw = buildDeterministicCompactionPlan(pairs);
    expect(raw.filter((a) => a.type === 'merge')).toHaveLength(201);
    const capped = capCompactionMutatingActions(pairs.map((p) => p.id), raw, 200);
    expect(capped.hasDeferredMutations).toBe(true);
    expect(capped.actions.filter((a) => a.type === 'merge')).toHaveLength(200);
    expect(validateCompactionFullCoverage(pairs.map((p) => p.id), capped.actions).ok).toBe(true);
  });

  it('enforces full coverage and aggregates >200 keep rows cleanly', () => {
    const omitted = validateCompactionFullCoverage(['m1', 'm2'], [
      { type: 'keep', sourceIds: ['m1'], reason: 'ok' },
    ]);
    expect(omitted.ok).toBe(false);
    expect(omitted.errors.some((e) => e.code === 'missing_coverage')).toBe(true);

    // 202 items: 1 duplicate pair + 200 distinct entries MUST validate cleanly with aggregated keep!
    const items = [
      makeMem({ id: 'dup1', title: 'Rule', content: 'Keep clean' }),
      makeMem({ id: 'dup2', title: 'Rule', content: 'Keep clean' }),
      ...Array.from({ length: 200 }, (_, i) => makeMem({ id: `u_${i}`, title: `Unique ${i}`, content: `Body ${i}` })),
    ];
    const plan = buildDeterministicCompactionPlan(items);
    expect(plan.filter((a) => a.type === 'merge')).toHaveLength(1);
    expect(plan.filter((a) => a.type === 'keep')).toHaveLength(1);
    expect(validateCompactionFullCoverage(items.map((i) => i.id), plan).ok).toBe(true);
  });

  it('enforces user-locked immunity, authority x recency, pending-conflict lock, and expiresAt preservation', () => {
    const locked1 = makeMem({ id: 'l1', locked: true, authority: 'user_locked', content: 'Rule A' });
    const locked2 = makeMem({ id: 'l2', locked: true, authority: 'user_locked', content: 'Rule B' });
    const explicit1 = makeMem({ id: 'e1', authority: 'user_explicit', content: 'Use region A', updatedAt: 100 });
    const explicit2 = makeMem({ id: 'e2', authority: 'user_explicit', content: 'Use region B', updatedAt: 200 });
    const inferred = makeMem({ id: 'i1', authority: 'agent_inferred', content: 'Maybe B', updatedAt: 999_999 });
    const conflicted = makeMem({ id: 'c1', conflictGroupId: 'cg_open', content: 'Open A' });
    const exp1 = makeMem({ id: 'x1', content: 'Temp', expiresAt: 50_000 });
    const exp2 = makeMem({ id: 'x2', content: 'Temp', expiresAt: null });

    // Dual user_explicit supersede MUST be rejected by validateCompactionCommit and downgraded to flag_conflict by sanitizer.
    expect(validateCompactionCommit([explicit1, explicit2], [{
      type: 'supersede',
      sourceIds: ['e1', 'e2'],
      winnerId: 'e2',
      reason: 'model pick',
    }]).ok).toBe(false);
    expect(sanitizeUnsafeCompactionActions([explicit1, explicit2], [{
      type: 'supersede',
      sourceIds: ['e1', 'e2'],
      winnerId: 'e2',
      reason: 'model pick',
    }])[0]?.type).toBe('flag_conflict');

    // Low-authority winner MUST be rejected by validateCompactionCommit and reverted to keep by sanitizer.
    expect(validateCompactionCommit([explicit1, inferred], [{
      type: 'supersede',
      sourceIds: ['e1', 'i1'],
      winnerId: 'i1',
      reason: 'reversed',
    }]).ok).toBe(false);
    expect(sanitizeUnsafeCompactionActions([explicit1, inferred], [{
      type: 'supersede',
      sourceIds: ['e1', 'i1'],
      winnerId: 'i1',
      reason: 'reversed',
    }])[0]?.type).toBe('keep');

    // Existing pending conflict row may ONLY be kept.
    expect(validateCompactionCommit([conflicted, inferred], [{
      type: 'supersede',
      sourceIds: ['c1', 'i1'],
      winnerId: 'c1',
      reason: 'touch conflict',
    }]).ok).toBe(false);
    expect(sanitizeUnsafeCompactionActions([conflicted, inferred], [{
      type: 'merge',
      sourceIds: ['c1', 'i1'],
      result: { title: 't', content: 'Open A Maybe B' },
      reason: 'touch conflict',
    }])[0]?.type).toBe('keep');

    // Dual locked supersede is rejected and sanitized to flag_conflict.
    expect(enforceUserLockedImmunity([locked1, locked2], [{
      type: 'supersede',
      sourceIds: ['l1', 'l2'],
      winnerId: 'l1',
      reason: 'bad',
    }]).ok).toBe(false);
    expect(sanitizeUnsafeCompactionActions([locked1, locked2], [{
      type: 'supersede',
      sourceIds: ['l1', 'l2'],
      winnerId: 'l1',
      reason: 'bad',
    }])[0]?.type).toBe('flag_conflict');

    // Different expiresAt entries MUST NOT merge.
    expect(validateCompactionCommit([exp1, exp2], [{
      type: 'merge',
      sourceIds: ['x1', 'x2'],
      result: { title: 'Temp', content: 'Temp' },
      reason: 'mixed expiry',
    }]).ok).toBe(false);
    expect(buildDeterministicCompactionPlan([exp1, exp2]).some((a) => a.type === 'merge')).toBe(false);
  });

  it('scores 3-tier authority x recency and semantic-preserving checks accurately', () => {
    const t0 = 1_000_000;
    expect(scoreAuthorityRecency(
      makeMem({ id: 'a', locked: true, authority: 'user_locked', updatedAt: t0 }),
      makeMem({ id: 'b', locked: true, authority: 'user_locked', updatedAt: t0 + 99_999 }),
    )).toBe('conflict');
    expect(scoreAuthorityRecency(
      makeMem({ id: 'io', authority: 'agent_inferred', updatedAt: t0 }),
      makeMem({ id: 'in', authority: 'agent_inferred', updatedAt: t0 + 10 * 60_000 }),
    )).toBe('conflict');
    expect(scoreAuthorityRecency(
      makeMem({ id: 'io', authority: 'agent_inferred', updatedAt: t0 }),
      makeMem({ id: 'inew', authority: 'agent_inferred', updatedAt: t0 + 3 * 60 * 60_000 }),
    )).toBe('b_wins');
    expect(isSemanticPreservingCompaction([{ type: 'keep', sourceIds: ['a'], reason: '' }], 1)).toBe(false);
  });

  it('generates unique positional IDs for identical Chinese-only items and preserves unrelated identity blocks', () => {
    const identity = [
      '# Core Rules',
      '- Keep unrelated rule intact.',
      '',
      '<!-- IMCODES_COLLAB_TOPOLOGY_START -->',
      '- example-node (serverId=demo_server_1)',
      '<!-- IMCODES_COLLAB_TOPOLOGY_END -->',
      '',
      '<!-- IMCODES_PROJECT_PREFERENCES_START -->',
      '- 需要用中文',
      '- 需要用中文',
      '- 不要用英文',
      '- 预发验证服务器地址为 198.51.100.10:2222，默认路径 /srv/example/app。',
      '<!-- IMCODES_PROJECT_PREFERENCES_END -->',
    ].join('\n');

    const preview = buildLegacyPreferencesCleanupPreview(identity);
    expect(preview.hasBlock).toBe(true);
    expect(preview.items).toHaveLength(4);
    const ids = new Set(preview.items.map((i) => i.id));
    expect(ids.size).toBe(4);
    expect(preview.items[0]?.disposition).toBe('keep_identity');
    expect(preview.items[1]?.disposition).toBe('discard');
    expect(preview.items[1]?.reasonCode).toBe('duplicate');
    expect(preview.items[2]?.disposition).toBe('keep_identity');
    expect(preview.items[3]?.disposition).toBe('migrate_memory');
    expect(preview.items[3]?.reasonCode).toBe('fact_entity');

    const applied = applyLegacyPreferencesCleanupToIdentity(identity, preview.items);
    expect(applied.content).toContain('Keep unrelated rule intact.');
    expect(applied.content).toContain('IMCODES_COLLAB_TOPOLOGY_START');
    expect(applied.content).not.toContain('IMCODES_PROJECT_PREFERENCES_START');
    expect(applied.content).not.toContain('198.51.100.10:2222');
    expect(applied.keptCount).toBe(2);
    expect(applied.migratedCount).toBe(1);
    expect(applied.discardedCount).toBe(1);
  });
});
