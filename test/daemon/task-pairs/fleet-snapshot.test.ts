import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS,
  GLOBAL_TASK_CHECKLIST_ITEM_TEXT_MAX_CHARS,
  GLOBAL_TASK_CHECKLIST_MAX_ITEMS,
  GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
  GLOBAL_TASK_TERMINAL_WINDOW_MS,
} from '../../../shared/global-task-mode.js';
import { formatCollabTaskShortSummary } from '../../../shared/cross-server-collab.js';
import { applyTaskPairMarker, TASK_PAIR_NO_AUDITOR, type TaskPairState } from '../../../shared/task-pair.js';
import {
  buildGlobalTaskFleetSnapshotPayload,
  createGlobalTaskFleetSnapshotScheduler,
  extractFullTaskPairLiveSummary,
  isActiveTaskPairProgressEvent,
  toGlobalTaskFleetSnapshotPair,
} from '../../../src/daemon/task-pairs/fleet-snapshot.js';
import { setTaskPairStoreForTests, TaskPairStore, type StoredTaskPair } from '../../../src/daemon/task-pairs/store.js';
import { timelineEmitter } from '../../../src/daemon/timeline-emitter.js';
import { timelineStore } from '../../../src/daemon/timeline-store.js';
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

  it('fences participant progress by assignment timestamps and clears stale prior-round REWORK on fresh READY_FOR_AUDIT', () => {
    const execSess = 'deck_sub_round_exec';
    const audOld = 'deck_sub_round_aud_old';
    const audNew = 'deck_sub_round_aud_new';
    const baseTs = 100_000;
    try {
      // Simulate real state transitions through applyTaskPairMarker:
      // 1) DISPATCH assigns execSess & audOld at t=baseTs
      const created = applyTaskPairMarker(undefined, {
        verb: 'DISPATCH',
        knownVerb: 'DISPATCH',
        taskId: 'tsk_round_fence',
        attrs: { executor: execSess, auditor: audOld, title: 'Round fence task' },
      }, {
        writer: 'deck_proj_brain',
        now: baseTs,
        source: 'mcp',
        fallbackBrain: 'deck_proj_brain',
      });
      expect(created.pair?.executorAssignedAt).toBe(baseTs);
      expect(created.pair?.auditorAssignedAt).toBe(baseTs);

      // 2) READY_FOR_AUDIT round 1 at t=baseTs+20_000
      const ready1 = applyTaskPairMarker(created.pair, {
        verb: 'READY_FOR_AUDIT',
        knownVerb: 'READY_FOR_AUDIT',
        taskId: 'tsk_round_fence',
        attrs: { head: 'aaaaaaa', base: '0000000' },
      }, {
        writer: execSess,
        now: baseTs + 20_000,
        fallbackBrain: 'deck_proj_brain',
      });
      // Round 1 REWORK verdict at t=baseTs+30_000
      const rework1 = applyTaskPairMarker(ready1.pair, {
        verb: 'REWORK',
        knownVerb: 'REWORK',
        taskId: 'tsk_round_fence',
        attrs: { blocking: 'P0', p0: '1' },
      }, {
        writer: audOld,
        now: baseTs + 30_000,
        turnText: 'Summary: Round 1 P0 defect\n<!-- IMCODES_TASK REWORK tsk_round_fence blocking=P0 p0=1 -->',
        fallbackBrain: 'deck_proj_brain',
      });
      // Executor resubmits READY_FOR_AUDIT round 2 at t=baseTs+40_000
      const ready2 = applyTaskPairMarker(rework1.pair, {
        verb: 'READY_FOR_AUDIT',
        knownVerb: 'READY_FOR_AUDIT',
        taskId: 'tsk_round_fence',
        attrs: { head: 'bbbbbbb', base: '0000000' },
      }, {
        writer: execSess,
        now: baseTs + 40_000,
        fallbackBrain: 'deck_proj_brain',
      });
      // Late auditor replacement via REASSIGN at t=baseTs+50_000
      const reassigned = applyTaskPairMarker(ready2.pair, {
        verb: 'REASSIGN',
        knownVerb: 'REASSIGN',
        taskId: 'tsk_round_fence',
        attrs: { auditor: audNew },
      }, {
        writer: 'daemon',
        now: baseTs + 50_000,
        fallbackBrain: 'deck_proj_brain',
      });
      expect(reassigned.pair?.auditorAssignedAt).toBe(baseTs + 50_000);
      expect(reassigned.pair?.executorAssignedAt).toBe(baseTs);
      expect(reassigned.pair?.lastVerdict?.round).toBe(1);
      expect(reassigned.pair?.round).toBe(2);

      // Events from audOld (round 1) AND audNew (from an earlier task at t=baseTs+45_000, AFTER startedAt and AFTER round 2 material.at, BEFORE audNew REASSIGN at t=baseTs+50_000)
      timelineEmitter.emit(audOld, 'assistant.text', {
        text: 'Round 1 old auditor findings',
        streaming: false,
      }, { ts: baseTs + 25_000, eventId: 'evt-aud-old-r1' });
      timelineEmitter.emit(audNew, 'assistant.text', {
        text: 'Unrelated prior task completed by audNew before REASSIGN',
        streaming: false,
      }, { ts: baseTs + 45_000, eventId: 'evt-aud-new-prior' });

      store.savePair('proj', reassigned.pair!);

      // Must NOT show round 1 REWORK summary, audOld round 1 text, or audNew pre-assignment text.
      const frameBeforeRound2AudText = buildGlobalTaskFleetSnapshotPayload(baseTs + 51_000);
      const snapBefore = frameBeforeRound2AudText.pairs.find((p) => p.taskId === 'tsk_round_fence');
      expect(snapBefore?.liveSummary).toBeUndefined();
      expect(snapBefore?.lastAudit?.summary).toBe('Round 1 P0 defect');

      // Once audNew emits round 2 progress AFTER auditorAssignedAt, liveSummary shows it immediately.
      timelineEmitter.emit(audNew, 'assistant.text', {
        text: 'Checking round 2 delta against prior P0 class',
        streaming: false,
      }, { ts: baseTs + 55_000, eventId: 'evt-aud-new-r2' });
      const frameAfterRound2AudText = buildGlobalTaskFleetSnapshotPayload(baseTs + 56_000);
      expect(frameAfterRound2AudText.pairs.find((p) => p.taskId === 'tsk_round_fence')?.liveSummary)
        .toBe('Checking round 2 delta against prior P0 class');

      // Verify same-auditor round 2 boundary (material.at) also isolates round 1 auditor text.
      timelineEmitter.emit(audOld, 'assistant.text', {
        text: 'Round 1 same-auditor leftover text',
        streaming: false,
      }, { ts: baseTs + 26_000, eventId: 'evt-same-aud-r1' });
      store.savePair('proj', { ...ready2.pair!, taskId: 'tsk_round_fence_same_aud' });
      expect(buildGlobalTaskFleetSnapshotPayload(baseTs + 42_000).pairs.find((p) => p.taskId === 'tsk_round_fence_same_aud')?.liveSummary)
        .toBeUndefined();
      timelineEmitter.emit(audOld, 'assistant.text', {
        text: 'Same auditor checking round 2 commit',
        streaming: false,
      }, { ts: baseTs + 43_000, eventId: 'evt-same-aud-r2' });
      expect(buildGlobalTaskFleetSnapshotPayload(baseTs + 44_000).pairs.find((p) => p.taskId === 'tsk_round_fence_same_aud')?.liveSummary)
        .toBe('Same auditor checking round 2 commit');
    } finally {
      timelineEmitter.forgetSession(execSess);
      timelineEmitter.forgetSession(audOld);
      timelineEmitter.forgetSession(audNew);
    }
  });

  it('never leaks raw tool commands, URLs, queries, descriptions, or unknown detail fields into liveSummary', () => {
    const sess = 'deck_sub_tool_privacy';
    const now = Date.now();
    try {
      const cases: Array<{ name: string; payload: Record<string, unknown>; expected: string }> = [
        {
          name: 'command with synthetic private token',
          payload: {
            tool: 'Bash',
            summary: 'PRIVATE_CMD_SUMMARY_XYZ',
            detail: { kind: 'commandExecution', summary: 'PRIVATE_DETAIL_CMD_XYZ', input: { command: 'curl https://internal.corp?key=PRIVATE_QUERY_TOKEN_XYZ' } },
            input: { CommandLine: 'env API_CUSTOM=PRIVATE_ENV_XYZ node script.js', command: 'PRIVATE_COMMAND_RAW_XYZ' },
          },
          expected: 'Bash',
        },
        {
          name: 'web search query and url',
          payload: {
            tool: 'web_search',
            detail: 'PRIVATE_WEB_DETAIL_XYZ',
            input: { query: 'PRIVATE_SEARCH_QUERY_XYZ', url: 'https://secret.example.com/PRIVATE_URL_XYZ', description: 'PRIVATE_DESC_XYZ' },
          },
          expected: 'web_search',
        },
        {
          name: 'unknown MCP tool with free-text detail',
          payload: {
            tool: 'custom_internal_lookup',
            summary: 'PRIVATE_MCP_SUMMARY_XYZ',
            detail: { input: { description: 'PRIVATE_MCP_DESC_XYZ', path: '/secret/PRIVATE_ARG_XYZ' } },
            input: { path: '/secret/PRIVATE_ARG_XYZ', query: 'PRIVATE_MCP_QUERY_XYZ' },
          },
          expected: 'custom_internal_lookup',
        },
        {
          name: 'file tool with crafted query-like path falls back to tool name only',
          payload: {
            tool: 'read_file',
            input: { file_path: 'https://evil.test/file?token=PRIVATE_FILE_QUERY_XYZ' },
          },
          expected: 'read_file',
        },
        {
          name: 'explicit file tool keeps clean basename/two-segment path',
          payload: {
            tool: 'edit_file',
            input: { file_path: '/home/k/repo/src/daemon/task-pairs/fleet-snapshot.ts' },
          },
          expected: 'edit_file: task-pairs/fleet-snapshot.ts',
        },
      ];

      cases.forEach((c, idx) => {
        const ts = now - 10_000 + idx * 1_000;
        store.savePair('proj', makePairState({
          taskId: `tsk_tool_priv_${idx}`,
          executor: sess,
          status: 'working',
          startedAt: ts - 100,
          createdAt: ts - 200,
          updatedAt: ts,
        }));
        timelineEmitter.emit(sess, 'tool.call', c.payload, { ts, eventId: `evt-priv-${idx}` });
        const frame = buildGlobalTaskFleetSnapshotPayload(ts + 50);
        const summary = frame.pairs.find((p) => p.taskId === `tsk_tool_priv_${idx}`)?.liveSummary;
        expect(summary, c.name).toBe(c.expected);
        expect(JSON.stringify(frame), c.name).not.toContain('PRIVATE_');
      });
    } finally {
      timelineEmitter.forgetSession(sess);
    }
  });

  it('caps cold-buffer disk fallback reads via maxRawLines without scanning full JSONL history', () => {
    const sess = 'deck_sub_tail_cap';
    const tempDir = mkdtempSync(join(tmpdir(), 'fleet-tail-cap-'));
    const jsonlPath = join(tempDir, `${sess}.jsonl`);
    const filePathSpy = vi.spyOn(timelineStore, 'filePath').mockImplementation((name) => (
      name === sess ? jsonlPath : join(tempDir, `${name}.jsonl`)
    ));
    const readSpy = vi.spyOn(timelineStore, 'read');
    try {
      const startTs = 50_000;
      const lines: string[] = [];
      // Line 1 (>25 lines from EOF, even though ts >= startTs!) MUST NOT be reached when maxRawLines=20.
      lines.push(JSON.stringify({
        eventId: 'evt-beyond-raw-tail',
        sessionId: sess,
        ts: startTs + 100,
        seq: 1,
        epoch: 0,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.text',
        payload: { text: 'OLD_MESSAGE_BEYOND_TAIL_LIMIT', streaming: false },
      }));
      // Append 25 recent non-summary lines after it so line 1 sits outside the last 20 raw lines.
      for (let i = 0; i < 25; i++) {
        lines.push(JSON.stringify({
          eventId: `evt-thinking-${i}`,
          sessionId: sess,
          ts: startTs + 200 + i,
          seq: i + 2,
          epoch: 0,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.thinking',
          payload: { text: `thinking ${i}` },
        }));
      }
      writeFileSync(jsonlPath, `${lines.join('\n')}\n`, 'utf8');

      // Without maxRawLines, timelineStore.read scans up to 1000 lines and reaches line 1:
      expect(timelineStore.read(sess, { afterTs: startTs - 1, limit: 30 }).some((e) => e.eventId === 'evt-beyond-raw-tail')).toBe(true);
      // With maxRawLines: 20, reading stops at the last 20 lines and never reads line 1:
      expect(timelineStore.read(sess, { afterTs: startTs - 1, limit: 30, maxRawLines: 20 }).some((e) => e.eventId === 'evt-beyond-raw-tail')).toBe(false);
      readSpy.mockClear();

      store.savePair('proj', makePairState({
        taskId: 'tsk_tail_cap',
        executor: sess,
        status: 'working',
        startedAt: startTs,
        createdAt: startTs - 100,
        updatedAt: startTs + 500,
      }));
      const frame = buildGlobalTaskFleetSnapshotPayload(startTs + 1_000);
      expect(readSpy).toHaveBeenCalledWith(sess, {
        afterTs: startTs - 1,
        limit: 20,
        maxRawLines: 20,
      });
      // Bounded disk read stopped at the last 20 raw lines, so line 1 was never scanned.
      expect(frame.pairs.find((p) => p.taskId === 'tsk_tail_cap')?.liveSummary).toBeUndefined();
    } finally {
      readSpy.mockRestore();
      filePathSpy.mockRestore();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('fences legacy working and in_audit pairs lacking *AssignedAt during cold-buffer disk reads and resumes on new role progress', () => {
    const legacyExecReassigned = 'deck_sub_legacy_exec_ev';
    const legacyExecBare = 'deck_sub_legacy_exec_bare';
    const legacyAudReassigned = 'deck_sub_legacy_aud_ev';
    const legacyAudBare = 'deck_sub_legacy_aud_bare';
    const tempDir = mkdtempSync(join(tmpdir(), 'fleet-legacy-fence-'));
    const filePathSpy = vi.spyOn(timelineStore, 'filePath').mockImplementation((name) => join(tempDir, `${name}.jsonl`));
    const startTs = 100_000;
    const materialAt = 110_000;
    const reassignTs = 120_000;
    const newProgressTs = 130_000;

    const writeDiskEvents = (sessionName: string, events: Array<{ id: string; ts: number; text: string }>) => {
      timelineEmitter.forgetSession(sessionName);
      const rows = events.map((ev, idx) => JSON.stringify({
        eventId: ev.id,
        sessionId: sessionName,
        ts: ev.ts,
        seq: idx + 1,
        epoch: 0,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.text',
        payload: { text: ev.text, streaming: false },
      }));
      writeFileSync(join(tempDir, `${sessionName}.jsonl`), `${rows.join('\n')}\n`, 'utf8');
    };

    try {
      // Seed cold disk tail with unrelated closed-task messages AFTER startedAt / material.at but BEFORE REASSIGN:
      writeDiskEvents(legacyExecReassigned, [
        { id: 'ev-old-1', ts: startTs + 5_000, text: 'Closed unrelated task on exec_ev before REASSIGN' },
      ]);
      writeDiskEvents(legacyExecBare, [
        { id: 'ev-old-2', ts: startTs + 5_000, text: 'Closed unrelated task on exec_bare before REASSIGN' },
      ]);
      writeDiskEvents(legacyAudReassigned, [
        { id: 'ev-old-3', ts: materialAt + 5_000, text: 'Closed unrelated task on aud_ev after material.at before REASSIGN' },
      ]);
      writeDiskEvents(legacyAudBare, [
        { id: 'ev-old-4', ts: materialAt + 5_000, text: 'Closed unrelated task on aud_bare after material.at before REASSIGN' },
      ]);

      // 1) Legacy working row WITH durable REASSIGN event in SQLite (no executorAssignedAt in state_json, updatedAt moved later)
      store.savePair('proj', makePairState({
        taskId: 'tsk_legacy_w_events',
        executor: legacyExecReassigned,
        previousExecutors: ['deck_sub_old_exec'],
        status: 'working',
        startedAt: startTs,
        createdAt: startTs - 1_000,
        updatedAt: reassignTs + 10_000,
      }));
      store.recordEvent({
        id: 'ev-reassign-w',
        project: 'proj',
        taskId: 'tsk_legacy_w_events',
        writer: 'daemon',
        role: 'daemon',
        verb: 'REASSIGN',
        attrs: { executor: legacyExecReassigned },
        effect: 'reassigned',
        unusual: false,
        source: 'heartbeat',
        at: reassignTs,
      });

      // 2) Legacy working row WITHOUT events (bare state_json with previousExecutors + updatedAt)
      store.savePair('proj', makePairState({
        taskId: 'tsk_legacy_w_bare',
        executor: legacyExecBare,
        previousExecutors: ['deck_sub_old_exec'],
        status: 'working',
        startedAt: startTs,
        createdAt: startTs - 1_000,
        updatedAt: reassignTs,
      }));

      // 3) Legacy in_audit row WITH durable REASSIGN event after material.at (no auditorAssignedAt in state_json)
      store.savePair('proj', makePairState({
        taskId: 'tsk_legacy_a_events',
        executor: 'deck_sub_exec_done',
        auditor: legacyAudReassigned,
        previousAuditors: ['deck_sub_old_aud'],
        status: 'in_audit',
        material: { path: '/tmp/wt', head: 'aaaaaaa', at: materialAt },
        startedAt: startTs,
        createdAt: startTs - 1_000,
        updatedAt: reassignTs + 10_000,
      }));
      store.recordEvent({
        id: 'ev-reassign-a',
        project: 'proj',
        taskId: 'tsk_legacy_a_events',
        writer: 'daemon',
        role: 'daemon',
        verb: 'REASSIGN',
        attrs: { auditor: legacyAudReassigned },
        effect: 'reassigned_auditor',
        unusual: false,
        source: 'heartbeat',
        at: reassignTs,
      });

      // 4) Legacy in_audit row WITHOUT events (bare state_json with previousAuditors + updatedAt after material.at)
      store.savePair('proj', makePairState({
        taskId: 'tsk_legacy_a_bare',
        executor: 'deck_sub_exec_done2',
        auditor: legacyAudBare,
        previousAuditors: ['deck_sub_old_aud'],
        status: 'in_audit',
        material: { path: '/tmp/wt', head: 'bbbbbbb', at: materialAt },
        startedAt: startTs,
        createdAt: startTs - 1_000,
        updatedAt: reassignTs,
      }));

      // Cold-buffer frame before current participants emit post-assignment progress: none may leak old output!
      const frameBefore = buildGlobalTaskFleetSnapshotPayload(reassignTs + 1_000);
      expect(frameBefore.pairs.find((p) => p.taskId === 'tsk_legacy_w_events')?.liveSummary).toBeUndefined();
      expect(frameBefore.pairs.find((p) => p.taskId === 'tsk_legacy_w_bare')?.liveSummary).toBeUndefined();
      expect(frameBefore.pairs.find((p) => p.taskId === 'tsk_legacy_a_events')?.liveSummary).toBeUndefined();
      expect(frameBefore.pairs.find((p) => p.taskId === 'tsk_legacy_a_bare')?.liveSummary).toBeUndefined();

      // Current participants produce new progress >= reassignment (and notice for event-backed rows, even < updatedAt!):
      writeDiskEvents(legacyExecReassigned, [
        { id: 'ev-old-1', ts: startTs + 5_000, text: 'Closed unrelated task on exec_ev before REASSIGN' },
        { id: 'ev-new-1', ts: reassignTs + 500, text: 'New executor progress from event-recovered leg' },
      ]);
      writeDiskEvents(legacyExecBare, [
        { id: 'ev-old-2', ts: startTs + 5_000, text: 'Closed unrelated task on exec_bare before REASSIGN' },
        { id: 'ev-new-2', ts: newProgressTs, text: 'New executor progress on bare legacy row' },
      ]);
      writeDiskEvents(legacyAudReassigned, [
        { id: 'ev-old-3', ts: materialAt + 5_000, text: 'Closed unrelated task on aud_ev after material.at before REASSIGN' },
        { id: 'ev-new-3', ts: reassignTs + 500, text: 'New auditor progress from event-recovered leg' },
      ]);
      writeDiskEvents(legacyAudBare, [
        { id: 'ev-old-4', ts: materialAt + 5_000, text: 'Closed unrelated task on aud_bare after material.at before REASSIGN' },
        { id: 'ev-new-4', ts: newProgressTs, text: 'New auditor progress on bare legacy row' },
      ]);

      const frameAfter = buildGlobalTaskFleetSnapshotPayload(newProgressTs + 1_000);
      expect(frameAfter.pairs.find((p) => p.taskId === 'tsk_legacy_w_events')?.liveSummary).toBe('New executor progress from event-recovered leg');
      expect(frameAfter.pairs.find((p) => p.taskId === 'tsk_legacy_w_bare')?.liveSummary).toBe('New executor progress on bare legacy row');
      expect(frameAfter.pairs.find((p) => p.taskId === 'tsk_legacy_a_events')?.liveSummary).toBe('New auditor progress from event-recovered leg');
      expect(frameAfter.pairs.find((p) => p.taskId === 'tsk_legacy_a_bare')?.liveSummary).toBe('New auditor progress on bare legacy row');
    } finally {
      filePathSpy.mockRestore();
      rmSync(tempDir, { recursive: true, force: true });
      for (const s of [legacyExecReassigned, legacyExecBare, legacyAudReassigned, legacyAudBare]) {
        timelineEmitter.forgetSession(s);
      }
    }
  });

  it('ignores unapplied recorded role events before actual assignment in legacy role recovery', () => {
    const execSess = 'deck_sub_unapplied_exec';
    const audSess = 'deck_sub_unapplied_aud';
    const tempDir = mkdtempSync(join(tmpdir(), 'fleet-unapplied-ev-'));
    const filePathSpy = vi.spyOn(timelineStore, 'filePath').mockImplementation((name) => join(tempDir, `${name}.jsonl`));
    const startTs = 1_000;
    const unappliedTs = 1_300;
    const priorTaskTs = 1_500;
    const appliedTs = 1_800;
    const realProgressTs = 1_900;

    const writeDiskEvents = (sessionName: string, events: Array<{ id: string; ts: number; text: string }>) => {
      timelineEmitter.forgetSession(sessionName);
      const rows = events.map((ev, idx) => JSON.stringify({
        eventId: ev.id,
        sessionId: sessionName,
        ts: ev.ts,
        seq: idx + 1,
        epoch: 0,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.text',
        payload: { text: ev.text, streaming: false },
      }));
      writeFileSync(join(tempDir, `${sessionName}.jsonl`), `${rows.join('\n')}\n`, 'utf8');
    };

    try {
      // Unrelated closed task output at ts=1500 (BETWEEN unapplied event 1300 and actual assignment 1800).
      writeDiskEvents(execSess, [
        { id: 'ev-exec-prior', ts: priorTaskTs, text: 'Prior unrelated task text on exec at 1500' },
      ]);
      writeDiskEvents(audSess, [
        { id: 'ev-aud-prior', ts: priorTaskTs, text: 'Prior unrelated task text on aud at 1500' },
      ]);

      // Legacy working row (no executorAssignedAt) with an unapplied recorded REASSIGN at 1300 followed by real applied REASSIGN at 1800.
      const workingState = makePairState({
        taskId: 'tsk_unapplied_exec',
        executor: execSess,
        previousExecutors: ['deck_sub_old_exec'],
        status: 'working',
        startedAt: startTs,
        createdAt: startTs,
        updatedAt: appliedTs + 1_000,
      });
      store.savePair('proj', workingState);
      store.recordEvent({
        id: 'ev-unapplied-exec-1300',
        project: 'proj',
        taskId: 'tsk_unapplied_exec',
        writer: 'deck_sub_old_exec',
        role: 'executor',
        verb: 'REASSIGN',
        attrs: { executor: execSess },
        effect: 'recorded',
        unusual: true,
        source: 'marker',
        at: unappliedTs,
      });
      store.recordEvent({
        id: 'ev-applied-exec-1800',
        project: 'proj',
        taskId: 'tsk_unapplied_exec',
        writer: 'deck_proj_brain',
        role: 'brain',
        verb: 'REASSIGN',
        attrs: { executor: execSess },
        effect: 'reassigned',
        unusual: false,
        source: 'mcp',
        at: appliedTs,
      });

      // Legacy in_audit row (no auditorAssignedAt) with unapplied recorded REASSIGN at 1300 followed by real applied REASSIGN at 1800.
      const auditState = makePairState({
        taskId: 'tsk_unapplied_aud',
        executor: 'deck_sub_other_exec',
        auditor: audSess,
        previousAuditors: ['deck_sub_old_aud'],
        status: 'in_audit',
        material: { path: '/tmp/wt', head: 'cccccc', at: startTs + 100 },
        startedAt: startTs,
        createdAt: startTs,
        updatedAt: appliedTs + 1_000,
      });
      store.savePair('proj', auditState);
      store.recordEvent({
        id: 'ev-unapplied-aud-1300',
        project: 'proj',
        taskId: 'tsk_unapplied_aud',
        writer: 'deck_sub_old_aud',
        role: 'auditor',
        verb: 'REASSIGN',
        attrs: { auditor: audSess },
        effect: 'recorded',
        unusual: true,
        source: 'marker',
        at: unappliedTs,
      });
      store.recordEvent({
        id: 'ev-applied-aud-1800',
        project: 'proj',
        taskId: 'tsk_unapplied_aud',
        writer: 'daemon',
        role: 'daemon',
        verb: 'REASSIGN',
        attrs: { auditor: audSess },
        effect: 'reassigned_auditor',
        unusual: false,
        source: 'heartbeat',
        at: appliedTs,
      });

      // Both recovered bounds must be 1800 (NOT 1300), so prior-task text at 1500 is excluded:
      expect(store.getLegacyRoleAssignedAt('proj', workingState)).toEqual({ executorAssignedAt: appliedTs });
      expect(store.getLegacyRoleAssignedAt('proj', auditState)).toEqual({ auditorAssignedAt: appliedTs });
      const beforeFrame = buildGlobalTaskFleetSnapshotPayload(appliedTs + 50);
      expect(beforeFrame.pairs.find((p) => p.taskId === 'tsk_unapplied_exec')?.liveSummary).toBeUndefined();
      expect(beforeFrame.pairs.find((p) => p.taskId === 'tsk_unapplied_aud')?.liveSummary).toBeUndefined();

      // New progress emitted at 1900 (> 1800, and still < updatedAt=2800!) surfaces cleanly:
      writeDiskEvents(execSess, [
        { id: 'ev-exec-prior', ts: priorTaskTs, text: 'Prior unrelated task text on exec at 1500' },
        { id: 'ev-exec-real', ts: realProgressTs, text: 'Real executor progress at 1900' },
      ]);
      writeDiskEvents(audSess, [
        { id: 'ev-aud-prior', ts: priorTaskTs, text: 'Prior unrelated task text on aud at 1500' },
        { id: 'ev-aud-real', ts: realProgressTs, text: 'Real auditor progress at 1900' },
      ]);
      const afterFrame = buildGlobalTaskFleetSnapshotPayload(realProgressTs + 50);
      expect(afterFrame.pairs.find((p) => p.taskId === 'tsk_unapplied_exec')?.liveSummary).toBe('Real executor progress at 1900');
      expect(afterFrame.pairs.find((p) => p.taskId === 'tsk_unapplied_aud')?.liveSummary).toBe('Real auditor progress at 1900');
    } finally {
      filePathSpy.mockRestore();
      rmSync(tempDir, { recursive: true, force: true });
      timelineEmitter.forgetSession(execSess);
      timelineEmitter.forgetSession(audSess);
    }
  });

  it('extracts compact checklistItems bounded to 20 items and 60 single-line chars while preserving full counts', () => {
    const lines = Array.from({ length: 30 }, (_, idx) => {
      const i = idx + 1;
      const mark = i <= 15 ? '[x]' : '[ ]';
      const audMark = i <= 5 ? '[x]' : '[ ]';
      return `- ${mark}${audMark} Step ${i}: ${'x'.repeat(120)} tail`;
    });
    store.savePair('proj', makePairState({
      taskId: 'tsk_checklist_cap',
      brief: lines.join('\n'),
      updatedAt: 5000,
    }));
    store.savePair('proj', makePairState({
      taskId: 'tsk_checklist_empty',
      brief: 'No checklist lines here.',
      updatedAt: 4000,
    }));

    const frame = buildGlobalTaskFleetSnapshotPayload(6000);
    const capped = frame.pairs.find((p) => p.taskId === 'tsk_checklist_cap')!;
    expect(capped.checklist).toEqual({ total: 30, implemented: 15, audited: 5 });
    expect(capped.checklistItems).toHaveLength(GLOBAL_TASK_CHECKLIST_MAX_ITEMS);
    expect(capped.checklistItems![0]).toMatchObject({ n: 1, impl: true, aud: true });
    expect(capped.checklistItems![19]).toMatchObject({ n: 20, impl: false, aud: false });
    for (const item of capped.checklistItems!) {
      expect(Array.from(item.text).length).toBeLessThanOrEqual(GLOBAL_TASK_CHECKLIST_ITEM_TEXT_MAX_CHARS);
      expect(item.text).not.toMatch(/[\r\n]/);
    }

    const empty = frame.pairs.find((p) => p.taskId === 'tsk_checklist_empty')!;
    expect(empty.checklist).toEqual({ total: 0, implemented: 0, audited: 0 });
    expect(empty.checklistItems).toEqual([]);
  });

  it('extracts reworkCount and last 8 rounds of auditHistory chronologically from task_pair_events', () => {
    store.savePair('proj', makePairState({
      taskId: 'tsk_audit_trend',
      status: 'passed',
      round: 10,
      lastVerdict: {
        verb: 'PASS',
        counts: { p0: 0, p1: 1, p2: 0, p3: 0, p4: 0 },
        judgement: 'consistent',
        round: 10,
      },
      updatedAt: 9000,
    }));

    // Seed 9 REWORK verdicts + 1 unusual/held REWORK (must be ignored) + 1 final PASS across rounds 1..10:
    for (let r = 1; r <= 9; r += 1) {
      store.recordEvent({
        id: `ev-rework-${r}`,
        project: 'proj',
        taskId: 'tsk_audit_trend',
        writer: 'deck_sub_aud',
        role: 'auditor',
        verb: 'REWORK',
        attrs: { __round: String(r), p0: String(10 - r), p1: String(r) },
        effect: 'verdict',
        unusual: false,
        source: 'mcp',
        fromStatus: 'in_audit',
        toStatus: 'rework',
        at: 1000 + r * 100,
      });
    }
    store.recordEvent({
      id: 'ev-held-ignored',
      project: 'proj',
      taskId: 'tsk_audit_trend',
      writer: 'deck_sub_aud',
      role: 'auditor',
      verb: 'REWORK',
      attrs: { __round: '9', p0: '99', p1: '99' },
      effect: 'verdict_held',
      unusual: true,
      source: 'marker',
      at: 1950,
    });
    store.recordEvent({
      id: 'ev-pass-10',
      project: 'proj',
      taskId: 'tsk_audit_trend',
      writer: 'deck_sub_aud',
      role: 'auditor',
      verb: 'PASS',
      attrs: { __round: '10', p0: '0', p1: '1' },
      effect: 'verdict',
      unusual: false,
      source: 'mcp',
      fromStatus: 'in_audit',
      toStatus: 'passed',
      at: 2100,
    });

    const frame = buildGlobalTaskFleetSnapshotPayload(10_000);
    const pair = frame.pairs.find((p) => p.taskId === 'tsk_audit_trend')!;
    expect(pair.reworkCount).toBe(9);
    expect(pair.auditHistory).toHaveLength(GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS);
    expect(pair.auditHistory).toEqual([
      { round: 3, verb: 'REWORK', p0: 7, p1: 3 },
      { round: 4, verb: 'REWORK', p0: 6, p1: 4 },
      { round: 5, verb: 'REWORK', p0: 5, p1: 5 },
      { round: 6, verb: 'REWORK', p0: 4, p1: 6 },
      { round: 7, verb: 'REWORK', p0: 3, p1: 7 },
      { round: 8, verb: 'REWORK', p0: 2, p1: 8 },
      { round: 9, verb: 'REWORK', p0: 1, p1: 9 },
      { round: 10, verb: 'PASS', p0: 0, p1: 1 },
    ]);

    // Fallback when only lastVerdict is present on state (without task_pair_events rows):
    store.savePair('proj', makePairState({
      taskId: 'tsk_verdict_fallback',
      status: 'rework',
      round: 2,
      lastVerdict: {
        verb: 'REWORK',
        counts: { P0: 3, P1: 2, P2: 0, P3: 0, P4: 0 },
        judgement: 'consistent',
        round: 2,
      },
      updatedAt: 9500,
    }));
    const fallbackPair = buildGlobalTaskFleetSnapshotPayload(10_000).pairs.find((p) => p.taskId === 'tsk_verdict_fallback')!;
    expect(fallbackPair.reworkCount).toBe(1);
    expect(fallbackPair.auditHistory).toEqual([{ round: 2, verb: 'REWORK', p0: 3, p1: 2 }]);
  });

  it('preserves cumulative reworkCount and latest 8 verdicts across 620+ CHECK bursts, applied unusual verdicts, Brain reopen, and event pruning', () => {
    const taskId = 'tsk_burst_620';
    let ts = 10_000;
    store.savePair('proj', makePairState({
      taskId,
      status: 'passed',
      round: 21,
      reworkCount: 21,
      auditHistory: [
        { round: 14, verb: 'REWORK', p0: 8, p1: 1 },
        { round: 15, verb: 'REWORK', p0: 7, p1: 1 },
        { round: 16, verb: 'REWORK', p0: 6, p1: 1 },
        { round: 17, verb: 'REWORK', p0: 5, p1: 1 },
        { round: 18, verb: 'REWORK', p0: 4, p1: 1 },
        { round: 19, verb: 'REWORK', p0: 3, p1: 1 },
        { round: 20, verb: 'REWORK', p0: 2, p1: 1 },
        { round: 21, verb: 'PASS', p0: 0, p1: 0 },
      ],
      lastVerdict: {
        verb: 'PASS',
        counts: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
        judgement: 'consistent',
        round: 21,
      },
      createdAt: 1000,
      updatedAt: 999_000,
    }));

    // 19 normal REWORK rounds + 1 applied unusual blockingMismatch REWORK (round 20) + 1 PASS (round 21),
    // each preceded by 30 CHECK events (> 620 total events), plus 1 Brain reopened REWORK and 500 trailing CHECKs:
    for (let r = 1; r <= 21; r += 1) {
      for (let c = 1; c <= 30; c += 1) {
        ts += 10;
        store.recordEvent({
          id: `ev-chk-${r}-${c}`,
          project: 'proj',
          taskId,
          writer: 'deck_sub_exec',
          role: 'executor',
          verb: 'CHECK',
          attrs: { box: 'implemented', items: '1' },
          effect: 'checklist_updated',
          unusual: false,
          source: 'marker',
          at: ts,
        });
      }
      ts += 10;
      const isPass = r === 21;
      store.recordEvent({
        id: `ev-aud-${r}`,
        project: 'proj',
        taskId,
        writer: 'deck_sub_aud',
        role: 'auditor',
        verb: isPass ? 'PASS' : 'REWORK',
        attrs: { __round: String(r), p0: isPass ? '0' : String(22 - r), p1: isPass ? '0' : '1' },
        effect: 'verdict',
        // Round 20 simulates an applied blockingMismatch verdict marked unusual=true yet effect='verdict':
        unusual: r === 20,
        source: 'mcp',
        fromStatus: 'in_audit',
        toStatus: isPass ? 'passed' : 'rework',
        at: ts,
      });
    }
    // Brain REWORK reopen on passed pair (effect='reopened') + ignored verdict_held + 500 trailing CHECKs:
    ts += 10;
    store.recordEvent({
      id: 'ev-brain-reopen',
      project: 'proj',
      taskId,
      writer: 'deck_proj_brain',
      role: 'brain',
      verb: 'REWORK',
      attrs: {},
      effect: 'reopened',
      unusual: false,
      source: 'mcp',
      fromStatus: 'passed',
      toStatus: 'rework',
      at: ts,
    });
    ts += 10;
    store.recordEvent({
      id: 'ev-held-pass-ignored',
      project: 'proj',
      taskId,
      writer: 'deck_sub_aud',
      role: 'auditor',
      verb: 'REWORK',
      attrs: { __round: '22', p0: '99', p1: '99' },
      effect: 'verdict_held',
      unusual: true,
      source: 'marker',
      at: ts,
    });
    for (let k = 1; k <= 500; k += 1) {
      ts += 10;
      store.recordEvent({
        id: `ev-tail-chk-${k}`,
        project: 'proj',
        taskId,
        writer: 'deck_sub_exec',
        role: 'executor',
        verb: 'CHECK',
        attrs: { box: 'implemented', items: '1' },
        effect: 'checklist_updated',
        unusual: false,
        source: 'marker',
        at: ts,
      });
    }

    const beforePrune = buildGlobalTaskFleetSnapshotPayload(ts + 1000).pairs.find((p) => p.taskId === taskId)!;
    // 20 verdict REWORKs (including unusual round 20) + 1 Brain reopened REWORK = 21:
    expect(beforePrune.reworkCount).toBe(21);
    expect(beforePrune.auditHistory).toEqual([
      { round: 14, verb: 'REWORK', p0: 8, p1: 1 },
      { round: 15, verb: 'REWORK', p0: 7, p1: 1 },
      { round: 16, verb: 'REWORK', p0: 6, p1: 1 },
      { round: 17, verb: 'REWORK', p0: 5, p1: 1 },
      { round: 18, verb: 'REWORK', p0: 4, p1: 1 },
      { round: 19, verb: 'REWORK', p0: 3, p1: 1 },
      { round: 20, verb: 'REWORK', p0: 2, p1: 1 },
      { round: 21, verb: 'PASS', p0: 0, p1: 0 },
    ]);

    // After event retention prune wipes task_pair_events, persisted TaskPairState still preserves reworkCount & auditHistory:
    store.prune(ts + 100 * 24 * 60 * 60 * 1000);
    expect(store.listEvents('proj', taskId, 10)).toHaveLength(0);
    const storedAfterPrune = store.getPair('proj', taskId)!;
    expect(storedAfterPrune).toBeDefined();
    const afterPrune = toGlobalTaskFleetSnapshotPair(storedAfterPrune);
    expect(afterPrune.reworkCount).toBe(21);
    expect(afterPrune.auditHistory).toEqual(beforePrune.auditHistory);
  });

  it('keeps full 550-char liveSummary for detail RPC while fleet snapshot and list summary remain capped', () => {
    const tailBlocked = 'BLOCKED_TAIL_SENTINEL_550';
    const longBlockedNote = `${'B'.repeat(550 - tailBlocked.length)}${tailBlocked}`;
    const blockedStored: StoredTaskPair = {
      project: 'proj',
      state: makePairState({
        taskId: 'tsk_long_blocked',
        status: 'working',
        flags: ['blocked'],
        blockedNote: longBlockedNote,
      }),
    };
    const blockedSnap = toGlobalTaskFleetSnapshotPair(blockedStored);
    const blockedFull = extractFullTaskPairLiveSummary(blockedStored);
    expect(blockedFull).toBe(longBlockedNote);
    expect(blockedFull).toContain(tailBlocked);
    expect(blockedSnap.liveSummary?.length).toBe(240);
    expect(formatCollabTaskShortSummary(blockedSnap.liveSummary)?.length).toBe(140);

    const execSess = 'deck_sub_long_progress';
    const tailProgress = 'PROGRESS_TAIL_SENTINEL_550';
    const longProgress = `${'P'.repeat(550 - tailProgress.length)}${tailProgress}`;
    try {
      timelineEmitter.emit(execSess, 'assistant.text', {
        text: longProgress,
        streaming: false,
      }, { ts: 5000, eventId: 'evt-long-progress-550' });
      const progStored: StoredTaskPair = {
        project: 'proj',
        state: makePairState({
          taskId: 'tsk_long_prog',
          executor: execSess,
          status: 'working',
          startedAt: 1000,
          createdAt: 1000,
          updatedAt: 5000,
        }),
      };
      const progSnap = toGlobalTaskFleetSnapshotPair(progStored);
      const progFull = extractFullTaskPairLiveSummary(progStored);
      expect(progFull).toBe(longProgress);
      expect(progFull).toContain(tailProgress);
      expect(progSnap.liveSummary?.length).toBe(240);
      expect(formatCollabTaskShortSummary(progSnap.liveSummary)?.length).toBe(140);
    } finally {
      timelineEmitter.forgetSession(execSess);
    }
  });

  it('backfills legacy pairs lacking reworkCount/auditHistory before prune and new verdicts across restarts and batched expiration', () => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const old89d = now - 89 * dayMs;
    const old85d = now - 85 * dayMs;

    // Case A: legacy pair without reworkCount/auditHistory + 3 old REWORK events -> direct prune() with no new verdict:
    store.savePair('proj', makePairState({
      taskId: 'tsk_legacy_direct_prune',
      status: 'in_audit',
      round: 4,
      material: { kind: 'dir', path: '/tmp/wt', at: now - 1000 },
      createdAt: old89d,
      updatedAt: now - 500,
    }));
    for (const [r, p0] of [[1, 4], [2, 3], [3, 2]] as const) {
      store.recordEvent({
        id: `ev-leg-a-${r}`,
        project: 'proj',
        taskId: 'tsk_legacy_direct_prune',
        writer: 'deck_sub_aud',
        role: 'auditor',
        verb: 'REWORK',
        attrs: { __round: String(r), p0: String(p0), p1: '0' },
        effect: 'verdict',
        unusual: false,
        source: 'mcp',
        fromStatus: 'in_audit',
        toStatus: 'rework',
        at: old89d + r * 1000,
      });
    }
    store.prune(now + 2 * dayMs);
    expect(store.listEvents('proj', 'tsk_legacy_direct_prune', 10)).toHaveLength(0);
    const afterDirectPrune = toGlobalTaskFleetSnapshotPair(store.getPair('proj', 'tsk_legacy_direct_prune')!);
    expect(afterDirectPrune.reworkCount).toBe(3);
    expect(afterDirectPrune.auditHistory).toEqual([
      { round: 1, verb: 'REWORK', p0: 4, p1: 0 },
      { round: 2, verb: 'REWORK', p0: 3, p1: 0 },
      { round: 3, verb: 'REWORK', p0: 2, p1: 0 },
    ]);

    // Case B: legacy pair + 3 old REWORK events (89d) -> direct applyTaskPairMarker(REWORK p0=1) + savePair(expectedRevision) -> prune():
    store.savePair('proj', makePairState({
      taskId: 'tsk_legacy_direct_marker',
      status: 'in_audit',
      round: 4,
      material: { kind: 'dir', path: '/tmp/wt', at: now - 1000 },
      createdAt: old89d,
      updatedAt: now - 500,
    }));
    for (const [r, p0] of [[1, 4], [2, 3], [3, 2]] as const) {
      store.recordEvent({
        id: `ev-leg-b-${r}`,
        project: 'proj',
        taskId: 'tsk_legacy_direct_marker',
        writer: 'deck_sub_aud',
        role: 'auditor',
        verb: 'REWORK',
        attrs: { __round: String(r), p0: String(p0), p1: '0' },
        effect: 'verdict',
        unusual: false,
        source: 'mcp',
        fromStatus: 'in_audit',
        toStatus: 'rework',
        at: old89d + r * 1000,
      });
    }
    const beforeDirectMarker = store.getPair('proj', 'tsk_legacy_direct_marker')!;
    const applied4 = applyTaskPairMarker(beforeDirectMarker.state, {
      verb: 'REWORK',
      knownVerb: 'REWORK',
      taskId: 'tsk_legacy_direct_marker',
      attrs: { blocking: 'P0', p0: '1' },
    }, {
      writer: 'deck_sub_aud',
      now,
      turnText: 'Summary: Round 4 blocker\n<!-- IMCODES_TASK REWORK tsk_legacy_direct_marker blocking=P0 p0=1 -->',
      fallbackBrain: 'deck_proj_brain',
    });
    store.savePair('proj', applied4.pair!, { expectedRevision: beforeDirectMarker.revision });
    store.prune(now + 2 * dayMs);
    expect(store.listEvents('proj', 'tsk_legacy_direct_marker', 10)).toHaveLength(0);
    const afterDirectMarkerPrune = toGlobalTaskFleetSnapshotPair(store.getPair('proj', 'tsk_legacy_direct_marker')!);
    expect(afterDirectMarkerPrune.reworkCount).toBe(4);
    expect(afterDirectMarkerPrune.auditHistory).toEqual([
      { round: 1, verb: 'REWORK', p0: 4, p1: 0 },
      { round: 2, verb: 'REWORK', p0: 3, p1: 0 },
      { round: 3, verb: 'REWORK', p0: 2, p1: 0 },
      { round: 4, verb: 'REWORK', p0: 1, p1: 0 },
    ]);

    // Case C: file-backed SQLite repeated restarts + batched event expiration:
    const dir = mkdtempSync(join(tmpdir(), 'pair-legacy-restart-'));
    const dbPath = join(dir, 'task-pairs.sqlite');
    let disk1: TaskPairStore | undefined;
    let disk2: TaskPairStore | undefined;
    let disk3: TaskPairStore | undefined;
    try {
      disk1 = new TaskPairStore(dbPath);
      disk1.savePair('proj', makePairState({
        taskId: 'tsk_legacy_disk',
        status: 'in_audit',
        round: 4,
        material: { kind: 'dir', path: '/tmp/wt', at: now - 1000 },
        createdAt: old89d,
        updatedAt: now - 500,
      }));
      disk1.recordEvent({
        id: 'ev-disk-1', project: 'proj', taskId: 'tsk_legacy_disk', writer: 'deck_sub_aud', role: 'auditor',
        verb: 'REWORK', attrs: { __round: '1', p0: '4', p1: '0' }, effect: 'verdict', unusual: false, source: 'mcp', at: old89d,
      });
      disk1.recordEvent({
        id: 'ev-disk-2', project: 'proj', taskId: 'tsk_legacy_disk', writer: 'deck_sub_aud', role: 'auditor',
        verb: 'REWORK', attrs: { __round: '2', p0: '3', p1: '0' }, effect: 'verdict', unusual: false, source: 'mcp', at: old89d + 1000,
      });
      disk1.recordEvent({
        id: 'ev-disk-3', project: 'proj', taskId: 'tsk_legacy_disk', writer: 'deck_sub_aud', role: 'auditor',
        verb: 'REWORK', attrs: { __round: '3', p0: '2', p1: '0' }, effect: 'verdict', unusual: false, source: 'mcp', at: old85d,
      });
      disk1.close();
      disk1 = undefined;

      // Restart #1 triggers startup backfill cleanly, then Restart #2 is idempotent:
      disk2 = new TaskPairStore(dbPath);
      disk2.close();
      disk2 = undefined;
      disk3 = new TaskPairStore(dbPath);
      // Batch 1 prune expires 89d events (ev-disk-1, ev-disk-2), keeping ev-disk-3 (85d):
      disk3.prune(now + 2 * dayMs);
      expect(disk3.listEvents('proj', 'tsk_legacy_disk', 10)).toHaveLength(1);
      // Round 4 REWORK arrives, then Batch 2 prune expires ev-disk-3:
      const prevDisk = disk3.getPair('proj', 'tsk_legacy_disk')!;
      const r4Disk = applyTaskPairMarker(prevDisk.state, {
        verb: 'REWORK', knownVerb: 'REWORK', taskId: 'tsk_legacy_disk', attrs: { blocking: 'P0', p0: '1' },
      }, { writer: 'deck_sub_aud', now: now + 3 * dayMs, fallbackBrain: 'deck_proj_brain' });
      disk3.savePair('proj', r4Disk.pair!, { expectedRevision: prevDisk.revision });
      disk3.prune(now + 6 * dayMs);
      expect(disk3.listEvents('proj', 'tsk_legacy_disk', 10)).toHaveLength(0);
      store = disk3;
      setTaskPairStoreForTests(disk3);
      disk3 = undefined;
      const finalDiskSnap = toGlobalTaskFleetSnapshotPair(store.getPair('proj', 'tsk_legacy_disk')!);
      expect(finalDiskSnap.reworkCount).toBe(4);
      expect(finalDiskSnap.auditHistory).toEqual([
        { round: 1, verb: 'REWORK', p0: 4, p1: 0 },
        { round: 2, verb: 'REWORK', p0: 3, p1: 0 },
        { round: 3, verb: 'REWORK', p0: 2, p1: 0 },
        { round: 4, verb: 'REWORK', p0: 1, p1: 0 },
      ]);
    } finally {
      disk1?.close();
      disk2?.close();
      disk3?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
