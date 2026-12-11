import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
  GLOBAL_TASK_TERMINAL_WINDOW_MS,
} from '../../../shared/global-task-mode.js';
import { TASK_PAIR_NO_AUDITOR, type TaskPairState } from '../../../shared/task-pair.js';
import {
  buildGlobalTaskFleetSnapshotPayload,
  createGlobalTaskFleetSnapshotScheduler,
  isActiveTaskPairProgressEvent,
} from '../../../src/daemon/task-pairs/fleet-snapshot.js';
import { setTaskPairStoreForTests, TaskPairStore } from '../../../src/daemon/task-pairs/store.js';
import { timelineEmitter } from '../../../src/daemon/timeline-emitter.js';
import { removeSession, upsertSession, type SessionRecord } from '../../../src/store/session-store.js';

function makePairState(overrides: Partial<TaskPairState> & { taskId: string }): TaskPairState {
  return {
    brain: 'deck_proj_brain',
    executor: 'deck_sub_exec',
    auditor: 'deck_sub_aud',
    title: 'Sample task',
    status: 'working',
    flags: [],
    flagSides: {},
    round: 1,
    blocking: ['P0'],
    previousAuditors: [],
    capCounts: {},
    capRound: 0,
    brief: '- [x][x] Item 1\n- [x][ ] Item 2\n- [ ][ ] Item 3',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe('buildGlobalTaskFleetSnapshotPayload', () => {
  let store: TaskPairStore;

  beforeEach(() => {
    store = new TaskPairStore(':memory:');
    setTaskPairStoreForTests(store);
    upsertSession({
      name: 'deck_sub_exec',
      projectName: 'proj',
      role: 'w1',
      agentType: 'claude-code',
      projectDir: '/tmp/proj',
      state: 'idle',
      label: 'Exec One',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    } as SessionRecord);
    upsertSession({
      name: 'deck_sub_aud',
      projectName: 'proj',
      role: 'w2',
      agentType: 'codex',
      projectDir: '/tmp/proj',
      state: 'idle',
      label: 'Aud One',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    } as SessionRecord);
  });

  afterEach(() => {
    removeSession('deck_sub_exec');
    removeSession('deck_sub_aud');
    store.close();
  });

  it('includes all active pairs (even >2d old) and recent <=2d terminal pairs up to 50 with checklist counts and labels', () => {
    expect(GLOBAL_TASK_TERMINAL_WINDOW_MS).toBe(2 * 24 * 60 * 60 * 1000);
    const now = 1_000_000_000;
    store.savePair('proj', makePairState({
      taskId: 'tsk_active',
      status: 'in_audit',
      startedAt: now - 45_000,
      updatedAt: now - 5_000,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_queued',
      status: 'queued',
      updatedAt: now - 10_000,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_old_active',
      status: 'paused',
      updatedAt: now - GLOBAL_TASK_TERMINAL_WINDOW_MS * 3,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_recent_done',
      status: 'done',
      startedAt: now - 180_000,
      updatedAt: now - 60_000,
      workspace: {
        kind: 'worktree',
        path: '/tmp/wt',
        createdAt: now - 180_000,
        status: 'ended',
        endedAt: now - 62_000,
      },
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_boundary_done',
      status: 'cancelled',
      updatedAt: now - GLOBAL_TASK_TERMINAL_WINDOW_MS,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_old_done',
      status: 'done',
      updatedAt: now - GLOBAL_TASK_TERMINAL_WINDOW_MS - 1,
    }));

    const frame = buildGlobalTaskFleetSnapshotPayload(now);
    expect(frame.type).toBe(GLOBAL_TASK_FLEET_SNAPSHOT_MSG);
    expect(frame.pairs.map((p) => p.taskId)).toEqual([
      'tsk_active',
      'tsk_queued',
      'tsk_old_active',
      'tsk_recent_done',
      'tsk_boundary_done',
    ]);

    const active = frame.pairs[0]!;
    expect(active.checklist).toEqual({ total: 3, implemented: 2, audited: 1 });
    expect(active.executorLabel).toBe('Exec One');
    expect(active.auditorLabel).toBe('Aud One');
    expect(active.projectName).toBe('proj');
    expect(active.startedAt).toBe(now - 45_000);
    expect(active.endedAt).toBeUndefined();

    const queued = frame.pairs[1]!;
    expect(queued.startedAt).toBeUndefined();
    expect(queued.endedAt).toBeUndefined();

    const done = frame.pairs[3]!;
    expect(done.startedAt).toBe(now - 180_000);
    expect(done.endedAt).toBe(now - 62_000);

    const cancelledNoWorkspace = frame.pairs[4]!;
    expect(cancelledNoWorkspace.endedAt).toBe(now - GLOBAL_TASK_TERMINAL_WINDOW_MS);
  });

  it('filters internal session IDs from labels and falls back to W<n> for unlabeled named workers', () => {
    upsertSession({
      name: 'deck_proj_w1',
      projectName: 'proj',
      role: 'w1',
      agentType: 'claude-code',
      projectDir: '/tmp/proj',
      state: 'idle',
      label: 'deck_proj_w1',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    } as SessionRecord);
    upsertSession({
      name: 'deck_sub_pair_auto_6ac6fe82aa0aecfc',
      projectName: 'proj',
      role: 'sub',
      agentType: 'codex-sdk',
      projectDir: '/tmp/proj',
      state: 'idle',
      label: 'deck_sub_pair_auto_6ac6fe82aa0aecfc',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    } as SessionRecord);

    try {
      store.savePair('proj', makePairState({
        taskId: 'tsk_labels',
        executor: 'deck_proj_w1',
        auditor: 'deck_sub_pair_auto_6ac6fe82aa0aecfc',
        updatedAt: 5_000,
      }));
      const frame = buildGlobalTaskFleetSnapshotPayload(10_000);
      const row = frame.pairs.find((p) => p.taskId === 'tsk_labels');
      expect(row?.executorLabel).toBe('W1');
      expect(row?.auditorLabel).toBeUndefined();
    } finally {
      removeSession('deck_proj_w1');
      removeSession('deck_sub_pair_auto_6ac6fe82aa0aecfc');
    }
  });

  it('propagates executorModel and auditorModel from session records and pair fallback while omitting auditorModel for __none__', () => {
    upsertSession({
      name: 'deck_sub_m_exec',
      projectName: 'proj',
      role: 'sub',
      agentType: 'claude-code',
      projectDir: '/tmp/proj',
      state: 'running',
      label: 'Exec M',
      modelDisplay: 'claude-opus-4-6-high',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    } as SessionRecord);
    upsertSession({
      name: 'deck_sub_m_aud',
      projectName: 'proj',
      role: 'sub',
      agentType: 'codex-sdk',
      projectDir: '/tmp/proj',
      state: 'idle',
      label: 'Aud M',
      requestedModel: 'gpt-6.2-sol',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    } as SessionRecord);

    try {
      store.savePair('proj', makePairState({
        taskId: 'tsk_models_live',
        executor: 'deck_sub_m_exec',
        auditor: 'deck_sub_m_aud',
        updatedAt: 6_000,
      }));
      store.savePair('proj', makePairState({
        taskId: 'tsk_models_none_auditor',
        executor: 'deck_sub_missing_exec',
        executorModel: 'sonnet',
        auditor: TASK_PAIR_NO_AUDITOR,
        auditorModel: TASK_PAIR_NO_AUDITOR,
        updatedAt: 6_000,
      }));

      const frame = buildGlobalTaskFleetSnapshotPayload(10_000);
      const live = frame.pairs.find((p) => p.taskId === 'tsk_models_live');
      expect(live?.executorModel).toBe('claude-opus-4-6-high');
      expect(live?.auditorModel).toBe('gpt-6.2-sol');

      const noAud = frame.pairs.find((p) => p.taskId === 'tsk_models_none_auditor');
      expect(noAud?.executorModel).toBe('sonnet');
      expect(noAud?.auditorModel).toBeUndefined();
    } finally {
      removeSession('deck_sub_m_exec');
      removeSession('deck_sub_m_aud');
    }
  });

  it('emits compact lastAudit summary for fleet snapshot cards and keeps blockedNote priority', () => {
    store.savePair('proj', makePairState({
      taskId: 'tsk_rework_card',
      status: 'rework',
      round: 4,
      blocking: ['P0'],
      lastVerdict: {
        verb: 'REWORK',
        counts: { P0: 2, P1: 1, P2: 0, P3: 0, P4: 0 },
        judgement: 'consistent',
        round: 4,
        fullNoticeText: [
          'Summary: Two blocking regressions found.',
          '- [P0] Missing validation guard on empty payload',
          '- [P0] Broken retry backoff',
          '- [P1] Minor label alignment',
        ].join('\n'),
        noticeText: 'Summary: Two blocking regressions found.',
      },
      updatedAt: 9_000,
    }));

    store.savePair('proj', makePairState({
      taskId: 'tsk_blocked_with_audit',
      status: 'awaiting_brain_decision',
      flags: ['blocked'],
      round: 2,
      blockedNote: 'SSH target unreachable on port 2222',
      lastVerdict: {
        verb: 'REWORK',
        counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
        judgement: 'consistent',
        round: 2,
        noticeText: '- [P0] Previous round defect',
      },
      updatedAt: 9_500,
    }));

    const frame = buildGlobalTaskFleetSnapshotPayload(10_000);
    const reworkPair = frame.pairs.find((p) => p.taskId === 'tsk_rework_card');
    expect(reworkPair?.lastAudit).toEqual({
      verb: 'REWORK',
      round: 4,
      counts: { p0: 2, p1: 1, p2: 0, p3: 0, p4: 0 },
      blocking: ['P0'],
      blockingCount: 2,
      findingsCount: 3,
      summary: 'Two blocking regressions found.',
    });
    expect(reworkPair?.liveSummary).toBe('Two blocking regressions found.');

    const blockedPair = frame.pairs.find((p) => p.taskId === 'tsk_blocked_with_audit');
    expect(blockedPair?.liveSummary).toBe('SSH target unreachable on port 2222');
    expect(blockedPair?.lastAudit?.blockingCount).toBe(1);
  });

  it('omits lastAudit and held noticeText on fleet snapshot when lastVerdict is inconsistent/held', () => {
    store.savePair('proj', makePairState({
      taskId: 'tsk_held_pass',
      status: 'in_audit',
      round: 4,
      blocking: ['P0'],
      lastVerdict: {
        verb: 'PASS',
        counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
        judgement: 'inconsistent',
        round: 4,
        noticeText: 'Held PASS should not display as Passed',
      },
      updatedAt: 9_800,
    }));

    const frame = buildGlobalTaskFleetSnapshotPayload(10_000);
    const heldPair = frame.pairs.find((p) => p.taskId === 'tsk_held_pass');
    expect(heldPair?.status).toBe('in_audit');
    expect(heldPair?.lastAudit).toBeUndefined();
    expect(heldPair?.liveSummary).toBeUndefined();
  });

  it('projects scheduling dependencies, titles, and manual notes onto active queued/paused fleet pairs and omits on terminal', () => {
    store.savePair('proj', makePairState({
      taskId: 'tsk_upstream_1',
      title: 'Fix auth token refresh',
      status: 'working',
      updatedAt: 9_100,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_dep_child',
      title: 'Deploy integration gate',
      status: 'queued',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: ['tsk_upstream_1', 'tsk_missing_up'],
        since: 9_000,
        writer: 'brain',
        note: 'Wait for auth merge first',
        dependencyTitles: {
          tsk_missing_up: 'Prior migrated dependency title',
        },
      },
      updatedAt: 9_200,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_paused_manual',
      title: 'Hold schema migration',
      status: 'paused',
      scheduling: {
        epoch: 2,
        manual: true,
        dependsOn: [],
        since: 9_300,
        writer: 'brain',
        note: 'Waiting for maintenance window',
      },
      updatedAt: 9_300,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_done_with_old_sched',
      title: 'Completed task',
      status: 'done',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: ['tsk_upstream_1'],
        since: 8_000,
        writer: 'brain',
      },
      updatedAt: 9_400,
    }));

    const frame = buildGlobalTaskFleetSnapshotPayload(10_000);
    const depChild = frame.pairs.find((p) => p.taskId === 'tsk_dep_child');
    expect(depChild?.scheduling).toEqual({
      dependsOn: ['tsk_upstream_1', 'tsk_missing_up'],
      dependencyTitles: {
        tsk_upstream_1: 'Fix auth token refresh',
        tsk_missing_up: 'Prior migrated dependency title',
      },
      note: 'Wait for auth merge first',
    });

    const pausedManual = frame.pairs.find((p) => p.taskId === 'tsk_paused_manual');
    expect(pausedManual?.scheduling).toEqual({
      manual: true,
      note: 'Waiting for maintenance window',
    });

    const doneTask = frame.pairs.find((p) => p.taskId === 'tsk_done_with_old_sched');
    expect(doneTask?.scheduling).toBeUndefined();
  });

  it('preserves active scheduling on working/in_audit pairs and omits empty resumePending holds', () => {
    store.savePair('proj', makePairState({
      taskId: 'tsk_working_paused',
      title: 'Working pair manually paused',
      status: 'working',
      scheduling: {
        epoch: 3,
        manual: true,
        dependsOn: [],
        since: 9_500,
        writer: 'brain',
        note: 'Paused mid-run',
      },
      updatedAt: 9_500,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_audit_dep',
      title: 'In-audit pair with dependency',
      status: 'in_audit',
      scheduling: {
        epoch: 2,
        manual: false,
        dependsOn: ['tsk_working_paused'],
        since: 9_600,
        writer: 'brain',
      },
      updatedAt: 9_600,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_resumed_empty',
      title: 'Resumed working pair with stale note',
      status: 'working',
      scheduling: {
        epoch: 4,
        manual: false,
        dependsOn: [],
        resumePending: true,
        since: 9_700,
        writer: 'brain',
        note: 'Leftover note after resume',
      },
      updatedAt: 9_700,
    }));

    const frame = buildGlobalTaskFleetSnapshotPayload(10_000);
    expect(frame.pairs.find((p) => p.taskId === 'tsk_working_paused')?.scheduling).toEqual({
      manual: true,
      note: 'Paused mid-run',
    });
    expect(frame.pairs.find((p) => p.taskId === 'tsk_audit_dep')?.scheduling).toEqual({
      dependsOn: ['tsk_working_paused'],
      dependencyTitles: { tsk_working_paused: 'Working pair manually paused' },
    });
    expect(frame.pairs.find((p) => p.taskId === 'tsk_resumed_empty')?.scheduling).toBeUndefined();
  });

  it('projects completedDepIds strictly for done upstream pairs and not passed/cancelled pairs', () => {
    store.savePair('proj', makePairState({
      taskId: 'tsk_done_dep',
      title: 'Aged done upstream',
      status: 'done',
      updatedAt: 9_000,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_passed_dep',
      title: 'Passed upstream (not done)',
      status: 'passed',
      updatedAt: 9_100,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_cancelled_dep',
      title: 'Cancelled upstream (not done)',
      status: 'cancelled',
      updatedAt: 9_200,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_child_mixed',
      title: 'Child waiting on mixed deps',
      status: 'queued',
      scheduling: {
        epoch: 1,
        manual: false,
        dependsOn: ['tsk_done_dep', 'tsk_passed_dep', 'tsk_cancelled_dep'],
        since: 9_300,
        writer: 'brain',
      },
      updatedAt: 9_300,
    }));

    const frame = buildGlobalTaskFleetSnapshotPayload(10_000);
    expect(frame.pairs.find((p) => p.taskId === 'tsk_child_mixed')?.scheduling).toEqual({
      dependsOn: ['tsk_done_dep', 'tsk_passed_dep', 'tsk_cancelled_dep'],
      completedDepIds: ['tsk_done_dep'],
      dependencyTitles: {
        tsk_done_dep: 'Aged done upstream',
        tsk_passed_dep: 'Passed upstream (not done)',
        tsk_cancelled_dep: 'Cancelled upstream (not done)',
      },
    });
  });

  it('extracts active participant progress after startedAt, isolates reused sub-sessions, falls back safely to tool.call, and preserves blocked/rework priority', () => {
    const execReuse = 'deck_sub_reuse_exec';
    const execTool = 'deck_sub_tool_exec';
    const audLive = 'deck_sub_live_aud';
    const now = Date.now();
    try {
      // Old task output on execReuse BEFORE new task startedAt must never leak.
      timelineEmitter.emit(execReuse, 'assistant.text', {
        text: 'Completed previous unrelated Task A cleanly.\n<!-- IMCODES_TASK DONE tsk_old -->',
        streaming: false,
      }, { ts: now - 60_000, eventId: 'evt-old-a' });

      // Task B starts at now - 10_000 with only a marker-only STARTED line and a streaming fragment: must stay undefined!
      timelineEmitter.emit(execReuse, 'assistant.text', {
        text: '<!-- IMCODES_TASK STARTED tsk_reuse_wait -->',
        streaming: false,
      }, { ts: now - 9_000, eventId: 'evt-new-marker-only' });
      timelineEmitter.emit(execReuse, 'assistant.text', {
        text: 'Partial token',
        streaming: true,
      }, { ts: now - 8_000, eventId: 'evt-new-streaming' });

      // Task C on execTool has only tool.call after startedAt (including path + sensitive token redaction).
      timelineEmitter.emit(execTool, 'tool.call', {
        tool: 'read_file',
        input: { Path: '/home/alice/repo/src/daemon/task-pairs/fleet-snapshot.ts' },
      }, { ts: now - 5_000, eventId: 'evt-tool-read' });
      timelineEmitter.emit(execTool, 'tool.call', {
        tool: 'run_command',
        input: { CommandLine: 'curl -H "Authorization: Bearer sk-secret-1234567890" https://example.com' },
      }, { ts: now - 4_000, eventId: 'evt-tool-secret' });

      // Auditor on audLive emits clean progress text with fenced code and marker stripped.
      timelineEmitter.emit(audLive, 'assistant.text', {
        text: 'Verifying edge cases in live-activity projection:\n```ts\nconst x = 1;\n```\n<!-- IMCODES_TASK CHECK - box=audited items=1 -->',
        streaming: false,
      }, { ts: now - 3_000, eventId: 'evt-aud-text' });

      store.savePair('proj', makePairState({
        taskId: 'tsk_reuse_wait',
        executor: execReuse,
        status: 'working',
        startedAt: now - 10_000,
        createdAt: now - 12_000,
        updatedAt: now - 9_000,
      }));
      store.savePair('proj', makePairState({
        taskId: 'tsk_tool_fallback',
        executor: execTool,
        status: 'working',
        startedAt: now - 10_000,
        createdAt: now - 12_000,
        updatedAt: now - 4_000,
      }));
      store.savePair('proj', makePairState({
        taskId: 'tsk_in_audit_live',
        executor: execReuse,
        auditor: audLive,
        status: 'in_audit',
        startedAt: now - 20_000,
        createdAt: now - 25_000,
        updatedAt: now - 3_000,
      }));
      store.savePair('proj', makePairState({
        taskId: 'tsk_rework_keeps_audit',
        executor: audLive,
        status: 'rework',
        startedAt: now - 20_000,
        lastVerdict: {
          verb: 'REWORK',
          counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
          judgement: 'consistent',
          round: 1,
          noticeText: 'Summary: Audit P0 takes priority over timeline.',
        },
        updatedAt: now - 2_000,
      }));
      store.savePair('proj', makePairState({
        taskId: 'tsk_paused_no_leak',
        executor: audLive,
        status: 'working',
        scheduling: { epoch: 1, manual: true, dependsOn: [], since: now - 5_000, writer: 'brain' },
        startedAt: now - 20_000,
        updatedAt: now - 1_000,
      }));

      // Note: emit final execTool read_file AFTER secret so we verify both secret redaction & clean path summary
      timelineEmitter.emit(execTool, 'tool.call', {
        tool: 'edit_file',
        input: { Path: '/home/alice/repo/shared/live-activity.ts' },
      }, { ts: now - 1_000, eventId: 'evt-tool-edit' });

      const frame = buildGlobalTaskFleetSnapshotPayload(now + 100);
      expect(frame.pairs.find((p) => p.taskId === 'tsk_reuse_wait')?.liveSummary).toBeUndefined();
      expect(frame.pairs.find((p) => p.taskId === 'tsk_tool_fallback')?.liveSummary).toBe('edit_file: shared/live-activity.ts');
      expect(frame.pairs.find((p) => p.taskId === 'tsk_in_audit_live')?.liveSummary).toBe('Verifying edge cases in live-activity projection:');
      expect(frame.pairs.find((p) => p.taskId === 'tsk_rework_keeps_audit')?.liveSummary).toBe('Audit P0 takes priority over timeline.');
      expect(frame.pairs.find((p) => p.taskId === 'tsk_paused_no_leak')?.liveSummary).toBeUndefined();

      // Verify secret-bearing tool.call falls back to tool name alone without leaking secret string.
      store.savePair('proj', makePairState({
        taskId: 'tsk_secret_only',
        executor: 'deck_sub_secret_exec',
        status: 'working',
        startedAt: now - 10_000,
        updatedAt: now - 500,
      }));
      timelineEmitter.emit('deck_sub_secret_exec', 'tool.call', {
        tool: 'run_command',
        input: { CommandLine: 'curl -H "Authorization: Bearer sk-secret-1234567890" https://example.com' },
      }, { ts: now - 400, eventId: 'evt-secret-only' });
      const frame2 = buildGlobalTaskFleetSnapshotPayload(now + 200);
      const secretSummary = frame2.pairs.find((p) => p.taskId === 'tsk_secret_only')?.liveSummary;
      expect(secretSummary).toBe('run_command');
      expect(secretSummary).not.toContain('sk-secret');
    } finally {
      timelineEmitter.forgetSession(execReuse);
      timelineEmitter.forgetSession(execTool);
      timelineEmitter.forgetSession(audLive);
      timelineEmitter.forgetSession('deck_sub_secret_exec');
    }
  });

  it('throttles active progress fleet snapshot pushes, deduplicates identical frames, and filters active participant events', () => {
    vi.useFakeTimers();
    try {
      const workingPair: StoredTaskPair = {
        project: 'proj',
        queueOrder: 1,
        state: makePairState({ taskId: 'tsk_w', status: 'working', executor: 'deck_sub_exec', auditor: 'deck_sub_aud' }),
        liveness: { progressExecutorAt: 0, progressAuditorAt: 0 },
      };
      const auditPair: StoredTaskPair = {
        project: 'proj',
        queueOrder: 2,
        state: makePairState({ taskId: 'tsk_a', status: 'in_audit', executor: 'deck_sub_exec', auditor: 'deck_sub_aud' }),
        liveness: { progressExecutorAt: 0, progressAuditorAt: 0 },
      };

      expect(isActiveTaskPairProgressEvent(workingPair, {
        sessionId: 'deck_sub_exec',
        type: 'tool.call',
        payload: { tool: 'read_file' },
      })).toBe(true);
      expect(isActiveTaskPairProgressEvent(workingPair, {
        sessionId: 'deck_sub_exec',
        type: 'assistant.text',
        payload: { text: 'streaming', streaming: true },
      })).toBe(false);
      expect(isActiveTaskPairProgressEvent(workingPair, {
        sessionId: 'deck_sub_aud',
        type: 'assistant.text',
        payload: { text: 'auditor idle chatter', streaming: false },
      })).toBe(false);
      expect(isActiveTaskPairProgressEvent(auditPair, {
        sessionId: 'deck_sub_aud',
        type: 'assistant.text',
        payload: { text: 'auditing now', streaming: false },
      })).toBe(true);

      let step = 0;
      let duplicateNext = false;
      const sent: Array<{ pairs: unknown[]; seq: number }> = [];
      const scheduler = createGlobalTaskFleetSnapshotScheduler({
        pairChangedDelayMs: 100,
        activityMinIntervalMs: 3_000,
        build: () => ({
          type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
          pairs: [{ taskId: `step-${duplicateNext ? step : ++step}` }] as any,
        }),
        send: (frame) => {
          sent.push({ pairs: frame.pairs, seq: step });
        },
      });

      scheduler.schedule('session_activity_changed');
      vi.advanceTimersByTime(100);
      expect(sent).toHaveLength(1);

      // Burst inside 3s window waits for throttle interval; duplicate payload is skipped.
      duplicateNext = true;
      scheduler.schedule('session_activity_changed');
      vi.advanceTimersByTime(500);
      expect(sent).toHaveLength(1);
      vi.advanceTimersByTime(2_600); // fires & skips duplicate; lastSentAt remains 100ms
      expect(sent).toHaveLength(1);

      // Next distinct activity after 3s elapsed sends on pairDelay; subsequent burst inside 3s is pulled forward by task_pair_changed.
      duplicateNext = false;
      scheduler.schedule('session_activity_changed');
      vi.advanceTimersByTime(100);
      expect(sent).toHaveLength(2);

      scheduler.schedule('session_activity_changed');
      vi.advanceTimersByTime(500);
      expect(sent).toHaveLength(2);
      scheduler.schedule('task_pair_changed');
      vi.advanceTimersByTime(100);
      expect(sent).toHaveLength(3);
      scheduler.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
