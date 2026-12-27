import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  getTransportQueueStore,
  resetTransportQueueStoreForTests,
  SESSION_COMMAND_LEDGER_TTL_MS,
  shouldQuarantineUnrestorableQueueSession,
  TransportQueueStore,
} from '../../src/daemon/transport-queue-store.js';
import {
  buildTransportQueueSnapshot,
  reconcileObsoleteSupervisionQueueFailures,
  resolveLegacySupervisionQueueReference,
  shouldDismissObsoleteSupervisionQueueEntry,
} from '../../src/daemon/transport-queue-projection.js';
import {
  deterministicAutomaticAuditDeliveryMessageId,
  deterministicSendMessageId,
} from '../../shared/send-message-id.js';
import {
  getSupervisionTaskRegistry,
  resetSupervisionTaskRegistryForTests,
} from '../../src/daemon/supervision-state-store.js';
import { retireExactSupersededAuditDelivery } from '../../src/daemon/supervision-registry-port.js';
import {
  TASK_PAIR_ENDED_PAIR_NOTICE_REASONS,
  TASK_PAIR_NON_GIT_FINISH_NOTICE_REASON,
  TASK_PAIR_NUDGE_ID_PREFIX,
  TASK_PAIR_PASS_DONE_NOTICE_REASON,
} from '../../shared/task-pair.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

