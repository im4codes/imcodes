import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  CRON_CONTROL_CAPABILITY_V3,
  CRON_CONTROL_CONTRACT,
  CRON_DELIVERY_LEDGER_CAPABILITY_V2,
  CRON_EXACT_SEND_CAPABILITY_V1,
  CRON_MANAGED_TARGET_ONLY_CAPABILITY_V1,
  LEGACY_CRON_CONTROL_CONTRACT_V2,
  projectCronActionForDaemon,
  type CronCommandAction,
} from '../../shared/cron-types.js';

const mockSendToDaemon = vi.fn();
const mockHasDaemonCapability = vi.fn<(cap: string) => boolean>(() => false);

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    publishResourceChanged: vi.fn(),
    get: () => ({
      isDaemonConnected: () => true,
      sendToDaemon: (...args: unknown[]) => mockSendToDaemon(...args),
      hasDaemonCapability: (cap: string) => mockHasDaemonCapability(cap),
      daemonConnectionGeneration: () => 1,
    }),
  },
}));

vi.mock('../src/security/audit.js', () => ({
  logAudit: vi.fn().mockResolvedValue(undefined),
}));

import { dispatchJobNow, jobDispatchCron } from '../src/cron/job-dispatch.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';

function makeV3SelfManagedAction(): CronCommandAction {
  return {
    type: 'command',
    command: 'check status',
    selfManaged: true,
    cronControl: {
      contractId: CRON_CONTROL_CONTRACT.contractId,
      version: CRON_CONTROL_CONTRACT.version,
      scheduleId: 'job-skew-1',
      constraints: { ...CRON_CONTROL_CONTRACT.constraints },
    },
  };
}

function makeWireSkewEnv(action: CronCommandAction) {
  const job = {
    id: 'job-skew-1',
    server_id: 'srv-1',
    user_id: 'u-1',
    name: 'skew-job',
    cron_expr: '*/5 * * * *',
    project_name: 'proj',
    target_role: 'brain',
    target_session_name: null,
    action: JSON.stringify(action),
    timezone: 'UTC',
    status: 'active',
    last_run_at: null,
    next_run_at: Date.now() - 1000,
    expires_at: null,
    completion_policy: 'recurring',
    created_at: 1,
    updated_at: 1,
  };
  const db: Database = {
    queryOne: async <T = unknown>(sql: string): Promise<T | null> => {
      const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (s.includes('information_schema.columns')) return null;
      if (s.includes('from servers where id')) {
        return { exists: true, user_id: 'u-1', owner_status: 'active', actor_status: 'active' } as T;
      }
      if (s.includes('select status') && s.includes('from users')) {
        return { status: 'active' } as T;
      }
      if (s.includes('select (select u.status')) {
        return { actor_status: 'active', owner_status: 'active' } as T;
      }
      if (s.includes('from cron_jobs j left join cron_job_provenance')) {
        return { ...job, prov_creator_user_id: null, prov_shared: null, prov_present: false } as T;
      }
      if (s.includes('from cron_job_provenance')) return null;
      if (s.includes('from cron_jobs where id')) return job as T;
      if (s.includes('insert into cron_executions')) return { id: 'exec-1' } as T;
      if (s.includes('returning')) return { id: 'exec-1', next_run_at: Date.now() + 60_000 } as T;
      return null;
    },
    query: async <T = unknown>(sql: string): Promise<T[]> => {
      const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (s.includes('from cron_jobs') && s.includes('next_run_at <= $1')) {
        return [job] as T[];
      }
      return [];
    },
    execute: async () => ({ changes: 1 }) as never,
    transaction: async (fn) => fn({
      queryOne: async <T = unknown>(sql: string): Promise<T | null> => {
        const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();
        if (s.includes('from cron_jobs where id')) return job as T;
        if (s.includes('from cron_job_provenance')) return null;
        if (s.includes('from servers where id')) return { exists: true, user_id: 'u-1', owner_status: 'active', actor_status: 'active' } as T;
        if (s.includes('from users where id')) return { status: 'active' } as T;
        if (s.includes('insert into cron_executions')) return { id: 'exec-1' } as T;
        if (s.includes('returning')) return { id: 'exec-1', next_run_at: Date.now() + 60_000 } as T;
        return null;
      },
      query: async <T = unknown>(sql: string): Promise<T[]> => {
        const s = sql.toLowerCase().replace(/\s+/g, ' ').trim();
        if (s.includes('from cron_jobs') && s.includes('next_run_at <= $1')) {
          return [job] as T[];
        }
        return [];
      },
      execute: async () => ({ changes: 1 }) as never,
    } as unknown as Database),
  };
  return { env: { DB: db, JWT_SIGNING_KEY: 'x'.repeat(32) } as unknown as Env, job };
}

