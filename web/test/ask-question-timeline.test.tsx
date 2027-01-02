/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { h, render as preactRender } from 'preact';
import { TIMELINE_SUPPRESS_PUSH_FIELD } from '@shared/push-notifications.js';
import type { TimelineEvent } from '../src/ws-client.js';
import {
  isAskQuestionSessionVisible,
  type AskQuestionSessionVisibilityState,
} from '../src/ask-question-visibility.js';

const showToolCallsPref = vi.hoisted(() => ({
  value: true as boolean | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      typeof opts?.defaultValue === 'string' ? opts.defaultValue : key,
    i18n: { language: 'en' },
  }),
}));

// Opt timeline suites that assert ordinary tool-row markup alongside ask_question
// cards into show_tool_calls=true explicitly now that unset defaults OFF.
vi.mock('../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({
    value: showToolCallsPref.value,
    rawValue: showToolCallsPref.value,
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    save: async () => undefined,
    set: () => undefined,
    reload: async () => showToolCallsPref.value,
  }),
}));

import { ChatView } from '../src/components/ChatView.js';
import { markTimelineHistoryReset, markTimelineTailUpdate } from '../src/timeline/timeline-history-meta.js';
import {
  AskQuestionDismissContext,
  buildAskQuestionDismissScope,
  getPendingQuestionEventHashKey,
  getPendingQuestionKey,
  hashAskQuestionEventIdSync,
  loadPersistedAskDismissals,
  persistAskQuestionDismissal,
  upsertAskQuestionResolvedRecord,
  type AskQuestionDisposition,
} from '../src/ask-question-dismiss.js';

afterEach(() => {
  showToolCallsPref.value = true;
  cleanup();
});

function makeAskEvent(
  eventId: string,
  questions: unknown,
  toolUseId = `tu-${eventId}`,
  ts = 1_700_000_000_000,
): TimelineEvent {
  return {
    eventId,
    sessionId: 'deck_proj_brain',
    ts,
    seq: Number(eventId.replace(/\D/g, '') || 1),
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type: 'ask.question',
    payload: { toolUseId, questions },
  };
}

function makeTextEvent(
  eventId: string,
  type: 'user.message' | 'assistant.text',
  text: string,
  streaming = false,
  ts = 1_700_000_001_000,
): TimelineEvent {
  return {
    eventId,
    sessionId: 'deck_proj_brain',
    ts,
    seq: Number(eventId.replace(/\D/g, '') || 2),
    epoch: 1,
    source: type === 'user.message' ? 'user' : 'daemon',
    confidence: 'high',
    type,
    payload: type === 'assistant.text' ? { text, streaming } : { text },
  };
}