let dir: string;
let store: TransportQueueStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'imcodes-transport-queue-'));
  store = new TransportQueueStore({ dbPath: join(dir, 'queue.sqlite') });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('TransportQueueStore', () => {
  it('projects only whitelisted append policy from matching private material, including restart and fallback updates', () => {
    const recipient = { sessionInstanceId: 'policy-instance', runtimeEpoch: 'policy-epoch' };
    store.enqueue({ sessionName: 'policy-target', clientMessageId: 'policy-id', text: 'original', recipient,
      privateMaterialJson: JSON.stringify({ text: 'original', deliveryMode: 'append', providerText: 'PRIVATE', sharedMachineAuthority: 'PRIVATE' }) });
    const before = store.readSnapshotForRecipient('policy-target', recipient);
    expect(before.pendingMessageEntries[0]).toMatchObject({ deliveryMode: 'append', text: 'original' });
    expect(JSON.stringify(before)).not.toContain('PRIVATE');
    const lease = store.markHandoffInFlight('policy-target', ['policy-id'], undefined, undefined, recipient);
    store.releaseHandoff('policy-target', lease[0]!.handoffId, ['policy-id']);
    store.markAppendFallback('policy-target', 'policy-id', 'unsupported', recipient);
    const fallback = store.readSnapshotForRecipient('policy-target', recipient);
    expect(fallback.pendingMessageEntries[0]).toMatchObject({ deliveryMode: 'append', appendFallbackReason: 'unsupported' });
    expect(fallback.pendingMessageVersion).toBeGreaterThan(before.pendingMessageVersion);
    expect(store.readSnapshotForRecipient('policy-target', { ...recipient, runtimeEpoch: 'new-epoch' }).pendingMessageEntries).toEqual([]);
    store.close();
    store = new TransportQueueStore({ dbPath: join(dir, 'queue.sqlite') });
    expect(store.readSnapshotForRecipient('policy-target', recipient).pendingMessageEntries[0]).toMatchObject({ deliveryMode: 'append', appendFallbackReason: 'unsupported' });
    store.enqueue({ sessionName: 'policy-target', clientMessageId: 'unknown-policy', text: 'safe', recipient,
      privateMaterialJson: JSON.stringify({ text: 'safe', deliveryMode: 'future', appendFallbackReason: 'future' }) });
    const unknown = store.readSnapshotForRecipient('policy-target', recipient).pendingMessageEntries.find((entry) => entry.clientMessageId === 'unknown-policy');
    expect(unknown).not.toHaveProperty('deliveryMode');
    expect(unknown).not.toHaveProperty('appendFallbackReason');
  });

  it('resolves the default database from the isolated home at construction time', () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), 'imcodes-queue-home-'));
    const previous = {
      vitest: process.env.VITEST,
      imcodesHome: process.env.IMCODES_HOME,
    };
    try {
      delete process.env.VITEST;
      process.env.IMCODES_HOME = join(isolatedHome, '.imcodes');
      const isolatedStore = new TransportQueueStore();
      isolatedStore.close();
      expect(existsSync(join(isolatedHome, '.imcodes', 'transport-queue.sqlite'))).toBe(true);
    } finally {
      if (previous.vitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = previous.vitest;
      if (previous.imcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = previous.imcodesHome;
      rmSync(isolatedHome, { recursive: true, force: true });
    }
  });

  it('durably claims a cron occurrence once across concurrent stores and restart', () => {
    const executionId = 'exec-restart-window-1';
    expect(store.claimCronDispatch('job-restart-window', executionId, 1_000)).toBe(true);
    expect(store.claimCronDispatch('job-restart-window', executionId, 2_000)).toBe(false);

    const restarted = new TransportQueueStore({ dbPath: join(dir, 'queue.sqlite') });
    try {
      expect(restarted.claimCronDispatch('job-restart-window', executionId, 3_000)).toBe(false);
      // The key includes the schedule id, so a different job's occurrence is
      // not accidentally suppressed by a reused execution id.
      expect(restarted.claimCronDispatch('another-job', executionId, 3_000)).toBe(true);
    } finally {
      restarted.close();
    }
  });

  it('durably claims a session.send commandId once, across restart, until retention expires', () => {
    expect(store.claimSessionCommand('deck_a', 'cmd-1', 1_000)).toBe(true);
    expect(store.claimSessionCommand('deck_a', 'cmd-1', 2_000)).toBe(false);
    // Scoped per session, and a blank id is never blocked.
    expect(store.claimSessionCommand('deck_b', 'cmd-1', 2_000)).toBe(true);
    expect(store.claimSessionCommand('deck_a', '', 2_000)).toBe(true);

    const restarted = new TransportQueueStore({ dbPath: join(dir, 'queue.sqlite') });
    try {
      expect(restarted.claimSessionCommand('deck_a', 'cmd-1', 3_000)).toBe(false);
      // Past the retention window the id is accepted again and re-armed.
      const later = 3_000 + SESSION_COMMAND_LEDGER_TTL_MS + 1;
      expect(restarted.claimSessionCommand('deck_a', 'cmd-1', later)).toBe(true);
      expect(restarted.claimSessionCommand('deck_a', 'cmd-1', later + 1)).toBe(false);
    } finally {
      restarted.close();
    }
  });

  it('only one of two processes sharing the database wins a session command claim', () => {
    // The daemon and a helper process (MCP/CLI) open the same sqlite file.
    const other = new TransportQueueStore({ dbPath: join(dir, 'queue.sqlite') });
    try {
      const results = [
        store.claimSessionCommand('deck_race', 'cmd-race', 5_000),
        other.claimSessionCommand('deck_race', 'cmd-race', 5_000),
        store.claimSessionCommand('deck_race', 'cmd-race', 5_001),
        other.claimSessionCommand('deck_race', 'cmd-race', 5_001),
      ];
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(results[0]).toBe(true);
    } finally {
      other.close();
    }
  });

  it('keeps a session command claimed exactly until the retention boundary, and pruning never evicts a live claim', () => {
    expect(store.claimSessionCommand('deck_ttl', 'cmd-edge', 10_000)).toBe(true);
    // Still inside retention at the boundary.
    expect(store.claimSessionCommand('deck_ttl', 'cmd-edge', 10_000 + SESSION_COMMAND_LEDGER_TTL_MS)).toBe(false);
    // A fresh claim made later survives a prune triggered by an unrelated claim.
    const later = 10_000 + SESSION_COMMAND_LEDGER_TTL_MS - 1_000;
    expect(store.claimSessionCommand('deck_ttl', 'cmd-fresh', later)).toBe(true);
    expect(store.claimSessionCommand('deck_ttl', 'cmd-other', later + 11 * 60 * 1000)).toBe(true);
    expect(store.claimSessionCommand('deck_ttl', 'cmd-fresh', later + 11 * 60 * 1000 + 1)).toBe(false);
    // Past retention the original is accepted again.
    expect(store.claimSessionCommand('deck_ttl', 'cmd-edge', 10_001 + SESSION_COMMAND_LEDGER_TTL_MS + 1)).toBe(true);
  });

  it('drops an unrestorable queue once the bounded retry threshold is reached', () => {
    const sessionName = 'deck_queue_orphan_fixture';
    store.enqueue({ sessionName, clientMessageId: 'orphan-1', text: 'orphan' });
    expect(store.listLiveQueueSessions()).toEqual([
      expect.objectContaining({ sessionName, pendingCount: 1 }),
    ]);
    expect(shouldQuarantineUnrestorableQueueSession(1)).toBe(false);
    expect(shouldQuarantineUnrestorableQueueSession(2)).toBe(false);
    expect(shouldQuarantineUnrestorableQueueSession(3)).toBe(true);
    store.dropUnrestorableSession(sessionName);
    expect(store.listLiveQueueSessions()).toEqual([]);
    expect(store.readSnapshot(sessionName).pendingMessageEntries).toEqual([]);
  });

  it('reconciles queued and terminal orphan rows as one bounded quarantine unit', () => {
    const sessionName = 'deck_queue_orphan_mixed';
    store.enqueue({ sessionName, clientMessageId: 'queued', text: 'queued' });
    store.enqueue({ sessionName, clientMessageId: 'failed', text: 'failed' });
    store.markFailed(sessionName, 'failed', 'expired');
    expect(store.listQueueSessionsForReconciliation()).toEqual([
      expect.objectContaining({ sessionName, pendingCount: 2 }),
    ]);
    const scans: number[] = [];
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const candidates = store.listQueueSessionsForReconciliation()
        .filter((candidate) => candidate.sessionName === sessionName);
      scans.push(candidates.length);
      if (attempt === 3) store.dropUnrestorableSession(sessionName);
    }
    expect(scans).toEqual([1, 1, 1, 0]);
    expect(store.readSnapshot(sessionName).pendingMessageEntries).toEqual([]);
    expect(store.readSnapshot(sessionName).failedMessageEntries).toEqual([]);
  });

  it('includes terminal failed rows when reconciling an orphan session', () => {
    const sessionName = 'deck_queue_orphan_failed_fixture';
    store.enqueue({ sessionName, clientMessageId: 'orphan-failed', text: 'orphan' });
    store.markFailed(sessionName, 'orphan-failed', 'dispatch_failed');
    expect(store.listLiveQueueSessions()).toEqual([]);
    expect(store.listQueueSessionsForReconciliation()).toEqual([
      expect.objectContaining({ sessionName, pendingCount: 1 }),
    ]);
  });

  it('coalesces pending cron fires by schedule id and exposes durable queue age', () => {
    const sessionName = 'deck_cron_coalesce';
    store.enqueue({ sessionName, clientMessageId: 'cron-1', commandId: 'cron:schedule-1:exec-1', text: 'first', now: 100 });
    store.enqueue({ sessionName, clientMessageId: 'cron-2', commandId: 'cron:schedule-1:exec-2', text: 'second', now: 200 });

    expect(store.readSnapshot(sessionName).pendingMessageEntries.map((entry) => entry.clientMessageId))
      .toEqual(['cron-2']);
    expect(store.readSnapshot(sessionName).failedMessageEntries).toEqual([
      expect.objectContaining({ clientMessageId: 'cron-1', dropReason: 'superseded' }),
    ]);
    expect(store.listLiveQueueSessions()).toEqual([
      { sessionName, pendingCount: 1, oldestQueuedAt: 200 },
    ]);
  });

  it('expires stale delegation rows once and returns them for a sender notice', () => {
    const sessionName = 'deck_sub_stale_target';
    const text = '<imcodes-agent-delegation-sender-v1>\nMessage from IM.codes session: deck_brain\n\nold work';
    store.enqueue({ sessionName, clientMessageId: 'stale-1', commandId: 'stale-1', text, now: 1_000 });
    expect(store.expireStaleDelegationEntries(5_000, 2_000)).toEqual([
      expect.objectContaining({ sessionName, clientMessageId: 'stale-1', text }),
    ]);
    expect(store.expireStaleDelegationEntries(6_000, 2_000)).toEqual([]);
    expect(store.readSnapshot(sessionName).pendingMessageEntries).toEqual([]);
    expect(store.readSnapshot(sessionName).failedMessageEntries).toEqual([
      expect.objectContaining({ clientMessageId: 'stale-1', dropReason: 'stale_expired' }),
    ]);
  });

  it('CAS-retires the exact stale audit recipient and defeats a late old-generation enqueue', () => {
    const sessionName = 'deck_sub_stale_auditor';
    const assignmentId = 'asg_e7r';
    const attemptId = 'auto-audit-c73d9296ca7a631a8d5ff136';
    const clientMessageId = deterministicAutomaticAuditDeliveryMessageId(assignmentId, attemptId, 1);
    const stale = { sessionInstanceId: 'instance-auditor', runtimeEpoch: 'epoch-stale' };
    const restarted = { sessionInstanceId: stale.sessionInstanceId, runtimeEpoch: 'epoch-restarted' };
    const foreign = { sessionInstanceId: 'instance-foreign', runtimeEpoch: 'epoch-stale' };

    expect(retireExactSupersededAuditDelivery(store, {
      sessionName, messageId: clientMessageId, recipient: stale,
    })).toBe(true);
    expect(store.enqueue({
      sessionName, recipient: stale, clientMessageId, text: 'late stale audit delivery', now: 110,
      privateMaterialJson: JSON.stringify({ text: 'late stale audit delivery' }),
    })).toMatchObject({ source: 'enqueue_cancelled', pendingMessageEntries: [] });
    expect(store.enqueue({
      sessionName, recipient: restarted, clientMessageId, text: 'late restarted audit delivery', now: 120,
      privateMaterialJson: JSON.stringify({ text: 'late restarted audit delivery' }),
    })).toMatchObject({ source: 'enqueue_cancelled', pendingMessageEntries: [] });
    const reboundMessageId = deterministicAutomaticAuditDeliveryMessageId(assignmentId, attemptId, 2);
    expect(store.enqueue({
      sessionName, recipient: restarted, clientMessageId: reboundMessageId,
      text: 'generation-bound rebound delivery', now: 125,
      privateMaterialJson: JSON.stringify({ text: 'generation-bound rebound delivery' }),
    })).toMatchObject({ source: 'enqueue', pendingMessageEntries: [
      expect.objectContaining({ clientMessageId: reboundMessageId }),
    ] });
    expect(store.cancelQueuedMessage(sessionName, clientMessageId, foreign, 130).status)
      .toBe('identity_mismatch');
    expect(store.readSnapshotForRecipient(sessionName, stale).pendingMessageEntries).toEqual([]);
  });

  it('derives the queue action matrix only from typed durable supervision references', () => {
    const integration = {
      kind: 'exact_integration' as const, taskId: 'tsk_done', assignmentId: 'asg_owner', revision: 'rev-1',
    };
    const blocker = {
      kind: 'implementation_blocker' as const, taskId: 'tsk_wait', assignmentId: 'asg_worker',
      revision: 'rev-1',
      exactError: 'waiting for Brain',
    };

    expect(shouldDismissObsoleteSupervisionQueueEntry(integration!, {
      taskId: 'tsk_done', status: 'finalized', currentRevision: 'rev-1',
      assignments: [{
        taskId: 'tsk_done', assignmentId: 'asg_owner', status: 'finalized', auditRevision: 'rev-1',
      }],
    })).toBe(true);
    expect(shouldDismissObsoleteSupervisionQueueEntry(integration!, {
      taskId: 'tsk_done', status: 'ready_for_integration', currentRevision: 'rev-1',
      assignments: [{
        taskId: 'tsk_done', assignmentId: 'asg_owner', status: 'ready_for_integration', auditRevision: 'rev-1',
      }],
    })).toBe(false);
    expect(shouldDismissObsoleteSupervisionQueueEntry(integration!, {
      taskId: 'tsk_done', status: 'ready_for_integration', currentRevision: 'rev-2',
      assignments: [{
        taskId: 'tsk_done', assignmentId: 'asg_owner', status: 'ready_for_integration', auditRevision: 'rev-2',
      }],
    })).toBe(true);
    expect(shouldDismissObsoleteSupervisionQueueEntry(blocker!, {
      taskId: 'tsk_wait', status: 'implementing', currentRevision: 'rev-1',
      assignments: [{
        taskId: 'tsk_wait', assignmentId: 'asg_worker', status: 'implementing', blocker: 'waiting for Brain',
      }],
    })).toBe(false);
    expect(shouldDismissObsoleteSupervisionQueueEntry(blocker!, {
      taskId: 'tsk_wait', status: 'rework', currentRevision: 'rev-2',
      assignments: [{
        taskId: 'tsk_wait', assignmentId: 'asg_worker', status: 'implementing', blocker: 'new audit REWORK',
      }],
    })).toBe(true);
    expect(shouldDismissObsoleteSupervisionQueueEntry(blocker!, {
      taskId: 'tsk_wait', status: 'implementing', currentRevision: 'rev-2',
      assignments: [{
        taskId: 'tsk_wait', assignmentId: 'asg_worker', status: 'implementing',
        auditRevision: 'rev-1', blocker: 'waiting for Brain',
      }],
    }), 'an old structured blocker cannot survive a successor revision').toBe(true);
    expect(shouldDismissObsoleteSupervisionQueueEntry(integration!, undefined)).toBe(false);
  });

  it('durably dismisses only obsolete supervision failures and is version-idempotent on restart/replay', () => {
    const obsoleteText = [
      '[Daemon-resolved exact PASS integration]',
      'taskId=tsk_finalized',
      'assignmentId=asg_finalized',
      'revision=rev-final',
    ].join('\n');
    for (const [id, text, supervisionReference] of [
      ['obsolete', 'wording is not queue authority', {
        kind: 'exact_integration', taskId: 'tsk_finalized', assignmentId: 'asg_finalized', revision: 'rev-final',
      }],
      ['live', 'this body can change without changing lifecycle', {
        kind: 'exact_integration', taskId: 'tsk_live', assignmentId: 'asg_live', revision: 'rev-live',
      }],
      ['ordinary', obsoleteText, undefined],
    ] as const) {
      store.enqueue({
        sessionName: 'deck', clientMessageId: id, text, privateMaterialJson: JSON.stringify({ text }),
        ...(supervisionReference ? { supervisionReference } : {}),
      });
      store.markFailed('deck', id, 'expired');
    }
    const lookup = (taskId: string) => taskId === 'tsk_finalized'
      ? {
          taskId, status: 'finalized', currentRevision: 'rev-final',
          assignments: [{
            taskId, assignmentId: 'asg_finalized', status: 'finalized', auditRevision: 'rev-final',
          }],
        }
      : taskId === 'tsk_live'
        ? {
            taskId, status: 'ready_for_integration', currentRevision: 'rev-live',
            assignments: [{
              taskId, assignmentId: 'asg_live', status: 'ready_for_integration', auditRevision: 'rev-live',
            }],
          }
        : undefined;

    const before = store.readSnapshot('deck');
    expect(reconcileObsoleteSupervisionQueueFailures(store, before, lookup)).toBe(true);
    const after = store.readSnapshot('deck');
    expect(after.pendingMessageVersion).toBeGreaterThan(before.pendingMessageVersion);
    expect(after.failedMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['live', 'ordinary']);
    expect(store.readPrivateDispatchMaterial('deck', 'obsolete')).toBeUndefined();

    const replayVersion = after.pendingMessageVersion;
    store.close();
    store = new TransportQueueStore({ dbPath: join(dir, 'queue.sqlite') });
    const afterRestart = store.readSnapshot('deck');
    expect(afterRestart.failedMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['live', 'ordinary']);
    expect(reconcileObsoleteSupervisionQueueFailures(store, afterRestart, lookup)).toBe(false);
    expect(store.readSnapshot('deck').pendingMessageVersion).toBe(replayVersion);
    expect(afterRestart.failedMessageEntries.find((entry) => entry.clientMessageId === 'live')?.supervisionReference)
      .toEqual({ kind: 'exact_integration', taskId: 'tsk_live', assignmentId: 'asg_live', revision: 'rev-live' });
  });

  it('attaches deterministic supervision authority to a legacy row without overwriting conflicts', () => {
    store.enqueue({ sessionName: 'deck', clientMessageId: 'legacy', text: 'old wording' });
    const reference = {
      kind: 'exact_integration' as const, taskId: 'tsk_done', assignmentId: 'asg_owner', revision: 'rev-1',
    };
    expect(store.attachSupervisionReference('deck', 'legacy', reference, 200)).toBe(true);
    expect(store.attachSupervisionReference('deck', 'legacy', reference, 201)).toBe(true);
    expect(store.readSnapshot('deck').pendingMessageEntries[0]?.supervisionReference).toEqual(reference);
    expect(() => store.attachSupervisionReference('deck', 'legacy', {
      ...reference, revision: 'other-revision',
    }, 202)).toThrow('supervision reference mismatch');
  });

  it('migrates an existing queue database to the structured supervision column on restart', () => {
    const dbPath = join(dir, 'queue.sqlite');
    store.close();
    const legacy = new DatabaseSync(dbPath);
    legacy.exec('ALTER TABLE queue_entries DROP COLUMN supervision_reference_json');
    legacy.close();
    store = new TransportQueueStore({ dbPath });

    const reference = {
      kind: 'exact_integration' as const, taskId: 'tsk_restart', assignmentId: 'asg_restart', revision: 'rev-1',
    };
    store.enqueue({ sessionName: 'deck', clientMessageId: 'after-upgrade', text: 'display', supervisionReference: reference });
    expect(store.readSnapshot('deck').pendingMessageEntries[0]?.supervisionReference).toEqual(reference);
  });

  it('recovers legacy exact-integration and no-progress rows from deterministic ids, never prose', () => {
    const task = {
      taskId: 'tsk_legacy', status: 'finalized', currentRevision: 'rev-1',
      assignments: [{
        taskId: 'tsk_legacy', assignmentId: 'asg_owner', role: 'integration_owner', status: 'finalized',
        auditRevision: 'rev-1', auditAttemptId: 'attempt-1',
      }, {
        taskId: 'tsk_legacy', assignmentId: 'asg_worker', role: 'implementer', status: 'rework',
        auditRevision: 'rev-1',
      }],
      auditReceipts: [{ revision: 'rev-1', attemptId: 'attempt-1' }],
    };
    const integrationId = deterministicSendMessageId('auto-integration:asg_owner:rev-1:attempt-1');
    expect(resolveLegacySupervisionQueueReference(integrationId, [task])).toEqual({
      kind: 'exact_integration', taskId: 'tsk_legacy', assignmentId: 'asg_owner', revision: 'rev-1',
    });
    const fingerprint = createHash('sha256').update(JSON.stringify({
      taskId: 'tsk_legacy', assignmentId: 'asg_worker', revision: 'rev-1', status: 'implementing',
      exactError: 'implementation heartbeat completed without durable progress or structured escalation',
    })).digest('hex');
    expect(resolveLegacySupervisionQueueReference(
      deterministicSendMessageId(`implementation-blocker:${fingerprint}`), [task],
    )).toEqual({
      kind: 'implementation_blocker', taskId: 'tsk_legacy', assignmentId: 'asg_worker',
      revision: 'rev-1',
      exactError: 'implementation heartbeat completed without durable progress or structured escalation',
    });
    const exhaustedError = 'implementation continuation budget exhausted without authoritative work activity or structured escalation';
    const exhaustedFingerprint = createHash('sha256').update(JSON.stringify({
      taskId: 'tsk_legacy', assignmentId: 'asg_worker', revision: 'rev-1', status: 'implementing',
      exactError: exhaustedError,
    })).digest('hex');
    expect(resolveLegacySupervisionQueueReference(
      deterministicSendMessageId(`implementation-blocker:${exhaustedFingerprint}`), [task],
    )).toEqual({
      kind: 'implementation_blocker', taskId: 'tsk_legacy', assignmentId: 'asg_worker',
      revision: 'rev-1', exactError: exhaustedError,
    });
    expect(resolveLegacySupervisionQueueReference('send_message_00000000-0000-5000-a000-000000000000', [task]))
      .toBeUndefined();
  });

  it('does not project a message the provider already received as still queued', () => {
    resetTransportQueueStoreForTests();
    try {
      const queue = getTransportQueueStore();
      queue.enqueue({ sessionName: 'ghost-projection', clientMessageId: 'delivered-long-ago', text: 'old', now: 100 });
      queue.enqueue({ sessionName: 'ghost-projection', clientMessageId: 'really-queued', text: 'new', now: 101 });
      // Ghost as older builds left it: delivery record written, row not removed.
      (queue as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db.prepare(`
        INSERT INTO queue_delivery_tombstones (session_name, queue_epoch, client_message_id, delivery_frame_id, created_at)
        VALUES ('ghost-projection', (SELECT queue_epoch FROM queue_meta WHERE session_name = 'ghost-projection'),
          'delivered-long-ago', 'frame', 150)`).run();
      const before = queue.readSnapshot('ghost-projection').pendingMessageVersion;

      const projected = buildTransportQueueSnapshot('ghost-projection', 'test');
      expect(projected.pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['really-queued']);
      expect(projected.pendingMessageVersion).toBeGreaterThan(before);
    } finally {
      resetTransportQueueStoreForTests();
    }
  });

  it('wires terminal-task retirement through the production snapshot boundary', () => {
    resetTransportQueueStoreForTests();
    resetSupervisionTaskRegistryForTests();
    try {
      const queue = getTransportQueueStore();
      const registry = getSupervisionTaskRegistry();
      const created = registry.createOrGet({
        semanticTaskKey: 'terminal-queue-projection',
        projectName: 'queue-test',
        classification: 'independent_top_level',
        objective: 'prove terminal queue projection cleanup',
        currentRevision: 'terminal-rev',
      });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error(created.reason);
      const assigned = registry.createAssignment({
        taskId: created.value.taskId,
        role: 'integration_owner',
        identity: {
          sessionName: 'queue-owner', sessionInstanceId: 'queue-owner-instance', runtimeEpoch: 'queue-owner-epoch',
          agentType: 'codex-sdk', providerFamily: 'openai',
        },
        auditRevision: 'terminal-rev',
      });
      expect(assigned.ok).toBe(true);
      if (!assigned.ok) throw new Error(assigned.reason);
      expect(registry.updateTask({ taskId: created.value.taskId, status: 'cancelled' }).ok).toBe(true);

      const text = [
        '[Daemon-resolved exact PASS integration]',
        `taskId=${created.value.taskId}`,
        `assignmentId=${assigned.value.assignmentId}`,
        'revision=terminal-rev',
      ].join('\n');
      queue.enqueue({
        sessionName: 'queue-target', clientMessageId: 'terminal-card', text,
        supervisionReference: {
          kind: 'exact_integration', taskId: created.value.taskId,
          assignmentId: assigned.value.assignmentId, revision: 'terminal-rev',
        },
      });
      queue.markFailed('queue-target', 'terminal-card', 'expired');
      const beforeVersion = queue.readSnapshot('queue-target').pendingMessageVersion;

      expect(buildTransportQueueSnapshot('queue-target', 'test').failedMessageEntries).toEqual([]);
      const afterVersion = queue.readSnapshot('queue-target').pendingMessageVersion;
      expect(afterVersion).toBeGreaterThan(beforeVersion);
      expect(buildTransportQueueSnapshot('queue-target', 'test').failedMessageEntries).toEqual([]);
      expect(queue.readSnapshot('queue-target').pendingMessageVersion).toBe(afterVersion);
    } finally {
      resetTransportQueueStoreForTests();
      resetSupervisionTaskRegistryForTests();
    }
  });

  it('scrubs only orphaned peer-audit rows and preserves ordinary queued work', () => {
    store.enqueue({
      sessionName: 'deck',
      clientMessageId: 'audit-queued',
      text: 'private audit brief',
      privateMaterialJson: JSON.stringify({
        text: 'private audit brief',
        peerAudit: { contractVersion: 'peer_audit_v1', attemptHash: 'attempt-hash' },
      }),
      now: 100,
    });
    store.enqueue({
      sessionName: 'deck',
      clientMessageId: 'ordinary-queued',
      text: 'ordinary user task',
      privateMaterialJson: JSON.stringify({ text: 'ordinary user task' }),
      now: 101,
    });

    expect(store.scrubPeerAuditOrphans('deck', 200)).toEqual(['audit-queued']);
    expect(store.readSnapshot('deck').pendingMessageEntries.map((entry) => entry.clientMessageId))
      .toEqual(['ordinary-queued']);
    expect(store.readPrivateDispatchMaterial('deck', 'audit-queued')).toBeUndefined();
    expect(store.readPrivateDispatchMaterial('deck', 'ordinary-queued')).toContain('ordinary user task');
    expect(store.scrubPeerAuditOrphans('deck', 201)).toEqual([]);
  });

  it('persists live entries in SQLite snapshots with transaction-generated versions', () => {
    const first = store.enqueue({
      sessionName: 'deck',
      clientMessageId: 'msg-1',
      commandId: 'cmd-1',
      text: 'hello\n\nworld',
      now: 100,
    });
    expect(first.pendingMessageVersion).toBe(1);
    expect(first.pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['msg-1']);
    expect(first.pendingMessageEntries[0]?.text).toBe('hello\n\nworld');
    expect(first.pendingMessageEntries[0]?.commandId).toBe('cmd-1');

    const second = store.enqueue({
      sessionName: 'deck',
      clientMessageId: 'msg-2',
      text: 'second',
      now: 200,
    });
    expect(second.queueEpoch).toBe(first.queueEpoch);
    expect(second.queueAuthorityId).toBe(first.queueAuthorityId);
    expect(second.pendingMessageVersion).toBe(2);
  });

  it('preserves duplicate, multiline, blank-line, and leading/trailing-space text losslessly by id', () => {
    const firstText = '  same text\n\nwith blank line  ';
    const secondText = '  same text\n\nwith blank line  ';
    store.enqueue({ sessionName: 'deck', clientMessageId: 'msg-1', text: firstText, now: 100 });
    const snapshot = store.enqueue({ sessionName: 'deck', clientMessageId: 'msg-2', text: secondText, now: 101 });

    expect(snapshot.pendingMessageEntries.map((entry) => [entry.clientMessageId, entry.text])).toEqual([
      ['msg-1', firstText],
      ['msg-2', secondText],
    ]);

    const edited = store.edit('deck', 'msg-1', '\n edited text with trailing space \n', 200);
    expect(edited.pendingMessageEntries.find((entry) => entry.clientMessageId === 'msg-1')?.text)
      .toBe('\n edited text with trailing space \n');
    expect(edited.pendingMessageEntries.find((entry) => entry.clientMessageId === 'msg-2')?.text)
      .toBe(secondText);
  });

  it('sorts front placement before normal entries by persisted ordering', () => {
    store.enqueue({ sessionName: 'deck', clientMessageId: 'normal', text: 'normal', now: 100 });
    const snapshot = store.enqueue({
      sessionName: 'deck',
      clientMessageId: 'front',
      text: 'front',
      placement: 'front',
      now: 200,
    });
    expect(snapshot.pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['front', 'normal']);
  });

  it('marks handoff in-flight without deleting the entry and exposes private material only to handoff callers', () => {
    store.enqueue({
      sessionName: 'deck',
      clientMessageId: 'msg-1',
      text: 'secret dispatch',
      privateMaterialJson: JSON.stringify({ messagePreamble: 'private', daemonPath: '/tmp/secret' }),
      now: 100,
    });

    const handoff = store.markHandoffInFlight('deck', ['msg-1'], 60_000, 200);
    expect(handoff).toHaveLength(1);
    expect(handoff[0]?.entry.status).toBe('handoff_inflight');
    expect(handoff[0]?.privateMaterialJson).toContain('private');

    const snapshot = store.readSnapshot('deck');
    expect(snapshot.pendingMessageEntries[0]?.clientMessageId).toBe('msg-1');
    expect(JSON.stringify(snapshot)).not.toContain('daemonPath');
    expect(JSON.stringify(snapshot)).not.toContain('messagePreamble');
  });

  it('releases only the matching handoff back to the queued state', () => {
    store.enqueue({ sessionName: 'deck', clientMessageId: 'msg-1', text: 'first', now: 100 });
    store.enqueue({ sessionName: 'deck', clientMessageId: 'msg-2', text: 'second', now: 101 });
    const handoff = store.markHandoffInFlight('deck', ['msg-1'], 60_000, 200);
    expect(store.markHandoffInFlight('deck', ['msg-1'], 60_000, 201)).toEqual([]);

    const unchanged = store.releaseHandoff('deck', 'wrong-handoff', ['msg-1'], 202);
    expect(unchanged.pendingMessageEntries[0]?.status).toBe('handoff_inflight');

    const released = store.releaseHandoff('deck', handoff[0]!.handoffId, ['msg-1'], 203);
    expect(released.pendingMessageEntries).toEqual([
      expect.objectContaining({ clientMessageId: 'msg-1', status: 'queued' }),
      expect.objectContaining({ clientMessageId: 'msg-2', status: 'queued' }),
    ]);
  });

  it('recovers private dispatch material from SQLite and fails closed when it is missing', () => {
    store.enqueue({
      sessionName: 'deck',
      clientMessageId: 'msg-private',
      text: 'recoverable text',
      privateMaterialJson: JSON.stringify({
        text: 'recoverable text',
        messagePreamble: 'private preamble',
        attachmentRefs: [{ daemonPath: '/tmp/private-path' }],
      }),
      now: 100,
    });

    expect(store.readPrivateDispatchMaterial('deck', 'msg-private')).toContain('private preamble');

    const failed = store.markMissingPrivateMaterialFailed('deck', 'msg-private', 200);
    expect(failed.pendingMessageEntries).toEqual([]);
    expect(failed.failedMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['msg-private']);
    expect(failed.failedMessageEntries[0]?.failureReason).toBe('private_material_missing');
    expect(failed.dropReason).toBe('private_material_missing');
    expect(store.readPrivateDispatchMaterial('deck', 'msg-private')).toBeUndefined();
    expect(JSON.stringify(failed)).not.toContain('private preamble');
    expect(JSON.stringify(failed)).not.toContain('/tmp/private-path');
  });

  it('finalizes sent entries with a delivery tombstone and removes private material', () => {
    store.enqueue({
      sessionName: 'deck',
      clientMessageId: 'msg-1',
      text: 'sent',
      privateMaterialJson: JSON.stringify({ messagePreamble: 'private' }),
      now: 100,
    });

    const snapshot = store.finalizeSent('deck', 'msg-1', 'frame-1', 200);
    expect(snapshot.pendingMessageEntries).toEqual([]);
    expect(snapshot.failedMessageEntries).toEqual([]);
    expect(snapshot.pendingMessageVersion).toBe(2);
  });

  it('RV-B clear-on-delivery: an alias providerText is gone from private material once delivered', () => {
    const EXPANDED = 'expanded alias secret value';
    store.enqueue({
      sessionName: 'deck',
      clientMessageId: 'msg-alias',
      text: 'ping ;;(host) now',
      privateMaterialJson: JSON.stringify({
        clientMessageId: 'msg-alias',
        text: 'ping ;;(host) now',
        providerText: EXPANDED,
      }),
      now: 100,
    });
    // While queued, the expanded value lives in private material (delivery needs it)…
    expect(store.readPrivateDispatchMaterial('deck', 'msg-alias')).toContain(EXPANDED);

    const result = store.finalizeSentBatch('deck', ['msg-alias'], 'frame-alias', 200);

    // … but the moment it is delivered, the private material (and the value) is DELETED.
    expect(store.readPrivateDispatchMaterial('deck', 'msg-alias')).toBeUndefined();
    // The delivered snapshot / diagnostics view never carries the expanded value.
    expect(JSON.stringify(result.snapshot)).not.toContain(EXPANDED);
    expect(result.snapshot.pendingMessageEntries).toEqual([]);
  });

  it('RV-B clear-on-edit: editing a queued alias entry strips the stale providerText from private material', () => {
    const EXPANDED = 'stale expanded alias value';
    store.enqueue({
      sessionName: 'deck',
      clientMessageId: 'msg-edit',
      text: 'ping ;;(host) now',
      privateMaterialJson: JSON.stringify({
        clientMessageId: 'msg-edit',
        text: 'ping ;;(host) now',
        providerText: EXPANDED,
        messagePreamble: 'per-turn preamble',
      }),
      now: 100,
    });
    expect(store.readPrivateDispatchMaterial('deck', 'msg-edit')).toContain(EXPANDED);

    const snapshot = store.edit('deck', 'msg-edit', 'edited plain text', 200);

    // The entry text is updated…
    expect(snapshot.pendingMessageEntries.map((e) => [e.clientMessageId, e.text])).toEqual([
      ['msg-edit', 'edited plain text'],
    ]);
    // … and the private material forgot the stale expanded value + preamble, but
    // still holds the new verbatim text (so rehydrate delivers the edited text).
    const material = store.readPrivateDispatchMaterial('deck', 'msg-edit');
    expect(material).toBeDefined();
    expect(material).not.toContain(EXPANDED);
    expect(material).not.toContain('per-turn preamble');
    const parsed = JSON.parse(material as string) as Record<string, unknown>;
    expect(parsed.providerText).toBeUndefined();
    expect(parsed.messagePreamble).toBeUndefined();
    expect(parsed.text).toBe('edited plain text');
  });

  it('finalizes a sent batch with one shared delivery frame and one fact per message', () => {
    store.enqueue({ sessionName: 'deck', clientMessageId: 'msg-1', text: 'one', now: 100 });
    store.enqueue({ sessionName: 'deck', clientMessageId: 'msg-2', text: 'two', now: 101 });

    const result = store.finalizeSentBatch('deck', ['msg-1', 'msg-2', 'msg-1'], 'frame-merged', 200);

    expect(result.snapshot.pendingMessageEntries).toEqual([]);
    expect(result.deliveryFacts.map((fact) => fact.clientMessageId)).toEqual(['msg-1', 'msg-2']);
    expect(new Set(result.deliveryFacts.map((fact) => fact.deliveryFrameId))).toEqual(new Set(['frame-merged']));
    expect(new Set(result.deliveryFacts.map((fact) => fact.deliveryFrameVersion))).toEqual(new Set([3]));
    expect(result.deliveryFacts.every((fact) => fact.queueEpoch === result.snapshot.queueEpoch)).toBe(true);
    expect(result.deliveryFacts.every((fact) => fact.queueAuthorityId === result.snapshot.queueAuthorityId)).toBe(true);
    expect(store.hasDeliveryTombstone('deck', 'msg-1')).toBe(true);
    expect(store.hasDeliveryTombstone('deck', 'msg-2')).toBe(true);
  });

  it('keeps failed entries separate from pending entries', () => {
    store.enqueue({ sessionName: 'deck', clientMessageId: 'msg-1', text: 'will fail', now: 100 });
    const snapshot = store.markFailed('deck', 'msg-1', 'dispatch_failed', 200);
    expect(snapshot.pendingMessageEntries).toEqual([]);
    expect(snapshot.failedMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['msg-1']);
    expect(snapshot.failedMessageEntries[0]?.failureReason).toBe('dispatch_failed');
  });

  it('restores expired handoff leases back to queued', () => {
    store.enqueue({ sessionName: 'deck', clientMessageId: 'msg-1', text: 'lease', now: 100 });
    store.markHandoffInFlight('deck', ['msg-1'], 10, 200);
    const snapshot = store.restoreExpiredHandoffs('deck', 211);
    expect(snapshot.pendingMessageEntries[0]?.status).toBe('queued');
  });

  it('restores an unexpired prior-process handoff only when restart recovery is explicit', () => {
    store.enqueue({ sessionName: 'deck', clientMessageId: 'msg-restart', text: 'lease', now: 100 });
    store.markHandoffInFlight('deck', ['msg-restart'], 60_000, 200);
    expect(store.restoreExpiredHandoffs('deck', 201).pendingMessageEntries[0]?.status).toBe('handoff_inflight');
    expect(store.restoreExpiredHandoffs('deck', 202, { includeUnexpired: true }).pendingMessageEntries[0]?.status).toBe('queued');
  });

  it('reset creates a new epoch and clears live entries', () => {
    const before = store.enqueue({ sessionName: 'deck', clientMessageId: 'msg-1', text: 'queued', now: 100 });
    const after = store.reset('deck', 'user_clear', 200);
    expect(after.queueEpoch).not.toBe(before.queueEpoch);
    expect(after.queueAuthorityId).not.toBe(before.queueAuthorityId);
    expect(after.resetReason).toBe('user_clear');
    expect(after.pendingMessageEntries).toEqual([]);
  });

  it('edits and deletes by stable clientMessageId without normalizing text', () => {
    store.enqueue({
      sessionName: 'deck',
      clientMessageId: 'msg-1',
      text: 'original',
      now: 100,
    });
    const edited = store.edit('deck', 'msg-1', '  edited\n\nwith spaces  ', 200);
    expect(edited.pendingMessageEntries[0]?.clientMessageId).toBe('msg-1');
    expect(edited.pendingMessageEntries[0]?.text).toBe('  edited\n\nwith spaces  ');

    const deleted = store.markDeleted('deck', 'msg-1', 300);
    expect(deleted.pendingMessageEntries).toEqual([]);
    expect(deleted.failedMessageEntries).toEqual([]);
  });

  it('retries failed entries with a new clientMessageId and replacement relation', () => {
    store.enqueue({ sessionName: 'deck', clientMessageId: 'failed-original', text: 'original', now: 100 });
    store.markFailed('deck', 'failed-original', 'dispatch_failed', 200);

    const retried = store.retry('deck', 'failed-original', {
      clientMessageId: 'retry-new',
      commandId: 'cmd-retry',
      text: 'retry text',
      now: 300,
    });

    expect(retried.pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['retry-new']);
    expect(retried.pendingMessageEntries[0]?.replacesClientMessageId).toBe('failed-original');
    expect(retried.failedMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['failed-original']);
  });

  it('dismisses failed entries without affecting live pending entries', () => {
    store.enqueue({ sessionName: 'deck', clientMessageId: 'live', text: 'live', now: 100 });
    store.enqueue({ sessionName: 'deck', clientMessageId: 'failed', text: 'failed', now: 101 });
    store.markFailed('deck', 'failed', 'dispatch_failed', 200);

    const dismissed = store.dismissFailed('deck', 'failed', 300);
    expect(dismissed.pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['live']);
    expect(dismissed.failedMessageEntries).toEqual([]);
  });

  it('cleanup removes terminal rows after projection-safe terminalization', () => {
    store.enqueue({ sessionName: 'deck', clientMessageId: 'failed', text: 'failed', now: 100 });
    store.markFailed('deck', 'failed', 'dispatch_failed', 200);
    store.dismissFailed('deck', 'failed', 300);

    const cleaned = store.cleanup('deck', 400);
    expect(cleaned.pendingMessageEntries).toEqual([]);
    expect(cleaned.failedMessageEntries).toEqual([]);
    expect(cleaned.pendingMessageVersion).toBe(4);
  });

  it('records explicit drop/reset reasons for recognized removals', () => {
    for (const [index, reason] of (['expired', 'capacity_evicted', 'user_cleared', 'user_stopped', 'session_removed'] as const).entries()) {
      const id = `drop-${reason}`;
      store.enqueue({ sessionName: 'deck', clientMessageId: id, text: `drop ${reason}`, now: 100 + index });
      const dropped = store.drop('deck', id, reason, 200 + index);
      expect(dropped.dropReason).toBe(reason);
      expect(dropped.pendingMessageEntries.find((entry) => entry.clientMessageId === id)).toBeUndefined();
    }

    for (const [index, reason] of (['sqlite_restore', 'runtime_recreated', 'user_clear', 'authority_corrupt_reinitialized'] as const).entries()) {
      store.enqueue({ sessionName: 'deck', clientMessageId: `reset-${reason}`, text: `reset ${reason}`, now: 300 + index });
      const reset = store.reset('deck', reason, 400 + index);
      expect(reset.resetReason).toBe(reason);
      expect(reset.pendingMessageEntries).toEqual([]);
      expect(reset.failedMessageEntries).toEqual([]);
    }
  });

  it('runtime recreation emits a new authority baseline and does not resurrect old entries', () => {
    const before = store.enqueue({ sessionName: 'deck', clientMessageId: 'old', text: 'old queue', now: 100 });
    const reset = store.reset('deck', 'runtime_recreated', 200, { activityGeneration: 42 });
    expect(reset.queueEpoch).not.toBe(before.queueEpoch);
    expect(reset.queueAuthorityId).not.toBe(before.queueAuthorityId);
    expect(reset.resetReason).toBe('runtime_recreated');
    expect(reset.activityGeneration).toBe(42);
    expect(reset.pendingMessageEntries).toEqual([]);

    const after = store.enqueue({ sessionName: 'deck', clientMessageId: 'new', text: 'new queue', now: 300 });
    expect(after.pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['new']);
    expect(after.pendingMessageEntries.find((entry) => entry.clientMessageId === 'old')).toBeUndefined();
  });

  it('reinitializes corrupt authority with explicit reset metadata', () => {
    const before = store.enqueue({ sessionName: 'deck', clientMessageId: 'old', text: 'old queue', now: 100 });
    const reset = store.reinitializeAfterCorruption('deck', 200, { activityGeneration: 'gen-corrupt' });
    expect(reset.resetReason).toBe('authority_corrupt_reinitialized');
    expect(reset.activityGeneration).toBe('gen-corrupt');
    expect(reset.queueEpoch).not.toBe(before.queueEpoch);
    expect(reset.queueAuthorityId).not.toBe(before.queueAuthorityId);
    expect(reset.pendingMessageEntries).toEqual([]);
  });

  it('delivery facts and following snapshots reflect only committed state', () => {
    store.enqueue({ sessionName: 'deck', clientMessageId: 'sent', text: 'sent text', now: 100 });
    store.enqueue({ sessionName: 'deck', clientMessageId: 'kept', text: 'kept text', now: 101 });

    const result = store.finalizeSentBatch('deck', ['sent'], 'frame-commit', 200);
    expect(result.deliveryFacts).toHaveLength(1);
    expect(result.deliveryFacts[0]?.pendingMessageVersion).toBe(result.snapshot.pendingMessageVersion);
    expect(result.deliveryFacts[0]?.deliveryFrameVersion).toBe(result.snapshot.pendingMessageVersion);
    expect(result.snapshot.pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['kept']);
    expect(store.readSnapshot('deck').pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['kept']);
  });

  it('returns privacy-safe degraded diagnostics for busy mutations without speculative writes', () => {
    store.close();
    const dbPath = join(dir, 'busy.sqlite');
    store = new TransportQueueStore({ dbPath, busyTimeoutMs: 1 });
    store.enqueue({ sessionName: 'deck', clientMessageId: 'committed', text: 'already committed', now: 100 });

    const locker = new DatabaseSync(dbPath);
    try {
      locker.exec('PRAGMA busy_timeout = 1; BEGIN IMMEDIATE;');
      const result = store.mutateSafely('deck', 'busy_enqueue', () => store.enqueue({
        sessionName: 'deck',
        clientMessageId: 'speculative',
        text: 'must not appear',
        now: 200,
      }));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.diagnostic).toMatchObject({
          degraded: true,
          degradedReason: 'sqlite_busy_or_locked',
        });
        expect(result.snapshot.type).toBe('transport.queue.snapshot');
        if (result.snapshot.degraded) {
          expect(result.snapshot.degradedReason).toBe('sqlite_busy_or_locked');
        } else {
          expect(result.snapshot.pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['committed']);
        }
        expect(JSON.stringify(result)).not.toContain('must not appear');
      }
    } finally {
      locker.exec('ROLLBACK;');
      locker.close();
    }

    const committed = store.readSnapshot('deck', 'after_busy');
    expect(committed.pendingMessageEntries.map((entry) => [entry.clientMessageId, entry.text])).toEqual([
      ['committed', 'already committed'],
    ]);
  });
});

