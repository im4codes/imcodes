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

    // 4. Question-less partial slice containing only a tool-only reply must NOT emit bare toolUseId into answeredIdentities.
    const partialSnap = collectHistoryAskQuestionSnapshot([toolOnlyReply], { includeExpiredAndSuppressed: true });
    expect(partialSnap.answeredIdentities).toEqual([]);
    expect(partialSnap.answeredToolIds.has('tu-causal')).toBe(true);
  });

  it('settles canonical nonBlocking ask.question when paired with placeholder tool.call in either arrival order while keeping MCP surfaced open and distinct asks ambiguous', () => {
    const t0 = 1_797_196_800_000;
    const tc = {
      eventId: 'tc-ph-1',
      type: 'tool.call',
      ts: t0,
      payload: {
        tool: 'AskUserQuestion',
        toolCallId: 'tu-ph',
        input: { questions: [{ question: 'Pick?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
      },
    };
    const q1 = {
      eventId: 'aq-ph-1',
      type: 'ask.question',
      ts: t0 + 10,
      payload: {
        toolUseId: 'tu-ph',
        nonBlocking: true,
        questions: [{ question: 'Pick?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    };
    const res = {
      eventId: 'tr-ph-1',
      type: 'tool.result',
      ts: t0 + 20,
      payload: { toolCallId: 'tu-ph', output: 'User has answered your questions: "Pick?"="Yes"' },
    };
    const q2 = {
      eventId: 'aq-ph-2',
      type: 'ask.question',
      ts: t0 + 1000,
      payload: {
        toolUseId: 'tu-ph',
        nonBlocking: true,
        questions: [{ question: 'Next?', options: [{ label: 'A' }, { label: 'B' }] }],
      },
    };

    for (const seq of [[tc, q1, res], [q1, tc, res]] as const) {
      const snap = collectHistoryAskQuestionSnapshot([...seq], { includeExpiredAndSuppressed: true });
      expect(snap.asyncQuestions).toEqual([]);
      expect(snap.answeredIdentities).toEqual([{ toolUseId: 'tu-ph', eventId: 'aq-ph-1' }]);
      expect(resolveAskQuestionAnswerMap([...seq]).get('aq-ph-1')).toContain('Yes');

      const withQ2 = [...seq, q2];
      const snapWithQ2 = collectHistoryAskQuestionSnapshot(withQ2, { includeExpiredAndSuppressed: true });
      expect(snapWithQ2.asyncQuestions.map((q) => q.eventId)).toEqual(['aq-ph-2']);
      expect(snapWithQ2.answeredIdentities).toEqual([{ toolUseId: 'tu-ph', eventId: 'aq-ph-1' }]);
      expect(resolveAskQuestionAnswerMap(withQ2).has('aq-ph-2')).toBe(false);
    }

    // Explicit dual-ID reply to q1 also retires its placeholder tc so a subsequent tool-only reply settles q2.
    const replyQ1 = {
      eventId: 'u-ph-q1',
      type: 'user.message',
      ts: t0 + 20,
      payload: { text: 'Yes', askToolUseId: 'tu-ph', askQuestionEventId: 'aq-ph-1' },
    };
    const replyQ2ToolOnly = {
      eventId: 'u-ph-q2',
      type: 'user.message',
      ts: t0 + 1020,
      payload: { text: 'A', askToolUseId: 'tu-ph' },
    };
    const afterBoth = [q1, tc, replyQ1, q2, replyQ2ToolOnly];
    expect(findPendingAsyncQuestions(afterBoth, { includeExpiredAndSuppressed: true })).toEqual([]);
    const bothSnap = collectHistoryAskQuestionSnapshot(afterBoth, { includeExpiredAndSuppressed: true });
    expect(bothSnap.answeredIdentities).toEqual([
      { toolUseId: 'tu-ph', eventId: 'aq-ph-1' },
      { toolUseId: 'tu-ph', eventId: 'aq-ph-2' },
    ]);

    // MCP surfaced result with placeholder MUST remain pending.
    const mcpQ1 = { ...q1, payload: { ...q1.payload, mcpAskUser: true } };
    const surfaced = { eventId: 'tr-surf', type: 'tool.result', ts: t0 + 20, payload: { toolCallId: 'tu-ph', output: JSON.stringify({ status: 'ok', surfaced: true }) } };
    expect(findPendingAsyncQuestions([tc, mcpQ1, surfaced], { includeExpiredAndSuppressed: true }).map((q) => q.eventId)).toEqual(['aq-ph-1']);

    // Two distinct canonical ask.question events with a tool.result stay ambiguous.
    expect(findPendingAsyncQuestions([q1, q2, res], { includeExpiredAndSuppressed: true }).map((q) => q.eventId)).toEqual(['aq-ph-1', 'aq-ph-2']);
  });
});
