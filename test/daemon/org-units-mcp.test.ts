import { describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ORG_UNIT_KINDS,
  ORG_UNIT_MCP_ACTIONS,
  ORG_UNIT_MCP_GROUP,
  ORG_UNIT_MCP_TOOL,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import { ORG_DISPATCH_REPORT_ACTION, parseOrgDispatchEnvelope } from '../../shared/org-dispatches.js';
import {
  MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE,
  getMcpToolGroupById,
} from '../../shared/mcp-tool-discovery.js';
import { invokeOrgUnitsManage, registerOrgUnitsMcpTool } from '../../src/daemon/org-units-mcp.js';
import { mergeOrgUnitsToolDeps } from '../../src/daemon/memory-mcp-server.js';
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
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ url: String(url), method: init?.method ?? 'GET', body });
      if (String(url).includes('/api/org-dispatches') && init?.method === 'POST' && !String(url).includes('/delivered')) {
        return new Response(JSON.stringify({
          dispatch: {
            id: 'odisp_1',
            dispatchId: body?.dispatchId ?? 'od_1',
            fromUnitId: body?.fromUnitId ?? null,
            targetUnitId: body?.targetUnitId ?? 'u_eng',
            title: body?.title ?? 'Ship feature',
            status: 'dispatched',
          },
          reused: false,
        }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ dispatch: { status: 'completed' }, dispatches: [] }), {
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
    }, { endpoint, fetchImpl });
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

    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'PATCH', 'GET']);
    for (const c of calls) {
      expect(c.url).toContain('serverId=srv-test');
      expect(c.url).toContain('/api/org-dispatches');
    }
    expect(calls[1]!.url).toContain('/od_1/delivered');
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
});
