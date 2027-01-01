import { describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ORG_UNIT_KINDS,
  ORG_UNIT_MCP_ACTIONS,
  ORG_UNIT_MCP_GROUP,
  ORG_UNIT_MCP_TOOL,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import { ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE, ORG_DISPATCH_REPORT_ACTION, ORG_DISPATCH_REPORT_PREFIX, parseOrgDispatchEnvelope } from '../../shared/org-dispatches.js';
import { COLLAB_SEND_OUTCOMES } from '../../shared/cross-server-collab.js';
import {
  MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE,
  getMcpToolGroupById,
} from '../../shared/mcp-tool-discovery.js';
import { invokeOrgUnitsManage, registerOrgUnitsMcpTool } from '../../src/daemon/org-units-mcp.js';
import { resetDeliveredOrgDispatchReportsForTests } from '../../src/daemon/org-dispatches-client.js';
import { mergeOrgUnitsToolDeps } from '../../src/daemon/memory-mcp-server.js';
import {
  createFileOrgDispatchPendingAckStore,
  createInMemoryOrgDispatchPendingAckStore,
} from '../../src/daemon/org-dispatches-pending-store.js';
import { ORG_DISPATCH_MAX_ID_CHARS } from '../../shared/org-dispatches.js';

describe('org_units_manage MCP tool', () => {
  const endpoint = { serverId: 'srv-test', workerUrl: 'https://api.example.test', token: 'tok-test' };

  it('registers org_units_manage as an on-demand lazy tool outside default bootstrap', () => {
    expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).not.toContain(ORG_UNIT_MCP_TOOL);
    const group = getMcpToolGroupById(ORG_UNIT_MCP_GROUP);
    expect(group).toBeDefined();
    expect(group!.tools).toContain(ORG_UNIT_MCP_TOOL);
  });

  it('dispatches all 6 actions with sticky ?serverId= query parameter', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify({ version: 1, units: [], bindings: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.LIST }, { endpoint, fetchImpl })).status).toBe('ok');
    expect((await invokeOrgUnitsManage({
      action: ORG_UNIT_MCP_ACTIONS.CREATE,
      kind: ORG_UNIT_KINDS.GROUP,
      name: 'HQ',
    }, { endpoint, fetchImpl })).status).toBe('ok');
    expect((await invokeOrgUnitsManage({
      action: ORG_UNIT_MCP_ACTIONS.UPDATE,
      id: 'ou_1',
      identityContent: 'RULE_1',
    }, { endpoint, fetchImpl })).status).toBe('ok');
    expect((await invokeOrgUnitsManage({
      action: ORG_UNIT_MCP_ACTIONS.DELETE,
      id: 'ou_1',
      mode: 'cascade',
    }, { endpoint, fetchImpl })).status).toBe('ok');
    expect((await invokeOrgUnitsManage({
      action: ORG_UNIT_MCP_ACTIONS.BIND,
      targetType: 'project',
      targetKey: 'app',
      unitId: 'ou_1',
    }, { endpoint, fetchImpl })).status).toBe('ok');
    expect((await invokeOrgUnitsManage({
      action: ORG_UNIT_MCP_ACTIONS.BATCH_INIT,
      nodes: [{ refId: 'root', parentRefId: null, kind: ORG_UNIT_KINDS.GROUP, name: 'HQ' }],
    }, { endpoint, fetchImpl })).status).toBe('ok');

    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'PATCH', 'DELETE', 'PUT', 'POST']);
    for (const call of calls) {
      expect(call.url).toContain('serverId=srv-test');
    }
    expect(calls[3]!.url).toContain('mode=cascade');
  });

  it('rejects missing/blank unitId on bind, allows explicit null unbind, and fails closed on missing credentials', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ version: 1, units: [], bindings: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;

    expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.CREATE }, { endpoint })).status).toBe('error');
    expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.UPDATE }, { endpoint })).status).toBe('error');
    expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.DELETE }, { endpoint })).status).toBe('error');
    expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.BIND }, { endpoint })).status).toBe('error');
    expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.BIND, targetType: 'project', targetKey: 'app' }, { endpoint, fetchImpl })).status).toBe('error');
    expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.BIND, targetType: 'project', targetKey: 'app', unitId: '' }, { endpoint, fetchImpl })).status).toBe('error');
    expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.BIND, targetType: 'project', targetKey: 'app', unitId: '   ' }, { endpoint, fetchImpl })).status).toBe('error');
    expect(fetchImpl).not.toHaveBeenCalled();

    expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.BIND, targetType: 'project', targetKey: 'app', unitId: null }, { endpoint, fetchImpl })).status).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.BATCH_INIT }, { endpoint })).status).toBe('error');
    expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.LIST }, { endpoint: null })).status).toBe('error');
  });

  it('supports dispatch_task, report_dispatch, and list_dispatches with sticky ?serverId= and envelope', async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    let createdRow: Record<string, unknown> | null = null;
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ url: String(url), method: init?.method ?? 'GET', body });
      if (String(url).includes('/api/org-dispatches') && init?.method === 'POST' && !String(url).includes('/delivered')) {
        createdRow = {
          id: 'odisp_1',
          dispatchId: body?.dispatchId ?? 'od_1',
          fromUnitId: body?.fromUnitId ?? null,
          targetUnitId: body?.targetUnitId ?? 'u_eng',
          title: body?.title ?? 'Ship feature',
          status: 'dispatched',
          deliveredAt: null,
        };
        return new Response(JSON.stringify({
          dispatch: createdRow,
          reused: false,
        }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ dispatch: { status: 'completed' }, dispatches: createdRow ? [createdRow] : [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const dispRes = await invokeOrgUnitsManage({
      action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK,
      dispatchId: 'od_1',
      fromUnitId: 'u_ceo',
      targetUnitId: 'u_eng',
      title: 'Ship feature',
    }, { endpoint, fetchImpl, pendingAckStore: createInMemoryOrgDispatchPendingAckStore() });
    expect(dispRes.status).toBe('ok');
    expect(String(dispRes.envelope)).toContain('IMCODES_ORG_DISPATCH_START');
    expect(String(dispRes.envelope)).toContain('od_1');

    const reportRes = await invokeOrgUnitsManage({
      action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
      dispatchId: 'od_1',
      targetUnitId: 'u_eng',
      delivered: true,
      dispatchStatus: 'completed',
      resultSummary: 'Done',
    }, { endpoint, fetchImpl });
    expect(reportRes.status).toBe('ok');

    const listRes = await invokeOrgUnitsManage({
      action: ORG_UNIT_MCP_ACTIONS.LIST_DISPATCHES,
      targetUnitId: 'u_eng',
      dispatchStatus: 'completed',
    }, { endpoint, fetchImpl });
    expect(listRes.status).toBe('ok');

    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'POST', 'PATCH', 'GET']);
    for (const c of calls) {
      expect(c.url).toContain('serverId=srv-test');
      expect(c.url).toContain('/api/org-dispatches');
    }
    expect(calls[2]!.url).toContain('/od_1/delivered');
  });

  it('drives registered org_units_manage schema end-to-end: auto coordinates, local/collab delivery, failure retry, already-delivered skip, duplicate receipt', async () => {
    const ledger = new Map<string, Record<string, unknown>>();
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      if (method === 'POST' && u.includes('/delivered')) {
        const match = /\/api\/org-dispatches\/([^/?]+)\/delivered/.exec(u);
        const key = `${decodeURIComponent(match![1]!)}::${String(body?.targetUnitId)}`;
        const row = ledger.get(key)!;
        if (!row.deliveredAt) row.deliveredAt = 3000;
        return new Response(JSON.stringify({ dispatch: row }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'POST' && u.includes('/api/org-dispatches')) {
        const key = `${String(body?.dispatchId)}::${String(body?.targetUnitId)}`;
        const existing = ledger.get(key);
        if (existing) {
          return new Response(JSON.stringify({ dispatch: existing, reused: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const row: Record<string, unknown> = {
          id: `id_${ledger.size + 1}`,
          dispatchId: body?.dispatchId,
          fromUnitId: body?.fromUnitId ?? null,
          fromServerId: body?.fromServerId ?? null,
          fromSessionKey: body?.fromSessionKey ?? null,
          targetUnitId: body?.targetUnitId,
          targetServerId: body?.targetServerId ?? null,
          targetSessionKey: body?.targetSessionKey ?? null,
          title: body?.title,
          summary: body?.summary ?? null,
          status: 'dispatched',
          deliveredAt: null,
        };
        ledger.set(key, row);
        return new Response(JSON.stringify({ dispatch: row, reused: false }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'PATCH' && u.includes('/api/org-dispatches/')) {
        const match = /\/api\/org-dispatches\/([^/?]+)/.exec(u);
        const key = `${decodeURIComponent(match![1]!)}::${String(body?.targetUnitId)}`;
        const row = ledger.get(key)!;
        if (row.status === 'dispatched') {
          if (body?.status) row.status = body.status;
          if (body?.resultSummary !== undefined) row.resultSummary = body.resultSummary;
        }
        return new Response(JSON.stringify({ dispatch: row }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ dispatches: [...ledger.values()] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;

    const snapshot: OrgUnitTreeSnapshot = {
      userId: 'u_owner',
      serverId: 'srv-test',
      version: 1,
      updatedAt: 1000,
      bindings: [],
      units: [
        { id: 'u_ceo', userId: 'u_owner', parentId: null, kind: 'group', name: 'CEO', icon: null, sortOrder: 0, headServerId: 'srv-test', headSessionKey: 'deck_ceo_brain', identityContent: '', identityHash: 'h0', createdAt: 1, updatedAt: 1 },
        { id: 'u_eng', userId: 'u_owner', parentId: 'u_ceo', kind: 'department', name: 'Eng', icon: null, sortOrder: 1, headServerId: 'srv-test', headSessionKey: 'deck_eng_brain', identityContent: '', identityHash: 'h1', createdAt: 1, updatedAt: 1 },
        { id: 'u_remote', userId: 'u_owner', parentId: 'u_ceo', kind: 'department', name: 'Remote Ops', icon: null, sortOrder: 2, headServerId: 'srv-remote', headSessionKey: 'deck_eng_brain', identityContent: '', identityHash: 'h2', createdAt: 1, updatedAt: 1 },
      ],
    };

    const localCalls: Array<{ target: string; message: string; idempotencyKey: string }> = [];
    const collabCalls: Array<{ targetServer: string; targetSession: string; message: string; idempotencyKey: string }> = [];
    let failNextLocal = true;

    const server = new McpServer({ name: 'test', version: '0.1.0' });
    const [[, tool]] = registerOrgUnitsMcpTool(
      server,
      { userId: 'u_owner', sessionName: 'deck_ceo_brain', projectName: 'ceo', projectRoot: '/tmp/ceo', transport: 'stdio' },
      {
        orgUnitsClientOptions: {
          endpoint,
          fetchImpl,
          pendingAckStore: createInMemoryOrgDispatchPendingAckStore(),
          resolveLocalOrgUnitsSnapshot: () => snapshot,
          deliverLocalMessage: async (req) => {
            localCalls.push(req);
            if (failNextLocal) {
              failNextLocal = false;
              return { ok: false, error: 'transient offline' };
            }
            return { ok: true, status: 'delivered' };
          },
          deliverCollabMessage: async (req) => {
            collabCalls.push(req);
            return { ok: true, status: 'dispatched' };
          },
        },
      },
    );

    const invokeRegistered = async (payload: Record<string, unknown>) => {
      const res = await (tool as unknown as { handler: (arg: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> }).handler(payload);
      return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
    };

    // 1. First local dispatch fails delivery -> row stays deliveredAt: null and retryable.
    const failed = await invokeRegistered({
      action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK,
      dispatch: { dispatchId: 'od_e2e_1', targetUnitId: 'u_eng', title: 'Ship patch', summary: 'Check edge cases' },
    });
    expect(failed.status).toBe('error');
    expect(failed.deliveryStatus).toBe('failed');
    expect(failed.retryable).toBe(true);
    expect(localCalls).toHaveLength(1);
    const parsedEnv = parseOrgDispatchEnvelope(localCalls[0]!.message);
    expect(parsedEnv?.reportAction).toBe(ORG_DISPATCH_REPORT_ACTION);
    expect(parsedEnv?.fromUnitId).toBe('u_ceo');
    expect(parsedEnv?.toUnitId).toBe('u_eng');

    // 2. Retry same dispatchId succeeds & ACKs delivery.
    const retried = await invokeRegistered({
      action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK,
      dispatch: { dispatchId: 'od_e2e_1', targetUnitId: 'u_eng', title: 'Ship patch' },
    });
    expect(retried.status).toBe('ok');
    expect(retried.deliveryStatus).toBe('delivered');
    expect(localCalls).toHaveLength(2);
    expect((ledger.get('od_e2e_1::u_eng')!).deliveredAt).toBe(3000);

    // 3. Calling dispatch_task again after delivery skips re-sending.
    const skipped = await invokeRegistered({
      action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK,
      dispatch: { dispatchId: 'od_e2e_1', targetUnitId: 'u_eng', title: 'Ship patch' },
    });
    expect(skipped.status).toBe('ok');
    expect(skipped.deliveryStatus).toBe('already_delivered');
    expect(localCalls).toHaveLength(2);

    // 4. Duplicate report_dispatch updates once without triggering any new delivery.
    expect((await invokeRegistered({
      action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
      dispatch: { dispatchId: 'od_e2e_1', targetUnitId: 'u_eng', status: 'completed', resultSummary: 'Done' },
    })).status).toBe('ok');
    expect((await invokeRegistered({
      action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
      dispatch: { dispatchId: 'od_e2e_1', targetUnitId: 'u_eng', status: 'completed', resultSummary: 'Dup' },
    })).status).toBe('ok');
    expect(localCalls).toHaveLength(2);
    expect(collabCalls).toHaveLength(0);

    // 5. Cross-server unit with the SAME session name routes via deliverCollabMessage only.
    const remoteRes = await invokeRegistered({
      action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK,
      dispatch: { dispatchId: 'od_e2e_2', targetUnitId: 'u_remote', title: 'Deploy remote' },
    });
    expect(remoteRes.status).toBe('ok');
    expect(localCalls).toHaveLength(2);
    expect(collabCalls).toHaveLength(1);
    expect(collabCalls[0]!.targetServer).toBe('srv-remote');
    expect(collabCalls[0]!.targetSession).toBe('deck_eng_brain');

    // Verify receipt instructions distinguish completion vs blocker vs escalation (never completed for blockers/escalations).
    expect(localCalls[0]!.message).toContain('Blocked (keep open)');
    expect(localCalls[0]!.message).toContain('needsDecision: true');
    expect(localCalls[0]!.message).toContain(ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE);
    expect(collabCalls[0]!.message).toContain(ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE);
    expect(localCalls[0]!.message).not.toMatch(/Blocked.*status:\s*"completed"/);
    expect(localCalls[0]!.message).not.toMatch(/Escalation.*status:\s*"completed"/);
  });

  it('handles head swap before retry, head removal, concurrent coalescing, ACK-loss retry, and 128-char cross-dept keys', async () => {
    const ledger = new Map<string, Record<string, unknown>>();
    let failAckOnce = false;
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      if (method === 'POST' && u.includes('/delivered')) {
        if (failAckOnce) {
          failAckOnce = false;
          return new Response(JSON.stringify({ error: 'temp_unavailable' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
        }
        const match = /\/api\/org-dispatches\/([^/?]+)\/delivered/.exec(u);
        const key = `${decodeURIComponent(match![1]!)}::${String(body?.targetUnitId)}`;
        const row = ledger.get(key)!;
        if (!row.deliveredAt) {
          row.deliveredAt = 3000;
          if (body?.targetServerId) row.targetServerId = body.targetServerId;
          if (body?.targetSessionKey) row.targetSessionKey = body.targetSessionKey;
        }
        return new Response(JSON.stringify({ dispatch: row }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'POST' && u.includes('/api/org-dispatches')) {
        const key = `${String(body?.dispatchId)}::${String(body?.targetUnitId)}`;
        const existing = ledger.get(key);
        if (existing) {
          // Mirror real PostgreSQL ON CONFLICT DO NOTHING returning stale old coords on retry.
          return new Response(JSON.stringify({ dispatch: existing, reused: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const row: Record<string, unknown> = {
          id: `id_${ledger.size + 1}`,
          dispatchId: body?.dispatchId,
          targetUnitId: body?.targetUnitId,
          targetServerId: body?.targetServerId ?? null,
          targetSessionKey: body?.targetSessionKey ?? null,
          title: body?.title,
          status: 'dispatched',
          deliveredAt: null,
        };
        ledger.set(key, row);
        return new Response(JSON.stringify({ dispatch: row, reused: false }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ dispatches: [...ledger.values()] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;

    let currentUnits = [
      { id: 'u_ceo', userId: 'u_owner', parentId: null, kind: 'group' as const, name: 'CEO', icon: null, sortOrder: 0, headServerId: 'srv-test', headSessionKey: 'deck_ceo', identityContent: '', identityHash: 'h0', createdAt: 1, updatedAt: 1 },
      { id: 'u_eng', userId: 'u_owner', parentId: 'u_ceo', kind: 'department' as const, name: 'Eng', icon: null, sortOrder: 1, headServerId: 'srv-test', headSessionKey: 'deck_old_head', identityContent: '', identityHash: 'h1', createdAt: 1, updatedAt: 1 },
      { id: 'u_ops', userId: 'u_owner', parentId: 'u_ceo', kind: 'department' as const, name: 'Ops', icon: null, sortOrder: 2, headServerId: 'srv-remote', headSessionKey: 'deck_ops_head', identityContent: '', identityHash: 'h2', createdAt: 1, updatedAt: 1 },
    ];
    const localSent: Array<{ target: string; key: string }> = [];
    const collabSent: Array<{ server: string; session: string; key: string }> = [];
    let failLocal = true;

    const opts = {
      endpoint,
      fetchImpl,
      pendingAckStore: createInMemoryOrgDispatchPendingAckStore(),
      callerSessionName: 'deck_ceo',
      resolveLocalOrgUnitsSnapshot: () => ({
        userId: 'u_owner',
        serverId: 'srv-test',
        version: 1,
        updatedAt: 1000,
        bindings: [],
        units: currentUnits,
      }),
      deliverLocalMessage: async (req: { target: string; message: string; idempotencyKey: string }) => {
        await new Promise((r) => setTimeout(r, 15));
        localSent.push({ target: req.target, key: req.idempotencyKey });
        if (failLocal) {
          failLocal = false;
          return { ok: false, error: 'offline' };
        }
        return { ok: true, status: 'delivered' };
      },
      deliverCollabMessage: async (req: { targetServer: string; targetSession: string; message: string; idempotencyKey: string }) => {
        collabSent.push({ server: req.targetServer, session: req.targetSession, key: req.idempotencyKey });
        return { ok: true, status: 'dispatched' };
      },
    };

    // 1. First local delivery fails while pointing at deck_old_head.
    const r1 = await invokeOrgUnitsManage({
      action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK,
      dispatch: { dispatchId: 'od_swap_1', targetUnitId: 'u_eng', title: 'Swap head' },
    }, opts);
    expect(r1.status).toBe('error');
    expect(localSent).toHaveLength(1);
    expect(localSent[0]!.target).toBe('deck_old_head');

    // 2. Head removed before retry -> pending_target (no send to old head).
    currentUnits = currentUnits.map((u) => (u.id === 'u_eng' ? { ...u, headServerId: null as unknown as string, headSessionKey: null as unknown as string } : u));
    const rRemoved = await invokeOrgUnitsManage({
      action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK,
      dispatch: { dispatchId: 'od_swap_1', targetUnitId: 'u_eng', title: 'Swap head' },
    }, opts);
    expect(rRemoved.deliveryStatus).toBe('pending_target');
    expect(localSent).toHaveLength(1);

    // 3. Head moved to remote server -> retry routes to NEW remote head & locks new coords on ACK.
    currentUnits = currentUnits.map((u) => (u.id === 'u_eng' ? { ...u, headServerId: 'srv-new', headSessionKey: 'deck_new_head' } : u));
    const rSwapped = await invokeOrgUnitsManage({
      action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK,
      dispatch: { dispatchId: 'od_swap_1', targetUnitId: 'u_eng', title: 'Swap head' },
    }, opts);
    expect(rSwapped.status).toBe('ok');
    expect(collabSent).toHaveLength(1);
    expect(collabSent[0]!.server).toBe('srv-new');
    expect(collabSent[0]!.session).toBe('deck_new_head');
    expect(ledger.get('od_swap_1::u_eng')?.targetServerId).toBe('srv-new');
    expect(ledger.get('od_swap_1::u_eng')?.targetSessionKey).toBe('deck_new_head');

    // 4. Concurrent local dispatches coalesce to ONE delivery.
    const [c1, c2] = await Promise.all([
      invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_conc_local', targetUnitId: 'u_eng', title: 'Coalesce' } }, {
        ...opts,
        resolveLocalOrgUnitsSnapshot: () => ({
          userId: 'u_owner',
          serverId: 'srv-test',
          version: 2,
          updatedAt: 2000,
          bindings: [],
          units: currentUnits.map((u) => (u.id === 'u_eng' ? { ...u, headServerId: 'srv-test', headSessionKey: 'deck_local_head' } : u)),
        }),
      }),
      invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_conc_local', targetUnitId: 'u_eng', title: 'Coalesce' } }, {
        ...opts,
        resolveLocalOrgUnitsSnapshot: () => ({
          userId: 'u_owner',
          serverId: 'srv-test',
          version: 2,
          updatedAt: 2000,
          bindings: [],
          units: currentUnits.map((u) => (u.id === 'u_eng' ? { ...u, headServerId: 'srv-test', headSessionKey: 'deck_local_head' } : u)),
        }),
      }),
    ]);
    expect(c1.status).toBe('ok');
    expect(c2.status).toBe('ok');
    expect(localSent.filter((s) => s.target === 'deck_local_head')).toHaveLength(1);

    // 5. Send succeeds + ACK fails 503 -> retry sends ONLY ACK (no second delivery).
    failAckOnce = true;
    const localSnap = {
      userId: 'u_owner',
      serverId: 'srv-test',
      version: 3,
      updatedAt: 3000,
      bindings: [],
      units: currentUnits.map((u) => (u.id === 'u_eng' ? { ...u, headServerId: 'srv-test', headSessionKey: 'deck_ack_loss' } : u)),
    };
    const ackFail = await invokeOrgUnitsManage(
      { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_ack_loss', targetUnitId: 'u_eng', title: 'ACK loss' } },
      { ...opts, resolveLocalOrgUnitsSnapshot: () => localSnap },
    );
    expect(ackFail.deliveryStatus).toBe('ack_failed');
    expect(localSent.filter((s) => s.target === 'deck_ack_loss')).toHaveLength(1);
    const ackRetry = await invokeOrgUnitsManage(
      { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_ack_loss', targetUnitId: 'u_eng', title: 'ACK loss' } },
      { ...opts, resolveLocalOrgUnitsSnapshot: () => localSnap },
    );
    expect(ackRetry.status).toBe('ok');
    expect(localSent.filter((s) => s.target === 'deck_ack_loss')).toHaveLength(1);

    // 6. Legal 128-char dispatchId to 2 departments generates 2 DISTINCT keys <= 128 chars.
    const longDispatchId = 'd'.repeat(ORG_DISPATCH_MAX_ID_CHARS);
    const before = collabSent.length;
    currentUnits = currentUnits.map((u) => (u.id === 'u_eng' ? { ...u, headServerId: 'srv-remote', headSessionKey: 'deck_eng_r' } : u));
    await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: longDispatchId, targetUnitId: 'u_eng', title: 'Long 1' } }, opts);
    await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: longDispatchId, targetUnitId: 'u_ops', title: 'Long 2' } }, opts);
    const longKeys = collabSent.slice(before).map((c) => c.key);
    expect(longKeys).toHaveLength(2);
    expect(longKeys[0]).not.toBe(longKeys[1]);
    expect(longKeys[0]!.length).toBeLessThanOrEqual(ORG_DISPATCH_MAX_ID_CHARS);
    expect(longKeys[1]!.length).toBeLessThanOrEqual(ORG_DISPATCH_MAX_ID_CHARS);
  });

  it('mergeOrgUnitsToolDeps preserves sharedAuthorityOptions field-by-field when orgUnitsToolDeps is already defined', () => {
    const loadShared = vi.fn(async () => 'auth-token');
    const refreshShared = vi.fn(async () => 'auth-token-2');
    const deliverLocal = vi.fn(async () => ({ ok: true }));
    const merged = mergeOrgUnitsToolDeps(
      { orgUnitsClientOptions: { callerSessionName: 'deck_ceo', deliverLocalMessage: deliverLocal } },
      { loadSharedMachineAuthority: loadShared, refreshSharedMachineAuthority: refreshShared },
    );
    expect(merged.orgUnitsClientOptions?.loadSharedMachineAuthority).toBe(loadShared);
    expect(merged.orgUnitsClientOptions?.refreshSharedMachineAuthority).toBe(refreshShared);
    expect(merged.orgUnitsClientOptions?.callerSessionName).toBe('deck_ceo');
    expect(merged.orgUnitsClientOptions?.deliverLocalMessage).toBe(deliverLocal);

    const overrideLoad = vi.fn(async () => 'custom');
    const overridden = mergeOrgUnitsToolDeps(
      { orgUnitsClientOptions: { loadSharedMachineAuthority: overrideLoad } },
      { loadSharedMachineAuthority: loadShared, refreshSharedMachineAuthority: refreshShared },
    );
    expect(overridden.orgUnitsClientOptions?.loadSharedMachineAuthority).toBe(overrideLoad);
    expect(overridden.orgUnitsClientOptions?.refreshSharedMachineAuthority).toBe(refreshShared);
  });

  it('prevents sending to deleted departments (incl. empty tree), persists pending ACK across restart/>11m, rejects truncated 200 JSON, and keeps caller auth independent on concurrency', async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'imcodes-org-pending-'));
    try {
      const pendingDir = path.join(tmpRoot, 'pending-ack-dir');
      const ledger = new Map<string, Record<string, unknown>>();
      let failAck = false;
      let returnEmptyAckDispatch = false;
      let returnTruncated200 = false;
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        if (returnTruncated200) {
          return new Response('{"dispatch": {"id": "trunc', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'POST' && u.includes('/delivered')) {
          if (returnEmptyAckDispatch) {
            returnEmptyAckDispatch = false;
            return new Response(JSON.stringify({ dispatch: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          if (failAck) {
            failAck = false;
            return new Response(JSON.stringify({ error: 'down' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
          }
          const match = /\/api\/org-dispatches\/([^/?]+)\/delivered/.exec(u);
          const key = `${decodeURIComponent(match![1]!)}::${String(body?.targetUnitId)}`;
          const row = ledger.get(key)!;
          if (!row.deliveredAt) {
            row.deliveredAt = 9000;
            if (body?.targetServerId) row.targetServerId = body.targetServerId;
            if (body?.targetSessionKey) row.targetSessionKey = body.targetSessionKey;
          }
          return new Response(JSON.stringify({ dispatch: row }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'POST' && u.includes('/api/org-dispatches')) {
          const key = `${String(body?.dispatchId)}::${String(body?.targetUnitId)}`;
          const existing = ledger.get(key);
          if (existing) {
            return new Response(JSON.stringify({ dispatch: existing, reused: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          const row: Record<string, unknown> = {
            id: `row_${ledger.size + 1}`,
            dispatchId: body?.dispatchId,
            targetUnitId: body?.targetUnitId,
            targetServerId: body?.targetServerId ?? null,
            targetSessionKey: body?.targetSessionKey ?? null,
            title: body?.title,
            status: 'dispatched',
            deliveredAt: null,
          };
          ledger.set(key, row);
          return new Response(JSON.stringify({ dispatch: row, reused: false }), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ dispatches: [...ledger.values()] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as unknown as typeof fetch;

      const localSent: Array<{ target: string; message: string }> = [];
      const collabSent: Array<{ server: string; session: string }> = [];
      const unitCeo = { id: 'u_ceo', userId: 'u_owner', parentId: null, kind: 'group' as const, name: 'CEO', icon: null, sortOrder: 0, headServerId: 'srv-test', headSessionKey: 'deck_ceo', identityContent: '', identityHash: 'h0', createdAt: 1, updatedAt: 1 };
      const unitEng = { id: 'u_eng', userId: 'u_owner', parentId: 'u_ceo', kind: 'department' as const, name: 'Eng', icon: null, sortOrder: 1, headServerId: 'srv-test', headSessionKey: 'deck_eng_old', identityContent: '', identityHash: 'h1', createdAt: 1, updatedAt: 1 };

      // 1. Deleted department (both non-empty remaining tree AND completely empty tree) never falls back to old row.
      let failOnce = true;
      let snap: OrgUnitTreeSnapshot = { userId: 'u_owner', serverId: 'srv-test', version: 1, updatedAt: 1, bindings: [], units: [unitCeo, unitEng] };
      const delOpts = {
        endpoint,
        fetchImpl,
        pendingAckStore: createInMemoryOrgDispatchPendingAckStore(),
        callerSessionName: 'deck_ceo',
        resolveLocalOrgUnitsSnapshot: () => snap,
        deliverLocalMessage: async (req: { target: string; message: string; idempotencyKey: string }) => {
          localSent.push({ target: req.target, message: req.message });
          if (failOnce) {
            failOnce = false;
            return { ok: false, error: 'temp fail' };
          }
          return { ok: true };
        },
        deliverCollabMessage: async (req: { targetServer: string; targetSession: string }) => {
          collabSent.push({ server: req.targetServer, session: req.targetSession });
          return { ok: true };
        },
      };
      expect((await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_del', targetUnitId: 'u_eng', title: 'Del test' } }, delOpts)).status).toBe('error');
      // Delete u_eng leaving only u_ceo:
      snap = { ...snap, version: 2, units: [unitCeo] };
      const delRes1 = await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_del', targetUnitId: 'u_eng', title: 'Del test' } }, delOpts);
      expect(delRes1.deliveryStatus).toBe('target_missing');
      expect(localSent).toHaveLength(1);
      // Empty tree (all units deleted):
      snap = { ...snap, version: 3, units: [] };
      const delRes2 = await invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_del', targetUnitId: 'u_eng', title: 'Del test' } }, delOpts);
      expect(delRes2.deliveryStatus).toBe('target_missing');
      expect(localSent).toHaveLength(1);

      // 2. Durable pending ACK survives fresh store instance (restart) + >11m clock advance + head swap.
      snap = { userId: 'u_owner', serverId: 'srv-test', version: 4, updatedAt: 4, bindings: [], units: [unitCeo, unitEng] };
      failAck = true;
      const store1 = createFileOrgDispatchPendingAckStore(() => pendingDir);
      const sentAckFail = await invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_restart', targetUnitId: 'u_eng', title: 'Restart ACK' } },
        { ...delOpts, pendingAckStore: store1 },
      );
      expect(sentAckFail.deliveryStatus).toBe('ack_failed');
      const sendsBeforeRestart = localSent.length;

      // Advance wall clock by 11 minutes, swap head to remote, and instantiate a brand-new store (simulating restart).
      const realNow = Date.now;
      Date.now = () => realNow() + 11 * 60 * 1_000;
      try {
        snap = { ...snap, version: 5, units: [unitCeo, { ...unitEng, headServerId: 'srv-remote', headSessionKey: 'deck_eng_new' }] };
        const store2 = createFileOrgDispatchPendingAckStore(() => pendingDir);
        // Empty `{}` ACK response must NOT clear pending ACK!
        returnEmptyAckDispatch = true;
        const emptyAckRes = await invokeOrgUnitsManage(
          { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_restart', targetUnitId: 'u_eng', title: 'Restart ACK' } },
          { ...delOpts, pendingAckStore: store2 },
        );
        expect(emptyAckRes.deliveryStatus).toBe('ack_failed');
        expect(localSent).toHaveLength(sendsBeforeRestart);
        expect(collabSent).toHaveLength(0);

        const reAck = await invokeOrgUnitsManage(
          { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_restart', targetUnitId: 'u_eng', title: 'Restart ACK' } },
          { ...delOpts, pendingAckStore: store2 },
        );
        expect(reAck.status).toBe('ok');
        expect(localSent).toHaveLength(sendsBeforeRestart);
        expect(collabSent).toHaveLength(0);
        expect(ledger.get('od_restart::u_eng')?.targetServerId).toBe('srv-test');
        expect(ledger.get('od_restart::u_eng')?.targetSessionKey).toBe('deck_eng_old');
      } finally {
        Date.now = realNow;
      }

      // 3. Truncated 200 JSON response is treated as retryable error (never ok / never delivers).
      returnTruncated200 = true;
      const truncRes = await invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_trunc', targetUnitId: 'u_eng', title: 'Trunc' } },
        delOpts,
      );
      returnTruncated200 = false;
      expect(truncRes.status).toBe('error');
      expect(truncRes.errorCode).toBe('org_dispatch_invalid_response');
      expect(truncRes.retryable).toBe(true);
      expect(localSent).toHaveLength(sendsBeforeRestart);

      // 4. Independent caller auth runs BEFORE coalescing physical delivery.
      snap = { userId: 'u_owner', serverId: 'srv-test', version: 6, updatedAt: 6, bindings: [], units: [unitCeo, unitEng] };
      const authCalls: string[] = [];
      let authDeliveries = 0;
      const baseSharedOpts = {
        endpoint,
        fetchImpl,
        pendingAckStore: createInMemoryOrgDispatchPendingAckStore(),
        resolveLocalOrgUnitsSnapshot: () => snap,
        deliverLocalMessage: async () => {
          authDeliveries += 1;
          await new Promise((r) => setTimeout(r, 20));
          return { ok: true };
        },
      };
      const [failCaller, okCaller] = await Promise.all([
        invokeOrgUnitsManage(
          { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_auth_iso', targetUnitId: 'u_eng', title: 'Auth iso' } },
          {
            ...baseSharedOpts,
            callerSessionName: 'deck_a',
            loadSharedMachineAuthority: async () => {
              authCalls.push('a');
              await new Promise((r) => setTimeout(r, 5));
              throw new Error('caller A auth unavailable');
            },
          },
        ),
        invokeOrgUnitsManage(
          { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_auth_iso', targetUnitId: 'u_eng', title: 'Auth iso' } },
          {
            ...baseSharedOpts,
            callerSessionName: 'deck_b',
            loadSharedMachineAuthority: async () => {
              authCalls.push('b');
              return 'tok-b';
            },
          },
        ),
      ]);
      expect(authCalls.filter((c) => c === 'a')).toHaveLength(1);
      // Caller B loads authority independently for Step 1 create AND Step 3 ACK.
      expect(authCalls.filter((c) => c === 'b').length).toBeGreaterThanOrEqual(1);
      expect(failCaller.status).toBe('error');
      expect(okCaller.status).toBe('ok');
      expect(authDeliveries).toBe(1);

      // Both callers authorized concurrently -> still strictly 1 physical delivery.
      let dualDeliveries = 0;
      const dualOpts = {
        ...baseSharedOpts,
        deliverLocalMessage: async () => {
          dualDeliveries += 1;
          await new Promise((r) => setTimeout(r, 20));
          return { ok: true };
        },
      };
      const [d1, d2] = await Promise.all([
        invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_auth_dual', targetUnitId: 'u_eng', title: 'Dual' } }, { ...dualOpts, loadSharedMachineAuthority: async () => 't1' }),
        invokeOrgUnitsManage({ action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_auth_dual', targetUnitId: 'u_eng', title: 'Dual' } }, { ...dualOpts, loadSharedMachineAuthority: async () => 't2' }),
      ]);
      expect(d1.status).toBe('ok');
      expect(d2.status).toBe('ok');
      expect(dualDeliveries).toBe(1);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('prevents staggered overlapping create double-delivery, survives two-process pending-ACK writes, and re-reads snapshot after create wait', async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'imcodes-org-r5-'));
    try {
      // 1. Two real child processes concurrently writing 30 distinct keys each -> 60/60 preserved.
      const pendingDir = path.join(tmpRoot, 'pending');
      const modulePath = path.resolve(process.cwd(), 'src/daemon/org-dispatches-pending-store.ts');
      const script = (prefix: string) => `
        import { createFileOrgDispatchPendingAckStore } from ${JSON.stringify(modulePath)};
        const store = createFileOrgDispatchPendingAckStore(() => process.env.IMCODES_ORG_DISPATCHES_PENDING_DIR);
        for (let i = 0; i < 30; i++) {
          const k = ${JSON.stringify(prefix)} + '_' + i;
          store.set(k, { serverId: 's', rowId: k, dispatchId: k, targetUnitId: 'u', targetSessionKey: 'sess', status: 'delivered', sentAt: Date.now() });
        }
      `;
      const env = { ...process.env, IMCODES_ORG_DISPATCHES_PENDING_DIR: pendingDir };
      await Promise.all([
        execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script('pA')], { env }),
        execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script('pB')], { env }),
      ]);
      const checkStore = createFileOrgDispatchPendingAckStore(() => pendingDir);
      let found = 0;
      for (const prefix of ['pA', 'pB']) {
        for (let i = 0; i < 30; i++) {
          if (checkStore.get(`${prefix}_${i}`)?.rowId === `${prefix}_${i}`) found += 1;
        }
      }
      expect(found).toBe(60);

      // 2. Staggered overlapping callers: B receives stale reused row AFTER A already delivered & ACKed.
      const unitCeo = { id: 'u_ceo', userId: 'u_owner', parentId: null, kind: 'group' as const, name: 'CEO', icon: null, sortOrder: 0, headServerId: 'srv-test', headSessionKey: 'deck_ceo', identityContent: '', identityHash: 'h0', createdAt: 1, updatedAt: 1 };
      const unitEng = { id: 'u_eng', userId: 'u_owner', parentId: 'u_ceo', kind: 'department' as const, name: 'Eng', icon: null, sortOrder: 1, headServerId: 'srv-test', headSessionKey: 'deck_eng', identityContent: '', identityHash: 'h1', createdAt: 1, updatedAt: 1 };
      const rowState: Record<string, unknown> = {
        id: 'row_stagger',
        dispatchId: 'od_stagger',
        targetUnitId: 'u_eng',
        targetServerId: 'srv-test',
        targetSessionKey: 'deck_eng',
        title: 'Stagger',
        status: 'dispatched',
        deliveredAt: null,
      };
      let postCount = 0;
      let releaseBCreate!: () => void;
      const bCreateGate = new Promise<void>((r) => { releaseBCreate = r; });
      const staggerFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          return new Response(JSON.stringify({ dispatches: [{ ...rowState }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'POST' && u.includes('/delivered')) {
          rowState.deliveredAt = 5000;
          return new Response(JSON.stringify({ dispatch: { ...rowState } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        postCount += 1;
        if (postCount === 1) {
          return new Response(JSON.stringify({ dispatch: { ...rowState, deliveredAt: null }, reused: false }), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        // Hold B's stale reused response until after A finishes ACK.
        const staleSnapshot = { ...rowState, deliveredAt: null };
        await bCreateGate;
        return new Response(JSON.stringify({ dispatch: staleSnapshot, reused: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as unknown as typeof fetch;

      let staggerSends = 0;
      const memStore = createInMemoryOrgDispatchPendingAckStore();
      const baseSnap: OrgUnitTreeSnapshot = { userId: 'u_owner', serverId: 'srv-test', version: 1, updatedAt: 1, bindings: [], units: [unitCeo, unitEng] };
      const callA = invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_stagger', targetUnitId: 'u_eng', title: 'Stagger' } },
        {
          endpoint,
          fetchImpl: staggerFetch,
          pendingAckStore: memStore,
          callerSessionName: 'deck_a',
          resolveLocalOrgUnitsSnapshot: () => baseSnap,
          deliverLocalMessage: async () => { staggerSends += 1; return { ok: true }; },
        },
      );
      const callB = invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_stagger', targetUnitId: 'u_eng', title: 'Stagger' } },
        {
          endpoint,
          fetchImpl: staggerFetch,
          pendingAckStore: memStore,
          callerSessionName: 'deck_b',
          resolveLocalOrgUnitsSnapshot: () => baseSnap,
          deliverLocalMessage: async () => { staggerSends += 1; return { ok: true }; },
        },
      );
      const resA = await callA;
      expect(resA.status).toBe('ok');
      expect(resA.deliveryStatus).toBe('delivered');
      releaseBCreate();
      const resB = await callB;
      expect(resB.status).toBe('ok');
      expect(resB.deliveryStatus).toBe('already_delivered');
      expect(staggerSends).toBe(1);

      // 3. Target department deleted DURING Step 1 create wait -> re-reads snapshot and returns target_missing (0 sends).
      let liveSnap: OrgUnitTreeSnapshot = { ...baseSnap };
      let delDuringWaitSends = 0;
      const waitRow = { id: 'row_wait', dispatchId: 'od_wait', targetUnitId: 'u_eng', targetServerId: 'srv-test', targetSessionKey: 'deck_eng', title: 'Wait', status: 'dispatched', deliveredAt: null };
      const waitFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'POST') {
          // Mutate snapshot BEFORE create response returns.
          liveSnap = { ...liveSnap, version: 2, units: [unitCeo] };
          return new Response(JSON.stringify({ dispatch: waitRow, reused: false }), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ dispatches: [waitRow] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as unknown as typeof fetch;
      const delWaitRes = await invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_wait', targetUnitId: 'u_eng', title: 'Wait' } },
        {
          endpoint,
          fetchImpl: waitFetch,
          pendingAckStore: createInMemoryOrgDispatchPendingAckStore(),
          callerSessionName: 'deck_ceo',
          resolveLocalOrgUnitsSnapshot: () => liveSnap,
          deliverLocalMessage: async () => { delDuringWaitSends += 1; return { ok: true }; },
        },
      );
      expect(delWaitRes.deliveryStatus).toBe('target_missing');
      expect(delDuringWaitSends).toBe(0);

      // 4. Delayed 201 response (200 reused finishes delivery & ACK first) -> 201 re-reads GET and skips re-send.
      const row201: Record<string, unknown> = {
        id: 'row_201_late',
        dispatchId: 'od_201_late',
        targetUnitId: 'u_eng',
        targetServerId: 'srv-test',
        targetSessionKey: 'deck_eng',
        title: 'Late 201',
        status: 'dispatched',
        deliveredAt: null,
      };
      let late201Posts = 0;
      let release201!: () => void;
      const gate201 = new Promise<void>((r) => { release201 = r; });
      const late201Fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          return new Response(JSON.stringify({ dispatches: [{ ...row201 }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'POST' && u.includes('/delivered')) {
          row201.deliveredAt = 6000;
          return new Response(JSON.stringify({ dispatch: { ...row201 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        late201Posts += 1;
        if (late201Posts === 1) {
          const stale201 = { ...row201, deliveredAt: null };
          await gate201;
          return new Response(JSON.stringify({ dispatch: stale201, reused: false }), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ dispatch: { ...row201, deliveredAt: null }, reused: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as unknown as typeof fetch;
      let late201Sends = 0;
      const late201Store = createInMemoryOrgDispatchPendingAckStore();
      const first201 = invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_201_late', targetUnitId: 'u_eng', title: 'Late 201' } },
        { endpoint, fetchImpl: late201Fetch, pendingAckStore: late201Store, callerSessionName: 'deck_a', resolveLocalOrgUnitsSnapshot: () => baseSnap, deliverLocalMessage: async () => { late201Sends += 1; return { ok: true }; } },
      );
      const second200 = invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_201_late', targetUnitId: 'u_eng', title: 'Late 201' } },
        { endpoint, fetchImpl: late201Fetch, pendingAckStore: late201Store, callerSessionName: 'deck_b', resolveLocalOrgUnitsSnapshot: () => baseSnap, deliverLocalMessage: async () => { late201Sends += 1; return { ok: true }; } },
      );
      expect((await second200).deliveryStatus).toBe('delivered');
      release201();
      expect((await first201).deliveryStatus).toBe('already_delivered');
      expect(late201Sends).toBe(1);

      // 5. GET returning 503 or empty list fails closed (0 sends).
      let failGetMode: '503' | 'empty' = '503';
      let failGetSends = 0;
      const failGetFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          if (failGetMode === '503') {
            return new Response(JSON.stringify({ error: 'down' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({ dispatches: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          dispatch: { id: 'row_getfail', dispatchId: 'od_getfail', targetUnitId: 'u_eng', targetServerId: 'srv-test', targetSessionKey: 'deck_eng', title: 'Fail GET', status: 'dispatched', deliveredAt: null },
          reused: true,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as unknown as typeof fetch;
      const g503 = await invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_getfail', targetUnitId: 'u_eng', title: 'Fail GET' } },
        { endpoint, fetchImpl: failGetFetch, pendingAckStore: createInMemoryOrgDispatchPendingAckStore(), callerSessionName: 'deck_ceo', resolveLocalOrgUnitsSnapshot: () => baseSnap, deliverLocalMessage: async () => { failGetSends += 1; return { ok: true }; } },
      );
      expect(g503.errorCode).toBe('org_dispatch_state_check_failed');
      failGetMode = 'empty';
      const gEmpty = await invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_getfail', targetUnitId: 'u_eng', title: 'Fail GET' } },
        { endpoint, fetchImpl: failGetFetch, pendingAckStore: createInMemoryOrgDispatchPendingAckStore(), callerSessionName: 'deck_ceo', resolveLocalOrgUnitsSnapshot: () => baseSnap, deliverLocalMessage: async () => { failGetSends += 1; return { ok: true }; } },
      );
      expect(gEmpty.errorCode).toBe('org_dispatch_state_check_failed');
      expect(failGetSends).toBe(0);

      // 6. Local pendingStore.set throws ENOSPC after send succeeds while server is healthy -> STILL ACKs immediately; retry after head swap sends 0 more times.
      const enospcRow: Record<string, unknown> = {
        id: 'row_enospc',
        dispatchId: 'od_enospc',
        targetUnitId: 'u_eng',
        targetServerId: 'srv-test',
        targetSessionKey: 'deck_eng',
        title: 'ENOSPC',
        status: 'dispatched',
        deliveredAt: null,
      };
      const enospcFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          return new Response(JSON.stringify({ dispatches: [{ ...enospcRow }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'POST' && u.includes('/delivered')) {
          enospcRow.deliveredAt = 7000;
          return new Response(JSON.stringify({ dispatch: { ...enospcRow } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ dispatch: { ...enospcRow }, reused: false }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }) as unknown as typeof fetch;
      let throwEnospc = true;
      let enospcSends = 0;
      const enospcStore = {
        get: () => null,
        set: () => {
          if (throwEnospc) {
            throwEnospc = false;
            throw new Error('ENOSPC: no space left on device');
          }
        },
        delete: () => {},
      };
      const enospcRes = await invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_enospc', targetUnitId: 'u_eng', title: 'ENOSPC' } },
        { endpoint, fetchImpl: enospcFetch, pendingAckStore: enospcStore, callerSessionName: 'deck_ceo', resolveLocalOrgUnitsSnapshot: () => baseSnap, deliverLocalMessage: async () => { enospcSends += 1; return { ok: true }; } },
      );
      expect(enospcRes.status).toBe('ok');
      expect(enospcRow.deliveredAt).toBe(7000);
      expect(enospcSends).toBe(1);
      // Swap head and retry -> already_delivered, 0 extra sends.
      const swappedSnap: OrgUnitTreeSnapshot = { ...baseSnap, units: [unitCeo, { ...unitEng, headServerId: 'srv-remote', headSessionKey: 'deck_eng_new' }] };
      const enospcRetry = await invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_enospc', targetUnitId: 'u_eng', title: 'ENOSPC' } },
        { endpoint, fetchImpl: enospcFetch, pendingAckStore: enospcStore, callerSessionName: 'deck_ceo', resolveLocalOrgUnitsSnapshot: () => swappedSnap, deliverCollabMessage: async () => { enospcSends += 1; return { ok: true }; } },
      );
      expect(enospcRetry.deliveryStatus).toBe('already_delivered');
      expect(enospcSends).toBe(1);

      // 7. Double failure (ENOSPC + server ACK 503) -> sent_ack_unverified (non-retryable), same-process retry ONLY replays ACK.
      const dblRow: Record<string, unknown> = {
        id: 'row_dbl',
        dispatchId: 'od_dbl',
        targetUnitId: 'u_eng',
        targetServerId: 'srv-test',
        targetSessionKey: 'deck_eng',
        title: 'Double fail',
        status: 'dispatched',
        deliveredAt: null,
      };
      let dblFailAck = true;
      const dblFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          return new Response(JSON.stringify({ dispatches: [{ ...dblRow }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'POST' && u.includes('/delivered')) {
          if (dblFailAck) {
            dblFailAck = false;
            return new Response(JSON.stringify({ error: 'down' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
          }
          dblRow.deliveredAt = 8000;
          return new Response(JSON.stringify({ dispatch: { ...dblRow } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ dispatch: { ...dblRow }, reused: false }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }) as unknown as typeof fetch;
      let dblSends = 0;
      const alwaysThrowStore = { get: () => null, set: () => { throw new Error('ENOSPC'); }, delete: () => {} };
      const dblRes1 = await invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_dbl', targetUnitId: 'u_eng', title: 'Double fail' } },
        { endpoint, fetchImpl: dblFetch, pendingAckStore: alwaysThrowStore, callerSessionName: 'deck_ceo', resolveLocalOrgUnitsSnapshot: () => baseSnap, deliverLocalMessage: async () => { dblSends += 1; return { ok: true }; } },
      );
      expect(dblRes1.status).toBe('error');
      expect(dblRes1.deliveryStatus).toBe('sent_ack_unverified');
      expect(dblRes1.retryable).toBe(false);
      expect(dblSends).toBe(1);
      const dblRes2 = await invokeOrgUnitsManage(
        { action: ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK, dispatch: { dispatchId: 'od_dbl', targetUnitId: 'u_eng', title: 'Double fail' } },
        { endpoint, fetchImpl: dblFetch, pendingAckStore: alwaysThrowStore, callerSessionName: 'deck_ceo', resolveLocalOrgUnitsSnapshot: () => swappedSnap, deliverCollabMessage: async () => { dblSends += 1; return { ok: true }; } },
      );
      expect(dblRes2.status).toBe('ok');
      expect(dblRow.deliveredAt).toBe(8000);
      expect(dblSends).toBe(1);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('automatically delivers idempotent upward reports on report_dispatch (same-server, cross-server, version skew, offline retry, and self-skip)', async () => {
    resetDeliveredOrgDispatchReportsForTests();
    const localSent: Array<{ target: string; message: string; idempotencyKey: string }> = [];
    const collabSent: Array<{ targetServer: string; targetSession: string; message: string; idempotencyKey: string }> = [];
    let failLocal = false;
    let nextCollabStatus: string = COLLAB_SEND_OUTCOMES.DISPATCHED;
    let nextPatchResponse: Record<string, unknown> = {};
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(nextPatchResponse), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;

    const baseOpts = {
      endpoint: { serverId: 'srv-sub', workerUrl: 'https://example.test', token: 'tok' },
      fetchImpl: fetchMock,
      callerSessionName: 'deck_sales_brain',
      deliverLocalMessage: async (req: { target: string; message: string; idempotencyKey: string }) => {
        if (failLocal) return { ok: false, error: 'origin session stopped' };
        localSent.push(req);
        return { ok: true, status: 'delivered' };
      },
      deliverCollabMessage: async (req: { targetServer: string; targetServerId?: string; targetSession: string; message: string; idempotencyKey: string }) => {
        collabSent.push(req);
        return { ok: true, status: nextCollabStatus };
      },
    };

    try {
      // 1. Same-server completed report notifies origin dispatcher automatically.
      const baseDispatch = {
        id: 'row_up_1',
        dispatchId: 'od_up_1',
        targetUnitId: 'u_sales',
        targetUnitName: 'Sales Dept',
        fromServerId: 'srv-sub',
        fromSessionKey: 'deck_chair_brain',
        title: 'Dept roll call',
        status: 'completed',
        needsDecision: false,
        resultSummary: 'All checked in',
      };
      nextPatchResponse = { dispatch: baseDispatch, changed: true };
      const r1 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_1', targetUnitId: 'u_sales', status: 'completed', resultSummary: 'All checked in' },
      }, baseOpts);
      expect(r1.status).toBe('ok');
      expect(r1.originNotified).toBe(true);
      expect(localSent).toHaveLength(1);
      expect(localSent[0]!.target).toBe('deck_chair_brain');
      expect(localSent[0]!.message).toContain(ORG_DISPATCH_REPORT_PREFIX);
      expect(localSent[0]!.message).toContain('Sales Dept (u_sales)');
      expect(localSent[0]!.message).toContain('All checked in');

      // 2. Server changed:false skips duplicate notification.
      nextPatchResponse = { dispatch: baseDispatch, changed: false };
      const r2 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_1', targetUnitId: 'u_sales', status: 'completed', resultSummary: 'All checked in' },
      }, baseOpts);
      expect(r2.status).toBe('ok');
      expect(r2.originNotified).toBe(false);
      expect(r2.originNotifySkipped).toBe('unchanged');
      expect(localSent).toHaveLength(1);

      // 3. Repeated non-terminal needsDecision report with changed:true is deduplicated locally.
      const escDispatch = {
        ...baseDispatch,
        id: 'row_up_2',
        dispatchId: 'od_up_2',
        status: 'dispatched',
        needsDecision: true,
        resultSummary: 'Need pricing approval',
      };
      nextPatchResponse = { dispatch: escDispatch, changed: true };
      const e1 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_2', targetUnitId: 'u_sales', needsDecision: true, resultSummary: 'Need pricing approval' },
      }, baseOpts);
      const e2 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_2', targetUnitId: 'u_sales', needsDecision: true, resultSummary: 'Need pricing approval' },
      }, baseOpts);
      expect(e1.originNotified).toBe(true);
      expect(e2.originNotified).toBe(false);
      expect(e2.originNotifySkipped).toBe('duplicate');
      expect(localSent).toHaveLength(2);

      // 4. Subsequent completion transition notifies again with new fingerprint.
      nextPatchResponse = {
        dispatch: { ...escDispatch, status: 'completed', needsDecision: false, resultSummary: 'Approved and closed' },
        changed: true,
      };
      const e3 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_2', targetUnitId: 'u_sales', status: 'completed', resultSummary: 'Approved and closed' },
      }, baseOpts);
      expect(e3.originNotified).toBe(true);
      expect(localSent).toHaveLength(3);

      // 5. Older server omitting `changed` still delivers once via local fingerprint dedup.
      const oldServerDispatch = { ...baseDispatch, id: 'row_up_3', dispatchId: 'od_up_3', resultSummary: 'Legacy server ok' };
      nextPatchResponse = { dispatch: oldServerDispatch };
      const o1 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_3', targetUnitId: 'u_sales', status: 'completed', resultSummary: 'Legacy server ok' },
      }, baseOpts);
      const o2 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_3', targetUnitId: 'u_sales', status: 'completed', resultSummary: 'Legacy server ok' },
      }, baseOpts);
      expect(o1.originNotified).toBe(true);
      expect(o2.originNotified).toBe(false);
      expect(o2.originNotifySkipped).toBe('duplicate');
      expect(localSent).toHaveLength(4);

      // 6. Cross-server origin with DISPATCHED routes via deliverCollabMessage only and marks originNotified=true.
      nextCollabStatus = COLLAB_SEND_OUTCOMES.DISPATCHED;
      nextPatchResponse = {
        dispatch: { ...baseDispatch, id: 'row_up_4', dispatchId: 'od_up_4', fromServerId: 'srv-chairman', fromSessionKey: 'deck_chair_brain', resultSummary: 'Cross-server done' },
        changed: true,
      };
      const c1 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_4', targetUnitId: 'u_sales', status: 'completed', resultSummary: 'Cross-server done' },
      }, baseOpts);
      expect(c1.status).toBe('ok');
      expect(c1.originNotified).toBe(true);
      expect(c1.originDeliveryStatus).toBe(COLLAB_SEND_OUTCOMES.DISPATCHED);
      expect(localSent).toHaveLength(4);
      expect(collabSent).toHaveLength(1);
      expect(collabSent[0]!.targetServer).toBe('srv-chairman');
      expect(collabSent[0]!.targetSession).toBe('deck_chair_brain');

      // 6b. Cross-server origin with QUEUED_OFFLINE keeps status='ok', reports originNotified=false with clear reason,
      //     and STILL deduplicates identical retries so it never queues duplicates.
      nextCollabStatus = COLLAB_SEND_OUTCOMES.QUEUED_OFFLINE;
      nextPatchResponse = {
        dispatch: { ...baseDispatch, id: 'row_up_4b', dispatchId: 'od_up_4b', fromServerId: 'srv-chairman', fromSessionKey: 'deck_chair_brain', resultSummary: 'Queued while offline' },
        changed: true,
      };
      const cOff1 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_4b', targetUnitId: 'u_sales', status: 'completed', resultSummary: 'Queued while offline' },
      }, baseOpts);
      expect(cOff1.status).toBe('ok');
      expect(cOff1.originNotified).toBe(false);
      expect(cOff1.originDeliveryStatus).toBe(COLLAB_SEND_OUTCOMES.QUEUED_OFFLINE);
      expect(String(cOff1.originNotifyError)).toMatch(/offline/i);
      expect(String(cOff1.originNotifyError)).toMatch(/do not resend/i);
      expect(collabSent).toHaveLength(2);
      const cOffDup = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_4b', targetUnitId: 'u_sales', status: 'completed', resultSummary: 'Queued while offline' },
      }, baseOpts);
      expect(cOffDup.status).toBe('ok');
      expect(cOffDup.originNotified).toBe(false);
      expect(cOffDup.originNotifySkipped).toBe('duplicate');
      expect(collabSent).toHaveLength(2);

      // 7. Offline/failed origin delivery degrades cleanly (status ok) and stays retryable.
      failLocal = true;
      nextPatchResponse = {
        dispatch: { ...baseDispatch, id: 'row_up_5', dispatchId: 'od_up_5', resultSummary: 'Retryable notify' },
        changed: true,
      };
      const f1 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_5', targetUnitId: 'u_sales', status: 'completed', resultSummary: 'Retryable notify' },
      }, baseOpts);
      expect(f1.status).toBe('ok');
      expect(f1.originNotified).toBe(false);
      expect(String(f1.originNotifyError)).toContain('origin session stopped');
      failLocal = false;
      const f2 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_5', targetUnitId: 'u_sales', status: 'completed', resultSummary: 'Retryable notify' },
      }, baseOpts);
      expect(f2.originNotified).toBe(true);
      expect(localSent).toHaveLength(5);

      // 8. Self-reporting on the same server never self-delivers.
      nextPatchResponse = {
        dispatch: { ...baseDispatch, id: 'row_up_6', dispatchId: 'od_up_6', fromSessionKey: 'deck_sales_brain', resultSummary: 'Self close' },
        changed: true,
      };
      const s1 = await invokeOrgUnitsManage({
        action: ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH,
        dispatch: { dispatchId: 'od_up_6', targetUnitId: 'u_sales', status: 'completed', resultSummary: 'Self close' },
      }, baseOpts);
      expect(s1.status).toBe('ok');
      expect(s1.originNotified).toBe(false);
      expect(s1.originNotifySkipped).toBe('self');
      expect(localSent).toHaveLength(5);
    } finally {
      resetDeliveredOrgDispatchReportsForTests();
    }
  });
});
