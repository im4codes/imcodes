/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { h } from 'preact';
import type { TimelineEvent } from '../../src/ws-client.js';
import {
  TIMELINE_HISTORY_CONTENT_TYPES,
  isGuaranteedVisibleTimelineEvent,
  isNeverRenderedTimelineEventType,
  projectAssistantTextForDisplay,
} from '../../../src/shared/timeline/types.js';
import { EXECUTION_CLONE_TIMELINE } from '../../../shared/execution-clone.js';
import {
  QUICK_COLLAB_VOTE_STATUS,
  QUICK_COLLAB_VOTE_TIMELINE_EVENT,
  computeQuickCollabVoteTally,
  hasRenderableQuickCollabVotePayload,
} from '../../../shared/quick-collab-votes.js';
import {
  QUICK_COLLAB_ADD_APPROVAL_STATUS,
} from '../../../shared/quick-collab-approvals.js';
import {
  ADVISORY_DRIFT_CLASSES,
  ADVISORY_DRIFT_TRIGGERS,
} from '../../../shared/advisory-council-drift.js';
import {
  SUPERVISION_EXECUTION_STATES,
  SUPERVISION_EXECUTION_STATUS_MARKERS,
  parseSupervisionExecutionStateDetailsFromText,
} from '../../../shared/supervision-config.js';
import { TASK_PAIR_AUTOMATION_KIND, TASK_PAIR_NO_AUDITOR } from '../../../shared/task-pair.js';
import { buildExecutorPairBrief } from '../../../src/daemon/task-pairs/messages.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ChatView, __ChatEventForTests, __buildViewItemsForTests } from '../../src/components/ChatView.js';

/**
 * The drift guard.
 *
 * Whether an event type can be drawn lives in `ChatEvent`'s switch, but three
 * other places act on the same question: the ViewItem push suppression, the
 * bootstrap "is this pane starved" check, and the post-drain "does the pane
 * have content yet" check. A hand-maintained list of exceptions drifted the
 * moment it was written — `peer_audit.status` returns null explicitly, and
 * `ask.question` / `memory.compression` / `execution_clone.terminal` fall
 * through to `default: return null` — and every one of them still produced a
 * ViewItem that drew nothing.
 *
 * So this asserts the INVARIANT rather than a list: for every content type the
 * timeline can store, a pane containing only that type must never offer to load
 * more history while showing nothing. Any future type added without a renderer
 * fails here instead of silently reproducing the blank pane.
 */

const ALL_CONTENT_TYPES = [
  ...TIMELINE_HISTORY_CONTENT_TYPES,
  EXECUTION_CLONE_TIMELINE.TERMINAL,
];

function ev(type: string, hidden = false): TimelineEvent {
  return {
    eventId: `e-${type}`,
    ...(hidden ? { hidden: true } : {}),
    sessionId: 'session-a',
    ts: 1,
    epoch: 1,
    seq: 1,
    source: 'daemon',
    confidence: 'high',
    type,
    // Enough shape for the renderers that do exist; irrelevant for the rest.
    // Some renderers are payload-dependent (FileChangeCard draws nothing for an
    // empty batch), so the fixture has to be valid or the measurement would be
    // testing the fixture rather than the type.
    payload: {
      text: `body of ${type}`,
      state: 'running',
      detail: `detail of ${type}`,
      status: 'succeeded',
      verdict: 'PASS',
      batch: {
        provider: 'claude-code',
        patches: [{
          filePath: 'a.ts',
          operation: 'update',
          confidence: 'exact',
          beforeText: 'x',
          afterText: 'y',
        }],
      },
      vote: {
        id: 'vote-contract-1',
        threadId: 'thread-contract-1',
        hostServerId: 'srv-1',
        hostSessionKey: 'deck_proj_brain',
        question: 'Ship fix?',
        options: ['Yes', 'No'],
        eligibleVoters: [],
        ballots: [],
        status: QUICK_COLLAB_VOTE_STATUS.OPEN,
        winnerIndex: null,
        createdAt: 1,
        closedAt: null,
        tally: computeQuickCollabVoteTally(['Yes', 'No'], [], [], QUICK_COLLAB_VOTE_STATUS.OPEN),
      },
      approval: {
        id: 'approval-contract-1',
        hostServerId: 'srv-1',
        hostServerName: 'Server 1',
        hostSessionKey: 'deck_proj_brain',
        hostLabel: 'Main',
        targetServerId: 'srv-2',
        targetServerName: 'Server 2',
        targetSessionKey: 'deck_other_brain',
        targetKind: 'main',
        targetProjectName: 'other',
        targetLabel: 'Other',
        customAlias: null,
        reason: 'Cross-check',
        status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING,
        version: 1,
        createdAt: 1,
        updatedAt: 1,
        expiresAt: 1_800_001,
        decidedAt: null,
        decidedBy: null,
      },
      alert: {
        alertId: 'drift-contract-1',
        sessionName: 'session-a',
        driftClass: ADVISORY_DRIFT_CLASSES.GOAL_DRIFT,
        summary: 'Drift detected',
        trigger: ADVISORY_DRIFT_TRIGGERS.MILESTONE,
        createdAt: 1,
      },
      callId: 'vc_contract_1',
      startedAt: 1,
      endedAt: 5_001,
      durationMs: 5_000,
      turnCount: 2,
      dispatchCount: 0,
      usedMediaModes: ['audio'],
      summary: 'Voice summary contract fixture',
      turns: [
        { role: 'user', text: 'Hello', ts: 1 },
        { role: 'assistant', text: 'Hi there', ts: 2 },
      ],
      memoryExcluded: true,
    },
  } as unknown as TimelineEvent;
}

function renderOnly(type: string) {
  return render(
    <ChatView
      events={[ev(type)]}
      loading={false}
      ws={{} as never}
      workdir="/repo"
      sessionId="session-a"
      onLoadOlder={() => { /* makes the button eligible */ }}
    />,
  );
}

function loadOlderOffered(container: HTMLElement): boolean {
  return [...container.querySelectorAll('button')]
    .some((node) => (node.textContent ?? '').includes('chat.load_older'));
}

