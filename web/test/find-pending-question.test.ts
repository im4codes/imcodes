import { describe, it, expect } from 'vitest';
import { AGENT_DELEGATION_SENDER_MARKER } from '@shared/agent-delegation.js';
import { extractAskQuestionsFromToolCallPayload } from '@shared/ask-question-normalize.js';
import { CHAT_MESSAGE_ORIGINS } from '@shared/chat-message-origin.js';
import { CRON_RUN_TIMELINE } from '@shared/cron-types.js';
import { PUSH_TIMELINE_EVENT_MAX_AGE_MS, TIMELINE_SUPPRESS_PUSH_FIELD } from '@shared/push-notifications.js';
import {
  ASYNC_ASK_QUESTION_MAX_AGE_MS,
  PRE_ASK_FLUSH_REORDER_WINDOW_MS,
  collectHistoryAskQuestionSnapshot,
  extractToolResultIdentity,
  findPendingAsyncQuestions,
  findTrailingAskQuestion,
  findTrailingAskQuestionWithBoundary,
  isAnyAskBoundaryEvent,
  isAskQuestionPushSuppressed,
  isInteractiveNonBlockingAskEvent,
  isStaleLiveAskQuestionEvent,
  mergeAskPlaceholderToolCalls,
  resolveAskQuestionAnswerMap,
} from '../src/find-pending-question.js';

const ask = (over: Record<string, unknown> = {}) => ({
  type: 'ask.question',
  payload: { toolUseId: 't1', questions: [{ question: 'Pick one', options: [{ label: 'A' }] }], waitMs: 5000, ...over },
});
const text = (streaming = false) => ({ type: 'assistant.text', payload: { text: 'ok', streaming } });
const user = () => ({ type: 'user.message', payload: { text: 'A' } });
const usage = () => ({ type: 'usage.update', payload: { inputTokens: 1 } });
const state = () => ({ type: 'session.state', payload: { state: 'idle' } });

const ciCallback = {
  type: 'user.message',
  payload: {
    text: 'CI failed\n[Callback ID: cb_repo_failed | source: repo]',
    messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
  },
};

it('recovers every unresolved async question without treating other user messages as answers', () => {
  const q1 = { ...ask({ nonBlocking: true, toolUseId: 'q1' }), eventId: 'async-1' };
  const q2 = { ...ask({ nonBlocking: true, toolUseId: 'q2' }), eventId: 'async-2' };
  const events = [q1, q2, q2, text(), state(), user()];
  expect(findTrailingAskQuestion(events)).toBeNull();
  expect(findPendingAsyncQuestions(events).map(q => q.toolUseId)).toEqual(['q1', 'q2']);
  expect(resolveAskQuestionAnswerMap(events).size).toBe(0);
  const answer = { ...user(), payload: { text: 'A', askToolUseId: 'q1' } };
  expect(findPendingAsyncQuestions([...events, answer]).map(q => q.toolUseId)).toEqual(['q2']);
  expect(resolveAskQuestionAnswerMap([...events, answer]).get('async-1')).toBe('A');
});

describe('non-human messages after an ask', () => {
  const question = { ...ask(), eventId: 'ask-1', ts: 1000 };

  it.each([
    { kind: 'CI callback', ...ciCallback.payload },
    { kind: 'agent message', text: 'Agent update', messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT },
    { kind: 'legacy delegation', text: `${AGENT_DELEGATION_SENDER_MARKER}\nMessage from IM.codes session: deck_sub_agent (label: Agent)\n\nUpdate` },
    { kind: 'legacy supervision', text: 'Supervision heartbeat', automation: true },
    { kind: 'legacy cron', text: 'Scheduled prompt', [CRON_RUN_TIMELINE.PAYLOAD_KEY]: { scheduleId: 's1' } },
    { kind: 'legacy P2P', text: 'Peer discussion', p2pRunId: 'run_1' },
  ])('ignores a $kind as a reply or a pending-question boundary', ({ kind: _kind, ...payload }) => {
    const events = [question, { type: 'user.message', payload }];
    expect(findTrailingAskQuestion(events)?.eventId).toBe(question.eventId);
    expect(resolveAskQuestionAnswerMap(events).has(question.eventId)).toBe(false);
  });

  it('recognizes a genuine human fallback answer after a CI callback', () => {
    const events = [question, ciCallback, user()];
    expect(findTrailingAskQuestion(events)).toBeNull();
    expect(resolveAskQuestionAnswerMap(events).get(question.eventId)).toBe('A');
  });

  it('requires human origin even when a message names the question explicitly', () => {
    const callbackWithId = { ...ciCallback, payload: { ...ciCallback.payload, askToolUseId: 't1' } };
    const events = [question, callbackWithId];
    expect(resolveAskQuestionAnswerMap(events).has(question.eventId)).toBe(false);
    const humanAnswer = {
      ...user(),
      payload: { text: 'A', askToolUseId: 't1', messageOrigin: CHAT_MESSAGE_ORIGINS.USER },
    };
    expect(resolveAskQuestionAnswerMap([...events, humanAnswer]).get(question.eventId)).toBe('A');
  });

  it('still closes the question unanswered when the assistant continues after a CI callback', () => {
    const flushed = { ...text(), ts: question.ts + PRE_ASK_FLUSH_REORDER_WINDOW_MS };
    expect(findTrailingAskQuestion([question, ciCallback, flushed])?.eventId).toBe(question.eventId);
    const events = [question, ciCallback, { ...flushed, ts: flushed.ts + 1 }];
    expect(findTrailingAskQuestion(events)).toBeNull();
    expect(resolveAskQuestionAnswerMap(events).has(question.eventId)).toBe(false);
  });
});

describe('findTrailingAskQuestion', () => {
  it('returns the question when it is the trailing visible event', () => {
    const q = findTrailingAskQuestion([user(), text(), ask()]);
    expect(q).toEqual({ toolUseId: 't1', questions: [{ question: 'Pick one', options: [{ label: 'A' }] }], waitMs: 5000 });
  });

  it('ignores trailing non-visible events (usage.update / session.state)', () => {
    const q = findTrailingAskQuestion([ask(), usage(), state()]);
    expect(q?.toolUseId).toBe('t1');
  });

  it('ignores a trailing streaming assistant.text (not a real message)', () => {
    const q = findTrailingAskQuestion([ask(), text(true)]);
    expect(q?.toolUseId).toBe('t1');
  });

  it('returns null when a user answer follows the question', () => {
    expect(findTrailingAskQuestion([ask(), user()])).toBeNull();
  });

  it('returns null when the model self-continued (final assistant.text after)', () => {
    expect(findTrailingAskQuestion([ask(), text(false)])).toBeNull();
  });

  it('returns null when there is no question, or it has no questions', () => {
    expect(findTrailingAskQuestion([user(), text()])).toBeNull();
    expect(findTrailingAskQuestion([ask({ questions: [] })])).toBeNull();
  });

  it('normalizes string[] options and is_multi_select on canonical ask.question events', () => {
    const q = findTrailingAskQuestion([{
      type: 'ask.question',
      payload: {
        toolUseId: 'agy-1',
        questions: [{ question: 'Pick env', is_multi_select: true, options: ['Dev', 'Prod'] }],
      },
    }]);
    expect(q).toEqual({
      toolUseId: 'agy-1',
      questions: [{ question: 'Pick env', multiSelect: true, options: [{ label: 'Dev' }, { label: 'Prod' }] }],
    });
  });

  it('detects trailing raw tool.call ask_question from older daemons and resolves id', () => {
    const q = findTrailingAskQuestion([
      user(),
      {
        eventId: 'ev-call-1',
        type: 'tool.call',
        payload: {
          tool: 'ask_question',
          toolCallId: 'tc-99',
          input: { question: 'Proceed?', is_multi_select: true, options: ['Yes', 'No'] },
        },
      },
      usage(),
      state(),
      text(true),
    ]);
    expect(q).toEqual({
      toolUseId: 'tc-99',
      eventId: 'ev-call-1',
      questions: [{ question: 'Proceed?', multiSelect: true, options: [{ label: 'Yes' }, { label: 'No' }] }],
    });
  });

  it('returns null for raw tool.call ask_question followed by tool.result, user.message, or final assistant.text', () => {
    const rawCall = {
      eventId: 'ev-call-2',
      type: 'tool.call',
      payload: {
        tool: 'ask_question',
        toolCallId: 'tc-2',
        input: JSON.stringify({ question: 'Confirm?', options: ['A', 'B'] }),
      },
    };
    expect(findTrailingAskQuestion([rawCall, { type: 'tool.result', payload: { toolCallId: 'tc-2', output: 'A' } }])).toBeNull();
    expect(findTrailingAskQuestion([rawCall, user()])).toBeNull();
    expect(findTrailingAskQuestion([rawCall, text(false)])).toBeNull();
    expect(findTrailingAskQuestion([{
      ...rawCall,
      payload: { ...rawCall.payload, _merged: true, _callPayloadInput: rawCall.payload.input },
    }])).toBeNull();
  });

  it('detects "Run ask_question" and inline-JSON variants when unmerged, and returns null once merged or answered', () => {
    const runCall = {
      eventId: 'ev-run-1',
      type: 'tool.call',
      payload: {
        tool: 'Run ask_question',
        toolCallId: 'tc-run-1',
        input: { question: 'Proceed?', is_multi_select: false, options: ['Yes', 'No'] },
      },
    };
    expect(findTrailingAskQuestion([user(), runCall])).toEqual({
      toolUseId: 'tc-run-1',
      eventId: 'ev-run-1',
      questions: [{ question: 'Proceed?', multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }],
    });

    const inlineCall = {
      eventId: 'ev-run-inline',
      type: 'tool.call',
      payload: {
        tool: 'Run ask_question {"is_multi_select":false,"options":["A","B"],"question":"Pick inline?"}',
        toolCallId: 'tc-run-inline',
      },
    };
    expect(findTrailingAskQuestion([inlineCall])).toEqual({
      toolUseId: 'tc-run-inline',
      eventId: 'ev-run-inline',
      questions: [{ question: 'Pick inline?', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }],
    });

    expect(findTrailingAskQuestion([{ ...runCall, payload: { ...runCall.payload, _merged: true } }])).toBeNull();
    expect(findTrailingAskQuestion([{ ...runCall, payload: { ...runCall.payload, _toolFailed: true } }])).toBeNull();
    expect(findTrailingAskQuestion([runCall, { type: 'tool.result', payload: { toolCallId: 'tc-run-1', output: 'Yes' } }])).toBeNull();
    expect(findTrailingAskQuestion([runCall, user()])).toBeNull();
    expect(findTrailingAskQuestion([runCall, text(false)])).toBeNull();
  });

  it('continues past an empty ask_question tool.call to find the canonical ask.question and clears once tool.result completes it', () => {
    const emptyCall = {
      eventId: 'ev-empty-call',
      type: 'tool.call',
      payload: { tool: 'ask_question', toolCallId: 't1', input: {} },
    };
    const transient = [
      { type: 'agent.status', payload: { status: 'waiting' } },
      { type: 'assistant.thinking', payload: { text: 'hmm' } },
      usage(),
      state(),
    ];
    expect(findTrailingAskQuestion([ask(), emptyCall, ...transient])).toEqual({
      toolUseId: 't1',
      questions: [{ question: 'Pick one', options: [{ label: 'A' }] }],
      waitMs: 5000,
    });
    expect(findTrailingAskQuestion([ask(), { type: 'tool.result', payload: { toolCallId: 't1', output: 'A' } }])).toBeNull();
  });

  it('preserves eventId when canonical ask.question carries empty toolUseId', () => {
    const q = findTrailingAskQuestion([{
      eventId: 'evt-empty-1',
      type: 'ask.question',
      payload: {
        toolUseId: '',
        questions: [{ question: 'No call id?', options: ['A', 'B'] }],
      },
    }]);
    expect(q).toEqual({
      toolUseId: '',
      eventId: 'evt-empty-1',
      questions: [{ question: 'No call id?', options: [{ label: 'A' }, { label: 'B' }] }],
    });
  });

  it('tolerates legacy daemon pre-ask assistant.text flushed within 2000ms after ask.question (and raw ask_question tool.call)', () => {
    const askAt = { ...ask(), ts: 1_700_000_000_000 };
    const flushed59ms = { ...text(false), ts: 1_700_000_000_059 };
    const flushedAtBoundary = { ...text(false), ts: 1_700_000_002_000 };
    const memoryCompression = { type: 'memory.compression', ts: 1_700_000_001_800, payload: {} };

    expect(findTrailingAskQuestion([askAt, flushed59ms, memoryCompression])?.toolUseId).toBe('t1');
    expect(findTrailingAskQuestion([askAt, flushedAtBoundary])?.toolUseId).toBe('t1');

    const rawCallAt = {
      eventId: 'ev-call-reorder',
      type: 'tool.call',
      ts: 1_700_000_010_000,
      payload: {
        tool: 'ask_question',
        toolCallId: 'tc-reorder',
        input: { question: 'Which target?', options: ['A', 'B'] },
      },
    };
    expect(findTrailingAskQuestion([rawCallAt, { ...text(false), ts: 1_700_000_010_059 }])?.toolUseId).toBe('tc-reorder');
  });

  it('returns null when trailing assistant.text exceeds 2000ms, precedes ask.ts, lacks ts, or is followed by user.message / tool.result', () => {
    const askAt = { ...ask(), ts: 1_700_000_000_000 };
    // > 2000ms later is treated as a real continuation
    expect(findTrailingAskQuestion([askAt, { ...text(false), ts: 1_700_000_002_001 }])).toBeNull();
    // Negative delta or missing ts on either side does not tolerate
    expect(findTrailingAskQuestion([askAt, { ...text(false), ts: 1_699_999_999_999 }])).toBeNull();
    expect(findTrailingAskQuestion([askAt, text(false)])).toBeNull();
    expect(findTrailingAskQuestion([ask(), { ...text(false), ts: 1_700_000_000_059 }])).toBeNull();
    // user.message or matching tool.result still clears pending even with a 59ms text
    expect(findTrailingAskQuestion([askAt, { ...text(false), ts: 1_700_000_000_059 }, user()])).toBeNull();
    expect(findTrailingAskQuestion([
      askAt,
      { ...text(false), ts: 1_700_000_000_059 },
      { type: 'tool.result', payload: { toolCallId: 't1', output: 'A' } },
    ])).toBeNull();
  });
});

