import { describe, it, expect } from 'vitest';
import {
  decodeSanitizedProjectSlug,
  formatReadableSessionDisplayName,
  isRawSessionNameToken,
  sanitizeProjectName,
} from '../../shared/sanitize-project-name.js';

describe('sanitizeProjectName', () => {
  it('passes through simple ASCII names', () => {
    expect(sanitizeProjectName('myproject')).toBe('myproject');
    expect(sanitizeProjectName('MyProject')).toBe('myproject');
    expect(sanitizeProjectName('my_project')).toBe('my_project');
    expect(sanitizeProjectName('v1.0')).toBe('v1_0');
    expect(sanitizeProjectName('abc123def')).toBe('abc123def');
  });

  it('normalizes common ASCII separators', () => {
    expect(sanitizeProjectName('im.codes')).toBe('im_codes');
    expect(sanitizeProjectName('my-project')).toBe('my_project');
    expect(sanitizeProjectName('my project')).toBe('my_project');
    expect(sanitizeProjectName('a---...999b')).toBe('a_999b');
  });

  it('produces deterministic slugs for non-ASCII project names', () => {
    expect(sanitizeProjectName('测试')).toBe('u6d4b_u8bd5');
    expect(sanitizeProjectName('我的项目')).toBe('u6211_u7684_u9879_u76ee');
    expect(sanitizeProjectName('日本語テスト')).toBe('u65e5_u672c_u8a9e_u30c6_u30b9_u30c8');
    expect(sanitizeProjectName('测试')).toBe(sanitizeProjectName('测试'));
  });

  it('handles mixed ASCII and non-ASCII deterministically', () => {
    expect(sanitizeProjectName('my测试project')).toBe('my_u6d4b_u8bd5_project');
    expect(sanitizeProjectName('café')).toBe('cafe');
    expect(sanitizeProjectName('über cool')).toBe('uber_cool');
  });

  it('trims leading and trailing separators', () => {
    expect(sanitizeProjectName('_test_')).toBe('test');
    expect(sanitizeProjectName('-test-')).toBe('test');
    expect(sanitizeProjectName('123test456')).toBe('123test456');
  });

  it('returns a stable fallback for empty input', () => {
    expect(sanitizeProjectName('   ')).toBe('proj');
  });

  it('produces tmux-safe output using only lowercase letters, digits, and underscores', () => {
    const names = ['测试', '我的项目', 'café', 'über cool', '日本語テスト', 'im.codes', 'abc123'];
    for (const name of names) {
      const slug = sanitizeProjectName(name);
      expect(slug).toMatch(/^[a-z0-9_]+$/);
    }
  });
});

describe('decodeSanitizedProjectSlug', () => {
  it('decodes Unicode-escaped CJK slugs back into readable names', () => {
    expect(decodeSanitizedProjectSlug('u8463_u4e8b_u957f_u529e_u516c_u5ba4')).toBe('董事长办公室');
    expect(decodeSanitizedProjectSlug(sanitizeProjectName('测试'))).toBe('测试');
    expect(decodeSanitizedProjectSlug(sanitizeProjectName('我的项目'))).toBe('我的项目');
    expect(decodeSanitizedProjectSlug(sanitizeProjectName('日本語テスト'))).toBe('日本語テスト');
    expect(decodeSanitizedProjectSlug(sanitizeProjectName('IM.codes 董事长办公室'))).toBe('im_codes 董事长办公室');
    expect(decodeSanitizedProjectSlug('u8463_u4e8b_v2')).toBe('董事 v2');
  });

  it('leaves normal ASCII slugs containing u or hex digits completely untouched', () => {
    for (const slug of ['cd', 'my_app', 'u1_test', 'u20', 'u41', 'u7f', 'u8a', 'u2603', 'ubuntu', 'user_2', 'ud800', 'u110000']) {
      expect(decodeSanitizedProjectSlug(slug)).toBe(slug);
    }
  });
});