describe('ChatView render capability contract', () => {
  afterEach(() => cleanup());

  it('forwards split collapse independently of canonical filtering and preserves the main all-task view', () => {
    delete (window as any).__imcodesTaskPairSnapshot;
    localStorage.clear();
    const events = [
      { ...ev('task_pair.event'), eventId: 'own', payload: { taskId: 'own', title: 'Own task', toStatus: 'working', executor: 'canonical-a' } },
      { ...ev('task_pair.event'), eventId: 'other', payload: { taskId: 'other', title: 'Other task', toStatus: 'working', executor: 'canonical-b' } },
    ] as TimelineEvent[];
    const view = render(<ChatView events={events} loading={false} sessionId="canonical-a" scopeTaskPairs taskPairPanelVisitKey="split-A" />);
    const panel = () => view.container.querySelector('.task-pair-status-panel') as HTMLElement;
    expect(panel().classList.contains('is-collapsed')).toBe(true);
    fireEvent.click(panel().querySelector('.task-pair-status-toggle') as HTMLElement);
    expect([...panel().querySelectorAll('.task-pair-status-row-title')].map((el) => el.textContent)).toEqual(['Own task']);
    view.rerender(<ChatView events={events} loading={false} sessionId="main-brain" />);
    expect([...panel().querySelectorAll('.task-pair-status-row-title')].map((el) => el.textContent)).toEqual(['Own task', 'Other task']);
  });

  it('renders task-pair events as a full-width left-aligned card with role links', () => {
    const event = {
      ...ev('task_pair.event'),
      payload: {
        taskId: 'tsk_card_1234567890',
        title: 'A deliberately long task title that must wrap safely',
        writer: 'deck_brain',
        verb: 'REWORK',
        toStatus: 'rework',
        executor: 'deck_executor',
        executorLabel: 'Executor',
        auditor: 'deck_auditor',
        auditorLabel: 'Auditor',
        severityCounts: { P0: 1, P1: 0, P2: 2, P3: 0, P4: 0 },
        verdictJudgement: 'consistent',
      },
    } as unknown as TimelineEvent;
    const { container } = render(h(__ChatEventForTests as never, { event } as never));
    const card = container.querySelector('.task-pair-event-card') as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(card?.getAttribute('data-task-id')).toBe('tsk_card_1234567890');
    expect(card?.classList.contains('task-pair-chip--rework')).toBe(true);
    expect(card?.textContent).toContain('A deliberately long task title');
    expect(card?.querySelector('.task-pair-card-body')).toBeNull();
    fireEvent.click(card?.querySelector('.task-pair-card-toggle')!);
    expect(card?.textContent).toContain('taskPair.card_executor');
    expect(card?.textContent).toContain('taskPair.card_auditor');
  });

  it('projects a daemon task creation notice into one card and suppresses its raw text', () => {
    const notice = '[IM.codes task tsk_notice "Create a card"]\nNeeds your decision: a participant is waiting on input. Executor deck_exec, auditor deck_aud, status rework, round 1.\nWhy: verify the exact head.';
    const assistant = {
      ...ev('assistant.text'),
      eventId: 'notice-text',
      payload: { text: notice },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([assistant], true);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: 'assistant-block',
      taskPairNotification: expect.objectContaining({ taskId: 'tsk_notice', title: 'Create a card', toStatus: 'rework' }),
    });
    const { container } = render(<ChatView
      events={[assistant]}
      loading={false}
      ws={{} as never}
      workdir="/repo"
      sessionId="session-a"
    />);
    expect(container.querySelectorAll('.task-pair-event-card')).toHaveLength(1);
    expect(container.textContent).toContain('Create a card');
    expect(container.textContent).not.toContain('[IM.codes task tsk_notice');
  });

  it('透传 assistant notice 中的模型与 thinking 级别到任务卡 payload', () => {
    const assistant = {
      ...ev('assistant.text'),
      eventId: 'notice-model-thinking',
      payload: { text: '[IM.codes task tsk_model_notice "Model notice"]\nDISPATCH executor=deck_exec, auditor=deck_aud, executormodel=provider/executor, auditormodel=provider/auditor, executorthinking=high, auditorthinking=medium.' },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([assistant], true);
    expect(items[0].taskPairNotification).toMatchObject({
      executorModel: 'provider/executor',
      auditorModel: 'provider/auditor',
      executorThinking: 'high',
      auditorThinking: 'medium',
    });
  });

  it('keeps one structured card when the same task notice is also persisted as assistant text', () => {
    const taskId = 'tsk_duplicate';
    const assistant = {
      ...ev('assistant.text'),
      eventId: 'duplicate-text',
      payload: { text: `[IM.codes task ${taskId} "Duplicate"]\nPASS recorded for ${taskId}, status passed.` },
    } as unknown as TimelineEvent;
    const structured = {
      ...ev('task_pair.event'),
      eventId: 'duplicate-event',
      payload: { taskId, title: 'Duplicate', writer: 'daemon', verb: 'PASS', toStatus: 'passed', unusual: false },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([assistant, structured], true);
    expect(items.filter((item) => item.type === 'assistant-block')).toHaveLength(0);
    expect(items.filter((item) => item.type === 'event')).toHaveLength(1);
  });

  it('deduplicates replayed structured events by task lifecycle and keeps the latest payload', () => {
    const first = {
      ...ev('task_pair.event'),
      eventId: 'structured-replay-old',
      ts: 10,
      payload: { taskId: 'tsk_replay', title: 'Old title', verb: 'PASS', toStatus: 'passed' },
    } as unknown as TimelineEvent;
    const latest = {
      ...ev('task_pair.event'),
      eventId: 'structured-replay-latest',
      ts: 20,
      payload: { taskId: 'tsk_replay', title: 'Latest title', verb: 'PASS', toStatus: 'passed', auditor: 'deck_aud' },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([first, latest], true);
    const cards = items.filter((item) => item.type === 'event');
    expect(cards).toHaveLength(1);
    expect(cards[0].event?.eventId).toBe('structured-replay-latest');
    expect(cards[0].event?.payload.title).toBe('Latest title');
  });

  it('preserves separate lifecycle records while suppressing assistant duplicates', () => {
    const dispatch = {
      ...ev('assistant.text'),
      eventId: 'assistant-dispatch-first',
      ts: 10,
      payload: { text: '[IM.codes task tsk_lifecycle "Lifecycle"]\nDISPATCH status working.' },
    } as unknown as TimelineEvent;
    const separator = {
      ...ev('user.message'),
      eventId: 'separator',
      ts: 15,
      payload: { text: 'acknowledged' },
    } as unknown as TimelineEvent;
    const dispatchReplay = {
      ...ev('assistant.text'),
      eventId: 'assistant-dispatch-replay',
      ts: 20,
      payload: { text: '[IM.codes task tsk_lifecycle "Lifecycle"]\nDISPATCH status working. executor deck_exec.' },
    } as unknown as TimelineEvent;
    const pass = {
      ...ev('assistant.text'),
      eventId: 'assistant-pass',
      ts: 30,
      payload: { text: '[IM.codes task tsk_lifecycle "Lifecycle"]\nPASS status passed.' },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([dispatch, separator, dispatchReplay, pass], true);
    const cards = items.filter((item) => item.type === 'assistant-block' && item.taskPairNotification);
    expect(cards).toHaveLength(1);
    expect(cards[0].taskPairNotification?.toStatus).toBe('passed');
    expect(cards[0].taskPairMergedEvents?.map((entry) => entry.payload.toStatus)).toEqual(['working', 'passed']);
    expect(String(cards[0].taskPairMergedEvents?.[0]?.payload.noticeText ?? '')).toContain('executor deck_exec');
  });

  it('correlates verb-only assistant DISPATCH with structured working lifecycle', () => {
    const structured = {
      ...ev('task_pair.event'),
      eventId: 'structured-dispatch-working',
      ts: 20,
      payload: { taskId: 'tsk_cross_source', title: 'Cross source', verb: 'DISPATCH', toStatus: 'working' },
    } as unknown as TimelineEvent;
    const assistant = {
      ...ev('assistant.text'),
      eventId: 'assistant-dispatch-working',
      ts: 10,
      payload: { text: '[IM.codes task tsk_cross_source "Cross source"]\nDISPATCH executor=deck_exec.' },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([assistant, structured], true);
    expect(items.filter((item) => item.type === 'event')).toHaveLength(1);
    expect(items.filter((item) => item.type === 'assistant-block')).toHaveLength(0);
    expect(items[0]).toMatchObject({ type: 'event', event: { eventId: 'structured-dispatch-working' } });
  });

  it('does not merge structured records that have no task id', () => {
    const first = { ...ev('task_pair.event'), eventId: 'missing-id-1', payload: { title: 'Unknown one', toStatus: 'working' } } as unknown as TimelineEvent;
    const second = { ...ev('task_pair.event'), eventId: 'missing-id-2', payload: { title: 'Unknown two', toStatus: 'working' } } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([first, second], true);
    expect(items.filter((item) => item.type === 'event')).toHaveLength(2);
  });

  it('cards inline dispatched-from-queue notices and suppresses the raw protocol text', () => {
    const notice = '[IM.codes task tsk_queue_dispatch "Queue dispatch"] dispatched from the queue: executor=deck_exec, auditor=deck_aud, status=working.';
    const assistant = {
      ...ev('assistant.text'),
      eventId: 'queue-dispatch-text',
      payload: { text: notice },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([assistant], true);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: 'assistant-block',
      taskPairNotification: expect.objectContaining({
        taskId: 'tsk_queue_dispatch',
        title: 'Queue dispatch',
        verb: 'DISPATCH',
        toStatus: 'working',
        executor: 'deck_exec',
        auditor: 'deck_aud',
      }),
    });
    const { container } = render(<ChatView
      events={[assistant]}
      loading={false}
      ws={{} as never}
      workdir="/repo"
      sessionId="session-a"
    />);
    expect(container.querySelectorAll('.task-pair-event-card')).toHaveLength(1);
    expect(container.textContent).toContain('Queue dispatch');
    expect(container.textContent).not.toContain('dispatched from the queue');
  });

  it('cards daemon user-message dispatched-from-queue notices and suppresses the raw bubble', () => {
    const notice = '[IM.codes task tsk_queue_user "Queue user notice"] dispatched from the queue: executor deck_exec, auditor deck_aud.';
    const userNotice = {
      ...ev('user.message'),
      eventId: 'queue-dispatch-user-message',
      payload: { text: notice, automation: true, automationKind: TASK_PAIR_AUTOMATION_KIND },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([userNotice], true);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: 'assistant-block',
      taskPairNotification: expect.objectContaining({
        taskId: 'tsk_queue_user',
        title: 'Queue user notice',
        verb: 'DISPATCH',
        toStatus: 'working',
        executor: 'deck_exec',
        auditor: 'deck_aud',
      }),
    });
    const { container } = render(<ChatView events={[userNotice]} loading={false} ws={{} as never} workdir="/repo" sessionId="session-a" />);
    expect(container.querySelectorAll('.task-pair-event-card')).toHaveLength(1);
    expect(container.textContent).not.toContain('dispatched from the queue');
  });

  it('suppresses a duplicate daemon notice when the structured dispatch lifecycle is present', () => {
    const structured = {
      ...ev('task_pair.event'),
      eventId: 'queue-dispatch-structured',
      ts: 2,
      payload: { taskId: 'tsk_queue_dupe', title: 'Queue duplicate', verb: 'DISPATCH', toStatus: 'working' },
    } as unknown as TimelineEvent;
    const userNotice = {
      ...ev('user.message'),
      eventId: 'queue-dispatch-duplicate',
      ts: 1,
      payload: {
        text: '[IM.codes task tsk_queue_dupe "Queue duplicate"] dispatched from the queue: executor deck_exec, auditor deck_aud.',
        automation: true,
        automationKind: TASK_PAIR_AUTOMATION_KIND,
      },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([userNotice, structured], true);
    expect(items.filter((item) => item.type === 'event')).toHaveLength(1);
    expect(items.filter((item) => item.type === 'assistant-block')).toHaveLength(0);
    expect(items[0]).toMatchObject({ type: 'event', event: structured });
  });

  it('an auditor=none pair that is still running never shows a "passed" card: the delivered brief is a neutral notice', () => {
    const pair = {
      taskId: 'tsk_no_audit', title: 'Urgent fix', brain: 'deck_p_brain', executor: 'deck_sub_x', auditor: TASK_PAIR_NO_AUDITOR,
      status: 'working', round: 0, flags: [], flagSides: {}, blocking: ['P0'], brief: 'Fix it. Tests must PASS.\nMarkers:\n- PASS\n- DONE\nWorking\nstatus passed',
    };
    const dispatched = {
      ...ev('task_pair.event'), eventId: 'np-dispatch', ts: 1,
      payload: { taskId: 'tsk_no_audit', title: 'Urgent fix', verb: 'DISPATCH', toStatus: 'working', writer: 'deck_p_brain', role: 'brain', source: 'mcp', effect: 'created', unusual: false, auditor: TASK_PAIR_NO_AUDITOR },
    } as unknown as TimelineEvent;
    const brief = {
      ...ev('user.message'), eventId: 'np-brief', ts: 2,
      payload: { text: buildExecutorPairBrief(pair as never), automation: true, automationKind: TASK_PAIR_AUTOMATION_KIND },
    } as unknown as TimelineEvent;
    const tools = [1, 2, 3].map((n) => ({ ...ev('tool.call'), eventId: `np-tool-${n}`, ts: 2 + n, payload: { tool: 'Bash', input: { command: `echo ${n}` } } })) as unknown as TimelineEvent[];
    const items = __buildViewItemsForTests([dispatched, brief, ...tools], true);
    const cards = items.filter((item) => item.type === 'assistant-block' && item.taskPairNotification);
    expect(cards).toHaveLength(1);
    expect((cards[0] as { taskPairNotification: Record<string, unknown> }).taskPairNotification.toStatus).toBeUndefined();
    const { container } = render(<ChatView events={[dispatched, brief, ...tools]} loading={false} ws={{} as never} workdir="/repo" sessionId="session-a" />);
    const statuses = [...container.querySelectorAll('.task-pair-event-card')].map((card) => card.getAttribute('data-task-status'));
    expect(statuses).toEqual(['working', null]);
    expect(container.querySelector('.task-pair-chip--passed')).toBeNull();
    expect(container.querySelector('.status-passed')).toBeNull();
  });

  it('cards audited PASS summaries and keeps task metadata in the expandable payload', () => {
    const notice = '[IM.codes task tsk_audited_done "Two-line collapse"]\nAudited pair done: executor deck_exec. Auditor deck_aud verdict: PASS (p0=0 p1=0).\nWorktree: /repo/task.';
    const assistant = {
      ...ev('assistant.text'),
      eventId: 'audited-pass-text',
      payload: { text: notice },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([assistant], true);
    expect(items).toHaveLength(1);
    expect(items[0].taskPairNotification).toMatchObject({
      taskId: 'tsk_audited_done',
      title: 'Two-line collapse',
      verb: 'DONE',
      toStatus: 'done',
      executor: 'deck_exec',
      auditor: 'deck_aud',
    });
    const { container } = render(<ChatView
      events={[assistant]}
      loading={false}
      ws={{} as never}
      workdir="/repo"
      sessionId="session-a"
    />);
    const card = container.querySelector('.task-pair-event-card') as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(container.textContent).not.toContain('[IM.codes task tsk_audited_done');
    fireEvent.click(card?.querySelector('.task-pair-card-toggle')!);
    expect(card?.textContent).toContain('Audited pair done');
    expect(card?.querySelector('.task-pair-card-payload')?.textContent).toContain('tsk_audited_done');
  });

  it('cards a strict headerless audited summary when lifecycle and audit fields are present', () => {
    const assistant = {
      ...ev('assistant.text'),
      eventId: 'headerless-audited-pass',
      payload: { text: 'Audited pair done: tsk_headerless "Headerless audit"; executor deck_exec; auditor deck_aud; verdict PASS.' },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([assistant], true);
    expect(items).toHaveLength(1);
    expect(items[0].taskPairNotification).toMatchObject({
      taskId: 'tsk_headerless',
      title: 'Headerless audit',
      verb: 'DONE',
      toStatus: 'done',
    });
  });

  it('keeps a completed audited-pair summary as DONE when its verdict is PASS', () => {
    const assistant = {
      ...ev('assistant.text'),
      eventId: 'audited-done-pass-verdict',
      payload: { text: '[IM.codes task tsk_done_pass "Completed pair"]\nAudited pair done: executor deck_exec.\nAuditor deck_aud verdict: PASS (p0=0 p1=0).\nWorktree: /repo/task.' },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([assistant], true);
    expect(items).toHaveLength(1);
    expect(items[0].taskPairNotification).toMatchObject({
      taskId: 'tsk_done_pass',
      verb: 'DONE',
      toStatus: 'done',
    });
  });

  it.each([
    ['READY_FOR_AUDIT', 'in_audit'],
    ['DONE', 'done'],
    ['REWORK', 'rework'],
  ])('cards %s audit lifecycle summaries', (verb, status) => {
    const assistant = {
      ...ev('assistant.text'),
      eventId: `audit-${verb.toLowerCase()}`,
      payload: { text: `[IM.codes task tsk_audit_${verb.toLowerCase()} "Audit ${verb}"]\n${verb} status ${status}. executor deck_exec, auditor deck_aud.` },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([assistant], true);
    expect(items).toHaveLength(1);
    expect(items[0].taskPairNotification).toMatchObject({ verb, toStatus: status });
  });

  it('does not reinterpret an ordinary sentence mentioning an audit summary', () => {
    const assistant = {
      ...ev('assistant.text'),
      eventId: 'audit-prose',
      payload: { text: 'Audited pair tsk_demo is a historical note, not a lifecycle status.' },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([assistant], true);
    expect(items[0]).not.toHaveProperty('taskPairNotification');
  });

  it('keeps consecutive task notices as separate cards instead of dropping the first', () => {
    const first = {
      ...ev('assistant.text'),
      eventId: 'notice-first',
      ts: 1,
      payload: { text: '[IM.codes task tsk_first "First task"]\nDISPATCH status working.' },
    } as unknown as TimelineEvent;
    const second = {
      ...ev('assistant.text'),
      eventId: 'notice-second',
      ts: 2,
      payload: { text: '[IM.codes task tsk_second "Second task"]\nDISPATCH status working.' },
    } as unknown as TimelineEvent;

    const items = __buildViewItemsForTests([first, second], true);
    const cards = items.filter((item) => item.type === 'assistant-block');
    expect(cards).toHaveLength(2);
    expect(cards.map((item) => item.taskPairNotification?.taskId)).toEqual(['tsk_first', 'tsk_second']);
  });

  it('keeps incremental text for one notice in a single card', () => {
    const first = {
      ...ev('assistant.text'),
      eventId: 'notice-same-first',
      ts: 1,
      payload: { text: '[IM.codes task tsk_same "Same task"]\nQUEUE status queued.' },
    } as unknown as TimelineEvent;
    const second = {
      ...ev('assistant.text'),
      eventId: 'notice-same-second',
      ts: 2,
      payload: { text: '[IM.codes task tsk_same "Same task"]\nQUEUE status queued.\nWhy: waiting for a worker.' },
    } as unknown as TimelineEvent;

    const items = __buildViewItemsForTests([first, second], true);
    expect(items).toHaveLength(1);
    expect(items[0].taskPairNotification?.taskId).toBe('tsk_same');
    expect(items[0].text).toContain('waiting for a worker');
    expect(items[0].eventIds).toEqual(['notice-same-first', 'notice-same-second']);
  });

  it('converts strict protocol markers but leaves fenced examples and user prose untouched', () => {
    const marker = {
      ...ev('assistant.text'),
      eventId: 'dispatch-marker',
      payload: { text: '<!-- IMCODES_TASK DISPATCH tsk_marker title="Dispatch card" -->' },
    } as unknown as TimelineEvent;
    const fenced = {
      ...ev('assistant.text'),
      eventId: 'fenced-marker',
      payload: { text: '```\n[IM.codes task tsk_fake "Example"]\nstatus rework\n```' },
    } as unknown as TimelineEvent;
    const prose = {
      ...ev('user.message'),
      eventId: 'user-prose',
      payload: { text: 'Please discuss [IM.codes task tsk_prose "not a task"] in this sentence.' },
    } as unknown as TimelineEvent;
    const markerItems = __buildViewItemsForTests([marker], true);
    expect(markerItems[0]).toMatchObject({ taskPairNotification: expect.objectContaining({ taskId: 'tsk_marker', verb: 'DISPATCH' }) });
    const fencedItems = __buildViewItemsForTests([fenced], true);
    expect(fencedItems[0]).not.toHaveProperty('taskPairNotification');
    expect(fencedItems[0]).toMatchObject({ type: 'assistant-block' });
    const proseItems = __buildViewItemsForTests([prose], true);
    expect(proseItems[0]).toMatchObject({ type: 'event', event: prose });
  });

  it.each(ALL_CONTENT_TYPES.map((type) => [type]))(
    'classifies %s to match what the renderer actually draws',
    (type) => {
      // Ground truth, measured — not asserted from the same list under test.
      const direct = render(
        h(__ChatEventForTests as never, { event: ev(type as string) } as never),
      );
      const drawsSomething = type === 'assistant.text'
        ? true
        : (direct.container.innerHTML ?? '').trim().length > 0;
      cleanup();

      expect(
        isNeverRenderedTimelineEventType(type as string),
        `${type} draws ${drawsSomething ? 'something' : 'nothing'}, but is classified as `
          + `${isNeverRenderedTimelineEventType(type as string) ? 'never-rendered' : 'renderable'}`,
      ).toBe(!drawsSomething);
    },
  );

  it.each(ALL_CONTENT_TYPES.map((type) => [type]))(
    'a %s the cache calls guaranteed-visible really does survive the full pipeline',
    (type) => {
      // The full production path — isVisibleChatTimelineEvent -> buildViewItems
      // -> ChatEvent — not the renderer in isolation. `useTimeline` trusts
      // `isGuaranteedVisibleTimelineEvent` to decide whether a pane still needs
      // repairing, so anything it calls visible must actually reach the screen.
      const event = ev(type as string);
      if (!isGuaranteedVisibleTimelineEvent(event)) return;

      for (const showToolCalls of [true, false]) {
        expect(
          __buildViewItemsForTests([event], showToolCalls).length,
          `${type} is called guaranteed-visible but produced no ViewItem `
            + `(showToolCalls=${showToolCalls})`,
        ).toBeGreaterThan(0);
      }

      const { container } = renderOnly(type as string);
      expect(
        (container.textContent ?? '').includes('chat.no_events'),
        `${type} is called guaranteed-visible but the pane rendered the empty state`,
      ).toBe(false);
    },
  );

  it('excludes malformed quick_collab.vote payloads from visibility, view items, and rendering', () => {
    const malformedPayloads = [
      {},
      { vote: null },
      { vote: {} },
      { vote: { id: '' } },
      { vote: { id: '   ' } },
    ];
    for (const [idx, payload] of malformedPayloads.entries()) {
      expect(hasRenderableQuickCollabVotePayload(payload)).toBe(false);
      const event = {
        ...ev(QUICK_COLLAB_VOTE_TIMELINE_EVENT),
        eventId: `e-malformed-vote-${idx}`,
        payload,
      } as unknown as TimelineEvent;
      expect(isGuaranteedVisibleTimelineEvent(event)).toBe(false);
      expect(__buildViewItemsForTests([event], true)).toEqual([]);
      expect(__buildViewItemsForTests([event], false)).toEqual([]);
      const rendered = render(h(__ChatEventForTests as never, { event } as never));
      expect((rendered.container.innerHTML ?? '').trim()).toBe('');
      cleanup();
    }

    const validEvent = ev(QUICK_COLLAB_VOTE_TIMELINE_EVENT);
    expect(hasRenderableQuickCollabVotePayload(validEvent.payload)).toBe(true);
    expect(isGuaranteedVisibleTimelineEvent(validEvent)).toBe(true);
    expect(isGuaranteedVisibleTimelineEvent(ev(QUICK_COLLAB_VOTE_TIMELINE_EVENT, true))).toBe(false);
  });

  it.each(ALL_CONTENT_TYPES.map((type) => [type]))(
    'a hidden %s is never counted as visible content',
    (type) => {
      // Deleted messages are re-emitted with hidden:true and persisted, so they
      // really do appear at the top of restored windows.
      const hiddenEvent = ev(type as string, true);
      expect(
        isGuaranteedVisibleTimelineEvent(hiddenEvent),
        `a hidden ${type} was classified as visible content`,
      ).toBe(false);
      for (const showToolCalls of [true, false]) {
        expect(
          __buildViewItemsForTests([hiddenEvent], showToolCalls).length,
          `a hidden ${type} still produced a ViewItem (showToolCalls=${showToolCalls})`,
        ).toBe(0);
      }
    },
  );

  it.each([[''], ['   '], ['\n\n  \n']])(
    'a blank assistant.text (%j) is never counted as visible content',
    (blank) => {
      // Same payload-granularity class as `hidden`: the type is renderable, the
      // event is not.
      const blankEvent = {
        ...ev('assistant.text'),
        payload: { text: blank },
      } as unknown as TimelineEvent;

      expect(
        isGuaranteedVisibleTimelineEvent(blankEvent),
        'a blank assistant row was classified as visible content',
      ).toBe(false);
      for (const showToolCalls of [true, false]) {
        expect(
          __buildViewItemsForTests([blankEvent], showToolCalls).length,
          `a blank assistant row still produced a ViewItem (showToolCalls=${showToolCalls})`,
        ).toBe(0);
      }
    },
  );

  it('hides machine-only supervision markers while preserving the assistant message', () => {
    const event = {
      ...ev('assistant.text'),
      payload: {
        text: `仍在等待已委派任务。\n${SUPERVISION_EXECUTION_STATUS_MARKERS.WAITING}`,
      },
    } as unknown as TimelineEvent;
    const items = __buildViewItemsForTests([event], false);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: 'assistant-block', text: '仍在等待已委派任务。' });

    const markerOnly = {
      ...event,
      eventId: 'marker-only',
      payload: { text: SUPERVISION_EXECUTION_STATUS_MARKERS.NEEDS_INPUT },
    } as unknown as TimelineEvent;
    expect(__buildViewItemsForTests([markerOnly], false)).toEqual([
      expect.objectContaining({
        type: 'assistant-block',
        text: '',
        executionState: SUPERVISION_EXECUTION_STATES.NEEDS_INPUT,
      }),
    ]);
    expect(isGuaranteedVisibleTimelineEvent(markerOnly)).toBe(true);
  });

  it('keeps daemon execution parsing authoritative while the display projection hides only active markers', () => {
    for (const [marker, state] of [
      [SUPERVISION_EXECUTION_STATUS_MARKERS.WAITING, SUPERVISION_EXECUTION_STATES.WAITING],
      [SUPERVISION_EXECUTION_STATUS_MARKERS.NEEDS_INPUT, SUPERVISION_EXECUTION_STATES.NEEDS_INPUT],
    ] as const) {
      const raw = `Visible answer\n${marker}`;
      expect(parseSupervisionExecutionStateDetailsFromText(raw).state).toBe(state);
      expect(projectAssistantTextForDisplay(raw)).toEqual({ text: 'Visible answer', executionState: state });
      expect(projectAssistantTextForDisplay(marker)).toEqual({ text: '', executionState: state });
    }

    const ordinary = 'Ordinary assistant answer';
    expect(parseSupervisionExecutionStateDetailsFromText(ordinary).state).toBeNull();
    expect(projectAssistantTextForDisplay(ordinary)).toEqual({ text: ordinary, executionState: null });

    const examples = [
      `> ${SUPERVISION_EXECUTION_STATUS_MARKERS.WAITING}`,
      '```md',
      SUPERVISION_EXECUTION_STATUS_MARKERS.NEEDS_INPUT,
      '```',
    ].join('\n');
    expect(parseSupervisionExecutionStateDetailsFromText(examples).state).toBeNull();
    expect(projectAssistantTextForDisplay(examples)).toEqual({ text: examples, executionState: null });
  });

  it.each(ALL_CONTENT_TYPES.map((type) => [type]))(
    'never offers older history for a pane made only of %s unless it drew something',
    (type) => {
      const { container } = renderOnly(type as string);
      if (!loadOlderOffered(container)) return;
      expect(
        (container.textContent ?? '').includes('chat.no_events'),
        `${type} offered "load earlier" while rendering the empty-state placeholder`,
      ).toBe(false);
    },
  );

  it('mounts desktop expanded TaskPairStatusPanel directly in .chat-main and portals only collapsed strip to .chat-titlebar', () => {
    delete (window as any).__imcodesTaskPairSnapshot;
    localStorage.clear();
    const events = [
      { ...ev('task_pair.event'), eventId: 'tp-dock', payload: { taskId: 'tp-dock', title: 'Docked desktop task', toStatus: 'working', executor: 'exec-1' } },
    ] as TimelineEvent[];
    const view = render(<ChatView events={events} loading={false} sessionId="main-brain" serverId="srv-dock" />);
    const main = view.container.querySelector('.chat-main') as HTMLElement;
    const titlebar = view.container.querySelector('.chat-titlebar') as HTMLElement;
    const panel = view.container.querySelector('.task-pair-status-panel') as HTMLElement;

    expect(panel.classList.contains('is-desktop')).toBe(true);
    expect(panel.classList.contains('is-collapsed')).toBe(false);
    expect(panel.parentElement).toBe(main);
    expect(titlebar.querySelector('.task-pair-status-panel')).toBeNull();

    // Collapsing moves strip into .chat-titlebar flex flow; re-expanding restores direct .chat-main child
    fireEvent.click(panel.querySelector('.task-pair-status-toggle') as HTMLElement);
    const collapsed = view.container.querySelector('.task-pair-status-panel') as HTMLElement;
    expect(collapsed.classList.contains('is-collapsed')).toBe(true);
    expect(collapsed.parentElement).toBe(titlebar);

    fireEvent.click(collapsed.querySelector('.task-pair-status-toggle') as HTMLElement);
    const reExpanded = view.container.querySelector('.task-pair-status-panel') as HTMLElement;
    expect(reExpanded.classList.contains('is-collapsed')).toBe(false);
    expect(reExpanded.parentElement).toBe(main);
  });

  it('preserves READY_FOR_AUDIT and REWORK cards when followed by same-status PAUSE and RESUME scheduling projections', () => {
    const ready = {
      ...ev('task_pair.event'),
      eventId: 'ready-1',
      ts: 100,
      payload: { taskId: 'tsk_sched_keep', title: 'Keep lifecycle', verb: 'READY_FOR_AUDIT', toStatus: 'in_audit' },
    } as unknown as TimelineEvent;
    const pauseAudit = {
      ...ev('task_pair.event'),
      eventId: 'pause:tsk_sched_keep:1',
      ts: 200,
      payload: { taskId: 'tsk_sched_keep', title: 'Keep lifecycle', verb: 'PAUSE', fromStatus: 'in_audit', toStatus: 'in_audit', effect: 'scheduled' },
    } as unknown as TimelineEvent;
    const resumeAudit = {
      ...ev('task_pair.event'),
      eventId: 'resume:tsk_sched_keep:2',
      ts: 300,
      payload: { taskId: 'tsk_sched_keep', title: 'Keep lifecycle', verb: 'RESUME', fromStatus: 'in_audit', toStatus: 'in_audit', effect: 'recorded' },
    } as unknown as TimelineEvent;
    const rework = {
      ...ev('task_pair.event'),
      eventId: 'rework-1',
      ts: 400,
      payload: { taskId: 'tsk_sched_keep', title: 'Keep lifecycle', verb: 'REWORK', toStatus: 'rework' },
    } as unknown as TimelineEvent;
    const pauseRework = {
      ...ev('task_pair.event'),
      eventId: 'pause:tsk_sched_keep:3',
      ts: 500,
      payload: { taskId: 'tsk_sched_keep', title: 'Keep lifecycle', verb: 'PAUSE', fromStatus: 'rework', toStatus: 'rework', effect: 'scheduled' },
    } as unknown as TimelineEvent;
    const resumeRework = {
      ...ev('task_pair.event'),
      eventId: 'resume:tsk_sched_keep:4',
      ts: 600,
      payload: { taskId: 'tsk_sched_keep', title: 'Keep lifecycle', verb: 'RESUME', fromStatus: 'rework', toStatus: 'rework', effect: 'recorded' },
    } as unknown as TimelineEvent;

    const items = __buildViewItemsForTests([ready, pauseAudit, resumeAudit, rework, pauseRework, resumeRework], true);
    const mergedCards = items.filter((item): item is Extract<typeof item, { type: 'event' }> => item.type === 'event');
    expect(mergedCards).toHaveLength(1);
    expect(mergedCards[0].event.eventId).toBe('resume:tsk_sched_keep:4');
    const mergedHistoryIds = (mergedCards[0].taskPairMergedEvents ?? []).map((entry) => entry.eventId);
    expect(mergedHistoryIds).toContain('ready-1');
    expect(mergedHistoryIds).toContain('rework-1');
    expect(mergedHistoryIds).toEqual([
      'ready-1',
      'pause:tsk_sched_keep:1',
      'resume:tsk_sched_keep:2',
      'rework-1',
      'pause:tsk_sched_keep:3',
      'resume:tsk_sched_keep:4',
    ]);
  });

  it('merges same-taskId structured transitions into one Two-Row card at latest state while isolating different/aggregate/missing tasks', () => {
    const sharedTitle = 'Shared implementation title';
    const events: TimelineEvent[] = [
      { ...ev('task_pair.event'), eventId: 'a-1', ts: 100, payload: { taskId: 'tsk_alpha', title: sharedTitle, verb: 'QUEUE', toStatus: 'queued', writer: 'daemon' } },
      { ...ev('user.message'), eventId: 'u-1', ts: 150, payload: { text: 'Between updates' } },
      { ...ev('task_pair.event'), eventId: 'a-2', ts: 200, payload: { taskId: 'tsk_alpha', title: sharedTitle, verb: 'STARTED', toStatus: 'working', writer: 'deck_exec' } },
      { ...ev('task_pair.event'), eventId: 'b-1', ts: 250, payload: { taskId: 'tsk_beta', title: sharedTitle, verb: 'WORKING', toStatus: 'working', writer: 'deck_exec_b' } },
      { ...ev('task_pair.event'), eventId: 'a-3', ts: 300, payload: { taskId: 'tsk_alpha', title: sharedTitle, verb: 'READY_FOR_AUDIT', toStatus: 'in_audit', writer: 'deck_exec' } },
      { ...ev('task_pair.event'), eventId: 'a-4', ts: 400, payload: { taskId: 'tsk_alpha', title: sharedTitle, verb: 'REWORK', toStatus: 'rework', writer: 'deck_aud', noticeText: 'Fix boundary race' } },
      { ...ev('task_pair.event'), eventId: 'a-5', ts: 500, payload: { taskId: 'tsk_alpha', title: sharedTitle, verb: 'WORKING', toStatus: 'working', writer: 'deck_exec' } },
      { ...ev('task_pair.event'), eventId: 'agg-1', ts: 600, payload: { taskId: '__task_pair_digest__', aggregate: true, verb: 'NOTICE', writer: 'daemon', noticeText: 'Digest line' } },
      { ...ev('task_pair.event'), eventId: 'no-id-1', ts: 700, payload: { title: sharedTitle, verb: 'WORKING', toStatus: 'working' } },
      { ...ev('task_pair.event'), eventId: 'no-id-2', ts: 710, payload: { title: sharedTitle, verb: 'WORKING', toStatus: 'working' } },
    ] as unknown as TimelineEvent[];

    const items = __buildViewItemsForTests(events, true);
    const alphaItems = items.filter((item) => item.event?.payload.taskId === 'tsk_alpha');
    expect(alphaItems).toHaveLength(1);
    expect(alphaItems[0].event?.eventId).toBe('a-5');
    expect(alphaItems[0].taskPairMergedEvents).toHaveLength(5);
    expect(items.filter((item) => item.event?.payload.taskId === 'tsk_beta')).toHaveLength(1);
    expect(items.filter((item) => item.event?.payload.aggregate === true)).toHaveLength(1);
    expect(items.filter((item) => !item.event?.payload.taskId && item.event?.type === 'task_pair.event')).toHaveLength(2);

    const view = render(<ChatView events={events} loading={false} ws={{} as never} workdir="/repo" sessionId="session-a" />);
    const cards = [...view.container.querySelectorAll('.task-pair-event-card')];
    expect(cards).toHaveLength(5);

    const alphaCard = view.container.querySelector('.task-pair-event-card[data-task-id="tsk_alpha"]') as HTMLElement;
    const betaCard = view.container.querySelector('.task-pair-event-card[data-task-id="tsk_beta"]') as HTMLElement;
    const aggCard = view.container.querySelector('.task-pair-event-card[data-task-id="__task_pair_digest__"]') as HTMLElement;
    expect(alphaCard.getAttribute('data-task-status')).toBe('working');
    expect(alphaCard.getAttribute('data-merged-count')).toBe('5');
    expect(alphaCard.querySelector('.task-pair-card-merge-badge')).toBeNull();
    expect(alphaCard.querySelector('.task-pair-card-rework-badge')?.textContent).toBe('R1');
    expect(alphaCard.querySelector('.task-pair-card-rework-badge')?.classList.contains('is-reworked')).toBe(true);
    expect(alphaCard.querySelector('.task-pair-card-progression')?.getAttribute('data-progression-count')).toBe('5');
    expect(betaCard.querySelector('.task-pair-card-merge-badge')).toBeNull();
    expect(betaCard.querySelector('.task-pair-card-rework-badge')?.textContent).toBe('R0');
    expect(betaCard.querySelector('.task-pair-card-rework-badge')?.classList.contains('is-reworked')).toBe(false);
    expect(aggCard.querySelector('.task-pair-card-rework-badge')).toBeNull();

    // Expand merged history on tap/click and collapse on second tap/click
    fireEvent.click(alphaCard.querySelector('.task-pair-card-toggle')!);
    expect(alphaCard.classList.contains('is-expanded')).toBe(true);
    expect(alphaCard.querySelectorAll('.task-pair-card-history-item')).toHaveLength(5);
    expect(alphaCard.textContent).toContain('Fix boundary race');
    fireEvent.click(alphaCard.querySelector('.task-pair-card-toggle')!);
    expect(alphaCard.classList.contains('is-expanded')).toBe(false);
    expect(alphaCard.querySelector('.task-pair-card-history')).toBeNull();
  });

  it('keeps distinct same-status actions, preserves late text-only revisits after rework, deduplicates true cross-source echoes, and preserves component identity across source replacement', () => {
    const t0 = Date.UTC(2026, 0, 2, 10, 0, 0);
    const title = 'Reconciled lifecycle title';
    const updatedTitle = 'Reconciled lifecycle revisited';
    const events: TimelineEvent[] = [
      { ...ev('task_pair.event'), eventId: 'e-dispatch', ts: t0, payload: { taskId: 'tsk_rec', title, verb: 'DISPATCH', toStatus: 'working', writer: 'daemon' } },
      { ...ev('assistant.text'), eventId: 'e-dispatch-echo', ts: t0 + 5_000, payload: { text: `[IM.codes task tsk_rec "${title}"]\nDISPATCH executor=deck_exec.` } },
      { ...ev('task_pair.event'), eventId: 'e-started', ts: t0 + 10_000, payload: { taskId: 'tsk_rec', title, verb: 'STARTED', toStatus: 'working', writer: 'deck_exec' } },
      { ...ev('task_pair.event'), eventId: 'e-audit', ts: t0 + 20_000, payload: { taskId: 'tsk_rec', title, verb: 'READY_FOR_AUDIT', toStatus: 'in_audit', writer: 'deck_exec' } },
      { ...ev('assistant.text'), eventId: 'e-rework-echo', ts: t0 + 29_000, payload: { text: `[IM.codes task tsk_rec "${title}"]\nREWORK round=1` } },
      { ...ev('task_pair.event'), eventId: 'e-rework', ts: t0 + 30_000, payload: { taskId: 'tsk_rec', title, verb: 'REWORK', toStatus: 'rework', round: 1, writer: 'deck_aud', noticeText: 'Fix race' } },
      { ...ev('assistant.text'), eventId: 'e-late-revisit', ts: t0 + 90_000, payload: { text: `[IM.codes task tsk_rec "${updatedTitle}"]\nWORKING status=working` } },
      { ...ev('task_pair.event'), eventId: 'e-isolated', ts: t0 + 95_000, payload: { taskId: 'tsk_other', title: updatedTitle, verb: 'WORKING', toStatus: 'working', writer: 'deck_other' } },
    ] as unknown as TimelineEvent[];

    const items = __buildViewItemsForTests(events, true);
    const recItem = items.find((item) => item.event?.payload.taskId === 'tsk_rec' || item.taskPairNotification?.taskId === 'tsk_rec');
    expect(recItem?.taskPairMergedEvents?.map((entry) => entry.payload.verb)).toEqual([
      'DISPATCH',
      'STARTED',
      'READY_FOR_AUDIT',
      'REWORK',
      'WORKING',
    ]);

    const view = render(<ChatView events={events} loading={false} ws={{} as never} workdir="/repo" sessionId="session-a" />);
    const cards = [...view.container.querySelectorAll('.task-pair-event-card')];
    expect(cards).toHaveLength(2);

    const recCard = view.container.querySelector('.task-pair-event-card[data-task-id="tsk_rec"]') as HTMLElement;
    const otherCard = view.container.querySelector('.task-pair-event-card[data-task-id="tsk_other"]') as HTMLElement;
    expect(recCard.getAttribute('data-task-status')).toBe('working');
    expect(recCard.getAttribute('data-merged-count')).toBe('5');
    expect(recCard.querySelector('.task-pair-card-merge-badge')).toBeNull();
    expect(recCard.querySelector('.task-pair-card-rework-badge')?.textContent).toBe('R1');
    expect(recCard.querySelector('.task-pair-card-rework-badge')?.classList.contains('is-reworked')).toBe(true);
    expect(recCard.querySelector('.task-pair-card-progression')?.getAttribute('data-progression-count')).toBe('4');
    expect(recCard.querySelector('.task-pair-chip-task strong')?.textContent).toBe(updatedTitle);
    expect(otherCard.querySelector('.task-pair-card-merge-badge')).toBeNull();
    expect(otherCard.querySelector('.task-pair-card-rework-badge')?.textContent).toBe('R0');

    fireEvent.click(recCard.querySelector('.task-pair-card-toggle')!);
    const historyStatuses = [...recCard.querySelectorAll('.task-pair-card-history-status')].map((el) => el.textContent);
    expect(historyStatuses).toEqual([
      'taskPair.status.working',
      'taskPair.status.working',
      'taskPair.status.in_audit',
      'taskPair.status.rework',
      'taskPair.status.working',
    ]);
    const historyActors = [...recCard.querySelectorAll('.task-pair-card-history-actor')].map((el) => el.textContent);
    expect(historyActors).toHaveLength(5);

    // Stable component identity when source representation changes (assistant-block -> structured task_pair.event)
    const textOnlyDispatch = [
      { ...ev('assistant.text'), eventId: 'id-text', ts: t0, payload: { text: '[IM.codes task tsk_identity "Identity task"]\nDISPATCH executor=deck_exec.' } },
    ] as unknown as TimelineEvent[];
    const idView = render(<ChatView events={textOnlyDispatch} loading={false} ws={{} as never} workdir="/repo" sessionId="session-a" />);
    const initialNode = idView.container.querySelector('.task-pair-event-card[data-task-id="tsk_identity"]') as HTMLElement;
    fireEvent.click(initialNode.querySelector('.task-pair-card-toggle')!);
    expect(initialNode.classList.contains('is-expanded')).toBe(true);

    idView.rerender(<ChatView
      events={[
        ...textOnlyDispatch,
        { ...ev('task_pair.event'), eventId: 'id-structured', ts: t0 + 1_000, payload: { taskId: 'tsk_identity', title: 'Identity task', verb: 'DISPATCH', toStatus: 'working', executor: 'deck_exec' } },
      ] as unknown as TimelineEvent[]}
      loading={false}
      ws={{} as never}
      workdir="/repo"
      sessionId="session-a"
    />);
    const updatedNode = idView.container.querySelector('.task-pair-event-card[data-task-id="tsk_identity"]') as HTMLElement;
    expect(updatedNode).toBe(initialNode);
    expect(updatedNode.classList.contains('is-expanded')).toBe(true);
    expect(updatedNode.querySelector('.task-pair-card-merge-badge')).toBeNull();
    expect(updatedNode.querySelector('.task-pair-card-rework-badge')?.textContent).toBe('R0');

    // Text-only REWORK notification renders R1, preserves R1 across subsequent text WORKING,
    // and ignores same-round text echo when a structured verdict_held event rejects it (R0).
    const textOnlyReworkView = render(
      <ChatView
        events={[
          { ...ev('assistant.text'), eventId: 'tx-rw-1', ts: t0, payload: { text: '[IM.codes task tsk_txt "Text rework"]\nREWORK round=1' } },
        ] as unknown as TimelineEvent[]}
        loading={false}
        ws={{} as never}
        workdir="/repo"
        sessionId="session-a"
      />,
    );
    const txtCard = textOnlyReworkView.container.querySelector('.task-pair-event-card[data-task-id="tsk_txt"]') as HTMLElement;
    expect(txtCard.querySelector('.task-pair-card-rework-badge')?.textContent).toBe('R1');
    expect(txtCard.querySelector('.task-pair-card-rework-badge')?.classList.contains('is-reworked')).toBe(true);

    textOnlyReworkView.rerender(
      <ChatView
        events={[
          { ...ev('assistant.text'), eventId: 'tx-rw-1', ts: t0, payload: { text: '[IM.codes task tsk_txt "Text rework"]\nREWORK round=1' } },
          { ...ev('assistant.text'), eventId: 'tx-wk-2', ts: t0 + 5_000, payload: { text: '[IM.codes task tsk_txt "Text rework"]\nWORKING status=working' } },
          { ...ev('assistant.text'), eventId: 'tx-held-echo', ts: t0 + 10_000, payload: { text: '[IM.codes task tsk_held_mix "Held mix"]\nREWORK round=1' } },
          { ...ev('task_pair.event'), eventId: 'st-held-mix', ts: t0 + 11_000, payload: { taskId: 'tsk_held_mix', title: 'Held mix', verb: 'REWORK', effect: 'verdict_held', verdictJudgement: 'missing_severity', toStatus: 'in_audit', round: 1 } },
        ] as unknown as TimelineEvent[]}
        loading={false}
        ws={{} as never}
        workdir="/repo"
        sessionId="session-a"
      />,
    );
    expect(textOnlyReworkView.container.querySelector('.task-pair-event-card[data-task-id="tsk_txt"] .task-pair-card-rework-badge')?.textContent).toBe('R1');
    const heldMixBadge = textOnlyReworkView.container.querySelector('.task-pair-event-card[data-task-id="tsk_held_mix"] .task-pair-card-rework-badge');
    expect(heldMixBadge?.textContent).toBe('R0');
    expect(heldMixBadge?.classList.contains('is-reworked')).toBe(false);

    // Truncated deliveryRound=2 timeline window in ChatView: text REWORK round=2 + structured verdict_held round=2 deliveryRound=2 -> R0
    const d2View = render(
      <ChatView
        events={[
          { ...ev('assistant.text'), eventId: 'tx-d2-held', ts: t0, payload: { text: '[IM.codes task tsk_d2_held "D2 held"]\nREWORK round=2' } },
          { ...ev('task_pair.event'), eventId: 'st-d2-held', ts: t0 + 1_000, payload: { taskId: 'tsk_d2_held', title: 'D2 held', verb: 'REWORK', effect: 'verdict_held', verdictJudgement: 'missing_severity', toStatus: 'in_audit', round: 2, deliveryRound: 2 } },
        ] as unknown as TimelineEvent[]}
        loading={false}
        ws={{} as never}
        workdir="/repo"
        sessionId="session-a"
      />,
    );
    const d2Badge = d2View.container.querySelector('.task-pair-event-card[data-task-id="tsk_d2_held"] .task-pair-card-rework-badge');
    expect(d2Badge?.textContent).toBe('R0');
    expect(d2Badge?.classList.contains('is-reworked')).toBe(false);
  });

  it('keeps interleaved replay winners and scheduling boundaries (WORKING->PAUSE->RESUME->WORKING) strictly chronological with newest primary event and distinct action notes', () => {
    // 1. Interleaved same-status replay: DISPATCH t=100, STARTED t=200, replay DISPATCH t=300
    const replayEvents: TimelineEvent[] = [
      { ...ev('task_pair.event'), eventId: 'ir-1', ts: 100, payload: { taskId: 'tsk_interleaved', title: 'Initial title', verb: 'DISPATCH', toStatus: 'working', writer: 'daemon' } },
      { ...ev('task_pair.event'), eventId: 'ir-2', ts: 200, payload: { taskId: 'tsk_interleaved', title: 'Initial title', verb: 'STARTED', toStatus: 'working', writer: 'deck_exec' } },
      { ...ev('task_pair.event'), eventId: 'ir-3', ts: 300, payload: { taskId: 'tsk_interleaved', title: 'Replayed latest title', verb: 'DISPATCH', toStatus: 'working', writer: 'daemon' } },
    ] as unknown as TimelineEvent[];
    const replayItems = __buildViewItemsForTests(replayEvents, true);
    expect(replayItems).toHaveLength(1);
    expect(replayItems[0].key).toBe('task-pair:tsk_interleaved');
    expect(replayItems[0].event?.eventId).toBe('ir-3');
    expect(replayItems[0].event?.ts).toBe(300);
    expect(replayItems[0].event?.payload.title).toBe('Replayed latest title');
    expect(replayItems[0].taskPairMergedEvents?.map((e) => [e.ts, e.payload.verb])).toEqual([
      [200, 'STARTED'],
      [300, 'DISPATCH'],
    ]);

    // 2. Scheduling occurrence boundary: WORKING -> PAUSE -> RESUME -> WORKING retains all 4 occurrences monotonically
    const schedEvents: TimelineEvent[] = [
      { ...ev('task_pair.event'), eventId: 'sc-1', ts: 100, payload: { taskId: 'tsk_sched_boundary', title: 'Before pause', verb: 'WORKING', toStatus: 'working', writer: 'deck_exec' } },
      { ...ev('task_pair.event'), eventId: 'sc-2', ts: 200, payload: { taskId: 'tsk_sched_boundary', title: 'Paused', verb: 'PAUSE', fromStatus: 'working', toStatus: 'working', writer: 'daemon' } },
      { ...ev('task_pair.event'), eventId: 'sc-3', ts: 250, payload: { taskId: 'tsk_sched_boundary', title: 'Resumed', verb: 'RESUME', fromStatus: 'working', toStatus: 'working', writer: 'daemon' } },
      { ...ev('task_pair.event'), eventId: 'sc-4', ts: 300, payload: { taskId: 'tsk_sched_boundary', title: 'Resumed working latest', verb: 'WORKING', toStatus: 'working', writer: 'deck_exec' } },
    ] as unknown as TimelineEvent[];
    const schedItems = __buildViewItemsForTests(schedEvents, true);
    expect(schedItems).toHaveLength(1);
    expect(schedItems[0].key).toBe('task-pair:tsk_sched_boundary');
    expect(schedItems[0].event?.eventId).toBe('sc-4');
    expect(schedItems[0].event?.ts).toBe(300);
    expect(schedItems[0].event?.payload.title).toBe('Resumed working latest');
    expect(schedItems[0].taskPairMergedEvents?.map((e) => [e.ts, e.payload.verb])).toEqual([
      [100, 'WORKING'],
      [200, 'PAUSE'],
      [250, 'RESUME'],
      [300, 'WORKING'],
    ]);

    // 3. Distinct same-verb/writer notes inside one run remain separate chronological history entries
    const noteEvents: TimelineEvent[] = [
      { ...ev('task_pair.event'), eventId: 'nt-1', ts: 100, payload: { taskId: 'tsk_notes', title: 'Notes', verb: 'WORKING', toStatus: 'working', writer: 'deck_exec', noticeText: 'Completed step 1' } },
      { ...ev('task_pair.event'), eventId: 'nt-2', ts: 200, payload: { taskId: 'tsk_notes', title: 'Notes', verb: 'WORKING', toStatus: 'working', writer: 'deck_exec', noticeText: 'Completed step 2' } },
    ] as unknown as TimelineEvent[];
    const noteItems = __buildViewItemsForTests(noteEvents, true);
    expect(noteItems).toHaveLength(1);
    expect(noteItems[0].taskPairMergedEvents?.map((e) => [e.ts, e.payload.noticeText])).toEqual([
      [100, 'Completed step 1'],
      [200, 'Completed step 2'],
    ]);
  });
});