// A queue row is addressed to a RUNTIME, not to a reusable session name. Before
// this, session_name was the sole recipient key in all four tables and no drain
// path compared identity at all, so a same-named successor drained the previous
// instance's work.
describe('durable queue is bound to the recipient runtime identity', () => {
  const A = { sessionInstanceId: 'instance-A', runtimeEpoch: 'epoch-A' };
  const B = { sessionInstanceId: 'instance-B', runtimeEpoch: 'epoch-B' };
  const NAME = 'deck_shared_name';

  function queueForA() {
    store.enqueue({ sessionName: NAME, recipient: A, clientMessageId: 'm1', text: 'for A', now: 10 });
  }

  it('retains A\'s work while A is offline', () => {
    queueForA();
    expect(store.readSnapshot(NAME).pendingMessageEntries).toHaveLength(1);
    expect(store.queueBelongsTo(NAME, A)).toBe(true);
  });

  it('refuses a same-name NEW instance: B cannot consume A\'s queue', () => {
    queueForA();
    expect(store.queueBelongsTo(NAME, B)).toBe(false);
    expect(
      store.markHandoffInFlight(NAME, ['m1'], 60_000, 20, B),
      'B must lease nothing, so its drain aborts',
    ).toEqual([]);
    // Untouched and still A's.
    expect(store.readSnapshot(NAME).pendingMessageEntries).toHaveLength(1);
    expect(store.queueBelongsTo(NAME, A)).toBe(true);
  });

  it('lets A itself consume after coming back', () => {
    queueForA();
    expect(store.markHandoffInFlight(NAME, ['m1'], 60_000, 20, A)).toHaveLength(1);
  });

  it('refuses an unusable caller identity outright', () => {
    queueForA();
    for (const bad of [undefined, null, { sessionInstanceId: '', runtimeEpoch: 'epoch-A' }, { sessionInstanceId: 'instance-A', runtimeEpoch: '' }]) {
      expect(store.queueBelongsTo(NAME, bad as never)).toBe(false);
      expect(store.markHandoffInFlight(NAME, ['m1'], 60_000, 20, bad as never)).toEqual([]);
    }
  });

  it('quarantines legacy rows that carry no identity', () => {
    // A row written before identity binding existed.
    store.enqueue({ sessionName: 'legacy-name', clientMessageId: 'old', text: 'legacy', now: 10 });
    expect(store.readSnapshot('legacy-name').pendingMessageEntries).toHaveLength(1);
    // Nobody who proves an identity may claim it.
    expect(store.queueBelongsTo('legacy-name', A)).toBe(false);
    expect(store.markHandoffInFlight('legacy-name', ['old'], 60_000, 20, A)).toEqual([]);
  });

  it('survives a store reopen with the binding intact (restart)', () => {
    queueForA();
    const dbPath = join(dir, 'queue.sqlite');
    store.close();
    store = new TransportQueueStore({ dbPath });
    expect(store.queueBelongsTo(NAME, A)).toBe(true);
    expect(store.queueBelongsTo(NAME, B)).toBe(false);
    expect(store.markHandoffInFlight(NAME, ['m1'], 60_000, 30, B)).toEqual([]);
  });

  it('migrates a pre-identity database without delivering its rows to a new instance', () => {
    // Build a database with the OLD shape, then open it with the current store.
    const legacyPath = join(dir, 'legacy.sqlite');
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(`
      CREATE TABLE queue_meta (
        session_name TEXT PRIMARY KEY, queue_epoch TEXT NOT NULL, queue_authority_id TEXT NOT NULL,
        pending_message_version INTEGER NOT NULL DEFAULT 0, next_ordinal INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO queue_meta VALUES ('old-session', 'epoch-1', 'authority-1', 1, 1, 1);
    `);
    legacy.close();
    const migrated = new TransportQueueStore({ dbPath: legacyPath });
    try {
      // The migration added the columns rather than failing to open...
      expect(migrated.readSnapshot('old-session').queueEpoch).toBe('epoch-1');
      // ...and the unidentifiable legacy queue is claimed by nobody.
      expect(migrated.queueBelongsTo('old-session', A)).toBe(false);
      expect(migrated.queueBelongsTo('old-session', B)).toBe(false);
    } finally {
      migrated.close();
    }
  });

  it('scopes delivery tombstones to the queue epoch', () => {
    queueForA();
    const leased = store.markHandoffInFlight(NAME, ['m1'], 60_000, 20, A);
    expect(leased).toHaveLength(1);
    store.finalizeSentBatch(NAME, ['m1'], 'frame-1', 30, A);
    expect(store.hasDeliveryTombstone(NAME, 'm1')).toBe(true);
    // A reset mints a new epoch; a tombstone from the previous epoch must not
    // suppress a legitimately re-queued id.
    store.reset(NAME, 'user_clear', 40);
    expect(store.hasDeliveryTombstone(NAME, 'm1')).toBe(false);
  });

  it('is idempotent: re-leasing the same id does not double-deliver', () => {
    queueForA();
    expect(store.markHandoffInFlight(NAME, ['m1'], 60_000, 20, A)).toHaveLength(1);
    // Already in flight, so a second lease returns nothing rather than a copy.
    expect(store.markHandoffInFlight(NAME, ['m1'], 60_000, 21, A)).toEqual([]);
  });
});

