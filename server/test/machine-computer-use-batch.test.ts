import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { MACHINE_ACTION, machineActionForComputerUseTool } from '../../shared/machine-access-policy.js';
import type { Database } from '../src/db/client.js';

const { mockResolveAuth, mockResolveTarget, mockAdmitMachineAction } = vi.hoisted(() => ({
  mockResolveAuth: vi.fn(async () => ({ userId: 'owner_1', serverId: 'srv_source_1', nodeRole: NODE_ROLE.FULL })),
  mockResolveTarget: vi.fn(async (_db: unknown, ref: string) => ref),
  mockAdmitMachineAction: vi.fn(async () => ({ ok: true as const, target: { access_source: 'owner' } })),
}));

vi.mock('../src/security/authorization.js', () => ({
  resolveAuth: mockResolveAuth,
}));

vi.mock('../src/share/machine-access.js', () => ({
  resolveMachineTargetServerId: mockResolveTarget,
}));

vi.mock('../src/share/shared-machine-authority.js', () => ({
  admitMachineAction: mockAdmitMachineAction,
}));

import { createMachineComputerUseRoutes } from '../src/routes/machine-computer-use.js';
import {
  describeActionPayload,
  redactComputerUsePayloadForAudit,
  resetMachineActionGateForTests,
} from '../src/security/machine-action-gate.js';
import {
  flushMachineExecAuditBuffer,
  getMachineExecAuditBufferStats,
  resetMachineExecAuditBuffersForTests,
} from '../src/security/machine-exec-audit.js';

