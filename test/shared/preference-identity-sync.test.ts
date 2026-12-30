import { describe, expect, it } from 'vitest';
import {
  PROJECT_PREFERENCES_BLOCK_END,
  PROJECT_PREFERENCES_BLOCK_START,
  consolidatePreferenceList,
  extractPreferenceTopicKey,
  extractProjectPreferencesBlock,
  filterPreferencesAlreadyInIdentity,
  isPreferenceCoveredByText,
  isSyntheticIdentityPreferenceId,
  mergePreferenceIntoList,
  normalizePreferenceTextForCompare,
  removePreferenceFromList,
  syntheticIdentityPreferenceId,
  updatePreferenceInList,
  upsertProjectPreferencesBlock,
} from '../../shared/preference-identity-sync.js';

describe('shared/preference-identity-sync (project-scoped)', () => {
  it('preserves manual project identity and IMCODES_COLLAB_TOPOLOGY block verbatim across add, update, and removal', () => {
    const manual = [
      '# Project Conventions',
      '',
      '<!-- IMCODES_COLLAB_TOPOLOGY_START -->',
      '## Cross-Machine Collaboration Topology',
      '- server (`serverId=srv-1`) | brain: `deck_cd_brain`',
      '<!-- IMCODES_COLLAB_TOPOLOGY_END -->',
      '',
      '```md',
      PROJECT_PREFERENCES_BLOCK_START,
      '- Example inside code fence must not be parsed as live block',
      PROJECT_PREFERENCES_BLOCK_END,
      '```',
      '',
      '- Always run strict typecheck before pushing.',
    ].join('\n');

    const added = upsertProjectPreferencesBlock(manual, ['Build command: npm run build']);
    expect(added.changed).toBe(true);
    expect(added.content.startsWith(manual)).toBe(true);

    const parsed = extractProjectPreferencesBlock(added.content);
    expect(parsed.hasBlock).toBe(true);
    expect(parsed.items).toEqual(['Build command: npm run build']);
    expect(parsed.manualContent).toBe(manual);

    const updated = upsertProjectPreferencesBlock(added.content, ['Build command: pnpm build']);
    expect(updated.content.startsWith(manual)).toBe(true);
    expect(extractProjectPreferencesBlock(updated.content).items).toEqual(['Build command: pnpm build']);

    const removed = upsertProjectPreferencesBlock(updated.content, []);
    expect(removed.content).toBe(manual);
    expect(extractProjectPreferencesBlock(removed.content).hasBlock).toBe(false);
  });

  it('safely falls back when closing marker tag is missing without corrupting project identity', () => {
    const broken = `Project header\n${PROJECT_PREFERENCES_BLOCK_START}\n- orphan line\nImportant rule`;
    const parsed = extractProjectPreferencesBlock(broken);
    expect(parsed.hasBlock).toBe(false);
    expect(parsed.items).toEqual([]);
    expect(parsed.manualContent).toBe(broken);
  });

  it('normalizes fullwidth punctuation, whitespace around punctuation, list prefixes, and deduplicates exact matches', () => {
    expect(normalizePreferenceTextForCompare('- 语言：中文。'))
      .toBe(normalizePreferenceTextForCompare('1.  语言:  中文!'));

    const res1 = mergePreferenceIntoList(['- 语言：中文。'], '语言: 中文');
    expect(res1.deduplicated).toBe(true);
    expect(res1.action).toBe('updated');
    expect(res1.items).toEqual(['语言: 中文']);

    const res2 = mergePreferenceIntoList(['语言: 中文'], '语言: 中文');
    expect(res2.action).toBe('unchanged');
    expect(res2.deduplicated).toBe(true);
  });

  it('merges same-topic prefixes in-place without falsely merging short sentences, negations, URLs, or generic keys', () => {
    expect(extractPreferenceTopicKey('构建命令：npm run build')).toBe('构建命令');
    expect(extractPreferenceTopicKey('**发布分支**：main')).toBe('发布分支');
    expect(extractPreferenceTopicKey('[输出格式] 优先使用表格')).toBe('输出格式');

    const topicMerged = mergePreferenceIntoList(['构建命令：npm run build', '测试命令：vitest run'], '构建命令：pnpm build');
    expect(topicMerged.action).toBe('merged');
    expect(topicMerged.replacedText).toBe('构建命令：npm run build');
    expect(topicMerged.items).toEqual(['构建命令：pnpm build', '测试命令：vitest run']);

    const shortDistinct = mergePreferenceIntoList(['回复简短'], '代码简短');
    expect(shortDistinct.action).toBe('added');
    expect(shortDistinct.items).toEqual(['回复简短', '代码简短']);

    const neg = mergePreferenceIntoList(
      ['When drafting release notes for desktop builds always include the full changelog summary'],
      'When drafting release notes for desktop builds never include the full changelog summary',
    );
    expect(neg.action).toBe('added');
    expect(neg.items).toHaveLength(2);

    expect(extractPreferenceTopicKey('https://example.com/docs')).toBeNull();
    expect(extractPreferenceTopicKey('note: keep tests fast')).toBeNull();
    expect(extractPreferenceTopicKey('规则：保持测试快速')).toBeNull();
  });

  it('detects manual project-identity coverage strictly and avoids false positives', () => {
    const manual = '# Rules\n- 回复尽量简短\n- 不要使用过时接口';
    expect(isPreferenceCoveredByText('回复尽量简短。', manual)).toBe(true);
    expect(isPreferenceCoveredByText('使用过时接口', manual)).toBe(false);
    expect(isPreferenceCoveredByText('不要回复尽量简短', manual)).toBe(false);

    const covered = mergePreferenceIntoList([], '回复尽量简短', { manualContent: manual });
    expect(covered.action).toBe('covered_by_identity');
    expect(covered.deduplicated).toBe(true);
    expect(covered.items).toEqual([]);
  });

  it('consolidates 24+ items without hitting the legacy 8-item cap', () => {
    const raw = Array.from({ length: 24 }, (_, i) => `Project rule number ${i + 1}`);
    raw.push('Project rule number 5', '发布分支：dev', '发布分支：main');
    const consolidated = consolidatePreferenceList(raw);
    expect(consolidated).toHaveLength(25);
    expect(consolidated).toContain('发布分支：main');
    expect(consolidated).not.toContain('发布分支：dev');
  });

  it('drops oldest preferences when exceeding total/block budget and never truncates manual content', () => {
    const manual = 'M'.repeat(99_800);
    const items = ['oldest-1 '.repeat(12), 'middle-2 '.repeat(12), 'newest-3'];
    const result = upsertProjectPreferencesBlock(manual, items, { maxTotalChars: 100_000 });
    expect(result.content.startsWith(manual)).toBe(true);
    expect(result.content.length).toBeLessThanOrEqual(100_000);
    expect(result.droppedCount).toBeGreaterThan(0);
    expect(result.keptItems).toContain('newest-3');

    const fullManual = 'X'.repeat(100_000);
    const skipped = upsertProjectPreferencesBlock(fullManual, ['cannot fit'], { maxTotalChars: 100_000 });
    expect(skipped.skippedBudget).toBe(true);
    expect(skipped.changed).toBe(false);
    expect(skipped.content).toBe(fullManual);
  });

  it('filters records already present in project identity to prevent double injection', () => {
    const identity = [
      '- Manual project rule alpha',
      '',
      PROJECT_PREFERENCES_BLOCK_START,
      '- Synced project rule beta',
      PROJECT_PREFERENCES_BLOCK_END,
    ].join('\n');
    const filtered = filterPreferencesAlreadyInIdentity([
      { text: 'Manual project rule alpha' },
      { text: 'Synced project rule beta.' },
      { text: 'Fresh pending rule gamma' },
    ], identity);
    expect(filtered).toEqual([{ text: 'Fresh pending rule gamma' }]);
  });

  it('scopes synthetic IDs by projectKey and supports updates and removals', () => {
    const idA1 = syntheticIdentityPreferenceId('github.com/org/a', '构建命令：npm run build');
    const idA2 = syntheticIdentityPreferenceId('github.com/org/a', '- 构建命令: npm run build。');
    const idB = syntheticIdentityPreferenceId('github.com/org/b', '构建命令：npm run build');
    expect(idA1).toBe(idA2);
    expect(idA1).not.toBe(idB);
    expect(isSyntheticIdentityPreferenceId(idA1)).toBe(true);

    const updated = updatePreferenceInList(['A', 'B'], (x) => x === 'A', 'B');
    expect(updated.updated).toBe(true);
    expect(updated.items).toEqual(['B']);

    const removed = removePreferenceFromList(['A', 'B'], (x) => x === 'A');
    expect(removed.removed).toBe(true);
    expect(removed.removedText).toBe('A');
    expect(removed.items).toEqual(['B']);
  });

  it('refuses writes on malformed standalone markers and preserves trailing blank lines byte-for-byte', () => {
    const malformed = [
      '# Manual Spec',
      PROJECT_PREFERENCES_BLOCK_START,
      'Important manual content',
      'Delivery requirements',
    ].join('\n');
    const parsedMalformed = extractProjectPreferencesBlock(malformed);
    expect(parsedMalformed.malformed).toBe(true);
    expect(parsedMalformed.hasBlock).toBe(false);
    const first = upsertProjectPreferencesBlock(malformed, ['New pref 1']);
    expect(first.malformed).toBe(true);
    expect(first.changed).toBe(false);
    expect(first.content).toBe(malformed);
    const second = upsertProjectPreferencesBlock(first.content, ['New pref 2']);
    expect(second.malformed).toBe(true);
    expect(second.content).toBe(malformed);

    // Inline mention of START is NOT treated as a standalone block marker
    const inlineMention = `Note: do not touch ${PROJECT_PREFERENCES_BLOCK_START} inline`;
    expect(extractProjectPreferencesBlock(inlineMention).malformed).toBe(false);
    expect(extractProjectPreferencesBlock(inlineMention).hasBlock).toBe(false);

    // Exact trailing newlines preserved across add -> update -> delete-last (0, 1, 2, 3 newlines)
    for (const manualSample of ['# Header', '# Header\n', '# Header\n\n', '# Header\n\n\n']) {
      const added = upsertProjectPreferencesBlock(manualSample, ['Rule 1']);
      const updated = upsertProjectPreferencesBlock(added.content, ['Rule 2']);
      const deleted = upsertProjectPreferencesBlock(updated.content, []);
      expect(deleted.content).toBe(manualSample);
    }
  });

  it('round-trips multiline fenced code preferences and marker-like continuation lines without locking the block', () => {
    const fencedPref = '```text\n回复简短\n```';
    const markerLikePref = `示例头\n${PROJECT_PREFERENCES_BLOCK_END}\n${PROJECT_PREFERENCES_BLOCK_START}\n\n保留空行`;
    const singleLineMarkerPref = PROJECT_PREFERENCES_BLOCK_END;
    const manual = '手写规范\n\n```md\n<!-- IMCODES_PROJECT_PREFERENCES_START -->\n```';

    const first = upsertProjectPreferencesBlock(manual, ['语言：中文', fencedPref]);
    expect(first.malformed).toBeFalsy();
    const parsed1 = extractProjectPreferencesBlock(first.content);
    expect(parsed1.malformed).toBe(false);
    expect(parsed1.hasBlock).toBe(true);
    expect(parsed1.items).toEqual(['语言：中文', fencedPref]);
    expect(parsed1.manualContent).toBe(manual);

    // Subsequent append, edit, and delete ALL remain unlocked and round-trip cleanly
    const second = upsertProjectPreferencesBlock(first.content, [...parsed1.items, markerLikePref, singleLineMarkerPref]);
    expect(second.malformed).toBeFalsy();
    const parsed2 = extractProjectPreferencesBlock(second.content);
    expect(parsed2.malformed).toBe(false);
    expect(parsed2.items).toEqual(['语言：中文', fencedPref, markerLikePref, singleLineMarkerPref]);

    const edited = updatePreferenceInList(parsed2.items, (x) => x === fencedPref, '```text\n更简短\n```');
    const third = upsertProjectPreferencesBlock(second.content, edited.items);
    expect(third.malformed).toBeFalsy();
    expect(extractProjectPreferencesBlock(third.content).items).toContain('```text\n更简短\n```');

    const cleared = upsertProjectPreferencesBlock(third.content, []);
    expect(cleared.malformed).toBeFalsy();
    expect(cleared.content).toBe(manual);
  });
});