// The tombstone primary key includes queue_epoch, but the lookup omitted it, so
// a tombstone written under a PREVIOUS epoch suppressed a legitimately re-queued
// id. Passing an explicit epoch is what makes the filter observable.
describe('delivery tombstones are epoch-scoped', () => {
  const A = { sessionInstanceId: 'instance-A', runtimeEpoch: 'epoch-A' };

  it('does not let a previous epoch tombstone suppress the current one', () => {
    const NAME = 'epoch-scoped-tombstone';
    store.enqueue({ sessionName: NAME, recipient: A, clientMessageId: 'm1', text: 'first', now: 10 });
    const firstEpoch = store.readSnapshot(NAME).queueEpoch;
    expect(store.markHandoffInFlight(NAME, ['m1'], 60_000, 20, A)).toHaveLength(1);
    store.finalizeSentBatch(NAME, ['m1'], 'frame-1', 30, A);
    expect(store.hasDeliveryTombstone(NAME, 'm1', firstEpoch)).toBe(true);

    // New epoch, same client id re-queued and delivered again.
    store.reset(NAME, 'user_clear', 40);
    const secondEpoch = store.readSnapshot(NAME).queueEpoch;
    expect(secondEpoch).not.toBe(firstEpoch);
    store.enqueue({ sessionName: NAME, recipient: A, clientMessageId: 'm1', text: 'second', now: 50 });
    expect(store.markHandoffInFlight(NAME, ['m1'], 60_000, 60, A)).toHaveLength(1);
    store.finalizeSentBatch(NAME, ['m1'], 'frame-2', 70, A);

    // Each epoch answers for itself.
    expect(store.hasDeliveryTombstone(NAME, 'm1', secondEpoch)).toBe(true);
    expect(
      store.hasDeliveryTombstone(NAME, 'm1', firstEpoch),
      'a superseded epoch must not answer for the current one',
    ).toBe(false);
  });
});

// The live incident: rows sat in `handoff_inflight` with handoff_expires_at
// ~6,397s in the past because the lease was taken before a daemon restart and
// nothing on a generic path ever restored it.
describe('expired handoff leases survive restart and stay recoverable', () => {
  const A = { sessionInstanceId: 'instance-A', runtimeEpoch: 'epoch-A' };
  const NAME = 'stale-handoff-session';

  it('recovers an expired lease taken before a restart, and leaves an active one alone', () => {
    store.enqueue({ sessionName: NAME, recipient: A, clientMessageId: 'stale', text: 'stale', now: 10 });
    store.enqueue({ sessionName: NAME, recipient: A, clientMessageId: 'live', text: 'live', now: 11 });
    // 'stale' leased long ago with a tiny TTL; 'live' leased with a long one.
    expect(store.markHandoffInFlight(NAME, ['stale'], 1, 1_000, A)).toHaveLength(1);
    expect(store.markHandoffInFlight(NAME, ['live'], 600_000, 2_000, A)).toHaveLength(1);

    // Daemon restart: reopen the same database file.
    const dbPath = join(dir, 'queue.sqlite');
    store.close();
    store = new TransportQueueStore({ dbPath });

    const statusesBefore = new Map(
      store.readSnapshot(NAME).pendingMessageEntries.map((e) => [e.clientMessageId, e.status]),
    );
    expect(statusesBefore.get('stale')).toBe('handoff_inflight');
    expect(statusesBefore.get('live')).toBe('handoff_inflight');

    store.restoreExpiredHandoffs(NAME, 100_000);

    const statusesAfter = new Map(
      store.readSnapshot(NAME).pendingMessageEntries.map((e) => [e.clientMessageId, e.status]),
    );
    expect(statusesAfter.get('stale'), 'an expired lease must be recoverable').toBe('queued');
    expect(statusesAfter.get('live'), 'an active lease must not be yanked back').toBe('handoff_inflight');
  });

  it('is idempotent: repeating the recovery changes nothing further', () => {
    store.enqueue({ sessionName: NAME, recipient: A, clientMessageId: 'stale', text: 'stale', now: 10 });
    store.markHandoffInFlight(NAME, ['stale'], 1, 1_000, A);
    store.restoreExpiredHandoffs(NAME, 100_000);
    const first = store.readSnapshot(NAME).pendingMessageEntries.map((e) => [e.clientMessageId, e.status]);
    store.restoreExpiredHandoffs(NAME, 100_001);
    expect(store.readSnapshot(NAME).pendingMessageEntries.map((e) => [e.clientMessageId, e.status])).toEqual(first);
  });

  it('moves the same message to explicit failed state after the bounded handoff budget', () => {
    store.enqueue({ sessionName: NAME, recipient: A, clientMessageId: 'exhausted', text: 'same message', now: 10 });
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(store.markHandoffInFlight(NAME, ['exhausted'], 1, 100 + attempt * 10, A)).toHaveLength(1);
      store.restoreExpiredHandoffs(NAME, 102 + attempt * 10);
    }

    const snapshot = store.readSnapshot(NAME);
    expect(snapshot.pendingMessageEntries).toHaveLength(0);
    expect(snapshot.failedMessageEntries).toEqual([
      expect.objectContaining({ clientMessageId: 'exhausted', status: 'failed', failureReason: 'dispatch_failed' }),
    ]);
  });
});

