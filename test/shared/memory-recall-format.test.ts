import { describe, expect, it } from 'vitest';
import {
  buildRelatedPastWorkText,
  buildStartupProjectMemoryText,
  formatRelatedPastWorkSummary,
  renderStartupManagedSkillsText,
} from '../../shared/memory-recall-format.js';
import {
  NON_WHITESPACE_CONTROL_CHARS_RE,
  stripNonWhitespaceControlChars,
} from '../../shared/text-sanitize.js';

describe('shared/text-sanitize and memory-recall-format control character hygiene', () => {
  it('strips non-whitespace C0/DEL/C1 control characters while preserving tab, LF, CR, CJK, and emojis', () => {
    const raw = '头\u0000\u0007\u0008\t中\u000b\u000c\n换行\r\n\u0011\u0011\u001b\u001f\u007f\u0080\u0085\u009f尾🚀';
    const cleaned = stripNonWhitespaceControlChars(raw);
    expect(cleaned).toBe('头\t中\n换行\r\n尾🚀');
    expect(NON_WHITESPACE_CONTROL_CHARS_RE.test(cleaned)).toBe(false);
    expect(stripNonWhitespaceControlChars('')).toBe('');
  });

  it('strips stray DC1 control bytes from proj:42klb2464jjxe style summaries across all recall formatters', () => {
    const poisonedSummary = '## Preferences\n\u0011\u0011缺少为什么能对接万物啊，补上跨端接入说明';
    expect(formatRelatedPastWorkSummary(poisonedSummary)).toBe(
      'Preferences: 缺少为什么能对接万物啊，补上跨端接入说明',
    );
    expect(formatRelatedPastWorkSummary('## Problem\n\u0011\u001b\n真实正文')).toBe(
      'Problem: 真实正文',
    );
    expect(formatRelatedPastWorkSummary('\u0000\u0011\u007f\u009f')).toBe('');

    const related = buildRelatedPastWorkText([
      {
        projectId: 'github.com/im4codes/imcodes',
        ref: 'proj:42klb2464jjxe',
        summary: poisonedSummary,
      },
    ]);
    expect(related).toContain('- [github.com/im4codes/imcodes] (proj:42klb2464jjxe) Preferences: 缺少为什么能对接万物啊，补上跨端接入说明');
    expect(related).not.toMatch(NON_WHITESPACE_CONTROL_CHARS_RE);

    const startup = buildStartupProjectMemoryText([
      {
        projectId: 'github.com/im4codes/imcodes',
        ref: 'proj:42klb2464jjxe',
        projectionClass: 'durable_memory_candidate',
        summary: poisonedSummary,
      },
    ]);
    expect(startup).toContain('- [important] (proj:42klb2464jjxe) Preferences: 缺少为什么能对接万物啊，补上跨端接入说明');
    expect(startup).not.toMatch(NON_WHITESPACE_CONTROL_CHARS_RE);

    const skills = renderStartupManagedSkillsText([
      { id: 'skill\u0011-alpha', text: 'metadata' },
    ]);
    expect(skills).toContain('- [skill] skill-alpha');
    expect(skills).not.toMatch(NON_WHITESPACE_CONTROL_CHARS_RE);
  });
});
