import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import { Database as RealDatabase, DatabaseExecuteTimeoutError } from '../src/db/client.js';
import { MACHINE_ACTION, MACHINE_DENIAL_REASON } from '../../shared/machine-access-policy.js';
import {
  MACHINE_EXEC_AUDIT_MAX_BATCH_SIZE,
  closeDatabaseWithTimeout,
  configureMachineExecAuditBufferForTests,
  flushAllMachineExecAuditBuffers,
  flushMachineExecAuditBuffer,
  getMachineExecAuditBufferRegistrySizeForTests,
  getMachineExecAuditBufferStats,
  listMachineActionAudit,
  recordMachineActionAuthorized,
  recordMachineActionDenial,
  resetMachineExecAuditBuffersForTests,
  settleMachineExecAuditIntent,
  shutdownMachineExecAuditAndDatabase,
  stageMachineExecAuditIntent,
} from '../src/security/machine-exec-audit.js';
import { machineExecAuditIntentStore } from '../src/routes/machine-exec.js';

interface RecordedExecute {
  sql: string;
  params: unknown[];
}

function sha(tag: string): string {
  return tag.padEnd(64, 'a').slice(0, 64);
}

function createFakeDb(opts?: {
  onExecute?: (sql: string, params: unknown[]) => Promise<{ changes: number }>;
  onQuery?: (sql: string, params: unknown[]) => Promise<unknown[]>;
  onQueryOne?: (sql: string, params: unknown[]) => Promise<unknown | null>;
}) {
  const executes: RecordedExecute[] = [];
  const queries: RecordedExecute[] = [];
  const rowsByCorrelation = new Map<string, Record<string, unknown>>();

  const db = {
    async execute(sql: string, params: unknown[] = []) {
      executes.push({ sql, params });
      if (opts?.onExecute) {
        return opts.onExecute(sql, params);
      }
      if (/INSERT INTO machine_exec_audit/i.test(sql)) {
        const colsPerRow = 18;
        const rowCount = params.length / colsPerRow;
        for (let i = 0; i < rowCount; i += 1) {
          const base = i * colsPerRow;
          const correlationId = String(params[base]);
          const nextOutcome = String(params[base + 7]);
          const prev = rowsByCorrelation.get(correlationId);
          if (prev && nextOutcome === 'pending' && prev.outcome !== 'pending') {
            continue;
          }
          rowsByCorrelation.set(correlationId, {
            correlation_id: correlationId,
            user_id: params[base + 1],
            source_server_id: params[base + 2],
            target_server_id: params[base + 3],
            command_sha256: params[base + 4],
            command_length: params[base + 5],
            shell: params[base + 6],
            outcome: nextOutcome,
            exit_code: params[base + 8],
            timed_out: params[base + 9],
            duration_ms: params[base + 10],
            created_at: params[base + 11],
            updated_at: params[base + 12],
            action: params[base + 13],
            decision: params[base + 14],
            reason: params[base + 15],
            delegated_actor_user_id: params[base + 16],
            access_source: params[base + 17],
          });
        }
        return { changes: rowCount };
      }
      return { changes: 0 };
    },
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (opts?.onQuery) return opts.onQuery(sql, params);
      if (/FROM machine_exec_audit/i.test(sql)) {
        const targetServerId = params[0];
        const before = params[1] as number | null;
        const decision = params[2] as string | null;
        const limit = Number(params[3] ?? 50);
        return [...rowsByCorrelation.values()]
          .filter((r) => r.target_server_id === targetServerId)
          .filter((r) => before === null || Number(r.created_at) < before)
          .filter((r) => decision === null || r.decision === decision)
          .sort((a, b) => Number(b.created_at) - Number(a.created_at) || String(b.correlation_id).localeCompare(String(a.correlation_id)))
          .slice(0, limit);
      }
      return [];
    },
    async queryOne(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (opts?.onQueryOne) return opts.onQueryOne(sql, params);
      return null;
    },
  } as unknown as Database;

  return { db, executes, queries, rowsByCorrelation };
}

afterEach(() => {
  resetMachineExecAuditBuffersForTests();
  vi.useRealTimers();
});

