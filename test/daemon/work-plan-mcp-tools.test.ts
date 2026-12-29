import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { MCP_TOOL_DISCOVERY_NAME } from '../../shared/mcp-tool-discovery.js';
import { WORK_PLANS_API_PATH, WORK_PLAN_MCP_TOOLS, type WorkPlanRecord } from '../../shared/work-plans.js';
import { createWorkPlanMcpToolHandlers } from '../../src/daemon/work-plan-mcp-tools.js';
import {
  workPlanMcpDelete,
  workPlanMcpList,
  workPlanMcpSubmit,
  workPlanMcpUpdate,
} from '../../src/daemon/work-plan-mcp-client.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';

const baseCaller: McpRuntimeCaller = {
  serverId: 'srv-local',
  sessionName: 'deck_proj_brain',
  projectName: 'proj',
  projectRoot: '/home/k/proj',
  isParticipantTurn: false,
};

const endpoint = {
  serverId: 'srv-local',
  workerUrl: 'https://relay.example.test',
  token: 'tok-123',
};

function samplePlan(overrides: Partial<WorkPlanRecord> = {}): WorkPlanRecord {
  return {
    id: 'wp_1',
    userId: 'user-a',
    ownerUserId: 'user-a',
    accessRole: 'owner',
    serverId: 'srv-local',
    serverName: 'LocalBox',
    sessionName: 'deck_proj_brain',
    sessionLabel: 'Brain',
    projectName: 'proj',
    projectDir: '/home/k/proj',
    title: 'Ship Work Plans',
    goal: 'Close Plan -> Execute -> Feedback loop',
    cadence: 'one_shot',
    status: 'draft',
    steps: [{ id: 's1', title: 'Implement API', status: 'pending' }],
    stepCounts: { total: 1, pending: 1, inProgress: 0, done: 0, blocked: 0, skipped: 0 },
    deliverableIds: [],
    linkedDeliverables: [],
    tags: [],
    subjectKind: null,
    subjectId: null,
    dedupKey: null,
    starred: false,
    starredAt: null,
    userNote: '',
    feedbackSummary: {
      reportCount: 0,
      latestReportId: null,
      latestReportTitle: null,
      latestReportOutcome: null,
      latestReportedAt: null,
      blockedReportCount: 0,
    },
    executedAt: null,
    completedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('work-plan MCP client & tools', () => {
  it('routes submit/update/list/delete through daemonApiUrl with shared-machine authority headers', async () => {
    const seen: Array<{ url: string; method: string; headers: Headers; body?: unknown }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (url, init) => {
      seen.push({
        url: String(url),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const method = init?.method ?? 'GET';
      if (method === 'POST') return new Response(JSON.stringify({ plan: samplePlan(), created: true, updated: true }), { status: 201 });
      if (method === 'PATCH') return new Response(JSON.stringify({ plan: samplePlan({ status: 'active' }) }), { status: 200 });
      if (method === 'DELETE') return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
      return new Response(JSON.stringify({ items: [samplePlan()], total: 1, page: 1, pageSize: 20, counts: {}, groups: [] }), { status: 200 });
    });

    const opts = { endpoint, fetchImpl, loadSharedMachineAuthority: async () => 'sma-tok-1' };
    const created = await workPlanMcpSubmit({ title: 'Ship Work Plans' }, opts);
    expect(created.status).toBe('ok');
    expect(seen[0]!.url).toBe(`https://relay.example.test${WORK_PLANS_API_PATH}?serverId=srv-local`);
    expect(seen[0]!.headers.get('x-imcodes-shared-machine-authority')).toBe('sma-tok-1');

    const updated = await workPlanMcpUpdate('wp_1', { stepPatch: { stepId: 's1', status: 'done' } }, opts);
    expect(updated.status).toBe('ok');
    expect(seen[1]!.method).toBe('PATCH');
    expect(seen[1]!.url).toBe(`https://relay.example.test${WORK_PLANS_API_PATH}/wp_1?serverId=srv-local`);

    const listed = await workPlanMcpList({ status: 'active' }, opts);
    expect(listed.status).toBe('ok');
    // GET omits default ?serverId= so owners can query across machines
    expect(seen[2]!.url).toBe(`https://relay.example.test${WORK_PLANS_API_PATH}?status=active`);

    const deleted = await workPlanMcpDelete('wp_1', opts);
    expect(deleted).toEqual({ status: 'ok', deleted: true, id: 'wp_1' });
  });

  it('auto-binds origin on submit, rejects unsafe strings and participant cross-server queries', async () => {
    const submitWorkPlan = vi.fn().mockResolvedValue({ status: 'ok', plan: samplePlan(), created: true, updated: true });
    const listWorkPlans = vi.fn().mockResolvedValue({ status: 'ok', items: [], total: 0, page: 1, pageSize: 20, counts: {}, groups: [] });
    const handlers = createWorkPlanMcpToolHandlers(baseCaller, { submitWorkPlan, listWorkPlans });

    await handlers[WORK_PLAN_MCP_TOOLS.SUBMIT]({
      title: 'My Plan',
      steps: [
        { id: 's1', title: 'Step 1' },
        { id: 's2', title: 'Step 2', status: 'pending' },
      ],
    });
    const firstSubmitCall = submitWorkPlan.mock.calls[0]![0] as { steps?: Array<Record<string, unknown>> };
    expect(firstSubmitCall.steps).toEqual([
      { id: 's1', title: 'Step 1' },
      { id: 's2', title: 'Step 2', status: 'pending' },
    ]);
    expect('status' in firstSubmitCall.steps![0]!).toBe(false);
    expect('status' in firstSubmitCall.steps![1]!).toBe(true);
    expect(submitWorkPlan).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'srv-local',
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      projectDir: '/home/k/proj',
    }), {});

    const badTitle = await handlers[WORK_PLAN_MCP_TOOLS.SUBMIT]({ title: 'bad\u0000title' });
    expect(badTitle.status).toBe('error');
    expect(badTitle.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);

    const participantHandlers = createWorkPlanMcpToolHandlers(
      { ...baseCaller, isParticipantTurn: true },
      { listWorkPlans },
    );
    const crossServer = await participantHandlers[WORK_PLAN_MCP_TOOLS.LIST]({ serverId: 'srv-other' });
    expect(crossServer.status).toBe('error');
    expect(crossServer.reason).toBe(MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
  });

  it('returns structured validation_failed via MCP discovery on invalid work-plan arguments', async () => {
    const server = createMemoryMcpServer(baseCaller, {}, {
      workPlanClientOptions: { endpoint },
    });
    const client = new Client({ name: 'wp-mcp-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const res = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: WORK_PLAN_MCP_TOOLS.UPDATE,
          fallbackCall: {
            name: WORK_PLAN_MCP_TOOLS.UPDATE,
            arguments: { bogusField: 123 },
          },
        },
      });
      expect(res.isError).toBe(true);
      const payload = res.structuredContent as { status: string; reason: string };
      expect(payload.status).toBe('error');
      expect(payload.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);
    } finally {
      await client.close();
    }
  });
});