describe('ask.question timeline card in ChatView', () => {
  it('keeps parallel nonblocking questions interactive after later text and explicit unrelated replies', () => {
    const q1 = makeAskEvent('async-1', [{ question: 'Region?', options: [{ label: 'West' }] }], 'codex-async-question:1');
    const q2 = makeAskEvent('async-2', [{ question: 'Language?' }], 'codex-async-question:2');
    q1.payload.nonBlocking = true;
    q2.payload.nonBlocking = true;
    const onAskAnswer = vi.fn();
    const later = makeTextEvent('assistant-3', 'assistant.text', 'Continuing work', false, q2.ts + 5_000);
    const { container, rerender } = render(<ChatView events={[q1, q2, later]} loading={false} onAskAnswer={onAskAnswer} />);
    expect(container.querySelectorAll('.ask-question-timeline-card-interactive')).toHaveLength(2);
    const human = makeTextEvent('user-4', 'user.message', 'West');
    human.payload.askToolUseId = q1.payload.toolUseId;
    rerender(<ChatView events={[q1, q2, later, human]} loading={false} onAskAnswer={onAskAnswer} />);
    const open = container.querySelectorAll('.ask-question-timeline-card-interactive');
    expect(open).toHaveLength(1);
    expect(open[0]?.textContent).toContain('Language?');
  });

  it.each([
    { choice: false, draft: '', toolUseId: '' },
    { choice: false, draft: 'unsent text', toolUseId: '' },
    { choice: true, draft: 'unsent text', toolUseId: 'ask-choice' },
  ])('cancels an inline ask with choice=$choice and draft="$draft" without answering', ({ choice, draft, toolUseId }) => {
    const sessionId = 'deck_proj_brain';
    const serverId = 'test-server';
    const questions = [{ question: 'Proceed?', ...(choice ? { options: [{ label: 'Yes' }] } : {}) }];
    const event = makeAskEvent('cancel-1', questions, toolUseId);
    const later = makeAskEvent('cancel-2', questions, '');
    const answer = vi.fn();
    const dismiss = vi.fn();
    const dismissInline = vi.fn();
    const renderPane = (events: TimelineEvent[], closedQuestions?: ReadonlyMap<string, AskQuestionDisposition>, scope = serverId, preview = false) => (
      <AskQuestionDismissContext.Provider value={{ serverId, closedQuestions, dismiss, dismissInline }}>
        <ChatView key={scope} serverId={scope} sessionId={events.at(-1)?.sessionId} events={events} loading={false} preview={preview} onAskAnswer={answer} />
      </AskQuestionDismissContext.Provider>
    );
    const { container, rerender } = render(renderPane([event]));
    expect(screen.getByRole('button', { name: 'Answer' })).toBeTruthy();
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel.getAttribute('type')).toBe('button');
    if (draft) fireEvent.input(screen.getByRole('textbox'), { target: { value: draft } });
    fireEvent.click(cancel);
    expect(dismissInline).toHaveBeenCalledExactlyOnceWith(sessionId, toolUseId, 'cancel-1');
    expect(dismiss).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();

    const dismissed = new Map([[getPendingQuestionKey(sessionId, toolUseId, 'cancel-1'), 'inline_dismissed' as const]]);
    rerender(renderPane([{ ...event }], dismissed));
    expect(screen.queryByTestId('chat-pending-ask-dock')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    const history = container.querySelector('[data-event-id="cancel-1"]');
    expect(history?.getAttribute('data-ask-state')).toBe('unanswered');
    expect(history?.querySelector('.ask-question-compact-badge.is-unanswered')?.textContent).toBe('Cancelled');
    expect(history?.querySelector('.ask-question-compact-answer')).toBeNull();

    rerender(renderPane([event, makeTextEvent('u-2', 'user.message', 'An unrelated message')], dismissed));
    expect(container.querySelector('[data-event-id="cancel-1"]')?.getAttribute('data-ask-state')).toBe('unanswered');
    expect(container.querySelector('.ask-question-compact-answer')).toBeNull();
    rerender(renderPane([later], dismissed, serverId, true));
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    rerender(renderPane([{ ...event, sessionId: 'deck_proj_other' }], dismissed));
    expect(screen.queryByTestId('chat-pending-ask-dock')).toBeTruthy();
    // The same identity on a different server does not inherit dismissal.
    rerender(renderPane([event], dismissed, 'other-server'));
    expect(screen.queryByTestId('chat-pending-ask-dock')).toBeTruthy();
    rerender(renderPane([event, later], dismissed));
    expect(screen.getByTestId('chat-pending-ask-dock').querySelector('[data-event-id]')?.getAttribute('data-event-id')).toBe('cancel-2');
    fireEvent.input(screen.getByRole('textbox'), { target: { value: 'reply' } });
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(answer).toHaveBeenCalledExactlyOnceWith('', expect.stringContaining('reply'), 'cancel-2');
  });

  it('renders single-question header, text, and option labels + descriptions inline', () => {
    const events = [
      makeAskEvent('ask-1', [
        {
          header: 'Deploy target',
          question: 'Where should we deploy this build?',
          options: [
            { label: 'Staging', description: 'Internal verification environment' },
            { label: 'Production' },
          ],
        },
      ]),
      makeTextEvent('u-2', 'user.message', 'Staging'),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        preview
      />,
    );

    const card = container.querySelector('[data-event-id="ask-1"].ask-question-timeline-card');
    expect(card).not.toBeNull();
    expect(card?.classList.contains('ask-question-timeline-card-compact')).toBe(true);
    expect(card?.classList.contains('ask-question-timeline-card-answered')).toBe(true);
    expect(card?.getAttribute('data-ask-state')).toBe('answered');
    const badge = card?.querySelector('.ask-question-compact-badge');
    expect(badge?.textContent).toBe('Answered');
    expect(badge?.classList.contains('is-unanswered')).toBe(false);
    expect(card?.textContent).toContain('Deploy target');
    expect(card?.textContent).toContain('Where should we deploy this build?');
    expect(card?.querySelector('.ask-question-compact-answer')?.textContent).toBe('Staging');
    // Compact answered card must omit unselected option boxes and every interactive control
    expect(card?.textContent).not.toContain('Internal verification environment');
    expect(card?.textContent).not.toContain('Production');
    expect(card?.querySelector('input')).toBeNull();
    expect(card?.querySelector('button')).toBeNull();
    expect(card?.querySelector('label')).toBeNull();
    expect(card?.querySelector('.ask-question-timeline-options')).toBeNull();
  });

  it('renders multi-question payloads as compact non-interactive summary after superseded by assistant.text', () => {
    const events = [
      makeAskEvent('ask-multi', [
        {
          header: 'Scope',
          question: 'Which checks should run?',
          options: [{ label: 'Unit' }, { label: 'Integration' }],
        },
        {
          question: 'Any release notes?',
        },
      ]),
      // Model self-continued well after the 2s pre-ask flush tolerance window
      makeTextEvent('a-2', 'assistant.text', 'Continuing with defaults.', false, 1_700_000_005_000),
    ];

    const onAskAnswer = vi.fn();
    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        preview={false}
        onAskAnswer={onAskAnswer}
      />,
    );

    const card = container.querySelector('[data-event-id="ask-multi"].ask-question-timeline-card');
    expect(card).not.toBeNull();
    expect(card?.classList.contains('ask-question-timeline-card-compact')).toBe(true);
    expect(card?.getAttribute('data-ask-state')).toBe('answered');
    const badge = card?.querySelector('.ask-question-compact-badge');
    expect(badge?.textContent).toBe('Question asked');
    expect(badge?.classList.contains('is-unanswered')).toBe(true);
    expect(card?.textContent).toContain('Scope');
    expect(card?.textContent).toContain('Which checks should run?');
    expect(card?.textContent).toContain('Any release notes?');
    // Superseded unanswered card does not render verbose option lists, Answered badge, or inputs
    expect(card?.textContent).not.toContain('Answered');
    expect(card?.querySelector('.ask-question-compact-answer')).toBeNull();
    expect(card?.querySelector('.ask-question-timeline-options')).toBeNull();
    expect(card?.querySelector('input')).toBeNull();
    expect(card?.querySelector('button.ask-btn-submit')).toBeNull();
  });

  it('uses Question asked badge when an ask card has no attributed answer after a 2001ms assistant continuation + unrelated user message', () => {
    const events = [
      makeAskEvent('ask-2001ms', [{ header: 'Check', question: 'Confirm rollout?', options: [{ label: 'Yes' }] }], 'tu-2001ms', 1_700_000_000_000),
      makeTextEvent('a-2001ms', 'assistant.text', 'Proceeding without answer.', false, 1_700_000_002_001),
      makeTextEvent('u-unrelated', 'user.message', 'Restart worker', false, 1_700_000_002_500),
    ];

    const { container } = render(<ChatView events={events} loading={false} />);
    const card = container.querySelector('[data-event-id="ask-2001ms"].ask-question-timeline-card');
    expect(card).not.toBeNull();
    expect(card?.classList.contains('ask-question-timeline-card-compact')).toBe(true);
    expect(card?.getAttribute('data-ask-state')).toBe('answered');
    const badge = card?.querySelector('.ask-question-compact-badge');
    expect(badge?.textContent).toBe('Question asked');
    expect(badge?.classList.contains('is-unanswered')).toBe(true);
    expect(card?.querySelector('.ask-question-compact-answer')).toBeNull();
  });

  it('allows selecting a single-select option and submitting inline for the trailing pending question', () => {
    const onAskAnswer = vi.fn(() => true);
    const events = [
      makeAskEvent('ask-old', [{ header: 'Old', question: 'Old question?', options: [{ label: 'Yes' }] }], 'tu-old', 1_700_000_000_000),
      makeTextEvent('u-old', 'user.message', 'Yes', false, 1_700_000_000_500),
      makeAskEvent('ask-live', [
        {
          header: 'Mode',
          question: 'Pick execution mode',
          options: [
            { label: 'Fast', description: 'Skip slow checks' },
            { label: 'Full', description: 'Run entire suite' },
          ],
        },
      ], 'tu-live', 1_700_000_001_000),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );

    const oldCard = container.querySelector('[data-event-id="ask-old"]');
    expect(oldCard?.querySelector('button.ask-btn-submit')).toBeNull();

    const liveCard = container.querySelector('[data-event-id="ask-live"]');
    expect(liveCard).not.toBeNull();
    const radios = liveCard!.querySelectorAll('input[type="radio"]');
    expect(radios.length).toBe(2);

    fireEvent.click(radios[1]!);
    const submitBtn = liveCard!.querySelector('button.ask-btn-submit') as HTMLButtonElement | null;
    expect(submitBtn).not.toBeNull();
    fireEvent.click(submitBtn!);

    expect(onAskAnswer).toHaveBeenCalledTimes(1);
    expect(onAskAnswer).toHaveBeenCalledWith('tu-live', '[Mode] Full', 'ask-live');
    // Transitions cleanly to read-only after successful submit
    expect(container.querySelector('[data-event-id="ask-live"] button.ask-btn-submit')).toBeNull();
  });

  it('supports multiSelect checkboxes, custom text, multi-question submit, and retry when send fails', () => {
    let returnOk = false;
    const onAskAnswer = vi.fn(() => returnOk);
    const events = [
      makeAskEvent('ask-m', [
        {
          header: 'Targets',
          question: 'Select targets',
          multiSelect: true,
          options: [{ label: 'Web' }, { label: 'Server' }, { label: 'CLI' }],
        },
        {
          header: 'Notes',
          question: 'Extra notes',
        },
      ], 'tu-m'),
      // Streaming assistant.text does NOT resolve a trailing ask.question
      makeTextEvent('a-stream', 'assistant.text', 'working...', true),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );

    const card = container.querySelector('[data-event-id="ask-m"]')!;
    const checkboxes = card.querySelectorAll('input[type="checkbox"]');
    expect(checkboxes.length).toBe(3);

    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[2]!);

    const inputs = card.querySelectorAll('input.ask-custom-input');
    expect(inputs.length).toBe(2);
    fireEvent.input(inputs[0]!, { target: { value: 'urgent' } });
    fireEvent.input(inputs[1]!, { target: { value: 'ship tonight' } });

    const submitBtn = card.querySelector('button.ask-btn-submit') as HTMLButtonElement;
    fireEvent.click(submitBtn);
    expect(onAskAnswer).toHaveBeenLastCalledWith('tu-m', '[Targets] Web, CLI, urgent\n[Notes] ship tonight', 'ask-m');
    // Returning false keeps the inline selector open with selections intact for retry
    expect(card.querySelector('button.ask-btn-submit')).not.toBeNull();

    returnOk = true;
    fireEvent.click(card.querySelector('button.ask-btn-submit')!);
    expect(onAskAnswer).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.chat-pending-ask-dock')).toBeNull();
    expect(container.querySelector('[data-event-id="ask-m"] button.ask-btn-submit')).toBeNull();
  });

  it('renders malformed and empty ask.question payloads safely without throwing', () => {
    const events = [
      makeAskEvent('ask-empty', []),
      makeAskEvent('ask-null', null),
      makeAskEvent('ask-bad', [null, { question: '' }, { question: 123 }, { options: 'bad' }]),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        onAskAnswer={vi.fn()}
      />,
    );

    for (const id of ['ask-empty', 'ask-null', 'ask-bad']) {
      const card = container.querySelector(`[data-event-id="${id}"].ask-question-timeline-card`);
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain('Question asked');
      expect(card?.querySelector('button.ask-btn-submit')).toBeNull();
    }
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull();
  });

  it('normalizes canonical ask.question with string[] options and is_multi_select and renders raw ask_question tool.call as interactive card even in Simple view', () => {
    showToolCallsPref.value = false;
    localStorage.setItem('imcodes_chat_show_tool_calls', 'false');
    const onAskAnswer = vi.fn(() => true);
    const events: TimelineEvent[] = [
      {
        eventId: 'ask-str',
        sessionId: 'deck_proj_brain',
        ts: 1_700_000_000_000,
        seq: 1,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'ask.question',
        payload: {
          toolUseId: 'tu-str',
          questions: [{ question: 'Canonical question?', is_multi_select: true, options: ['Alpha', 'Beta'] }],
        },
      },
      makeTextEvent('u-1', 'user.message', 'Alpha', false, 1_700_000_000_500),
      {
        eventId: 'tc-read',
        sessionId: 'deck_proj_brain',
        ts: 1_700_000_000_600,
        seq: 2,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.call',
        payload: { tool: 'Read', input: '/tmp/a.ts' },
      },
      {
        eventId: 'tc-agy',
        sessionId: 'deck_proj_brain',
        ts: 1_700_000_001_000,
        seq: 3,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.call',
        payload: {
          tool: 'ask_question',
          toolCallId: 'tc-agy-1',
          input: {
            question: 'Deploy targets?',
            header: 'Deploy',
            is_multi_select: true,
            options: ['Staging', 'Production'],
          },
        },
      },
    ];

    try {
      const { container } = render(
        <ChatView
          events={events}
          loading={false}
          onAskAnswer={onAskAnswer}
        />,
      );

      // Historical ask.question renders compact non-interactive answered card with answer summary
      const oldCard = container.querySelector('[data-event-id="ask-str"].ask-question-timeline-card');
      expect(oldCard).not.toBeNull();
      expect(oldCard?.classList.contains('ask-question-timeline-card-compact')).toBe(true);
      expect(oldCard?.querySelector('.ask-question-compact-question')?.textContent).toBe('Canonical question?');
      expect(oldCard?.querySelector('.ask-question-compact-answer')?.textContent).toBe('Alpha');
      expect(oldCard?.textContent).not.toContain('Beta');
      expect(oldCard?.querySelector('button.ask-btn-submit')).toBeNull();

      // Trailing raw ask_question tool.call is NOT swallowed into Simple-view summary or ToolBlockFold
      const rawCard = container.querySelector('[data-event-id="tc-agy"].ask-question-timeline-card');
      expect(rawCard).not.toBeNull();
      expect(container.querySelector('.chat-tool-fold-header .chat-tool-name')?.textContent ?? '').not.toContain('ask_question');
      const checkboxes = rawCard!.querySelectorAll('input[type="checkbox"]');
      expect(checkboxes.length).toBe(2);

      fireEvent.click(checkboxes[0]!);
      fireEvent.click(checkboxes[1]!);
      fireEvent.click(rawCard!.querySelector('button.ask-btn-submit')!);

      expect(onAskAnswer).toHaveBeenCalledWith('tc-agy-1', '[Deploy] Staging, Production', 'tc-agy');
    } finally {
      localStorage.removeItem('imcodes_chat_show_tool_calls');
    }
  });

  it('renders completed merged ask_question tool.call as read-only and falls back malformed ask_question to ToolBlockFold', () => {
    const events: TimelineEvent[] = [
      {
        eventId: 'tc-agy-done',
        sessionId: 'deck_proj_brain',
        ts: 1_700_000_001_000,
        seq: 1,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.call',
        payload: {
          tool: 'ask_question',
          toolCallId: 'tc-agy-done-1',
          input: { question: 'Which branch?', options: ['main', 'dev'] },
        },
      },
      {
        eventId: 'tr-agy-done',
        sessionId: 'deck_proj_brain',
        ts: 1_700_000_001_500,
        seq: 2,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.result',
        payload: { toolCallId: 'tc-agy-done-1', output: 'dev' },
      },
      {
        eventId: 'tc-agy-bad',
        sessionId: 'deck_proj_brain',
        ts: 1_700_000_002_000,
        seq: 3,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.call',
        payload: { tool: 'ask_question', input: {} },
      },
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        onAskAnswer={vi.fn()}
      />,
    );

    const doneCard = container.querySelector('[data-event-id="tc-agy-done"].ask-question-timeline-card');
    expect(doneCard).not.toBeNull();
    expect(doneCard?.classList.contains('ask-question-timeline-card-compact')).toBe(true);
    expect(doneCard?.textContent).toContain('Which branch?');
    expect(doneCard?.querySelector('.ask-question-compact-answer')?.textContent).toBe('dev');
    expect(doneCard?.textContent).not.toContain('main');
    expect(doneCard?.querySelector('button.ask-btn-submit')).toBeNull();

    // Malformed empty ask_question safely falls back to normal tool row
    expect(container.querySelector('[data-event-id="tc-agy-bad"].ask-question-timeline-card')).toBeNull();
    expect(container.textContent).toContain('ask_question');
  });

  it('renders raw "Run ask_question" and inline-JSON tool.call as AskQuestionTimelineCard outside tool groups, while keeping "Run echo ask_question" in tool rows', () => {
    showToolCallsPref.value = false;
    localStorage.setItem('imcodes_chat_show_tool_calls', 'false');
    const onAskAnswer = vi.fn(() => true);
    const events: TimelineEvent[] = [
      {
        eventId: 'tc-run-done',
        sessionId: 'deck_proj_brain',
        ts: 1_700_000_001_000,
        seq: 1,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.call',
        payload: {
          tool: 'Run ask_question',
          toolCallId: 'tc-run-done-1',
          input: { question: 'Earlier question?', options: ['One', 'Two'] },
        },
      },
      {
        eventId: 'tr-run-done',
        sessionId: 'deck_proj_brain',
        ts: 1_700_000_001_200,
        seq: 2,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.result',
        payload: { toolCallId: 'tc-run-done-1', output: 'One' },
      },
      {
        eventId: 'tc-echo-ask',
        sessionId: 'deck_proj_brain',
        ts: 1_700_000_001_400,
        seq: 3,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.call',
        payload: { tool: 'Run echo ask_question', input: '{"question":"ignored"}' },
      },
      {
        eventId: 'tc-run-inline',
        sessionId: 'deck_proj_brain',
        ts: 1_700_000_002_000,
        seq: 4,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.call',
        payload: {
          tool: 'Run ask_question {"is_multi_select":false,"options":["Local","Remote"],"question":"Target host?"}',
          toolCallId: 'tc-run-inline-1',
        },
      },
    ];

    try {
      const { container } = render(
        <ChatView
          events={events}
          loading={false}
          onAskAnswer={onAskAnswer}
        />,
      );

      // Merged historical "Run ask_question" still renders as a read-only card
      const doneCard = container.querySelector('[data-event-id="tc-run-done"].ask-question-timeline-card');
      expect(doneCard).not.toBeNull();
      expect(doneCard?.textContent).toContain('Earlier question?');
      expect(doneCard?.querySelector('button.ask-btn-submit')).toBeNull();

      // "Run echo ask_question" is NOT treated as an interactive question card
      expect(container.querySelector('[data-event-id="tc-echo-ask"].ask-question-timeline-card')).toBeNull();

      // Trailing "Run ask_question {...}" renders as interactive card even in Simple view
      const liveCard = container.querySelector('[data-event-id="tc-run-inline"].ask-question-timeline-card');
      expect(liveCard).not.toBeNull();
      expect(liveCard?.textContent).toContain('Target host?');
      const radios = liveCard!.querySelectorAll('input[type="radio"]');
      expect(radios.length).toBe(2);
      fireEvent.click(radios[1]!);
      fireEvent.click(liveCard!.querySelector('button.ask-btn-submit')!);
      expect(onAskAnswer).toHaveBeenCalledWith('tc-run-inline-1', 'Remote', 'tc-run-inline');
    } finally {
      localStorage.removeItem('imcodes_chat_show_tool_calls');
    }
  });

  it('deduplicates tool.call + ask.question sharing the same toolUseId in either order and keeps the canonical ask.question card interactive', () => {
    const onAskAnswer = vi.fn(() => true);
    const makeToolAsk = (eventId: string): TimelineEvent => ({
      eventId,
      sessionId: 'deck_proj_brain',
      ts: 1_700_000_001_000,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: {
        tool: 'ask_question',
        toolCallId: 'tu-shared',
        input: { question: 'Choose env', options: ['Dev', 'Prod'] },
      },
    });
    const canonicalAsk = makeAskEvent('ask-canonical', [
      { header: 'Env', question: 'Choose env', options: [{ label: 'Dev' }, { label: 'Prod' }] },
    ], 'tu-shared', 1_700_000_001_100);
    const trailingStatus: TimelineEvent = {
      eventId: 'st-1',
      sessionId: 'deck_proj_brain',
      ts: 1_700_000_001_200,
      seq: 3,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'agent.status',
      payload: { status: 'waiting' },
    };

    for (const events of [
      [makeToolAsk('tc-first'), canonicalAsk, trailingStatus],
      [canonicalAsk, makeToolAsk('tc-second'), trailingStatus],
    ]) {
      cleanup();
      const { container } = render(
        <ChatView
          events={events}
          loading={false}
          onAskAnswer={onAskAnswer}
        />,
      );
      const cards = container.querySelectorAll('.ask-question-timeline-card');
      expect(cards.length).toBe(1);
      expect(cards[0]?.getAttribute('data-event-id')).toBe('ask-canonical');
      expect(cards[0]?.querySelectorAll('input[type="radio"]').length).toBe(2);
      expect(cards[0]?.querySelector('button.ask-btn-submit')).not.toBeNull();
    }

    const activeCard = document.querySelector('[data-event-id="ask-canonical"]')!;
    fireEvent.click(activeCard.querySelectorAll('input[type="radio"]')[1]!);
    fireEvent.click(activeCard.querySelector('button.ask-btn-submit')!);
    expect(onAskAnswer).toHaveBeenCalledWith('tu-shared', '[Env] Prod', 'ask-canonical');
  });

  it('renders unanswered ask.question in-flow at the bottom of .chat-view with interactive highlight border, keeps single instance on delayed pre-ask text / non-answer events, and restores inline read-only after submit', () => {
    const onAskAnswer = vi.fn(() => true);
    const events: TimelineEvent[] = [
      makeTextEvent('u-prev', 'user.message', 'Start', false, 1_700_000_000_000),
      makeAskEvent('ask-docked', [
        {
          header: 'Choice',
          question: 'Pick rollout strategy',
          options: [{ label: 'Canary' }, { label: 'All-at-once' }],
        },
      ], 'tu-docked', 1_700_000_001_000),
      // Legacy 59ms delayed pre-ask assistant text + non-answer memory.compression
      makeTextEvent('a-59ms', 'assistant.text', 'Checking config first...', false, 1_700_000_001_059),
      {
        eventId: 'mc-1',
        sessionId: 'deck_proj_brain',
        ts: 1_700_000_001_200,
        seq: 99,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'memory.compression',
        payload: {},
      },
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );

    const chatMain = container.querySelector('.chat-main') as HTMLElement;
    const scrollRegion = container.querySelector('.chat-scroll-region') as HTMLElement;
    const chatView = container.querySelector('.chat-view') as HTMLElement;
    expect(chatMain).not.toBeNull();
    expect(scrollRegion).not.toBeNull();
    expect(chatView).not.toBeNull();
    // Pending dock lives directly at the bottom of .chat-view (after trailing messages)
    const dock = chatView.querySelector(':scope > [data-testid="chat-pending-ask-dock"].chat-pending-ask-dock');
    expect(dock).not.toBeNull();
    expect(chatMain.querySelector(':scope > [data-testid="chat-pending-ask-dock"]')).toBeNull();
    expect(scrollRegion.querySelector(':scope > .chat-view > [data-testid="chat-pending-ask-dock"]')).toBe(dock);
    const dockedCard = dock!.querySelector('[data-event-id="ask-docked"].ask-question-timeline-card.ask-question-timeline-card-interactive');
    expect(dockedCard).not.toBeNull();
    // Scrollable timeline must not duplicate ask-docked while pending, and dock sits after trailing messages
    expect(container.querySelectorAll('[data-event-id="ask-docked"]')).toHaveLength(1);
    const a59El = chatView.querySelector('[data-event-id="a-59ms"]');
    expect(a59El).not.toBeNull();
    expect(Boolean(a59El!.compareDocumentPosition(dock!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    const radios = dockedCard!.querySelectorAll('input[type="radio"]');
    fireEvent.click(radios[0]!);
    fireEvent.click(dockedCard!.querySelector('button.ask-btn-submit')!);

    expect(onAskAnswer).toHaveBeenCalledWith('tu-docked', '[Choice] Canary', 'ask-docked');
    // Dock disappears and the card transitions to compact non-interactive answered card with submitted text
    expect(container.querySelector('.chat-pending-ask-dock')).toBeNull();
    const settledCard = container.querySelector('.chat-view [data-event-id="ask-docked"].ask-question-timeline-card');
    expect(settledCard).not.toBeNull();
    expect(settledCard?.classList.contains('ask-question-timeline-card-interactive')).toBe(false);
    expect(settledCard?.classList.contains('ask-question-timeline-card-compact')).toBe(true);
    expect(settledCard?.classList.contains('ask-question-timeline-card-answered')).toBe(true);
    expect(settledCard?.getAttribute('data-ask-state')).toBe('answered');
    const settledBadge = settledCard?.querySelector('.ask-question-compact-badge');
    expect(settledBadge?.textContent).toBe('Answered');
    expect(settledBadge?.classList.contains('is-unanswered')).toBe(false);
    expect(settledCard?.querySelector('.ask-question-compact-answer')?.textContent).toBe('[Choice] Canary');
    expect(settledCard?.textContent).not.toContain('All-at-once');
    expect(settledCard?.querySelector('input')).toBeNull();
    expect(settledCard?.querySelector('button')).toBeNull();
    expect(settledCard?.querySelector('label')).toBeNull();
    expect(settledCard?.querySelector('.ask-question-timeline-options')).toBeNull();
  });

  it('does not let .chat-view onKeyDown intercept End/Home/Arrow/Space keys inside .ask-custom-input or radio/checkbox controls', () => {
    const events: TimelineEvent[] = [
      makeTextEvent('u-prev', 'user.message', 'Earlier context', false, 1_700_000_000_000),
      makeAskEvent('ask-kb', [
        {
          header: 'Scope',
          question: 'Pick scope',
          options: [{ label: 'Web' }, { label: 'Daemon' }],
        },
      ], 'tu-kb', 1_700_000_001_000),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        onAskAnswer={vi.fn(() => true)}
      />,
    );

    const chatView = container.querySelector('.chat-view') as HTMLElement;
    const dock = container.querySelector('.chat-pending-ask-dock') as HTMLElement;
    const customInput = dock.querySelector('input.ask-custom-input') as HTMLInputElement;
    const radioInput = dock.querySelector('input[type="radio"]') as HTMLInputElement;
    expect(customInput).not.toBeNull();
    expect(radioInput).not.toBeNull();

    for (const key of ['End', 'Home', 'ArrowUp', 'ArrowDown', ' ']) {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      const notPrevented = customInput.dispatchEvent(ev);
      expect(notPrevented).toBe(true);
      expect(ev.defaultPrevented).toBe(false);
    }

    const radioSpace = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    expect(radioInput.dispatchEvent(radioSpace)).toBe(true);
    expect(radioSpace.defaultPrevented).toBe(false);

    // End directly on .chat-view still triggers scroll-to-bottom preventDefault
    const chatEnd = new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true });
    chatView.dispatchEvent(chatEnd);
    expect(chatEnd.defaultPrevented).toBe(true);
  });

  it('preserves native contextmenu on interactive ask card inputs while keeping custom contextmenu for normal messages', () => {
    const hadTouchStart = 'ontouchstart' in window;
    const originalTouchStart = (window as Window & { ontouchstart?: unknown }).ontouchstart;
    if (hadTouchStart) delete (window as Window & { ontouchstart?: unknown }).ontouchstart;
    try {
      const events: TimelineEvent[] = [
        makeTextEvent('u-prev', 'user.message', 'Earlier message', false, 1_700_000_000_000),
        makeAskEvent('ask-ctx', [
          {
            header: 'Scope',
            question: 'Pick scope',
            options: [{ label: 'Web' }, { label: 'Daemon' }],
          },
        ], 'tu-ctx', 1_700_000_001_000),
      ];

      const { container } = render(
        <ChatView
          events={events}
          loading={false}
          onAskAnswer={vi.fn(() => true)}
        />,
      );

      const customInput = container.querySelector('.chat-pending-ask-dock input.ask-custom-input') as HTMLInputElement;
      const normalMsg = container.querySelector('.chat-view [data-event-id="u-prev"]') as HTMLElement;
      expect(customInput).not.toBeNull();
      expect(normalMsg).not.toBeNull();

      const inputCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      expect(customInput.dispatchEvent(inputCtx)).toBe(true);
      expect(inputCtx.defaultPrevented).toBe(false);
      expect(container.querySelector('.chat-sel-menu')).toBeNull();
      expect(container.querySelector('.chat-highlight')).toBeNull();

      const msgCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      expect(normalMsg.dispatchEvent(msgCtx)).toBe(false);
      expect(msgCtx.defaultPrevented).toBe(true);
    } finally {
      if (hadTouchStart) (window as Window & { ontouchstart?: unknown }).ontouchstart = originalTouchStart;
    }
  });

  it('never mounts the bottom ask dock in preview mode or read-only shared view without onAskAnswer', () => {
    const events = [
      makeAskEvent('ask-ro', [{ question: 'Pick?', options: [{ label: 'A' }] }], 'tu-ro', 1_700_000_001_000),
    ];

    const previewRender = render(<ChatView events={events} loading={false} preview onAskAnswer={vi.fn()} />);
    expect(previewRender.container.querySelector('.chat-pending-ask-dock')).toBeNull();
    expect(previewRender.container.querySelector('.ask-question-timeline-card-interactive')).toBeNull();
    cleanup();

    const readOnlyRender = render(<ChatView events={events} loading={false} />);
    expect(readOnlyRender.container.querySelector('.chat-pending-ask-dock')).toBeNull();
    expect(readOnlyRender.container.querySelector('.ask-question-timeline-card-interactive')).toBeNull();
  });
});

describe('isAskQuestionSessionVisible', () => {
  const baseState: AskQuestionSessionVisibilityState = {
    chatObscured: false,
    isMobile: false,
    activeSession: 'deck_proj_brain',
    defaultViewMode: 'terminal',
    viewModes: { deck_proj_brain: 'chat' },
    openSubSessionIds: new Set(['sub-1']),
    hasMaximizedSubSession: false,
    subSessions: [{ id: 'sub-1', sessionName: 'deck_sub_1' }],
    subSessionViewModes: { deck_sub_1: 'chat' },
  };

  it('suppresses modal when the user is viewing that main session in chat mode', () => {
    expect(isAskQuestionSessionVisible('deck_proj_brain', baseState)).toBe(true);
  });

  it('pops up modal when the user is viewing a different main session', () => {
    expect(isAskQuestionSessionVisible('deck_other_brain', baseState)).toBe(false);
  });

  it('pops up modal when the main session is in terminal view mode', () => {
    expect(
      isAskQuestionSessionVisible('deck_proj_brain', {
        ...baseState,
        viewModes: { deck_proj_brain: 'terminal' },
      }),
    ).toBe(false);
  });

  it('pops up modal when chat is obscured by another page, dashboard, or remote desktop', () => {
    expect(
      isAskQuestionSessionVisible('deck_proj_brain', {
        ...baseState,
        chatObscured: true,
      }),
    ).toBe(false);
  });

  it('suppresses modal for an open visible sub-session in chat mode, and pops up when closed or in terminal mode', () => {
    expect(isAskQuestionSessionVisible('deck_sub_1', baseState)).toBe(true);
    expect(
      isAskQuestionSessionVisible('deck_sub_1', {
        ...baseState,
        openSubSessionIds: new Set(),
      }),
    ).toBe(false);
    expect(
      isAskQuestionSessionVisible('deck_sub_1', {
        ...baseState,
        subSessionViewModes: { deck_sub_1: 'terminal' },
      }),
    ).toBe(false);
  });

  it('pops up modal for the main session when covered by an open mobile or maximized sub-session', () => {
    expect(
      isAskQuestionSessionVisible('deck_proj_brain', {
        ...baseState,
        isMobile: true,
      }),
    ).toBe(false);
    expect(
      isAskQuestionSessionVisible('deck_proj_brain', {
        ...baseState,
        hasMaximizedSubSession: true,
      }),
    ).toBe(false);
  });

  it('suppresses modal on desktop for transport main sessions via activeSessionViewMode even with defaultViewMode terminal or stale viewModes', () => {
    expect(
      isAskQuestionSessionVisible('deck_proj_brain', {
        ...baseState,
        defaultViewMode: 'terminal',
        viewModes: {},
        activeSessionViewMode: 'chat',
      }),
    ).toBe(true);
    expect(
      isAskQuestionSessionVisible('deck_proj_brain', {
        ...baseState,
        defaultViewMode: 'terminal',
        viewModes: { deck_proj_brain: 'terminal' },
        activeSessionViewMode: 'chat',
      }),
    ).toBe(true);
    expect(
      isAskQuestionSessionVisible('deck_proj_brain', {
        ...baseState,
        defaultViewMode: 'terminal',
        viewModes: {},
        activeSessionViewMode: 'terminal',
      }),
    ).toBe(false);
  });

  it('suppresses modal for visible pinned sub-sessions in chat mode without hiding the desktop main session', () => {
    const pinnedState: AskQuestionSessionVisibilityState = {
      ...baseState,
      openSubSessionIds: new Set(),
      pinnedSubSessions: [
        { sessionName: 'deck_sub_pinned_chat', viewMode: 'chat' },
        { sessionName: 'deck_sub_pinned_term', viewMode: 'terminal' },
      ],
    };
    expect(isAskQuestionSessionVisible('deck_sub_pinned_chat', pinnedState)).toBe(true);
    expect(isAskQuestionSessionVisible('deck_sub_pinned_term', pinnedState)).toBe(false);
    expect(isAskQuestionSessionVisible('deck_proj_brain', pinnedState)).toBe(true);
    expect(
      isAskQuestionSessionVisible('deck_sub_pinned_chat', {
        ...pinnedState,
        pinnedSubSessions: [],
      }),
    ).toBe(false);
  });
});

