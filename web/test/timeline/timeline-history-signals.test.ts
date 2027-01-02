import { describe, expect, it } from 'vitest';
import {
  SDK_SUBAGENT_DETAIL_KIND,
  SDK_SUBAGENT_PROVIDER_KINDS,
  SDK_SUBAGENT_PROVIDERS,
  SDK_SUBAGENT_SCHEMA_VERSION,
  SDK_SUBAGENT_STATUS,
} from '@shared/sdk-subagent-status.js';
import { SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT } from '@shared/supervision-assignment-start.js';
import { TASK_PAIR_TIMELINE_EVENT } from '@shared/task-pair.js';
import {
  markTimelineHistoryReset,
  markTimelineTailUpdate,
  resolveTimelineTailUpdate,
} from '../../src/timeline/timeline-history-meta.js';
import { deriveLatestTodoList } from '../../src/timeline/agent-todos.js';
import { evaluateTimelineHistorySignals } from '../../src/timeline/timeline-history-signals.js';
import { mergeSubmittedAskAnswersAcrossHistory } from '../../src/timeline/ask-question-view-helpers.js';
import { deriveSdkSubagentStatusRows } from '../../src/timeline/sdk-subagent-aggregator.js';
import type { TimelineEvent } from '../../src/ws-client.js';

function makeEvent(idx: number, overrides: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    eventId: `ev-${idx}`,
    type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
    ts: 1_700_000_000_000 + idx * 100,
    epoch: 1,
    seq: idx + 1,
    sessionId: 'deck_signals',
    source: 'daemon',
    confidence: 'high',
    payload: { text: `msg-${idx}` },
    ...overrides,
  };
}

function makeSdkEvent(idx: number, taskId = `task-${idx}`): TimelineEvent {
  return makeEvent(idx, {
    eventId: `sdk-${idx}`,
    type: 'tool.call',
    hidden: true,
    payload: {
      tool: 'Agent',
      detail: {
        kind: SDK_SUBAGENT_DETAIL_KIND,
        meta: {
          isSdkSubagent: true,
          schemaVersion: SDK_SUBAGENT_SCHEMA_VERSION,
          provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
          providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_TASK,
          canonicalKey: `claude:deck_signals:${taskId}`,
          normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
          active: true,
          terminal: false,
          taskId,
        },
      },
    },
  });
}

