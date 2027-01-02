import { describe, expect, it } from 'vitest';
import {
  IMCODES_COLLAB_TOPOLOGY_END,
  IMCODES_COLLAB_TOPOLOGY_START,
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_USER_MAX_CHARS,
} from '../../shared/session-identity.js';
import {
  PROJECT_PREFERENCES_BLOCK_END,
  PROJECT_PREFERENCES_BLOCK_START,
} from '../../shared/preference-identity-sync.js';
import {
  SESSION_IDENTITY_GUARD_ERROR,
  SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS,
  SESSION_IDENTITY_SET_MODES,
  applySessionIdentityAddRules,
  checkSessionIdentityGuard,
  isSessionIdentityOnlyManagedBlock,
  validateSessionIdentityClearReview,
  validateSessionIdentityReflection,
} from '../../shared/session-identity-guard.js';

describe('session-identity anti-replacement guard', () => {
  it('blocks short replacements (8 / 22 / 150 chars) with no MIN_CHARS blind spot', () => {
    const cases = [
      ['严禁强推分支', '默认使用英文提交'],
      ['Never push force-pushed tags to prod.', 'Always format JSON with 2 spaces.'],
      [
        'Production deploys require staging verification before tagging, database migrations must remain idempotent with rollback notes, and shared secrets never enter logs.',
        'Use Vitest multi-worker mode by default and keep PR descriptions brief with exact test counts.',
      ],
    ];
    for (const [oldText, newText] of cases) {
      const mergeRes = checkSessionIdentityGuard(oldText, newText, SESSION_IDENTITY_SCOPES.USER, {
        source: 'mcp',
        mode: SESSION_IDENTITY_SET_MODES.MERGE,
        currentContentHash: 'hash_abc',
      });
      expect(mergeRes.ok).toBe(false);
      if (!mergeRes.ok) {
        expect(mergeRes.code).toBe(SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED);
        expect(mergeRes.message).toContain('hash_abc');
      }

      const compressRes = checkSessionIdentityGuard(oldText, newText, SESSION_IDENTITY_SCOPES.USER, {
        source: 'mcp',
        mode: SESSION_IDENTITY_SET_MODES.COMPRESS,
        changeSummary: 'condense wording',
        currentContentHash: 'hash_abc',
      });
      expect(compressRes.ok).toBe(false);
      if (!compressRes.ok) {
        expect(compressRes.code).toBe(SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED);
      }
    }
  });

  it('prevents boilerplate stopword false matches (e.g. "禁止")', () => {
    const oldText = [
      '- 禁止将数据库私钥提交到公共仓库',
      '- 禁止在生产容器执行无备份删除',
    ].join('\n');
    const newText = [
      '- 禁止使用制表符缩进配置文件',
      '- 禁止在注释中混用多余空行',
    ].join('\n');

    const res = checkSessionIdentityGuard(oldText, newText, SESSION_IDENTITY_SCOPES.PROJECT, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.COMPRESS,
      changeSummary: 'rewrite rules',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe(SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED);
      expect(res.missingUnitPreviews?.length).toBeGreaterThan(0);
    }
  });

  it('blocks 10-chapter truncation even when 4 long chapters remain', () => {
    const chapters = Array.from({ length: 10 }, (_, idx) => {
      const n = idx + 1;
      const body = idx < 4
        ? `Detailed operational policy for module_${n} covering rollback_${n}, canary_${n}, telemetry_${n}, escalation_${n}, and audit_${n}. `.repeat(12)
        : `Short policy rule for domain_${n} requiring token_${n} verification.`;
      return `## Chapter ${n} Domain${n}\n- ${body}`;
    });
    const oldText = chapters.join('\n\n');
    const newText = chapters.slice(0, 4).join('\n\n');

    const res = checkSessionIdentityGuard(oldText, newText, SESSION_IDENTITY_SCOPES.PROJECT, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.COMPRESS,
      changeSummary: 'keep top 4 chapters',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe(SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED);
      expect(res.metrics.sectionCoverage).toBeLessThan(0.7);
    }
  });

  it('blocks silently dropping 4 rules in merge mode and rejects >30% loss in compress mode', () => {
    const rules = Array.from({ length: 10 }, (_, i) => `- Enforce unique constraint rule_alpha_${i + 1} across service_${i + 1}`);
    const oldText = rules.join('\n');
    const droppedFour = rules.slice(0, 6).join('\n');

    const mergeRes = checkSessionIdentityGuard(oldText, droppedFour, SESSION_IDENTITY_SCOPES.USER, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.MERGE,
    });
    expect(mergeRes.ok).toBe(false);

    const compressRes = checkSessionIdentityGuard(oldText, droppedFour, SESSION_IDENTITY_SCOPES.USER, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.COMPRESS,
      changeSummary: 'remove 4 old rules',
    });
    expect(compressRes.ok).toBe(false);
    if (!compressRes.ok) {
      expect(compressRes.code).toBe(SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED);
      expect(compressRes.message).toMatch(/30%|missing|retry/i);
    }
  });

  it('blocks dropping managed blocks in regular MCP writes', () => {
    const collabBlock = `${IMCODES_COLLAB_TOPOLOGY_START}\n- peer-a | serverId=abc\n${IMCODES_COLLAB_TOPOLOGY_END}`;
    const prefBlock = `${PROJECT_PREFERENCES_BLOCK_START}\n- Always use English comments\n${PROJECT_PREFERENCES_BLOCK_END}`;
    const oldText = `Base project rules for payments.\n\n${collabBlock}\n\n${prefBlock}`;

    const dropCollab = `Base project rules for payments.\n\n${prefBlock}`;
    const res1 = checkSessionIdentityGuard(oldText, dropCollab, SESSION_IDENTITY_SCOPES.PROJECT, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.COMPRESS,
      changeSummary: 'drop topology',
    });
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.code).toBe(SESSION_IDENTITY_GUARD_ERROR.MANAGED_BLOCK_REMOVED);

    const dropPref = `Base project rules for payments.\n\n${collabBlock}`;
    const res2 = checkSessionIdentityGuard(oldText, dropPref, SESSION_IDENTITY_SCOPES.PROJECT, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.MERGE,
    });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.code).toBe(SESSION_IDENTITY_GUARD_ERROR.MANAGED_BLOCK_REMOVED);
  });

  it('allows internal managed-block writers across CRLF/LF changes but blocks outside edits', () => {
    const oldBlock = `${IMCODES_COLLAB_TOPOLOGY_START}\r\n- peer-a\r\n${IMCODES_COLLAB_TOPOLOGY_END}`;
    const newBlock = `${IMCODES_COLLAB_TOPOLOGY_START}\n- peer-a\n- peer-b\n${IMCODES_COLLAB_TOPOLOGY_END}`;
    const oldText = `Line one rule.\r\nLine two rule.\r\n\r\n${oldBlock}`;
    const okNext = `Line one rule.\nLine two rule.\n\n${newBlock}`;

    const allowed = checkSessionIdentityGuard(oldText, okNext, SESSION_IDENTITY_SCOPES.PROJECT, {
      source: 'mcp',
      internalManagedBlock: SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.COLLAB_TOPOLOGY,
    });
    expect(allowed.ok).toBe(true);

    const tamperedNext = `Line one rule modified.\n\n${newBlock}`;
    const blocked = checkSessionIdentityGuard(oldText, tamperedNext, SESSION_IDENTITY_SCOPES.PROJECT, {
      source: 'mcp',
      internalManagedBlock: SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.COLLAB_TOPOLOGY,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe(SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED);
    }

    expect(isSessionIdentityOnlyManagedBlock(
      `${PROJECT_PREFERENCES_BLOCK_START}\n- pref\n${PROJECT_PREFERENCES_BLOCK_END}`,
      SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.PROJECT_PREFERENCES,
    )).toBe(true);
    expect(isSessionIdentityOnlyManagedBlock(
      `User rule\n\n${PROJECT_PREFERENCES_BLOCK_START}\n- pref\n${PROJECT_PREFERENCES_BLOCK_END}`,
      SESSION_IDENTITY_INTERNAL_MANAGED_BLOCKS.PROJECT_PREFERENCES,
    )).toBe(false);
  });

  it('protects Cyrillic, Latin, Japanese, and Korean identities', () => {
    const samples = [
      ['Всегда проверяйте резервные копии базы данных перед миграцией.', 'Используйте табуляцию для конфигов.'],
      ['本番リリース前に必ずステージング環境でスモークテストを実施する。', 'テストファイル名を短くする。'],
      ['운영 배포 전 반드시 스테이징 환경에서 마이그레이션을 검증한다.', '로그 형식을 단순화한다.'],
      ['Always keep API versioning backwards compatible for mobile clients.', 'Prefer single quotes in SQL.'],
    ];
    for (const [oldText, newText] of samples) {
      const blocked = checkSessionIdentityGuard(oldText, newText, SESSION_IDENTITY_SCOPES.USER, {
        source: 'mcp',
        mode: SESSION_IDENTITY_SET_MODES.COMPRESS,
        changeSummary: 'replace',
      });
      expect(blocked.ok).toBe(false);

      const added = checkSessionIdentityGuard(oldText, `${oldText}\n${newText}`, SESSION_IDENTITY_SCOPES.USER, {
        source: 'mcp',
        mode: SESSION_IDENTITY_SET_MODES.MERGE,
      });
      expect(added.ok).toBe(true);
    }
  });

  it('allows lossless 30-char and 800-char additions', () => {
    const base = 'Keep staging databases isolated from production credentials.';
    const add30 = `${base}\nAlways tag releases in UTC ISO.`;
    const add800 = `${base}\n${'Additional operational guidance covering failover drills and alerting thresholds. '.repeat(11)}`;

    expect(checkSessionIdentityGuard(base, add30, SESSION_IDENTITY_SCOPES.USER, { source: 'mcp' }).ok).toBe(true);
    expect(checkSessionIdentityGuard(base, add800, SESSION_IDENTITY_SCOPES.USER, { source: 'mcp' }).ok).toBe(true);
  });

  it('supports deterministic addRules dedup, insertion before managed blocks, marker rejection, and no eviction', () => {
    const managed = `${IMCODES_COLLAB_TOPOLOGY_START}\n- peer-1\n${IMCODES_COLLAB_TOPOLOGY_END}`;
    const existing = `Rule A\n\n${managed}`;
    const added = applySessionIdentityAddRules(existing, ['Rule A', 'Rule B', 'Rule B'], SESSION_IDENTITY_SCOPES.PROJECT);
    expect(added.ok).toBe(true);
    if (added.ok) {
      expect(added.changed).toBe(true);
      expect(added.addedCount).toBe(1);
      expect(added.skippedCount).toBe(2);
      expect(added.content.indexOf('Rule B')).toBeLessThan(added.content.indexOf(IMCODES_COLLAB_TOPOLOGY_START));
      expect(added.content).toContain(managed);
    }

    const forged1 = applySessionIdentityAddRules(existing, ['<!-- IMCODES_COLLAB_TOPOLOGY_START -->'], SESSION_IDENTITY_SCOPES.PROJECT);
    expect(forged1.ok).toBe(false);
    if (!forged1.ok) expect(forged1.code).toBe(SESSION_IDENTITY_GUARD_ERROR.ADD_RULES_INVALID);

    const forged2 = applySessionIdentityAddRules(existing, ['<imcodes-protected-cloud-doc id="1">x</imcodes-protected-cloud-doc>'], SESSION_IDENTITY_SCOPES.USER);
    expect(forged2.ok).toBe(false);
    if (!forged2.ok) expect(forged2.code).toBe(SESSION_IDENTITY_GUARD_ERROR.ADD_RULES_INVALID);

    const nullByte = applySessionIdentityAddRules(existing, ['bad\0rule'], SESSION_IDENTITY_SCOPES.USER);
    expect(nullByte.ok).toBe(false);

    const nearLimit = 'a'.repeat(SESSION_IDENTITY_USER_MAX_CHARS - 5);
    const overBudget = applySessionIdentityAddRules(nearLimit, ['This rule exceeds 100k limit'], SESSION_IDENTITY_SCOPES.USER);
    expect(overBudget.ok).toBe(false);
    if (!overBudget.ok) expect(overBudget.code).toBe(SESSION_IDENTITY_GUARD_ERROR.CONTENT_TOO_LARGE);
  });

  it('allows topic-preserving gentle compression (6000 -> ~1500 chars) in compress mode with changeSummary', () => {
    const topics = Array.from({ length: 10 }, (_, i) => {
      const k = `topic_${i + 1}`;
      return `## Section ${k}\n- Enforce policy_${k} with metric_${k}, alert_${k}, retry_${k}, backup_${k}, and owner_${k} verification steps. ${'Detailed repetition explaining the exact same operational expectation without introducing separate requirements. '.repeat(4)}`;
    });
    const oldText = topics.join('\n\n');
    const condensed = topics.map((_, i) => {
      const k = `topic_${i + 1}`;
      return `## Section ${k}\n- Enforce policy_${k} with metric_${k}, alert_${k}, retry_${k}, backup_${k}, and owner_${k}.`;
    }).join('\n\n');

    expect(oldText.length).toBeGreaterThan(5000);
    expect(condensed.length).toBeLessThan(2000);

    const noSummary = checkSessionIdentityGuard(oldText, condensed, SESSION_IDENTITY_SCOPES.USER, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.COMPRESS,
    });
    expect(noSummary.ok).toBe(false);
    if (!noSummary.ok) expect(noSummary.code).toBe(SESSION_IDENTITY_GUARD_ERROR.CHANGE_SUMMARY_REQUIRED);

    const withSummary = checkSessionIdentityGuard(oldText, condensed, SESSION_IDENTITY_SCOPES.USER, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.COMPRESS,
      changeSummary: 'Deduplicated repetitive prose while keeping all 10 topic rules.',
    });
    expect(withSummary.ok).toBe(true);
  });

  it('blocks strict prefix/suffix truncation even in compress mode and allows web source unconditionally', () => {
    const oldText = Array.from({ length: 20 }, (_, i) => `Rule line ${i + 1} with anchor_${i + 1} and detail_${i + 1}`).join('\n');
    const prefix = oldText.slice(0, Math.floor(oldText.length * 0.8));

    const blockedCompress = checkSessionIdentityGuard(oldText, prefix, SESSION_IDENTITY_SCOPES.USER, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.COMPRESS,
      changeSummary: 'trim bottom',
    });
    expect(blockedCompress.ok).toBe(false);
    if (!blockedCompress.ok) expect(blockedCompress.code).toBe(SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED);

    const webAllowed = checkSessionIdentityGuard(oldText, 'Completely new human text.', SESSION_IDENTITY_SCOPES.USER, {
      source: 'web',
    });
    expect(webAllowed.ok).toBe(true);
  });

  it('provides no force bypass option for MCP writes', () => {
    const oldText = 'Keep billing reconciliation strictly read-only on staging mirrors.';
    const res = checkSessionIdentityGuard(oldText, 'Use dark mode.', SESSION_IDENTITY_SCOPES.USER, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.COMPRESS,
      changeSummary: 'force replace',
      ...({ force: true } as Record<string, unknown>),
    });
    expect(res.ok).toBe(false);
  });

  it('guards session scope identically to user/project while leaving pair scope completely exempt', () => {
    const oldText = 'You are the release engineer responsible for prod rollbacks and canary alerts.';
    const newText = 'Short replacement.';
    const sessionBlocked = checkSessionIdentityGuard(oldText, newText, SESSION_IDENTITY_SCOPES.SESSION, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.MERGE,
    });
    expect(sessionBlocked.ok).toBe(false);
    if (!sessionBlocked.ok) {
      expect(sessionBlocked.code).toBe(SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED);
    }

    const sessionAdded = checkSessionIdentityGuard(
      oldText,
      `${oldText}\nAlways confirm migrations.`,
      SESSION_IDENTITY_SCOPES.SESSION,
      { source: 'mcp', mode: SESSION_IDENTITY_SET_MODES.MERGE },
    );
    expect(sessionAdded.ok).toBe(true);

    const pairExempt = checkSessionIdentityGuard(oldText, newText, SESSION_IDENTITY_SCOPES.PAIR, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.MERGE,
    });
    expect(pairExempt.ok).toBe(true);
  });

  it('rejects filler words in reflection and clear review fields and accepts substantive entries', () => {
    const fillerReflection = validateSessionIdentityReflection({
      changeReason: 'update',
      keptSummary: '修改',
      removedSummary: 'delete',
    });
    expect(fillerReflection.ok).toBe(false);
    if (!fillerReflection.ok) {
      expect(fillerReflection.code).toBe(SESSION_IDENTITY_GUARD_ERROR.REFLECTION_REQUIRED);
    }

    const okReflection = validateSessionIdentityReflection({
      changeReason: 'Consolidating duplicate release rules after CI migration',
      keptSummary: 'Retained all rollback, staging smoke test, and secret hygiene policies',
      removedSummary: 'none',
    });
    expect(okReflection.ok).toBe(true);
    if (okReflection.ok) {
      expect(okReflection.formattedSummary).toContain('Consolidating duplicate release rules');
      expect(okReflection.formattedSummary).toContain('Removed: none');
    }

    const fillerClear = validateSessionIdentityClearReview({
      clearReason: '清空',
      previousContentReview: 'clear',
    });
    expect(fillerClear.ok).toBe(false);
    if (!fillerClear.ok) {
      expect(fillerClear.code).toBe(SESSION_IDENTITY_GUARD_ERROR.CLEAR_CONFIRMATION_REQUIRED);
    }

    const okClear = validateSessionIdentityClearReview({
      clearReason: 'Window is being repurposed from staging triage to docs editing',
      previousContentReview: 'Previously contained legacy staging rollback instructions only',
    });
    expect(okClear.ok).toBe(true);
    if (okClear.ok) {
      expect(okClear.formattedSummary).toContain('Clear reason:');
      expect(okClear.formattedSummary).toContain('Reviewed:');
    }
  });

  it('rejects in-place rule modification as non-lossless and preserves CRLF line endings in addRules', () => {
    const existingRule = 'Allow staging deploy after smoke checks pass.';
    const modifiedInline = 'Allow staging deploy after smoke checks pass unless weekend freeze is active.';
    const inlineCheck = checkSessionIdentityGuard(existingRule, modifiedInline, SESSION_IDENTITY_SCOPES.USER, {
      source: 'mcp',
      mode: SESSION_IDENTITY_SET_MODES.MERGE,
      requireReflection: true,
    });
    expect(inlineCheck.ok).toBe(false);
    if (!inlineCheck.ok) {
      expect(inlineCheck.code).toBe(SESSION_IDENTITY_GUARD_ERROR.REFLECTION_REQUIRED);
      expect(inlineCheck.metrics.isLosslessAddOrExactDedup).toBe(false);
    }

    const crlfDoc = `Rule One\r\nRule Two\r\n\r\n${IMCODES_COLLAB_TOPOLOGY_START}\r\n- node-a\r\n${IMCODES_COLLAB_TOPOLOGY_END}`;
    const added = applySessionIdentityAddRules(crlfDoc, ['Rule Three'], SESSION_IDENTITY_SCOPES.PROJECT);
    expect(added.ok).toBe(true);
    if (added.ok) {
      expect(added.content).toContain('Rule One\r\nRule Two\r\nRule Three\r\n\r\n');
      expect(added.content).toContain(`${IMCODES_COLLAB_TOPOLOGY_START}\r\n- node-a\r\n${IMCODES_COLLAB_TOPOLOGY_END}`);
    }
    const unchanged = applySessionIdentityAddRules(crlfDoc, ['Rule Two'], SESSION_IDENTITY_SCOPES.PROJECT);
    expect(unchanged.ok).toBe(true);
    if (unchanged.ok) {
      expect(unchanged.changed).toBe(false);
      expect(unchanged.content).toBe(crlfDoc);
    }
  });
});
