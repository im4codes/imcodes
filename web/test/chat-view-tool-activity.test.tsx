/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (key === 'chat.tool_activity_label') return 'Tools';
      if (key === 'chat.tool_activity_summary') {
        return `${vars?.total} tools: ${vars?.completed} completed, ${vars?.running} running, ${vars?.failed} failed`;
      }
      if (key === 'chat.tool_activity_expand') return 'Expand tool details';
      if (key === 'chat.tool_activity_collapse') return 'Collapse tool details';
      if (key === 'chat.tool_peek_command') return 'Command';
      if (key === 'chat.tool_peek_output') return 'Output';
      if (key === 'chat.tool_peek_running') return 'Running';
      if (key === 'chat.tool_peek_done') return 'Done';
      if (key === 'chat.tool_peek_failed') return 'Failed';
      if (key === 'chat.tool_peek_waiting') return 'Waiting for output…';
      return key.split('.').pop() ?? key;
    },
  }),
}));

vi.mock('../src/components/FileBrowser.js', () => ({
  FileBrowser: () => null,
}));

vi.mock('../src/api.js', () => ({
  downloadAttachment: vi.fn().mockResolvedValue(undefined),
}));

const prefState = vi.hoisted(() => ({ showToolCalls: false }));

vi.mock('../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({
    value: prefState.showToolCalls,
    rawValue: prefState.showToolCalls,
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    save: async () => undefined,
    set: () => undefined,
    reload: async () => true,
  }),
}));

import {
  ChatView,
  formatChatDateTime,
  __ToolActivityPeekForTests,
  __setToolActivitySummaryRenderProbeForTests,
  __setToolCallRowRenderProbeForTests,
} from '../src/components/ChatView.js';
import type { TimelineEvent } from '../src/ws-client.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

function makeEvent(
  eventId: string,
  type: string,
  payload: Record<string, unknown>,
  seq: number,
): TimelineEvent {
  return {
    eventId,
    sessionId: 'tool-activity-test',
    ts: 1_000 + seq,
    seq,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type,
    payload,
  } as TimelineEvent;
}

