import { describe, expect, it } from 'vitest';
import {
  HIDDEN_PROMPT_DIRECTIVES_END,
  HIDDEN_PROMPT_DIRECTIVES_START,
  stripHiddenPromptDirectives,
  wrapHiddenPromptDirectives,
} from '@shared/hidden-prompt-directives.js';
import { parseTimelineDisplayText } from '../src/timeline-display-text.js';

describe('parseTimelineDisplayText', () => {
  it('renders escaped LF and CRLF markers as line breaks', () => {
    expect(parseTimelineDisplayText(String.raw`one\ntwo\r\nthree`))
      .toBe('one\ntwo\nthree');
  });

  it('leaves existing line breaks and unrelated escapes unchanged', () => {
    expect(parseTimelineDisplayText('one\ntwo\\tthree C:\\temp'))
      .toBe('one\ntwo\\tthree C:\\temp');
  });

  it('does not parse doubled backslashes', () => {
    expect(parseTimelineDisplayText(String.raw`show \\n literally`))
      .toBe(String.raw`show \\n literally`);
  });

  it('preserves escaped newline markers inside inline and fenced code', () => {
    const text = 'outside\\n`inline\\ncode`\\n```ts\nconst value = "a\\nb";\n```';
    expect(parseTimelineDisplayText(text))
      .toBe('outside\n`inline\\ncode`\n```ts\nconst value = "a\\nb";\n```');
  });

  it('strips single, multiple, and hidden-only directive blocks while cleaning boundary blank lines', () => {
    const wrapped = wrapHiddenPromptDirectives('Visible line 1\n- Role: Dev', 'Internal AI rule\nsession_identity_set');
    expect(wrapped).toContain(HIDDEN_PROMPT_DIRECTIVES_START);
    expect(wrapped).toContain(HIDDEN_PROMPT_DIRECTIVES_END);
    expect(wrapped).toContain('session_identity_set');
    expect(parseTimelineDisplayText(wrapped)).toBe('Visible line 1\n- Role: Dev');

    const multi = [
      'Before',
      '',
      `${HIDDEN_PROMPT_DIRECTIVES_START}\nsecret 1\n${HIDDEN_PROMPT_DIRECTIVES_END}`,
      '',
      'Middle',
      '',
      `${HIDDEN_PROMPT_DIRECTIVES_START}\nsecret 2\n${HIDDEN_PROMPT_DIRECTIVES_END}`,
      '',
      'After',
    ].join('\n');
    expect(stripHiddenPromptDirectives(multi)).toBe('Before\n\nMiddle\n\nAfter');

    const hiddenOnly = wrapHiddenPromptDirectives('', 'only hidden instructions');
    expect(stripHiddenPromptDirectives(hiddenOnly)).toBe('');
    expect(parseTimelineDisplayText(hiddenOnly)).toBe('');
  });

  it('preserves literal markers inside inline and fenced code blocks and ignores unclosed opening markers', () => {
    const withCode = [
      'Example inline: `' + HIDDEN_PROMPT_DIRECTIVES_START + '` and `' + HIDDEN_PROMPT_DIRECTIVES_END + '`',
      '```html',
      HIDDEN_PROMPT_DIRECTIVES_START,
      'keep fenced example',
      HIDDEN_PROMPT_DIRECTIVES_END,
      '```',
      '  ~~~md',
      HIDDEN_PROMPT_DIRECTIVES_START,
      'keep tilde fenced example',
      HIDDEN_PROMPT_DIRECTIVES_END,
      '  ~~~',
    ].join('\n');
    expect(stripHiddenPromptDirectives(withCode)).toBe(withCode);
    expect(parseTimelineDisplayText(withCode)).toBe(withCode);

    const unclosed = `Start ${HIDDEN_PROMPT_DIRECTIVES_START} trailing user text stays visible`;
    expect(stripHiddenPromptDirectives(unclosed)).toBe(unclosed);

    const unclosedWithCodeEnd = `Start ${HIDDEN_PROMPT_DIRECTIVES_START}\n\`${HIDDEN_PROMPT_DIRECTIVES_END}\`\nstill visible`;
    expect(stripHiddenPromptDirectives(unclosedWithCodeEnd)).toBe(unclosedWithCodeEnd);
  });

  it('still strips real trailing hidden block when user custom answer contains an unclosed inline backtick', () => {
    const userVisible = 'Here are my prefs:\n- Role: dev / project uses `unclosed backtick';
    const full = wrapHiddenPromptDirectives(userVisible, 'INTERNAL_AI_ONLY_DIRECTIVE');
    expect(full).toContain('INTERNAL_AI_ONLY_DIRECTIVE');
    expect(stripHiddenPromptDirectives(full)).toBe(userVisible);
    expect(parseTimelineDisplayText(full)).toBe(userVisible);
    expect(stripHiddenPromptDirectives(stripHiddenPromptDirectives(full))).toBe(userVisible);
  });

  it('preserves earlier unclosed START literal when a newer START...END block follows, and treats line-start inline backticks as inline code', () => {
    const withUnclosedEarlierStart = wrapHiddenPromptDirectives(
      `Demo — ${HIDDEN_PROMPT_DIRECTIVES_START} my visible answer`,
      'hint',
    );
    const strippedUnclosed = stripHiddenPromptDirectives(withUnclosedEarlierStart);
    expect(strippedUnclosed).toBe(`Demo — ${HIDDEN_PROMPT_DIRECTIVES_START} my visible answer`);
    expect(strippedUnclosed).not.toContain('hint');
    expect(stripHiddenPromptDirectives(strippedUnclosed)).toBe(strippedUnclosed);

    const withLineStartInlineBackticks = wrapHiddenPromptDirectives(
      '```example```',
      'hint',
    );
    const strippedInline = stripHiddenPromptDirectives(withLineStartInlineBackticks);
    expect(strippedInline).toBe('```example```');
    expect(strippedInline).not.toContain('hint');
    expect(stripHiddenPromptDirectives(strippedInline)).toBe(strippedInline);
    expect(parseTimelineDisplayText(withLineStartInlineBackticks)).toBe('```example```');
  });
});