import {
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_TARGET_KINDS,
  buildQuickCollabDefaultName,
  buildQuickCollabGroupRosterPreamble,
  buildQuickCollabInboundText,
  formatQuickCollabAliasDisplayName,
  formatQuickCollabSessionDisplayName,
  resolveQuickCollabMainSessionDisplayName,
} from '../../shared/quick-collab-agents.js';

describe('formatReadableSessionDisplayName', () => {
  it('prefers explicit readable label, decodes Chinese main slugs, and hides raw deck_sub_* IDs', () => {
    expect(isRawSessionNameToken('deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain')).toBe(true);
    expect(isRawSessionNameToken('deck_sub_1u4a5s6e')).toBe(true);
    expect(isRawSessionNameToken('董事长办公室')).toBe(false);
    expect(isRawSessionNameToken('Ag6')).toBe(false);

    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
      label: '董事长办公室',
    })).toBe('董事长办公室');

    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
      label: 'deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
    })).toBe('董事长办公室');

    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
    })).toBe('董事长办公室');

    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_sub_1u4a5s6e',
      label: 'Ag6',
      subFallbackLabel: '子会话',
    })).toBe('Ag6');

    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_sub_1u4a5s6e',
      projectName: 'codedeck',
      subFallbackLabel: '子会话',
    })).toBe('子会话');

    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_cd_brain',
      projectName: 'unknown-project',
    })).toBe('cd');
  });

  it('decodes legacy bare slugs, server-generated composite aliases, and over-length (>128 char) keys', () => {
    // Legacy bare slug emitted by baseline From line
    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
      label: 'u8463_u4e8b_u957f_u529e_u516c_u5ba4',
    })).toBe('董事长办公室');

    // Pure orphan multi-token encoded CJK slug
    expect(formatQuickCollabSessionDisplayName(
      'u8463_u4e8b_u957f_u529e_u516c_u5ba4',
      'u8463_u4e8b_u957f_u529e_u516c_u5ba4',
    )).toBe('董事长办公室');

    // Server-generated composite aliases from buildQuickCollabDefaultName
    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
      label: 'host:deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
      subFallbackLabel: '子会话',
    })).toBe('host:董事长办公室');

    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_sub_abc123',
      label: 'host:deck_sub_abc123:abc123',
      subFallbackLabel: '子会话',
    })).toBe('host:子会话');

    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_sub_abc123',
      label: 'srv_dead:deck_sub_abc123:abc123',
      serverId: 'srv_dead',
      subFallbackLabel: '子会话',
    })).toBe('子会话');

    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
      label: 'host:deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain:Coder',
    })).toBe('host:董事长办公室:Coder');

    // Custom user label with colon must remain intact
    expect(formatReadableSessionDisplayName({
      sessionName: 'deck_cd_brain',
      label: 'My Team: Notes',
    })).toBe('My Team: Notes');

    // Over-length (>128 char) valid delegation key must match `_brain` BEFORE display truncation
    const longCjkProject = '董事长办公室'.repeat(4); // 24 CJK chars -> 143-char slug
    const longSlug = sanitizeProjectName(longCjkProject);
    const longSessionKey = `deck_${longSlug}_brain`;
    expect(longSessionKey.length).toBeGreaterThan(128);
    const formattedLong = formatReadableSessionDisplayName({ sessionName: longSessionKey });
    expect(formattedLong).toBe(longCjkProject);
    expect(formattedLong).not.toContain('deck_');
  });

  it('keeps AI-facing quick-collab wire envelopes byte-identical to baseline raw slug output', () => {
    const rawChineseSlug = 'u8463_u4e8b_u957f_u529e_u516c_u5ba4';
    const rawChineseKey = `deck_${rawChineseSlug}_brain`;
    expect(resolveQuickCollabMainSessionDisplayName(rawChineseKey, rawChineseKey)).toBe(rawChineseSlug);
    expect(formatQuickCollabSessionDisplayName(rawChineseKey, rawChineseKey)).toBe('董事长办公室');

    const inbound = buildQuickCollabInboundText({
      messageId: 'm1',
      correlationId: 'c1',
      originServerId: 'srv-a',
      originServerName: 'host',
      originSessionKey: rawChineseKey,
      originAlias: rawChineseKey,
      hostServerId: 'srv-h',
      hostSessionKey: rawChineseKey,
      hostLabel: rawChineseKey,
      targetServerId: 'srv-b',
      targetSessionKey: 'deck_cd_brain',
      targetKind: 'main',
      targetAlias: 'cd',
      body: 'hello',
      hopCount: 1,
      expiresAt: 2,
      createdAt: 1,
    });
    expect(inbound).toContain(`From: host / ${rawChineseSlug} (serverId=srv-a, session=${rawChineseKey})`);
    expect(inbound).toContain(`Host: @${rawChineseSlug} (serverId=srv-h, session=${rawChineseKey})`);
    expect(inbound).not.toContain('From: host / 董事长办公室');

    const roster = buildQuickCollabGroupRosterPreamble(
      { serverId: 'srv-h', sessionKey: rawChineseKey, alias: rawChineseKey, label: rawChineseKey },
      [],
      { serverId: 'srv-b', sessionKey: 'deck_cd_brain' },
    );
    expect(roster).toContain(`[Host] @${rawChineseSlug}`);
    expect(roster).not.toContain('[Host] @董事长办公室');
  });

  it('handles alias-only composite, truncated MAX_ALIAS_CHARS, and custom-colon inputs via formatQuickCollabAliasDisplayName', () => {
    expect(formatQuickCollabAliasDisplayName('office:deck_cd_brain', { subFallbackLabel: '子会话' })).toBe('office:cd');
    expect(formatQuickCollabAliasDisplayName('office:deck_sub_abc123:abc123', { subFallbackLabel: '子会话' })).toBe('office:子会话');
    expect(formatQuickCollabAliasDisplayName('u8463_u4e8b_u957f_u529e_u516c_u5ba4', { subFallbackLabel: '子会话' })).toBe('董事长办公室');
    expect(formatQuickCollabAliasDisplayName('My Team: Notes', { subFallbackLabel: '子会话' })).toBe('My Team: Notes');
    expect(formatQuickCollabAliasDisplayName('office:deck_notes', { subFallbackLabel: '子会话' })).toBe('office:deck_notes');

    const longProject = '董事长办公室技术与工具对接部';
    const longSessionKey = `deck_${sanitizeProjectName(longProject)}_brain`;
    const truncatedComposite = buildQuickCollabDefaultName({
      serverName: 'office',
      serverId: 'srv-office',
      sessionKey: longSessionKey,
      targetKind: QUICK_COLLAB_TARGET_KINDS.MAIN,
    });
    expect([...truncatedComposite].length).toBe(QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS);
    // Without context: omit truncated raw segment without guessing.
    expect(formatQuickCollabAliasDisplayName(truncatedComposite, { subFallbackLabel: '子会话' })).toBe('office');
    // With canonical sessionKey or projectName context: recover readable name.
    expect(formatQuickCollabAliasDisplayName(truncatedComposite, {
      sessionKey: longSessionKey,
      subFallbackLabel: '子会话',
    })).toBe(`office:${longProject}`);
    expect(formatQuickCollabAliasDisplayName(truncatedComposite, {
      projectName: longProject,
      subFallbackLabel: '子会话',
    })).toBe(`office:${longProject}`);

    // Bare truncated deck_* with no server prefix: recover from context or fall back.
    const bareTruncated = buildQuickCollabDefaultName({
      serverName: '',
      serverId: '',
      sessionKey: longSessionKey,
      targetKind: QUICK_COLLAB_TARGET_KINDS.MAIN,
    }).split(':').slice(1).join(':').slice(0, QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS);
    const paddedBareTruncated = `${bareTruncated}${'a'.repeat(Math.max(0, QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS - bareTruncated.length))}`;
    expect([...paddedBareTruncated].length).toBe(QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS);
    expect(formatQuickCollabAliasDisplayName(paddedBareTruncated, { subFallbackLabel: '子会话' })).toBe('子会话');
    expect(formatQuickCollabAliasDisplayName(paddedBareTruncated, {
      projectName: longProject,
      subFallbackLabel: '子会话',
    })).toBe(longProject);
  });
});