describe('machine_exec_audit async batch buffer', () => {
  it('coalesces stage + settle into one row, performs zero sync hot-path PG writes, and batches 250 mixed actions into 3 multi-row INSERTs', async () => {
    const fake = createFakeDb();
    configureMachineExecAuditBufferForTests(fake.db, {
      maxBatchSize: MACHINE_EXEC_AUDIT_MAX_BATCH_SIZE,
      flushIntervalMs: 60_000,
    });

    const total = 250;
    for (let i = 0; i < total; i += 1) {
      const now = 1_700_000_000_000 + i;
      const cid = `cid_${String(i).padStart(4, '0')}`;
      if (i % 4 === 0) {
        stageMachineExecAuditIntent(fake.db, {
          correlationId: cid,
          userId: 'owner-1',
          sourceServerId: 'src-1',
          targetServerId: 'tgt-1',
          commandSha256: sha(`exec_${i}_`),
          commandLength: 17,
          shell: 'bash',
          now,
          action: MACHINE_ACTION.EXEC,
          delegatedActorUserId: 'participant-1',
          accessSource: 'share',
        });
        expect(settleMachineExecAuditIntent(fake.db, cid, {
          outcome: 'completed',
          exitCode: 0,
          timedOut: false,
          durationMs: 42,
          now: now + 5,
        })).toBe(true);
      } else if (i % 4 === 1) {
        await recordMachineActionAuthorized(fake.db, {
          correlationId: cid,
          userId: 'owner-1',
          sourceServerId: 'src-1',
          targetServerId: 'tgt-1',
          commandSha256: sha(`file_${i}_`),
          commandLength: 24,
          shell: MACHINE_ACTION.FILE_SEND,
          now,
          action: MACHINE_ACTION.FILE_SEND,
          accessSource: 'owner',
        });
      } else if (i % 4 === 2) {
        stageMachineExecAuditIntent(fake.db, {
          correlationId: cid,
          userId: 'owner-1',
          sourceServerId: 'src-1',
          targetServerId: 'tgt-1',
          commandSha256: sha(`gui_${i}_`),
          commandLength: 11,
          shell: MACHINE_ACTION.GUI_INPUT,
          now,
          action: MACHINE_ACTION.GUI_INPUT,
          accessSource: 'owner',
        });
        expect(settleMachineExecAuditIntent(fake.db, cid, {
          outcome: 'node_timeout',
          exitCode: null,
          timedOut: true,
          durationMs: 5000,
          now: now + 5000,
        })).toBe(true);
      } else {
        expect(await recordMachineActionDenial(fake.db, {
          correlationId: cid,
          userId: 'stranger-1',
          sourceServerId: 'src-2',
          targetServerId: 'tgt-1',
          action: MACHINE_ACTION.EXEC,
          reason: MACHINE_DENIAL_REASON.NO_ACCESS,
          commandSha256: sha(`deny_${i}_`),
          commandLength: 9,
          delegatedActorUserId: 'participant-2',
          accessSource: null,
          now,
        })).toBe(true);
      }
    }

    // Wait for triggered background flushes (100 at #100, 100 at #200).
    await flushMachineExecAuditBuffer(fake.db);

    expect(fake.executes.length).toBe(3);
    expect(fake.executes.every((e) => /INSERT INTO machine_exec_audit/i.test(e.sql))).toBe(true);
    expect(fake.executes.some((e) => /\bUPDATE\s+machine_exec_audit\b/i.test(e.sql) && !/DO UPDATE/i.test(e.sql))).toBe(false);
    // Max params per batch is 100 * 18 = 1800, far below PG 65535 limit.
    for (const exec of fake.executes) {
      expect(exec.params.length).toBeLessThanOrEqual(100 * 18);
    }
    expect(fake.rowsByCorrelation.size).toBe(total);
    expect(fake.rowsByCorrelation.get('cid_0000')).toMatchObject({
      outcome: 'completed',
      exit_code: 0,
      timed_out: false,
      duration_ms: 42,
      action: MACHINE_ACTION.EXEC,
      decision: 'allowed',
      delegated_actor_user_id: 'participant-1',
      access_source: 'share',
    });
    expect(fake.rowsByCorrelation.get('cid_0001')).toMatchObject({
      outcome: 'authorized',
      decision: 'allowed',
      action: MACHINE_ACTION.FILE_SEND,
    });
    expect(fake.rowsByCorrelation.get('cid_0002')).toMatchObject({
      outcome: 'node_timeout',
      timed_out: true,
      duration_ms: 5000,
    });
    expect(fake.rowsByCorrelation.get('cid_0003')).toMatchObject({
      outcome: 'denied',
      decision: 'denied',
      reason: MACHINE_DENIAL_REASON.NO_ACCESS,
      delegated_actor_user_id: 'participant-2',
    });
    expect(settleMachineExecAuditIntent(fake.db, 'does-not-exist', {
      outcome: 'completed',
      exitCode: 0,
      timedOut: false,
      durationMs: 1,
      now: Date.now(),
    })).toBe(false);
  });

  it('auto-flushes on listMachineActionAudit for read-your-writes consistency and keeps SELECT working even if flush fails', async () => {
    const fake = createFakeDb();
    configureMachineExecAuditBufferForTests(fake.db, { flushIntervalMs: 60_000 });

    stageMachineExecAuditIntent(fake.db, {
      correlationId: 'cid-ryw',
      userId: 'owner-1',
      sourceServerId: 'src-1',
      targetServerId: 'tgt-ryw',
      commandSha256: sha('ryw_'),
      commandLength: 10,
      shell: 'sh',
      now: 1000,
    });
    settleMachineExecAuditIntent(fake.db, 'cid-ryw', {
      outcome: 'completed',
      exitCode: 0,
      timedOut: false,
      durationMs: 12,
      now: 1012,
    });
    // Still buffered, zero DB writes yet.
    expect(fake.executes.length).toBe(0);

    const rows = await listMachineActionAudit(fake.db, 'tgt-ryw', { limit: 10 });
    expect(fake.executes.length).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      correlationId: 'cid-ryw',
      outcome: 'completed',
      decision: 'allowed',
      commandSha256: sha('ryw_'),
    });

    // Simulate PG outage on next write: listMachineActionAudit must still execute SELECT cleanly.
    const failingFake = createFakeDb({
      onExecute: async () => { throw new Error('pg_down'); },
      onQuery: async () => [{
        correlation_id: 'old-row',
        action: 'exec',
        decision: 'allowed',
        reason: null,
        outcome: 'completed',
        user_id: 'owner-1',
        delegated_actor_user_id: null,
        source_server_id: 'src-1',
        access_source: 'owner',
        command_sha256: sha('old_'),
        command_length: 5,
        created_at: 999,
      }],
    });
    configureMachineExecAuditBufferForTests(failingFake.db, { flushIntervalMs: 60_000 });
    await recordMachineActionAuthorized(failingFake.db, {
      correlationId: 'cid-fail-ryw',
      userId: 'owner-1',
      sourceServerId: 'src-1',
      targetServerId: 'tgt-ryw',
      commandSha256: sha('fail_'),
      commandLength: 5,
      shell: 'exec',
      now: 2000,
    });
    const history = await listMachineActionAudit(failingFake.db, 'tgt-ryw', { limit: 10 });
    expect(history).toHaveLength(1);
    expect(history[0]?.correlationId).toBe('old-row');
    expect(getMachineExecAuditBufferStats(failingFake.db)).toMatchObject({
      queued: 1,
      failedFlushCount: 1,
    });
  });

  it('flushes both completed rows and in-flight pending intents during shutdown, then upgrades pending -> completed on late settle', async () => {
    const fake1 = createFakeDb();
    const fake2 = createFakeDb();
    configureMachineExecAuditBufferForTests(fake1.db, { flushIntervalMs: 60_000 });
    configureMachineExecAuditBufferForTests(fake2.db, { flushIntervalMs: 60_000 });

    stageMachineExecAuditIntent(fake1.db, {
      correlationId: 'cid-inflight',
      userId: 'owner-1',
      sourceServerId: 'src-1',
      targetServerId: 'tgt-1',
      commandSha256: sha('inflight_'),
      commandLength: 12,
      shell: 'sh',
      now: 1000,
    });
    await recordMachineActionAuthorized(fake2.db, {
      correlationId: 'cid-db2',
      userId: 'owner-2',
      sourceServerId: 'src-2',
      targetServerId: 'tgt-2',
      commandSha256: sha('db2_'),
      commandLength: 8,
      shell: MACHINE_ACTION.FILE_FETCH,
      now: 1001,
      action: MACHINE_ACTION.FILE_FETCH,
    });

    await flushAllMachineExecAuditBuffers({ includePending: true, timeoutMs: 2_000 });

    expect(fake1.rowsByCorrelation.get('cid-inflight')?.outcome).toBe('pending');
    expect(fake2.rowsByCorrelation.get('cid-db2')?.outcome).toBe('authorized');

    // Late settle after shutdown snapshot must still upgrade the same correlation_id to completed.
    expect(settleMachineExecAuditIntent(fake1.db, 'cid-inflight', {
      outcome: 'completed',
      exitCode: 0,
      timedOut: false,
      durationMs: 300,
      now: 1300,
    })).toBe(true);
    await flushMachineExecAuditBuffer(fake1.db);
    expect(fake1.rowsByCorrelation.get('cid-inflight')).toMatchObject({
      outcome: 'completed',
      exit_code: 0,
      duration_ms: 300,
    });
    // Completely isolated across DB instances.
    expect(fake1.rowsByCorrelation.has('cid-db2')).toBe(false);
    expect(fake2.rowsByCorrelation.has('cid-inflight')).toBe(false);
  });

  it('bounds shutdown flush with timeoutMs when PG hangs', async () => {
    const hanging = createFakeDb({
      onExecute: () => new Promise(() => { /* intentionally never resolves */ }),
    });
    configureMachineExecAuditBufferForTests(hanging.db, { flushIntervalMs: 60_000 });
    await recordMachineActionAuthorized(hanging.db, {
      correlationId: 'cid-hang',
      userId: 'owner-1',
      sourceServerId: 'src-1',
      targetServerId: 'tgt-1',
      commandSha256: sha('hang_'),
      commandLength: 4,
      shell: 'exec',
      now: 1000,
    });
    const started = Date.now();
    await flushAllMachineExecAuditBuffers({ includePending: true, timeoutMs: 80 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('bounds queue and pending memory under PG outage, drops oldest on overflow, retains failed batches, and recovers cleanly', async () => {
    let fail = true;
    const fake = createFakeDb({
      onExecute: async (sql, params) => {
        if (fail) throw new Error('pg_unavailable');
        const colsPerRow = 18;
        const rowCount = params.length / colsPerRow;
        for (let i = 0; i < rowCount; i += 1) {
          fake.rowsByCorrelation.set(String(params[i * colsPerRow]), { outcome: params[i * colsPerRow + 7] });
        }
        return { changes: rowCount };
      },
    });
    configureMachineExecAuditBufferForTests(fake.db, {
      maxBatchSize: 5,
      maxBufferSize: 6,
      maxPendingIntents: 3,
      flushIntervalMs: 60_000,
    });

    // Overflow pendingIntents (3 max): oldest pending intent spills into queue cleanly.
    for (let i = 0; i < 4; i += 1) {
      stageMachineExecAuditIntent(fake.db, {
        correlationId: `pend_${i}`,
        userId: 'u',
        sourceServerId: 's',
        targetServerId: 't',
        commandSha256: sha(`p_${i}_`),
        commandLength: 1,
        shell: 'sh',
        now: 1000 + i,
      });
    }
    expect(getMachineExecAuditBufferStats(fake.db).pending).toBe(3);

    // Enqueue 8 more completed rows while PG is down -> capped at maxBufferSize=6.
    for (let i = 0; i < 8; i += 1) {
      await recordMachineActionAuthorized(fake.db, {
        correlationId: `q_${i}`,
        userId: 'u',
        sourceServerId: 's',
        targetServerId: 't',
        commandSha256: sha(`q_${i}_`),
        commandLength: 1,
        shell: 'exec',
        now: 2000 + i,
      });
    }
    await flushMachineExecAuditBuffer(fake.db);
    const statsDown = getMachineExecAuditBufferStats(fake.db);
    expect(statsDown.queued).toBeLessThanOrEqual(6);
    expect(statsDown.dropped).toBeGreaterThan(0);
    expect(statsDown.failedFlushCount).toBeGreaterThan(0);

    // PG recovers -> retained batch flushes cleanly.
    fail = false;
    await flushMachineExecAuditBuffer(fake.db);
    expect(getMachineExecAuditBufferStats(fake.db).queued).toBe(0);
    expect(fake.rowsByCorrelation.size).toBeGreaterThan(0);
    expect(fake.rowsByCorrelation.has('q_7')).toBe(true);
  });

  it('deduplicates duplicate correlation_ids within the same multi-row batch and prevents pending from overwriting terminal', async () => {
    const fake = createFakeDb();
    configureMachineExecAuditBufferForTests(fake.db, { flushIntervalMs: 60_000 });
    await recordMachineActionAuthorized(fake.db, {
      correlationId: 'dup-1',
      userId: 'u',
      sourceServerId: 's',
      targetServerId: 't',
      commandSha256: sha('dup_'),
      commandLength: 3,
      shell: 'exec',
      now: 100,
    });
    // Enqueue a stale pending snapshot with same correlation_id in the same batch.
    stageMachineExecAuditIntent(fake.db, {
      correlationId: 'dup-1',
      userId: 'u',
      sourceServerId: 's',
      targetServerId: 't',
      commandSha256: sha('dup_'),
      commandLength: 3,
      shell: 'exec',
      now: 90,
    });
    await flushMachineExecAuditBuffer(fake.db, { includePending: true });
    expect(fake.executes).toHaveLength(1);
    expect(fake.executes[0]!.params.length).toBe(18);
    expect(fake.rowsByCorrelation.get('dup-1')?.outcome).toBe('authorized');
  });

  it('uses an unref() timer for periodic background flushes', async () => {
    const sample = setTimeout(() => {}, 10_000);
    const unrefSpy = vi.spyOn(Object.getPrototypeOf(sample), 'unref');
    clearTimeout(sample);
    try {
      const fake = createFakeDb();
      configureMachineExecAuditBufferForTests(fake.db, {
        maxBatchSize: 100,
        flushIntervalMs: 80,
      });
      await recordMachineActionAuthorized(fake.db, {
        correlationId: 'timer-1',
        userId: 'u',
        sourceServerId: 's',
        targetServerId: 't',
        commandSha256: sha('timer_'),
        commandLength: 4,
        shell: 'exec',
        now: 1000,
      });
      expect(fake.executes).toHaveLength(0);
      expect(unrefSpy).toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(fake.executes).toHaveLength(1);
      expect(fake.rowsByCorrelation.get('timer-1')?.outcome).toBe('authorized');
    } finally {
      unrefSpy.mockRestore();
    }
  });

  it('machineExecAuditIntentStore performs zero PG writes on record/settle while returning live admission/auth epochs', async () => {
    const fake = createFakeDb({
      onQueryOne: async (_sql, params) => {
        const keys = params[0] as string[];
        return { epoch: keys.includes('server:src-1') ? 7 : 3 };
      },
    });
    configureMachineExecAuditBufferForTests(fake.db, { flushIntervalMs: 60_000 });

    const recorded = await machineExecAuditIntentStore.record(fake.db, {
      correlationId: 'exec-store-1',
      userId: 'owner-1',
      sourceServerId: 'src-1',
      targetServerId: 'tgt-1',
      shell: 'bash',
      commandSha256: sha('cmd_'),
      commandLengthBytes: 15,
      accessSource: 'owner',
      admissionScopeKeys: ['__global__', 'server:tgt-1'],
      authScopeKeys: ['__global__', 'server:src-1'],
    });
    expect(recorded).toMatchObject({ admissionEpoch: 3, authEpoch: 7 });
    expect(recorded?.auditHandle).toBeDefined();
    // ZERO PG writes during record!
    expect(fake.executes).toHaveLength(0);

    await machineExecAuditIntentStore.settle(fake.db, 'exec-store-1', 'completed', {
      exitCode: 0,
      timedOut: false,
      durationMs: 25,
    }, recorded?.auditHandle);
    // Still ZERO sync PG writes during settle!
    expect(fake.executes).toHaveLength(0);

    await flushMachineExecAuditBuffer(fake.db);
    expect(fake.executes).toHaveLength(1);
    expect(fake.rowsByCorrelation.get('exec-store-1')).toMatchObject({
      outcome: 'completed',
      exit_code: 0,
      duration_ms: 25,
      command_sha256: sha('cmd_'),
    });
  });

  it('keeps single-flight execute, bounded queue, and O(1) waiters under hanging write + 250 enqueues', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let callIdx = 0;
    const fake = createFakeDb({
      onExecute: async (_sql, params) => {
        callIdx += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (callIdx === 1) await firstGate;
          const rowCount = params.length / 18;
          for (let i = 0; i < rowCount; i += 1) {
            fake.rowsByCorrelation.set(String(params[i * 18]), { outcome: params[i * 18 + 7] });
          }
          return { changes: rowCount };
        } finally {
          inFlight -= 1;
        }
      },
    });
    configureMachineExecAuditBufferForTests(fake.db, {
      maxBatchSize: 2,
      maxBufferSize: 4,
      flushIntervalMs: 60_000,
    });

    for (let i = 0; i < 250; i += 1) {
      await recordMachineActionAuthorized(fake.db, {
        correlationId: `hang_${i}`,
        userId: 'u',
        sourceServerId: 's',
        targetServerId: 't',
        commandSha256: sha(`h_${i}_`),
        commandLength: 1,
        shell: 'exec',
        now: 1000 + i,
      });
    }
    expect(maxInFlight).toBe(1);
    expect(fake.executes).toHaveLength(1);
    expect(getMachineExecAuditBufferStats(fake.db).queued).toBe(4);

    releaseFirst();
    await flushMachineExecAuditBuffer(fake.db);
    expect(maxInFlight).toBe(1);
    expect(getMachineExecAuditBufferStats(fake.db).queued).toBe(0);
    // 2 rows in first hung batch + 4 retained newest rows = 6 total flushed.
    expect(fake.rowsByCorrelation.size).toBe(6);
  });

  it('prevents re-entrant concurrent executes when sweeping stale pending intents during flush', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    const fake = createFakeDb({
      onExecute: async (_sql, params) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => { resolvers.push(resolve); });
        try {
          const rowCount = params.length / 18;
          for (let i = 0; i < rowCount; i += 1) {
            fake.rowsByCorrelation.set(String(params[i * 18]), { outcome: params[i * 18 + 7] });
          }
          return { changes: rowCount };
        } finally {
          inFlight -= 1;
        }
      },
    });
    configureMachineExecAuditBufferForTests(fake.db, {
      maxBatchSize: 2,
      maxBufferSize: 100,
      pendingStaleMs: 30,
      flushIntervalMs: 60_000,
    });

    for (let i = 0; i < 8; i += 1) {
      stageMachineExecAuditIntent(fake.db, {
        correlationId: `stale_${i}`,
        userId: 'u',
        sourceServerId: 's',
        targetServerId: 't',
        commandSha256: sha(`st_${i}_`),
        commandLength: 1,
        shell: 'sh',
        now: 1000 + i,
      });
    }
    await new Promise((r) => setTimeout(r, 120));
    expect(maxInFlight).toBe(1);
    for (let i = 0; i < 2; i += 1) {
      await recordMachineActionAuthorized(fake.db, {
        correlationId: `fresh_${i}`,
        userId: 'u',
        sourceServerId: 's',
        targetServerId: 't',
        commandSha256: sha(`fr_${i}_`),
        commandLength: 1,
        shell: 'exec',
        now: 2000 + i,
      });
    }
    expect(maxInFlight).toBe(1);
    // Drain every serialized batch.
    const flushPromise = flushMachineExecAuditBuffer(fake.db);
    const drainTimer = setInterval(() => {
      while (resolvers.length > 0) resolvers.shift()!();
    }, 5);
    try {
      await flushPromise;
    } finally {
      clearInterval(drainTimer);
    }
    expect(maxInFlight).toBe(1);
    expect(fake.rowsByCorrelation.size).toBe(10);
  });

  it('still settles long-running pending intents via retained handle after stale sweep timer AND capacity eviction', async () => {
    const fake = createFakeDb();
    configureMachineExecAuditBufferForTests(fake.db, {
      maxBatchSize: 10,
      maxPendingIntents: 2,
      pendingStaleMs: 40,
      flushIntervalMs: 60_000,
    });

    const handleEvicted = stageMachineExecAuditIntent(fake.db, {
      correlationId: 'long-evicted',
      userId: 'u',
      sourceServerId: 's',
      targetServerId: 't',
      commandSha256: sha('ev_'),
      commandLength: 4,
      shell: 'bash',
      now: 1000,
    });
    const handleSwept = stageMachineExecAuditIntent(fake.db, {
      correlationId: 'long-swept',
      userId: 'u',
      sourceServerId: 's',
      targetServerId: 't',
      commandSha256: sha('sw_'),
      commandLength: 4,
      shell: 'bash',
      now: 1001,
    });
    // Evict `long-evicted` via capacity (maxPendingIntents=2).
    const handleThird = stageMachineExecAuditIntent(fake.db, {
      correlationId: 'long-third',
      userId: 'u',
      sourceServerId: 's',
      targetServerId: 't',
      commandSha256: sha('th_'),
      commandLength: 4,
      shell: 'bash',
      now: 1002,
    });

    // Wait for standalone pending-sweep timer (ZERO completed traffic!) to flush stale pending rows.
    await new Promise((r) => setTimeout(r, 120));
    expect(fake.rowsByCorrelation.get('long-evicted')?.outcome).toBe('pending');
    expect(fake.rowsByCorrelation.get('long-swept')?.outcome).toBe('pending');
    expect(fake.rowsByCorrelation.get('long-third')?.outcome).toBe('pending');

    // Long-running requests finish later: handle still upgrades pending -> terminal!
    expect(settleMachineExecAuditIntent(fake.db, 'long-evicted', {
      outcome: 'completed',
      exitCode: 0,
      timedOut: false,
      durationMs: 2_000_000,
      now: 2_001_000,
    }, handleEvicted)).toBe(true);
    expect(settleMachineExecAuditIntent(fake.db, 'long-swept', {
      outcome: 'node_timeout',
      exitCode: null,
      timedOut: true,
      durationMs: 3_600_000,
      now: 3_601_000,
    }, handleSwept)).toBe(true);
    expect(settleMachineExecAuditIntent(fake.db, 'long-third', {
      outcome: 'spawn_error',
      exitCode: null,
      timedOut: false,
      durationMs: 500,
      now: 1_500,
    }, handleThird)).toBe(true);

    await flushMachineExecAuditBuffer(fake.db);
    expect(fake.rowsByCorrelation.get('long-evicted')).toMatchObject({ outcome: 'completed', exit_code: 0 });
    expect(fake.rowsByCorrelation.get('long-swept')).toMatchObject({ outcome: 'node_timeout', timed_out: true });
    expect(fake.rowsByCorrelation.get('long-third')).toMatchObject({ outcome: 'spawn_error' });
  });

  it('isolates deterministic PG constraint errors (23503) via bisection so healthy rows still persist', async () => {
    const fake = createFakeDb({
      onExecute: async (_sql, params) => {
        const colsPerRow = 18;
        const rowCount = params.length / colsPerRow;
        for (let i = 0; i < rowCount; i += 1) {
          if (params[i * colsPerRow + 1] === 'deleted-user') {
            const err = new Error('insert or update on table "machine_exec_audit" violates foreign key constraint') as Error & { code: string };
            err.code = '23503';
            throw err;
          }
        }
        for (let i = 0; i < rowCount; i += 1) {
          fake.rowsByCorrelation.set(String(params[i * colsPerRow]), { outcome: params[i * colsPerRow + 7] });
        }
        return { changes: rowCount };
      },
    });
    configureMachineExecAuditBufferForTests(fake.db, { maxBatchSize: 10, flushIntervalMs: 60_000 });

    for (const [cid, uid] of [['ok-1', 'healthy-a'], ['bad-1', 'deleted-user'], ['ok-2', 'healthy-b'], ['ok-3', 'healthy-c']]) {
      await recordMachineActionAuthorized(fake.db, {
        correlationId: cid!,
        userId: uid!,
        sourceServerId: 's',
        targetServerId: 't',
        commandSha256: sha(`${cid}_`),
        commandLength: 2,
        shell: 'exec',
        now: 1000,
      });
    }
    await flushMachineExecAuditBuffer(fake.db);
    expect([...fake.rowsByCorrelation.keys()].sort()).toEqual(['ok-1', 'ok-2', 'ok-3']);
    expect(getMachineExecAuditBufferStats(fake.db)).toMatchObject({
      queued: 0,
      dropped: 1,
      poisonDropped: 1,
    });
  });

  it('retains remaining healthy rows if a transient error strikes mid-bisection', async () => {
    let transientFired = false;
    const fake = createFakeDb({
      onExecute: async (_sql, params) => {
        const colsPerRow = 18;
        const rowCount = params.length / colsPerRow;
        const users = Array.from({ length: rowCount }, (_, i) => String(params[i * colsPerRow + 1]));
        if (users.includes('deleted-user') && rowCount > 1) {
          const err = new Error('fk violation') as Error & { code: string };
          err.code = '23503';
          throw err;
        }
        if (users.includes('healthy-b') && !transientFired) {
          transientFired = true;
          throw new Error('connection reset');
        }
        if (users.includes('deleted-user')) {
          const err = new Error('fk violation') as Error & { code: string };
          err.code = '23503';
          throw err;
        }
        for (let i = 0; i < rowCount; i += 1) {
          fake.rowsByCorrelation.set(String(params[i * colsPerRow]), { outcome: params[i * colsPerRow + 7] });
        }
        return { changes: rowCount };
      },
    });
    configureMachineExecAuditBufferForTests(fake.db, { maxBatchSize: 10, flushIntervalMs: 60_000 });
    for (const [cid, uid] of [['ok-1', 'healthy-a'], ['bad-1', 'deleted-user'], ['ok-2', 'healthy-b']]) {
      await recordMachineActionAuthorized(fake.db, {
        correlationId: cid!,
        userId: uid!,
        sourceServerId: 's',
        targetServerId: 't',
        commandSha256: sha(`${cid}_`),
        commandLength: 2,
        shell: 'exec',
        now: 1000,
      });
    }
    await flushMachineExecAuditBuffer(fake.db);
    // Transient error happened during right-half after left-half persisted; healthy-b + bad-1 are retained for retry.
    expect(fake.rowsByCorrelation.has('ok-1')).toBe(true);
    expect(getMachineExecAuditBufferStats(fake.db).queued).toBeGreaterThanOrEqual(1);
    await flushMachineExecAuditBuffer(fake.db);
    expect([...fake.rowsByCorrelation.keys()].sort()).toEqual(['ok-1', 'ok-2']);
    expect(getMachineExecAuditBufferStats(fake.db).poisonDropped).toBe(1);
  });

  it('bounds listMachineActionAudit flush wait when write hangs while read connection is healthy', async () => {
    const fake = createFakeDb({
      onExecute: () => new Promise(() => { /* write socket wedged */ }),
      onQuery: async () => [{
        correlation_id: 'hist-1',
        action: MACHINE_ACTION.EXEC,
        decision: 'allowed',
        reason: null,
        outcome: 'completed',
        user_id: 'owner-1',
        delegated_actor_user_id: null,
        source_server_id: 'src-1',
        access_source: 'owner',
        command_sha256: sha('hist_'),
        command_length: 4,
        created_at: 1000,
      }],
    });
    configureMachineExecAuditBufferForTests(fake.db, {
      flushIntervalMs: 60_000,
      readFlushTimeoutMs: 60,
    });
    await recordMachineActionAuthorized(fake.db, {
      correlationId: 'stuck-write',
      userId: 'owner-1',
      sourceServerId: 'src-1',
      targetServerId: 'tgt-1',
      commandSha256: sha('stuck_'),
      commandLength: 5,
      shell: 'exec',
      now: 2000,
    });
    const started = Date.now();
    const rows = await listMachineActionAudit(fake.db, 'tgt-1', { limit: 10 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.correlationId).toBe('hist-1');
  });

  it('bounds graceful shutdown even when BOTH audit flush AND db.close() hang', async () => {
    const hanging = createFakeDb({
      onExecute: () => new Promise(() => { /* wedged write */ }),
    });
    const hangingDb = Object.assign(hanging.db, {
      close: () => new Promise<void>(() => { /* pool.end() waiting on wedged socket */ }),
    });
    configureMachineExecAuditBufferForTests(hangingDb, { flushIntervalMs: 60_000 });
    await recordMachineActionAuthorized(hangingDb, {
      correlationId: 'shutdown-stuck',
      userId: 'owner-1',
      sourceServerId: 'src-1',
      targetServerId: 'tgt-1',
      commandSha256: sha('sd_'),
      commandLength: 3,
      shell: 'exec',
      now: 1000,
    });
    const started = Date.now();
    await shutdownMachineExecAuditAndDatabase(hangingDb, {
      auditTimeoutMs: 50,
      dbCloseTimeoutMs: 50,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await closeDatabaseWithTimeout({ close: async () => {} }, 100)).toBe(true);
  });

  it('prunes collected WeakRefs from activeBufferRefs when new buffers are created', () => {
    expect(getMachineExecAuditBufferRegistrySizeForTests()).toBeGreaterThanOrEqual(0);
    const fake1 = createFakeDb();
    configureMachineExecAuditBufferForTests(fake1.db, { flushIntervalMs: 60_000 });
    expect(getMachineExecAuditBufferRegistrySizeForTests()).toBe(1);
    const fake2 = createFakeDb();
    configureMachineExecAuditBufferForTests(fake2.db, { flushIntervalMs: 60_000 });
    expect(getMachineExecAuditBufferRegistrySizeForTests()).toBe(2);
  });

  it('keeps dedupe set strictly bounded at 0 during normal continuous draining of 50+ replenished rows', async () => {
    let replenished = 0;
    const fake = createFakeDb({
      onExecute: async (_sql, params) => {
        const colsPerRow = 18;
        const rowCount = params.length / colsPerRow;
        for (let i = 0; i < rowCount; i += 1) {
          fake.rowsByCorrelation.set(String(params[i * colsPerRow]), { outcome: params[i * colsPerRow + 7] });
        }
        if (replenished < 50) {
          replenished += 1;
          void recordMachineActionAuthorized(fake.db, {
            correlationId: `replenish_${replenished}`,
            userId: 'u',
            sourceServerId: 's',
            targetServerId: 't',
            commandSha256: sha(`rep_${replenished}_`),
            commandLength: 2,
            shell: 'exec',
            now: 2000 + replenished,
          });
        }
        return { changes: rowCount };
      },
    });
    configureMachineExecAuditBufferForTests(fake.db, {
      maxBatchSize: 2,
      maxBufferSize: 4,
      flushIntervalMs: 60_000,
    });
    for (let i = 0; i < 4; i += 1) {
      await recordMachineActionAuthorized(fake.db, {
        correlationId: `seed_${i}`,
        userId: 'u',
        sourceServerId: 's',
        targetServerId: 't',
        commandSha256: sha(`seed_${i}_`),
        commandLength: 2,
        shell: 'exec',
        now: 1000 + i,
      });
    }
    await flushMachineExecAuditBuffer(fake.db);
    expect(fake.rowsByCorrelation.size).toBe(54);
    expect(getMachineExecAuditBufferStats(fake.db).lastFlushedTerminalIdsSize).toBe(0);
  });

  it('keeps zero leaked waiters across 50 sequential read timeouts and recovers after hung write times out', async () => {
    let hang = true;
    let inFlight = 0;
    let maxInFlight = 0;
    let activeUnsettled = 0;
    let rejectHung!: (err: Error) => void;
    const fake = createFakeDb({
      onExecute: async (_sql, params) => {
        inFlight += 1;
        activeUnsettled += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (hang) {
            return await new Promise<never>((_resolve, reject) => { rejectHung = reject; });
          }
          const colsPerRow = 18;
          const rowCount = params.length / colsPerRow;
          for (let i = 0; i < rowCount; i += 1) {
            fake.rowsByCorrelation.set(String(params[i * colsPerRow]), { outcome: params[i * colsPerRow + 7] });
          }
          return { changes: rowCount };
        } finally {
          inFlight -= 1;
          activeUnsettled -= 1;
        }
      },
      onQuery: async () => [{
        correlation_id: 'hist-ok',
        action: MACHINE_ACTION.EXEC,
        decision: 'allowed',
        reason: null,
        outcome: 'completed',
        user_id: 'owner-1',
        delegated_actor_user_id: null,
        source_server_id: 'src-1',
        access_source: 'owner',
        command_sha256: sha('hist_'),
        command_length: 4,
        created_at: 1000,
      }],
    });
    configureMachineExecAuditBufferForTests(fake.db, {
      flushIntervalMs: 60_000,
      readFlushTimeoutMs: 5,
      writeAttemptTimeoutMs: 40,
    });
    await recordMachineActionAuthorized(fake.db, {
      correlationId: 'stuck-1',
      userId: 'owner-1',
      sourceServerId: 'src-1',
      targetServerId: 'tgt-1',
      commandSha256: sha('s1_'),
      commandLength: 3,
      shell: 'exec',
      now: 2000,
    });
    await recordMachineActionAuthorized(fake.db, {
      correlationId: 'stuck-2',
      userId: 'owner-1',
      sourceServerId: 'src-1',
      targetServerId: 'tgt-1',
      commandSha256: sha('s2_'),
      commandLength: 3,
      shell: 'exec',
      now: 2001,
    });

    // Trigger runner once, then execute 50 sequential read queries that all time out waiting.
    const timedOutRead = await listMachineActionAudit(fake.db, 'tgt-1', { limit: 5 });
    expect(timedOutRead).toHaveLength(1);
    for (let i = 0; i < 49; i += 1) {
      const rows = await listMachineActionAudit(fake.db, 'tgt-1', { limit: 5 });
      expect(rows).toHaveLength(1);
      expect(getMachineExecAuditBufferStats(fake.db).activeWaiters).toBe(0);
    }

    // Even after writeAttemptTimeoutMs fires, an unpooled non-cancellable execute MUST NOT overlap retries.
    await new Promise((r) => setTimeout(r, 80));
    expect(fake.executes).toHaveLength(1);
    expect(activeUnsettled).toBe(1);
    expect(maxInFlight).toBe(1);

    // Once the wedged unpooled write actually terminates, recovery flushes retained rows cleanly.
    hang = false;
    rejectHung(new Error('socket_reset'));
    await new Promise((r) => setTimeout(r, 20));
    await flushMachineExecAuditBuffer(fake.db);
    expect([...fake.rowsByCorrelation.keys()].sort()).toEqual(['stuck-1', 'stuck-2']);
    expect(getMachineExecAuditBufferStats(fake.db)).toMatchObject({
      queued: 0,
      activeWaiters: 0,
    });
    expect(getMachineExecAuditBufferStats(fake.db).failedFlushCount).toBeGreaterThanOrEqual(1);
    expect(maxInFlight).toBe(1);
  });

  it('never stacks overlapping executes on an unpooled hanging DB across rapid timer retries (auditor counterexample)', async () => {
    const fake = createFakeDb({
      onExecute: () => new Promise(() => { /* never settles */ }),
    });
    configureMachineExecAuditBufferForTests(fake.db, {
      maxBatchSize: 1,
      flushIntervalMs: 2,
      writeAttemptTimeoutMs: 8,
    });
    await recordMachineActionAuthorized(fake.db, {
      correlationId: 'single-hung',
      userId: 'u',
      sourceServerId: 's',
      targetServerId: 't',
      commandSha256: sha('sh_'),
      commandLength: 2,
      shell: 'exec',
      now: 1000,
    });
    await new Promise((r) => setTimeout(r, 65));
    expect(fake.executes).toHaveLength(1);
    expect(getMachineExecAuditBufferStats(fake.db).failedFlushCount).toBe(1);
    expect(getMachineExecAuditBufferStats(fake.db).queued).toBe(1);
  });

  it('destroys timed-out dedicated PoolClient sockets before retrying and drains once healthy', async () => {
    let hangCount = 2;
    let activeClients = 0;
    let maxActiveClients = 0;
    let activeQueries = 0;
    let maxActiveQueries = 0;
    let destroyedClients = 0;
    const persisted = new Map<string, string>();

    const fakePool = {
      connect: async () => {
        activeClients += 1;
        maxActiveClients = Math.max(maxActiveClients, activeClients);
        let rejectQuery: ((err: Error) => void) | null = null;
        let released = false;
        const client = {
          connection: {
            stream: {
              destroy: (err?: Error) => {
                rejectQuery?.(err ?? new Error('stream_destroyed'));
              },
            },
          },
          query: async (sql: string, params: unknown[] = []) => {
            if (/^\s*(SET|RESET)\s+statement_timeout/i.test(sql)) {
              return { rowCount: 0 };
            }
            activeQueries += 1;
            maxActiveQueries = Math.max(maxActiveQueries, activeQueries);
            try {
              if (hangCount > 0) {
                hangCount -= 1;
                return await new Promise<never>((_resolve, reject) => { rejectQuery = reject; });
              }
              const rowCount = params.length / 18;
              for (let i = 0; i < rowCount; i += 1) {
                persisted.set(String(params[i * 18]), String(params[i * 18 + 7]));
              }
              return { rowCount };
            } finally {
              activeQueries -= 1;
            }
          },
          release: (err?: Error) => {
            if (released) return;
            released = true;
            if (err) destroyedClients += 1;
            activeClients -= 1;
          },
        };
        return client;
      },
    };
    const pooledDb = new RealDatabase(fakePool as never, fakePool as never, false);
    configureMachineExecAuditBufferForTests(pooledDb, {
      maxBatchSize: 2,
      flushIntervalMs: 5,
      writeAttemptTimeoutMs: 15,
    });
    await recordMachineActionAuthorized(pooledDb, {
      correlationId: 'pool-1',
      userId: 'u',
      sourceServerId: 's',
      targetServerId: 't',
      commandSha256: sha('p1_'),
      commandLength: 2,
      shell: 'exec',
      now: 1000,
    });
    await recordMachineActionAuthorized(pooledDb, {
      correlationId: 'pool-2',
      userId: 'u',
      sourceServerId: 's',
      targetServerId: 't',
      commandSha256: sha('p2_'),
      commandLength: 2,
      shell: 'exec',
      now: 1001,
    });

    // Wait across 2 timeouts (+ server-window cooldowns) and 3rd healthy retry.
    await new Promise((r) => setTimeout(r, 280));
    await flushMachineExecAuditBuffer(pooledDb);
    expect(destroyedClients).toBe(2);
    expect(maxActiveClients).toBe(1);
    expect(maxActiveQueries).toBe(1);
    expect(activeClients).toBe(0);
    expect(activeQueries).toBe(0);
    expect([...persisted.keys()].sort()).toEqual(['pool-1', 'pool-2']);
    expect(getMachineExecAuditBufferStats(pooledDb).queued).toBe(0);
  });

  it('computes positive cooldown at disconnect time under default timeout ratio and on post-send connection errors', async () => {
    let connectCalls = 0;
    let mode: 'hang' | 'conn_error' | 'ok' = 'hang';
    const fakePool = {
      connect: async () => {
        connectCalls += 1;
        let rejectQuery: ((err: Error) => void) | null = null;
        return {
          connection: {
            stream: {
              destroy: (err?: Error) => {
                rejectQuery?.(err ?? new Error('stream_destroyed'));
              },
            },
          },
          query: async (sql: string) => {
            if (/^\s*(SET|RESET)\s+statement_timeout/i.test(sql)) {
              return { rowCount: 0 };
            }
            if (mode === 'hang') {
              return await new Promise<never>((_resolve, reject) => { rejectQuery = reject; });
            }
            if (mode === 'conn_error') {
              throw new Error('Connection terminated unexpectedly');
            }
            return { rowCount: 1 };
          },
          release: () => {},
        };
      },
    };
    const db = new RealDatabase(fakePool as never, fakePool as never, false);

    // 1) Default ratio (no explicit statementTimeoutMs): client timeout 100ms, server timeout 60ms.
    //    Cooldown MUST be positive at the moment timeout returns (NOT computed at query start!).
    let timeoutErr: unknown;
    try {
      await db.executeWithTimeout('INSERT INTO t VALUES (1)', [], 100);
    } catch (err) {
      timeoutErr = err;
    }
    expect(timeoutErr).toBeInstanceOf(DatabaseExecuteTimeoutError);
    const te = timeoutErr as DatabaseExecuteTimeoutError;
    expect(te.serverConfirmedCanceled).toBe(false);
    expect((te.retryNotBeforeMs ?? 0) - Date.now()).toBeGreaterThan(0);
    expect(connectCalls).toBe(1);

    // Immediate retry must be rejected by cooldown WITHOUT borrowing a second client.
    await expect(db.executeWithTimeout('INSERT INTO t VALUES (2)', [], 100)).rejects.toThrow(/db_execute_cooldown_/);
    expect(connectCalls).toBe(1);

    await new Promise((r) => setTimeout(r, Math.max(0, (te.retryNotBeforeMs ?? 0) - Date.now() + 20)));

    // 2) Post-send connection error (before client timer fires) enforces the same cooldown.
    mode = 'conn_error';
    let connErr: unknown;
    try {
      await db.executeWithTimeout('INSERT INTO t VALUES (3)', [], 100);
    } catch (err) {
      connErr = err;
    }
    expect(connErr).toBeInstanceOf(DatabaseExecuteTimeoutError);
    const ce = connErr as DatabaseExecuteTimeoutError;
    expect(ce.serverConfirmedCanceled).toBe(false);
    expect((ce.retryNotBeforeMs ?? 0) - Date.now()).toBeGreaterThan(0);
    expect(connectCalls).toBe(2);

    await expect(db.executeWithTimeout('INSERT INTO t VALUES (4)', [], 100)).rejects.toThrow(/db_execute_cooldown_/);
    expect(connectCalls).toBe(2);

    // 3) After cooldown elapses, healthy write borrows a client and succeeds.
    await new Promise((r) => setTimeout(r, Math.max(0, (ce.retryNotBeforeMs ?? 0) - Date.now() + 20)));
    mode = 'ok';
    await expect(db.executeWithTimeout('INSERT INTO t VALUES (5)', [], 100)).resolves.toEqual({ changes: 1 });
    expect(connectCalls).toBe(3);
  });

  it('waits out a retry cooldown that fits inside shutdown budget before closing the DB (auditor counterexample)', async () => {
    const events: string[] = [];
    const persisted = new Map<string, string>();
    let attempt = 0;
    const fakePool = {
      connect: async () => ({
        connection: { stream: { destroy: () => {} } },
        query: async (sql: string, params: unknown[] = []) => {
          if (/^\s*(SET|RESET)\s+statement_timeout/i.test(sql)) {
            return { rowCount: 0 };
          }
          attempt += 1;
          if (attempt === 1) {
            events.push('write_conn_drop');
            throw new Error('Connection terminated unexpectedly');
          }
          events.push('write_ok');
          const rowCount = params.length / 18;
          for (let i = 0; i < rowCount; i += 1) {
            persisted.set(String(params[i * 18]), String(params[i * 18 + 7]));
          }
          return { rowCount };
        },
        release: () => {},
      }),
      end: async () => {
        events.push('db_close');
      },
    };
    const pooledDb = new RealDatabase(fakePool as never, fakePool as never, false);
    configureMachineExecAuditBufferForTests(pooledDb, {
      maxBatchSize: 10,
      flushIntervalMs: 60_000,
      // default serverStatementTimeoutMs = 72ms, cooldown = 122ms (< 1000ms shutdown budget)
      writeAttemptTimeoutMs: 120,
    });

    await recordMachineActionAuthorized(pooledDb, {
      correlationId: 'sd-done-1',
      userId: 'u',
      sourceServerId: 's',
      targetServerId: 't',
      commandSha256: sha('sdd_'),
      commandLength: 2,
      shell: 'exec',
      now: 1000,
    });
    // First flush fails with unconfirmed post-send disconnect -> sets ~122ms cooldown.
    await flushMachineExecAuditBuffer(pooledDb);
    expect(persisted.size).toBe(0);
    expect(attempt).toBe(1);

    // Stage an in-flight pending intent before shutdown.
    stageMachineExecAuditIntent(pooledDb, {
      correlationId: 'sd-pend-1',
      userId: 'u',
      sourceServerId: 's',
      targetServerId: 't',
      commandSha256: sha('sdp_'),
      commandLength: 2,
      shell: 'sh',
      now: 1001,
    });

    const shutdownStarted = Date.now();
    await shutdownMachineExecAuditAndDatabase(pooledDb, {
      auditTimeoutMs: 1_000,
      dbCloseTimeoutMs: 500,
    });
    expect(Date.now() - shutdownStarted).toBeLessThan(600);

    expect(persisted.get('sd-done-1')).toBe('authorized');
    expect(persisted.get('sd-pend-1')).toBe('pending');
    expect(getMachineExecAuditBufferStats(pooledDb)).toMatchObject({ queued: 0 });
    expect(events).toEqual(['write_conn_drop', 'write_ok', 'write_ok', 'db_close']);
  });

  it('does not wait past shutdown budget when retry cooldown exceeds auditTimeoutMs', async () => {
    let closed = false;
    let attempts = 0;
    const fakePool = {
      connect: async () => ({
        connection: { stream: { destroy: () => {} } },
        query: async (sql: string) => {
          if (/^\s*(SET|RESET)\s+statement_timeout/i.test(sql)) {
            return { rowCount: 0 };
          }
          attempts += 1;
          throw new Error('Connection terminated unexpectedly');
        },
        release: () => {},
      }),
      end: async () => {
        closed = true;
      },
    };
    const pooledDb = new RealDatabase(fakePool as never, fakePool as never, false);
    configureMachineExecAuditBufferForTests(pooledDb, {
      maxBatchSize: 10,
      flushIntervalMs: 60_000,
      // serverStatementTimeoutMs = 3_000ms -> cooldown = 3_050ms (> 80ms shutdown budget)
      writeAttemptTimeoutMs: 5_000,
    });
    await recordMachineActionAuthorized(pooledDb, {
      correlationId: 'sd-long-cool',
      userId: 'u',
      sourceServerId: 's',
      targetServerId: 't',
      commandSha256: sha('sdl_'),
      commandLength: 2,
      shell: 'exec',
      now: 1000,
    });
    await flushMachineExecAuditBuffer(pooledDb);
    expect(attempts).toBe(1);

    const started = Date.now();
    await shutdownMachineExecAuditAndDatabase(pooledDb, {
      auditTimeoutMs: 80,
      dbCloseTimeoutMs: 200,
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(attempts).toBe(1);
    expect(closed).toBe(true);
  });
});
