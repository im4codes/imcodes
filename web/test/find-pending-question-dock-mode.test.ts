import { describe, expect, it } from 'vitest';
import { TIMELINE_SUPPRESS_PUSH_FIELD } from '@shared/push-notifications.js';
import {
  ASYNC_ASK_QUESTION_MAX_AGE_MS,
  findPendingAsyncQuestions,
} from '../src/find-pending-question.js';

describe('findPendingAsyncQuestions dockMode expiry', () => {
  const t0 = 1_797_300_000_000;
  const makeNbAsk = (
    eventId: string,
    toolUseId: string,
    ts: number | undefined,
    header = 'Choice',
    extra?: Record<string, unknown>,
  ) => ({
    eventId,
    type: 'ask.question',
    ...(ts !== undefined ? { ts } : {}),
    payload: {
      toolUseId,
      nonBlocking: true,
      [TIMELINE_SUPPRESS_PUSH_FIELD]: true,
      questions: [{ header, question: `Question ${eventId}?`, options: [{ label: `${eventId}-Yes` }, { label: `${eventId}-No` }] }],
      ...extra,
    },
  });
  const humanMsg = (eventId: string, text: string, ts: number | undefined, extra?: Record<string, unknown>) => ({
    eventId,
    type: 'user.message',
    source: 'user',
    ...(ts !== undefined ? { ts } : {}),
    payload: { text, ...extra },
  });
  const assistantMsg = (eventId: string, text: string, ts: number | undefined) => ({
    eventId,
    type: 'assistant.text',
    ...(ts !== undefined ? { ts } : {}),
    payload: { text },
  });

  it('expires the 17:00 production counterexample after plain-text reply and newer ask', () => {
    const prodEvents = [
      makeNbAsk('ask-1700', 'call_7919', t0),
      humanMsg('u-1710', 'check the other branch first', t0 + 10 * 60_000),
      assistantMsg('a-1710', 'Sure, checking now.', t0 + 10 * 60_000 + 40_000),
      makeNbAsk('ask-1710', 'call_1455', t0 + 10 * 60_000 + 41_000, 'Branch'),
      humanMsg('u-1711', 'ask-1710-Yes', t0 + 11 * 60_000, { askToolUseId: 'call_1455', askQuestionEventId: 'ask-1710' }),
      assistantMsg('a-2030', 'All done.', t0 + 3.5 * 60 * 60_000),
    ];
    expect(findPendingAsyncQuestions(prodEvents, { dockMode: true })).toEqual([]);
  });

  it('applies Rules (a), (b), and (c) accurately while preventing duplicate self-supersede', () => {
    // Rule (a): >= 2 unrelated visible human messages expire the ask even within <30m
    expect(
      findPendingAsyncQuestions([
        makeNbAsk('ask-a', 'tu-a', t0),
        humanMsg('u-a1', 'first topic', t0 + 1_000),
        humanMsg('u-a2', 'second topic', t0 + 2_000),
      ], { dockMode: true, anchorTs: t0 + 3_000 }),
    ).toEqual([]);

    // Rule (b): 1 unrelated human message followed by a distinct newer ask expires older ask, keeps newer ask docked
    expect(
      findPendingAsyncQuestions([
        makeNbAsk('ask-b1', 'tu-b1', t0),
        humanMsg('u-b1', 'pivot', t0 + 1_000),
        makeNbAsk('ask-b2', 'tu-b2', t0 + 2_000, 'Next'),
      ], { dockMode: true, anchorTs: t0 + 3_000 }).map((q) => q.eventId),
    ).toEqual(['ask-b2']);

    // Rule (b) with non-failed ask tool.call as the newer ask
    expect(
      findPendingAsyncQuestions([
        makeNbAsk('ask-b1-tc', 'tu-b1-tc', t0),
        humanMsg('u-b1-tc', 'pivot', t0 + 1_000),
        {
          eventId: 'tc-b2',
          type: 'tool.call',
          ts: t0 + 2_000,
          payload: { tool: 'ask_question', toolUseId: 'tu-b2-tc', input: { questions: [{ question: 'Newer?', options: [{ label: 'Ok' }] }] } },
        },
      ], { dockMode: true, anchorTs: t0 + 3_000 }),
    ).toEqual([]);

    // Rule (b) duplicate rows of the same ask must NEVER self-supersede
    expect(
      findPendingAsyncQuestions([
        { eventId: 'ask-dup', type: 'ask.question', ts: t0, payload: { toolUseId: 'tu-dup', questions: [{ question: 'Dup?', options: [{ label: 'Yes' }] }] } },
        makeNbAsk('ask-dup', 'tu-dup', t0 + 100),
        humanMsg('u-dup', 'one quick side question', t0 + 1_000),
        makeNbAsk('ask-dup', 'tu-dup', t0 + 2_000),
      ], { dockMode: true, anchorTs: t0 + 3_000 }).map((q) => q.eventId),
    ).toEqual(['ask-dup']);

    // Rule (c): 1 unrelated human message + completed assistant turn expires only after > ASYNC_ASK_QUESTION_MAX_AGE_MS
    const oneTurnEvents = [
      makeNbAsk('ask-c', 'tu-c', t0),
      humanMsg('u-c', 'quick question', t0 + 1_000),
      assistantMsg('a-c', 'quick answer', t0 + 2_000),
    ];
    expect(
      findPendingAsyncQuestions(oneTurnEvents, { dockMode: true, anchorTs: t0 + ASYNC_ASK_QUESTION_MAX_AGE_MS }).map((q) => q.eventId),
    ).toEqual(['ask-c']);
    expect(
      findPendingAsyncQuestions(oneTurnEvents, { dockMode: true, anchorTs: t0 + ASYNC_ASK_QUESTION_MAX_AGE_MS + 1 }),
    ).toEqual([]);

    // Rule (c) also treats session.state: stopped/error as completed turn boundaries
    expect(
      findPendingAsyncQuestions([
        makeNbAsk('ask-c-stop', 'tu-c-stop', t0),
        humanMsg('u-c-stop', 'quick question', t0 + 1_000),
        { eventId: 'st-stop', type: 'session.state', ts: t0 + 2_000, payload: { state: 'stopped' } },
      ], { dockMode: true, anchorTs: t0 + ASYNC_ASK_QUESTION_MAX_AGE_MS + 1 }),
    ).toEqual([]);
  });

  it('keeps untouched aged asks, concurrent asks, sibling answers, non-human traffic, and missing timestamps safe', () => {
    // Untouched aged ask (0 unrelated human messages, suppressPush: true, 45 assistant msgs) stays docked
    const untouchedFollowups = Array.from({ length: 45 }, (_, i) => assistantMsg(`a-u-${i}`, `step ${i}`, t0 + (i + 1) * 60_000));
    expect(
      findPendingAsyncQuestions([makeNbAsk('ask-untouched', 'tu-untouched', t0), ...untouchedFollowups], { dockMode: true }).map((q) => q.eventId),
    ).toEqual(['ask-untouched']);

    // Concurrent asks [q1, a-mid, q2, a-tail] both stay docked
    expect(
      findPendingAsyncQuestions([
        makeNbAsk('ask-conc-1', 'tu-conc-1', t0, 'First'),
        assistantMsg('a-mid', 'Also need one more thing', t0 + 1_000),
        makeNbAsk('ask-conc-2', 'tu-conc-2', t0 + 2_000, 'Second'),
        assistantMsg('a-tail', 'Waiting on both.', t0 + 3_000),
      ], { dockMode: true, anchorTs: t0 + 4_000 }).map((q) => q.eventId),
    ).toEqual(['ask-conc-1', 'ask-conc-2']);

    // Answering sibling q1 explicitly or via structured `[Header] Choice` does NOT count as moving on past q2
    expect(
      findPendingAsyncQuestions([
        makeNbAsk('ask-sib-1', 'tu-sib-1', t0, 'Env'),
        makeNbAsk('ask-sib-2', 'tu-sib-2', t0 + 500, 'Mode'),
        humanMsg('u-sib-struct', '[Env] ask-sib-1-Yes', t0 + 2_000),
        assistantMsg('a-sib', 'Got Env.', t0 + 3_000),
      ], { dockMode: true, anchorTs: t0 + ASYNC_ASK_QUESTION_MAX_AGE_MS + 10_000 }).map((q) => q.eventId),
    ).toEqual(['ask-sib-2']);

    // Non-human user.message events (cron/system/agent) never trigger Rules (a), (b), or (c)
    expect(
      findPendingAsyncQuestions([
        makeNbAsk('ask-nonhuman', 'tu-nh', t0),
        { eventId: 'nh-1', type: 'user.message', source: 'system', ts: t0 + 1_000, payload: { text: 'CI finished', messageOrigin: 'system' } },
        { eventId: 'nh-2', type: 'user.message', source: 'daemon', ts: t0 + 2_000, payload: { text: 'cron tick', automation: true } },
        assistantMsg('a-nh', 'Processed automated event.', t0 + 3_000),
      ], { dockMode: true, anchorTs: t0 + ASYNC_ASK_QUESTION_MAX_AGE_MS + 10_000 }).map((q) => q.eventId),
    ).toEqual(['ask-nonhuman']);

    // Missing timestamps: Rules (a) and (b) still expire purely on order; Rule (c) does not throw or spuriously expire
    expect(
      findPendingAsyncQuestions([
        makeNbAsk('ask-nots-a', 'tu-nots-a', undefined),
        humanMsg('u-nots-1', 'first', undefined),
        humanMsg('u-nots-2', 'second', undefined),
      ], { dockMode: true }),
    ).toEqual([]);
    expect(
      findPendingAsyncQuestions([
        makeNbAsk('ask-nots-c', 'tu-nots-c', undefined),
        humanMsg('u-nots-c1', 'one reply', undefined),
        assistantMsg('a-nots-c1', 'done', undefined),
      ], { dockMode: true, anchorTs: t0 + ASYNC_ASK_QUESTION_MAX_AGE_MS + 10_000 }).map((q) => q.eventId),
    ).toEqual(['ask-nots-c']);
  });

  it('keeps default mode semantics unchanged for stopped/error boundaries and structured sibling replies', () => {
    // Default mode MUST NOT treat session.state: stopped/error as a completed turn boundary
    const stoppedEvents = [
      {
        eventId: 'ask-def-stop',
        type: 'ask.question',
        ts: t0,
        payload: {
          toolUseId: 'tu-def-stop',
          nonBlocking: true,
          questions: [{ header: 'Q', question: 'Keep in default?', options: [{ label: 'Yes' }] }],
        },
      },
      humanMsg('u-def-stop', 'one unrelated reply', t0 + 1_000),
      { eventId: 'st-def-stop', type: 'session.state', ts: t0 + 2_000, payload: { state: 'stopped' } },
    ];
    expect(findPendingAsyncQuestions(stoppedEvents, { nowMs: t0 + 5_000 }).map((q) => q.eventId)).toEqual(['ask-def-stop']);
    expect(findPendingAsyncQuestions(stoppedEvents, { dockMode: true, anchorTs: t0 + ASYNC_ASK_QUESTION_MAX_AGE_MS + 1 })).toEqual([]);

    // Default mode MUST keep counting unattributed structured replies as unrelated human turns
    const siblingEvents = [
      {
        eventId: 'ask-def-sib-1',
        type: 'ask.question',
        ts: t0,
        payload: {
          toolUseId: 'tu-def-sib-1',
          nonBlocking: true,
          questions: [{ header: 'Env', question: 'Which env?', options: [{ label: 'Prod' }] }],
        },
      },
      {
        eventId: 'ask-def-sib-2',
        type: 'ask.question',
        ts: t0 + 500,
        payload: {
          toolUseId: 'tu-def-sib-2',
          nonBlocking: true,
          questions: [{ header: 'Mode', question: 'Which mode?', options: [{ label: 'Fast' }] }],
        },
      },
      humanMsg('u-def-sib-struct', '[Env] Prod', t0 + 2_000),
      assistantMsg('a-def-sib', 'Got Env.', t0 + 3_000),
    ];
    expect(findPendingAsyncQuestions(siblingEvents, { nowMs: t0 + 5_000 })).toEqual([]);
    expect(findPendingAsyncQuestions(siblingEvents, { dockMode: true, anchorTs: t0 + ASYNC_ASK_QUESTION_MAX_AGE_MS + 10_000 }).map((q) => q.eventId)).toEqual(['ask-def-sib-2']);
  });

  it('does not self-supersede duplicate rows sharing toolUseId and content with different eventIds, while keeping distinct questions sharing toolUseId separate', () => {
    const sameQuestion = [{ header: 'Confirm', question: 'Proceed with deploy?', options: [{ label: 'Yes' }, { label: 'No' }] }];
    // Non-blocking original followed by unrelated human message and a blocking duplicate with a different eventId
    expect(
      findPendingAsyncQuestions([
        { eventId: 'evt-orig-nb', type: 'ask.question', ts: t0, payload: { toolUseId: 'tu-shared-dup', nonBlocking: true, questions: sameQuestion } },
        humanMsg('u-between-dup', 'one quick side question', t0 + 1_000),
        { eventId: 'evt-copy-blk', type: 'ask.question', ts: t0 + 2_000, payload: { toolUseId: 'tu-shared-dup', questions: sameQuestion } },
      ], { dockMode: true, anchorTs: t0 + 3_000 }).map((q) => q.eventId),
    ).toEqual(['evt-orig-nb']);

    // Distinct newer question reusing the same toolUseId MUST still supersede the older ask after a human message
    expect(
      findPendingAsyncQuestions([
        { eventId: 'evt-q1-reused', type: 'ask.question', ts: t0, payload: { toolUseId: 'tu-shared-new', nonBlocking: true, questions: [{ header: 'Q1', question: 'First question?', options: [{ label: 'A' }] }] } },
        humanMsg('u-between-new', 'moving on', t0 + 1_000),
        { eventId: 'evt-q2-reused', type: 'ask.question', ts: t0 + 2_000, payload: { toolUseId: 'tu-shared-new', nonBlocking: true, questions: [{ header: 'Q2', question: 'Second question?', options: [{ label: 'B' }] }] } },
      ], { dockMode: true, anchorTs: t0 + 3_000 }).map((q) => q.eventId),
    ).toEqual(['evt-q2-reused']);
  });
});