/** jsdom has no matchMedia; the peek is gated on a real hover pointer. */
function stubHover(hover: boolean) {
  const impl = ((query: string) => ({
    matches: query.includes('hover: hover') ? hover : false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  vi.stubGlobal('matchMedia', impl);
  window.matchMedia = impl;
}

describe('ChatView compact tool activity', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([false, true])('shows today’s start immediately before duration (running=%s), including in the peek', (running) => {
    const now = new Date(2026, 10, 14, 12, 30).getTime();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    stubHover(true);
    const call = { ...makeEvent('start-call', 'tool.call', { tool: 'Bash', input: { command: 'build' } }, 1), ts: now - 42_000 };
    const result = { ...makeEvent('start-result', 'tool.result', { output: 'done' }, 2), ts: now - 40_500 };
    const { container } = render(<ChatView events={running ? [call] : [call, result]} loading={false} />);
    const start = container.querySelector('.chat-tool-activity-start-time');
    const duration = container.querySelector('.chat-tool-activity-time');
    expect(start?.textContent).toBe(formatChatDateTime(call.ts, now));
    expect(start?.nextElementSibling).toBe(duration);
    expect(duration?.textContent).toBe(running ? '42s' : '1.5s');
    fireEvent.mouseEnter(container.querySelector('.chat-tool-activity')!);
    const peekStart = document.querySelector('.chat-tool-peek-start-time');
    expect(peekStart?.textContent).toBe(start?.textContent);
    expect(peekStart?.nextElementSibling).toBe(document.querySelector('.chat-tool-peek-duration'));
  });

  it.each(['mouse', 'keyboard'] as const)('refreshes a finished tool’s calendar date after midnight on %s peek open', (input) => {
    const beforeMidnight = new Date(2026, 10, 14, 23, 59, 50).getTime();
    const afterMidnight = new Date(2026, 10, 15, 0, 0, 10).getTime();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(beforeMidnight);
    stubHover(true);
    const startedAt = new Date(2026, 10, 14, 23, 59, 0).getTime();
    const call = { ...makeEvent('midnight-call', 'tool.call', { tool: 'Bash', input: { command: 'build' } }, 1), ts: startedAt };
    const result = { ...makeEvent('midnight-result', 'tool.result', { output: 'done' }, 2), ts: startedAt + 1_500 };
    const { container } = render(<ChatView events={[call, result]} loading={false} />);
    expect(container.querySelector('.chat-tool-activity-start-time')?.textContent)
      .toBe(formatChatDateTime(startedAt, beforeMidnight));

    // Completed groups do not tick. Opening a fresh peek still needs TODAY’s
    // calendar reference, not the last value of that inactive elapsed ticker.
    clock.mockReturnValue(afterMidnight);
    const chip = container.querySelector('.chat-tool-activity')!;
    if (input === 'mouse') fireEvent.mouseEnter(chip);
    else act(() => { (chip as HTMLElement).focus(); });
    const expected = formatChatDateTime(startedAt, afterMidnight);
    expect(expected).not.toBe(formatChatDateTime(startedAt, beforeMidnight));
    expect(container.querySelector('.chat-tool-activity-start-time')?.textContent).toBe(expected);
    expect(document.querySelector('.chat-tool-peek-start-time')?.textContent).toBe(expected);
    expect(container.querySelector('.chat-tool-activity-time')?.textContent).toBe('1.5s');
    expect(document.querySelector('.chat-tool-peek-duration')?.textContent).toBe('1.5s');
  });

  it('includes yesterday’s date and keeps a start time when a finished call has no duration', () => {
    const now = new Date(2026, 10, 14, 0, 0, 10).getTime();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    stubHover(true);
    const call = { ...makeEvent('yesterday-call', 'tool.call', { tool: 'Read', _merged: true }, 1), ts: now - 20_000 };
    const { container } = render(<ChatView events={[call]} loading={false} />);
    const expected = formatChatDateTime(call.ts, now);
    expect(expected).not.toBe(formatChatDateTime(call.ts, call.ts));
    expect(container.querySelector('.chat-tool-activity-start-time')?.textContent).toBe(expected);
    expect(container.querySelector('.chat-tool-activity-time')).toBeNull();
    fireEvent.mouseEnter(container.querySelector('.chat-tool-activity')!);
    expect(document.querySelector('.chat-tool-peek-start-time')?.textContent).toBe(expected);
    expect(document.querySelector('.chat-tool-peek-duration')).toBeNull();
  });

  it('omits unknown start timestamps instead of inventing a time', () => {
    const call = makeEvent('unknown-start', 'tool.call', { tool: 'Read' }, 1);
    (call as unknown as { ts: undefined }).ts = undefined;
    const { container } = render(<ChatView events={[call]} loading={false} />);
    expect(container.querySelector('.chat-tool-activity-start-time')).toBeNull();
  });

  it('shows live aggregate counts and expands exact tool details on demand', () => {
    const readCall = makeEvent('read-call', 'tool.call', {
      tool: 'Read',
      input: { file_path: 'README.md' },
    }, 1);
    const readResult = makeEvent('read-result', 'tool.result', {
      output: 'contents',
    }, 2);
    const assistantProgress = makeEvent('assistant-progress', 'assistant.text', {
      text: 'Checking the result before continuing.',
    }, 3);
    const bashCall = makeEvent('bash-call', 'tool.call', {
      tool: 'Bash',
      input: { command: 'npm test' },
    }, 4);

    const { container, rerender } = render(
      <ChatView events={[readCall, readResult, assistantProgress, bashCall]} loading={false} />,
    );

    expect(container.querySelectorAll('.chat-tool-activity')).toHaveLength(1);
    const activity = container.querySelector('.chat-tool-activity') as HTMLButtonElement | null;
    expect(activity).not.toBeNull();
    expect(activity?.getAttribute('aria-expanded')).toBe('false');
    expect(activity?.getAttribute('aria-label')).toContain('2 tools: 1 completed, 1 running, 0 failed');
    expect(container.querySelector('.chat-tool-activity-total')?.textContent).toBe('2');
    expect(container.querySelector('.chat-tool-activity-stat.is-complete')?.textContent).toBe('✓1');
    expect(container.querySelector('.chat-tool-activity-stat.is-running')?.textContent).toBe('●1');
    expect(container.querySelectorAll('.chat-tool-activity-segment')).toHaveLength(2);
    expect(container.querySelector('.chat-tool')).toBeNull();

    fireEvent.click(activity!);

    expect(activity?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.chat-tool-activity-details')).not.toBeNull();
    expect(container.textContent).toContain('Read');
    expect(container.textContent).toContain('Bash');
    expect(container.textContent).toContain('README.md');
    expect(container.textContent).toContain('npm test');

    const bashResult = makeEvent('bash-result', 'tool.result', {
      output: 'passed',
    }, 5);
    rerender(<ChatView events={[readCall, readResult, assistantProgress, bashCall, bashResult]} loading={false} />);

    expect(container.querySelector('.chat-tool-activity-total')?.textContent).toBe('2');
    expect(container.querySelector('.chat-tool-activity-stat.is-complete')?.textContent).toBe('✓2');
    expect(container.querySelector('.chat-tool-activity-stat.is-running')).toBeNull();
    expect(container.querySelectorAll('.chat-tool-activity-segment')).toHaveLength(1);
  });

  it('provides a full-width collapse bar after the expanded tool group', () => {
    const call = makeEvent('bottom-collapse-call', 'tool.call', {
      tool: 'Bash',
      input: { command: 'npm test' },
    }, 1);
    const result = makeEvent('bottom-collapse-result', 'tool.result', {
      output: 'passed',
    }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);
    const activity = container.querySelector('.chat-tool-activity') as HTMLButtonElement;

    fireEvent.click(activity);

    const footer = container.querySelector<HTMLButtonElement>('.chat-tool-activity-collapse-footer');
    expect(container.querySelector('.chat-tool-activity-details')).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(footer?.getAttribute('aria-expanded')).toBe('true');
    expect(footer?.getAttribute('aria-label')).toBe('Collapse tool details');
    expect(footer?.textContent).toContain('Tools');
    expect(footer?.textContent).toContain('Collapse tool details');

    fireEvent.click(footer!);

    expect(activity.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.chat-tool-activity-details')).toBeNull();
    expect(container.querySelector('.chat-tool-activity-collapse-footer')).toBeNull();
  });

  it('flushes compact tool activity chronologically before ask.question cards in Simple view', () => {
    const readCall = makeEvent('pre-ask-read-call', 'tool.call', {
      tool: 'Read',
      toolCallId: 'call-read-1',
      input: { file_path: 'src/app.ts' },
    }, 1);
    const readResult = makeEvent('pre-ask-read-result', 'tool.result', {
      toolCallId: 'call-read-1',
      output: 'ok',
    }, 2);
    const bashCall = makeEvent('pre-ask-bash-call', 'tool.call', {
      tool: 'Bash',
      toolCallId: 'call-bash-1',
      input: { command: 'tail -n 12 app.log' },
    }, 3);
    const bashResult = makeEvent('pre-ask-bash-result', 'tool.result', {
      toolCallId: 'call-bash-1',
      output: 'done',
    }, 4);
    const askToolCall = makeEvent('ask-tool-call', 'tool.call', {
      tool: 'ask_question',
      toolUseId: 'tu-ask-1',
      input: { questions: [{ header: 'Confirm', question: 'Proceed with fix?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
    }, 5);
    const askCanonical = makeEvent('ask-canonical', 'ask.question', {
      toolUseId: 'tu-ask-1',
      questions: [{ header: 'Confirm', question: 'Proceed with fix?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    }, 6);
    const userAnswer = makeEvent('ask-user-answer', 'user.message', {
      text: 'Yes',
    }, 7);

    const { container } = render(
      <ChatView
        events={[readCall, readResult, bashCall, bashResult, askToolCall, askCanonical, userAnswer]}
        loading={false}
      />,
    );

    const activity = container.querySelector('.chat-tool-activity');
    const askCard = container.querySelector('.ask-question-timeline-card');
    const userBubble = container.querySelector('.chat-user');

    expect(activity).not.toBeNull();
    expect(askCard).not.toBeNull();
    expect(userBubble).not.toBeNull();
    expect(activity!.compareDocumentPosition(askCard!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(askCard!.compareDocumentPosition(userBubble!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('flushes compact tool activity before fallback ask_question tool.call without canonical ask.question in Simple view', () => {
    const readCall = makeEvent('fallback-pre-read-call', 'tool.call', {
      tool: 'Read',
      toolCallId: 'call-read-fallback',
      input: { file_path: 'src/index.ts' },
    }, 1);
    const readResult = makeEvent('fallback-pre-read-result', 'tool.result', {
      toolCallId: 'call-read-fallback',
      output: 'ok',
    }, 2);
    const askToolCallOnly = makeEvent('fallback-ask-tool-call', 'tool.call', {
      tool: 'ask_question',
      toolUseId: 'tu-ask-fallback',
      input: { questions: [{ header: 'Target', question: 'Which environment?', options: [{ label: 'Staging' }, { label: 'Prod' }] }] },
    }, 3);

    const { container } = render(
      <ChatView
        events={[readCall, readResult, askToolCallOnly]}
        loading={false}
      />,
    );

    const activity = container.querySelector('.chat-tool-activity');
    const askCard = container.querySelector('.ask-question-timeline-card');

    expect(activity).not.toBeNull();
    expect(askCard).not.toBeNull();
    expect(activity!.compareDocumentPosition(askCard!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps failed tools visible in the compact rail', () => {
    const call = makeEvent('failed-call', 'tool.call', {
      tool: 'Write',
      input: { file_path: 'locked.txt' },
    }, 1);
    const result = makeEvent('failed-result', 'tool.result', {
      error: 'permission denied',
    }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);

    const activity = container.querySelector('.chat-tool-activity');
    expect(activity?.classList.contains('has-error')).toBe(true);
    expect(activity?.getAttribute('aria-label')).toContain('1 tools: 0 completed, 0 running, 1 failed');
    expect(container.querySelector('.chat-tool-activity-stat.is-complete')?.textContent).toBe('✓0');
    expect(container.querySelector('.chat-tool-activity-stat.is-failed')?.textContent).toBe('×1');
    expect(container.querySelector('.chat-tool-activity-segment.is-failed')).not.toBeNull();
    expect(container.querySelector('.chat-tool')).toBeNull();
  });

  it('does not reveal or count hidden tool events in Simple view', () => {
    const visibleCall = makeEvent('visible-call', 'tool.call', {
      tool: 'Read',
      input: { file_path: 'visible.txt' },
    }, 1);
    const visibleResult = makeEvent('visible-result', 'tool.result', {
      output: 'visible contents',
    }, 2);
    const hiddenCall = {
      ...makeEvent('hidden-call', 'tool.call', {
        tool: 'Edit',
        input: { file_path: 'hidden.ts' },
      }, 3),
      hidden: true,
    } as TimelineEvent;
    const hiddenResult = {
      ...makeEvent('hidden-result', 'tool.result', {
        output: 'hidden result',
      }, 4),
      hidden: true,
    } as TimelineEvent;

    const { container, rerender } = render(
      <ChatView events={[hiddenCall, hiddenResult]} loading={false} />,
    );

    expect(container.querySelector('.chat-tool-activity')).toBeNull();
    expect(container.textContent).not.toContain('Edit');
    expect(container.textContent).not.toContain('hidden.ts');

    rerender(
      <ChatView
        events={[visibleCall, visibleResult, hiddenCall, hiddenResult]}
        loading={false}
      />,
    );

    const activity = container.querySelector('.chat-tool-activity') as HTMLButtonElement | null;
    expect(activity).not.toBeNull();
    expect(container.querySelector('.chat-tool-activity-total')?.textContent).toBe('1');
    expect(activity?.getAttribute('aria-label')).toContain('1 tools: 1 completed, 0 running, 0 failed');

    fireEvent.click(activity!);
    expect(container.textContent).toContain('Read');
    expect(container.textContent).toContain('visible.txt');
    expect(container.textContent).not.toContain('Edit');
    expect(container.textContent).not.toContain('hidden.ts');
    expect(container.textContent).not.toContain('hidden result');
  });
  // The counters answer "how many", not "what is it stuck on" — the question
  // during a long wait. These cover the wiring, not just the formatter.
  it('shows live elapsed time and what the running tool is doing', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const bashCall = makeEvent('bash-call', 'tool.call', {
      tool: 'Bash',
      input: { command: 'npm run build' },
    }, 1);
    // Started 42s before "now".
    (bashCall as { ts: number }).ts = 1_000_000 - 42_000;

    const { container } = render(<ChatView events={[bashCall]} loading={false} />);

    expect(container.querySelector('.chat-tool-activity-time')?.textContent).toBe('42s');
    expect(container.querySelector('.chat-tool-activity-time')?.className).toContain('is-running');
    expect(container.querySelector('.chat-tool-activity-last')?.textContent).toContain('npm run build');

    // Ticks while the tool keeps running, or a long wait would look frozen.
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(container.querySelector('.chat-tool-activity-time')?.textContent).toBe('45s');

    vi.useRealTimers();
  });

  it('reports how long a finished tool took, not how long ago it started', () => {
    const call = makeEvent('c', 'tool.call', { tool: 'Read', input: { file_path: 'a.md' } }, 1);
    (call as { ts: number }).ts = 5_000;
    const result = makeEvent('r', 'tool.result', { output: 'ok' }, 2);
    (result as { ts: number }).ts = 6_500;

    const { container } = render(<ChatView events={[call, result]} loading={false} />);

    // 1.5s of actual work — not the age of the event.
    expect(container.querySelector('.chat-tool-activity-time')?.textContent).toBe('1.5s');
    expect(container.querySelector('.chat-tool-activity-time')?.className).not.toContain('is-running');
  });

  it('describes the newest tool, not the first one in the group', () => {
    const readCall = makeEvent('rc', 'tool.call', { tool: 'Read', input: { file_path: 'old.md' } }, 1);
    const readResult = makeEvent('rr', 'tool.result', { output: 'x' }, 2);
    const grepCall = makeEvent('gc', 'tool.call', { tool: 'Grep', input: { pattern: 'needle' } }, 3);

    const { container } = render(<ChatView events={[readCall, readResult, grepCall]} loading={false} />);

    const label = container.querySelector('.chat-tool-activity-last')?.textContent ?? '';
    expect(label).toContain('needle');
    expect(label).not.toContain('old.md');
  });

  it('keeps the status glyph out of the descriptor, since the counters show it', () => {
    const call = makeEvent('c2', 'tool.call', { tool: 'Bash', input: { command: 'ls' } }, 1);
    const result = makeEvent('r2', 'tool.result', { output: 'ok' }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);

    expect(container.querySelector('.chat-tool-activity-last')?.textContent).not.toContain('✓');
  });
  // Regressions from the first cut of this chip: the last event in a group is
  // often a standalone tool.result (its call fell outside the merge window),
  // and reading it directly produced a bare input dump with no name, no time.
  it('names the tool, not just its arguments', () => {
    const call = makeEvent('n1', 'tool.call', { tool: 'Grep', input: { pattern: 'needle' } }, 1);
    const { container } = render(<ChatView events={[call]} loading={false} />);
    expect(container.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('Grep');
  });

  it('falls back past a standalone trailing result to the call that names the tool', () => {
    // The merge window pairs a call with the FIRST result after it, so a second
    // unpaired result stays in the group and lands last. Reading that directly
    // is what produced a bare argument dump with no name and no duration.
    const call = makeEvent('c3', 'tool.call', { tool: 'Bash', input: { command: 'npm ci' } }, 1);
    (call as { ts: number }).ts = 10_000;
    const pairedResult = makeEvent('r3', 'tool.result', { output: 'done' }, 2);
    (pairedResult as { ts: number }).ts = 12_000;
    const strayResult = makeEvent('r4', 'tool.result', { output: 'stray' }, 3);
    (strayResult as { ts: number }).ts = 13_000;

    const { container } = render(
      <ChatView events={[call, pairedResult, strayResult]} loading={false} />,
    );

    expect(container.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('Bash');
    expect(container.querySelector('.chat-tool-activity-last-input')?.textContent).toContain('npm ci');
    // Timed call → paired result (2.0s), not call → stray result (3.0s).
    expect(container.querySelector('.chat-tool-activity-time')?.textContent).toBe('2.0s');
  });

  it('uses the result args when a streamed call arrived without input', () => {
    // Transport SDKs emit tool.call before the arguments finish streaming; the
    // full row recovers them from the result, and the chip must do the same or
    // it shows a bare tool name.
    const call = makeEvent('s1', 'tool.call', { tool: 'Grep' }, 1);
    const result = makeEvent('s2', 'tool.result', {
      output: 'hit',
      detail: { input: { pattern: 'from-result' } },
    }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);

    expect(container.querySelector('.chat-tool-activity-last-input')?.textContent).toContain('from-result');
  });

  it('renders the descriptor on narrow screens too, not only desktop', () => {
    // The chip goes full width and ellipses; dropping it on mobile would remove
    // the only answer to "what is it doing".
    const call = makeEvent('m1', 'tool.call', { tool: 'Bash', input: { command: 'npm run build' } }, 1);
    const { container } = render(<ChatView events={[call]} loading={false} />);
    const last = container.querySelector('.chat-tool-activity-last') as HTMLElement | null;
    expect(last).not.toBeNull();
    // No JS media gate: presence must not depend on viewport width.
    expect(last?.style.display).not.toBe('none');
  });
  it('shows only the first line of a multi-line command', () => {
    // The chip is one row tall; a heredoc or multi-line script must not drag
    // the rest of its body into the status strip.
    const call = makeEvent('ml1', 'tool.call', {
      tool: 'Bash',
      input: { command: 'set -e\nnpm ci\nnpm test' },
    }, 1);

    const { container } = render(<ChatView events={[call]} loading={false} />);

    const input = container.querySelector('.chat-tool-activity-last-input')?.textContent ?? '';
    expect(input).toContain('set -e');
    expect(input).not.toContain('npm test');
  });
  it('pairs concurrent tools by correlation id, not by adjacency', async () => {
    // Real interleaving is callA, callB, resultA, resultB. The adjacency scan
    // stopped at the next call, so A never merged (counted "running" forever,
    // holding the 1s ticker) and B was merged with A's result — wrong args,
    // wrong duration, wrong finish time.
    const callA = makeEvent('a-call', 'tool.call', {
      tool: 'Bash', toolCallId: 'call-a', input: { command: 'slow-a' },
    }, 1);
    const callB = makeEvent('b-call', 'tool.call', {
      tool: 'Grep', toolCallId: 'call-b', input: { pattern: 'fast-b' },
    }, 2);
    const resultA = makeEvent('a-result', 'tool.result', {
      toolCallId: 'call-a', output: 'A done',
    }, 3);
    const resultB = makeEvent('b-result', 'tool.result', {
      toolCallId: 'call-b', output: 'B done',
    }, 4);

    const { container } = render(
      <ChatView events={[callA, callB, resultA, resultB]} loading={false} />,
    );

    // Both tools finished: nothing may be left counted as running.
    expect(container.querySelector('.chat-tool-activity-stat.is-running')).toBeNull();
    expect(container.querySelector('.chat-tool-activity-stat.is-complete')?.textContent).toBe('✓2');

    // The newest tool is B, and it must show B's own arguments.
    const label = container.querySelector('.chat-tool-activity-last')?.textContent ?? '';
    expect(label).toContain('Grep');
    expect(label).toContain('fast-b');
    expect(label).not.toContain('slow-a');
  });

  it('pairs an id-bearing call with an adjacent result that carries no id', async () => {
    // Mixed shape: the call has a correlation id, its result does not. The
    // result lands in no bucket, and the adjacency fallback used to be gated on
    // the call ALSO having no id — so this pair never merged and the tool sat
    // "running" forever with the peek stuck on "waiting for output".
    stubHover(true);
    const call = makeEvent('mixed-call', 'tool.call', {
      tool: 'Bash', toolCallId: 'call-1', input: { command: 'npm run build' },
    }, 1);
    const result = makeEvent('mixed-result', 'tool.result', { output: 'built ok' }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);

    expect(container.querySelector('.chat-tool-activity.is-running')).toBeNull();
    expect(container.querySelector('.chat-tool-activity-stat.is-complete')?.textContent).toBe('✓1');

    fireEvent.mouseEnter(container.querySelector('.chat-tool-activity') as HTMLElement);
    const peek = document.querySelector('.chat-tool-peek');
    expect(peek?.classList.contains('is-running')).toBe(false);
    expect(peek?.textContent).toContain('built ok');
  });

  it('refuses to let an id-bearing call steal a result owned by another call', async () => {
    // The fallback must stay narrow: a result carrying a DIFFERENT id belongs to
    // someone else, and matching it would reintroduce the concurrent cross-talk
    // the correlation path exists to prevent.
    const callA = makeEvent('own-a', 'tool.call', {
      tool: 'Bash', toolCallId: 'call-a', input: { command: 'a' },
    }, 1);
    const resultB = makeEvent('own-rb', 'tool.result', { toolCallId: 'call-b', output: 'B done' }, 2);

    const { container } = render(<ChatView events={[callA, resultB]} loading={false} />);

    // call-a must stay running — resultB is not its result.
    expect(container.querySelector('.chat-tool-activity-stat.is-running')?.textContent).toBe('●1');
  });

  it('still pairs by adjacency when no correlation id is present', async () => {
    // Older events and providers that omit the id must keep the previous
    // behaviour rather than silently stop merging.
    const call = makeEvent('legacy-call', 'tool.call', { tool: 'Bash', input: { command: 'ls' } }, 1);
    const result = makeEvent('legacy-result', 'tool.result', { output: 'ok' }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);

    expect(container.querySelector('.chat-tool-activity-stat.is-running')).toBeNull();
    expect(container.querySelector('.chat-tool-activity-stat.is-complete')?.textContent).toBe('✓1');
  });
  it('separates a call and result more than ten events apart, given ids', async () => {
    // The old scan gave up after ten events. With a correlation id that window
    // is meaningless — a slow tool's result legitimately lands much later.
    const call = makeEvent('far-call', 'tool.call', {
      tool: 'Bash', toolCallId: 'call-far', input: { command: 'slow' },
    }, 1);
    const filler = Array.from({ length: 14 }, (_, n) => makeEvent(
      `filler-${n}`, 'assistant.text', { text: `chatter ${n}` }, n + 2,
    ));
    const result = makeEvent('far-result', 'tool.result', {
      toolCallId: 'call-far', output: 'finally',
    }, 20);

    const { container } = render(<ChatView events={[call, ...filler, result]} loading={false} />);

    expect(container.querySelector('.chat-tool-activity-stat.is-running')).toBeNull();
  });

  it('does not let two calls consume the same result when an id repeats', async () => {
    // A reused id must not merge twice; the second call stays unmerged rather
    // than stealing the first call's result.
    const callA = makeEvent('dup-a', 'tool.call', { tool: 'Bash', toolCallId: 'dup', input: { command: 'a' } }, 1);
    const callB = makeEvent('dup-b', 'tool.call', { tool: 'Bash', toolCallId: 'dup', input: { command: 'b' } }, 2);
    const only = makeEvent('dup-r', 'tool.result', { toolCallId: 'dup', output: 'one' }, 3);

    const { container } = render(<ChatView events={[callA, callB, only]} loading={false} />);

    // Exactly one completed, exactly one still running — never two completions
    // from a single result.
    expect(container.querySelector('.chat-tool-activity-stat.is-complete')?.textContent).toBe('✓1');
    expect(container.querySelector('.chat-tool-activity-stat.is-running')?.textContent).toBe('●1');
  });

  it('still mispairs nothing when NO ids are present and tools run in parallel', async () => {
    // The fallback is adjacency, which cannot pair callA/resultA across callB.
    // Locking current behaviour so the producers that now emit ids are the fix,
    // not a silent change here.
    const callA = makeEvent('nid-a', 'tool.call', { tool: 'Bash', input: { command: 'a' } }, 1);
    const callB = makeEvent('nid-b', 'tool.call', { tool: 'Grep', input: { pattern: 'b' } }, 2);
    const resultA = makeEvent('nid-ra', 'tool.result', { output: 'A' }, 3);
    const resultB = makeEvent('nid-rb', 'tool.result', { output: 'B' }, 4);

    const { container } = render(<ChatView events={[callA, callB, resultA, resultB]} loading={false} />);

    // Documents the known limit of the id-less path: one call cannot pair.
    expect(container.querySelector('.chat-tool-activity-stat.is-running')?.textContent).toBe('●1');
  });

  it('reveals the whole last command and its output on hover, not the one-line preview', () => {
    stubHover(true);
    const call = makeEvent('peek-call', 'tool.call', {
      tool: 'Bash',
      input: { command: 'npm run build \\\n  --workspace web' },
    }, 1);
    const result = makeEvent('peek-result', 'tool.result', {
      output: 'built in 4.2s\n  dist/index.js  120kb',
    }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);

    // The chip itself stays one line — the peek is what carries the detail.
    expect(container.querySelector('.chat-tool-activity-last-input')?.textContent)
      .toBe('npm run build \\');
    expect(document.querySelector('.chat-tool-peek')).toBeNull();

    fireEvent.mouseEnter(container.querySelector('.chat-tool-activity') as HTMLElement);

    const peek = document.querySelector('.chat-tool-peek');
    expect(peek).not.toBeNull();
    expect(peek?.textContent).toContain('Bash');
    expect(peek?.textContent).toContain('Done');
    // Both lines of the command, and the real output — neither is truncated.
    expect(peek?.textContent).toContain('npm run build \\\n  --workspace web');
    expect(peek?.textContent).toContain('built in 4.2s\n  dist/index.js  120kb');

    fireEvent.mouseLeave(container.querySelector('.chat-tool-activity') as HTMLElement);
    expect(document.querySelector('.chat-tool-peek')).toBeNull();
  });

  it('updates an open peek when the running tool produces its result', () => {
    stubHover(true);
    const call = makeEvent('live-call', 'tool.call', {
      tool: 'Bash',
      input: { command: 'sleep 1' },
    }, 1);

    const { container, rerender } = render(<ChatView events={[call]} loading={false} />);
    fireEvent.mouseEnter(container.querySelector('.chat-tool-activity') as HTMLElement);

    expect(document.querySelector('.chat-tool-peek')?.classList.contains('is-running')).toBe(true);
    expect(document.querySelector('.chat-tool-peek')?.textContent).toContain('Waiting for output…');
    expect(document.querySelector('.chat-tool-peek-pending')).not.toBeNull();

    const result = makeEvent('live-result', 'tool.result', { output: 'slept' }, 2);
    rerender(<ChatView events={[call, result]} loading={false} />);

    // Same hover, no re-enter: the panel tracks the live event stream.
    const peek = document.querySelector('.chat-tool-peek');
    expect(peek?.classList.contains('is-running')).toBe(false);
    expect(document.querySelector('.chat-tool-peek-pending')).toBeNull();
    expect(peek?.textContent).toContain('slept');
  });

  it('surfaces the failure text instead of an empty output block', () => {
    stubHover(true);
    const call = makeEvent('fail-call', 'tool.call', {
      tool: 'Write',
      input: { file_path: 'locked.txt' },
    }, 1);
    const result = makeEvent('fail-result', 'tool.result', { error: 'EACCES: permission denied' }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);
    fireEvent.mouseEnter(container.querySelector('.chat-tool-activity') as HTMLElement);

    const peek = document.querySelector('.chat-tool-peek');
    expect(peek?.classList.contains('is-failed')).toBe(true);
    expect(peek?.textContent).toContain('Failed');
    expect(peek?.textContent).toContain('EACCES: permission denied');
  });

  it('opens on keyboard focus even where the pointer gate would refuse', () => {
    // A device that reports no hover can still have a keyboard. Gating focus on
    // hover capability made the panel unreachable for those users.
    stubHover(false);
    const call = makeEvent('kbd-call', 'tool.call', { tool: 'Bash', input: { command: 'ls' } }, 1);
    const result = makeEvent('kbd-result', 'tool.result', { output: 'a b c' }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);
    const chip = container.querySelector('.chat-tool-activity') as HTMLElement;

    fireEvent.mouseEnter(chip);
    expect(document.querySelector('.chat-tool-peek')).toBeNull(); // pointer still gated

    // Real DOM focus (a synthetic `focus` event does not reach this button's
    // handler), wrapped in act so the resulting state update is flushed before
    // the assertion reads the DOM.
    act(() => { chip.focus(); });
    const peek = document.querySelector('.chat-tool-peek');
    expect(peek).not.toBeNull();
    // The open panel must be announced, not just painted.
    expect(chip.getAttribute('aria-describedby')).toBe(peek?.id);

    act(() => { chip.blur(); });
    expect(document.querySelector('.chat-tool-peek')).toBeNull();
  });

  it('carries no native title that would stack on top of the peek', () => {
    stubHover(true);
    const call = makeEvent('title-call', 'tool.call', { tool: 'Bash', input: { command: 'ls' } }, 1);
    const result = makeEvent('title-result', 'tool.result', { output: 'ok' }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);

    expect(container.querySelector('.chat-tool-activity')?.getAttribute('title')).toBeNull();
    expect(container.querySelector('.chat-tool-activity-last')?.getAttribute('title')).toBeNull();
  });

  it('refuses adjacency when the result declares a different owner', () => {
    // Reverse mixed shape: the CALL has no id, the RESULT does. The result has
    // already named its owner, so adjacency must not claim it — otherwise
    // concurrent tools cross-talk in exactly the direction the correlation map
    // exists to prevent.
    const call = makeEvent('rev-call', 'tool.call', { tool: 'Bash', input: { command: 'a' } }, 1);
    const result = makeEvent('rev-result', 'tool.result', { toolCallId: 'someone-else', output: 'B' }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);

    // The idless call must stay running: that result is not its result.
    expect(container.querySelector('.chat-tool-activity-stat.is-running')?.textContent).toBe('●1');
  });

  it('closes the peek when the chip scrolls off the side, not just the top', () => {
    stubHover(true);
    const call = makeEvent('side-call', 'tool.call', { tool: 'Bash', input: { command: 'ls' } }, 1);
    const result = makeEvent('side-result', 'tool.result', { output: 'ok' }, 2);
    const { container } = render(<ChatView events={[call, result]} loading={false} />);
    const chip = container.querySelector('.chat-tool-activity') as HTMLElement;

    fireEvent.mouseEnter(chip);
    expect(document.querySelector('.chat-tool-peek')).not.toBeNull();

    // Horizontal scroll carries the chip out to the left. Checking only
    // top/bottom left the panel pinned to the screen edge with nothing to anchor.
    chip.getBoundingClientRect = () => ({
      top: 100, bottom: 130, left: -400, right: -200, width: 200, height: 30, x: -400, y: 100,
      toJSON: () => ({}),
    }) as DOMRect;
    act(() => { window.dispatchEvent(new Event('scroll')); });

    expect(document.querySelector('.chat-tool-peek')).toBeNull();
  });

  it('stays closed on touch clients, where hover would fight the expand tap', () => {
    stubHover(false);
    const call = makeEvent('touch-call', 'tool.call', { tool: 'Bash', input: { command: 'ls' } }, 1);
    const result = makeEvent('touch-result', 'tool.result', { output: 'a b c' }, 2);

    const { container } = render(<ChatView events={[call, result]} loading={false} />);
    const chip = container.querySelector('.chat-tool-activity') as HTMLElement;

    fireEvent.mouseEnter(chip);
    expect(document.querySelector('.chat-tool-peek')).toBeNull();

    // The tap still toggles the existing details, unchanged.
    fireEvent.click(chip);
    expect(container.querySelector('.chat-tool-activity-details')).not.toBeNull();
  });

  it('closes open peek and suppresses pointer reopening on shortcut switch until mouse moves to a new coordinate, while keeping focus accessible', async () => {
    const { suppressHoverPreviewsUntilPointerMove, resetHoverPreviewGateForTests } = await import('../src/hover-preview-gate.js');
    resetHoverPreviewGateForTests();
    stubHover(true);
    const call = makeEvent('gate-call', 'tool.call', { tool: 'Bash', input: { command: 'ls' } }, 1);
    const result = makeEvent('gate-result', 'tool.result', { output: 'ok' }, 2);
    const { container } = render(<ChatView events={[call, result]} loading={false} />);
    const chip = container.querySelector('.chat-tool-activity') as HTMLElement;

    // Initial pointer position and open peek.
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 200, clientY: 300 })); });
    fireEvent.mouseEnter(chip);
    expect(document.querySelector('.chat-tool-peek')).not.toBeNull();

    // Shortcut switch immediately closes existing peek and blocks mouseenter / same-coordinate mousemove.
    act(() => { suppressHoverPreviewsUntilPointerMove(); });
    expect(document.querySelector('.chat-tool-peek')).toBeNull();

    fireEvent.mouseEnter(chip, { clientX: 200, clientY: 300 });
    fireEvent.mouseMove(chip, { clientX: 200, clientY: 300 });
    expect(document.querySelector('.chat-tool-peek')).toBeNull();

    // Keyboard focus remains accessible even while pointer hover is suppressed.
    act(() => { chip.focus(); });
    expect(document.querySelector('.chat-tool-peek')).not.toBeNull();
    act(() => { chip.blur(); });
    expect(document.querySelector('.chat-tool-peek')).toBeNull();

    // Moving the mouse inside the chip (without leaving first) re-opens peek once coordinates change.
    fireEvent.mouseMove(chip, { clientX: 204, clientY: 300 });
    expect(document.querySelector('.chat-tool-peek')).not.toBeNull();
    resetHoverPreviewGateForTests();
  });

  it('renders compact tool descriptor with tool name, long command input, and duration on mobile viewports', () => {
    const call = makeEvent(
      'long-cmd-call',
      'tool.call',
      {
        tool: 'python3',
        input: { command: 'python3 -c "import os, sys, json; print(\'multiline python here-doc execution with long arguments\')"' },
        detail: { kind: 'execute' },
      },
      1,
    );
    (call as { ts: number }).ts = 10_000;
    const result = makeEvent(
      'long-cmd-result',
      'tool.result',
      {
        output: 'multiline python here-doc execution with long arguments\n',
        detail: { durationMs: 2400 },
      },
      2,
    );
    (result as { ts: number }).ts = 12_400;

    const { container } = render(
      <div style={{ width: '320px', fontSize: '20px' }}>
        <ChatView events={[call, result]} loading={false} />
      </div>,
    );

    const chip = container.querySelector('.chat-tool-activity');
    expect(chip).not.toBeNull();

    const name = container.querySelector('.chat-tool-activity-last-name');
    expect(name?.textContent).toBe('python3');

    const input = container.querySelector('.chat-tool-activity-last-input');
    expect(input?.textContent).toContain('multiline python here-doc');

    const time = container.querySelector('.chat-tool-activity-time');
    expect(time?.textContent).toBe('2.4s');

    // Details expand upon click
    fireEvent.click(chip!);
    expect(container.querySelector('.chat-tool-activity-details')).not.toBeNull();
    const collapseLabel = container.querySelector('.chat-tool-activity-collapse-label');
    expect(collapseLabel).not.toBeNull();
  });

  describe('ToolActivityPeek width, positioning, and content display', () => {
    it('calculates width dynamically to at least 60% and >= 560px on wide desktop chat view', () => {
      stubHover(true);
      const call = makeEvent('wide-call', 'tool.call', { tool: 'Python', input: { command: 'import numpy as np; print(np.zeros(10))' } }, 1);
      const result = makeEvent('wide-result', 'tool.result', { output: '[0. 0. 0. 0. 0. 0. 0. 0. 0. 0.]' }, 2);

      const { container } = render(<ChatView events={[call, result]} loading={false} />);
      const chatView = container.querySelector('.chat-view') as HTMLElement;
      expect(chatView).not.toBeNull();

      // Mock chat container to 1200px width
      chatView.getBoundingClientRect = () => ({
        top: 0, bottom: 800, left: 0, right: 1200, width: 1200, height: 800, x: 0, y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

      const chip = container.querySelector('.chat-tool-activity') as HTMLElement;
      chip.getBoundingClientRect = () => ({
        top: 200, bottom: 230, left: 100, right: 300, width: 200, height: 30, x: 100, y: 200,
        toJSON: () => ({}),
      }) as DOMRect;

      fireEvent.mouseEnter(chip);
      const peek = document.querySelector('.chat-tool-peek') as HTMLElement;
      expect(peek).not.toBeNull();
      // 1200 * 0.6 = 720px, which is >= 60% and >= 560px
      expect(peek.style.width).toBe('720px');
      expect(peek.style.left).toBe('100px');
    });

    it('adapts to full width (minus margins) when 60% of chat width is less than 560px', () => {
      stubHover(true);
      const call = makeEvent('narrow-call', 'tool.call', { tool: 'Bash', input: { command: 'echo narrow' } }, 1);
      const result = makeEvent('narrow-result', 'tool.result', { output: 'narrow' }, 2);

      const { container } = render(<ChatView events={[call, result]} loading={false} />);
      const chatView = container.querySelector('.chat-view') as HTMLElement;

      // Mock 800px chat container (60% is 480 < 560 -> adapts to full width: 800 - 16 = 784px)
      chatView.getBoundingClientRect = () => ({
        top: 0, bottom: 800, left: 0, right: 800, width: 800, height: 800, x: 0, y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

      const chip = container.querySelector('.chat-tool-activity') as HTMLElement;
      chip.getBoundingClientRect = () => ({
        top: 200, bottom: 230, left: 50, right: 250, width: 200, height: 30, x: 50, y: 200,
        toJSON: () => ({}),
      }) as DOMRect;

      fireEvent.mouseEnter(chip);
      const peek = document.querySelector('.chat-tool-peek') as HTMLElement;
      expect(peek).not.toBeNull();
      expect(peek.style.width).toBe('784px');
      expect(peek.style.left).toBe('8px');
    });

    it('adapts to full width in narrow container (e.g. 500px)', () => {
      stubHover(true);
      const call = makeEvent('n500-call', 'tool.call', { tool: 'Bash', input: { command: 'echo 500' } }, 1);
      const result = makeEvent('n500-result', 'tool.result', { output: '500' }, 2);

      const { container } = render(<ChatView events={[call, result]} loading={false} />);
      const chatView = container.querySelector('.chat-view') as HTMLElement;

      // 500px container: 500 - 16 = 484px
      chatView.getBoundingClientRect = () => ({
        top: 0, bottom: 800, left: 0, right: 500, width: 500, height: 800, x: 0, y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

      const chip = container.querySelector('.chat-tool-activity') as HTMLElement;
      chip.getBoundingClientRect = () => ({
        top: 200, bottom: 230, left: 50, right: 250, width: 200, height: 30, x: 50, y: 200,
        toJSON: () => ({}),
      }) as DOMRect;

      fireEvent.mouseEnter(chip);
      const peek = document.querySelector('.chat-tool-peek') as HTMLElement;
      expect(peek).not.toBeNull();
      expect(peek.style.width).toBe('484px');
      expect(peek.style.left).toBe('8px');
    });

    it('accurately uses the chat view bounds in split-view / sidebar mode, not window width', () => {
      stubHover(true);
      const call = makeEvent('split-call', 'tool.call', { tool: 'Bash', input: { command: 'git status' } }, 1);
      const result = makeEvent('split-result', 'tool.result', { output: 'clean' }, 2);

      const { container } = render(<ChatView events={[call, result]} loading={false} />);
      const chatView = container.querySelector('.chat-view') as HTMLElement;

      // Window is 1600px, but chat view is docked between 400 and 1200 (width = 800px)
      window.innerWidth = 1600;
      chatView.getBoundingClientRect = () => ({
        top: 0, bottom: 900, left: 400, right: 1200, width: 800, height: 900, x: 400, y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

      const chip = container.querySelector('.chat-tool-activity') as HTMLElement;
      chip.getBoundingClientRect = () => ({
        top: 300, bottom: 330, left: 450, right: 650, width: 200, height: 30, x: 450, y: 300,
        toJSON: () => ({}),
      }) as DOMRect;

      fireEvent.mouseEnter(chip);
      const peek = document.querySelector('.chat-tool-peek') as HTMLElement;
      expect(peek).not.toBeNull();
      // Should be 800 - 16 = 784px (full width of chat container), NOT 1600 * 0.6 = 960px
      expect(peek.style.width).toBe('784px');
      // Left docked safely at chat container left + margin = 408px
      expect(peek.style.left).toBe('408px');
    });

    it('clamps horizontal position safely inside container and viewport preventing overflow', () => {
      stubHover(true);
      const call = makeEvent('clamp-call', 'tool.call', { tool: 'Bash', input: { command: 'test-clamp' } }, 1);
      const result = makeEvent('clamp-result', 'tool.result', { output: 'clamped' }, 2);

      const { container } = render(<ChatView events={[call, result]} loading={false} />);
      const chatView = container.querySelector('.chat-view') as HTMLElement;

      window.innerWidth = 1200;
      chatView.getBoundingClientRect = () => ({
        top: 0, bottom: 800, left: 0, right: 1200, width: 1200, height: 800, x: 0, y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

      const chip = container.querySelector('.chat-tool-activity') as HTMLElement;
      // Chip is near right edge: left: 1100, right: 1180
      chip.getBoundingClientRect = () => ({
        top: 200, bottom: 230, left: 1100, right: 1180, width: 80, height: 30, x: 1100, y: 200,
        toJSON: () => ({}),
      }) as DOMRect;

      fireEvent.mouseEnter(chip);
      const peek = document.querySelector('.chat-tool-peek') as HTMLElement;
      expect(peek).not.toBeNull();
      expect(peek.style.width).toBe('720px');
      // maxLeft = 1200 - 8 - 720 = 472px
      expect(peek.style.left).toBe('472px');
    });

    it('handles short viewports and flips below when space above is constrained', () => {
      stubHover(true);
      const call = makeEvent('flip-call', 'tool.call', { tool: 'Bash', input: { command: 'test-flip' } }, 1);
      const result = makeEvent('flip-result', 'tool.result', { output: 'flipped' }, 2);

      const { container } = render(<ChatView events={[call, result]} loading={false} />);
      const chip = container.querySelector('.chat-tool-activity') as HTMLElement;

      // Chip near top of screen: anchor.top = 100, anchor.bottom = 130; innerHeight = 800
      // spaceAbove = 100 < 280, spaceBelow = 670 > spaceAbove -> flips below
      window.innerHeight = 800;
      chip.getBoundingClientRect = () => ({
        top: 100, bottom: 130, left: 50, right: 250, width: 200, height: 30, x: 50, y: 100,
        toJSON: () => ({}),
      }) as DOMRect;

      fireEvent.mouseEnter(chip);
      const peek = document.querySelector('.chat-tool-peek') as HTMLElement;
      expect(peek).not.toBeNull();
      // Position is top: 130 + 8 = 138px
      expect(peek.style.top).toBe('138px');
      expect(peek.style.bottom).toBe('');
    });

    it('protects against short viewports with maxHeight clamp (positive control 350px)', () => {
      stubHover(true);
      const call = makeEvent('short-call', 'tool.call', { tool: 'Bash', input: { command: 'test-short' } }, 1);
      const result = makeEvent('short-result', 'tool.result', { output: 'short viewport' }, 2);

      const { container } = render(<ChatView events={[call, result]} loading={false} />);
      const chip = container.querySelector('.chat-tool-activity') as HTMLElement;

      // Short window: innerHeight = 350, anchor.top = 220, anchor.bottom = 250
      // spaceAbove = 220, spaceBelow = 100 -> stays above
      window.innerHeight = 350;
      chip.getBoundingClientRect = () => ({
        top: 220, bottom: 250, left: 50, right: 250, width: 200, height: 30, x: 50, y: 220,
        toJSON: () => ({}),
      }) as DOMRect;

      fireEvent.mouseEnter(chip);
      const peek = document.querySelector('.chat-tool-peek') as HTMLElement;
      expect(peek).not.toBeNull();
      // maxHeight = anchor.top - 16 = 220 - 16 = 204px
      expect(peek.style.maxHeight).toBe('204px');
      // bottom = 350 - 220 + 8 = 138px
      expect(peek.style.bottom).toBe('138px');
    });

    it('clamps maxHeight strictly to availableSpace below (< 140px) preventing bottom overflow', () => {
      stubHover(true);
      const call = makeEvent('sub140-below-call', 'tool.call', { tool: 'Bash', input: { command: 'test-sub140-below' } }, 1);
      const result = makeEvent('sub140-below-result', 'tool.result', { output: 'sub140' }, 2);

      const { container } = render(<ChatView events={[call, result]} loading={false} />);
      const chip = container.querySelector('.chat-tool-activity') as HTMLElement;

      // Viewport: 320x240, anchor.top = 100, anchor.bottom = 130
      // spaceAbove = 100 < 280, spaceBelow = 110 > spaceAbove -> placeBelow = true
      // availableBelow = 240 - 130 - 16 = 94px (< 140px!)
      window.innerHeight = 240;
      window.innerWidth = 320;
      chip.getBoundingClientRect = () => ({
        top: 100, bottom: 130, left: 10, right: 150, width: 140, height: 30, x: 10, y: 100,
        toJSON: () => ({}),
      }) as DOMRect;

      fireEvent.mouseEnter(chip);
      const peek = document.querySelector('.chat-tool-peek') as HTMLElement;
      expect(peek).not.toBeNull();
      // maxHeight must be strictly 94px, NOT forced to 140px
      expect(peek.style.maxHeight).toBe('94px');
      expect(peek.style.top).toBe('138px'); // 130 + 8
      expect(peek.style.bottom).toBe('');
    });

    it('clamps maxHeight strictly to availableSpace above (< 140px) preventing top overflow', () => {
      stubHover(true);
      const call = makeEvent('sub140-above-call', 'tool.call', { tool: 'Bash', input: { command: 'test-sub140-above' } }, 1);
      const result = makeEvent('sub140-above-result', 'tool.result', { output: 'sub140' }, 2);

      const { container } = render(<ChatView events={[call, result]} loading={false} />);
      const chip = container.querySelector('.chat-tool-activity') as HTMLElement;

      // Viewport: 320x240, anchor.top = 110, anchor.bottom = 140
      // spaceAbove = 110, spaceBelow = 100 -> placeBelow = false (stays above)
      // availableAbove = 110 - 16 = 94px (< 140px!)
      window.innerHeight = 240;
      window.innerWidth = 320;
      chip.getBoundingClientRect = () => ({
        top: 110, bottom: 140, left: 10, right: 150, width: 140, height: 30, x: 10, y: 110,
        toJSON: () => ({}),
      }) as DOMRect;

      fireEvent.mouseEnter(chip);
      const peek = document.querySelector('.chat-tool-peek') as HTMLElement;
      expect(peek).not.toBeNull();
      // maxHeight must be strictly 94px, NOT forced to 140px
      expect(peek.style.maxHeight).toBe('94px');
      expect(peek.style.bottom).toBe('138px'); // 240 - 110 + 8
      expect(peek.style.top).toBe('');
    });

    it('returns null safely when availableSpace is <= 0 in an extreme short viewport', () => {
      stubHover(true);
      const call = makeEvent('zero-space-call', 'tool.call', { tool: 'Bash', input: { command: 'test-zero' } }, 1);
      const result = makeEvent('zero-space-result', 'tool.result', { output: 'zero' }, 2);

      const { container } = render(<ChatView events={[call, result]} loading={false} />);
      const chip = container.querySelector('.chat-tool-activity') as HTMLElement;

      // Viewport 320x30, anchor occupies entire height
      window.innerHeight = 30;
      window.innerWidth = 320;
      chip.getBoundingClientRect = () => ({
        top: 5, bottom: 25, left: 10, right: 150, width: 140, height: 20, x: 10, y: 5,
        toJSON: () => ({}),
      }) as DOMRect;

      fireEvent.mouseEnter(chip);
      const peek = document.querySelector('.chat-tool-peek');
      expect(peek).toBeNull();
    });

    it('direct component test: __ToolActivityPeekForTests bounds verification for mobile and desktop', () => {
      window.innerWidth = 1600;
      window.innerHeight = 900;

      // Ultra-narrow mobile: 320px chat container
      const mobileAnchor = { top: 200, bottom: 230, left: 10, right: 100, width: 90, height: 30 } as DOMRect;
      const mobileContainer = { top: 0, bottom: 600, left: 0, right: 320, width: 320, height: 600 } as DOMRect;

      const { unmount: unmountMobile } = render(
        <__ToolActivityPeekForTests
          anchor={mobileAnchor}
          peekId="peek-mobile"
          toolName="Bash"
          command="ls -la"
          output="total 0"
          error={null}
          running={false}
          failed={false}
          duration="12ms"
          chatContainerRect={mobileContainer}
        />
      );

      const mobilePeek = document.getElementById('peek-mobile') as HTMLElement;
      expect(mobilePeek).not.toBeNull();
      expect(mobilePeek.style.width).toBe('304px'); // 320 - 16
      expect(mobilePeek.style.left).toBe('8px');
      unmountMobile();

      // Wide desktop: 2000px container
      const desktopAnchor = { top: 300, bottom: 330, left: 200, right: 400, width: 200, height: 30 } as DOMRect;
      const desktopContainer = { top: 0, bottom: 900, left: 0, right: 2000, width: 2000, height: 900 } as DOMRect;

      const { unmount: unmountDesktop } = render(
        <__ToolActivityPeekForTests
          anchor={desktopAnchor}
          peekId="peek-desktop"
          toolName="Bash"
          command="python3 -c 'print(1)'"
          output="1"
          error={null}
          running={false}
          failed={false}
          duration="50ms"
          chatContainerRect={desktopContainer}
        />
      );

      const desktopPeek = document.getElementById('peek-desktop') as HTMLElement;
      expect(desktopPeek).not.toBeNull();
      // 2000 * 0.6 = 1200px
      expect(desktopPeek.style.width).toBe('1200px');
      expect(desktopPeek.style.left).toBe('200px');
      unmountDesktop();
    });

    it('sets max-height of .chat-tool-peek-pre to 400px in stylesheet', async () => {
      const fs = await import('fs');
      const path = await import('path');
      const cssPath = path.resolve(__dirname, '../src/styles.css');
      const css = readStylesheetWithImports(cssPath);
      const match = css.match(/\.chat-tool-peek-pre\s*\{[^}]*\}/);
      expect(match).not.toBeNull();
      expect(match![0]).toMatch(/max-height:\s*400px/);
    });
  });

  it('prioritizes search terms over paths/commands in collapsed tool summary and guards boolean/blank search keys', () => {
    const cases: Array<{ tool: string; input: Record<string, unknown>; resultInput?: Record<string, unknown>; expected: string | null }> = [
      { tool: 'Grep', input: { path: 'web/src/components', pattern: 'ToolActivitySummary' }, expected: 'ToolActivitySummary' },
      { tool: 'Search', input: { command: 'rg foo', queries: ['alpha', 'beta'] }, expected: 'alpha, beta' },
      { tool: 'Search', input: { path: '/src', search_query: 'sq-term' }, expected: 'sq-term' },
      { tool: 'Search', input: { path: '/src', searchQuery: 'camel-term' }, expected: 'camel-term' },
      { tool: 'Search', input: { path: '/src', search_term: 'st-term' }, expected: 'st-term' },
      { tool: 'Search', input: { path: '/src', keyword: 'kw-term' }, expected: 'kw-term' },
      { tool: 'Search', input: { path: '/src', q: 'q-term' }, expected: 'q-term' },
      { tool: 'Grep', input: { search: true, path: 'src/fallback.ts' }, expected: 'src/fallback.ts' },
      { tool: 'Grep', input: { query: '   ', pattern: 'non-blank-pattern' }, expected: 'non-blank-pattern' },
      { tool: 'WebSearch', input: { query: '(other)' }, resultInput: { query: 'resolved query' }, expected: 'resolved query' },
      { tool: 'WebSearch', input: { query: '(other)' }, expected: null },
      // Counterexamples without path: boolean search / blank / placeholder must fall through to secondary keys or resultInput
      { tool: 'WebSearch', input: { search: true }, resultInput: { query: 'result-needle' }, expected: 'result-needle' },
      { tool: 'WebSearch', input: { search: false }, resultInput: { query: 'result-needle' }, expected: 'result-needle' },
      { tool: 'WebSearch', input: { query: '', search: false }, resultInput: { query: 'result-needle' }, expected: 'result-needle' },
      { tool: 'Grep', input: { queries: ['   '] }, resultInput: { pattern: 'needle-pattern' }, expected: 'needle-pattern' },
      { tool: 'Grep', input: { queries: ['   '] }, expected: null },
      { tool: 'Search', input: { queries: ['   ', 'alt-query'] }, expected: 'alt-query' },
      { tool: 'WebSearch', input: { query: '(other)', queries: ['alt'] }, expected: 'alt' },
      { tool: 'WebSearch', input: { query: '(other)', action: { type: 'other' } }, expected: null },
      { tool: 'WebSearch', input: { query: '(other)', path: '/src' }, resultInput: { query: 'result-needle' }, expected: 'result-needle' },
      { tool: 'WebSearch', input: { query: '(other)', url: 'https://example.com/docs' }, resultInput: { query: 'result-needle' }, expected: 'result-needle' },
      { tool: 'WebSearch', input: { query: '(other)', url: 'https://example.com/docs' }, expected: 'https://example.com/docs' },
      { tool: 'Grep', input: { search: true, path: '/src' }, resultInput: { pattern: 'result-pattern' }, expected: 'result-pattern' },
      { tool: 'CustomTool', input: { text: '(other)' }, expected: '(other)' },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      const call = makeEvent(
        `call-${i}`,
        'tool.call',
        { tool: c.tool, toolCallId: `tc-${i}`, input: c.input },
        1,
      );
      const result = c.resultInput
        ? [makeEvent(`res-${i}`, 'tool.result', { toolCallId: `tc-${i}`, detail: { input: c.resultInput }, output: 'ok' }, 2)]
        : [];
      const { container, unmount } = render(<ChatView events={[call, ...result]} loading={false} />);
      expect(container.querySelector('.chat-tool-activity-last-name')?.textContent).toBe(c.tool);
      expect(container.querySelector('.chat-tool-activity-last-input')?.textContent ?? null).toBe(c.expected);
      unmount();
    }
  });

  it('visits deeply nested single-key tool inputs in linear single pass without exponential recursion', () => {
    vi.useFakeTimers();
    try {
      const measureLeafVisits = (depth: number) => {
        let leafVisits = 0;
        let nested: Record<string, unknown> = Object.defineProperty({}, 'leaf', {
          enumerable: true,
          get() {
            leafVisits += 1;
            return 'deep-leaf';
          },
        });
        for (let i = 0; i < depth; i++) {
          nested = { data: nested };
        }
        const unmergedCall = makeEvent(
          `deep-call-${depth}`,
          'tool.call',
          { tool: 'CustomDeep', toolCallId: `tc-deep-${depth}`, input: nested },
          1,
        );
        const { container, unmount } = render(<ChatView events={[unmergedCall]} loading={false} />);
        expect(container.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('CustomDeep');
        expect(container.querySelector('.chat-tool-activity-last-input')?.textContent).toBe('deep-leaf');
        unmount();
        return leafVisits;
      };

      const shallowVisits = measureLeafVisits(4);
      const deepVisits = measureLeafVisits(20);
      // Exponential O(2^D) would jump from ~16 to >1,000,000 at depth 20; linear single-pass stays constant across depths.
      expect(deepVisits).toBe(shallowVisits);
      expect(deepVisits).toBeLessThanOrEqual(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ticks running tool elapsed duration strictly inside LiveToolActivityDuration without mutating or re-rendering ToolActivitySummary siblings', async () => {
    vi.useFakeTimers();
    let summaryRenderCount = 0;
    __setToolActivitySummaryRenderProbeForTests(() => {
      summaryRenderCount += 1;
    });
    try {
      const startTs = new Date(2026, 10, 14, 12, 30, 0).getTime();
      vi.setSystemTime(startTs + 10_000);
      const runningCall = {
        ...makeEvent('live-tick-call', 'tool.call', { tool: 'Bash', input: { command: 'sleep 5' } }, 1),
        ts: startTs,
      };
      const { container } = render(<ChatView events={[runningCall]} loading={false} />);
      const wrap = container.querySelector('.chat-tool-activity-wrap')!;
      const timeEl = container.querySelector('.chat-tool-activity-time')!;
      const liveRegion = container.querySelector('.chat-tool-activity-live')!;
      const statEl = container.querySelector('.chat-tool-activity-stat')!;
      expect(timeEl.textContent).toBe('10s');

      const mutations: MutationRecord[] = [];
      const observer = new MutationObserver((records) => {
        mutations.push(...records);
      });
      // Let initial mount/settle timers flush, then observe strictly during 1Hz ticks.
      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      expect(timeEl.textContent).toBe('12s');
      const rendersBeforeTicks = summaryRenderCount;
      observer.observe(wrap, { childList: true, characterData: true, attributes: true, subtree: true });
      observer.takeRecords();

      await act(async () => {
        vi.advanceTimersByTime(3_000);
      });

      const drained = observer.takeRecords();
      observer.disconnect();
      const allMutations = [...mutations, ...drained];

      expect(timeEl.textContent).toBe('15s');
      // Parent ToolActivitySummary MUST NOT re-render during 3 consecutive 1Hz ticks.
      expect(summaryRenderCount).toBe(rendersBeforeTicks);
      expect(allMutations.length).toBeGreaterThan(0);
      // Every mutation during 1Hz ticks must be contained inside .chat-tool-activity-time.
      for (const rec of allMutations) {
        const owner = rec.target.nodeType === Node.TEXT_NODE ? rec.target.parentElement : rec.target;
        expect(owner === timeEl || timeEl.contains(owner), `${rec.type} target=${rec.target.nodeName} parent=${rec.target.parentElement?.className ?? ''} text=${rec.target.textContent ?? ''}`).toBe(true);
      }
      expect(container.querySelector('.chat-tool-activity-live')).toBe(liveRegion);
      expect(container.querySelector('.chat-tool-activity-stat')).toBe(statEl);
    } finally {
      __setToolActivitySummaryRenderProbeForTests(null);
      vi.useRealTimers();
    }
  });

  it('ticks expanded running ToolCallRow elapsed duration strictly inside LiveToolActivityDuration without re-rendering ToolCallRow and stops when visible=false', async () => {
    vi.useFakeTimers();
    prefState.showToolCalls = true;
    let rowRenderCount = 0;
    __setToolCallRowRenderProbeForTests(() => {
      rowRenderCount += 1;
    });
    try {
      const startTs = new Date(2026, 10, 14, 12, 30, 0).getTime();
      vi.setSystemTime(startTs + 10_000);
      const runningCall = {
        ...makeEvent('expanded-live-tick-call', 'tool.call', { tool: 'Bash', input: { command: 'sleep 5' } }, 1),
        ts: startTs,
      };
      const { container, rerender } = render(<ChatView events={[runningCall]} loading={false} visible={true} />);
      const row = container.querySelector('.chat-tool-command-row') as HTMLElement | null;
      const durationEl = container.querySelector('.chat-tool-duration') as HTMLElement | null;
      expect(row).not.toBeNull();
      expect(durationEl?.textContent).toBe('10s');

      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      expect(durationEl?.textContent).toBe('12s');
      const rendersBeforeTicks = rowRenderCount;
      expect(rendersBeforeTicks).toBeGreaterThanOrEqual(1);

      const mutations: MutationRecord[] = [];
      const observer = new MutationObserver((records) => {
        mutations.push(...records);
      });
      observer.observe(row!, { childList: true, characterData: true, attributes: true, subtree: true });
      observer.takeRecords();

      await act(async () => {
        vi.advanceTimersByTime(3_000);
      });

      const drained = observer.takeRecords();
      observer.disconnect();
      const allMutations = [...mutations, ...drained];

      expect(durationEl?.textContent).toBe('15s');
      expect(rowRenderCount).toBe(rendersBeforeTicks);
      expect(allMutations.length).toBeGreaterThan(0);
      for (const rec of allMutations) {
        const owner = rec.target.nodeType === Node.TEXT_NODE ? rec.target.parentElement : rec.target;
        expect(owner === durationEl || durationEl!.contains(owner)).toBe(true);
      }

      // Stops ticking when hidden.
      rerender(<ChatView events={[runningCall]} loading={false} visible={false} />);
      const frozenText = durationEl?.textContent;
      const rendersWhenHidden = rowRenderCount;
      await act(async () => {
        vi.advanceTimersByTime(4_000);
      });
      expect(durationEl?.textContent).toBe(frozenText);
      expect(rowRenderCount).toBe(rendersWhenHidden);
    } finally {
      prefState.showToolCalls = false;
      __setToolCallRowRenderProbeForTests(null);
      vi.useRealTimers();
    }
  });
});
