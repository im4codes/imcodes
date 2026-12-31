import { describe, expect, it, vi } from 'vitest';
import {
  ORG_UNIT_KINDS,
  ORG_UNIT_MCP_ACTIONS,
  ORG_UNIT_MCP_GROUP,
  ORG_UNIT_MCP_TOOL,
} from '../../shared/org-units.js';
import {
  MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE,
  getMcpToolGroupById,
} from '../../shared/mcp-tool-discovery.js';
import { invokeOrgUnitsManage } from '../../src/daemon/org-units-mcp.js';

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
});