// Every recipient-sensitive read/write must compare the CALLER's proven identity
// against the row, and fail closed when it is missing or different. Leaving drop
// / finalize / private-material ungated let a same-named successor destroy or
// read another instance's queued work even though it could not drain it.
describe('recipient-sensitive store operations are identity-gated', () => {
  const A = { sessionInstanceId: 'instance-A', runtimeEpoch: 'epoch-A' };
  const B = { sessionInstanceId: 'instance-B', runtimeEpoch: 'epoch-B' };
  const NAME = 'gated-ops-session';

  function queueForA() {
    store.enqueue({
      sessionName: NAME, recipient: A, clientMessageId: 'm-a', text: 'for A', now: 10,
      privateMaterialJson: JSON.stringify({ clientMessageId: 'm-a', text: 'for A' }),
    });
  }
  const pending = () => store.readSnapshot(NAME).pendingMessageEntries;

  it('B cannot drop A\'s row', () => {
    queueForA();
    store.drop(NAME, 'm-a', 'user_cleared', 20, B);
    expect(pending(), 'a same-name successor must not destroy A\'s queued work').toHaveLength(1);
  });

  it('a caller proving no identity cannot drop an identity-bound row', () => {
    queueForA();
    store.drop(NAME, 'm-a', 'user_cleared', 20);
    expect(pending()).toHaveLength(1);
  });

  it('A can drop its own row', () => {
    queueForA();
    store.drop(NAME, 'm-a', 'user_cleared', 20, A);
    expect(pending()).toHaveLength(0);
  });

  it('atomically carries queued work across a runtime-epoch rotation of the same logical instance', () => {
    queueForA();
    const next = { sessionInstanceId: A.sessionInstanceId, runtimeEpoch: 'epoch-A-next' };

    expect(store.rebindRecipientRuntimeEpoch(NAME, A, next, 20)).toBe(true);
    expect(store.queueBelongsTo(NAME, A)).toBe(false);
    expect(store.queueBelongsTo(NAME, next)).toBe(true);
    expect(store.readPrivateDispatchMaterial(NAME, 'm-a', A)).toBeUndefined();
    expect(store.readPrivateDispatchMaterial(NAME, 'm-a', next)).toBeTypeOf('string');
  });

  it('repairs a crash-split epoch instead of repeatedly draining an old queued row', () => {
    queueForA();
    const next = { sessionInstanceId: A.sessionInstanceId, runtimeEpoch: 'epoch-A-next' };
    const raw = new DatabaseSync(join(dir, 'queue.sqlite'));
    try {
      // Production incident shape: queue_meta advanced, but the queued entry
      // and private material still carry the previous epoch.
      raw.prepare(`
        UPDATE queue_meta
        SET recipient_session_instance_id = ?, recipient_runtime_epoch = ?
        WHERE session_name = ?
      `).run(next.sessionInstanceId, next.runtimeEpoch, NAME);
    } finally {
      raw.close();
    }

    expect(store.queueBelongsTo(NAME, next), 'meta alone must not authorize a mixed queue').toBe(false);
    expect(store.rebindRecipientRuntimeEpoch(NAME, A, next, 20)).toBe(true);
    expect(store.queueBelongsTo(NAME, next)).toBe(true);
    expect(store.readPrivateDispatchMaterial(NAME, 'm-a', A)).toBeUndefined();
    expect(store.readPrivateDispatchMaterial(NAME, 'm-a', next)).toBeTypeOf('string');
    expect(store.readSnapshotForRecipient(NAME, next).pendingMessageEntries).toEqual([
      expect.objectContaining({ clientMessageId: 'm-a', status: 'queued' }),
    ]);
  });

  it('refuses recipient recovery across logical session instances', () => {
    queueForA();
    const replacement = { sessionInstanceId: 'instance-replacement', runtimeEpoch: 'epoch-new' };

    expect(store.rebindRecipientRuntimeEpoch(NAME, A, replacement, 20)).toBe(false);
    expect(store.queueBelongsTo(NAME, A)).toBe(true);
    expect(store.queueBelongsTo(NAME, replacement)).toBe(false);
  });

  it('refuses epoch rebinding when any recipient-bearing row conflicts with the expected identity', () => {
    queueForA();
    const dbPath = join(dir, 'queue.sqlite');
    const raw = new DatabaseSync(dbPath);
    try {
      raw.prepare(`
        UPDATE queue_private_material
        SET recipient_session_instance_id = ?, recipient_runtime_epoch = ?
        WHERE session_name = ? AND client_message_id = ?
      `).run(B.sessionInstanceId, B.runtimeEpoch, NAME, 'm-a');
    } finally {
      raw.close();
    }
    const next = { sessionInstanceId: A.sessionInstanceId, runtimeEpoch: 'epoch-A-next' };

    expect(store.rebindRecipientRuntimeEpoch(NAME, A, next, 20)).toBe(false);
    expect(store.queueBelongsTo(NAME, A), 'mixed child authority must quarantine the aggregate').toBe(false);
    expect(store.queueBelongsTo(NAME, next)).toBe(false);
  });

  it('refuses epoch rebinding through an unexpected third epoch of the same instance', () => {
    queueForA();
    const raw = new DatabaseSync(join(dir, 'queue.sqlite'));
    try {
      raw.prepare(`
        UPDATE queue_private_material
        SET recipient_runtime_epoch = ?
        WHERE session_name = ? AND client_message_id = ?
      `).run('epoch-A-third', NAME, 'm-a');
    } finally {
      raw.close();
    }
    const next = { sessionInstanceId: A.sessionInstanceId, runtimeEpoch: 'epoch-A-next' };

    expect(store.rebindRecipientRuntimeEpoch(NAME, A, next, 20)).toBe(false);
    expect(store.queueBelongsTo(NAME, A)).toBe(false);
    expect(store.queueBelongsTo(NAME, next)).toBe(false);
  });

  it('durably tombstones an accepted delete so a late enqueue cannot resurrect the same message', () => {
    queueForA();
    const cancelled = store.cancelQueuedMessage(NAME, 'm-a', A, 20);
    expect(cancelled.status).toBe('accepted');
    expect(cancelled.snapshot.pendingMessageEntries).toHaveLength(0);

    store.close();
    store = new TransportQueueStore({ dbPath: join(dir, 'queue.sqlite') });

    const late = store.enqueueWithCapacityEviction({
      sessionName: NAME,
      recipient: A,
      clientMessageId: 'm-a',
      commandId: 'm-a',
      text: 'late callback',
      now: 30,
      privateMaterialJson: JSON.stringify({ clientMessageId: 'm-a', text: 'late callback' }),
    });
    expect(late.cancelled).toBe(true);
    expect(late.queueSnapshot.pendingMessageEntries).toHaveLength(0);
    expect(store.readPrivateDispatchMaterial(NAME, 'm-a', A)).toBeUndefined();
    expect(store.cancelQueuedMessage(NAME, 'm-a', A, 40).status).toBe('accepted');
  });

  it('keeps a cancellation final when a late callback carries the prior epoch of the same instance', () => {
    queueForA();
    expect(store.cancelQueuedMessage(NAME, 'm-a', A, 20).status).toBe('accepted');
    const rotated = { sessionInstanceId: A.sessionInstanceId, runtimeEpoch: 'epoch-A-current' };
    expect(store.rebindRecipientRuntimeEpoch(NAME, A, rotated, 21)).toBe(true);

    const late = store.enqueueWithCapacityEviction({
      sessionName: NAME,
      recipient: A,
      clientMessageId: 'm-a',
      commandId: 'legacy-command-id',
      text: 'stale callback must not resurrect',
      now: 22,
      privateMaterialJson: JSON.stringify({ text: 'stale callback must not resurrect' }),
    });
    expect(late.cancelled).toBe(true);
    expect(store.readSnapshot(NAME).pendingMessageEntries).toEqual([]);
    expect(store.readPrivateDispatchMaterial(NAME, 'm-a', A)).toBeUndefined();
    expect(store.readPrivateDispatchMaterial(NAME, 'm-a', rotated)).toBeUndefined();

    const reusedName = { sessionInstanceId: 'different-instance', runtimeEpoch: 'epoch-A-current' };
    const replacement = store.enqueueWithCapacityEviction({
      sessionName: NAME,
      recipient: reusedName,
      clientMessageId: 'm-a',
      text: 'different instance starts fresh after old aggregate is discarded',
      now: 23,
    });
    expect(replacement.cancelled).toBeUndefined();
    expect(replacement.queueSnapshot.pendingMessageEntries)
      .toEqual([expect.objectContaining({ clientMessageId: 'm-a' })]);
    expect(store.queueBelongsTo(NAME, reusedName)).toBe(true);
    expect(store.queueBelongsTo(NAME, rotated)).toBe(false);
  });

  it('can destructively discard stale queue state and rebound an empty queue to the current recipient', () => {
    store.enqueue({
      sessionName: NAME,
      recipient: A,
      clientMessageId: 'live',
      text: 'live private text',
      now: 10,
      privateMaterialJson: JSON.stringify({ text: 'live private text' }),
    });
    store.enqueue({
      sessionName: NAME,
      recipient: A,
      clientMessageId: 'sent',
      text: 'sent private text',
      now: 11,
      privateMaterialJson: JSON.stringify({ text: 'sent private text' }),
    });
    expect(store.markHandoffInFlight(NAME, ['sent'], 60_000, 12, A)).toHaveLength(1);
    store.finalizeSentBatch(NAME, ['sent'], 'frame-sent', 13, A);
    expect(store.cancelQueuedMessage(NAME, 'cancelled-before-enqueue', A, 14).status).toBe('accepted');

    const discarded = store.discardSessionQueueState(NAME, B, 20);

    expect(discarded).toEqual({
      queueEntries: 1,
      privateMaterials: 1,
      deliveryTombstones: 1,
      cancellationTombstones: 1,
      queueMeta: 1,
      rebound: true,
    });
    expect(store.queueBelongsTo(NAME, A)).toBe(false);
    expect(store.queueBelongsTo(NAME, B)).toBe(true);
    expect(store.readSnapshotForRecipient(NAME, B).pendingMessageEntries).toEqual([]);
    expect(store.readPrivateDispatchMaterial(NAME, 'live', A)).toBeUndefined();
    expect(store.hasDeliveryTombstone(NAME, 'sent')).toBe(false);
  });

  it('does not let a replacement instance tombstone or delete another instance queue row', () => {
    queueForA();
    const result = store.cancelQueuedMessage(NAME, 'm-a', B, 20);
    expect(result.status).toBe('identity_mismatch');
    expect(pending()).toHaveLength(1);
  });

  it('fails closed when a restarted identified runtime cancels a legacy NULL-identity row', () => {
    const legacyName = 'legacy-cancel-after-restart';
    store.enqueue({
      sessionName: legacyName,
      clientMessageId: 'legacy-message',
      text: 'must remain quarantined',
      now: 10,
      privateMaterialJson: JSON.stringify({ text: 'must remain quarantined' }),
    });
    store.close();
    store = new TransportQueueStore({ dbPath: join(dir, 'queue.sqlite') });

    const first = store.cancelQueuedMessage(legacyName, 'legacy-message', A, 20);
    expect(first.status).toBe('identity_mismatch');
    // A refused delete is read-only. In particular, ensureMeta must not bind
    // queue_meta to the rejected caller while the child rows remain legacy.
    expect(store.queueBelongsTo(legacyName, A)).toBe(false);
    expect(first.snapshot.pendingMessageEntries).toEqual([
      expect.objectContaining({ clientMessageId: 'legacy-message' }),
    ]);
    expect(store.readPrivateDispatchMaterial(legacyName, 'legacy-message')).toContain('must remain quarantined');

    const repeated = store.cancelQueuedMessage(legacyName, 'legacy-message', A, 21);
    expect(repeated.status).toBe('identity_mismatch');
    expect(store.queueBelongsTo(legacyName, A)).toBe(false);
    expect(store.readSnapshot(legacyName).pendingMessageEntries).toHaveLength(1);
    expect(store.readPrivateDispatchMaterial(legacyName, 'legacy-message')).toContain('must remain quarantined');
  });

  it('purges pre-session legacy ghosts in bounded restart-durable batches without exposing private material', () => {
    const legacyName = 'legacy-stale-before-session';
    for (const [index, id] of ['ghost-1', 'ghost-2'].entries()) {
      store.enqueue({
        sessionName: legacyName,
        clientMessageId: id,
        commandId: id,
        text: `private ghost ${index + 1}`,
        now: 10 + index,
        privateMaterialJson: JSON.stringify({ text: `private ghost ${index + 1}` }),
      });
    }
    const adopt = () => store.adoptLegacyRecipientIdentity(
      legacyName,
      A,
      { sessionCreatedAt: 50 },
      { limit: 1 },
    );

    expect(adopt()).toMatchObject({ status: 'pending', migrated: 0, purged: 2 });
    expect(store.readSnapshot(legacyName).pendingMessageEntries).toHaveLength(1);
    store.close();
    store = new TransportQueueStore({ dbPath: join(dir, 'queue.sqlite') });

    expect(adopt()).toMatchObject({ status: 'adopted', migrated: 0, purged: 2 });
    expect(store.readSnapshot(legacyName).pendingMessageEntries).toEqual([]);
    expect(store.readPrivateDispatchMaterial(legacyName, 'ghost-1', A)).toBeUndefined();
    expect(store.readPrivateDispatchMaterial(legacyName, 'ghost-2', A)).toBeUndefined();
    expect(store.queueBelongsTo(legacyName, A)).toBe(true);
    expect(adopt()).toEqual({ status: 'already_bound', migrated: 0 });

    // A duplicate delete remains accepted and durable; a late execution using
    // the same id cannot resurrect the purged private payload.
    expect(store.cancelQueuedMessage(legacyName, 'ghost-1', A, 100).status).toBe('accepted');
    expect(store.cancelQueuedMessage(legacyName, 'ghost-1', A, 101).status).toBe('accepted');
    const late = store.enqueueWithCapacityEviction({
      sessionName: legacyName,
      recipient: A,
      clientMessageId: 'ghost-1',
      commandId: 'ghost-1',
      text: 'must not return',
      now: 102,
      privateMaterialJson: JSON.stringify({ text: 'must not return' }),
    });
    expect(late.cancelled).toBe(true);
    expect(store.readPrivateDispatchMaterial(legacyName, 'ghost-1', A)).toBeUndefined();
  });

  it('adopts one original-session legacy queue in bounded restart-durable batches, then delete stays final', () => {
    const legacyName = 'legacy-adopt-after-restart';
    for (const [index, id] of ['legacy-1', 'legacy-2'].entries()) {
      store.enqueue({
        sessionName: legacyName,
        clientMessageId: id,
        commandId: id,
        text: `legacy ${index + 1}`,
        now: 100 + index,
        privateMaterialJson: JSON.stringify({ clientMessageId: id, text: `legacy ${index + 1}` }),
      });
    }
    const adopt = () => (store as unknown as {
      adoptLegacyRecipientIdentity(
        sessionName: string,
        recipient: typeof A,
        evidence: { sessionCreatedAt: number },
        options: { limit: number },
      ): { status: 'pending' | 'adopted' | 'already_bound' | 'identity_conflict'; migrated: number };
    }).adoptLegacyRecipientIdentity(legacyName, A, { sessionCreatedAt: 50 }, { limit: 1 });

    // R2's first fail-closed delete could bind queue_meta while leaving the
    // legacy child rows NULL. The aggregate must still expose unfinished
    // migration and let the restart-safe adoption resume.
    expect(store.cancelQueuedMessage(legacyName, 'legacy-1', A, 150).status).toBe('identity_mismatch');
    expect(store.hasLegacyRecipientRows(legacyName)).toBe(true);
    // The bound is one logical message id, so its public row and private
    // material migrate atomically in the same batch.
    expect(adopt()).toEqual({ status: 'pending', migrated: 2 });
    store.close();
    store = new TransportQueueStore({ dbPath: join(dir, 'queue.sqlite') });

    let result = adopt();
    let calls = 1;
    while (result.status === 'pending' && calls < 8) {
      result = adopt();
      calls++;
    }
    // The first invocation before restart migrated logical id #1; the first
    // invocation after restart atomically migrates logical id #2 and finishes.
    expect(calls).toBe(1);
    expect(result.status).toBe('adopted');
    expect(store.queueBelongsTo(legacyName, A)).toBe(true);
    expect(store.readPrivateDispatchMaterial(legacyName, 'legacy-1', A)).toContain('legacy 1');

    expect(store.cancelQueuedMessage(legacyName, 'legacy-1', A, 200).status).toBe('accepted');
    expect(store.readPrivateDispatchMaterial(legacyName, 'legacy-1', A)).toBeUndefined();
    const late = store.enqueueWithCapacityEviction({
      sessionName: legacyName,
      recipient: A,
      clientMessageId: 'legacy-1',
      commandId: 'legacy-1',
      text: 'late duplicate',
      now: 201,
      privateMaterialJson: JSON.stringify({ text: 'late duplicate' }),
    });
    expect(late.cancelled).toBe(true);
    expect(store.readSnapshot(legacyName).pendingMessageEntries.map((entry) => entry.clientMessageId))
      .toEqual(['legacy-2']);
  });

  it('purges an older same-name legacy row but refuses equal-time or conflicting recipient evidence', () => {
    const legacyName = 'legacy-adopt-older';
    store.enqueue({
      sessionName: legacyName,
      clientMessageId: 'legacy',
      text: 'belongs to the earlier record',
      now: 100,
      privateMaterialJson: JSON.stringify({ text: 'belongs to the earlier record' }),
    });
    const adopter = store as unknown as {
      adoptLegacyRecipientIdentity(
        sessionName: string,
        recipient: typeof A,
        evidence: { sessionCreatedAt: number },
        options?: { limit?: number },
      ): { status: string; migrated: number };
    };

    expect(adopter.adoptLegacyRecipientIdentity(
      legacyName,
      A,
      { sessionCreatedAt: 101 },
    )).toEqual({ status: 'adopted', migrated: 0, purged: 2 });
    expect(store.readSnapshot(legacyName).pendingMessageEntries).toEqual([]);
    expect(store.readPrivateDispatchMaterial(legacyName, 'legacy')).toBeUndefined();

    const equalName = 'legacy-adopt-equal';
    store.enqueue({
      sessionName: equalName,
      clientMessageId: 'legacy',
      text: 'timestamp remains ambiguous',
      now: 100,
      privateMaterialJson: JSON.stringify({ text: 'timestamp remains ambiguous' }),
    });
    // Equal millisecond is not unique ownership evidence: a remove/recreate
    // can share the timestamp quantum with the old row, so adoption stays
    // fail-closed rather than guessing by name.
    expect(adopter.adoptLegacyRecipientIdentity(
      equalName,
      A,
      { sessionCreatedAt: 100 },
    )).toEqual({ status: 'identity_conflict', migrated: 0 });

    const conflictName = 'legacy-adopt-foreign';
    store.enqueue({
      sessionName: conflictName,
      clientMessageId: 'legacy',
      text: 'belongs to another recipient',
      now: 100,
      privateMaterialJson: JSON.stringify({ text: 'belongs to another recipient' }),
    });
    const raw = new DatabaseSync(join(dir, 'queue.sqlite'));
    try {
      raw.prepare(`
        UPDATE queue_private_material
        SET recipient_session_instance_id = ?, recipient_runtime_epoch = ?
        WHERE session_name = ? AND client_message_id = ?
      `).run(B.sessionInstanceId, B.runtimeEpoch, conflictName, 'legacy');
    } finally {
      raw.close();
    }
    expect(adopter.adoptLegacyRecipientIdentity(
      conflictName,
      A,
      { sessionCreatedAt: 50 },
    )).toEqual({ status: 'identity_conflict', migrated: 0 });
    expect(store.queueBelongsTo(conflictName, A)).toBe(false);
    expect(store.readPrivateDispatchMaterial(conflictName, 'legacy', A)).toBeUndefined();
    expect(store.readPrivateDispatchMaterial(conflictName, 'legacy', B)).toContain('another recipient');
  });

  it('reconciles a canonical SessionRecord across mixed epochs of the same instance before delete', () => {
    const name = 'same-instance-mixed-epochs';
    const canonical = { sessionInstanceId: 'stable-instance', runtimeEpoch: 'epoch-current' };
    const stale = { sessionInstanceId: canonical.sessionInstanceId, runtimeEpoch: 'epoch-stale' };
    store.enqueue({
      sessionName: name,
      recipient: stale,
      clientMessageId: 'older-runtime-row',
      text: 'same logical session before restart',
      now: 110,
      privateMaterialJson: JSON.stringify({ text: 'same logical session before restart' }),
    });
    // Reproduce the production split: queue_meta still names a stale runtime
    // generation while a later enqueue already carries the SessionRecord's
    // canonical generation. Ungated snapshots display the latter card, but a
    // meta-only identity check used to make its delete return not-found.
    store.enqueue({
      sessionName: name,
      recipient: canonical,
      clientMessageId: 'displayed-current-row',
      text: 'the card selected by the user',
      now: 120,
      privateMaterialJson: JSON.stringify({ text: 'the card selected by the user' }),
    });
    expect(store.readSnapshotForRecipient(name, canonical).pendingMessageEntries)
      .toEqual([expect.objectContaining({ clientMessageId: 'displayed-current-row' })]);
    expect(store.cancelQueuedMessage(name, 'displayed-current-row', canonical, 130).status)
      .toBe('identity_mismatch');

    expect(store.adoptLegacyRecipientIdentity(name, canonical, { sessionCreatedAt: 100 }))
      .toMatchObject({ status: 'adopted', migrated: 2 });
    expect(store.queueBelongsTo(name, canonical)).toBe(true);
    expect(store.readSnapshotForRecipient(name, canonical).pendingMessageEntries.map((entry) => entry.clientMessageId))
      .toEqual(['older-runtime-row', 'displayed-current-row']);
    expect(store.cancelQueuedMessage(name, 'displayed-current-row', canonical, 140).status)
      .toBe('accepted');
    expect(store.readPrivateDispatchMaterial(name, 'displayed-current-row', canonical)).toBeUndefined();

    // A same-named but different stable instance is never an epoch rotation.
    const foreign = { sessionInstanceId: 'foreign-instance', runtimeEpoch: 'epoch-current' };
    expect(store.adoptLegacyRecipientIdentity(name, foreign, { sessionCreatedAt: 100 }))
      .toEqual({ status: 'identity_conflict', migrated: 0 });
  });

  it('B cannot read A\'s private dispatch material', () => {
    queueForA();
    expect(store.readPrivateDispatchMaterial(NAME, 'm-a', B)).toBeUndefined();
    expect(store.readPrivateDispatchMaterial(NAME, 'm-a', A)).toBeTypeOf('string');
  });

  it('B cannot finalize A\'s row as delivered', () => {
    queueForA();
    expect(store.markHandoffInFlight(NAME, ['m-a'], 60_000, 20, A)).toHaveLength(1);
    store.finalizeSentBatch(NAME, ['m-a'], 'frame-B', 30, B);
    // Still present and NOT tombstoned by the wrong runtime.
    expect(pending()).toHaveLength(1);
    expect(store.hasDeliveryTombstone(NAME, 'm-a')).toBe(false);
    // A finalizes its own.
    store.finalizeSentBatch(NAME, ['m-a'], 'frame-A', 40, A);
    expect(store.hasDeliveryTombstone(NAME, 'm-a')).toBe(true);
  });
});