describe('machine computer use OCU 2.0 gate & audit redaction', () => {
  beforeEach(() => {
    resetMachineActionGateForTests();
    resetMachineExecAuditBuffersForTests();
    vi.clearAllMocks();
  });

  it('classifies action_batch and browser_batch as GUI_INPUT and strips all step secrets from audit helpers', () => {
    expect(machineActionForComputerUseTool('action_batch')).toBe(MACHINE_ACTION.GUI_INPUT);
    expect(machineActionForComputerUseTool('browser_batch')).toBe(MACHINE_ACTION.GUI_INPUT);

    const secretDesktop = 'super-secret-desktop-password-!@#';
    const secretBrowser = 'secret-browser-token-999';
    const rawDesktopPayload = JSON.stringify({
      tool: 'action_batch',
      arguments: {
        steps: [
          { tool: 'type_text', arguments: { text: secretDesktop } },
          { tool: 'set_value', arguments: { value: secretDesktop } },
        ],
      },
    });
    const rawBrowserPayload = JSON.stringify({
      tool: 'browser_batch',
      arguments: {
        steps: [
          { tool: 'browser_fill', arguments: { selector: '#pw', value: secretBrowser } },
          { tool: 'browser_evaluate', arguments: { script: `window.__leak="${secretBrowser}"` } },
        ],
      },
    });

    const desktopDesc = describeActionPayload(rawDesktopPayload);
    const browserDesc = describeActionPayload(rawBrowserPayload);
    expect(JSON.stringify(desktopDesc)).not.toContain(secretDesktop);
    expect(JSON.stringify(browserDesc)).not.toContain(secretBrowser);

    const redactedDesktop = redactComputerUsePayloadForAudit('action_batch', {
      app: 'Notes',
      steps: [
        { tool: 'type_text', arguments: { text: secretDesktop } },
        { tool: 'set_value', arguments: { value: secretDesktop } },
      ],
    });
    expect(redactedDesktop.redactedArguments).toEqual({
      app: 'Notes',
      stepCount: 2,
      steps: [{ tool: 'type_text' }, { tool: 'set_value' }],
    });
    expect(JSON.stringify(redactedDesktop)).not.toContain(secretDesktop);

    const redactedBrowser = redactComputerUsePayloadForAudit('browser_batch', {
      steps: [
        { tool: 'browser_fill', arguments: { selector: '#pw', value: secretBrowser } },
        { tool: 'browser_evaluate', arguments: { script: `window.__leak="${secretBrowser}"` } },
      ],
    });
    expect(redactedBrowser.redactedArguments).toEqual({
      stepCount: 2,
      steps: [{ tool: 'browser_fill' }, { tool: 'browser_evaluate' }],
    });
    expect(JSON.stringify(redactedBrowser)).not.toContain(secretBrowser);
  });

  it('persists only hashed audit metadata for action_batch and browser_batch with zero plaintext leakage', async () => {
    const auditParams: unknown[][] = [];
    const insertSqlParams: unknown[][] = [];
    const updateSqlParams: unknown[][] = [];
    const mockDb = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(async () => null),
      execute: vi.fn(async (sql: string, params: unknown[]) => {
        auditParams.push(params);
        if (/insert\s+into\s+machine_exec_audit/i.test(sql)) {
          insertSqlParams.push(params);
        } else if (/update\s+machine_exec_audit/i.test(sql)) {
          updateSqlParams.push(params);
        }
        return { changes: 1 };
      }),
    } as unknown as Database;

    const app = new Hono<{ Bindings: { DB: Database; JWT_SIGNING_KEY: string } }>();
    app.use('*', async (c, next) => {
      c.env = { DB: mockDb, JWT_SIGNING_KEY: 'test-signing-key' };
      await next();
    });
    app.route('/', createMachineComputerUseRoutes(async (_db, _targetId, req) => ({
      online: true,
      result: {
        correlationId: req.correlationId,
        ok: true,
        tool: req.tool,
        content: [{ type: 'text', text: '{"ok":true}' }],
        durationMs: 1,
      },
    })));

    const desktopSecret = 'desktop-otp-code-847291';
    const browserSecret = 'browser-password-xyz-777';

    const r1 = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'action_batch',
        arguments: {
          steps: [
            { tool: 'type_text', arguments: { text: desktopSecret } },
            { tool: 'set_value', arguments: { value: desktopSecret } },
          ],
        },
      }),
    });
    expect(r1.status).toBe(200);

    const r2 = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'browser_batch',
        arguments: {
          steps: [
            { tool: 'browser_fill', arguments: { selector: '#pw', value: browserSecret } },
            { tool: 'browser_evaluate', arguments: { script: browserSecret } },
          ],
        },
      }),
    });
    expect(r2.status).toBe(200);

    // In-memory staging removes the post-gate async PG gap for non-unlock tools (1 admit per action).
    expect(mockAdmitMachineAction).toHaveBeenCalledTimes(2);
    for (const call of mockAdmitMachineAction.mock.calls as Array<[unknown, { action: string }]>) {
      expect(call[1].action).toBe(MACHINE_ACTION.GUI_INPUT);
    }

    // Zero synchronous PG writes on the hot path; coalesced rows are flushed together as 1 batched INSERT.
    expect(auditParams.length).toBe(0);
    await flushMachineExecAuditBuffer(mockDb);

    const serializedAudit = JSON.stringify(auditParams);
    expect(insertSqlParams.length).toBe(1);
    expect(insertSqlParams[0]?.length).toBe(2 * 18);
    expect(updateSqlParams.length).toBe(0);
    expect(auditParams.length).toBe(1);
    expect(serializedAudit).not.toContain(desktopSecret);
    expect(serializedAudit).not.toContain(browserSecret);
    expect(serializedAudit).toContain(MACHINE_ACTION.GUI_INPUT);

    // Invalid action_batch containing shell_session1 fails closed at route validation before auditing
    const r3 = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'action_batch',
        arguments: {
          steps: [{ tool: 'shell_session1', arguments: { command: 'whoami' } }],
        },
      }),
    });
    expect(r3.status).toBe(400);
    expect(getMachineExecAuditBufferStats(mockDb)).toMatchObject({ queued: 0, pending: 0 });
    await flushMachineExecAuditBuffer(mockDb);
    expect(insertSqlParams.length).toBe(1);
    expect(auditParams.length).toBe(1);
  });
});