describe('P0-7 cron control v3 -> v2 wire skew projection', () => {
  beforeEach(() => {
    mockSendToDaemon.mockReset();
    mockHasDaemonCapability.mockReset();
  });

  it('projects v3 actions to exact canonical v2 for daemons without cron_control_v3 and keeps v3 for capable daemons', () => {
    const v3 = makeV3SelfManagedAction();
    const downgraded = projectCronActionForDaemon(v3, false) as CronCommandAction;
    expect(downgraded.cronControl).toEqual({
      contractId: LEGACY_CRON_CONTROL_CONTRACT_V2.contractId,
      version: LEGACY_CRON_CONTROL_CONTRACT_V2.version,
      scheduleId: 'job-skew-1',
      constraints: LEGACY_CRON_CONTROL_CONTRACT_V2.constraints,
    });
    // Original object stays v3.
    expect(v3.cronControl?.contractId).toBe(CRON_CONTROL_CONTRACT.contractId);
    expect(projectCronActionForDaemon(v3, true)).toBe(v3);
  });

  it('sends v2 on the wire in dispatchJobNow and jobDispatchCron when daemon lacks cron_control_v3, and v3 when supported', async () => {
    const v3 = makeV3SelfManagedAction();

    // 1. Old daemon (no cron_control_v3)
    mockHasDaemonCapability.mockImplementation(() => false);
    const oldEnv = makeWireSkewEnv(v3);
    await dispatchJobNow(oldEnv.env, oldEnv.job as never);
    await jobDispatchCron(oldEnv.env);
    expect(mockSendToDaemon).toHaveBeenCalledTimes(2);
    for (const call of mockSendToDaemon.mock.calls) {
      const msg = (typeof call[0] === 'string' ? JSON.parse(call[0]) : call[0]) as { action: CronCommandAction };
      expect(msg.action.cronControl?.contractId).toBe(LEGACY_CRON_CONTROL_CONTRACT_V2.contractId);
      expect(msg.action.cronControl?.version).toBe(LEGACY_CRON_CONTROL_CONTRACT_V2.version);
      expect(msg.action.cronControl?.constraints).toEqual(LEGACY_CRON_CONTROL_CONTRACT_V2.constraints);
    }
    // DB row itself remained v3.
    expect(JSON.parse(oldEnv.job.action).cronControl.contractId).toBe(CRON_CONTROL_CONTRACT.contractId);

    // 2. New daemon (advertises cron_control_v3)
    mockSendToDaemon.mockReset();
    mockHasDaemonCapability.mockImplementation((cap) => cap === CRON_CONTROL_CAPABILITY_V3);
    const newEnv = makeWireSkewEnv(v3);
    await dispatchJobNow(newEnv.env, newEnv.job as never);
    await jobDispatchCron(newEnv.env);
    expect(mockSendToDaemon).toHaveBeenCalledTimes(2);
    for (const call of mockSendToDaemon.mock.calls) {
      const msg = (typeof call[0] === 'string' ? JSON.parse(call[0]) : call[0]) as { action: CronCommandAction };
      expect(msg.action.cronControl?.contractId).toBe(CRON_CONTROL_CONTRACT.contractId);
      expect(msg.action.cronControl?.version).toBe(CRON_CONTROL_CONTRACT.version);
    }
  });

  it('refuses dispatching managedTargetOnly commands to legacy daemons lacking cron_managed_target_only_v1 while keeping legacy commands working', async () => {
    const managedAction: CronCommandAction = {
      ...makeV3SelfManagedAction(),
      managedTargetOnly: true,
    };

    // Old daemon supports v1/v2/v3 but NOT cron_managed_target_only_v1.
    mockHasDaemonCapability.mockImplementation((cap) => (
      cap === CRON_EXACT_SEND_CAPABILITY_V1
      || cap === CRON_DELIVERY_LEDGER_CAPABILITY_V2
      || cap === CRON_CONTROL_CAPABILITY_V3
    ));
    const oldEnv = makeWireSkewEnv(managedAction);
    await expect(dispatchJobNow(oldEnv.env, oldEnv.job as never)).rejects.toThrow('daemon_upgrade_required_managed_target_only');
    await jobDispatchCron(oldEnv.env);
    expect(mockSendToDaemon).not.toHaveBeenCalled();

    // Legacy self-managed command without managedTargetOnly still dispatches to the same old daemon.
    const legacyEnv = makeWireSkewEnv(makeV3SelfManagedAction());
    await dispatchJobNow(legacyEnv.env, legacyEnv.job as never);
    await jobDispatchCron(legacyEnv.env);
    expect(mockSendToDaemon).toHaveBeenCalledTimes(2);

    // Capable daemon receives managedTargetOnly: true intact.
    mockSendToDaemon.mockReset();
    mockHasDaemonCapability.mockImplementation((cap) => (
      cap === CRON_CONTROL_CAPABILITY_V3 || cap === CRON_MANAGED_TARGET_ONLY_CAPABILITY_V1
    ));
    const newEnv = makeWireSkewEnv(managedAction);
    await dispatchJobNow(newEnv.env, newEnv.job as never);
    await jobDispatchCron(newEnv.env);
    expect(mockSendToDaemon).toHaveBeenCalledTimes(2);
    for (const call of mockSendToDaemon.mock.calls) {
      const msg = (typeof call[0] === 'string' ? JSON.parse(call[0]) : call[0]) as { action: CronCommandAction };
      expect(msg.action.managedTargetOnly).toBe(true);
    }
  });
});