describe('delivered-but-still-queued ghost rows', () => {
  const NAME = 'deck_ghost_brain';
  const RECIPIENT = { sessionInstanceId: 'inst-ghost', runtimeEpoch: 'epoch-ghost' };
  let ghostDir: string;
  let ghostStore: TransportQueueStore;

  beforeEach(() => {
    ghostDir = mkdtempSync(join(tmpdir(), 'imcodes-transport-queue-ghost-'));
    ghostStore = new TransportQueueStore({ dbPath: join(ghostDir, 'queue.sqlite') });
  });
  afterEach(() => {
    ghostStore.close();
    rmSync(ghostDir, { recursive: true, force: true });
  });

  const queue = (id: string, now: number) => ghostStore.enqueue({
    sessionName: NAME, clientMessageId: id, text: `text ${id}`, recipient: RECIPIENT, now,
    privateMaterialJson: JSON.stringify({ clientMessageId: id, text: `text ${id}` }),
  });
  const pendingIds = () => ghostStore.readSnapshot(NAME).pendingMessageEntries.map((e) => e.clientMessageId);

  it('a direct dispatch delivery record also removes the queued row it made obsolete', () => {
    queue('m1', 100);
    queue('m2', 101);
    const versionBefore = ghostStore.readSnapshot(NAME).pendingMessageVersion;

    // What the runtime does when it dispatches an entry directly: a delivery record only.
    expect(ghostStore.recordDirectDelivery(NAME, 'm1', 'frame-1', 200, RECIPIENT)).toBe(true);

    expect(pendingIds()).toEqual(['m2']);
    expect(ghostStore.hasDeliveryTombstone(NAME, 'm1')).toBe(true);
    expect(ghostStore.readPrivateDispatchMaterial(NAME, 'm1', RECIPIENT)).toBeUndefined();
    // The change is announced to viewers, so a stale snapshot cannot resurrect it.
    expect(ghostStore.readSnapshot(NAME).pendingMessageVersion).toBeGreaterThan(versionBefore);
  });

  it('persists acceptance before handoff finalization so restart reconciliation cannot replay it', () => {
    queue('accepted-before-finalize', 100);
    expect(ghostStore.markHandoffInFlight(NAME, ['accepted-before-finalize'], 60_000, 110, RECIPIENT)).toHaveLength(1);

    // Crash window: the provider accepted the message, but the runtime has not
    // yet deleted its handoff row or emitted the final queue snapshot.
    expect(ghostStore.recordDeliveryTombstone(
      NAME,
      'accepted-before-finalize',
      'frame-accepted',
      120,
      RECIPIENT,
    )).toBe(true);
    expect(ghostStore.readSnapshot(NAME).pendingMessageEntries.map((entry) => entry.clientMessageId))
      .toEqual(['accepted-before-finalize']);

    // Restart reconciliation removes the tombstoned handoff before rehydrate.
    expect(ghostStore.reconcileDeliveredQueueRows(NAME, 130)).toEqual(['accepted-before-finalize']);
    expect(ghostStore.readSnapshot(NAME).pendingMessageEntries).toEqual([]);
    expect(ghostStore.hasDeliveryTombstone(NAME, 'accepted-before-finalize')).toBe(true);
  });

  it('a direct delivery record for an id the queue never held changes nothing', () => {
    queue('m1', 100);
    const before = ghostStore.readSnapshot(NAME).pendingMessageVersion;
    ghostStore.recordDirectDelivery(NAME, 'never-queued', 'frame-x', 200, RECIPIENT);
    expect(pendingIds()).toEqual(['m1']);
    expect(ghostStore.readSnapshot(NAME).pendingMessageVersion).toBe(before);
  });

  it('reconcile retires ghosts an older build left behind, and only those', () => {
    queue('ghost', 100);
    queue('live', 101);
    // The old bug: tombstone written, row left in place.
    const raw = (ghostStore as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db;
    raw.prepare(`INSERT INTO queue_delivery_tombstones
      (session_name, queue_epoch, client_message_id, delivery_frame_id, created_at)
      VALUES (?, (SELECT queue_epoch FROM queue_meta WHERE session_name = ?), 'ghost', 'f', 150)`).run(NAME, NAME);
    expect(pendingIds()).toEqual(['ghost', 'live']);

    expect(ghostStore.reconcileDeliveredQueueRows(NAME, 300)).toEqual(['ghost']);
    expect(pendingIds()).toEqual(['live']);
    // Idempotent.
    expect(ghostStore.reconcileDeliveredQueueRows(NAME, 301)).toEqual([]);
  });

  it('keeps a row that was legitimately re-queued after its earlier delivery', () => {
    queue('again', 500);
    const raw = (ghostStore as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db;
    raw.prepare(`INSERT INTO queue_delivery_tombstones
      (session_name, queue_epoch, client_message_id, delivery_frame_id, created_at)
      VALUES (?, (SELECT queue_epoch FROM queue_meta WHERE session_name = ?), 'again', 'f', 100)`).run(NAME, NAME);
    expect(ghostStore.reconcileDeliveredQueueRows(NAME, 600)).toEqual([]);
    expect(pendingIds()).toEqual(['again']);
  });
});

describe('dropTaskPairEntries', () => {
  it('removes only exact task-pair queued and failed rows, escaping SQL wildcards and preserving user messages and done notices', () => {
    const sess = 'deck_sub_worker1';
    const recipient = { sessionInstanceId: 'inst-drop', runtimeEpoch: 'epoch-drop' };
    const enqueueRow = (id: string, failed = false) => {
      store.enqueue({
        sessionName: sess,
        clientMessageId: id,
        text: `text ${id}`,
        recipient,
        now: 100,
        privateMaterialJson: JSON.stringify({ clientMessageId: id, text: `text ${id}`, deliveryMode: 'append' }),
      });
      if (failed) {
        store.markFailed(sess, id, 'expired', 200);
      }
    };

    enqueueRow(`${TASK_PAIR_NUDGE_ID_PREFIX}tsk_8697b50d26:worker-nudge:1`, false);
    enqueueRow(`${TASK_PAIR_NUDGE_ID_PREFIX}tsk_8697b50d26:worker-nudge:2`, true);
    // SQL `_` wildcard collision probe: must NOT be matched by `tsk_8697b50d26`.
    enqueueRow(`${TASK_PAIR_NUDGE_ID_PREFIX}tskX8697b50d26:worker-nudge:1`, true);
    enqueueRow('human-queued-1', false);
    enqueueRow('human-failed-1', true);
    enqueueRow(`${TASK_PAIR_NUDGE_ID_PREFIX}tsk_8697b50d26:${TASK_PAIR_PASS_DONE_NOTICE_REASON}:1`, true);
    enqueueRow(`${TASK_PAIR_NUDGE_ID_PREFIX}tsk_8697b50d26:${TASK_PAIR_NON_GIT_FINISH_NOTICE_REASON}:1`, true);
    for (const reason of TASK_PAIR_ENDED_PAIR_NOTICE_REASONS) {
      enqueueRow(`${TASK_PAIR_NUDGE_ID_PREFIX}tsk_8697b50d26:${reason}:1`, true);
    }

    const preserveReasons = [
      ...TASK_PAIR_ENDED_PAIR_NOTICE_REASONS,
      TASK_PAIR_PASS_DONE_NOTICE_REASON,
      TASK_PAIR_NON_GIT_FINISH_NOTICE_REASON,
    ];
    const result = store.dropTaskPairEntries(sess, 'tsk_8697b50d26', {
      includeFailed: true,
      preserveReasons,
      now: 300,
    });
    expect(result.removed).toBe(2);
    expect(result.snapshot.pendingMessageEntries.map((entry) => entry.clientMessageId)).toEqual(['human-queued-1']);
    expect(result.snapshot.failedMessageEntries.map((entry) => entry.clientMessageId)).toEqual([
      `${TASK_PAIR_NUDGE_ID_PREFIX}tskX8697b50d26:worker-nudge:1`,
      'human-failed-1',
      `${TASK_PAIR_NUDGE_ID_PREFIX}tsk_8697b50d26:${TASK_PAIR_PASS_DONE_NOTICE_REASON}:1`,
      `${TASK_PAIR_NUDGE_ID_PREFIX}tsk_8697b50d26:${TASK_PAIR_NON_GIT_FINISH_NOTICE_REASON}:1`,
      ...TASK_PAIR_ENDED_PAIR_NOTICE_REASONS.map((reason) => `${TASK_PAIR_NUDGE_ID_PREFIX}tsk_8697b50d26:${reason}:1`),
    ]);

    const repeat = store.dropTaskPairEntries(sess, 'tsk_8697b50d26', {
      includeFailed: true,
      preserveReasons,
      now: 301,
    });
    expect(repeat.removed).toBe(0);
    expect(repeat.snapshot.pendingMessageVersion).toBe(result.snapshot.pendingMessageVersion);
  });

  it('does not confuse colon-containing task IDs (legacy vs legacy:child), preserves Brain notices on colon IDs, and handles wake-v1 bindings cleanly', () => {
    const sess = 'deck_sub_colon';
    const recipient = { sessionInstanceId: 'inst-colon', runtimeEpoch: 'epoch-colon' };
    const enqueue = (id: string) => {
      store.enqueue({ sessionName: sess, clientMessageId: id, text: `msg ${id}`, recipient, now: 100 });
      store.markFailed(sess, id, 'expired', 200);
    };
    const encodeWake = (bindings: Array<{ project: string; taskId: string; epoch: number }>, reason: string) =>
      `:wake-v1:${encodeURIComponent(JSON.stringify({ bindings, reason }))}:`;

    // Legacy (non-wake-v1) entries for 'legacy' vs 'legacy:child'
    enqueue(`${TASK_PAIR_NUDGE_ID_PREFIX}legacy:nudge-executor:1`);
    enqueue(`${TASK_PAIR_NUDGE_ID_PREFIX}legacy:child:nudge-executor:1`);
    enqueue(`${TASK_PAIR_NUDGE_ID_PREFIX}legacy:child:${TASK_PAIR_PASS_DONE_NOTICE_REASON}:1`);
    enqueue(`${TASK_PAIR_NUDGE_ID_PREFIX}legacy:child:${TASK_PAIR_NON_GIT_FINISH_NOTICE_REASON}:1`);
    for (const reason of TASK_PAIR_ENDED_PAIR_NOTICE_REASONS) {
      enqueue(`${TASK_PAIR_NUDGE_ID_PREFIX}legacy:child:${reason}:1`);
    }
    // Wake-v1 entries: one for projA legacy:child, one aggregate across two tasks
    const wakeChildId = `${TASK_PAIR_NUDGE_ID_PREFIX}legacy:child:nudge-executor:${encodeWake([{ project: 'projA', taskId: 'legacy:child', epoch: 0 }], 'nudge-executor')}u1`;
    const wakeAggId = `${TASK_PAIR_NUDGE_ID_PREFIX}legacy:brain-heartbeat:${encodeWake([{ project: 'projA', taskId: 'legacy', epoch: 0 }, { project: 'projA', taskId: 'legacy:child', epoch: 0 }], 'brain-heartbeat')}u2`;
    enqueue(wakeChildId);
    enqueue(wakeAggId);

    // 1. Dropping 'legacy' (even without knownTaskIds) removes ONLY legacy:nudge-executor:1,
    // leaving all legacy:child rows and the multi-binding aggregate intact.
    const dropLegacy = store.dropTaskPairEntries(sess, 'legacy', {
      includeFailed: true,
      project: 'projA',
      now: 300,
    });
    expect(dropLegacy.removed).toBe(1);
    const remainingIdsAfterLegacy = dropLegacy.snapshot.failedMessageEntries.map((e) => e.clientMessageId);
    expect(remainingIdsAfterLegacy).not.toContain(`${TASK_PAIR_NUDGE_ID_PREFIX}legacy:nudge-executor:1`);
    expect(remainingIdsAfterLegacy).toContain(`${TASK_PAIR_NUDGE_ID_PREFIX}legacy:child:nudge-executor:1`);
    expect(remainingIdsAfterLegacy).toContain(wakeChildId);
    expect(remainingIdsAfterLegacy).toContain(wakeAggId);

    // 2. Dropping 'legacy:child' with Brain completion/ended notices preserved drops ONLY
    // legacy:child worker nudges and preserves all 4 Brain notices + aggregate wake.
    const preserveReasons = [
      ...TASK_PAIR_ENDED_PAIR_NOTICE_REASONS,
      TASK_PAIR_PASS_DONE_NOTICE_REASON,
      TASK_PAIR_NON_GIT_FINISH_NOTICE_REASON,
    ];
    const dropChild = store.dropTaskPairEntries(sess, 'legacy:child', {
      includeFailed: true,
      preserveReasons,
      project: 'projA',
      knownTaskIds: ['legacy', 'legacy:child'],
      now: 301,
    });
    expect(dropChild.removed).toBe(2);
    expect(dropChild.snapshot.failedMessageEntries.map((e) => e.clientMessageId)).toEqual([
      `${TASK_PAIR_NUDGE_ID_PREFIX}legacy:child:${TASK_PAIR_PASS_DONE_NOTICE_REASON}:1`,
      `${TASK_PAIR_NUDGE_ID_PREFIX}legacy:child:${TASK_PAIR_NON_GIT_FINISH_NOTICE_REASON}:1`,
      ...TASK_PAIR_ENDED_PAIR_NOTICE_REASONS.map((reason) => `${TASK_PAIR_NUDGE_ID_PREFIX}legacy:child:${reason}:1`),
      wakeAggId,
    ]);
  });

  it('configures WAL mode with PRAGMA synchronous = NORMAL (1) to avoid per-commit WAL fsync stalls', () => {
    const dbPath = join(dir, 'sync-mode.sqlite');
    const syncStore = new TransportQueueStore({ dbPath });
    try {
      const storeDb = (syncStore as unknown as { db: InstanceType<typeof DatabaseSync> }).db;
      const journal = storeDb.prepare('PRAGMA journal_mode').get() as { journal_mode?: string };
      const sync = storeDb.prepare('PRAGMA synchronous').get() as { synchronous?: number };
      expect(journal.journal_mode?.toLowerCase()).toBe('wal');
      expect(sync.synchronous).toBe(1);
    } finally {
      syncStore.close();
    }
  });

  it('keeps ownerMachineAuthority and sharedMachineAuthority strictly in RAM, preserves participant actor provenance, migrates RAM tokens across fresh-launch and epoch rebinds, and scrubs legacy SQLite + WAL bytes on open', async () => {
    const { readFileSync } = await import('node:fs');
    const dbPath = join(dir, 'authorities-ram-and-migration.sqlite');
    const recipient1 = { sessionInstanceId: 'inst-1', runtimeEpoch: 'epoch-1' };
    const recipient2 = { sessionInstanceId: 'inst-1', runtimeEpoch: 'epoch-2' };
    const foreignInst = { sessionInstanceId: 'inst-other', runtimeEpoch: 'epoch-1' };
    const ownerSentinel = 'SENTINEL_QUEUE_OWNER_JWT_DO_NOT_WRITE';
    const sharedSentinel = 'SENTINEL_QUEUE_SHARED_JWT_DO_NOT_WRITE';

    const ramStore = new TransportQueueStore({ dbPath });
    // 1. Enqueue during fresh-launch gap (recipient = null) for owner AND participant.
    ramStore.enqueue({
      sessionName: 'launch-owner',
      clientMessageId: 'msg-launch-owner',
      text: 'owner before launch bind',
      recipient: null,
      privateMaterialJson: JSON.stringify({
        clientMessageId: 'msg-launch-owner',
        text: 'owner before launch bind',
        ownerMachineAuthority: ownerSentinel,
        deliveryMode: 'append',
      }),
    });
    ramStore.enqueue({
      sessionName: 'launch-part',
      clientMessageId: 'msg-launch-part',
      text: 'participant before launch bind',
      recipient: null,
      sharedActor: { actorUserId: 'part-user-1', effectiveActorRole: 'participant' } as never,
      privateMaterialJson: JSON.stringify({
        clientMessageId: 'msg-launch-part',
        text: 'participant before launch bind',
        sharedActorEnvelope: { actorUserId: 'part-user-1', effectiveActorRole: 'participant' },
        sharedMachineAuthority: sharedSentinel,
      }),
    });

    // Neither token may appear anywhere on SQLite disk or WAL.
    const rawDb = (ramStore as unknown as { db: InstanceType<typeof DatabaseSync> }).db;
    const rawRows = rawDb.prepare('SELECT session_name, material_json FROM queue_private_material').all() as Array<{ session_name: string; material_json: string }>;
    expect(rawRows).toHaveLength(2);
    expect(JSON.stringify(rawRows)).not.toContain(ownerSentinel);
    expect(JSON.stringify(rawRows)).not.toContain(sharedSentinel);
    expect(JSON.stringify(rawRows)).not.toContain('ownerMachineAuthority');
    expect(JSON.stringify(rawRows)).not.toContain('sharedMachineAuthority');
    expect(JSON.stringify(rawRows)).toContain('part-user-1');

    // Failed bindFreshLaunchRecipient (wrong expected id) must NOT move RAM token away from null.
    expect(ramStore.bindFreshLaunchRecipient('launch-owner', recipient1, ['wrong-id'])).toBe(false);
    expect(JSON.parse(ramStore.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', null)!).ownerMachineAuthority).toBe(ownerSentinel);
    expect(ramStore.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', recipient1)).toBeUndefined();

    // Successful bindFreshLaunchRecipient moves RAM token atomically to recipient1; legacy null no longer matches.
    expect(ramStore.bindFreshLaunchRecipient('launch-owner', recipient1, ['msg-launch-owner'])).toBe(true);
    expect(ramStore.bindFreshLaunchRecipient('launch-part', recipient1, ['msg-launch-part'])).toBe(true);
    expect(ramStore.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', null)).toBeUndefined();
    expect(JSON.parse(ramStore.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', recipient1)!).ownerMachineAuthority).toBe(ownerSentinel);
    expect(JSON.parse(ramStore.readPrivateDispatchMaterial('launch-part', 'msg-launch-part', recipient1)!).sharedMachineAuthority).toBe(sharedSentinel);

    // Failed rebind (different instance) leaves RAM token on recipient1.
    expect(ramStore.rebindRecipientRuntimeEpoch('launch-owner', recipient1, foreignInst)).toBe(false);
    expect(JSON.parse(ramStore.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', recipient1)!).ownerMachineAuthority).toBe(ownerSentinel);

    // Same-instance epoch rotation (recipient1 -> recipient2) transfers both RAM tokens cleanly; old epoch & foreign instance stay denied.
    expect(ramStore.rebindRecipientRuntimeEpoch('launch-owner', recipient1, recipient2)).toBe(true);
    expect(ramStore.rebindRecipientRuntimeEpoch('launch-part', recipient1, recipient2)).toBe(true);
    expect(ramStore.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', recipient1)).toBeUndefined();
    expect(ramStore.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', foreignInst)).toBeUndefined();
    expect(JSON.parse(ramStore.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', recipient2)!).ownerMachineAuthority).toBe(ownerSentinel);
    expect(JSON.parse(ramStore.readPrivateDispatchMaterial('launch-part', 'msg-launch-part', recipient2)!).sharedMachineAuthority).toBe(sharedSentinel);

    // markAppendFallback, markAskQuestionDeferred, and clearAskQuestionDeferred keep SQLite scrubbed while keeping live RAM authorities readable.
    ramStore.markAppendFallback('launch-owner', 'msg-launch-owner', 'unsupported', recipient2);
    ramStore.markAskQuestionDeferred('launch-owner', 'msg-launch-owner', recipient2, { restoreAppendAfterAsk: true });
    ramStore.markAskQuestionDeferred('launch-part', 'msg-launch-part', recipient2, { askDeferredInternal: true });
    const afterDeferredOwner = rawDb.prepare('SELECT material_json FROM queue_private_material WHERE session_name = ?').get('launch-owner') as { material_json: string };
    const afterDeferredPart = rawDb.prepare('SELECT material_json FROM queue_private_material WHERE session_name = ?').get('launch-part') as { material_json: string };
    expect(afterDeferredOwner.material_json).not.toContain('ownerMachineAuthority');
    expect(afterDeferredOwner.material_json).not.toContain(ownerSentinel);
    expect(afterDeferredPart.material_json).not.toContain('sharedMachineAuthority');
    expect(afterDeferredPart.material_json).not.toContain(sharedSentinel);
    expect(JSON.parse(ramStore.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', recipient2)!)).toMatchObject({
      ownerMachineAuthority: ownerSentinel,
      askQuestionBlocked: true,
      restoreAppendAfterAsk: true,
    });
    expect(JSON.parse(ramStore.readPrivateDispatchMaterial('launch-part', 'msg-launch-part', recipient2)!)).toMatchObject({
      sharedMachineAuthority: sharedSentinel,
      askQuestionBlocked: true,
      askDeferredInternal: true,
    });
    ramStore.clearAskQuestionDeferred('launch-owner', 'msg-launch-owner', { restoreAppendMode: true }, recipient2);
    ramStore.clearAskQuestionDeferred('launch-part', 'msg-launch-part', undefined, recipient2);
    const afterClearedOwner = rawDb.prepare('SELECT material_json FROM queue_private_material WHERE session_name = ?').get('launch-owner') as { material_json: string };
    const afterClearedPart = rawDb.prepare('SELECT material_json FROM queue_private_material WHERE session_name = ?').get('launch-part') as { material_json: string };
    expect(afterClearedOwner.material_json).not.toContain('ownerMachineAuthority');
    expect(afterClearedOwner.material_json).not.toContain(ownerSentinel);
    expect(afterClearedOwner.material_json).not.toContain('authorityIssueSeq');
    expect(afterClearedPart.material_json).not.toContain('sharedMachineAuthority');
    expect(afterClearedPart.material_json).not.toContain(sharedSentinel);
    expect(afterClearedPart.material_json).not.toContain('authorityIssueSeq');
    const clearedOwnerMaterial = JSON.parse(ramStore.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', recipient2)!);
    expect(clearedOwnerMaterial).toMatchObject({
      ownerMachineAuthority: ownerSentinel,
      deliveryMode: 'append',
    });
    expect(clearedOwnerMaterial.askQuestionBlocked).toBeUndefined();
    expect(clearedOwnerMaterial.restoreAppendAfterAsk).toBeUndefined();
    expect(clearedOwnerMaterial.askOriginalDeliveryMode).toBeUndefined();
    expect(clearedOwnerMaterial.askOriginalActiveTurnDeliveryKind).toBeUndefined();
    const clearedPartMaterial = JSON.parse(ramStore.readPrivateDispatchMaterial('launch-part', 'msg-launch-part', recipient2)!);
    expect(clearedPartMaterial).toMatchObject({ sharedMachineAuthority: sharedSentinel });
    expect(clearedPartMaterial.askQuestionBlocked).toBeUndefined();
    expect(clearedPartMaterial.askDeferredInternal).toBeUndefined();
    expect(clearedPartMaterial.askOriginalDeliveryMode).toBeUndefined();
    expect(clearedPartMaterial.askOriginalActiveTurnDeliveryKind).toBeUndefined();
    expect(clearedPartMaterial.deliveryMode).toBeUndefined();
    ramStore.scrubAllMemoryAuthorities();
    expect(JSON.parse(ramStore.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', recipient2)!).ownerMachineAuthority).toBeUndefined();
    expect(JSON.parse(ramStore.readPrivateDispatchMaterial('launch-part', 'msg-launch-part', recipient2)!).sharedMachineAuthority).toBeUndefined();
    ramStore.close();

    // Seed legacy SQLite + WAL rows containing plaintext tokens (with secure_delete=OFF) and deleted freelist pages.
    const legacyWriter = new DatabaseSync(dbPath);
    legacyWriter.exec('PRAGMA journal_mode = WAL; PRAGMA secure_delete = OFF;');
    legacyWriter.prepare('DELETE FROM queue_security_migrations WHERE name = ?').run('authority_ram_only_scrub_v1');
    legacyWriter.prepare(
      'INSERT OR REPLACE INTO queue_private_material (session_name, client_message_id, material_json, updated_at, recipient_session_instance_id, recipient_runtime_epoch) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('launch-owner', 'msg-legacy-owner', JSON.stringify({ text: 'old-o', ownerMachineAuthority: 'SENTINEL_LEGACY_DISK_OWNER' }), 1, 'inst-1', 'epoch-2');
    legacyWriter.prepare(
      'INSERT OR REPLACE INTO queue_private_material (session_name, client_message_id, material_json, updated_at, recipient_session_instance_id, recipient_runtime_epoch) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('launch-part', 'msg-legacy-part', JSON.stringify({
      text: 'old-p',
      sharedActorEnvelope: { actorUserId: 'part-user-legacy', effectiveActorRole: 'participant' },
      sharedMachineAuthority: 'SENTINEL_LEGACY_DISK_SHARED',
    }), 1, 'inst-1', 'epoch-2');
    legacyWriter.close();

    // After simulated daemon restart: both tokens are gone from RAM & scrubbed from SQLite + WAL, while sharedActor provenance survives.
    const reopened = new TransportQueueStore({ dbPath });
    try {
      expect(reopened.readPrivateDispatchMaterial('launch-owner', 'msg-launch-owner', recipient2)).not.toContain('ownerMachineAuthority');
      const partAfterRestart = JSON.parse(reopened.readPrivateDispatchMaterial('launch-part', 'msg-launch-part', recipient2)!) as Record<string, unknown>;
      expect(partAfterRestart.sharedMachineAuthority).toBeUndefined();
      expect(partAfterRestart.sharedActorEnvelope).toEqual({ actorUserId: 'part-user-1', effectiveActorRole: 'participant' });

      const legacyPartAfter = JSON.parse(reopened.readPrivateDispatchMaterial('launch-part', 'msg-legacy-part', recipient2)!) as Record<string, unknown>;
      expect(legacyPartAfter.sharedMachineAuthority).toBeUndefined();
      expect(legacyPartAfter.sharedActorEnvelope).toEqual({ actorUserId: 'part-user-legacy', effectiveActorRole: 'participant' });
      expect(reopened.readPrivateDispatchMaterial('launch-owner', 'msg-legacy-owner', recipient2)).not.toContain('SENTINEL_LEGACY_DISK_OWNER');

      // Inspect raw main DB file & -wal file for zero residual sentinel bytes.
      const mainBytes = readFileSync(dbPath, 'utf8');
      for (const s of [ownerSentinel, sharedSentinel, 'SENTINEL_LEGACY_DISK_OWNER', 'SENTINEL_LEGACY_DISK_SHARED']) {
        expect(mainBytes).not.toContain(s);
        try {
          expect(readFileSync(`${dbPath}-wal`, 'utf8')).not.toContain(s);
        } catch {
          // WAL truncated/absent is clean.
        }
      }
    } finally {
      reopened.close();
    }
  });

  it('adoptLegacyRecipientIdentity preserves and migrates RAM authorities for early same-instance rows while clearing only purged legacy rows in mixed-identity batches', () => {
    const name = 'adopt-mixed-ram';
    const instOld = { sessionInstanceId: 'inst-mix', runtimeEpoch: 'epoch-old' };
    const instNew = { sessionInstanceId: 'inst-mix', runtimeEpoch: 'epoch-new' };
    const sessionCreatedAt = 1_000;

    // 1. Stale legacy (null/null, before sessionCreatedAt) -> purged from SQLite + RAM cleared.
    store.enqueue({
      sessionName: name,
      clientMessageId: 'msg-stale-legacy',
      text: 'stale legacy',
      recipient: null,
      now: 100,
      privateMaterialJson: JSON.stringify({
        text: 'stale legacy',
        ownerMachineAuthority: 'jwt-stale-legacy-owner',
      }),
    });

    // 2. Same-instance old-epoch owner message whose updated_at/created_at < sessionCreatedAt -> MUST rotate & keep RAM owner token!
    store.enqueue({
      sessionName: name,
      clientMessageId: 'msg-early-inst-owner',
      text: 'early verified instance owner',
      recipient: instOld,
      now: 200,
      privateMaterialJson: JSON.stringify({
        text: 'early verified instance owner',
        ownerMachineAuthority: 'jwt-early-inst-owner',
      }),
    });

    // 3. Same-instance old-epoch participant message whose updated_at/created_at < sessionCreatedAt -> MUST rotate & keep RAM shared token!
    store.enqueue({
      sessionName: name,
      clientMessageId: 'msg-early-inst-shared',
      text: 'early verified instance shared',
      recipient: instOld,
      now: 250,
      sharedActor: { actorUserId: 'part-early', effectiveActorRole: 'participant' } as never,
      privateMaterialJson: JSON.stringify({
        text: 'early verified instance shared',
        sharedActorEnvelope: { actorUserId: 'part-early', effectiveActorRole: 'participant' },
        sharedMachineAuthority: 'jwt-early-inst-shared',
      }),
    });

    // 4. Mixed-identity rows for a single clientMessageId: early same-instance queue_private_material + early null/null delivery tombstone.
    store.enqueue({
      sessionName: name,
      clientMessageId: 'msg-mixed-tombstone-early',
      text: 'mixed tombstone + private',
      recipient: instOld,
      now: 300,
      privateMaterialJson: JSON.stringify({
        text: 'mixed tombstone + private',
        ownerMachineAuthority: 'jwt-mixed-survives',
      }),
    });
    const rawDb = (store as unknown as { db: InstanceType<typeof DatabaseSync> }).db;
    rawDb.prepare(`
      INSERT INTO queue_delivery_tombstones (session_name, queue_epoch, client_message_id, delivery_frame_id, created_at, recipient_session_instance_id, recipient_runtime_epoch)
      VALUES (?, 'legacy-q-epoch', ?, 'frame-1', ?, NULL, NULL)
    `).run(name, 'msg-mixed-tombstone-early', 80);

    // 5. Fresh legacy (null/null, after sessionCreatedAt) -> bound to instNew + RAM migrated.
    store.enqueue({
      sessionName: name,
      clientMessageId: 'msg-fresh-legacy',
      text: 'fresh legacy',
      recipient: null,
      now: 1_500,
      sharedActor: { actorUserId: 'part-fresh', effectiveActorRole: 'participant' } as never,
      privateMaterialJson: JSON.stringify({
        text: 'fresh legacy',
        sharedActorEnvelope: { actorUserId: 'part-fresh', effectiveActorRole: 'participant' },
        sharedMachineAuthority: 'jwt-fresh-legacy-shared',
      }),
    });

    const adopted = store.adoptLegacyRecipientIdentity(name, instNew, { sessionCreatedAt });
    expect(adopted.status).toBe('adopted');

    // Purged stale legacy entry is completely gone from SQLite + RAM.
    expect(store.readPrivateDispatchMaterial(name, 'msg-stale-legacy', null)).toBeUndefined();
    expect(store.readPrivateDispatchMaterial(name, 'msg-stale-legacy', instNew)).toBeUndefined();

    // Early verified same-instance entries (both owner AND shared, plus mixed-tombstone case) MUST retain RAM tokens on instNew and deny instOld.
    expect(store.readPrivateDispatchMaterial(name, 'msg-early-inst-owner', instOld)).toBeUndefined();
    expect(JSON.parse(store.readPrivateDispatchMaterial(name, 'msg-early-inst-owner', instNew)!).ownerMachineAuthority)
      .toBe('jwt-early-inst-owner');

    expect(store.readPrivateDispatchMaterial(name, 'msg-early-inst-shared', instOld)).toBeUndefined();
    expect(JSON.parse(store.readPrivateDispatchMaterial(name, 'msg-early-inst-shared', instNew)!).sharedMachineAuthority)
      .toBe('jwt-early-inst-shared');

    expect(store.readPrivateDispatchMaterial(name, 'msg-mixed-tombstone-early', instOld)).toBeUndefined();
    expect(JSON.parse(store.readPrivateDispatchMaterial(name, 'msg-mixed-tombstone-early', instNew)!).ownerMachineAuthority)
      .toBe('jwt-mixed-survives');

    // Fresh legacy bound to instNew retains RAM token.
    expect(store.readPrivateDispatchMaterial(name, 'msg-fresh-legacy', null)).toBeUndefined();
    expect(JSON.parse(store.readPrivateDispatchMaterial(name, 'msg-fresh-legacy', instNew)!).sharedMachineAuthority)
      .toBe('jwt-fresh-legacy-shared');
  });
});