describe('ask.question timeline card option clickability & indicators', () => {
  it('selects single-select and toggles multi-select options by clicking visible label/description/indicator and submits cleanly', () => {
    const onAskAnswer = vi.fn(() => true);
    const events = [
      makeAskEvent('ask-click', [
        {
          header: 'Engine',
          question: 'Choose runtime',
          options: [
            { label: 'Node', description: 'V8 runtime' },
            { label: 'Bun', description: 'JavaScriptCore runtime' },
          ],
        },
        {
          header: 'Flags',
          question: 'Pick flags',
          multiSelect: true,
          options: [
            { label: 'Strict', description: 'Enable strict checks' },
            { label: 'Verbose', description: 'Detailed output' },
          ],
        },
      ], 'tu-click'),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );

    const card = container.querySelector('[data-event-id="ask-click"].ask-question-timeline-card-interactive')!;
    expect(card).not.toBeNull();

    const options = Array.from(card.querySelectorAll('label.ask-option.ask-question-timeline-option'));
    expect(options.length).toBe(4);
    for (const optEl of options) {
      expect(optEl.querySelector('.ask-option-indicator')).not.toBeNull();
      expect(optEl.querySelector('.ask-option-content .ask-option-label')).not.toBeNull();
    }

    // Click visible description span on option 1 ("Bun" -> "JavaScriptCore runtime")
    fireEvent.click(screen.getByText('JavaScriptCore runtime'));
    expect(options[1]!.classList.contains('ask-option-selected')).toBe(true);
    expect((options[1]!.querySelector('input') as HTMLInputElement).checked).toBe(true);
    expect(options[0]!.classList.contains('ask-option-selected')).toBe(false);

    // Click label text on multi-select options ("Strict" and "Verbose"), then toggle "Strict" off
    fireEvent.click(screen.getByText('Strict'));
    fireEvent.click(screen.getByText('Verbose'));
    expect(options[2]!.classList.contains('ask-option-selected')).toBe(true);
    expect(options[3]!.classList.contains('ask-option-selected')).toBe(true);
    // Single-select question 0 stayed untouched
    expect(options[1]!.classList.contains('ask-option-selected')).toBe(true);

    fireEvent.click(screen.getByText('Strict'));
    expect(options[2]!.classList.contains('ask-option-selected')).toBe(false);
    expect(options[3]!.classList.contains('ask-option-selected')).toBe(true);

    fireEvent.click(card.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onAskAnswer).toHaveBeenCalledWith('tu-click', '[Engine] Bun\n[Flags] Verbose', 'ask-click');
  });

  it('keeps answered/read-only cards strictly compact and non-interactive without options, labels, indicators, or inputs', () => {
    const events = [
      makeAskEvent('ask-ro', [
        {
          header: 'Done',
          question: 'Already answered',
          options: [
            { label: 'Alpha', description: 'First choice' },
            { label: 'Beta', description: 'Second choice' },
          ],
        },
      ]),
      makeTextEvent('u-ro', 'user.message', 'Alpha'),
    ];

    const { container } = render(<ChatView events={events} loading={false} />);
    const card = container.querySelector('[data-event-id="ask-ro"].ask-question-timeline-card')!;
    expect(card.classList.contains('ask-question-timeline-card-interactive')).toBe(false);
    expect(card.classList.contains('ask-question-timeline-card-compact')).toBe(true);
    expect(card.classList.contains('ask-question-timeline-card-answered')).toBe(true);
    expect(card.getAttribute('data-ask-state')).toBe('answered');
    expect(card.querySelectorAll('input').length).toBe(0);
    expect(card.querySelectorAll('button').length).toBe(0);
    expect(card.querySelectorAll('label').length).toBe(0);
    expect(card.querySelectorAll('.ask-option-indicator').length).toBe(0);
    expect(card.querySelectorAll('.ask-question-timeline-options').length).toBe(0);
    expect(card.querySelectorAll('.ask-question-timeline-option').length).toBe(0);
    expect(card.querySelector('.ask-question-compact-question')?.textContent).toBe('Already answered');
    expect(card.querySelector('.ask-question-compact-answer')?.textContent).toBe('Alpha');
    expect(card.textContent).not.toContain('Second choice');
  });

  it('does not open the chat selection menu or highlight on coarse-pointer touch long-press inside an interactive ask card (with ordinary message positive control)', async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === '(pointer: coarse)',
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    vi.useFakeTimers();
    try {
      const events = [
        makeTextEvent('a-normal', 'assistant.text', 'Ordinary assistant message', false, 1_700_000_000_000),
        makeAskEvent('ask-touch', [
          {
            header: 'Touch',
            question: 'Pick one on mobile',
            options: [{ label: 'Alpha', description: 'Tap or hold' }],
          },
        ], 'tu-touch', 1_700_000_001_000),
      ];
      const { container } = render(
        <ChatView
          events={events}
          loading={false}
          onAskAnswer={vi.fn(() => true)}
        />,
      );

      // Positive control: long-pressing a normal chat assistant message opens .chat-sel-menu + .chat-highlight
      const assistantBubble = container.querySelector('.chat-assistant[data-event-id="a-normal"]')!;
      expect(assistantBubble).not.toBeNull();
      fireEvent.touchStart(assistantBubble, { touches: [{ clientX: 20, clientY: 20 }] });
      await vi.advanceTimersByTimeAsync(700);
      expect(container.querySelectorAll('.chat-sel-menu').length).toBe(1);
      expect(container.querySelectorAll('.chat-highlight').length).toBe(1);

      cleanup();

      // Target: long-pressing an interactive ask.question option must NOT open .chat-sel-menu or add .chat-highlight
      const view2 = render(
        <ChatView
          events={events}
          loading={false}
          onAskAnswer={vi.fn(() => true)}
        />,
      );
      const label = view2.container.querySelector('[data-event-id="ask-touch"] label.ask-option')!;
      fireEvent.touchStart(label, { touches: [{ clientX: 20, clientY: 20 }] });
      await vi.advanceTimersByTimeAsync(700);
      expect(view2.container.querySelectorAll('.chat-sel-menu').length).toBe(0);
      expect(view2.container.querySelectorAll('.chat-highlight').length).toBe(0);
    } finally {
      vi.useRealTimers();
      window.matchMedia = origMatchMedia;
    }
  });

  it('auto-preselects recommended options in inline AskQuestionTimelineCard, supports direct one-click submit, and preserves manual edits across re-renders', () => {
    const onAskAnswer = vi.fn(() => true);
    const events1 = [
      makeAskEvent('ask-rec-1', [
        {
          header: 'Action',
          question: 'Proceed with migration?',
          options: [
            { label: 'Not recommended' },
            { label: '（推荐）安全迁移' },
            { label: 'Skip migration' },
          ],
        },
        {
          header: 'Flags',
          question: 'Select flags',
          multiSelect: true,
          options: [
            { label: '(Recommended) Backup' },
            { label: 'Dry run' },
            { label: 'Verify [Recommended]' },
          ],
        },
        {
          header: 'Plain',
          question: 'Optional pick',
          options: [{ label: 'One' }, { label: 'Two' }],
        },
      ], 'tu-rec-inline-1', 1_700_000_001_000),
    ];

    const { container, rerender } = render(
      <ChatView
        events={events1}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );

    const card1 = container.querySelector('[data-event-id="ask-rec-1"]')!;
    const radios1 = Array.from(card1.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    expect(radios1.map((r) => r.checked)).toEqual([false, true, false, false, false]);

    const checkboxes1 = Array.from(card1.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    expect(checkboxes1.map((c) => c.checked)).toEqual([true, false, true]);

    // User changes selection, then parent re-renders with identical eventId -> user selection stays intact
    fireEvent.click(radios1[2]!);
    fireEvent.click(checkboxes1[0]!);
    rerender(
      <ChatView
        events={[...events1]}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );
    const card1After = container.querySelector('[data-event-id="ask-rec-1"]')!;
    expect((card1After.querySelectorAll('input[type="radio"]')[2] as HTMLInputElement).checked).toBe(true);
    expect((card1After.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement).checked).toBe(false);
    expect((card1After.querySelectorAll('input[type="checkbox"]')[2] as HTMLInputElement).checked).toBe(true);

    // New inline ask.question eventId initializes directly to its recommended option and submits cleanly on click
    const events2 = [
      ...events1,
      makeTextEvent('u-rec-1', 'user.message', 'Skip migration', false, 1_700_000_002_000),
      makeAskEvent('ask-rec-2', [
        {
          header: 'Restart',
          question: 'Restart worker?',
          options: [
            { label: 'Restart now', recommended: true },
            { label: 'Later' },
          ],
        },
      ], 'tu-rec-inline-2', 1_700_000_003_000),
    ];
    rerender(
      <ChatView
        events={events2}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );
    const card2 = container.querySelector('[data-event-id="ask-rec-2"]')!;
    const radios2 = Array.from(card2.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
    expect(radios2.map((r) => r.checked)).toEqual([true, false]);

    fireEvent.click(card2.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onAskAnswer).toHaveBeenCalledWith('tu-rec-inline-2', '[Restart] Restart now', 'ask-rec-2');

    // P0 #1: Single-select recommended option can be cleared so custom text submits alone in AskQuestionTimelineCard
    const eventsClear = [
      makeAskEvent('ask-rec-clear', [
        {
          header: 'Choice',
          question: 'Pick or type custom',
          options: [
            { label: '(Recommended) Default path' },
            { label: 'Alt path' },
          ],
        },
      ], 'tu-rec-clear', 1_700_000_004_000),
    ];
    rerender(
      <ChatView
        events={eventsClear}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );
    const cardClear = container.querySelector('[data-event-id="ask-rec-clear"]')!;
    const clearBtn = cardClear.querySelector('button.ask-btn-clear') as HTMLButtonElement | null;
    expect(clearBtn).not.toBeNull();
    fireEvent.click(clearBtn!);
    expect(
      Array.from(cardClear.querySelectorAll('input[type="radio"]')).every((r) => !(r as HTMLInputElement).checked),
    ).toBe(true);
    expect(cardClear.querySelector('button.ask-btn-clear')).toBeNull();
    fireEvent.input(cardClear.querySelector('input.ask-custom-input') as HTMLInputElement, {
      target: { value: 'Only my custom answer' },
    });
    fireEvent.click(cardClear.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onAskAnswer).toHaveBeenLastCalledWith('tu-rec-clear', '[Choice] Only my custom answer', 'ask-rec-clear');

    // P0 #2: Same eventId and question count with updated/moved recommended options resets selection cleanly
    const eventsSameId1 = [
      makeAskEvent('ask-same-id', [
        {
          header: 'Env',
          question: 'Choose env',
          options: [
            { label: '(Recommended) Dev' },
            { label: 'Staging' },
          ],
        },
      ], 'tu-same-inline', 1_700_000_005_000),
    ];
    rerender(
      <ChatView
        events={eventsSameId1}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );
    const sameCard1 = container.querySelector('[data-event-id="ask-same-id"]')!;
    expect(
      Array.from(sameCard1.querySelectorAll('input[type="radio"]')).map((r) => (r as HTMLInputElement).checked),
    ).toEqual([true, false]);

    const eventsSameId2 = [
      makeAskEvent('ask-same-id', [
        {
          header: 'Env',
          question: 'Choose env',
          options: [
            { label: 'Dev' },
            { label: '(Recommended) Staging' },
          ],
        },
      ], 'tu-same-inline', 1_700_000_005_000),
    ];
    rerender(
      <ChatView
        events={eventsSameId2}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );
    const sameCard2 = container.querySelector('[data-event-id="ask-same-id"]')!;
    expect(
      Array.from(sameCard2.querySelectorAll('input[type="radio"]')).map((r) => (r as HTMLInputElement).checked),
    ).toEqual([false, true]);
    fireEvent.click(sameCard2.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onAskAnswer).toHaveBeenLastCalledWith('tu-same-inline', '[Env] (Recommended) Staging', 'ask-same-id');

    // Same eventId transitioning from unrecommended -> recommended also applies recommendation cleanly
    rerender(
      <ChatView
        events={[
          makeAskEvent('ask-same-unrec', [
            {
              header: 'Step',
              question: 'Next step?',
              options: [{ label: 'Alpha' }, { label: 'Beta' }],
            },
          ], 'tu-same-unrec', 1_700_000_006_000),
        ]}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );
    expect(
      Array.from(container.querySelectorAll('[data-event-id="ask-same-unrec"] input[type="radio"]'))
        .map((r) => (r as HTMLInputElement).checked),
    ).toEqual([false, false]);

    rerender(
      <ChatView
        events={[
          makeAskEvent('ask-same-unrec', [
            {
              header: 'Step',
              question: 'Next step?',
              options: [{ label: 'Alpha' }, { label: '（推荐）Beta' }],
            },
          ], 'tu-same-unrec', 1_700_000_006_000),
        ]}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );
    expect(
      Array.from(container.querySelectorAll('[data-event-id="ask-same-unrec"] input[type="radio"]'))
        .map((r) => (r as HTMLInputElement).checked),
    ).toEqual([false, true]);
  });

  it('immediately submits updated recommendation on the first render BEFORE post-paint useEffect flushes in AskQuestionTimelineCard', () => {
    const onAskAnswer = vi.fn(() => true);
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      preactRender(
        <ChatView
          events={[
            makeAskEvent('ask-pre-effect', [
              {
                header: 'Mode',
                question: 'Pick mode',
                options: [{ label: '(Recommended) Fast' }, { label: 'Safe' }],
              },
            ], 'tu-pre-inline', 1_700_000_007_000),
          ]}
          loading={false}
          onAskAnswer={onAskAnswer}
        />,
        host,
      );

      // Update options under same eventId + question count WITHOUT flushing Preact post-paint useEffect
      preactRender(
        <ChatView
          events={[
            makeAskEvent('ask-pre-effect', [
              {
                header: 'Mode',
                question: 'Pick mode',
                options: [{ label: 'Fast' }, { label: '(Recommended) Safe' }],
              },
            ], 'tu-pre-inline', 1_700_000_007_000),
          ]}
          loading={false}
          onAskAnswer={onAskAnswer}
        />,
        host,
      );

      const card = host.querySelector('[data-event-id="ask-pre-effect"]')!;
      expect(card.textContent).toContain('(Recommended) Safe');
      const radios = Array.from(card.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
      expect(radios.map((r) => r.checked)).toEqual([false, true]);
      const submitBtn = card.querySelector('button.ask-btn-submit') as HTMLButtonElement;
      submitBtn.click();
      expect(onAskAnswer).toHaveBeenCalledTimes(1);
      expect(onAskAnswer).toHaveBeenCalledWith('tu-pre-inline', '[Mode] (Recommended) Safe', 'ask-pre-effect');
    } finally {
      preactRender(null, host);
      host.remove();
    }
  });

  it('keeps a manual clear made before delayed post-paint useEffect flushes in AskQuestionTimelineCard', async () => {
    const onAskAnswer = vi.fn(() => true);
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      preactRender(
        <ChatView
          events={[
            makeAskEvent('ask-pre-clear', [
              {
                header: 'Mode',
                question: 'Pick mode',
                options: [{ label: '(Recommended) Fast' }, { label: 'Safe' }],
              },
            ], 'tu-pre-clear-inline', 1_700_000_008_000),
          ]}
          loading={false}
          onAskAnswer={onAskAnswer}
        />,
        host,
      );

      preactRender(
        <ChatView
          events={[
            makeAskEvent('ask-pre-clear', [
              {
                header: 'Mode',
                question: 'Pick mode',
                options: [{ label: 'Fast' }, { label: '(Recommended) Safe' }],
              },
            ], 'tu-pre-clear-inline', 1_700_000_008_000),
          ]}
          loading={false}
          onAskAnswer={onAskAnswer}
        />,
        host,
      );

      const cardBefore = host.querySelector('[data-event-id="ask-pre-clear"]')!;
      const clearBtn = cardBefore.querySelector('button.ask-btn-clear') as HTMLButtonElement;
      expect(clearBtn).not.toBeNull();
      clearBtn.click();
      fireEvent.input(cardBefore.querySelector('input.ask-custom-input') as HTMLInputElement, {
        target: { value: 'inline custom only' },
      });

      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      const cardAfter = host.querySelector('[data-event-id="ask-pre-clear"]')!;
      expect(
        Array.from(cardAfter.querySelectorAll('input[type="radio"]')).every((r) => !(r as HTMLInputElement).checked),
      ).toBe(true);
      expect(cardAfter.querySelector('button.ask-btn-clear')).toBeNull();

      (cardAfter.querySelector('button.ask-btn-submit') as HTMLButtonElement).click();
      expect(onAskAnswer).toHaveBeenCalledTimes(1);
      expect(onAskAnswer).toHaveBeenCalledWith('tu-pre-clear-inline', '[Mode] inline custom only', 'ask-pre-clear');
    } finally {
      preactRender(null, host);
      host.remove();
    }
  });

  it('renders AskQuestionTimelineCard multi-question grid + mobile pager while preserving all answers on submit', () => {
    const onAskAnswer = vi.fn(() => true);
    const { container } = render(
      <ChatView
        events={[
          makeAskEvent('ask-multi-inline', [
            {
              header: 'Storage',
              question: 'Choose backend',
              options: [{ label: 'S3' }, { label: 'Local' }],
            },
            {
              header: 'Region',
              question: 'Custom region',
            },
            {
              header: 'Mode',
              question: 'Sync mode',
              options: [{ label: '(Recommended) Async' }, { label: 'Sync' }],
            },
          ], 'tu-multi-inline', 1_700_000_009_000),
        ]}
        loading={false}
        onAskAnswer={onAskAnswer}
      />,
    );

    const card = container.querySelector('[data-event-id="ask-multi-inline"].ask-question-timeline-card-interactive.is-multi-questions')!;
    expect(card).not.toBeNull();
    const list = card.querySelector('.ask-question-timeline-list.ask-questions-grid.is-multi')!;
    expect(list).not.toBeNull();
    expect(card.querySelector('.ask-question-pager .ask-pager-counter')?.textContent).toBe('1 / 3');

    fireEvent.click(card.querySelectorAll('label.ask-option')[1]!); // Local
    const nextBtn = card.querySelector('.ask-question-pager .ask-pager-btn.is-next') as HTMLButtonElement;
    fireEvent.click(nextBtn);
    expect(card.querySelector('.ask-question-pager .ask-pager-counter')?.textContent).toBe('2 / 3');
    expect(list.getAttribute('data-active-index')).toBe('1');

    const inputs = card.querySelectorAll('input.ask-custom-input');
    fireEvent.input(inputs[1] as HTMLInputElement, { target: { value: 'ap-east-1' } });
    fireEvent.click(nextBtn);
    expect(card.querySelector('.ask-question-pager .ask-pager-counter')?.textContent).toBe('3 / 3');

    fireEvent.click(card.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onAskAnswer).toHaveBeenCalledTimes(1);
    expect(onAskAnswer).toHaveBeenCalledWith(
      'tu-multi-inline',
      '[Storage] Local\n[Region] ap-east-1\n[Mode] (Recommended) Async',
      'ask-multi-inline',
    );
  });

  it('keeps popup-dismissed ("d") blocking and nonBlocking questions interactive in ChatView & dock while keeping inline-cancelled ("i") and answered ("a") closed', () => {
    localStorage.clear();
    const sessionId = 'deck_sub_reopen';
    const serverId = 'srv-reopen';
    const scope = buildAskQuestionDismissScope('user-1', serverId);

    const blockingEvent: TimelineEvent = {
      ...makeAskEvent('ask-reopen-block', [{ question: 'Blocking choice?', options: [{ label: 'A' }, { label: 'B' }] }], 'tu-reopen-block', 1_700_000_010_000),
      sessionId,
    };
    const asyncEvent: TimelineEvent = {
      ...makeAskEvent('ask-reopen-async', [{ question: 'Async choice?', options: [{ label: 'B' }, { label: 'C' }] }], 'tu-reopen-async', 1_700_000_011_000),
      sessionId,
      payload: {
        ...makeAskEvent('ask-reopen-async', [{ question: 'Async choice?', options: [{ label: 'B' }, { label: 'C' }] }], 'tu-reopen-async', 1_700_000_011_000).payload,
        nonBlocking: true,
      },
    };
    const inlineClosedEvent: TimelineEvent = {
      ...makeAskEvent('ask-reopen-inline', [{ question: 'Inline cancelled?', options: [{ label: 'X' }] }], 'tu-reopen-inline', 1_700_000_009_000),
      sessionId,
      payload: {
        ...makeAskEvent('ask-reopen-inline', [{ question: 'Inline cancelled?', options: [{ label: 'X' }] }], 'tu-reopen-inline', 1_700_000_009_000).payload,
        nonBlocking: true,
      },
    };

    // Simulate legacy ['scope', 'key', 'd'] rows in localStorage (popup dismissed from AskQuestionDialog / older builds)
    // alongside an explicit inline dismissal ('i')
    persistAskQuestionDismissal(scope, getPendingQuestionKey(sessionId, 'tu-reopen-block', 'ask-reopen-block'), 'dismissed');
    persistAskQuestionDismissal(scope, getPendingQuestionKey(sessionId, 'tu-reopen-async', 'ask-reopen-async'), 'dismissed');
    persistAskQuestionDismissal(scope, getPendingQuestionKey(sessionId, 'tu-reopen-inline', 'ask-reopen-inline'), 'inline_dismissed');
    const rehydrated = loadPersistedAskDismissals(scope);
    const onAskAnswer = vi.fn(() => true);

    const { container, rerender } = render(
      <AskQuestionDismissContext.Provider value={{ serverId, closedQuestions: rehydrated, dismiss: vi.fn(), dismissInline: vi.fn() }}>
        <ChatView
          events={[inlineClosedEvent, asyncEvent, blockingEvent]}
          sessionId={sessionId}
          serverId={serverId}
          loading={false}
          onAskAnswer={onAskAnswer}
        />
      </AskQuestionDismissContext.Provider>,
    );

    // Explicitly inline-cancelled card stays compact unanswered
    const inlineClosedCard = container.querySelector('[data-event-id="ask-reopen-inline"]');
    expect(inlineClosedCard?.getAttribute('data-ask-state')).toBe('unanswered');
    expect(inlineClosedCard?.querySelector('.ask-question-compact-badge.is-unanswered')?.textContent).toBe('Cancelled');

    // Popup-dismissed ('d') questions remain interactive in both timeline and dock
    expect(screen.getByTestId('chat-pending-ask-dock')).toBeTruthy();
    for (const id of ['ask-reopen-block', 'ask-reopen-async']) {
      const card = container.querySelector(`[data-event-id="${id}"]`) as HTMLElement | null;
      expect(card?.getAttribute('data-ask-state')).toBe('pending');
      expect(card?.classList.contains('ask-question-timeline-card-interactive')).toBe(true);
      expect(card?.querySelector('button.ask-btn-submit')).not.toBeNull();
    }

    // Answer the popup-dismissed async card inline and upgrade persisted disposition -> 'answered'
    const asyncCard = container.querySelector('.chat-pending-ask-dock [data-event-id="ask-reopen-async"]') as HTMLElement;
    fireEvent.click(asyncCard.querySelectorAll('label.ask-option')[1]!);
    fireEvent.click(asyncCard.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onAskAnswer).toHaveBeenCalledWith('tu-reopen-async', 'C', 'ask-reopen-async');
    const settledAsyncCard = container.querySelector('.chat-view [data-event-id="ask-reopen-async"]') as HTMLElement;
    expect(settledAsyncCard).not.toBeNull();
    expect(settledAsyncCard.getAttribute('data-ask-state')).toBe('answered');
    expect(settledAsyncCard.querySelector('.ask-question-compact-badge')?.textContent).toBe('Answered');
    expect(settledAsyncCard.querySelector('.ask-question-compact-answer')?.textContent).toBe('C');

    // Answer the popup-dismissed blocking card via dock -> hides dock and marks card answered
    const dock = screen.getByTestId('chat-pending-ask-dock');
    fireEvent.click(dock.querySelectorAll('label.ask-option')[0]!);
    fireEvent.click(dock.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onAskAnswer).toHaveBeenCalledWith('tu-reopen-block', 'A', 'ask-reopen-block');
    expect(screen.queryByTestId('chat-pending-ask-dock')).toBeNull();

    // When closedQuestions has 'answered', inline card cleanly renders compact non-interactive
    persistAskQuestionDismissal(scope, getPendingQuestionKey(sessionId, 'tu-reopen-block', 'ask-reopen-block'), 'answered');
    const upgraded = loadPersistedAskDismissals(scope);
    expect(upgraded.get(getPendingQuestionKey(sessionId, 'tu-reopen-block', 'ask-reopen-block'))).toBe('answered');
    rerender(
      <AskQuestionDismissContext.Provider value={{ serverId, closedQuestions: upgraded, dismiss: vi.fn(), dismissInline: vi.fn() }}>
        <ChatView
          events={[inlineClosedEvent, asyncEvent, blockingEvent]}
          sessionId={sessionId}
          serverId={serverId}
          loading={false}
          onAskAnswer={onAskAnswer}
        />
      </AskQuestionDismissContext.Provider>,
    );
    const closedBlockCard = container.querySelector('[data-event-id="ask-reopen-block"]');
    expect(closedBlockCard?.getAttribute('data-ask-state')).toBe('answered');
    expect(closedBlockCard?.querySelector('button.ask-btn-submit')).toBeNull();
    localStorage.clear();
  });

  it('keeps unanswered suppressPush blocking and raw tool.call prompts interactive in ChatView while closing answered or stopped prompts', () => {
    const blockingAsk = makeAskEvent('ask-sup-block', [
      { question: 'Proceed with suppressed blocking?', options: [{ label: 'Continue' }, { label: 'Abort' }] },
    ], 'tu-sup-block', 1_700_000_010_000);
    blockingAsk.payload[TIMELINE_SUPPRESS_PUSH_FIELD] = true;

    const onAskAnswer = vi.fn(() => true);
    const { container, rerender } = render(
      <ChatView events={[blockingAsk]} loading={false} onAskAnswer={onAskAnswer} />,
    );
    const interactiveBlocking = container.querySelector('[data-event-id="ask-sup-block"].ask-question-timeline-card-interactive')!;
    expect(interactiveBlocking).not.toBeNull();
    expect(interactiveBlocking.getAttribute('data-ask-state')).toBe('pending');
    fireEvent.click(interactiveBlocking.querySelectorAll('label.ask-option')[0]!);
    fireEvent.click(interactiveBlocking.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onAskAnswer).toHaveBeenCalledTimes(1);
    expect(onAskAnswer.mock.calls[0]?.slice(0, 2)).toEqual(['tu-sup-block', 'Continue']);

    // Unanswered raw tool.call with suppressPush also stays interactive and submittable in ChatView.
    const rawCallAsk: TimelineEvent = {
      eventId: 'ask-sup-raw',
      sessionId: 'deck_proj_brain',
      ts: 1_700_000_011_000,
      seq: 11,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: {
        tool: 'Run ask_question',
        toolCallId: 'tc-sup-raw-inline',
        [TIMELINE_SUPPRESS_PUSH_FIELD]: true,
        input: { question: 'Raw suppressed inline?', options: ['Alpha', 'Beta'] },
      },
    };
    const onRawAnswer = vi.fn(() => true);
    rerender(<ChatView events={[rawCallAsk]} loading={false} onAskAnswer={onRawAnswer} />);
    const interactiveRaw = container.querySelector('[data-event-id="ask-sup-raw"].ask-question-timeline-card-interactive')!;
    expect(interactiveRaw).not.toBeNull();
    expect(interactiveRaw.getAttribute('data-ask-state')).toBe('pending');
    fireEvent.click(interactiveRaw.querySelectorAll('label.ask-option')[1]!);
    fireEvent.click(interactiveRaw.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onRawAnswer).toHaveBeenCalledTimes(1);
    expect(onRawAnswer.mock.calls[0]?.slice(0, 2)).toEqual(['tc-sup-raw-inline', 'Beta']);

    // Once answered or terminated (session.state: stopped), the same card becomes compact/non-interactive.
    const answeredMsg = makeTextEvent('u-sup-ans', 'user.message', 'Continue', false, 1_700_000_012_000);
    answeredMsg.payload.askToolUseId = 'tu-sup-block';
    rerender(<ChatView events={[blockingAsk, answeredMsg]} loading={false} onAskAnswer={onAskAnswer} />);
    const answeredCard = container.querySelector('[data-event-id="ask-sup-block"]')!;
    expect(answeredCard.classList.contains('ask-question-timeline-card-interactive')).toBe(false);
    expect(answeredCard.getAttribute('data-ask-state')).toBe('answered');

    const stoppedState: TimelineEvent = {
      eventId: 'st-stopped',
      sessionId: 'deck_proj_brain',
      ts: 1_700_000_013_000,
      seq: 13,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'session.state',
      payload: { state: 'stopped' },
    };
    rerender(<ChatView events={[blockingAsk, stoppedState]} loading={false} onAskAnswer={onAskAnswer} />);
    const stoppedCard = container.querySelector('[data-event-id="ask-sup-block"]')!;
    expect(stoppedCard.classList.contains('ask-question-timeline-card-interactive')).toBe(false);
  });

  it('renders AskQuestionTimelineCard (not ToolCallRow) for fallback tool.call from Run mcp_imcodes-memory_ask_user carrying host toolSummary', () => {
    const fallbackAskWithSummary: TimelineEvent = {
      eventId: 'tc-agy-summary-1',
      sessionId: 'deck_aip_brain',
      ts: 1_700_000_020_000,
      seq: 20,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolCallId: 'call_4838477385495512747',
        input: {
          questions: [
            {
              question: 'Confirm pricing formula?',
              header: 'Pricing',
              options: [{ label: 'Formula A (Recommended)' }, { label: 'Formula B' }],
            },
            {
              question: 'Confirm target environment?',
              header: 'Environment',
              options: [{ label: 'Staging' }, { label: 'Prod' }],
            },
          ],
          toolSummary: 'Confirm pricing formula and target environment for 50 QIDD points-zone goods',
        },
      },
    };
    const onAskAnswer = vi.fn(() => true);
    const { container } = render(<ChatView events={[fallbackAskWithSummary]} loading={false} onAskAnswer={onAskAnswer} />);
    const card = container.querySelector('[data-event-id="tc-agy-summary-1"].ask-question-timeline-card-interactive');
    expect(card).not.toBeNull();
    expect(container.querySelector('.tool-call-row')).toBeNull();
    expect(card?.textContent).toContain('Confirm pricing formula?');
    fireEvent.click(card!.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onAskAnswer).toHaveBeenCalledTimes(1);
    expect(onAskAnswer.mock.calls[0]?.[0]).toBe('call_4838477385495512747');
  });

  it('renders AskQuestionTimelineCard for call_mcp_tool ask_user fallback with toolSummary while keeping ordinary call_mcp_tool as ToolCallRow', () => {
    const wrappedAskEvent: TimelineEvent = {
      eventId: 'tc-wrap-summary-1',
      sessionId: 'deck_aip_brain',
      ts: 1_700_000_021_000,
      seq: 21,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: {
        tool: 'call_mcp_tool',
        toolCallId: 'call_wrap_ask_1',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: {
            questions: [
              { question: 'Proceed with wrapped ask_user?', options: [{ label: 'Yes (Recommended)' }, { label: 'No' }] },
            ],
            toolSummary: 'Inner summary',
          },
          toolSummary: 'Outer summary',
        },
      },
    };
    const ordinaryMcpCall: TimelineEvent = {
      eventId: 'tc-wrap-search-1',
      sessionId: 'deck_aip_brain',
      ts: 1_700_000_022_000,
      seq: 22,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: {
        tool: 'call_mcp_tool',
        toolCallId: 'call_wrap_search_1',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'search_memory',
          Arguments: { query: 'test' },
          toolSummary: 'Search project memory',
        },
      },
    };

    const onAskAnswer = vi.fn(() => true);
    const { container } = render(<ChatView events={[ordinaryMcpCall, wrappedAskEvent]} loading={false} onAskAnswer={onAskAnswer} />);
    const askCard = container.querySelector('[data-event-id="tc-wrap-summary-1"].ask-question-timeline-card-interactive');
    expect(askCard).not.toBeNull();
    expect(askCard?.textContent).toContain('Proceed with wrapped ask_user?');
    const regularRows = container.querySelectorAll('.chat-tool');
    expect(regularRows).toHaveLength(1);
    expect(regularRows[0]?.textContent).toContain('call_mcp_tool');
    expect(container.querySelectorAll('.ask-question-timeline-card')).toHaveLength(1);
  });

  it('matches daemon source selection when inline JSON and host-placeholder or explicit invalid rawInput coexist', () => {
    const inlinePlaceholderEvent: TimelineEvent = {
      eventId: 'tc-inline-placeholder-1',
      type: 'tool.call',
      ts: 1_700_000_030_000,
      seq: 1,
      epoch: 1,
      sessionId: 'sess-agy',
      payload: {
        tool: `Run mcp_imcodes-memory_ask_user ${JSON.stringify({
          questions: [{ question: 'Pick target via inline JSON?', options: [{ label: 'Prod' }, { label: 'Test' }] }],
        })}`,
        toolCallId: 'call_inline_placeholder_1',
        input: { toolSummary: 'Host metadata only' },
      },
    };
    const inlineInvalidEvent: TimelineEvent = {
      eventId: 'tc-inline-invalid-1',
      type: 'tool.call',
      ts: 1_700_000_031_000,
      seq: 2,
      epoch: 1,
      sessionId: 'sess-agy',
      payload: {
        tool: `Run call_mcp_tool ${JSON.stringify({
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: {
            questions: [{ question: 'Should NOT fallback when input is malformed?', options: [{ label: 'Yes' }, { label: 'No' }] }],
          },
        })}`,
        toolCallId: 'call_inline_invalid_1',
        status: 'complete',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: {
            questions: [{ question: 'Malformed summary type', options: [{ label: 'A' }, { label: 'B' }] }],
            toolSummary: 123,
          },
        },
      },
    };

    const { container } = render(
      <ChatView events={[inlinePlaceholderEvent, inlineInvalidEvent]} loading={false} onAskAnswer={vi.fn(() => true)} />,
    );
    const askCards = container.querySelectorAll('.ask-question-timeline-card');
    expect(askCards).toHaveLength(1);
    expect(askCards[0]?.getAttribute('data-event-id')).toBe('tc-inline-placeholder-1');
    expect(askCards[0]?.textContent).toContain('Pick target via inline JSON?');
    const regularRows = container.querySelectorAll('.chat-tool');
    expect(regularRows).toHaveLength(1);
    expect(regularRows[0]?.textContent).toContain('call_mcp_tool');
    expect(regularRows[0]?.textContent).not.toContain('Pick target via inline JSON?');
  });

  it('does not let ChatView merged synthetic input preempt inline JSON, _resultDetail.input, or explicit invalid _callPayloadInput', () => {
    const mergedInlineEvents: TimelineEvent[] = [
      {
        eventId: 'tc-merged-inline-call',
        type: 'tool.call',
        ts: 1_700_000_040_000,
        seq: 1,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: `Run mcp_imcodes-memory_ask_user ${JSON.stringify({
            questions: [{ question: 'Merged inline target?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
          })}`,
          toolCallId: 'call_merged_inline',
          input: { toolSummary: 'Host metadata only' },
        },
      },
      {
        eventId: 'tr-merged-inline-res',
        type: 'tool.result',
        ts: 1_700_000_040_100,
        seq: 2,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: 'Run mcp_imcodes-memory_ask_user',
          toolCallId: 'call_merged_inline',
          output: JSON.stringify({ status: 'ok' }),
        },
      },
      {
        eventId: 'tc-merged-detail-call',
        type: 'tool.call',
        ts: 1_700_000_041_000,
        seq: 3,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: 'Run mcp_imcodes-memory_ask_user',
          toolCallId: 'call_merged_detail',
          input: { toolSummary: 'Waiting for args' },
        },
      },
      {
        eventId: 'tr-merged-detail-res',
        type: 'tool.result',
        ts: 1_700_000_041_100,
        seq: 4,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: 'Run mcp_imcodes-memory_ask_user',
          toolCallId: 'call_merged_detail',
          detail: {
            input: {
              questions: [{ question: 'Merged result detail target?', options: [{ label: 'One' }, { label: 'Two' }] }],
              toolSummary: 'Completed summary',
            },
          },
          output: JSON.stringify({ status: 'ok' }),
        },
      },
      {
        eventId: 'tc-merged-invalid-call',
        type: 'tool.call',
        ts: 1_700_000_042_000,
        seq: 5,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: `Run mcp_imcodes-memory_ask_user ${JSON.stringify({
            questions: [{ question: 'Must NOT fallback on invalid call input', options: [{ label: 'X' }, { label: 'Y' }] }],
          })}`,
          toolCallId: 'call_merged_invalid',
          input: {
            questions: [{ question: 'Bad summary type', options: [{ label: 'X' }, { label: 'Y' }] }],
            toolSummary: 123,
          },
        },
      },
      {
        eventId: 'tr-merged-invalid-res',
        type: 'tool.result',
        ts: 1_700_000_042_100,
        seq: 6,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: 'Run mcp_imcodes-memory_ask_user',
          toolCallId: 'call_merged_invalid',
          error: 'validation_failed',
        },
      },
    ];

    const { container } = render(
      <ChatView events={mergedInlineEvents} loading={false} onAskAnswer={vi.fn(() => true)} />,
    );
    const askCards = container.querySelectorAll('.ask-question-timeline-card');
    expect(askCards).toHaveLength(2);
    expect(askCards[0]?.getAttribute('data-event-id')).toBe('tc-merged-inline-call');
    expect(askCards[0]?.textContent).toContain('Merged inline target?');
    expect(askCards[1]?.getAttribute('data-event-id')).toBe('tc-merged-detail-call');
    expect(askCards[1]?.textContent).toContain('Merged result detail target?');

    const regularRows = container.querySelectorAll('.chat-tool-command-row');
    expect(regularRows).toHaveLength(1);
    expect(regularRows[0]?.textContent).toContain('ask_user');
    expect(container.querySelector('[data-event-id="tc-merged-invalid-call"].ask-question-timeline-card')).toBeNull();
    expect(container.querySelector('.chat-tool-result-preview')?.textContent).toContain('validation_failed');
  });

  it('renders AskQuestionTimelineCard for Antigravity "MCP Tool ask_user" wrapper fallback while keeping "MCP Tool search_memory" as ToolCallRow', () => {
    const events: TimelineEvent[] = [
      {
        eventId: 'tc-mcp-tool-ask',
        type: 'tool.call',
        ts: 1_700_000_050_000,
        seq: 1,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: 'MCP Tool ask_user',
          toolCallId: 'call_9924740466854945939',
          input: {
            ServerName: 'imcodes-memory',
            ToolName: 'ask_user',
            Arguments: {
              questions: [
                {
                  question: 'Approve wrapped MCP Tool ask_user card?',
                  options: [{ label: 'Approve (Recommended)' }, { label: 'Cancel' }],
                },
              ],
            },
          },
        },
      },
      {
        eventId: 'tr-mcp-tool-ask',
        type: 'tool.result',
        ts: 1_700_000_050_100,
        seq: 2,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: 'MCP Tool ask_user',
          toolCallId: 'call_9924740466854945939',
          output: '{"status":"ok","surfaced":true}',
        },
      },
      {
        eventId: 'tc-mcp-tool-search',
        type: 'tool.call',
        ts: 1_700_000_051_000,
        seq: 3,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: 'MCP Tool search_memory',
          toolCallId: 'call_search_mem',
          input: {
            ServerName: 'imcodes-memory',
            ToolName: 'search_memory',
            Arguments: { query: 'test' },
          },
        },
      },
    ];

    const { container } = render(
      <ChatView events={events} loading={false} onAskAnswer={vi.fn(() => true)} />,
    );
    const askCards = container.querySelectorAll('.ask-question-timeline-card');
    expect(askCards).toHaveLength(1);
    expect(askCards[0]?.getAttribute('data-event-id')).toBe('tc-mcp-tool-ask');
    expect(askCards[0]?.textContent).toContain('Approve wrapped MCP Tool ask_user card?');

    const regularRows = container.querySelectorAll('.chat-tool-command-row');
    expect(regularRows).toHaveLength(1);
    expect(regularRows[0]?.textContent).toContain('MCP Tool search_memory');
  });

  it('keeps nonBlocking MCP ask_user cards interactive with options, input, and Answer button even after closing assistant.text >2s later and idle', () => {
    const t0 = 1_700_000_200_000;
    const events: TimelineEvent[] = [
      {
        eventId: 'aq-mcp-nonblocking',
        type: 'ask.question',
        ts: t0,
        seq: 1,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          toolUseId: 'call_9564134334035137910',
          nonBlocking: true,
          questions: [
            {
              question: 'Pick deployment plan',
              options: [{ label: 'Plan A (Recommended)' }, { label: 'Plan B' }],
            },
          ],
        },
      },
      {
        eventId: 'tc-mcp-fallback-nonblocking',
        type: 'tool.call',
        ts: t0 + 500,
        seq: 2,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: 'call_mcp_tool',
          toolCallId: 'call_wrap_fb_nb',
          input: {
            ServerName: 'imcodes-memory',
            ToolName: 'ask_user',
            Arguments: {
              questions: [
                {
                  question: 'Fallback wrapped choice',
                  options: [{ label: 'Keep' }, { label: 'Replace' }],
                },
              ],
            },
          },
        },
      },
      {
        eventId: 'tr-mcp-fallback-nonblocking',
        type: 'tool.result',
        ts: t0 + 600,
        seq: 3,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: 'call_mcp_tool',
          toolCallId: 'call_wrap_fb_nb',
          output: '{"status":"ok","surfaced":true}',
        },
      },
      {
        eventId: 'at-closing-5s',
        type: 'assistant.text',
        ts: t0 + 5_000,
        seq: 4,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          text: 'I have sent both questions above. Please pick an option.',
          streaming: false,
        },
      },
      {
        eventId: 'ss-idle',
        type: 'session.state',
        ts: t0 + 5_010,
        seq: 5,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: { state: 'idle' },
      },
    ];

    const onAskAnswer = vi.fn(() => true);
    const { container } = render(
      <ChatView events={events} loading={false} onAskAnswer={onAskAnswer} />,
    );

    const askCards = Array.from(container.querySelectorAll('.ask-question-timeline-card'));
    expect(askCards).toHaveLength(2);
    for (const card of askCards) {
      expect(card.getAttribute('data-ask-state')).toBe('pending');
      expect(card.querySelectorAll('input[type="radio"]').length).toBeGreaterThanOrEqual(2);
      expect(card.querySelector('input[type="text"]')).not.toBeNull();
      expect(card.querySelector('button.ask-btn-submit')).not.toBeNull();
      expect(card.querySelector('.ask-status-retained')).not.toBeNull();
    }

    // Answer the first card; it should invoke onAskAnswer with toolUseId and transition to answered while leaving the second pending.
    const firstOpt = askCards[0]!.querySelector('input[type="radio"]') as HTMLInputElement;
    fireEvent.click(firstOpt);
    const firstSubmit = askCards[0]!.querySelector('button.ask-btn-submit') as HTMLButtonElement;
    fireEvent.click(firstSubmit);

    expect(onAskAnswer).toHaveBeenCalledWith('call_9564134334035137910', 'Plan A (Recommended)', 'aq-mcp-nonblocking');
    expect(container.querySelector('[data-event-id="aq-mcp-nonblocking"]')?.getAttribute('data-ask-state')).toBe('answered');
    expect(container.querySelector('[data-event-id="tc-mcp-fallback-nonblocking"]')?.getAttribute('data-ask-state')).toBe('pending');
  });

  it('does not render a fallback tool.call MCP ask_user card as pending when paired with a non-adjacent failed tool.result', () => {
    const t0 = 1_700_000_300_000;
    const events: TimelineEvent[] = [
      {
        eventId: 'tc-nonadj-fail',
        type: 'tool.call',
        ts: t0,
        seq: 1,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: {
          tool: 'Run mcp_imcodes-memory_ask_user',
          toolCallId: 'call_nonadj_fail',
          input: { questions: [{ question: 'Failed non-adjacent?' }] },
        },
      },
      {
        eventId: 'at-between',
        type: 'assistant.text',
        ts: t0 + 3_000,
        seq: 2,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: { text: 'Tool failed, retrying.', streaming: false },
      },
      {
        eventId: 'tr-nonadj-fail',
        type: 'tool.result',
        ts: t0 + 3_010,
        seq: 3,
        epoch: 1,
        sessionId: 'sess-agy',
        payload: { toolCallId: 'call_nonadj_fail', error: 'validation_failed' },
      },
    ];

    const { container } = render(
      <ChatView events={events} loading={false} onAskAnswer={vi.fn(() => true)} />,
    );
    const failedCard = container.querySelector('[data-event-id="tc-nonadj-fail"]');
    expect(failedCard?.getAttribute('data-ask-state')).not.toBe('pending');
    expect(failedCard?.querySelector('button.ask-btn-submit')).toBeNull();
  });

  it('keeps nonBlocking ask.question interactive and answerable across 4ms assistant flush, idle, and unrelated user messages', () => {
    const t0 = 1_797_196_246_030;
    const blockingEvents: TimelineEvent[] = [
      {
        eventId: 'ask-051046',
        type: 'ask.question',
        ts: t0,
        seq: 1,
        epoch: 1,
        sessionId: 'deck_cd_brain',
        payload: {
          toolUseId: 'call_14990409351015248358',
          waitMs: 120_000,
          questions: [
            {
              header: 'Formula',
              question: 'Confirm pricing formula?',
              options: [{ label: 'Plan A (Recommended)' }, { label: 'Plan B' }],
            },
          ],
        },
      },
      makeTextEvent('a-flush-4ms', 'assistant.text', 'Turn ending notice', false, t0 + 4),
      {
        eventId: 'idle-8ms',
        type: 'session.state',
        ts: t0 + 8,
        seq: 3,
        epoch: 1,
        sessionId: 'deck_cd_brain',
        payload: { state: 'idle' },
      },
      makeTextEvent('u-unrelated-31s', 'user.message', 'Check status', false, t0 + 31_000),
    ];

    const onAskAnswer = vi.fn(() => true);
    // 1. Even before promotion arrives, unrelated post-idle user message must NOT render as answeredText="Check status"
    const { container, rerender } = render(
      <ChatView events={blockingEvents} loading={false} onAskAnswer={onAskAnswer} />,
    );
    const blockingCard = container.querySelector('[data-event-id="ask-051046"].ask-question-timeline-card');
    expect(blockingCard?.textContent).not.toContain('Check status');

    // 2. Once relay promotes the same eventId to nonBlocking=true, card is interactive/pending across idle + unrelated message
    const promotedEvents: TimelineEvent[] = [
      {
        ...blockingEvents[0]!,
        payload: {
          ...blockingEvents[0]!.payload,
          nonBlocking: true,
        },
      },
      ...blockingEvents.slice(1),
    ];
    delete (promotedEvents[0]!.payload as Record<string, unknown>).waitMs;
    rerender(<ChatView events={promotedEvents} loading={false} onAskAnswer={onAskAnswer} />);
    const card = container.querySelector('[data-event-id="ask-051046"].ask-question-timeline-card');
    expect(card).not.toBeNull();
    expect(card?.getAttribute('data-ask-state')).toBe('pending');
    expect(card?.textContent).not.toContain('Question asked');
    expect(card?.textContent).not.toContain('Check status');
    expect(card?.querySelectorAll('input[type="radio"]').length).toBe(2);
    expect(card?.querySelector('button.ask-btn-submit')).not.toBeNull();
  });

  it('collapses promoted native ask.question on matching tool.result without rendering stray tool.result row, while keeping MCP surfaced card interactive', () => {
    const t0 = 1_797_196_400_000;
    const events: TimelineEvent[] = [
      {
        eventId: 'ask-native-close',
        type: 'ask.question',
        ts: t0,
        seq: 1,
        epoch: 1,
        sessionId: 'deck_proj_brain',
        payload: {
          toolUseId: 'tu-native-close',
          nonBlocking: true,
          questions: [{ header: 'Deploy', question: 'Ship now?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        },
      },
      {
        eventId: 'tr-native-close',
        type: 'tool.result',
        ts: t0 + 1_500,
        seq: 2,
        epoch: 1,
        sessionId: 'deck_proj_brain',
        payload: { toolCallId: 'tu-native-close', output: 'Yes' },
      },
      {
        eventId: 'ask-mcp-stay',
        type: 'ask.question',
        ts: t0 + 2_000,
        seq: 3,
        epoch: 1,
        sessionId: 'deck_proj_brain',
        payload: {
          toolUseId: 'tu-mcp-stay',
          nonBlocking: true,
          mcpAskUser: true,
          questions: [{ header: 'Check', question: 'Keep MCP open?', options: [{ label: 'Continue' }] }],
        },
      },
      {
        eventId: 'tr-mcp-stay',
        type: 'tool.result',
        ts: t0 + 2_100,
        seq: 4,
        epoch: 1,
        sessionId: 'deck_proj_brain',
        payload: { toolCallId: 'tu-mcp-stay', output: JSON.stringify({ status: 'ok', surfaced: true, questionCount: 1 }) },
      },
    ];

    const { container } = render(
      <ChatView events={events} loading={false} onAskAnswer={vi.fn(() => true)} />,
    );
    const nativeCard = container.querySelector('[data-event-id="ask-native-close"].ask-question-timeline-card');
    expect(nativeCard?.getAttribute('data-ask-state')).toBe('answered');
    expect(nativeCard?.querySelector('.ask-question-compact-answer')?.textContent).toBe('Yes');
    // Consumed native answer tool.result must not render as a stray standalone .chat-tool-result-row
    expect(container.querySelectorAll('.chat-tool-result-row')).toHaveLength(0);

    const mcpCard = container.querySelector('.chat-pending-ask-dock [data-event-id="ask-mcp-stay"].ask-question-timeline-card');
    expect(mcpCard).not.toBeNull();
    expect(mcpCard?.getAttribute('data-ask-state')).toBe('pending');
    expect(mcpCard?.querySelector('button.ask-btn-submit')).not.toBeNull();
    expect(container.querySelectorAll('[data-event-id="ask-mcp-stay"]')).toHaveLength(1);
  });

  it('docks unanswered non-blocking ask.question outside .chat-scroll-region even after subsequent assistant/user/tool messages and deduplicates from timeline', () => {
    const t0 = 1_797_258_000_000;
    const nbAsk: TimelineEvent = {
      eventId: 'ask-nb-pushup',
      type: 'ask.question',
      ts: t0,
      seq: 1,
      epoch: 1,
      sessionId: 'deck_proj_brain',
      source: 'daemon',
      confidence: 'high',
      payload: {
        toolUseId: 'tu-nb-pushup',
        nonBlocking: true,
        [TIMELINE_SUPPRESS_PUSH_FIELD]: true,
        questions: [{ header: 'Choice', question: 'Keep non-blocking card locked at bottom?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    };
    const followups: TimelineEvent[] = [
      makeTextEvent('a-follow-1', 'assistant.text', 'Assistant reply 1 after non-blocking question', false, t0 + 1_000),
      makeTextEvent('u-follow-1', 'user.message', 'Unrelated follow-up user message', false, t0 + 2_000),
      {
        eventId: 'tc-follow-1',
        type: 'tool.call',
        ts: t0 + 3_000,
        seq: 4,
        epoch: 1,
        sessionId: 'deck_proj_brain',
        source: 'daemon',
        confidence: 'high',
        payload: { tool: 'read_file', toolCallId: 'tc-read-1', input: { path: 'a.ts' } },
      },
      makeTextEvent('a-follow-2', 'assistant.text', 'Assistant reply 2 pushing timeline up', false, t0 + 4_000),
    ];

    const onAskAnswer = vi.fn(() => true);
    const { container, rerender } = render(
      <ChatView events={[nbAsk, ...followups]} sessionId="deck_proj_brain" serverId="srv-1" loading={false} onAskAnswer={onAskAnswer} />,
    );

    const chatMain = container.querySelector('.chat-main') as HTMLElement;
    const scrollRegion = container.querySelector('.chat-scroll-region') as HTMLElement;
    const chatView = container.querySelector('.chat-view') as HTMLElement;
    const dock = chatView.querySelector(':scope > [data-testid="chat-pending-ask-dock"]') as HTMLElement | null;
    expect(dock).not.toBeNull();
    expect(chatMain.querySelector(':scope > [data-testid="chat-pending-ask-dock"]')).toBeNull();
    expect(scrollRegion.querySelector(':scope > .chat-view > [data-testid="chat-pending-ask-dock"]')).toBe(dock);
    expect(container.querySelectorAll('[data-event-id="ask-nb-pushup"]')).toHaveLength(1);
    expect(dock!.querySelector('[data-event-id="ask-nb-pushup"]')?.getAttribute('data-ask-state')).toBe('pending');
    const lastFollowupEl = chatView.querySelector('[data-event-id="a-follow-2"]');
    expect(lastFollowupEl).not.toBeNull();
    expect(Boolean(lastFollowupEl!.compareDocumentPosition(dock!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    // Preview mode must never render the bottom dock
    rerender(
      <ChatView events={[nbAsk, ...followups]} sessionId="deck_proj_brain" serverId="srv-1" loading={false} preview onAskAnswer={onAskAnswer} />,
    );
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
  });

  it('never resurrects an expired 17:00 non-blocking ask into the bottom dock or as an interactive pending card in scrollback', () => {
    const t0 = 1_797_300_000_000;
    const oldAsk: TimelineEvent = {
      eventId: 'transport-ask:deck_cd_brain:call_7919',
      type: 'ask.question',
      ts: t0,
      seq: 1,
      epoch: 1,
      sessionId: 'deck_proj_brain',
      source: 'daemon',
      confidence: 'high',
      payload: {
        toolUseId: 'call_7919',
        nonBlocking: true,
        [TIMELINE_SUPPRESS_PUSH_FIELD]: true,
        questions: [{ header: 'Old 17:00', question: 'Old question from 17:00?', options: [{ label: 'Old A' }, { label: 'Old B' }] }],
      },
    };
    const plainReply: TimelineEvent = makeTextEvent('u-1710', 'user.message', 'plain reply moving conversation on', false, t0 + 10 * 60_000);
    const assistantReply: TimelineEvent = makeTextEvent('a-1710', 'assistant.text', 'Got it, moving on.', false, t0 + 10 * 60_000 + 40_000);
    const newerAsk: TimelineEvent = {
      eventId: 'transport-ask:deck_cd_brain:call_1455',
      type: 'ask.question',
      ts: t0 + 10 * 60_000 + 41_000,
      seq: 4,
      epoch: 1,
      sessionId: 'deck_proj_brain',
      source: 'daemon',
      confidence: 'high',
      payload: {
        toolUseId: 'call_1455',
        nonBlocking: true,
        questions: [{ header: 'Newer', question: 'Active newer question?', options: [{ label: 'New Yes' }] }],
      },
    };
    const { container } = render(
      <ChatView
        events={[oldAsk, plainReply, assistantReply, newerAsk]}
        sessionId="deck_proj_brain"
        serverId="srv-1"
        loading={false}
        onAskAnswer={vi.fn(() => true)}
      />,
    );

    const dock = container.querySelector('[data-testid="chat-pending-ask-dock"]');
    expect(dock).not.toBeNull();
    expect(dock!.querySelector('[data-event-id="transport-ask:deck_cd_brain:call_7919"]')).toBeNull();
    expect(dock!.querySelector('[data-event-id="transport-ask:deck_cd_brain:call_1455"]')?.getAttribute('data-ask-state')).toBe('pending');

    const oldInline = container.querySelector('[data-event-id="transport-ask:deck_cd_brain:call_7919"]');
    expect(oldInline).not.toBeNull();
    expect(oldInline?.getAttribute('data-ask-state')).not.toBe('pending');
  });

  it('docks multiple simultaneous non-blocking questions without duplication, isolates session/server switches, and returns each card to timeline on answer or inline cancel', () => {
    const t0 = 1_797_258_100_000;
    const sessionId = 'deck_sub_worker_1';
    const serverId = 'srv-a';
    const q1: TimelineEvent = {
      ...makeAskEvent('ask-multi-nb-1', [{ header: 'Q1', question: 'First async question?', options: [{ label: 'Opt1' }] }], 'tu-multi-1', t0),
      sessionId,
      payload: { toolUseId: 'tu-multi-1', nonBlocking: true, questions: [{ header: 'Q1', question: 'First async question?', options: [{ label: 'Opt1' }] }] },
    };
    const mid = { ...makeTextEvent('a-mid', 'assistant.text', 'Middle work output', false, t0 + 1_000), sessionId };
    const q2: TimelineEvent = {
      ...makeAskEvent('ask-multi-nb-2', [{ header: 'Q2', question: 'Second async question?', options: [{ label: 'Opt2' }] }], 'tu-multi-2', t0 + 2_000),
      sessionId,
      payload: { toolUseId: 'tu-multi-2', nonBlocking: true, questions: [{ header: 'Q2', question: 'Second async question?', options: [{ label: 'Opt2' }] }] },
    };
    const tail = { ...makeTextEvent('a-tail', 'assistant.text', 'Tail work output', false, t0 + 3_000), sessionId };
    const onAskAnswer = vi.fn(() => true);
    const dismissInline = vi.fn();
    let closedQuestions = new Map<string, AskQuestionDisposition>([
      [getPendingQuestionKey(sessionId, 'tu-multi-1', 'ask-multi-nb-1'), 'dismissed'],
    ]);

    const renderWith = (props: { events: TimelineEvent[]; sessionId: string; serverId: string; closed?: Map<string, AskQuestionDisposition> }) => (
      <AskQuestionDismissContext.Provider value={{ serverId: props.serverId, closedQuestions: props.closed ?? closedQuestions, dismiss: vi.fn(), dismissInline }}>
        <ChatView events={props.events} sessionId={props.sessionId} serverId={props.serverId} loading={false} onAskAnswer={onAskAnswer} />
      </AskQuestionDismissContext.Provider>
    );

    const { container, rerender } = render(renderWith({ events: [q1, mid, q2, tail], sessionId, serverId }));
    const dock = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"]') as HTMLElement;
    expect(dock).not.toBeNull();
    // Popup 'dismissed' keeps q1 docked & interactive alongside q2, and neither duplicates earlier in .chat-view
    expect(dock.querySelectorAll('.ask-question-timeline-card')).toHaveLength(2);
    expect(container.querySelectorAll('[data-event-id="ask-multi-nb-1"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-event-id="ask-multi-nb-2"]')).toHaveLength(1);
    const tailEl = container.querySelector('.chat-view [data-event-id="a-tail"]') as HTMLElement;
    expect(Boolean(tailEl.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    // Answer q1 -> q1 immediately leaves dock and returns to its original timeline position before a-mid; q2 stays docked
    const card1 = dock.querySelector('[data-event-id="ask-multi-nb-1"]') as HTMLElement;
    fireEvent.click(card1.querySelector('label.ask-option')!);
    fireEvent.click(card1.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    expect(onAskAnswer).toHaveBeenCalledWith('tu-multi-1', '[Q1] Opt1', 'ask-multi-nb-1');

    expect(dock.querySelectorAll('.ask-question-timeline-card')).toHaveLength(1);
    expect(dock.querySelector('[data-event-id="ask-multi-nb-2"]')).not.toBeNull();
    const returnedQ1 = container.querySelector('.chat-view [data-event-id="ask-multi-nb-1"]') as HTMLElement;
    const midEl = container.querySelector('.chat-view [data-event-id="a-mid"]') as HTMLElement;
    expect(returnedQ1?.getAttribute('data-ask-state')).toBe('answered');
    expect(Boolean(returnedQ1.compareDocumentPosition(midEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    // Switching to another session/server with an overlapping eventId/toolUseId clears submittedAskAnswers synchronously
    const otherSessionQ1: TimelineEvent = { ...q1, sessionId: 'deck_sub_worker_2' };
    rerender(renderWith({ events: [otherSessionQ1], sessionId: 'deck_sub_worker_2', serverId }));
    expect(container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"] [data-event-id="ask-multi-nb-1"]')).not.toBeNull();
    rerender(renderWith({ events: [q1], sessionId, serverId: 'srv-b' }));
    expect(container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"] [data-event-id="ask-multi-nb-1"]')).not.toBeNull();

    // Returning to original session and inline-cancelling q2 removes q2 from dock into compact unanswered state in .chat-view
    rerender(renderWith({ events: [q1, mid, q2, tail], sessionId, serverId }));
    const card2 = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"] [data-event-id="ask-multi-nb-2"]') as HTMLElement;
    fireEvent.click(card2.querySelector('button.ask-btn-cancel') as HTMLButtonElement);
    expect(dismissInline).toHaveBeenCalledWith(sessionId, 'tu-multi-2', 'ask-multi-nb-2');

    closedQuestions = new Map<string, AskQuestionDisposition>([
      [getPendingQuestionKey(sessionId, 'tu-multi-1', 'ask-multi-nb-1'), 'answered'],
      [getPendingQuestionKey(sessionId, 'tu-multi-2', 'ask-multi-nb-2'), 'inline_dismissed'],
    ]);
    rerender(renderWith({ events: [q1, mid, q2, tail], sessionId, serverId, closed: closedQuestions }));
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
    expect(container.querySelector('.chat-view [data-event-id="ask-multi-nb-2"]')?.getAttribute('data-ask-state')).toBe('unanswered');
  });

  it('keeps blocking question B docked and answerable when non-blocking question A receives an explicit askToolUseId receipt (incremental and cold recovery)', () => {
    const t0 = 1_797_259_000_000;
    const sessionId = 'deck_proj_brain';
    const askA: TimelineEvent = {
      eventId: 'ask-receipt-a',
      sessionId,
      ts: t0,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'ask.question',
      payload: {
        toolUseId: 'A',
        nonBlocking: true,
        questions: [{ header: 'QA', question: 'Non-blocking A?', options: [{ label: 'yes' }, { label: 'no' }] }],
      },
    };
    const askB: TimelineEvent = {
      eventId: 'ask-receipt-b',
      sessionId,
      ts: t0 + 1_000,
      seq: 2,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'ask.question',
      payload: {
        toolUseId: 'B',
        questions: [{ header: 'QB', question: 'Blocking B?', options: [{ label: 'continue' }, { label: 'stop' }] }],
      },
    };
    const receiptA: TimelineEvent = {
      eventId: 'u-receipt-a',
      sessionId,
      ts: t0 + 2_000,
      seq: 3,
      epoch: 1,
      source: 'user',
      confidence: 'high',
      type: 'user.message',
      payload: { text: 'yes', askToolUseId: 'A' },
    };
    const receiptB: TimelineEvent = {
      eventId: 'u-receipt-b',
      sessionId,
      ts: t0 + 3_000,
      seq: 4,
      epoch: 1,
      source: 'user',
      confidence: 'high',
      type: 'user.message',
      payload: { text: 'continue', askToolUseId: 'B' },
    };

    const onAskAnswer = vi.fn(() => true);
    const initial = markTimelineHistoryReset([askA, askB]);
    const { container, rerender } = render(
      <ChatView events={initial} sessionId={sessionId} serverId="srv-1" loading={false} onAskAnswer={onAskAnswer} />,
    );

    const dockBefore = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"]')!;
    expect(dockBefore.querySelectorAll('.ask-question-timeline-card')).toHaveLength(2);

    // 1. Incremental tail update with A's explicit receipt: A settles to timeline, B remains uniquely docked and answerable
    const afterReceiptA = markTimelineTailUpdate(initial, [askA, askB, receiptA], 2);
    rerender(
      <ChatView events={afterReceiptA} sessionId={sessionId} serverId="srv-1" loading={false} onAskAnswer={onAskAnswer} />,
    );
    const dockAfterA = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"]')!;
    expect(dockAfterA).not.toBeNull();
    expect(dockAfterA.querySelectorAll('.ask-question-timeline-card')).toHaveLength(1);
    expect(dockAfterA.querySelector('[data-event-id="ask-receipt-b"]')?.getAttribute('data-ask-state')).toBe('pending');
    expect(dockAfterA.querySelector('[data-event-id="ask-receipt-b"] button.ask-btn-submit')).not.toBeNull();
    expect(container.querySelector('.chat-view [data-event-id="ask-receipt-a"]')?.getAttribute('data-ask-state')).toBe('answered');
    expect(container.querySelectorAll('.chat-view [data-event-id="ask-receipt-b"]')).toHaveLength(1);

    // 2. B's own explicit receipt clears the dock and moves B to answered timeline card
    const afterReceiptB = markTimelineTailUpdate(afterReceiptA, [askA, askB, receiptA, receiptB], 3);
    rerender(
      <ChatView events={afterReceiptB} sessionId={sessionId} serverId="srv-1" loading={false} onAskAnswer={onAskAnswer} />,
    );
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
    expect(container.querySelector('.chat-view [data-event-id="ask-receipt-b"]')?.getAttribute('data-ask-state')).toBe('answered');

    // 3. Full-history cold recovery with A already answered keeps B docked and answerable
    cleanup();
    const coldRecovery = markTimelineHistoryReset([askA, askB, receiptA]);
    const cold = render(
      <ChatView events={coldRecovery} sessionId={sessionId} serverId="srv-1" loading={false} onAskAnswer={onAskAnswer} />,
    );
    const coldDock = cold.container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"]')!;
    expect(coldDock.querySelectorAll('.ask-question-timeline-card')).toHaveLength(1);
    expect(coldDock.querySelector('[data-event-id="ask-receipt-b"] button.ask-btn-submit')).not.toBeNull();
    expect(cold.container.querySelector('.chat-view [data-event-id="ask-receipt-a"]')?.getAttribute('data-ask-state')).toBe('answered');
  });

  it('tracks tool.result.detail.input MCP fallback cards across >500 messages, explicit receipt, cold recovery, and inline cancel', () => {
    const t0 = 1_797_259_100_000;
    const sessionId = 'sess-agy-detail';
    const serverId = 'srv-detail';
    const placeholderCall: TimelineEvent = {
      eventId: 'tc-merged-detail-call',
      type: 'tool.call',
      ts: t0,
      seq: 1,
      epoch: 1,
      sessionId,
      source: 'daemon',
      confidence: 'high',
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolCallId: 'call_merged_detail',
        input: { toolSummary: 'Waiting for args' },
      },
    };
    const placeholderResult: TimelineEvent = {
      eventId: 'tr-merged-detail-res',
      type: 'tool.result',
      ts: t0 + 100,
      seq: 2,
      epoch: 1,
      sessionId,
      source: 'daemon',
      confidence: 'high',
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolCallId: 'call_merged_detail',
        detail: {
          input: {
            questions: [{ question: 'Merged result detail target?', options: [{ label: 'One' }, { label: 'Two' }] }],
            toolSummary: 'Completed summary',
          },
        },
        output: JSON.stringify({ status: 'ok' }),
      },
    };
    const fillerEvents: TimelineEvent[] = Array.from({ length: 500 }, (_, i) => ({
      eventId: `filler-msg-${i}`,
      type: 'assistant.text',
      ts: t0 + 1_000 + i * 100,
      seq: 3 + i,
      epoch: 1,
      sessionId,
      source: 'daemon',
      confidence: 'high',
      payload: { text: `Filler line ${i}` },
    }));
    const explicitReceipt: TimelineEvent = {
      eventId: 'u-merged-detail-receipt',
      type: 'user.message',
      ts: t0 + 60_000,
      seq: 600,
      epoch: 1,
      sessionId,
      source: 'user',
      confidence: 'high',
      payload: { text: 'One', askToolUseId: 'call_merged_detail' },
    };

    const onAskAnswer = vi.fn(() => true);
    const dismissInline = vi.fn();
    const renderPane = (events: TimelineEvent[], closed?: Map<string, AskQuestionDisposition>) => (
      <AskQuestionDismissContext.Provider value={{ serverId, closedQuestions: closed, dismiss: vi.fn(), dismissInline }}>
        <ChatView events={events} sessionId={sessionId} serverId={serverId} loading={false} onAskAnswer={onAskAnswer} />
      </AskQuestionDismissContext.Provider>
    );

    // 1. Remains docked with full questions even when 500 messages push call+result outside the render window
    const initialLong = markTimelineHistoryReset([placeholderCall, placeholderResult, ...fillerEvents]);
    const { container, rerender } = render(renderPane(initialLong));
    const longDockCard = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"] [data-event-id="tc-merged-detail-call"]') as HTMLElement;
    expect(longDockCard).not.toBeNull();
    expect(longDockCard.getAttribute('data-ask-state')).toBe('pending');
    expect(longDockCard.textContent).toContain('Merged result detail target?');

    // 2. Appending explicit askToolUseId receipt clears the dock even across >500 messages
    const afterReceiptLong = markTimelineTailUpdate(initialLong, [...initialLong, explicitReceipt], initialLong.length);
    rerender(renderPane(afterReceiptLong));
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();

    // 3. Within window: explicit receipt clears dock and transitions timeline card to compact answered state with 'One'
    const shortAnswered = markTimelineHistoryReset([placeholderCall, placeholderResult, explicitReceipt]);
    rerender(renderPane(shortAnswered));
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
    const settledInTimeline = container.querySelector('.chat-view [data-event-id="tc-merged-detail-call"]') as HTMLElement;
    expect(settledInTimeline?.getAttribute('data-ask-state')).toBe('answered');
    expect(settledInTimeline?.querySelector('.ask-question-compact-answer')?.textContent).toBe('One');

    // 4. Inline cancel removes placeholder card from dock into compact unanswered state in .chat-view
    rerender(renderPane([placeholderCall, placeholderResult]));
    const dockCard = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"] [data-event-id="tc-merged-detail-call"]') as HTMLElement;
    fireEvent.click(dockCard.querySelector('button.ask-btn-cancel') as HTMLButtonElement);
    expect(dismissInline).toHaveBeenCalledWith(sessionId, 'call_merged_detail', 'tc-merged-detail-call');
    const cancelledMap = new Map<string, AskQuestionDisposition>([
      [getPendingQuestionKey(sessionId, 'call_merged_detail', 'tc-merged-detail-call'), 'inline_dismissed'],
    ]);
    rerender(renderPane([placeholderCall, placeholderResult], cancelledMap));
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
    expect(container.querySelector('.chat-view [data-event-id="tc-merged-detail-call"]')?.getAttribute('data-ask-state')).toBe('unanswered');
  });

  it('keeps blocking ask docked when trailing raw or canonical MCP async ask appears after it and gets answered', () => {
    const sessionId = 'deck_sub_blocking_plus_raw_mcp';
    const serverId = 'srv-blocking-raw-mcp';
    const t0 = 1_700_000_700_000;

    const blockingB: TimelineEvent = {
      ...makeAskEvent(
        'ask-blocking-b',
        [{ question: 'Confirm blocking deployment B?', options: [{ label: 'Deploy' }, { label: 'Hold' }] }],
        'tu-blocking-b',
        t0,
      ),
      sessionId,
      seq: 1,
    };
    const rawMcpA: TimelineEvent = {
      eventId: 'tc-raw-mcp-a',
      sessionId,
      ts: t0 + 1000,
      seq: 2,
      type: 'tool.call',
      source: 'daemon',
      confidence: 'high',
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolUseId: 'call_raw_mcp_a',
        callId: 'call_raw_mcp_a',
        input: {
          questions: [{ question: 'Non-blocking MCP A?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        },
      },
    };
    const canonicalMcpA: TimelineEvent = {
      eventId: 'ask-canonical-mcp-a',
      sessionId,
      ts: t0 + 1100,
      seq: 3,
      type: 'ask.question',
      source: 'daemon',
      confidence: 'high',
      payload: {
        toolUseId: 'call_raw_mcp_a',
        mcpAskUser: true,
        nonBlocking: true,
        questions: [{ question: 'Non-blocking MCP A?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    };
    const receiptA: TimelineEvent = {
      eventId: 'u-receipt-mcp-a',
      sessionId,
      ts: t0 + 2000,
      seq: 4,
      type: 'user.message',
      source: 'user',
      confidence: 'high',
      payload: { text: 'Yes', askToolUseId: 'call_raw_mcp_a' },
    };
    const receiptB: TimelineEvent = {
      eventId: 'u-receipt-blocking-b',
      sessionId,
      ts: t0 + 3000,
      seq: 5,
      type: 'user.message',
      source: 'user',
      confidence: 'high',
      payload: { text: 'Deploy', askToolUseId: 'tu-blocking-b' },
    };

    const renderPane = (events: TimelineEvent[]) => (
      <ChatView events={events} sessionId={sessionId} serverId={serverId} loading={false} onAskAnswer={vi.fn(() => true)} />
    );

    // Case 1: B + raw MCP A both docked; incremental answer to A keeps B uniquely docked
    const initialRawOnly = markTimelineHistoryReset([blockingB, rawMcpA]);
    const { container, rerender } = render(renderPane(initialRawOnly));
    expect(container.querySelectorAll('.chat-view > [data-testid="chat-pending-ask-dock"] .ask-question-timeline-card')).toHaveLength(2);
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"] [data-event-id="ask-blocking-b"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"] [data-event-id="tc-raw-mcp-a"]')).not.toBeNull();

    const afterRawReceipt = markTimelineTailUpdate(initialRawOnly, [blockingB, rawMcpA, receiptA], initialRawOnly.length);
    rerender(renderPane(afterRawReceipt));
    const dockAfterRawReceipt = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"]') as HTMLElement;
    expect(dockAfterRawReceipt).not.toBeNull();
    expect(dockAfterRawReceipt.querySelectorAll('.ask-question-timeline-card')).toHaveLength(1);
    expect(dockAfterRawReceipt.querySelector('[data-event-id="ask-blocking-b"]')).not.toBeNull();
    expect(container.querySelector('.chat-view [data-event-id="tc-raw-mcp-a"]')?.getAttribute('data-ask-state')).toBe('answered');

    // Case 2: B + raw MCP A + canonical A, plus cold recovery after A's receipt, keeps B docked until B settles
    const coldWithCanonical = markTimelineHistoryReset([blockingB, rawMcpA, canonicalMcpA, receiptA]);
    rerender(renderPane(coldWithCanonical));
    const dockCold = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"]') as HTMLElement;
    expect(dockCold).not.toBeNull();
    expect(dockCold.querySelectorAll('.ask-question-timeline-card')).toHaveLength(1);
    expect(dockCold.querySelector('[data-event-id="ask-blocking-b"]')).not.toBeNull();

    // Case 3: Settling B clears the dock completely
    const afterReceiptB = markTimelineTailUpdate(coldWithCanonical, [...coldWithCanonical, receiptB], coldWithCanonical.length);
    rerender(renderPane(afterReceiptB));
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
  });

  it('prevents intervening tool.call + unidentified error tool.result from falsely closing docked MCP ask across short and >500-event histories', () => {
    const sessionId = 'deck_sub_intervening_tool_err';
    const serverId = 'srv-intervening-tool-err';
    const t0 = 1_700_000_800_000;

    const rawMcpA: TimelineEvent = {
      eventId: 'tc-mcp-survives-read-err',
      sessionId,
      ts: t0,
      seq: 1,
      type: 'tool.call',
      source: 'daemon',
      confidence: 'high',
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolUseId: 'call_survives_read_err',
        callId: 'call_survives_read_err',
        input: {
          questions: [{ question: 'Survive later read_file error?', options: [{ label: 'Stay' }, { label: 'Leave' }] }],
        },
      },
    };
    const readFileCall: TimelineEvent = {
      eventId: 'tc-read-file-between',
      sessionId,
      ts: t0 + 1000,
      seq: 2,
      type: 'tool.call',
      source: 'daemon',
      confidence: 'high',
      payload: { tool: 'read_file', toolUseId: 'call_read_between', input: { path: '/tmp/missing.ts' } },
    };
    const readFileUnidentifiedErr: TimelineEvent = {
      eventId: 'tr-read-file-err',
      sessionId,
      ts: t0 + 1500,
      seq: 3,
      type: 'tool.result',
      source: 'daemon',
      confidence: 'high',
      payload: { tool: 'read_file', error: 'read failed' },
    };
    const fillerEvents: TimelineEvent[] = Array.from({ length: 500 }, (_, i) => ({
      eventId: `filler-err-${i}`,
      sessionId,
      ts: t0 + 2000 + i * 10,
      seq: 4 + i,
      type: 'assistant.text',
      source: 'daemon',
      confidence: 'high',
      payload: { text: `Message ${i}` },
    }));

    const renderPane = (events: TimelineEvent[]) => (
      <ChatView events={events} sessionId={sessionId} serverId={serverId} loading={false} onAskAnswer={vi.fn(() => true)} />
    );

    // 1. Short history incremental append of read_file + unidentified error keeps raw MCP A docked
    const shortStart = markTimelineHistoryReset([rawMcpA]);
    const { container, rerender } = render(renderPane(shortStart));
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"] [data-event-id="tc-mcp-survives-read-err"]')).not.toBeNull();

    const shortWithReadErr = markTimelineTailUpdate(shortStart, [rawMcpA, readFileCall, readFileUnidentifiedErr], shortStart.length);
    rerender(renderPane(shortWithReadErr));
    const dockedShort = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"] [data-event-id="tc-mcp-survives-read-err"]') as HTMLElement;
    expect(dockedShort).not.toBeNull();
    expect(dockedShort.getAttribute('data-ask-state')).toBe('pending');

    // 2. Cold >500-event recovery with raw MCP A + read_file + unidentified error also keeps A docked
    const longWithReadErr = markTimelineHistoryReset([rawMcpA, readFileCall, readFileUnidentifiedErr, ...fillerEvents]);
    rerender(renderPane(longWithReadErr));
    const dockedLong = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"] [data-event-id="tc-mcp-survives-read-err"]') as HTMLElement;
    expect(dockedLong).not.toBeNull();
    expect(dockedLong.getAttribute('data-ask-state')).toBe('pending');

    // 3. Positive control: immediate unidentified error on the ask call itself still marks it failed and keeps dock closed
    const immediateAskErr: TimelineEvent = {
      eventId: 'tr-immediate-ask-err',
      sessionId,
      ts: t0 + 500,
      seq: 2,
      type: 'tool.result',
      source: 'daemon',
      confidence: 'high',
      payload: { error: 'validation_failed' },
    };
    rerender(renderPane(markTimelineHistoryReset([rawMcpA, immediateAskErr])));
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
  });

  it('keeps concurrent blocking B and raw MCP A docked across later unidentified read_file or A-failure results until each individually settles', () => {
    const sessionId = 'deck_sub_combined_unid_b_a';
    const serverId = 'srv-combined-unid';
    const t0 = 1_700_000_900_000;

    const blockingB: TimelineEvent = {
      ...makeAskEvent(
        'ask-combined-b',
        [{ question: 'Blocking deployment B?', options: [{ label: 'Deploy' }, { label: 'Abort' }] }],
        'tu-combined-b',
        t0,
      ),
      sessionId,
      seq: 1,
    };
    const rawMcpA: TimelineEvent = {
      eventId: 'tc-combined-raw-a',
      sessionId,
      ts: t0 + 1000,
      seq: 2,
      type: 'tool.call',
      source: 'daemon',
      confidence: 'high',
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolUseId: 'call_combined_a',
        callId: 'call_combined_a',
        input: {
          questions: [{ question: 'Non-blocking MCP A?', options: [{ label: 'Keep' }, { label: 'Drop' }] }],
        },
      },
    };
    const readFileCall: TimelineEvent = {
      eventId: 'tc-combined-read-file',
      sessionId,
      ts: t0 + 2000,
      seq: 3,
      type: 'tool.call',
      source: 'daemon',
      confidence: 'high',
      payload: { tool: 'read_file', toolUseId: 'call_combined_read', input: { path: '/tmp/nonexistent' } },
    };
    const unidentifiedReadErr: TimelineEvent = {
      eventId: 'tr-combined-read-err',
      sessionId,
      ts: t0 + 2500,
      seq: 4,
      type: 'tool.result',
      source: 'daemon',
      confidence: 'high',
      payload: { tool: 'read_file', error: 'read failed' },
    };
    const unidentifiedAskAFail: TimelineEvent = {
      eventId: 'tr-combined-a-fail',
      sessionId,
      ts: t0 + 1500,
      seq: 3,
      type: 'tool.result',
      source: 'daemon',
      confidence: 'high',
      payload: { error: 'validation_failed' },
    };
    const receiptA: TimelineEvent = {
      eventId: 'u-combined-receipt-a',
      sessionId,
      ts: t0 + 4000,
      seq: 6,
      type: 'user.message',
      source: 'user',
      confidence: 'high',
      payload: { text: 'Keep', askToolUseId: 'call_combined_a' },
    };
    const receiptB: TimelineEvent = {
      eventId: 'u-combined-receipt-b',
      sessionId,
      ts: t0 + 5000,
      seq: 7,
      type: 'user.message',
      source: 'user',
      confidence: 'high',
      payload: { text: 'Deploy', askToolUseId: 'tu-combined-b' },
    };

    const renderPane = (events: TimelineEvent[]) => (
      <ChatView events={events} sessionId={sessionId} serverId={serverId} loading={false} onAskAnswer={vi.fn(() => true)} />
    );

    // 1. Initial [B, A], then incremental append of read_file + unidentified error -> BOTH [B, A] remain docked & pending
    const initial = markTimelineHistoryReset([blockingB, rawMcpA]);
    const { container, rerender } = render(renderPane(initial));
    expect(container.querySelectorAll('.chat-view > [data-testid="chat-pending-ask-dock"] .ask-question-timeline-card')).toHaveLength(2);

    const afterReadErr = markTimelineTailUpdate(initial, [blockingB, rawMcpA, readFileCall, unidentifiedReadErr], initial.length);
    rerender(renderPane(afterReadErr));
    const dockAfterReadErr = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"]') as HTMLElement;
    expect(dockAfterReadErr).not.toBeNull();
    expect(dockAfterReadErr.querySelectorAll('.ask-question-timeline-card')).toHaveLength(2);
    expect(dockAfterReadErr.querySelector('[data-event-id="ask-combined-b"]')?.getAttribute('data-ask-state')).toBe('pending');
    expect(dockAfterReadErr.querySelector('[data-event-id="tc-combined-raw-a"]')?.getAttribute('data-ask-state')).toBe('pending');
    expect(container.querySelectorAll('.chat-view [data-event-id="ask-combined-b"]')).toHaveLength(1);

    // 2. Cold recovery with [B, A, read_file, unidentified read failed] + incremental A receipt -> only B remains docked
    const coldReadErr = markTimelineHistoryReset([blockingB, rawMcpA, readFileCall, unidentifiedReadErr]);
    rerender(renderPane(coldReadErr));
    expect(container.querySelectorAll('.chat-view > [data-testid="chat-pending-ask-dock"] .ask-question-timeline-card')).toHaveLength(2);

    const afterReceiptA = markTimelineTailUpdate(coldReadErr, [...coldReadErr, receiptA], coldReadErr.length);
    rerender(renderPane(afterReceiptA));
    const dockAfterA = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"]') as HTMLElement;
    expect(dockAfterA.querySelectorAll('.ask-question-timeline-card')).toHaveLength(1);
    expect(dockAfterA.querySelector('[data-event-id="ask-combined-b"]')?.getAttribute('data-ask-state')).toBe('pending');

    // 3. B + raw MCP A + A's own unidentified failure { error: 'validation_failed' } (incremental & cold) -> closes A only, keeps B docked until B settles
    const startBA = markTimelineHistoryReset([blockingB, rawMcpA]);
    rerender(renderPane(startBA));
    const incAFail = markTimelineTailUpdate(startBA, [blockingB, rawMcpA, unidentifiedAskAFail], startBA.length);
    rerender(renderPane(incAFail));
    const dockIncFail = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"]') as HTMLElement;
    expect(dockIncFail.querySelectorAll('.ask-question-timeline-card')).toHaveLength(1);
    expect(dockIncFail.querySelector('[data-event-id="ask-combined-b"]')?.getAttribute('data-ask-state')).toBe('pending');
    expect(dockIncFail.querySelector('[data-event-id="ask-combined-b"] button.ask-btn-submit')).not.toBeNull();

    const coldAFail = markTimelineHistoryReset([blockingB, rawMcpA, unidentifiedAskAFail]);
    rerender(renderPane(coldAFail));
    const dockColdFail = container.querySelector('.chat-view > [data-testid="chat-pending-ask-dock"]') as HTMLElement;
    expect(dockColdFail.querySelectorAll('.ask-question-timeline-card')).toHaveLength(1);
    expect(dockColdFail.querySelector('[data-event-id="ask-combined-b"]')?.getAttribute('data-ask-state')).toBe('pending');

    // 4. B's own receipt finally clears the dock and transitions B to compact answered state
    const afterReceiptB = markTimelineTailUpdate(coldAFail, [...coldAFail, receiptB], coldAFail.length);
    rerender(renderPane(afterReceiptB));
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
    const settledB = container.querySelector('.chat-view [data-event-id="ask-combined-b"]') as HTMLElement;
    expect(settledB?.getAttribute('data-ask-state')).toBe('answered');
    expect(settledB?.querySelector('.ask-question-compact-answer')?.textContent).toBe('Deploy');
  });

  it('transitions inline non-blocking card immediately when AskQuestionDismissContext provides answered disposition and submittedAnswers, and rolls back on failure', () => {
    const t0 = 1_700_200_000_000;
    const sessionId = 'deck_sub_float_sync';
    const serverId = 'srv-float-sync';
    const askEvent: TimelineEvent = {
      eventId: 'evt-nb-float-sync',
      sessionId,
      ts: t0,
      seq: 1,
      type: 'ask.question',
      source: 'daemon',
      confidence: 'high',
      payload: {
        toolUseId: 'tu-nb-float-sync',
        nonBlocking: true,
        mcpAskUser: true,
        questions: [{
          header: 'Target',
          question: 'Pick deploy target?',
          options: [{ label: 'Staging' }, { label: 'Prod' }],
        }],
      },
    };
    const renderPane = (
      events: TimelineEvent[],
      ctxServerId: string,
      closed?: Map<string, AskQuestionDisposition>,
      submitted?: Map<string, string>,
    ) => (
      <AskQuestionDismissContext.Provider
        value={{
          serverId: ctxServerId,
          closedQuestions: closed,
          submittedAnswers: submitted,
          dismiss: vi.fn(),
          dismissInline: vi.fn(),
        }}
      >
        <ChatView
          events={events}
          sessionId={sessionId}
          serverId={serverId}
          loading={false}
          onAskAnswer={vi.fn(() => true)}
        />
      </AskQuestionDismissContext.Provider>
    );

    const initial = markTimelineHistoryReset([askEvent]);
    const { container, rerender } = render(renderPane(initial, serverId));

    // Initially pending & interactive (both timeline card and dock)
    const timelineCard = container.querySelector('.chat-view [data-event-id="evt-nb-float-sync"]') as HTMLElement;
    expect(timelineCard.getAttribute('data-ask-state')).toBe('pending');
    expect(timelineCard.querySelector('button.ask-btn-submit')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).not.toBeNull();

    // Another server's context must NOT prematurely close this card
    const key = getPendingQuestionKey(sessionId, 'tu-nb-float-sync', 'evt-nb-float-sync');
    const closed = new Map<string, AskQuestionDisposition>([[key, 'answered']]);
    const submitted = new Map<string, string>([[key, '[Target] Staging']]);
    rerender(renderPane(initial, 'srv-other', closed, submitted));
    expect((container.querySelector('.chat-view [data-event-id="evt-nb-float-sync"]') as HTMLElement).getAttribute('data-ask-state')).toBe('pending');

    // Matching serverId floating dialog submit immediately transitions card to compact answered state with chosen answer (even before user.message arrives)
    rerender(renderPane(initial, serverId, closed, submitted));
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
    const answeredCard = container.querySelector('.chat-view [data-event-id="evt-nb-float-sync"]') as HTMLElement;
    expect(answeredCard.getAttribute('data-ask-state')).toBe('answered');
    expect(answeredCard.querySelector('button.ask-btn-submit')).toBeNull();
    expect(answeredCard.querySelector('.ask-question-compact-answer')?.textContent).toBe('[Target] Staging');

    // Failed answer rollback clears closure + submittedAnswers -> card returns to pending interactive state
    rerender(renderPane(initial, serverId, new Map(), new Map()));
    const rolledBackCard = container.querySelector('.chat-view [data-event-id="evt-nb-float-sync"]') as HTMLElement;
    expect(rolledBackCard.getAttribute('data-ask-state')).toBe('pending');
    expect(rolledBackCard.querySelector('button.ask-btn-submit')).not.toBeNull();

    // Unattributed structured [Target] Staging user.message (after "Send as message" on legacy daemon) resolves card even without AskQuestionDismissContext
    const unattributedAnswer: TimelineEvent = {
      eventId: 'u-nb-float-unattr',
      sessionId,
      ts: t0 + 2_000,
      seq: 2,
      type: 'user.message',
      source: 'user',
      confidence: 'high',
      payload: { text: '[Target] Staging' },
    };
    const afterUnattr = markTimelineTailUpdate(initial, [...initial, unattributedAnswer], initial.length);
    rerender(renderPane(afterUnattr, serverId));
    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
    const settledAfterMsg = container.querySelector('.chat-view [data-event-id="evt-nb-float-sync"]') as HTMLElement;
    expect(settledAfterMsg.getAttribute('data-ask-state')).toBe('answered');
    expect(settledAfterMsg.querySelector('.ask-question-compact-answer')?.textContent).toBe('[Target] Staging');
  });

  it('keeps blocking2 interactive when event-only async1 is answered via askQuestionEventId, overrides optimistic answer with authoritative B answer, and ignores summary/blank events', () => {
    const t0 = 1_700_050_000_000;
    const serverId = 'srv-p0-chat';
    const sessionId = 'deck_proj_brain';
    const async1: TimelineEvent = {
      eventId: 'async1',
      sessionId,
      ts: t0,
      seq: 1,
      type: 'ask.question',
      source: 'daemon',
      confidence: 'high',
      payload: {
        toolUseId: '',
        nonBlocking: true,
        questions: [{ question: 'Async Q1?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    };
    const blocking2: TimelineEvent = {
      eventId: 'blocking2',
      sessionId,
      ts: t0 + 100,
      seq: 2,
      type: 'ask.question',
      source: 'daemon',
      confidence: 'high',
      payload: {
        toolUseId: 'b2',
        questions: [{ question: 'Blocking Q2?', options: [{ label: 'Opt A' }, { label: 'Opt B' }] }],
      },
    };
    const ansAsync1: TimelineEvent = {
      eventId: 'u-async1',
      sessionId,
      ts: t0 + 200,
      seq: 3,
      type: 'user.message',
      source: 'user',
      confidence: 'high',
      payload: { text: 'Yes', askQuestionEventId: 'async1' },
    };
    // Summary-truncated tool.result + blank explicit user.message must NOT mark blocking2 answered
    const summaryToolResult: TimelineEvent = {
      eventId: 'tr-sum-b2',
      sessionId,
      ts: t0 + 300,
      seq: 4,
      type: 'tool.result',
      source: 'daemon',
      confidence: 'high',
      summary: true,
      payload: { toolCallId: 'b2', status: 'tool.result', preview: { output: 'truncated' } },
    };
    const blankReply: TimelineEvent = {
      eventId: 'u-blank-b2',
      sessionId,
      ts: t0 + 400,
      seq: 5,
      type: 'user.message',
      source: 'user',
      confidence: 'high',
      payload: { text: '   ', askToolUseId: 'b2', askQuestionEventId: 'blocking2' },
    };

    const events = markTimelineHistoryReset([async1, blocking2, ansAsync1, summaryToolResult, blankReply]);
    const keyB2 = getPendingQuestionKey(sessionId, 'b2', 'blocking2');
    const renderView = (
      closed?: Map<string, AskQuestionDisposition>,
      submitted?: Map<string, string>,
      authoritative?: ReadonlySet<string>,
    ) => (
      <AskQuestionDismissContext.Provider
        value={{
          serverId,
          closedQuestions: closed,
          submittedAnswers: submitted,
          authoritativeQuestions: authoritative,
          dismiss: vi.fn(),
          dismissInline: vi.fn(),
        }}
      >
        <ChatView
          events={events}
          sessionId={sessionId}
          serverId={serverId}
          loading={false}
          onAskAnswer={vi.fn(() => true)}
        />
      </AskQuestionDismissContext.Provider>
    );

    const { container, rerender } = render(renderView(new Map(), new Map(), new Set()));
    const asyncCard = container.querySelector('.chat-view [data-event-id="async1"]') as HTMLElement;
    const blockingCard = container.querySelector('.chat-view [data-event-id="blocking2"]') as HTMLElement;
    expect(asyncCard.getAttribute('data-ask-state')).toBe('answered');
    expect(blockingCard.getAttribute('data-ask-state')).toBe('pending');
    expect(blockingCard.querySelector('button.ask-btn-submit')).not.toBeNull();

    // User A clicks optimistic 'Opt A' inline; then authoritative remote answer 'Opt B' overwrites it in compact view!
    const optALabel = Array.from(blockingCard.querySelectorAll('.ask-option-label')).find((el) => el.textContent === 'Opt A')!;
    act(() => {
      fireEvent.click(optALabel);
    });
    act(() => {
      fireEvent.click(blockingCard.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    });
    expect((container.querySelector('.chat-view [data-event-id="blocking2"]') as HTMLElement).querySelector('.ask-question-compact-answer')?.textContent).toBe('Opt A');

    // Rollback (not yet authoritative -> key deleted from contextSubmittedAnswers): card returns to interactive!
    rerender(renderView(new Map([[keyB2, 'answered']]), new Map([[keyB2, 'Opt A']]), new Set()));
    rerender(renderView(new Map(), new Map(), new Set()));
    expect((container.querySelector('.chat-view [data-event-id="blocking2"]') as HTMLElement).getAttribute('data-ask-state')).toBe('pending');

    // Re-click optimistic 'Opt A', then authoritative 'Opt B' arrives -> MUST display 'Opt B'!
    const blockingAgain = container.querySelector('.chat-view [data-event-id="blocking2"]') as HTMLElement;
    const optALabelAgain = Array.from(blockingAgain.querySelectorAll('.ask-option-label')).find((el) => el.textContent === 'Opt A')!;
    act(() => {
      fireEvent.click(optALabelAgain);
    });
    act(() => {
      fireEvent.click(blockingAgain.querySelector('button.ask-btn-submit') as HTMLButtonElement);
    });
    rerender(renderView(
      new Map([[keyB2, 'answered']]),
      new Map([[keyB2, 'Opt B']]),
      new Set([keyB2]),
    ));
    const settledB2 = container.querySelector('.chat-view [data-event-id="blocking2"]') as HTMLElement;
    expect(settledB2.getAttribute('data-ask-state')).toBe('answered');
    expect(settledB2.querySelector('.ask-question-compact-answer')?.textContent).toBe('Opt B');
  });

  it('never re-docks historical answered non-blocking questions scrolled past windowEvents (including eventHash and secondary server via resolveForServer)', () => {
    const oldAskEvtId = 'old-async-evt-1';
    const oldAsk = makeAskEvent(
      oldAskEvtId,
      [{ header: 'Region', question: 'Deploy region?', options: [{ label: 'US' }, { label: 'EU' }] }],
      'tu-old-async-1',
      1_700_000_000_000,
    );
    oldAsk.payload = { ...oldAsk.payload, nonBlocking: true };

    const oversizedEventId = `evt_${'z'.repeat(600)}`;
    const oldOversizedAsk = makeAskEvent(
      oversizedEventId,
      [{ question: 'Keep backup?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      '',
      1_700_000_000_500,
    );
    oldOversizedAsk.payload = { ...oldOversizedAsk.payload, nonBlocking: true };

    const oldAnsweredByCtx = makeAskEvent(
      'old-ctx-answered-1',
      [{ question: 'Enable flag?', options: [{ label: 'On' }, { label: 'Off' }] }],
      'tu-old-ctx-1',
      1_700_000_001_000,
    );
    oldAnsweredByCtx.payload = { ...oldAnsweredByCtx.payload, nonBlocking: true };

    const unattributedReply = makeTextEvent('u-old-reply-1', 'user.message', '[Region] EU', false, 1_700_000_002_000);

    // Push >250 filler messages so all three historical asks fall outside ChatView windowEvents.
    const fillers: TimelineEvent[] = Array.from({ length: 260 }, (_, idx) =>
      makeTextEvent(`filler-${idx}`, 'assistant.text', `log line ${idx}`, false, 1_700_000_010_000 + idx * 100),
    );
    const events = markTimelineHistoryReset([oldAsk, oldOversizedAsk, oldAnsweredByCtx, unattributedReply, ...fillers]);

    const hashKey = getPendingQuestionEventHashKey('deck_proj_brain', hashAskQuestionEventIdSync(oversizedEventId));
    const ctxKey = getPendingQuestionKey('deck_proj_brain', 'tu-old-ctx-1', 'old-ctx-answered-1');

    // Provide a context whose PRIMARY serverId is srv-primary, while ChatView renders secondary pane srv-secondary!
    const { container } = render(
      <AskQuestionDismissContext.Provider
        value={{
          serverId: 'srv-primary',
          closedQuestions: new Map(),
          submittedAnswers: new Map(),
          dismiss: () => {},
          resolveForServer: (sid) => (sid === 'srv-secondary'
            ? {
                serverId: 'srv-secondary',
                closedQuestions: new Map([[hashKey, 'answered' as AskQuestionDisposition]]),
                submittedAnswers: new Map([[ctxKey, 'On']]),
                authoritativeQuestions: new Set([ctxKey]),
                dismiss: () => {},
              }
            : null),
        }}
      >
        <ChatView
          events={events}
          loading={false}
          sessionState="idle"
          sessionId="deck_proj_brain"
          serverId="srv-secondary"
          sessions={[]}
          ws={null}
          onAskAnswer={() => true}
        />
      </AskQuestionDismissContext.Provider>,
    );

    expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
  });

  it('closes dual-ID cards on event-only/hash-only snapshots with zero reply events while keeping same-toolUseId sibling interactive', () => {
    const q1 = makeAskEvent('evt-dual-1', [{ question: 'First?', options: [{ label: 'One' }] }], 'tu-shared', 1_700_000_000_000);
    q1.payload = { ...q1.payload, nonBlocking: true };
    const q2 = makeAskEvent('evt-dual-2', [{ question: 'Second?', options: [{ label: 'Two' }] }], 'tu-shared', 1_700_000_001_000);
    q2.payload = { ...q2.payload, nonBlocking: true };
    const q3 = makeAskEvent('evt-only-match', [{ question: 'Third?', options: [{ label: 'Three' }] }], 'tu-other-3', 1_700_000_002_000);
    q3.payload = { ...q3.payload, nonBlocking: true };
    const hugeEventId = `evt_${'q'.repeat(600)}`;
    const q4 = makeAskEvent(hugeEventId, [{ question: 'Fourth?', options: [{ label: 'Four' }] }], 'tu-other-4', 1_700_000_003_000);
    q4.payload = { ...q4.payload, nonBlocking: true };

    const events = markTimelineHistoryReset([q1, q2, q3, q4]);
    let resolvedRecords = upsertAskQuestionResolvedRecord(undefined, {
      sessionName: 'deck_proj_brain',
      toolUseId: 'tu-shared',
      eventId: 'evt-dual-1',
      answer: 'One',
      disposition: 'answered',
      authoritative: true,
    }).map;
    resolvedRecords = upsertAskQuestionResolvedRecord(resolvedRecords, {
      sessionName: 'deck_proj_brain',
      eventId: 'evt-only-match',
      answer: 'Three',
      disposition: 'answered',
      authoritative: true,
    }).map;
    resolvedRecords = upsertAskQuestionResolvedRecord(resolvedRecords, {
      sessionName: 'deck_proj_brain',
      questionEventIdHash: hashAskQuestionEventIdSync(hugeEventId),
      disposition: 'inline_dismissed',
      authoritative: true,
    }).map;

    // Even with a legacy bare tool:tu-shared key present, resolvedRecords MUST keep evt-dual-2 interactive.
    const legacyToolKey = getPendingQuestionKey('deck_proj_brain', 'tu-shared', 'evt-dual-1');
    const { container } = render(
      <AskQuestionDismissContext.Provider
        value={{
          serverId: 'srv-a',
          closedQuestions: new Map([[legacyToolKey, 'answered' as AskQuestionDisposition]]),
          submittedAnswers: new Map([[legacyToolKey, 'One']]),
          authoritativeQuestions: new Set([legacyToolKey]),
          resolvedRecords,
          dismiss: () => {},
        }}
      >
        <ChatView
          events={events}
          loading={false}
          sessionState="idle"
          sessionId="deck_proj_brain"
          serverId="srv-a"
          sessions={[]}
          ws={null}
          onAskAnswer={() => true}
        />
      </AskQuestionDismissContext.Provider>,
    );

    const docked = Array.from(container.querySelectorAll('[data-testid="chat-pending-ask-dock"] [data-event-id]'));
    expect(docked.map((el) => el.getAttribute('data-event-id'))).toEqual(['evt-dual-2']);
    expect(docked[0]!.getAttribute('data-ask-state')).toBe('pending');
  });

  it('retires only the explicitly answered dual-ID (toolUseId, eventId) question over a >100 event tail while keeping the sibling sharing toolUseId docked', () => {
    const t0 = 1_797_196_500_000;
    const events: TimelineEvent[] = [
      {
        eventId: 'evt-hist-q1',
        type: 'ask.question',
        sessionId: 'deck_proj_brain',
        ts: t0,
        payload: {
          toolUseId: 'tu-reused-hist',
          nonBlocking: true,
          questions: [{ question: 'First?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        },
      },
      {
        eventId: 'evt-hist-reply-q1',
        type: 'user.message',
        sessionId: 'deck_proj_brain',
        ts: t0 + 1000,
        payload: {
          text: 'Yes',
          askToolUseId: 'tu-reused-hist',
          askQuestionEventId: 'evt-hist-q1',
        },
      },
      {
        eventId: 'evt-hist-q2',
        type: 'ask.question',
        sessionId: 'deck_proj_brain',
        ts: t0 + 2000,
        payload: {
          toolUseId: 'tu-reused-hist',
          nonBlocking: true,
          questions: [{ question: 'Second?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
        },
      },
      ...Array.from({ length: 130 }, (_, idx) => ({
        eventId: `evt-tail-${idx}`,
        type: 'assistant.text' as const,
        sessionId: 'deck_proj_brain',
        ts: t0 + 10_000 + idx * 10,
        payload: { text: `filler ${idx}`, streaming: false },
      })),
    ];

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        sessionState="idle"
        sessionId="deck_proj_brain"
        serverId="srv-a"
        sessions={[]}
        ws={null}
        onAskAnswer={() => true}
      />,
    );

    const docked = Array.from(container.querySelectorAll('[data-testid="chat-pending-ask-dock"] [data-event-id]'));
    expect(docked.map((el) => el.getAttribute('data-event-id'))).toEqual(['evt-hist-q2']);
    expect(docked[0]!.getAttribute('data-ask-state')).toBe('pending');
  });

  it('keeps q1 retired and only q2 docked over a >130 event tail for both tool-only legacy replies and native answered tool.results', () => {
    const t0 = 1_797_196_700_000;
    const filler = Array.from({ length: 130 }, (_, idx) => ({
      eventId: `evt-r4-tail-${idx}`,
      type: 'assistant.text' as const,
      sessionId: 'deck_proj_brain',
      ts: t0 + 10_000 + idx * 10,
      payload: { text: `filler ${idx}`, streaming: false },
    }));
    const q1: TimelineEvent = {
      eventId: 'evt-r4-q1',
      type: 'ask.question',
      sessionId: 'deck_proj_brain',
      ts: t0,
      payload: {
        toolUseId: 'tu-r4-shared',
        nonBlocking: true,
        questions: [{ question: 'First?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    };
    const q2: TimelineEvent = {
      eventId: 'evt-r4-q2',
      type: 'ask.question',
      sessionId: 'deck_proj_brain',
      ts: t0 + 2000,
      payload: {
        toolUseId: 'tu-r4-shared',
        nonBlocking: true,
        questions: [{ question: 'Second?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
      },
    };
    const cases: TimelineEvent[] = [
      {
        eventId: 'evt-r4-tool-only-reply',
        type: 'user.message',
        sessionId: 'deck_proj_brain',
        ts: t0 + 1000,
        payload: { text: 'Yes', askToolUseId: 'tu-r4-shared' },
      },
      {
        eventId: 'evt-r4-native-res',
        type: 'tool.result',
        sessionId: 'deck_proj_brain',
        ts: t0 + 1000,
        payload: { toolCallId: 'tu-r4-shared', output: 'User has answered your questions: "First?"="Yes"' },
      },
    ];
    for (const settlement of cases) {
      const { container, unmount } = render(
        <ChatView
          events={[q1, settlement, q2, ...filler]}
          loading={false}
          sessionState="idle"
          sessionId="deck_proj_brain"
          serverId="srv-a"
          sessions={[]}
          ws={null}
          onAskAnswer={() => true}
        />,
      );
      const docked = Array.from(container.querySelectorAll('[data-testid="chat-pending-ask-dock"] [data-event-id]'));
      expect(docked.map((el) => el.getAttribute('data-event-id'))).toEqual(['evt-r4-q2']);
      expect(docked[0]!.getAttribute('data-ask-state')).toBe('pending');
      unmount();
    }
  });

  it('retires canonical nonBlocking ask.question over a >130 event tail when paired with a placeholder tool.call in either order', () => {
    const t0 = 1_797_196_900_000;
    const filler = Array.from({ length: 130 }, (_, idx) => ({
      eventId: `evt-r5-tail-${idx}`,
      type: 'assistant.text' as const,
      sessionId: 'deck_proj_brain',
      ts: t0 + 10_000 + idx * 10,
      payload: { text: `filler ${idx}`, streaming: false },
    }));
    const tc: TimelineEvent = {
      eventId: 'tc-r5-ph',
      type: 'tool.call',
      sessionId: 'deck_proj_brain',
      ts: t0,
      payload: { tool: 'AskUserQuestion', toolCallId: 'tu-r5-ph', input: { questions: [{ question: 'Pick?', options: [{ label: 'Yes' }, { label: 'No' }] }] } },
    };
    const q1: TimelineEvent = {
      eventId: 'aq-r5-ph',
      type: 'ask.question',
      sessionId: 'deck_proj_brain',
      ts: t0 + 10,
      payload: { toolUseId: 'tu-r5-ph', nonBlocking: true, questions: [{ question: 'Pick?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
    };
    const res: TimelineEvent = {
      eventId: 'tr-r5-ph',
      type: 'tool.result',
      sessionId: 'deck_proj_brain',
      ts: t0 + 20,
      payload: { toolCallId: 'tu-r5-ph', output: 'User has answered your questions: "Pick?"="Yes"' },
    };
    for (const seq of [[tc, q1, res], [q1, tc, res]] as const) {
      const { container, unmount } = render(
        <ChatView events={[...seq, ...filler]} loading={false} sessionState="idle" sessionId="deck_proj_brain" serverId="srv-a" sessions={[]} ws={null} onAskAnswer={() => true} />,
      );
      expect(container.querySelector('[data-testid="chat-pending-ask-dock"]')).toBeNull();
      unmount();
    }
  });
});
