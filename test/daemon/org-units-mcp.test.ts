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
  });
});
