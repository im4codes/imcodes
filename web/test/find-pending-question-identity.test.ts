import { describe, it, expect } from 'vitest';
import {
  collectHistoryAskQuestionSnapshot,
  findPendingAsyncQuestions,
  findTrailingAskQuestion,
  resolveAskQuestionAnswerMap,
} from '../src/find-pending-question.js';

describe('find-pending-question event-aware & causal binding', () => {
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

  it('causally binds tool-only legacy replies and native tool.results at arrival time so appending a sibling sharing toolUseId never leaks or resurrects q1', () => {
    const t0 = 1_797_196_600_000;
    const q1 = {
      eventId: 'evt-c-q1',
      type: 'ask.question',
      ts: t0,
      payload: {
        toolUseId: 'tu-causal',
        nonBlocking: true,
        questions: [{ question: 'First?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    };
    const q2 = {
      eventId: 'evt-c-q2',
      type: 'ask.question',
      ts: t0 + 2_000,
      payload: {
        toolUseId: 'tu-causal',
        nonBlocking: true,
        questions: [{ question: 'Second?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
      },
    };

    // 1. Legacy tool-only reply between q1 and q2 binds strictly to q1; q2 stays pending & unanswered.
    const toolOnlyReply = {
      eventId: 'u-tool-only',
      type: 'user.message',
      ts: t0 + 1_000,
      payload: { text: 'Yes', askToolUseId: 'tu-causal' },
    };
    const withToolReply = [q1, toolOnlyReply, q2];
    expect(findPendingAsyncQuestions(withToolReply, { includeExpiredAndSuppressed: true }).map((q) => q.eventId)).toEqual(['evt-c-q2']);
    const toolReplyAnswers = resolveAskQuestionAnswerMap(withToolReply);
    expect(toolReplyAnswers.get('evt-c-q1')).toBe('Yes');
    expect(toolReplyAnswers.has('evt-c-q2')).toBe(false);
    const toolReplySnap = collectHistoryAskQuestionSnapshot(withToolReply, { includeExpiredAndSuppressed: true });
    expect(toolReplySnap.answeredIdentities).toEqual([{ toolUseId: 'tu-causal', eventId: 'evt-c-q1' }]);

    // 2. Native answered tool.result between q1 and q2 keeps q1 answered after q2 is appended.
    const nativeResult = {
      eventId: 'tr-native-q1',
      type: 'tool.result',
      ts: t0 + 1_000,
      payload: { toolCallId: 'tu-causal', output: 'User has answered your questions: "First?"="Yes"' },
    };
    const beforeQ2 = [q1, nativeResult];
    expect(findPendingAsyncQuestions(beforeQ2, { includeExpiredAndSuppressed: true })).toEqual([]);
    const withNativeResult = [q1, nativeResult, q2];
    expect(findPendingAsyncQuestions(withNativeResult, { includeExpiredAndSuppressed: true }).map((q) => q.eventId)).toEqual(['evt-c-q2']);
    const nativeAnswers = resolveAskQuestionAnswerMap(withNativeResult);
    expect(nativeAnswers.get('evt-c-q1')).toContain('Yes');
    expect(nativeAnswers.has('evt-c-q2')).toBe(false);
    const nativeSnap = collectHistoryAskQuestionSnapshot(withNativeResult, { includeExpiredAndSuppressed: true });
    expect(nativeSnap.answeredIdentities).toEqual([{ toolUseId: 'tu-causal', eventId: 'evt-c-q1' }]);

    // 3. Ambiguous tool-only reply after TWO open same-toolUseId questions must NOT guess.
    expect(
      findPendingAsyncQuestions([q1, q2, { ...toolOnlyReply, ts: t0 + 3_000 }], { includeExpiredAndSuppressed: true }).map((q) => q.eventId),
    ).toEqual(['evt-c-q1', 'evt-c-q2']);
  });
});