describe('resolveAskQuestionAnswerMap', () => {
  it('resolves local submit, explicit askToolUseId user reply over earlier tool.result, raw tool.result compat, and unattributed immediate reply while stopping before unrelated turns', () => {
    const events = [
      {
        eventId: 'ask-toolid',
        type: 'ask.question',
        ts: 1_700_000_000_000,
        payload: { toolUseId: 'tu-1', questions: [{ question: 'Pick env', options: [{ label: 'Staging' }, { label: 'Prod' }] }] },
      },
      {
        eventId: 'u-interleaved',
        type: 'user.message',
        ts: 1_700_000_000_500,
        payload: { text: 'Other note' },
      },
      {
        eventId: 'u-match',
        type: 'user.message',
        ts: 1_700_000_001_000,
        payload: { text: 'Prod', askToolUseId: 'tu-1' },
      },
      {
        eventId: 'tc-ask',
        type: 'tool.call',
        ts: 1_700_000_002_000,
        payload: { tool: 'ask_question', toolCallId: 'tc-9', input: { question: 'Branch?', options: ['main', 'dev'] } },
      },
      {
        eventId: 'tr-ask',
        type: 'tool.result',
        ts: 1_700_000_002_500,
        payload: { toolCallId: 'tc-9', output: 'dev' },
      },
      {
        eventId: 'tc-prefer-user',
        type: 'tool.call',
        ts: 1_700_000_002_700,
        payload: { tool: 'ask_question', toolCallId: 'tc-10', input: { question: 'Target?', options: ['A', 'B'] } },
      },
      {
        eventId: 'tr-early',
        type: 'tool.result',
        ts: 1_700_000_002_800,
        payload: { toolCallId: 'tc-10', output: 'Tool summary' },
      },
      {
        eventId: 'u-explicit-after-tr',
        type: 'user.message',
        ts: 1_700_000_002_900,
        payload: { text: 'Explicit B', askToolUseId: 'tc-10' },
      },
      {
        eventId: 'ask-other-id',
        type: 'ask.question',
        ts: 1_700_000_003_000,
        payload: { toolUseId: 'tu-a', questions: [{ question: 'Other id?', options: [{ label: 'X' }] }] },
      },
      {
        eventId: 'u-other-id',
        type: 'user.message',
        ts: 1_700_000_003_500,
        payload: { text: 'Restart worker', askToolUseId: 'tu-b' },
      },
      {
        eventId: 'ask-assistant-stop',
        type: 'ask.question',
        ts: 1_700_000_010_000,
        payload: { toolUseId: 'tu-stop', questions: [{ question: 'Assistant next?', options: [{ label: 'A' }] }] },
      },
      {
        eventId: 'a-2001ms',
        type: 'assistant.text',
        ts: 1_700_000_012_001,
        payload: { text: 'Continuing automatically', streaming: false },
      },
      {
        eventId: 'u-later-cmd',
        type: 'user.message',
        ts: 1_700_000_012_500,
        payload: { text: 'Restart worker' },
      },
      {
        eventId: 'ask-empty-boundary',
        type: 'ask.question',
        ts: 1_700_000_020_000,
        payload: { toolUseId: 'tu-eb', questions: [{ question: 'Superseded by empty ask?', options: [{ label: 'A' }] }] },
      },
      {
        eventId: 'ask-empty',
        type: 'ask.question',
        ts: 1_700_000_020_100,
        payload: { toolUseId: 'tu-empty', questions: [] },
      },
      {
        eventId: 'u-after-empty-ask',
        type: 'user.message',
        ts: 1_700_000_020_200,
        payload: { text: 'Restart worker' },
      },
      {
        eventId: 'ask-canonical-tr-stop',
        type: 'ask.question',
        ts: 1_700_000_022_000,
        payload: { toolUseId: 'tu-trstop', questions: [{ question: 'Canonical TR stop?', options: [{ label: 'Yes' }] }] },
      },
      {
        eventId: 'tr-canonical-stop',
        type: 'tool.result',
        ts: 1_700_000_022_100,
        payload: { toolCallId: 'tu-trstop', output: 'Tool summary' },
      },
      {
        eventId: 'u-after-canonical-tr',
        type: 'user.message',
        ts: 1_700_000_022_200,
        payload: { text: 'Restart worker' },
      },
      {
        eventId: 'ask-unattributed',
        type: 'ask.question',
        ts: 1_700_000_025_000,
        payload: { toolUseId: 'tu-legacy', questions: [{ question: 'Legacy immediate?', options: [{ label: 'Yes' }] }] },
      },
      {
        eventId: 'u-legacy',
        type: 'user.message',
        ts: 1_700_000_025_500,
        payload: { text: 'Yes' },
      },
      {
        eventId: 'ask-just-submitted',
        type: 'ask.question',
        ts: 1_700_000_030_000,
        payload: { toolUseId: 'tu-live', questions: [{ question: 'Live?', options: [{ label: 'Now' }] }] },
      },
    ];

    const map = resolveAskQuestionAnswerMap(events, { 'ask-just-submitted': 'Now' });
    expect(map.get('ask-toolid')).toBe('Prod');
    expect(map.get('tc-ask')).toBe('dev');
    expect(map.get('tc-prefer-user')).toBe('Explicit B');
    expect(map.has('ask-other-id')).toBe(false);
    expect(map.has('ask-assistant-stop')).toBe(false);
    expect(map.has('ask-empty-boundary')).toBe(false);
    expect(map.has('ask-canonical-tr-stop')).toBe(false);
    expect(map.get('ask-unattributed')).toBe('Yes');
    expect(map.get('ask-just-submitted')).toBe('Now');
  });

  it('collectHistoryAskQuestionSnapshot reports trailing, unresolved async questions, and all seen identities', () => {
    const answeredBlocking = { ...ask({ toolUseId: 'q-answered' }), eventId: 'evt-answered' };
    const answerMsg = { type: 'user.message', payload: { text: 'Done', askToolUseId: 'q-answered' } };
    const asyncPending = { ...ask({ nonBlocking: true, toolUseId: 'q-async-pending' }), eventId: 'evt-async-pending' };
    const asyncClosed = { ...ask({ nonBlocking: true, toolUseId: 'q-async-closed' }), eventId: 'evt-async-closed' };
    const asyncAnswer = { type: 'user.message', payload: { text: 'Ok', askToolUseId: 'q-async-closed' } };
    const trailingBlocking = { ...ask({ toolUseId: 'q-trailing' }), eventId: 'evt-trailing' };

    const snap = collectHistoryAskQuestionSnapshot([
      answeredBlocking,
      answerMsg,
      asyncClosed,
      asyncAnswer,
      asyncPending,
      trailingBlocking,
      state(),
    ] as any);

    expect(snap.trailing?.toolUseId).toBe('q-trailing');
    expect(snap.asyncQuestions.map((q) => q.toolUseId)).toEqual(['q-async-pending']);
    expect(snap.seenIdentities.has('tool:q-answered')).toBe(true);
    expect(snap.seenIdentities.has('event:evt-answered')).toBe(true);
    expect(snap.seenIdentities.has('tool:q-async-closed')).toBe(true);
    expect(snap.seenIdentities.has('tool:q-async-pending')).toBe(true);
    expect(snap.seenIdentities.has('tool:q-trailing')).toBe(true);
    expect(snap.answeredToolIds.has('q-answered')).toBe(true);
    expect(snap.answeredToolIds.has('q-async-closed')).toBe(true);
    expect(snap.answeredToolIds.has('q-async-pending')).toBe(false);
  });

  it('collectHistoryAskQuestionSnapshot captures explicit answers, tool.result ids, and terminal timestamps even without the ask event', () => {
    const snap = collectHistoryAskQuestionSnapshot([
      { ...ciCallback, ts: 9_000 },
      { type: 'assistant.text', ts: 4_000, payload: { text: 'streaming...', streaming: true } },
      { type: 'assistant.text', ts: 3_000, payload: { text: 'final text', streaming: false } },
      { type: 'user.message', ts: 5_000, payload: { text: 'Answered missing ask', askToolUseId: 'q-missing-async' } },
      { type: 'tool.result', ts: 6_000, payload: { toolCallId: 'q-missing-tool' } },
      { type: 'user.message', ts: 2_500, payload: { text: 'Unrelated human reply' } },
    ] as any);

    expect(snap.trailing).toBeNull();
    expect(snap.asyncQuestions).toEqual([]);
    expect(snap.seenIdentities.size).toBe(0);
    expect([...snap.answeredToolIds]).toEqual(['q-missing-async']);
    expect([...snap.completedToolIds]).toEqual(['q-missing-tool']);
    // Must ignore ciCallback (9_000) and streaming assistant.text (4_000)
    expect(snap.latestHumanTerminalTs).toBe(5_000);
    expect(snap.latestAssistantTerminalTs).toBe(3_000);
  });

  it('expires async questions on >= 2 unattributed human messages, post-user completed turn, or > 30m age while keeping explicit askToolUseId answers safe', () => {
    const q1 = { ...ask({ nonBlocking: true, toolUseId: 'q1' }), eventId: 'async-1' };
    const q2 = { ...ask({ nonBlocking: true, toolUseId: 'q2' }), eventId: 'async-2' };
    const unrelatedUser = () => ({ type: 'user.message', payload: { text: 'Other unrelated chat' } });

    expect(findPendingAsyncQuestions([q1, unrelatedUser(), unrelatedUser()])).toEqual([]);
    expect(findPendingAsyncQuestions([q1, unrelatedUser(), q2, unrelatedUser()]).map((q) => q.toolUseId)).toEqual(['q2']);
    expect(findPendingAsyncQuestions([q1, unrelatedUser(), text(false)])).toEqual([]);
    expect(findPendingAsyncQuestions([q1, unrelatedUser(), state()])).toEqual([]);

    // Non-human messages and streaming assistant text do not expire async questions.
    expect(findPendingAsyncQuestions([q1, ciCallback, ciCallback, text(true)]).map((q) => q.toolUseId)).toEqual(['q1']);
    expect(findPendingAsyncQuestions([q1, unrelatedUser(), text(true)]).map((q) => q.toolUseId)).toEqual(['q1']);

    // Age expiry relative to options.nowMs or later timeline event ts, preserving legacy 1_700_000_000_000 fixtures when no nowMs is passed.
    const baseTs = 1_700_000_000_000;
    const oldAsk = { ...ask({ nonBlocking: true, toolUseId: 'q-old' }), eventId: 'async-old', ts: baseTs };
    const freshAsk = { ...ask({ nonBlocking: true, toolUseId: 'q-fresh' }), eventId: 'async-fresh', ts: baseTs + ASYNC_ASK_QUESTION_MAX_AGE_MS + 10_000 };
    expect(findPendingAsyncQuestions([oldAsk]).map((q) => q.toolUseId)).toEqual(['q-old']);
    expect(findPendingAsyncQuestions([oldAsk, freshAsk]).map((q) => q.toolUseId)).toEqual(['q-fresh']);
    expect(findPendingAsyncQuestions([oldAsk], { nowMs: baseTs + ASYNC_ASK_QUESTION_MAX_AGE_MS }).map((q) => q.toolUseId)).toEqual(['q-old']);
    expect(findPendingAsyncQuestions([oldAsk], { nowMs: baseTs + ASYNC_ASK_QUESTION_MAX_AGE_MS + 1 })).toEqual([]);
  });

  it('closes blocking trailing asks on terminal session.state (stopped/error) and propagates terminal ts into history snapshots', () => {
    const stopped = { type: 'session.state', ts: 8_000, payload: { state: 'stopped' } };
    const errored = { type: 'session.state', ts: 8_500, payload: { state: 'error' } };
    const running = { type: 'session.state', ts: 7_500, payload: { state: 'running' } };

    expect(findTrailingAskQuestion([ask(), running])?.toolUseId).toBe('t1');
    expect(findTrailingAskQuestionWithBoundary([ask(), stopped])).toEqual({ question: null, stopIndex: 1 });
    expect(findTrailingAskQuestionWithBoundary([ask(), errored])).toEqual({ question: null, stopIndex: 1 });

    const rawCall = {
      eventId: 'ev-raw-stop',
      type: 'tool.call',
      payload: {
        tool: 'ask_question',
        toolCallId: 'tc-raw-stop',
        input: { question: 'Proceed?', options: ['Yes', 'No'] },
      },
    };
    expect(findTrailingAskQuestion([rawCall, stopped])).toBeNull();
    expect(collectHistoryAskQuestionSnapshot([stopped]).latestHumanTerminalTs).toBe(8_000);
    expect(collectHistoryAskQuestionSnapshot([errored]).latestHumanTerminalTs).toBe(8_500);
  });

  it('suppresses modal surfacing for suppressPush asks (blocking, async, raw tool.call) while keeping inline ChatView answer readability and normal history recovery', () => {
    const suppressedBlocking = {
      ...ask({ toolUseId: 'q-sup-block', [TIMELINE_SUPPRESS_PUSH_FIELD]: true }),
      eventId: 'evt-sup-block',
      ts: 1_700_000_000_000,
    };
    const suppressedAsync = {
      ...ask({ toolUseId: 'q-sup-async', nonBlocking: true, [TIMELINE_SUPPRESS_PUSH_FIELD]: true }),
      eventId: 'evt-sup-async',
      ts: Date.now(),
    };
    const suppressedRaw = {
      eventId: 'evt-sup-raw',
      type: 'tool.call',
      ts: Date.now(),
      payload: {
        tool: 'Run ask_question',
        toolCallId: 'tc-sup-raw',
        [TIMELINE_SUPPRESS_PUSH_FIELD]: true,
        input: { question: 'Suppressed raw?', options: ['A', 'B'] },
      },
    };
    const normalHistoricalBlocking = {
      ...ask({ toolUseId: 'q-hist-ok' }),
      eventId: 'evt-hist-ok',
      ts: Date.now() - PUSH_TIMELINE_EVENT_MAX_AGE_MS - 60_000, // 3 min old: valid history recovery (not live-suppressed)
    };

    // Modal snapshot and modal-scoped trailing check exclude suppressPush, while default shared trailing scan
    // preserves unanswered inline ChatView interactivity.
    expect(findTrailingAskQuestion([suppressedBlocking])?.toolUseId).toBe('q-sup-block');
    expect(findTrailingAskQuestion([suppressedRaw])?.toolUseId).toBe('tc-sup-raw');
    expect(findTrailingAskQuestion([suppressedBlocking], { excludePushSuppressed: true })).toBeNull();
    expect(findTrailingAskQuestion([suppressedRaw], { excludePushSuppressed: true })).toBeNull();
    expect(findPendingAsyncQuestions([suppressedAsync], { nowMs: Date.now() })).toEqual([]);
    const snap = collectHistoryAskQuestionSnapshot([suppressedBlocking, suppressedAsync, suppressedRaw], { nowMs: Date.now() });
    expect(snap.trailing).toBeNull();
    expect(snap.asyncQuestions).toEqual([]);
    expect(snap.seenIdentities.has('tool:q-sup-block')).toBe(true);
    expect(snap.seenIdentities.has('tool:tc-sup-raw')).toBe(true);

    // Normal historical blocking prompt without suppressPush stays recoverable via modal history recovery too.
    expect(findTrailingAskQuestion([normalHistoricalBlocking], { excludePushSuppressed: true })?.toolUseId).toBe('q-hist-ok');
    expect(isAskQuestionPushSuppressed(suppressedBlocking)).toBe(true);
    expect(isAskQuestionPushSuppressed(normalHistoricalBlocking)).toBe(false);
    expect(isStaleLiveAskQuestionEvent(normalHistoricalBlocking, Date.now())).toBe(true);
    expect(isStaleLiveAskQuestionEvent(suppressedRaw, Date.now())).toBe(true);

    // Inline ChatView cards stay readable & answerable even when suppressPush is set.
    const answer = { type: 'user.message', payload: { text: 'A', askToolUseId: 'tc-sup-raw' } };
    expect(resolveAskQuestionAnswerMap([suppressedRaw, answer]).get('evt-sup-raw')).toBe('A');
  });

  it('extractToolResultIdentity extracts trimmed string/numeric IDs across toolCallId, toolUseId, callId, and id', () => {
    expect(extractToolResultIdentity({ toolCallId: ' tc-1 ' })).toBe('tc-1');
    expect(extractToolResultIdentity({ toolUseId: ' tu-2 ' })).toBe('tu-2');
    expect(extractToolResultIdentity({ callId: ' call-3 ' })).toBe('call-3');
    expect(extractToolResultIdentity({ id: 42 })).toBe('42');
    expect(extractToolResultIdentity({ toolCallId: '  ', toolUseId: 'tu-fallback' })).toBe('tu-fallback');
    expect(extractToolResultIdentity({ toolCallId: '  ' })).toBe('');
    expect(extractToolResultIdentity(undefined)).toBe('');
  });

  it('detects pending Run mcp_imcodes-memory_ask_user tool.call containing host-injected string toolSummary while ignoring invalid non-string toolSummary', () => {
    const pendingWithSummary = {
      eventId: 'evt-agy-summary',
      type: 'tool.call',
      ts: 1_700_000_020_000,
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolCallId: 'call_4838477385495512747',
        input: {
          questions: [
            { question: 'Confirm pricing formula?', header: 'Pricing', options: [{ label: 'A (Recommended)' }, { label: 'B' }] },
          ],
          toolSummary: 'Confirm pricing formula and target environment',
        },
      },
    };
    const found = findTrailingAskQuestion([pendingWithSummary]);
    expect(found).not.toBeNull();
    expect(found?.toolUseId).toBe('call_4838477385495512747');
    expect(found?.questions).toHaveLength(1);

    const malformedSummary = {
      ...pendingWithSummary,
      payload: {
        ...pendingWithSummary.payload,
        input: {
          questions: [{ question: 'Confirm pricing formula?' }],
          toolSummary: 123,
        },
      },
    };
    expect(findTrailingAskQuestion([malformedSummary])).toBeNull();
  });

  it('detects pending call_mcp_tool ask_user fallback (including inline JSON) with toolSummary while ignoring ordinary call_mcp_tool wrappers', () => {
    const wrappedAsk = {
      eventId: 'evt-wrap-ask',
      type: 'tool.call',
      ts: 1_700_000_021_000,
      payload: {
        tool: 'call_mcp_tool',
        toolCallId: 'call_wrap_ask_1',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: {
            questions: [{ question: 'Wrapped target?', options: [{ label: 'A (Recommended)' }, { label: 'B' }] }],
            toolSummary: 'Inner summary',
          },
          toolSummary: 'Outer summary',
        },
      },
    };
    const found = findTrailingAskQuestion([wrappedAsk]);
    expect(found?.toolUseId).toBe('call_wrap_ask_1');
    expect(found?.questions).toHaveLength(1);

    const ordinaryMcpAfterAsk = {
      eventId: 'evt-wrap-search',
      type: 'tool.call',
      ts: 1_700_000_022_000,
      payload: {
        tool: 'call_mcp_tool',
        toolCallId: 'call_wrap_search_1',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'search_memory',
          Arguments: { query: 'test' },
        },
      },
    };
    expect(findTrailingAskQuestion([ordinaryMcpAfterAsk])).toBeNull();
    const snap = collectHistoryAskQuestionSnapshot([ordinaryMcpAfterAsk]);
    expect(snap.seenIdentities.has('tool:call_wrap_search_1')).toBe(false);
    // An unrelated call_mcp_tool must NOT stop answer boundary scanning for an earlier ask
    const snapAsk = collectHistoryAskQuestionSnapshot([wrappedAsk]);
    expect(snapAsk.seenIdentities.has('tool:call_wrap_ask_1')).toBe(true);
    expect(isAnyAskBoundaryEvent(ordinaryMcpAfterAsk)).toBe(false);
    expect(isAnyAskBoundaryEvent(wrappedAsk)).toBe(true);

    // Inline JSON + host-placeholder { toolSummary } succeeds, while inline JSON + explicit invalid input stops fallback
    const inlineDirectPlaceholder = {
      eventId: 'evt-inline-direct-placeholder',
      type: 'tool.call',
      ts: 1_700_000_023_000,
      payload: {
        tool: `Run mcp_imcodes-memory_ask_user ${JSON.stringify({
          questions: [{ question: 'Inline placeholder?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        })}`,
        toolCallId: 'call_inline_direct_placeholder',
        input: { toolSummary: 'Host metadata only' },
      },
    };
    const inlineWrapPlaceholder = {
      eventId: 'evt-inline-wrap-placeholder',
      type: 'tool.call',
      ts: 1_700_000_024_000,
      payload: {
        tool: `Run call_mcp_tool ${JSON.stringify({
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: {
            questions: [{ question: 'Wrapped inline placeholder?', options: [{ label: 'Yes' }, { label: 'No' }] }],
          },
        })}`,
        toolCallId: 'call_inline_wrap_placeholder',
        input: { toolSummary: 'Host metadata only' },
      },
    };
    expect(findTrailingAskQuestion([inlineDirectPlaceholder])?.questions).toHaveLength(1);
    expect(findTrailingAskQuestion([inlineWrapPlaceholder])?.questions).toHaveLength(1);

    const inlineDirectExplicitInvalid = {
      eventId: 'evt-inline-direct-bad',
      type: 'tool.call',
      ts: 1_700_000_025_000,
      payload: {
        tool: `Run mcp_imcodes-memory_ask_user ${JSON.stringify({
          questions: [{ question: 'Inline valid?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        })}`,
        toolCallId: 'call_inline_direct_bad',
        input: {
          questions: [{ question: 'Input valid?', options: [{ label: 'Yes' }, { label: 'No' }] }],
          toolSummary: 123,
        },
      },
    };
    const inlineWrapExplicitInvalid = {
      eventId: 'evt-inline-wrap-bad',
      type: 'tool.call',
      ts: 1_700_000_026_000,
      payload: {
        tool: `Run call_mcp_tool ${JSON.stringify({
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: {
            questions: [{ question: 'Wrapped inline valid?', options: [{ label: 'Yes' }, { label: 'No' }] }],
          },
        })}`,
        toolCallId: 'call_inline_wrap_bad',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: {
            questions: [{ question: 'Input valid?', options: [{ label: 'Yes' }, { label: 'No' }] }],
            toolSummary: 123,
          },
        },
      },
    };
    expect(findTrailingAskQuestion([inlineDirectExplicitInvalid])).toBeNull();
    expect(findTrailingAskQuestion([inlineWrapExplicitInvalid])).toBeNull();

    // Merged tool.call with synthetic display `input` ("... ✓") + `_callPayloadInput`
    const mergedWithInlineAndPlaceholder = {
      eventId: 'evt-merged-inline-placeholder',
      type: 'tool.call',
      ts: 1_700_000_027_000,
      payload: {
        tool: `Run mcp_imcodes-memory_ask_user ${JSON.stringify({
          questions: [{ question: 'Merged inline?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        })}`,
        toolCallId: 'call_merged_inline_placeholder',
        input: 'Host metadata only ✓',
        _merged: true,
        _callPayloadInput: { toolSummary: 'Host metadata only' },
      },
    };
    const mergedWithResultDetail = {
      eventId: 'evt-merged-result-detail',
      type: 'tool.call',
      ts: 1_700_000_028_000,
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolCallId: 'call_merged_result_detail',
        input: '✓',
        _merged: true,
        _callPayloadInput: { toolSummary: 'Host metadata only' },
        _resultDetail: {
          input: {
            questions: [{ question: 'Merged detail?', options: [{ label: 'Yes' }, { label: 'No' }] }],
            toolSummary: 'Result summary',
          },
        },
      },
    };
    expect(findTrailingAskQuestion([mergedWithInlineAndPlaceholder])).toBeNull();
    expect(extractAskQuestionsFromToolCallPayload(mergedWithInlineAndPlaceholder.payload)).toHaveLength(1);
    expect(extractAskQuestionsFromToolCallPayload(mergedWithResultDetail.payload)).toHaveLength(1);
    expect(isAnyAskBoundaryEvent(mergedWithInlineAndPlaceholder)).toBe(true);
    expect(isAnyAskBoundaryEvent(mergedWithResultDetail)).toBe(true);
    const mergedSnap = collectHistoryAskQuestionSnapshot([
      mergedWithInlineAndPlaceholder,
      mergedWithResultDetail,
    ]);
    expect(mergedSnap.seenIdentities.has('tool:call_merged_inline_placeholder')).toBe(true);
    expect(mergedSnap.seenIdentities.has('tool:call_merged_result_detail')).toBe(true);

    // Antigravity ACP "MCP Tool ask_user" wrapping call_mcp_tool payload tracks pending question cleanly
    const mcpToolAskCall = {
      eventId: 'evt-mcp-tool-ask',
      type: 'tool.call',
      ts: 1_700_000_029_000,
      payload: {
        tool: 'MCP Tool ask_user',
        toolCallId: 'call_9924740466854945939',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: {
            questions: [{ question: 'Pending MCP Tool ask_user?', options: [{ label: 'Yes' }, { label: 'No' }] }],
          },
        },
      },
    };
    const mcpToolSearchCall = {
      eventId: 'evt-mcp-tool-search',
      type: 'tool.call',
      ts: 1_700_000_029_500,
      payload: {
        tool: 'MCP Tool search_memory',
        toolCallId: 'call_search_mem',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'search_memory',
          Arguments: { query: 'test' },
        },
      },
    };
    expect(isAnyAskBoundaryEvent(mcpToolAskCall)).toBe(true);
    expect(isAnyAskBoundaryEvent(mcpToolSearchCall)).toBe(false);
    expect(findTrailingAskQuestion([mcpToolAskCall, mcpToolSearchCall])).toMatchObject({
      toolUseId: 'call_9924740466854945939',
      questions: [{ question: 'Pending MCP Tool ask_user?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    });
  });

  it('keeps nonBlocking MCP ask_user ask.question and tool.call fallbacks interactive across >2s assistant.text and idle until explicit askToolUseId answer', () => {
    const t0 = 1_700_000_100_000;
    const mcpAskEvent = {
      eventId: 'evt-mcp-nb',
      type: 'ask.question',
      ts: t0,
      payload: {
        toolUseId: 'call_9564134334035137910',
        nonBlocking: true,
        questions: [{ question: 'Confirm choice?', options: [{ label: 'Option 1 (Recommended)' }, { label: 'Option 2' }] }],
      },
    };
    const trailingTextAfter5s = {
      eventId: 'evt-close-text',
      type: 'assistant.text',
      ts: t0 + 5_000,
      payload: { text: 'Done asking, waiting for your decision.', streaming: false },
    };
    const idleState = {
      eventId: 'evt-idle',
      type: 'session.state',
      ts: t0 + 5_010,
      payload: { state: 'idle' },
    };

    const timeline = [mcpAskEvent, trailingTextAfter5s, idleState];
    expect(isInteractiveNonBlockingAskEvent(mcpAskEvent)).toBe(true);
    expect(findTrailingAskQuestion(timeline)).toBeNull();
    expect(findPendingAsyncQuestions(timeline, { nowMs: t0 + 6_000 })).toEqual([
      {
        toolUseId: 'call_9564134334035137910',
        eventId: 'evt-mcp-nb',
        questions: [{ question: 'Confirm choice?', options: [{ label: 'Option 1 (Recommended)' }, { label: 'Option 2' }] }],
        nonBlocking: true,
      },
    ]);
    expect(resolveAskQuestionAnswerMap(timeline).size).toBe(0);

    // Fallback tool.call shapes (direct MCP ask_user & call_mcp_tool wrapper) with _merged: true and >2s assistant.text stay pending
    // and never treat tool.result {"status":"ok","surfaced":true} as an answer.
    const fallbackDirect = {
      eventId: 'evt-fallback-direct',
      type: 'tool.call',
      ts: t0 + 1_000,
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolCallId: 'call_fb_direct',
        _merged: true,
        _output: '{"status":"ok","surfaced":true}',
        input: {
          questions: [{ question: 'Fallback direct?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        },
      },
    };
    const fallbackWrapper = {
      eventId: 'evt-fallback-wrap',
      type: 'tool.call',
      ts: t0 + 1_200,
      payload: {
        tool: 'call_mcp_tool',
        toolCallId: 'call_fb_wrap',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: {
            questions: [{ question: 'Fallback wrapper?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
          },
        },
      },
    };
    const failedFallback = {
      eventId: 'evt-fallback-failed',
      type: 'tool.call',
      ts: t0 + 1_300,
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolCallId: 'call_fb_failed',
        _toolFailed: true,
        input: {
          questions: [{ question: 'Should be ignored?' }],
        },
      },
    };
    const rawCallBeforeFailedResult = {
      eventId: 'evt-raw-fb-call',
      type: 'tool.call',
      ts: t0 + 1_350,
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolCallId: 'call_raw_fb_err',
        input: {
          questions: [{ question: 'Raw call followed by failed tool.result?' }],
        },
      },
    };
    const separateFailedResult = {
      eventId: 'evt-raw-fb-err',
      type: 'tool.result',
      ts: t0 + 1_360,
      payload: {
        toolCallId: 'call_raw_fb_err',
        error: 'validation_failed',
      },
    };
    const authoritativeAskSameErrId = {
      eventId: 'evt-auth-ask-err',
      type: 'ask.question',
      ts: t0 + 1_400,
      payload: {
        toolUseId: 'call_auth_with_err',
        nonBlocking: true,
        questions: [{ question: 'Explicit ask.question stays authoritative?' }],
      },
    };
    const separateFailedResultOnAuth = {
      eventId: 'evt-auth-err',
      type: 'tool.result',
      ts: t0 + 1_410,
      payload: {
        toolCallId: 'call_auth_with_err',
        error: 'ignored_when_ask_question_exists',
      },
    };
    const fallbackTimeline = [
      fallbackDirect,
      fallbackWrapper,
      failedFallback,
      rawCallBeforeFailedResult,
      separateFailedResult,
      authoritativeAskSameErrId,
      separateFailedResultOnAuth,
      trailingTextAfter5s,
      idleState,
    ];
    expect(isInteractiveNonBlockingAskEvent(fallbackDirect)).toBe(true);
    expect(isInteractiveNonBlockingAskEvent(fallbackWrapper)).toBe(true);
    expect(isInteractiveNonBlockingAskEvent(failedFallback)).toBe(false);
    expect(findPendingAsyncQuestions(fallbackTimeline, { nowMs: t0 + 6_000 }).map((q) => ({
      toolUseId: q.toolUseId,
      nonBlocking: q.nonBlocking,
      q: q.questions[0]?.question,
    }))).toEqual([
      { toolUseId: 'call_fb_direct', nonBlocking: true, q: 'Fallback direct?' },
      { toolUseId: 'call_fb_wrap', nonBlocking: true, q: 'Fallback wrapper?' },
      { toolUseId: 'call_auth_with_err', nonBlocking: true, q: 'Explicit ask.question stays authoritative?' },
    ]);
    expect(resolveAskQuestionAnswerMap(fallbackTimeline).size).toBe(0);

    // Only explicit askToolUseId reply closes each card
    const explicitAnswer = {
      eventId: 'evt-user-ans',
      type: 'user.message',
      ts: t0 + 7_000,
      payload: { text: 'Yes', askToolUseId: 'call_fb_direct' },
    };
    const afterAnswer = [...fallbackTimeline, explicitAnswer];
    expect(findPendingAsyncQuestions(afterAnswer, { nowMs: t0 + 8_000 }).map((q) => q.toolUseId)).toEqual([
      'call_fb_wrap',
      'call_auth_with_err',
    ]);
    expect(resolveAskQuestionAnswerMap(afterAnswer).get('evt-fallback-direct')).toBe('Yes');
    expect(resolveAskQuestionAnswerMap(afterAnswer).has('evt-fallback-wrap')).toBe(false);
  });

  it('ignores 4ms pre-ask assistant.text flush after blocking or nonBlocking ask.question when resolving pending and answers', () => {
    const t0 = 1_797_196_246_030;
    const blockingEvents = [
      {
        eventId: 'ask-block-flush',
        type: 'ask.question',
        ts: t0,
        payload: {
          toolUseId: 'call_block_flush',
          questions: [{ question: 'Pick environment?', options: [{ label: 'Test' }, { label: 'Prod' }] }],
        },
      },
      {
        eventId: 'flush-4ms',
        type: 'assistant.text',
        ts: t0 + 4,
        payload: { text: 'Pre-ask text flushed right after tool emit', streaming: false },
      },
      {
        eventId: 'u-reply',
        type: 'user.message',
        ts: t0 + 5_000,
        payload: { text: 'Test' },
      },
    ];
    expect(resolveAskQuestionAnswerMap(blockingEvents).get('ask-block-flush')).toBe('Test');

    const asyncEvents = [
      {
        eventId: 'ask-async-051046',
        type: 'ask.question',
        ts: t0,
        payload: {
          toolUseId: 'call_14990409351015248358',
          nonBlocking: true,
          questions: [{ question: 'Confirm pricing formula?', options: [{ label: 'Plan A' }, { label: 'Plan B' }] }],
        },
      },
      {
        eventId: 'flush-4ms',
        type: 'assistant.text',
        ts: t0 + 4,
        payload: { text: 'Trailing turn flush', streaming: false },
      },
      {
        eventId: 'idle-8ms',
        type: 'session.state',
        ts: t0 + 8,
        payload: { state: 'idle' },
      },
      {
        eventId: 'u-unrelated-31s',
        type: 'user.message',
        ts: t0 + 31_000,
        payload: { text: 'Continue other work' },
      },
    ];
    expect(findPendingAsyncQuestions(asyncEvents, { nowMs: t0 + 32_000 }).map((q) => q.toolUseId)).toEqual([
      'call_14990409351015248358',
    ]);
    expect(resolveAskQuestionAnswerMap(asyncEvents).has('ask-async-051046')).toBe(false);
  });

  it('never attributes unrelated post-idle user message to blocking ask, and closes promoted native ask on answered tool.result while keeping MCP surfaced ask open', () => {
    const t0 = 1_797_196_300_000;
    const blockingThenIdleEvents = [
      {
        eventId: 'ask-block-idle',
        type: 'ask.question',
        ts: t0,
        payload: {
          toolUseId: 'tu-block-idle',
          waitMs: 120_000,
          questions: [{ question: 'Pick deploy mode?', options: [{ label: 'Blue' }, { label: 'Green' }] }],
        },
      },
      {
        eventId: 'flush-4ms',
        type: 'assistant.text',
        ts: t0 + 4,
        payload: { text: 'Pre-ask flush', streaming: false },
      },
      {
        eventId: 'idle-8ms',
        type: 'session.state',
        ts: t0 + 8,
        payload: { state: 'idle' },
      },
      {
        eventId: 'u-unrelated-31s',
        type: 'user.message',
        ts: t0 + 31_000,
        payload: { text: 'Check status' },
      },
    ];
    expect(resolveAskQuestionAnswerMap(blockingThenIdleEvents).has('ask-block-idle')).toBe(false);
    // Single post-idle unattributed user.message within waitMs preserves trailing blocking question
    expect(findTrailingAskQuestion(blockingThenIdleEvents)?.toolUseId).toBe('tu-block-idle');
    const blockingThenIdleSnap = collectHistoryAskQuestionSnapshot(blockingThenIdleEvents, { nowMs: t0 + 35_000 });
    expect(blockingThenIdleSnap.trailing?.toolUseId).toBe('tu-block-idle');
    expect(blockingThenIdleSnap.latestIdleTs).toBe(t0 + 8);
    // Without post-idle turn completion, trailing unattributed user.message still clears findTrailingAskQuestion
    expect(findTrailingAskQuestion([blockingThenIdleEvents[0]!, blockingThenIdleEvents[3]!])).toBeNull();
    // Outside waitMs (> 120s) clears trailing blocking question
    expect(findTrailingAskQuestion([
      blockingThenIdleEvents[0]!,
      blockingThenIdleEvents[2]!,
      { ...blockingThenIdleEvents[3]!, ts: t0 + 125_000 },
    ])).toBeNull();

    // Promoted native ask followed by aborted/error tool.result variants remains pending and unanswered
    const promotedNativeFailed = [
      {
        eventId: 'ask-nat-err-1',
        type: 'ask.question',
        ts: t0,
        payload: { toolUseId: 'tu-nat-err-iserror', nonBlocking: true, questions: [{ question: 'Aborted 1?' }] },
      },
      {
        eventId: 'tr-nat-err-1',
        type: 'tool.result',
        ts: t0 + 10,
        payload: { toolCallId: 'tu-nat-err-iserror', is_error: true, output: 'aborted' },
      },
      {
        eventId: 'ask-nat-err-2',
        type: 'ask.question',
        ts: t0 + 20,
        payload: { toolUseId: 'tu-nat-err-status', nonBlocking: true, questions: [{ question: 'Aborted 2?' }] },
      },
      {
        eventId: 'tr-nat-err-2',
        type: 'tool.result',
        ts: t0 + 30,
        payload: { toolCallId: 'tu-nat-err-status', status: 'error', output: 'aborted' },
      },
    ];
    expect(findPendingAsyncQuestions(promotedNativeFailed, { nowMs: t0 + 1_000 }).map((q) => q.toolUseId)).toEqual([
      'tu-nat-err-iserror',
      'tu-nat-err-status',
    ]);
    const errSnap = collectHistoryAskQuestionSnapshot(promotedNativeFailed, { nowMs: t0 + 1_000 });
    expect(errSnap.answeredToolIds.size).toBe(0);
    expect(errSnap.completedToolIds.size).toBe(0);
    expect(resolveAskQuestionAnswerMap(promotedNativeFailed).size).toBe(0);

    // Same eventId promoted to nonBlocking: true + matching native tool.result -> answered and closed
    const nativeAnsweredEvents = [
      {
        eventId: 'ask-native-promo',
        type: 'ask.question',
        ts: t0,
        payload: {
          toolUseId: 'tu-native-res',
          nonBlocking: true,
          questions: [{ question: 'Confirm choice?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        },
      },
      {
        eventId: 'tr-native-res',
        type: 'tool.result',
        ts: t0 + 2_000,
        payload: { toolCallId: 'tu-native-res', output: 'Yes' },
      },
    ];
    expect(findPendingAsyncQuestions(nativeAnsweredEvents, { nowMs: t0 + 5_000 })).toEqual([]);
    expect(resolveAskQuestionAnswerMap(nativeAnsweredEvents).get('ask-native-promo')).toBe('Yes');
    expect(collectHistoryAskQuestionSnapshot(nativeAnsweredEvents, { nowMs: t0 + 5_000 }).answeredToolIds.has('tu-native-res')).toBe(true);

    // MCP surfaced ack (both structured JSON and plain "surfaced") keeps card pending/answerable; failed MCP fallback stays closed
    const mcpSurfacedEvents = [
      {
        eventId: 'ask-mcp-json',
        type: 'ask.question',
        ts: t0,
        payload: {
          toolUseId: 'tu-mcp-json',
          nonBlocking: true,
          mcpAskUser: true,
          questions: [{ question: 'Keep waiting on JSON surfaced?', options: [{ label: 'OK' }] }],
        },
      },
      {
        eventId: 'tr-mcp-json',
        type: 'tool.result',
        ts: t0 + 100,
        payload: { toolCallId: 'tu-mcp-json', output: JSON.stringify({ status: 'ok', surfaced: true, questionCount: 1 }) },
      },
      {
        eventId: 'ask-mcp-plain',
        type: 'ask.question',
        ts: t0 + 200,
        payload: {
          toolUseId: 'tu-mcp-plain',
          nonBlocking: true,
          questions: [{ question: 'Keep waiting on plain surfaced?', options: [{ label: 'OK' }] }],
        },
      },
      {
        eventId: 'tr-mcp-plain',
        type: 'tool.result',
        ts: t0 + 300,
        payload: { toolCallId: 'tu-mcp-plain', output: 'surfaced' },
      },
      {
        eventId: 'tc-mcp-failed',
        type: 'tool.call',
        ts: t0 + 400,
        payload: {
          tool: 'Run mcp_imcodes-memory_ask_user',
          toolCallId: 'tu-mcp-failed',
          input: { questions: [{ question: 'Failed fallback?' }] },
        },
      },
      {
        eventId: 'tr-mcp-failed',
        type: 'tool.result',
        ts: t0 + 500,
        payload: { toolCallId: 'tu-mcp-failed', error: 'validation_failed' },
      },
    ];
    expect(findPendingAsyncQuestions(mcpSurfacedEvents, { nowMs: t0 + 5_000 }).map((q) => q.toolUseId)).toEqual([
      'tu-mcp-json',
      'tu-mcp-plain',
    ]);
    const mcpMap = resolveAskQuestionAnswerMap(mcpSurfacedEvents);
    expect(mcpMap.has('ask-mcp-json')).toBe(false);
    expect(mcpMap.has('ask-mcp-plain')).toBe(false);
    expect(collectHistoryAskQuestionSnapshot(mcpSurfacedEvents, { nowMs: t0 + 5_000 }).answeredToolIds.size).toBe(0);
  });

  it('includes push-suppressed, turn-expired, and age-expired non-blocking asks only when includeExpiredAndSuppressed is enabled for persistent ChatView docking', () => {
    const t0 = 1_700_000_000_000;
    const events = [
      {
        eventId: 'ask-suppressed-nb',
        type: 'ask.question',
        ts: t0,
        payload: {
          toolUseId: 'tu-sup-nb',
          nonBlocking: true,
          [TIMELINE_SUPPRESS_PUSH_FIELD]: true,
          questions: [{ question: 'Suppressed non-blocking?', options: [{ label: 'Yes' }] }],
        },
      },
      {
        eventId: 'u-move-1',
        type: 'user.message',
        ts: t0 + 1_000,
        payload: { text: 'First unrelated message' },
      },
      {
        eventId: 'a-turn-1',
        type: 'assistant.text',
        ts: t0 + 2_000,
        payload: { text: 'Completed turn' },
      },
      {
        eventId: 'u-move-2',
        type: 'user.message',
        ts: t0 + 3_000,
        payload: { text: 'Second unrelated message' },
      },
      {
        eventId: 'ask-empty-id-nb',
        type: 'ask.question',
        ts: t0 + 4_000,
        payload: {
          toolUseId: '',
          nonBlocking: true,
          questions: [{ question: 'Empty toolUseId non-blocking?', options: [{ label: 'Ok' }] }],
        },
      },
    ];

    // Modal re-surfacing keeps strict expiry & push-suppression filtering
    expect(findPendingAsyncQuestions(events, { nowMs: t0 + ASYNC_ASK_QUESTION_MAX_AGE_MS + 10_000 })).toEqual([]);

    // Persistent ChatView bottom docking retains unanswered non-blocking prompts until answered or inline-dismissed
    expect(
      findPendingAsyncQuestions(events, {
        nowMs: t0 + ASYNC_ASK_QUESTION_MAX_AGE_MS + 10_000,
        includeExpiredAndSuppressed: true,
      }).map((q) => ({ eventId: q.eventId, toolUseId: q.toolUseId })),
    ).toEqual([
      { eventId: 'ask-suppressed-nb', toolUseId: 'tu-sup-nb' },
      { eventId: 'ask-empty-id-nb', toolUseId: '' },
    ]);
  });

  it('does not let an explicit askToolUseId receipt for non-blocking question A close concurrent blocking question B, and settles merged placeholder tool.calls across long history', () => {
    const t0 = 1_700_000_000_000;
    const askA = {
      eventId: 'ask-a',
      type: 'ask.question',
      ts: t0,
      payload: { toolUseId: 'A', nonBlocking: true, questions: [{ question: 'Async A?', options: [{ label: 'yes' }] }] },
    };
    const askB = {
      eventId: 'ask-b',
      type: 'ask.question',
      ts: t0 + 1_000,
      payload: { toolUseId: 'B', questions: [{ question: 'Blocking B?', options: [{ label: 'ok' }] }] },
    };
    const receiptA = {
      eventId: 'u-receipt-a',
      type: 'user.message',
      ts: t0 + 2_000,
      payload: { text: 'yes', askToolUseId: 'A' },
    };
    const receiptB = {
      eventId: 'u-receipt-b',
      type: 'user.message',
      ts: t0 + 3_000,
      payload: { text: 'ok', askToolUseId: 'B' },
    };

    expect(findTrailingAskQuestion([askA, askB, receiptA])?.toolUseId).toBe('B');
    expect(findPendingAsyncQuestions([askA, askB, receiptA], { includeExpiredAndSuppressed: true })).toEqual([]);
    const mapAfterA = resolveAskQuestionAnswerMap([askA, askB, receiptA]);
    expect(mapAfterA.get('ask-a')).toBe('yes');
    expect(mapAfterA.has('ask-b')).toBe(false);

    // Even when B has an empty toolUseId, receipt for A still preserves B
    const emptyB = {
      eventId: 'ask-b-empty',
      type: 'ask.question',
      ts: t0 + 1_000,
      payload: { toolUseId: '', questions: [{ question: 'Empty B?', options: [{ label: 'ok' }] }] },
    };
    expect(findTrailingAskQuestion([askA, emptyB, receiptA])?.eventId).toBe('ask-b-empty');

    expect(findTrailingAskQuestion([askA, askB, receiptA, receiptB])).toBeNull();
    const mapAfterB = resolveAskQuestionAnswerMap([askA, askB, receiptA, receiptB]);
    expect(mapAfterB.get('ask-a')).toBe('yes');
    expect(mapAfterB.get('ask-b')).toBe('ok');

    // Placeholder tool.call whose questions arrive in tool.result.detail.input stays pending and resolves answer across full history
    const placeholderCall = {
      eventId: 'tc-merged-detail-call',
      type: 'tool.call',
      ts: t0 + 10_000,
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolCallId: 'call_merged_detail',
        input: { toolSummary: 'Waiting for args' },
      },
    };
    const placeholderRes = {
      eventId: 'tr-merged-detail-res',
      type: 'tool.result',
      ts: t0 + 10_100,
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
    const filler = Array.from({ length: 500 }, (_, i) => ({
      eventId: `filler-${i}`,
      type: i % 2 === 0 ? 'user.message' : 'assistant.text',
      ts: t0 + 11_000 + i * 10,
      payload: { text: `msg-${i}` },
    }));
    const pendingPlaceholder = findPendingAsyncQuestions(
      [placeholderCall, placeholderRes, ...filler],
      { includeExpiredAndSuppressed: true },
    );
    expect(pendingPlaceholder.map((q) => q.toolUseId)).toEqual(['call_merged_detail']);

    const receiptPlaceholder = {
      eventId: 'u-receipt-detail',
      type: 'user.message',
      ts: t0 + 20_000,
      payload: { text: 'One', askToolUseId: 'call_merged_detail' },
    };
    expect(
      findPendingAsyncQuestions(
        [placeholderCall, placeholderRes, ...filler, receiptPlaceholder],
        { includeExpiredAndSuppressed: true },
      ),
    ).toEqual([]);
    expect(resolveAskQuestionAnswerMap([placeholderCall, placeholderRes, receiptPlaceholder]).get('tc-merged-detail-call')).toBe('One');
  });

  it('skips async MCP raw and canonical fallback calls when scanning for trailing blocking ask while preserving legacy default', () => {
    const blockingB = ask({
      toolUseId: 'tu-blocking-b',
      questions: [{ question: 'Approve blocking step B?', options: [{ label: 'Proceed' }, { label: 'Abort' }] }],
    });
    const rawMcpA = {
      eventId: 'tc-raw-mcp-a',
      type: 'tool.call',
      ts: 1_700_000_005_000,
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolUseId: 'call_mcp_async_a',
        callId: 'call_mcp_async_a',
        input: {
          questions: [{ question: 'Pick async option A?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        },
      },
    };
    const canonicalMcpA = {
      eventId: 'ask-canonical-mcp-a',
      type: 'ask.question',
      ts: 1_700_000_005_100,
      payload: {
        toolUseId: 'call_mcp_async_a',
        mcpAskUser: true,
        nonBlocking: true,
        questions: [{ question: 'Pick async option A?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    };
    const receiptA = {
      eventId: 'u-receipt-a',
      type: 'user.message',
      ts: 1_700_000_006_000,
      payload: { text: 'Yes', askToolUseId: 'call_mcp_async_a' },
    };

    // Legacy default keeps returning standalone raw MCP call when option is omitted (modal compat)
    expect(findTrailingAskQuestion([rawMcpA])?.toolUseId).toBe('call_mcp_async_a');

    // Dock trailing scan skips raw MCP A (both raw-only and raw+canonical) and preserves blocking B
    expect(
      findTrailingAskQuestionWithBoundary([blockingB, rawMcpA], 0, { skipAsyncFallbackMcpCalls: true }).question?.toolUseId,
    ).toBe('tu-blocking-b');
    expect(
      findTrailingAskQuestionWithBoundary([blockingB, rawMcpA, canonicalMcpA], 0, { skipAsyncFallbackMcpCalls: true }).question?.toolUseId,
    ).toBe('tu-blocking-b');

    // Answering async A leaves blocking B intact even if A's receipt appears after A & B
    expect(
      findTrailingAskQuestionWithBoundary([blockingB, rawMcpA, receiptA], 0, { skipAsyncFallbackMcpCalls: true }).question?.toolUseId,
    ).toBe('tu-blocking-b');
    expect(
      findTrailingAskQuestionWithBoundary([blockingB, rawMcpA, canonicalMcpA, receiptA], 0, { skipAsyncFallbackMcpCalls: true }).question?.toolUseId,
    ).toBe('tu-blocking-b');

    // Answering blocking B finally clears trailing blocking B
    const receiptB = {
      eventId: 'u-receipt-b',
      type: 'user.message',
      ts: 1_700_000_007_000,
      payload: { text: 'Proceed', askToolUseId: 'tu-blocking-b' },
    };
    expect(
      findTrailingAskQuestionWithBoundary([blockingB, rawMcpA, canonicalMcpA, receiptA, receiptB], 0, { skipAsyncFallbackMcpCalls: true }).question,
    ).toBeNull();
  });

  it('respects original distance and non-ask tool boundaries in mergeAskPlaceholderToolCalls', () => {
    const t0 = 1_700_000_000_000;
    const rawMcpA = {
      eventId: 'tc-raw-a',
      type: 'tool.call',
      ts: t0,
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolUseId: 'call_raw_a',
        callId: 'call_raw_a',
        input: {
          questions: [{ question: 'Keep async A pending?', options: [{ label: 'Keep' }] }],
        },
      },
    };
    const readFileCall = {
      eventId: 'tc-read-file',
      type: 'tool.call',
      ts: t0 + 1000,
      payload: { tool: 'read_file', toolUseId: 'call_read_1', input: { path: '/tmp/foo' } },
    };
    const unidentifiedReadErr = {
      eventId: 'tr-read-err',
      type: 'tool.result',
      ts: t0 + 1500,
      payload: { tool: 'read_file', error: 'read failed' },
    };

    // Full history keeps A intact because read_file boundary sits between A and unidentified error
    const mergedFull = mergeAskPlaceholderToolCalls([rawMcpA, readFileCall, unidentifiedReadErr]);
    expect(mergedFull[0]?.payload?._toolFailed).toBeUndefined();
    expect(findPendingAsyncQuestions(mergedFull, { includeExpiredAndSuppressed: true }).map((q) => q.toolUseId)).toEqual(['call_raw_a']);

    // Compressed slice with originalIndices + toolBoundaries matches full history even when non-ask call is excluded
    const compressedSlice = [rawMcpA, unidentifiedReadErr];
    const mergedCompressed = mergeAskPlaceholderToolCalls(compressedSlice, {
      originalIndices: [0, 2],
      toolBoundaries: [
        { index: 0, kind: 'call' },
        { index: 1, kind: 'call' },
        { index: 2, kind: 'result' },
      ],
    });
    expect(mergedCompressed[0]?.payload?._toolFailed).toBeUndefined();

    // Compressed slice with >10 original gap across assistant/user messages does NOT pair unidentified error
    const compressedFar = mergeAskPlaceholderToolCalls(compressedSlice, {
      originalIndices: [0, 12],
      toolBoundaries: [
        { index: 0, kind: 'call' },
        { index: 12, kind: 'result' },
      ],
    });
    expect(compressedFar[0]?.payload?._toolFailed).toBeUndefined();

    // Positive control 1: unidentified immediate error within <=10 steps & no intervening tool boundary still fails ask placeholder
    const immediateErrOnly = {
      eventId: 'tr-immediate-err',
      type: 'tool.result',
      ts: t0 + 500,
      payload: { error: 'validation_failed' },
    };
    const mergedImmediateFail = mergeAskPlaceholderToolCalls([rawMcpA, immediateErrOnly], {
      originalIndices: [0, 1],
      toolBoundaries: [
        { index: 0, kind: 'call' },
        { index: 1, kind: 'result' },
      ],
    });
    expect(mergedImmediateFail[0]?.payload?._toolFailed).toBe(true);
    expect(findPendingAsyncQuestions(mergedImmediateFail, { includeExpiredAndSuppressed: true })).toEqual([]);

    // Positive control 2: explicit ID detail.input result across intervening read_file still merges
    const placeholderNoQuestions = {
      eventId: 'tc-no-q',
      type: 'tool.call',
      ts: t0 + 2000,
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolUseId: 'call_explicit_across_tool',
        callId: 'call_explicit_across_tool',
      },
    };
    const explicitDetailRes = {
      eventId: 'tr-explicit-detail',
      type: 'tool.result',
      ts: t0 + 3000,
      payload: {
        toolUseId: 'call_explicit_across_tool',
        detail: {
          input: { questions: [{ question: 'Explicit across read_file?', options: [{ label: 'Yes' }] }] },
        },
      },
    };
    const mergedExplicit = mergeAskPlaceholderToolCalls([placeholderNoQuestions, explicitDetailRes], {
      originalIndices: [0, 5],
      toolBoundaries: [
        { index: 0, kind: 'call' },
        { index: 2, kind: 'call' },
        { index: 3, kind: 'result' },
        { index: 5, kind: 'result' },
      ],
    });
    expect(findPendingAsyncQuestions(mergedExplicit, { includeExpiredAndSuppressed: true }).map((q) => q.toolUseId)).toEqual([
      'call_explicit_across_tool',
    ]);
  });

  it('attributes unidentified tool.result to its nearest owning tool boundary so later read_file or MCP A results never close earlier blocking B', () => {
    const blockingB = ask({
      toolUseId: 'tu-blocking-b-unid',
      questions: [{ question: 'Keep B pending across later unidentified results?', options: [{ label: 'Proceed' }] }],
    });
    const rawMcpA = {
      eventId: 'tc-raw-mcp-a-unid',
      type: 'tool.call',
      ts: 1_700_000_005_000,
      payload: {
        tool: 'Run mcp_imcodes-memory_ask_user',
        toolUseId: 'call_mcp_a_unid',
        callId: 'call_mcp_a_unid',
        input: {
          questions: [{ question: 'Async A?', options: [{ label: 'Yes' }] }],
        },
      },
    };
    const canonicalMcpA = {
      eventId: 'ask-canonical-a-unid',
      type: 'ask.question',
      ts: 1_700_000_005_100,
      payload: {
        toolUseId: 'call_mcp_a_unid',
        mcpAskUser: true,
        nonBlocking: true,
        questions: [{ question: 'Async A?', options: [{ label: 'Yes' }] }],
      },
    };
    const readFileCall = {
      eventId: 'tc-read-file-unid',
      type: 'tool.call',
      ts: 1_700_000_006_000,
      payload: { tool: 'read_file', toolUseId: 'call_read_unid', input: { path: '/tmp/x' } },
    };
    const unidentifiedReadErr = {
      eventId: 'tr-read-err-unid',
      type: 'tool.result',
      ts: 1_700_000_006_500,
      payload: { tool: 'read_file', error: 'read failed' },
    };
    const unidentifiedAskFail = {
      eventId: 'tr-ask-fail-unid',
      type: 'tool.result',
      ts: 1_700_000_006_600,
      payload: { error: 'validation_failed' },
    };

    // 1. B + raw MCP A + read_file + unidentified read_file error keeps blocking B open (and A open)
    expect(
      findTrailingAskQuestionWithBoundary(
        [blockingB, rawMcpA, readFileCall, unidentifiedReadErr],
        0,
        { skipAsyncFallbackMcpCalls: true },
      ).question?.toolUseId,
    ).toBe('tu-blocking-b-unid');

    // 2. B + raw MCP A + unidentified A validation_failed closes A in async merge while keeping blocking B open
    const failedATimeline = [blockingB, rawMcpA, unidentifiedAskFail];
    expect(
      findTrailingAskQuestionWithBoundary(failedATimeline, 0, { skipAsyncFallbackMcpCalls: true }).question?.toolUseId,
    ).toBe('tu-blocking-b-unid');
    expect(findPendingAsyncQuestions(failedATimeline, { includeExpiredAndSuppressed: true })).toEqual([]);

    // 3. B + canonical nonBlocking A + unidentified result keeps blocking B open
    expect(
      findTrailingAskQuestionWithBoundary(
        [blockingB, canonicalMcpA, unidentifiedAskFail],
        0,
        { skipAsyncFallbackMcpCalls: true },
      ).question?.toolUseId,
    ).toBe('tu-blocking-b-unid');

    // 4. Blocking raw ask_question tool.call + read_file + unidentified result keeps blocking ask open even in default mode
    const blockingRawCall = {
      eventId: 'tc-blocking-raw-unid',
      type: 'tool.call',
      payload: {
        tool: 'ask_question',
        toolCallId: 'tc-blocking-raw-1',
        input: { question: 'Raw blocking survives read_file error?', options: ['Yes', 'No'] },
      },
    };
    expect(findTrailingAskQuestion([blockingRawCall, readFileCall, unidentifiedReadErr])?.toolUseId).toBe('tc-blocking-raw-1');

    // 5. Positive controls: B's own adjacent unidentified result or B's empty placeholder + unidentified result still settles B
    expect(findTrailingAskQuestion([blockingB, unidentifiedAskFail])).toBeNull();
    expect(
      findTrailingAskQuestionWithBoundary([blockingB, unidentifiedAskFail], 0, { skipAsyncFallbackMcpCalls: true }).question,
    ).toBeNull();
    const emptyBPlaceholder = {
      eventId: 'tc-empty-b',
      type: 'tool.call',
      payload: { tool: 'ask_question', toolCallId: 'tu-blocking-b-unid', input: {} },
    };
    expect(
      findTrailingAskQuestionWithBoundary([blockingB, emptyBPlaceholder, unidentifiedAskFail], 0, { skipAsyncFallbackMcpCalls: true }).question,
    ).toBeNull();
  });

  it('resolves non-blocking asks from unattributed structured [Header] replies while ignoring unrelated plain messages and preventing double-claims', () => {
    const t0 = 1_700_100_000_000;
    const askEnv = {
      eventId: 'nb-env',
      type: 'ask.question',
      ts: t0,
      payload: {
        toolUseId: 'tu-nb-env',
        nonBlocking: true,
        questions: [{ header: 'Env', question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Prod' }] }],
      },
    };
    const askScope = {
      eventId: 'nb-scope',
      type: 'ask.question',
      ts: t0 + 100,
      payload: {
        toolUseId: 'tu-nb-scope',
        nonBlocking: true,
        questions: [
          { header: 'Scope', question: 'Select scope?', options: [{ label: 'Web' }] },
          { header: 'Mode', question: 'Select mode?', options: [{ label: 'Fast' }] },
        ],
      },
    };
    const unrelatedChat = {
      eventId: 'u-unrelated',
      type: 'user.message',
      ts: t0 + 200,
      payload: { text: '好的，顺便查一下日志' },
    };

    // 1. Unrelated plain chat message keeps both non-blocking asks pending
    expect(resolveAskQuestionAnswerMap([askEnv, askScope, unrelatedChat]).size).toBe(0);
    expect(findPendingAsyncQuestions([askEnv, askScope, unrelatedChat], { includeExpiredAndSuppressed: true }).map((q) => q.toolUseId)).toEqual([
      'tu-nb-env',
      'tu-nb-scope',
    ]);

    // 2. Unattributed structured [Env] Prod resolves askEnv ONLY and keeps askScope pending
    const envReply = {
      eventId: 'u-env-reply',
      type: 'user.message',
      ts: t0 + 300,
      payload: { text: '[Env] Prod' },
    };
    const afterEnv = [askEnv, askScope, unrelatedChat, envReply];
    const mapAfterEnv = resolveAskQuestionAnswerMap(afterEnv);
    expect(mapAfterEnv.get('nb-env')).toBe('[Env] Prod');
    expect(mapAfterEnv.has('nb-scope')).toBe(false);
    expect(findPendingAsyncQuestions(afterEnv, { includeExpiredAndSuppressed: true }).map((q) => q.toolUseId)).toEqual([
      'tu-nb-scope',
    ]);
    const snapAfterEnv = collectHistoryAskQuestionSnapshot(afterEnv, { includeExpiredAndSuppressed: true });
    expect(snapAfterEnv.answeredToolIds.has('tu-nb-env')).toBe(true);
    expect(snapAfterEnv.answeredToolIds.has('tu-nb-scope')).toBe(false);

    // 3. Multi-question structured reply resolves askScope across reload/history snapshot too
    const scopeReply = {
      eventId: 'u-scope-reply',
      type: 'user.message',
      ts: t0 + 400,
      payload: { text: '[Scope] Web\n[Mode] Fast' },
    };
    const afterBoth = [...afterEnv, scopeReply];
    const mapAfterBoth = resolveAskQuestionAnswerMap(afterBoth);
    expect(mapAfterBoth.get('nb-scope')).toBe('[Scope] Web\n[Mode] Fast');
    expect(findPendingAsyncQuestions(afterBoth, { includeExpiredAndSuppressed: true })).toEqual([]);
    expect(collectHistoryAskQuestionSnapshot(afterBoth, { includeExpiredAndSuppressed: true }).answeredToolIds.has('tu-nb-scope')).toBe(true);

    // 4. Two identical-header asks followed by ONE structured reply: only ONE ask claims the reply
    const askDup1 = {
      eventId: 'nb-dup-1',
      type: 'ask.question',
      ts: t0 + 1_000,
      payload: { toolUseId: 'tu-dup-1', nonBlocking: true, questions: [{ header: 'Mode', question: 'Q1?' }] },
    };
    const askDup2 = {
      eventId: 'nb-dup-2',
      type: 'ask.question',
      ts: t0 + 1_100,
      payload: { toolUseId: 'tu-dup-2', nonBlocking: true, questions: [{ header: 'Mode', question: 'Q2?' }] },
    };
    const oneModeReply = {
      eventId: 'u-mode-one',
      type: 'user.message',
      ts: t0 + 1_200,
      payload: { text: '[Mode] Fast' },
    };
    const dupMap = resolveAskQuestionAnswerMap([askDup1, askDup2, oneModeReply]);
    expect(dupMap.size).toBe(1);
    expect(findPendingAsyncQuestions([askDup1, askDup2, oneModeReply], { includeExpiredAndSuppressed: true })).toHaveLength(1);

    // 5. Respects wasDismissed so locally inline-dismissed non-blocking asks do not claim unattributed replies
    const dismissedMap = resolveAskQuestionAnswerMap(
      [askEnv, envReply],
      undefined,
      (eventId) => eventId === 'nb-env',
    );
    expect(dismissedMap.has('nb-env')).toBe(false);

    // 6. Headerless unique exact-option match resolves both live and history snapshots,
    //    while multi-candidate headerless ambiguity and unrelated plain chat keep asks open
    const askHeaderlessUnique = {
      eventId: 'nb-hl-unique',
      type: 'ask.question',
      ts: t0 + 2_000,
      payload: {
        toolUseId: 'tu-hl-unique',
        nonBlocking: true,
        questions: [{ question: '请选择部署目标', options: [{ label: '部署到预发布环境' }, { label: '部署到生产' }] }],
      },
    };
    const headerlessReply = {
      eventId: 'u-hl-reply',
      type: 'user.message',
      ts: t0 + 2_100,
      payload: { text: '部署到预发布环境' },
    };
    expect(resolveAskQuestionAnswerMap([askHeaderlessUnique, headerlessReply]).get('nb-hl-unique')).toBe('部署到预发布环境');
    expect(findPendingAsyncQuestions([askHeaderlessUnique, headerlessReply], { includeExpiredAndSuppressed: true })).toEqual([]);
    expect(collectHistoryAskQuestionSnapshot([askHeaderlessUnique, headerlessReply], { includeExpiredAndSuppressed: true }).answeredToolIds.has('tu-hl-unique')).toBe(true);

    // MultiSelect headerless exact-option combination also resolves when unique
    const askHeaderlessMulti = {
      eventId: 'nb-hl-multi',
      type: 'ask.question',
      ts: t0 + 2_200,
      payload: {
        toolUseId: 'tu-hl-multi',
        nonBlocking: true,
        questions: [{
          question: '选择启用的模块',
          multiSelect: true,
          options: [{ label: 'Alpha, Inc' }, { label: 'Beta' }, { label: 'Gamma' }],
        }],
      },
    };
    const multiReply = {
      eventId: 'u-hl-multi',
      type: 'user.message',
      ts: t0 + 2_300,
      payload: { text: 'Alpha, Inc, Gamma' },
    };
    expect(resolveAskQuestionAnswerMap([askHeaderlessMulti, multiReply]).get('nb-hl-multi')).toBe('Alpha, Inc, Gamma');
    expect(findPendingAsyncQuestions([askHeaderlessMulti, multiReply], { includeExpiredAndSuppressed: true })).toEqual([]);

    // Ambiguous multi-candidate headerless asks: both match '部署到预发布环境' -> neither closes
    const askHeaderlessOther = {
      eventId: 'nb-hl-other',
      type: 'ask.question',
      ts: t0 + 2_050,
      payload: {
        toolUseId: 'tu-hl-other',
        nonBlocking: true,
        questions: [{ question: '第二个环境确认', options: [{ label: '部署到预发布环境' }] }],
      },
    };
    expect(resolveAskQuestionAnswerMap([askHeaderlessUnique, askHeaderlessOther, headerlessReply]).size).toBe(0);
    expect(findPendingAsyncQuestions([askHeaderlessUnique, askHeaderlessOther, headerlessReply], { includeExpiredAndSuppressed: true })).toHaveLength(2);

    // 7. Pass-1 pre-reservation: answering ONLY the second same-header ask (submittedAskAnswers)
    //    reserves its unattributed echo so the earlier ask cannot steal it
    const modeA = {
      eventId: 'nb-mode-a',
      type: 'ask.question',
      ts: t0 + 3_000,
      payload: { toolUseId: 'tu-mode-a', nonBlocking: true, questions: [{ header: 'Mode', question: 'Mode A?' }] },
    };
    const modeB = {
      eventId: 'nb-mode-b',
      type: 'ask.question',
      ts: t0 + 3_100,
      payload: { toolUseId: 'tu-mode-b', nonBlocking: true, questions: [{ header: 'Mode', question: 'Mode B?' }] },
    };
    const modeFastEcho = {
      eventId: 'u-mode-fast',
      type: 'user.message',
      ts: t0 + 3_200,
      payload: { text: '[Mode] Fast' },
    };
    const modeMap = resolveAskQuestionAnswerMap([modeA, modeB, modeFastEcho], { 'tu-mode-b': '[Mode] Fast' });
    expect(modeMap.has('nb-mode-a')).toBe(false);
    expect(modeMap.get('nb-mode-b')).toBe('[Mode] Fast');

    // 8. Point-in-time unambiguity for headerless asks: an earlier headerless option
    //    sent while TWO matching asks were open must NOT retroactively close ask 2 after
    //    ask 1 is answered later, whereas an unattributed reply AFTER ask 1 closes DOES close ask 2.
    const earlierAmbiguousHeaderlessReply = {
      eventId: 'u-hl-ambig-early',
      type: 'user.message',
      ts: t0 + 2_100,
      payload: { text: '部署到预发布环境' },
    };
    const explicitAsk1Answer = {
      eventId: 'u-hl-explicit-1',
      type: 'user.message',
      ts: t0 + 2_200,
      payload: { text: '部署到预发布环境', askToolUseId: 'tu-hl-unique' },
    };
    expect(
      findPendingAsyncQuestions(
        [askHeaderlessUnique, askHeaderlessOther, earlierAmbiguousHeaderlessReply, explicitAsk1Answer],
        { includeExpiredAndSuppressed: true },
      ).map((q) => q.toolUseId),
    ).toEqual(['tu-hl-other']);
    const laterUnambiguousHeaderlessReply = {
      eventId: 'u-hl-unambig-after',
      type: 'user.message',
      ts: t0 + 2_400,
      payload: { text: '部署到预发布环境' },
    };
    const sequentialResolved = resolveAskQuestionAnswerMap([
      askHeaderlessUnique,
      askHeaderlessOther,
      explicitAsk1Answer,
      laterUnambiguousHeaderlessReply,
    ]);
    expect(sequentialResolved.get('nb-hl-unique')).toBe('部署到预发布环境');
    expect(sequentialResolved.get('nb-hl-other')).toBe('部署到预发布环境');
    expect(
      findPendingAsyncQuestions(
        [askHeaderlessUnique, askHeaderlessOther, explicitAsk1Answer, laterUnambiguousHeaderlessReply],
        { includeExpiredAndSuppressed: true },
      ),
    ).toEqual([]);
  });

  it('keeps explicit dual-ID (toolUseId, eventId) answers scoped to the exact eventId and never closes or fills a sibling sharing toolUseId', () => {
    const t0 = 1_797_196_400_000;
    const q1 = {
      eventId: 'q1',
      type: 'ask.question',
      ts: t0,
      payload: {
        toolUseId: 't-shared',
        nonBlocking: true,
        questions: [{ question: 'First?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    };
    const replyQ1 = {
      eventId: 'u-q1',
      type: 'user.message',
      ts: t0 + 1000,
      payload: {
        text: 'Yes',
        askToolUseId: 't-shared',
        askQuestionEventId: 'q1',
      },
    };
    const q2 = {
      eventId: 'q2',
      type: 'ask.question',
      ts: t0 + 2000,
      payload: {
        toolUseId: 't-shared',
        nonBlocking: true,
        questions: [{ question: 'Second?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    };
    const events = [q1, replyQ1, q2];
    const pending = findPendingAsyncQuestions(events, { includeExpiredAndSuppressed: true });
    expect(pending.map((q) => q.eventId)).toEqual(['q2']);

    const answers = resolveAskQuestionAnswerMap(events);
    expect(answers.get('q1')).toBe('Yes');
    expect(answers.has('q2')).toBe(false);

    const snapshot = collectHistoryAskQuestionSnapshot(events, { includeExpiredAndSuppressed: true });
    expect(snapshot.answeredToolIds.has('t-shared')).toBe(false);
    expect(snapshot.asyncQuestions.map((q) => q.eventId)).toEqual(['q2']);

    // Blocking trailing sibling (t-shared, q2) also stays pending after dual-ID reply to (t-shared, q1).
    const blockingQ1 = { ...q1, payload: { ...q1.payload, nonBlocking: false } };
    const blockingQ2 = { ...q2, payload: { ...q2.payload, nonBlocking: false } };
    expect(findTrailingAskQuestion([blockingQ1, replyQ1, blockingQ2])?.eventId).toBe('q2');
  });
});