describe('timeline-history-meta & timeline-history-signals', () => {
  it('links verified tail updates within the same epoch, rejects unverified arrays, and handles frozen arrays via WeakMap', () => {
    const base = Object.freeze(markTimelineHistoryReset([makeEvent(0), makeEvent(1), makeEvent(2)]));
    let current: readonly TimelineEvent[] = base;
    const step1 = Object.freeze([...current.slice(0, 2), makeEvent(2, { payload: { text: 'v2' } })]);
    current = markTimelineTailUpdate(current, step1, 2);

    expect(resolveTimelineTailUpdate(base, current)).toEqual({ tailStart: 2 });

    // Unverified clone with identical length and tail eventId must return null.
    const unverified = [...current];
    expect(resolveTimelineTailUpdate(current, unverified)).toBeNull();

    // Multi-step batched resolution computes minimum tailStart along lineage.
    const step2 = markTimelineTailUpdate(current, [...current, makeEvent(3)], 3);
    const step3 = markTimelineTailUpdate(step2, [...step2.slice(0, 1), makeEvent(1, { payload: { text: 'edited' } }), makeEvent(2), makeEvent(3)], 1);
    expect(resolveTimelineTailUpdate(base, step3)).toEqual({ tailStart: 1 });

    // Exceeding recentDeltas retention falls back safely to null (full scan).
    let chain: readonly TimelineEvent[] = base;
    for (let k = 0; k < 40; k += 1) {
      chain = markTimelineTailUpdate(chain, [...chain, makeEvent(10 + k)], chain.length);
    }
    expect(resolveTimelineTailUpdate(base, chain)).toBeNull();
  });

  it('derives zero prefix reads on verified streaming tail updates while re-scanning on structural edits or session switches', () => {
    const seedEvents = Array.from({ length: 1_000 }, (_, i) => makeEvent(i));
    seedEvents[10] = makeEvent(10, {
      eventId: 'todo-old',
      type: 'tool.call',
      payload: { tool: 'TodoWrite', input: { todos: [{ content: 'Old todo', status: 'in_progress' }] } },
    });
    seedEvents[20] = makeSdkEvent(20, 'old-sdk');
    seedEvents[30] = makeEvent(30, {
      eventId: 'pair-old',
      type: TASK_PAIR_TIMELINE_EVENT,
      payload: { taskId: 'tsk_old', toStatus: 'working' },
    });
    seedEvents[40] = makeEvent(40, {
      eventId: 'asg-old',
      type: SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT,
      hidden: true,
      payload: { assignmentId: 'asg_1', status: 'implementing' },
    });

    let current = markTimelineHistoryReset(seedEvents);
    let signals = evaluateTimelineHistorySignals(null, 'deck_signals', current);
    expect(signals.hasSdkAgentEvents).toBe(true);
    expect(signals.sdkAgentEvents).toHaveLength(2);
    expect(signals.sdkAgentEvents[0]?.eventId).toBe('sdk-20');
    expect(signals.sdkAgentEvents[1]?.type).toBe('assistant.text');
    expect(signals.taskPairEvents).toHaveLength(1);
    expect(signals.todoCandidateEvents).toHaveLength(2);
    expect(signals.assignmentsMap?.get('asg_1')).toEqual({ status: 'implementing', ts: seedEvents[40]!.ts });

    // Proxy wrapping a verified streaming tail update: index < 950 must never be read.
    let prefixReads = 0;
    const nextArr = [...current];
    nextArr[999] = makeEvent(999, { payload: { text: 'streamed chunk', streaming: true } });
    current = markTimelineTailUpdate(current, nextArr, 999);
    const proxy = new Proxy(current, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop) && Number(prop) < 950) {
          prefixReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const nextSignals = evaluateTimelineHistorySignals(signals, 'deck_signals', proxy);
    expect(prefixReads).toBe(0);
    // Stable subset array references preserved when tail contains no SDK/pair/todo events.
    expect(nextSignals.sdkAgentEvents).toBe(signals.sdkAgentEvents);
    expect(nextSignals.taskPairEvents).toBe(signals.taskPairEvents);
    expect(nextSignals.todoCandidateEvents).toBe(signals.todoCandidateEvents);
    expect(nextSignals.assignmentsMap).toBe(signals.assignmentsMap);

    // Appending older-timestamp assignment event ignores stale status; newer updates it.
    const staleAsg = makeEvent(1000, {
      eventId: 'asg-stale',
      type: SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT,
      ts: seedEvents[40]!.ts - 10,
      hidden: true,
      payload: { assignmentId: 'asg_1', status: 'delegated' },
    });
    current = markTimelineTailUpdate(current, [...current, staleAsg], current.length);
    const afterStale = evaluateTimelineHistorySignals(nextSignals, 'deck_signals', current);
    expect(afterStale.assignmentsMap?.get('asg_1')?.status).toBe('implementing');

    const newerAsg = makeEvent(1001, {
      eventId: 'asg-newer',
      type: SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT,
      hidden: true,
      payload: { assignmentId: 'asg_1', status: 'done' },
    });
    current = markTimelineTailUpdate(current, [...current, newerAsg], current.length);
    const afterNewer = evaluateTimelineHistorySignals(afterStale, 'deck_signals', current);
    expect(afterNewer.assignmentsMap?.get('asg_1')?.status).toBe('done');

    // Prepend / structural reset must fall back to full scan and drop removed prefix signals.
    const withoutOld = markTimelineHistoryReset(current.slice(50));
    const afterDelete = evaluateTimelineHistorySignals(afterNewer, 'deck_signals', withoutOld);
    expect(afterDelete.hasSdkAgentEvents).toBe(false);
    expect(afterDelete.taskPairEvents).toHaveLength(0);
    expect(afterDelete.todoCandidateEvents).toHaveLength(0);
    expect(afterDelete.assignmentsMap?.get('asg_1')?.status).toBe('done');

    // Session switch must never reuse previous session's cached signals even on same-length arrays.
    const otherSession = evaluateTimelineHistorySignals(afterDelete, 'deck_other', withoutOld);
    expect(otherSession).not.toBe(afterDelete);
    expect(otherSession.sessionId).toBe('deck_other');
  });

  it('rescans when trailing ask-question boundary or visible tail event is altered', () => {
    const events = markTimelineHistoryReset([
      makeEvent(0, { eventId: 'ask-0', type: 'ask.question', ts: 1_000, payload: { questions: [{ id: 'q1', header: 'Env', question: 'Which env?', options: [{ label: 'Prod' }] }] } }),
      makeEvent(1, { eventId: 'ans-1', type: 'assistant.text', ts: 1_500, payload: { text: 'streaming' } }),
    ]);
    const initial = evaluateTimelineHistorySignals(null, 'deck_ask', events);
    expect(initial.trailingAskQuestion?.questions[0]?.header).toBe('Env');

    // Replacing assistant.text with user.message closes the pending ask.
    const answered = markTimelineTailUpdate(events, [
      events[0]!,
      makeEvent(1, { eventId: 'user-1', type: 'user.message', ts: 2_000, payload: { text: 'Prod' } }),
    ], 1);
    const afterAnswer = evaluateTimelineHistorySignals(initial, 'deck_ask', answered);
    expect(afterAnswer.trailingAskQuestion).toBeNull();

    // Replacing the user.message back to hidden status must rescan and reopen ask-0.
    const reverted = markTimelineTailUpdate(answered, [
      answered[0]!,
      makeEvent(1, { eventId: 'hidden-1', type: 'agent.status', hidden: true, ts: 2_500, payload: {} }),
    ], 1);
    const afterRevert = evaluateTimelineHistorySignals(afterAnswer, 'deck_ask', reverted);
    expect(afterRevert.trailingAskQuestion?.questions[0]?.header).toBe('Env');
  });

  it('preserves tool clearing boundaries for deriveLatestTodoList across TaskList/Bash sequences', () => {
    const taskListThenNonListThenBash = markTimelineHistoryReset([
      makeEvent(0, { eventId: 'tl-call', type: 'tool.call', payload: { tool: 'TaskList', input: {} } }),
      makeEvent(1, { eventId: 'tl-nonlist', type: 'tool.result', payload: { output: 'not a task list' } }),
      makeEvent(2, { eventId: 'bash-list', type: 'tool.result', payload: { output: '#1 [pending] Should not be parsed from Bash output' } }),
    ]);
    const sig1 = evaluateTimelineHistorySignals(null, 'deck_todo', taskListThenNonListThenBash);
    expect(deriveLatestTodoList(sig1.todoCandidateEvents)).toBeNull();

    // Streaming ordinary assistant text reuses the exact same todoCandidateEvents array reference.
    const withStream = markTimelineTailUpdate(taskListThenNonListThenBash, [
      ...taskListThenNonListThenBash,
      makeEvent(3, { eventId: 'asst-stream', type: 'assistant.text', payload: { text: 'streaming...', streaming: true } }),
    ], taskListThenNonListThenBash.length);
    const sig2 = evaluateTimelineHistorySignals(sig1, 'deck_todo', withStream);
    expect(sig2.todoCandidateEvents).toBe(sig1.todoCandidateEvents);
    expect(deriveLatestTodoList(sig2.todoCandidateEvents)).toBeNull();

    // Intervening Bash tool.call also consumes TaskList awaitingResult before a list-like unnamed output.
    const taskListThenBashCallThenOutput = markTimelineHistoryReset([
      makeEvent(0, { eventId: 'tl-call-2', type: 'tool.call', payload: { tool: 'TaskList', input: {} } }),
      makeEvent(1, { eventId: 'bash-call-2', type: 'tool.call', payload: { tool: 'Bash', input: { command: 'echo "#1 [pending] Fake"' } } }),
      makeEvent(2, { eventId: 'bash-res-2', type: 'tool.result', payload: { output: '#1 [pending] Fake task from stdout' } }),
    ]);
    const sig3 = evaluateTimelineHistorySignals(null, 'deck_todo_2', taskListThenBashCallThenOutput);
    expect(deriveLatestTodoList(sig3.todoCandidateEvents)).toBeNull();
  });

  it('keeps Codex wrapper assistant_finish streaming updates O(1) without prefix rescans', () => {
    const now = Date.now();
    const prefix = Array.from({ length: 400 }, (_, i) => makeEvent(i, { ts: now - (400 - i) * 100 }));
    prefix[10] = makeEvent(10, {
      eventId: 'codex-wrap-old',
      type: 'tool.call',
      ts: now - 5_000,
      hidden: true,
      payload: {
        tool: 'collab',
        detail: {
          kind: SDK_SUBAGENT_DETAIL_KIND,
          meta: {
            isSdkSubagent: true,
            schemaVersion: SDK_SUBAGENT_SCHEMA_VERSION,
            provider: SDK_SUBAGENT_PROVIDERS.CODEX_SDK,
            providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CODEX_COLLAB_AGENT,
            canonicalKey: 'codex:deck_signals:wrap-1',
            normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
            active: true,
            terminal: false,
            taskId: 'wrap-1',
          },
        },
      },
    });
    const base = markTimelineHistoryReset([
      ...prefix,
      makeEvent(400, { eventId: 'reply-tail', type: 'assistant.text', ts: now - 100, payload: { text: 'c1', streaming: true } }),
    ]);
    const sig0 = evaluateTimelineHistorySignals(null, 'deck_signals', base);
    expect(deriveSdkSubagentStatusRows(sig0.sdkAgentEvents, now).runningCount).toBe(0);

    // Updating the existing assistant_finish tail with same ts preserves sdkAgentEvents identity & 0 prefix reads.
    let prefixReads = 0;
    const step1 = markTimelineTailUpdate(base, [
      ...base.slice(0, -1),
      makeEvent(400, { eventId: 'reply-tail', type: 'assistant.text', ts: now - 100, payload: { text: 'c1 c2', streaming: true } }),
    ], base.length - 1);
    const proxy1 = new Proxy(step1, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop) && Number(prop) < 350) prefixReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const sig1 = evaluateTimelineHistorySignals(sig0, 'deck_signals', proxy1);
    expect(prefixReads).toBe(0);
    expect(sig1.sdkAgentEvents).toBe(sig0.sdkAgentEvents);
    expect(deriveSdkSubagentStatusRows(sig1.sdkAgentEvents, now)).toEqual(deriveSdkSubagentStatusRows(step1, now));
  });

  it('retains assistant.text exit boundary after a malformed terminal diagnostic for the same Codex wrapper key across full rebuild, incremental append, and streaming update', () => {
    const now = Date.now();
    const wrapperCall = makeEvent(0, {
      eventId: 'codex-wrap-run',
      type: 'tool.call',
      ts: now - 5_000,
      hidden: true,
      payload: {
        tool: 'collab',
        detail: {
          kind: SDK_SUBAGENT_DETAIL_KIND,
          meta: {
            isSdkSubagent: true,
            schemaVersion: SDK_SUBAGENT_SCHEMA_VERSION,
            provider: SDK_SUBAGENT_PROVIDERS.CODEX_SDK,
            providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CODEX_COLLAB_AGENT,
            canonicalKey: 'codex:deck_signals:wrap-diag',
            normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
            active: true,
            terminal: false,
            taskId: 'wrap-diag',
          },
        },
      },
    });
    const invalidSchemaTerminal = makeEvent(1, {
      eventId: 'codex-wrap-bad-result',
      type: 'tool.result',
      ts: now - 3_000,
      hidden: true,
      payload: {
        tool: 'collab',
        detail: {
          kind: SDK_SUBAGENT_DETAIL_KIND,
          meta: {
            isSdkSubagent: true,
            schemaVersion: 999,
            provider: SDK_SUBAGENT_PROVIDERS.CODEX_SDK,
            providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CODEX_COLLAB_AGENT,
            canonicalKey: 'codex:deck_signals:wrap-diag',
            normalizedStatus: SDK_SUBAGENT_STATUS.COMPLETE,
            active: false,
            terminal: true,
            taskId: 'wrap-diag',
          },
        },
      },
    });
    const reply1 = makeEvent(2, {
      eventId: 'codex-diag-reply',
      type: 'assistant.text',
      ts: now - 1_000,
      payload: { text: 'Done step 1', streaming: true },
    });

    // 1) Full build on [running wrapper, invalid-schema diagnostic result, assistant.text]
    const fullHistory = markTimelineHistoryReset([wrapperCall, invalidSchemaTerminal, reply1]);
    const sigFull = evaluateTimelineHistorySignals(null, 'deck_signals', fullHistory);
    const expectedFull = deriveSdkSubagentStatusRows(fullHistory, now);
    expect(expectedFull.runningCount).toBe(0);
    expect(expectedFull.diagnostics).toHaveLength(1);
    expect(deriveSdkSubagentStatusRows(sigFull.sdkAgentEvents, now)).toEqual(expectedFull);

    // 2) Incremental path: running wrapper -> append diagnostic result -> append assistant.text -> streaming same-id update
    let timeline = markTimelineHistoryReset([wrapperCall]);
    let sig = evaluateTimelineHistorySignals(null, 'deck_signals', timeline);
    expect(deriveSdkSubagentStatusRows(sig.sdkAgentEvents, now)).toEqual(deriveSdkSubagentStatusRows(timeline, now));

    timeline = markTimelineTailUpdate(timeline, [...timeline, invalidSchemaTerminal], timeline.length);
    sig = evaluateTimelineHistorySignals(sig, 'deck_signals', timeline);
    expect(deriveSdkSubagentStatusRows(sig.sdkAgentEvents, now)).toEqual(deriveSdkSubagentStatusRows(timeline, now));
    expect(deriveSdkSubagentStatusRows(sig.sdkAgentEvents, now).runningCount).toBe(1);
    expect(deriveSdkSubagentStatusRows(sig.sdkAgentEvents, now).diagnostics).toHaveLength(1);

    timeline = markTimelineTailUpdate(timeline, [...timeline, reply1], timeline.length);
    sig = evaluateTimelineHistorySignals(sig, 'deck_signals', timeline);
    expect(deriveSdkSubagentStatusRows(sig.sdkAgentEvents, now)).toEqual(deriveSdkSubagentStatusRows(timeline, now));
    expect(deriveSdkSubagentStatusRows(sig.sdkAgentEvents, now).runningCount).toBe(0);

    const reply1Chunk2 = makeEvent(2, {
      eventId: 'codex-diag-reply',
      type: 'assistant.text',
      ts: now - 1_000,
      payload: { text: 'Done step 1 + finalized', streaming: false },
    });
    const timelineFinal = markTimelineTailUpdate(timeline, [...timeline.slice(0, -1), reply1Chunk2], timeline.length - 1);
    const sigFinal = evaluateTimelineHistorySignals(sig, 'deck_signals', timelineFinal);
    expect(sigFinal.sdkAgentEvents).toBe(sig.sdkAgentEvents);
    expect(deriveSdkSubagentStatusRows(sigFinal.sdkAgentEvents, now)).toEqual(deriveSdkSubagentStatusRows(timelineFinal, now));
  });

  it('retires pendingAsyncAskEntries on askQuestionEventId-only and structured unattributed visible human replies incrementally', () => {
    const qByEventOnly = makeEvent(0, {
      eventId: 'ask-evt-only-1',
      type: 'ask.question',
      payload: {
        nonBlocking: true,
        questions: [{ question: 'Pick env?', options: [{ label: 'Staging' }, { label: 'Prod' }] }],
      },
    });
    const qStructured = makeEvent(1, {
      eventId: 'ask-structured-1',
      type: 'ask.question',
      payload: {
        toolUseId: 'tu-struct-1',
        nonBlocking: true,
        questions: [{ header: 'Deploy', question: 'Mode?', options: [{ label: 'Canary' }, { label: 'Full' }] }],
      },
    });

    let timeline = markTimelineHistoryReset([qByEventOnly, qStructured]);
    let signals = evaluateTimelineHistorySignals(null, 'deck_signals', timeline);
    expect(signals.pendingAsyncAskEntries.map((e) => e.event.eventId)).toEqual([
      'ask-evt-only-1',
      'ask-structured-1',
    ]);

    // Streaming assistant chunk must preserve pendingAsyncAskEntries & askLifecycleEntries reference.
    const streamChunk = makeEvent(2, {
      eventId: 'asst-stream-1',
      type: 'assistant.text',
      payload: { text: 'working...', streaming: true },
    });
    timeline = markTimelineTailUpdate(timeline, [...timeline, streamChunk], timeline.length);
    const signalsAfterStream = evaluateTimelineHistorySignals(signals, 'deck_signals', timeline);
    expect(signalsAfterStream.askLifecycleEntries).toBe(signals.askLifecycleEntries);
    expect(signalsAfterStream.pendingAsyncAskEntries).toBe(signals.pendingAsyncAskEntries);
    signals = signalsAfterStream;

    // Explicit askQuestionEventId-only reply (no askToolUseId) retires ask-evt-only-1 incrementally.
    const replyByEventId = makeEvent(3, {
      eventId: 'u-evt-only-1',
      type: 'user.message',
      source: 'user',
      payload: { text: 'Staging', askQuestionEventId: 'ask-evt-only-1' },
    });
    timeline = markTimelineTailUpdate(timeline, [...timeline, replyByEventId], timeline.length);
    signals = evaluateTimelineHistorySignals(signals, 'deck_signals', timeline);
    expect(signals.pendingAsyncAskEntries.map((e) => e.event.eventId)).toEqual(['ask-structured-1']);

    // Unattributed visible human reply matching structured [Header] format retires ask-structured-1 incrementally.
    const structuredReply = makeEvent(4, {
      eventId: 'u-structured-1',
      type: 'user.message',
      source: 'user',
      payload: { text: '[Deploy] Canary' },
    });
    timeline = markTimelineTailUpdate(timeline, [...timeline, structuredReply], timeline.length);
    signals = evaluateTimelineHistorySignals(signals, 'deck_signals', timeline);
    expect(signals.pendingAsyncAskEntries).toEqual([]);
  });

  it('keeps sibling non-blocking question sharing toolUseId pending on incremental dual-ID reply', () => {
    const q1 = makeEvent(0, {
      eventId: 'evt-inc-q1',
      type: 'ask.question',
      payload: {
        toolUseId: 'tu-inc-shared',
        nonBlocking: true,
        questions: [{ question: 'First?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    });
    const replyQ1 = makeEvent(1, {
      eventId: 'u-inc-q1',
      type: 'user.message',
      source: 'user',
      payload: {
        text: 'Yes',
        askToolUseId: 'tu-inc-shared',
        askQuestionEventId: 'evt-inc-q1',
      },
    });
    const q2 = makeEvent(2, {
      eventId: 'evt-inc-q2',
      type: 'ask.question',
      payload: {
        toolUseId: 'tu-inc-shared',
        nonBlocking: true,
        questions: [{ question: 'Second?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
      },
    });

    let timeline = markTimelineHistoryReset([q1]);
    let signals = evaluateTimelineHistorySignals(null, 'deck_signals', timeline);
    expect(signals.pendingAsyncAskEntries.map((e) => e.event.eventId)).toEqual(['evt-inc-q1']);

    timeline = markTimelineTailUpdate(timeline, [...timeline, replyQ1], timeline.length);
    signals = evaluateTimelineHistorySignals(signals, 'deck_signals', timeline);
    expect(signals.pendingAsyncAskEntries).toEqual([]);

    timeline = markTimelineTailUpdate(timeline, [...timeline, q2], timeline.length);
    signals = evaluateTimelineHistorySignals(signals, 'deck_signals', timeline);
    expect(signals.pendingAsyncAskEntries.map((e) => e.event.eventId)).toEqual(['evt-inc-q2']);
  });

  it('keeps 5,000-event streaming tail updates O(1) with zero prefix/lifecycle scans and stabilizes mergedSubmittedAskAnswers reference', () => {
    const seed = Array.from({ length: 5_000 }, (_, i) => (
      i === 4_995
        ? makeEvent(i, {
            eventId: 'old-ask-perf',
            type: 'ask.question',
            payload: {
              toolUseId: 'tu-perf-1',
              nonBlocking: true,
              questions: [{ question: 'Perf check?', options: [{ label: 'Go' }] }],
            },
          })
        : makeEvent(i, {
            type: i % 5 === 0 ? 'user.message' : 'assistant.text',
            payload: { text: `entry-${i}` },
          })
    ));
    let current = markTimelineHistoryReset(seed);
    let signals = evaluateTimelineHistorySignals(null, 'deck_signals', current);
    expect(signals.pendingAsyncAskEntries).toHaveLength(1);
    expect(signals.askLifecycleEntries.length).toBeGreaterThanOrEqual(1_000);

    // Wrap prev.askLifecycleEntries and prev.toolBoundaries to prove the tail check is O(1) (no .some full scan).
    let lifecycleIndexReads = 0;
    let boundaryIndexReads = 0;
    const watchedSignals = {
      ...signals,
      askLifecycleEntries: new Proxy(signals.askLifecycleEntries, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) lifecycleIndexReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      }),
      toolBoundaries: new Proxy(signals.toolBoundaries, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) boundaryIndexReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      }),
    };

    let prefixReads = 0;
    const nextArr = [...current];
    nextArr[4_999] = makeEvent(4_999, {
      type: 'assistant.text',
      payload: { text: 'streaming chunk delta', streaming: true },
    });
    const proxy = new Proxy(nextArr, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop) && Number(prop) < 4_990) {
          prefixReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    markTimelineTailUpdate(current, proxy, 4_999);
    const nextSignals = evaluateTimelineHistorySignals(watchedSignals, 'deck_signals', proxy);

    expect(prefixReads).toBe(0);
    expect(lifecycleIndexReads).toBeLessThanOrEqual(2);
    expect(boundaryIndexReads).toBeLessThanOrEqual(2);
    expect(nextSignals.askLifecycleEntries).toBe(watchedSignals.askLifecycleEntries);
    expect(nextSignals.pendingAsyncAskEntries).toBe(watchedSignals.pendingAsyncAskEntries);

    // Repeated streaming windowEvents with an existing context answer MUST keep exact same mergedSubmittedAskAnswers reference.
    const ctxSubmitted = new Map([['deck_signals\0pair:r:tu-perf-1|r:old-ask-perf', 'Go']]);
    const window1 = [nextArr[4_998]!, nextArr[4_999]!];
    const merged1 = mergeSubmittedAskAnswersAcrossHistory(window1, nextSignals, {}, ctxSubmitted, undefined, 'deck_signals');
    expect(merged1['old-ask-perf']).toBe('Go');
    let prev = merged1;
    for (let k = 0; k < 20; k += 1) {
      const windowK = [nextArr[4_998]!, makeEvent(4_999, { payload: { text: `delta-${k}`, streaming: true } })];
      const mergedK = mergeSubmittedAskAnswersAcrossHistory(windowK, nextSignals, {}, ctxSubmitted, undefined, 'deck_signals', undefined, prev);
      expect(mergedK).toBe(merged1);
      prev = mergedK;
    }
    // Updating answer text MUST immediately produce a new reference with the updated value.
    const ctxUpdated = new Map([['deck_signals\0pair:r:tu-perf-1|r:old-ask-perf', 'Stop']]);
    const authSet = new Set(['deck_signals\0pair:r:tu-perf-1|r:old-ask-perf']);
    const mergedUpdated = mergeSubmittedAskAnswersAcrossHistory(window1, nextSignals, {}, ctxUpdated, authSet, 'deck_signals', undefined, prev);
    expect(mergedUpdated).not.toBe(merged1);
    expect(mergedUpdated['old-ask-perf']).toBe('Stop');
  });

  it('collapses consecutive completed-turn boundaries, expires old 17:00-style asks, and triggers Rule (c) expiry via nextDockExpiryTs', () => {
    const t0 = 1_797_300_000_000;
    const ask = { ...makeEvent(0, { eventId: 'ask-exp', type: 'ask.question', payload: { toolUseId: 'tu-exp', nonBlocking: true, questions: [{ question: 'Old?', options: [{ label: 'Yes' }] }] } }), ts: t0 };
    const u1 = { ...makeEvent(1, { eventId: 'u-exp-1', type: 'user.message', source: 'user', payload: { text: 'plain reply' } }), ts: t0 + 1_000 };
    const a1 = { ...makeEvent(2, { eventId: 'a-exp-1', type: 'assistant.text', payload: { text: 'final 1' } }), ts: t0 + 2_000 };
    const a2 = { ...makeEvent(3, { eventId: 'a-exp-2', type: 'assistant.text', payload: { text: 'final 2' } }), ts: t0 + 3_000 };

    let timeline = markTimelineHistoryReset([ask, u1, a1, a2]);
    let signals = evaluateTimelineHistorySignals(null, 'deck_signals', timeline);
    // Consecutive finalized assistant messages collapse to a single boundary entry
    expect(signals.askLifecycleEntries.map((e) => e.event.eventId)).toEqual(['ask-exp', 'u-exp-1', 'a-exp-1']);
    expect(signals.pendingAsyncAskEntries.map((e) => e.event.eventId)).toEqual(['ask-exp']);
    expect(signals.nextDockExpiryTs).toBe(t0 + 30 * 60_000);

    // Streaming delta before expiry preserves exact references
    const deltaEarly = { ...makeEvent(4, { eventId: 'a-exp-delta', type: 'assistant.text', payload: { text: 'early', streaming: true } }), ts: t0 + 29 * 60_000 };
    timeline = markTimelineTailUpdate(timeline, [...timeline, deltaEarly], timeline.length);
    const earlySignals = evaluateTimelineHistorySignals(signals, 'deck_signals', timeline);
    expect(earlySignals.pendingAsyncAskEntries).toBe(signals.pendingAsyncAskEntries);

    // Streaming delta crossing nextDockExpiryTs triggers recompute and expires ask-exp
    const deltaLate = { ...makeEvent(4, { eventId: 'a-exp-delta', type: 'assistant.text', payload: { text: 'late', streaming: true } }), ts: t0 + 31 * 60_000 };
    timeline = markTimelineTailUpdate(timeline, [...timeline.slice(0, 4), deltaLate], 4);
    const lateSignals = evaluateTimelineHistorySignals(earlySignals, 'deck_signals', timeline);
    expect(lateSignals.pendingAsyncAskEntries).toEqual([]);
    expect(lateSignals.nextDockExpiryTs).toBe(Number.POSITIVE_INFINITY);
  });
});
