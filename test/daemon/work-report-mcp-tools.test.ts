import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ContextNamespace } from '../../shared/context-types.js';
import { MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE, MCP_TOOL_DISCOVERY_NAME, MCP_TOOL_GROUPS } from '../../shared/mcp-tool-discovery.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../shared/shared-machine-authority.js';
import {
  WORK_REPORTS_API_PATH,
  WORK_REPORT_CATEGORIES,
  WORK_REPORT_ERRORS,
  WORK_REPORT_LIMITS,
  WORK_REPORT_MCP_TOOLS,
  WORK_REPORT_MCP_TOOL_NAME_LIST,
  WORK_REPORT_METRIC_TONES,
  WORK_REPORT_OUTCOMES,
  WORK_REPORT_REVIEW_STATUSES,
  WORK_REPORT_SOURCE_KINDS,
  emptyWorkReportCategoryCounts,
  type WorkReportRecord,
} from '../../shared/work-reports.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { DaemonSharedMachineAuthorityError } from '../../src/daemon/shared-machine-authority.js';
import { createWorkReportMcpToolHandlers } from '../../src/daemon/work-report-mcp-tools.js';
import {
  workReportMcpDelete,
  workReportMcpList,
  workReportMcpSubmit,
  type WorkReportServerEndpoint,
} from '../../src/daemon/work-report-mcp-client.js';

function makeCaller(overrides: Partial<McpRuntimeCaller> = {}): McpRuntimeCaller {
  const namespace: ContextNamespace = { scope: 'user_private', userId: 'user-1', projectId: 'repo-1' };
  return {
    userId: 'user-1',
    namespace,
    sessionName: 'deck_proj_brain',
    projectName: 'proj',
    projectRoot: '/work/proj',
    serverId: 'srv-1',
    providerId: null,
    transport: 'in_process',
    ...overrides,
  };
}

function sampleReport(overrides: Partial<WorkReportRecord> = {}): WorkReportRecord {
  return {
    id: 'wr-1',
    userId: 'user-1',
    ownerUserId: 'user-1',
    accessRole: 'owner',
    serverId: 'srv-1',
    serverName: 'DevBox',
    sessionName: 'deck_proj_brain',
    sessionLabel: 'Brain',
    projectName: 'proj',
    projectDir: '/work/proj',
    sourceKind: WORK_REPORT_SOURCE_KINDS.MCP,
    sourceRef: null,
    subjectKind: null,
    subjectId: null,
    category: WORK_REPORT_CATEGORIES.TASK_RESULT,
    outcome: WORK_REPORT_OUTCOMES.SUCCESS,
    title: 'Daily Video Report',
    summary: 'Rendered and reviewed.',
    structuredBody: {},
    deliverableIds: [],
    linkedDeliverables: [],
    tags: [],
    dedupKey: null,
    reviewStatus: WORK_REPORT_REVIEW_STATUSES.UNREAD,
    starred: false,
    starredAt: null,
    userNote: '',
    reportedAt: 1_735_000_000_000,
    createdAt: 1_735_000_000_000,
    updatedAt: 1_735_000_000_000,
    ...overrides,
  };
}

const ENDPOINT: WorkReportServerEndpoint = {
  serverId: 'srv-1',
  workerUrl: 'https://example.test/',
  token: 'secret-daemon-token-123456',
};

describe('work report MCP tools', () => {
  it('registers all 3 tools directly in core MCP and work-reports discovery group', async () => {
    const group = MCP_TOOL_GROUPS.find((entry) => entry.id === 'work-reports');
    expect(group?.tools).toEqual(WORK_REPORT_MCP_TOOL_NAME_LIST);
    for (const name of WORK_REPORT_MCP_TOOL_NAME_LIST) {
      expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).toContain(name);
    }

    const server = createMemoryMcpServer(makeCaller());
    const client = new Client({ name: 'work-report-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const listed = (await client.listTools()).tools.map((tool) => tool.name);
      for (const name of WORK_REPORT_MCP_TOOL_NAME_LIST) {
        expect(listed).toContain(name);
      }
    } finally {
      await client.close();
    }
  });

  it('auto-binds caller context on submit, preserves origin on reportId update, and forwards structured fields', async () => {
    const submitWorkReport = vi.fn<typeof workReportMcpSubmit>(async (input) => ({
      status: 'ok',
      report: sampleReport({ title: input.title ?? 'Daily Video Report' }),
      created: true,
      updated: false,
    }));
    const handlers = createWorkReportMcpToolHandlers(makeCaller(), { submitWorkReport });

    const created = await handlers[WORK_REPORT_MCP_TOOLS.SUBMIT]({
      title: '  Video Studio Report  ',
      summary: '  Finished batch render  ',
      category: WORK_REPORT_CATEGORIES.PUBLISH_REPORT,
      outcome: WORK_REPORT_OUTCOMES.SUCCESS,
      metrics: [{ label: 'Views', value: '12,345', tone: WORK_REPORT_METRIC_TONES.POSITIVE }],
      highlights: ['Rendered on A100'],
      risksOrDecisions: ['Pick thumbnail variant'],
      nextSteps: ['Publish Bilibili draft'],
      detailsMarkdown: '## Details\nAll green.',
      deliverableIds: ['del-1', 'del-1', 'del-2'],
      tags: ['Video', 'video', 'Bilibili'],
      sourceKind: WORK_REPORT_SOURCE_KINDS.TASK_PAIR,
      sourceRef: 'tsk_abc',
      reportedAt: 1_735_111_000_000,
      sessionLabel: 'Video Studio',
    });
    expect(created.status).toBe('ok');
    expect(submitWorkReport).toHaveBeenLastCalledWith({
      title: 'Video Studio Report',
      summary: 'Finished batch render',
      category: WORK_REPORT_CATEGORIES.PUBLISH_REPORT,
      outcome: WORK_REPORT_OUTCOMES.SUCCESS,
      structuredBody: {
        metrics: [{ label: 'Views', value: '12,345', tone: WORK_REPORT_METRIC_TONES.POSITIVE }],
        highlights: ['Rendered on A100'],
        risksOrDecisions: ['Pick thumbnail variant'],
        nextSteps: ['Publish Bilibili draft'],
        detailsMarkdown: '## Details\nAll green.',
      },
      deliverableIds: ['del-1', 'del-2'],
      tags: ['Video', 'Bilibili'],
      sourceKind: WORK_REPORT_SOURCE_KINDS.TASK_PAIR,
      sourceRef: 'tsk_abc',
      reportedAt: 1_735_111_000_000,
      sessionLabel: 'Video Studio',
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      projectDir: '/work/proj',
    }, {});

    // Idempotent upsert by dedupKey binds caller context so participant daemons pass server checks
    await handlers[WORK_REPORT_MCP_TOOLS.SUBMIT]({
      dedupKey: 'cron_exec:exec-1',
      title: 'Nightly Ops Check',
    });
    expect(submitWorkReport).toHaveBeenLastCalledWith(expect.objectContaining({
      dedupKey: 'cron_exec:exec-1',
      title: 'Nightly Ops Check',
      sourceKind: WORK_REPORT_SOURCE_KINDS.MCP,
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      projectDir: '/work/proj',
    }), {});

    // Update by reportId omits origin fields so existing server/session/projectDir are preserved
    await handlers[WORK_REPORT_MCP_TOOLS.SUBMIT]({
      reportId: 'wr-existing',
      summary: 'Updated summary',
    });
    const updatePayload = submitWorkReport.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(updatePayload.reportId).toBe('wr-existing');
    expect(updatePayload.summary).toBe('Updated summary');
    expect(updatePayload).not.toHaveProperty('serverId');
    expect(updatePayload).not.toHaveProperty('sessionName');
    expect(updatePayload).not.toHaveProperty('projectName');
    expect(updatePayload).not.toHaveProperty('projectDir');
    expect(updatePayload).not.toHaveProperty('sourceKind');
  });

  it('rejects spoofing, invalid, and over-length inputs before calling network', async () => {
    const submitWorkReport = vi.fn<typeof workReportMcpSubmit>();
    const listWorkReports = vi.fn<typeof workReportMcpList>();
    const deleteWorkReport = vi.fn<typeof workReportMcpDelete>();
    const handlers = createWorkReportMcpToolHandlers(
      makeCaller({ isParticipantTurn: true, serverId: 'srv-a' }),
      { submitWorkReport, listWorkReports, deleteWorkReport },
    );

    const cases: Array<unknown> = [
      {},
      { title: '   ' },
      { title: 'x'.repeat(WORK_REPORT_LIMITS.MAX_TITLE_CHARS + 1) },
      { title: 'Ok', summary: 's'.repeat(WORK_REPORT_LIMITS.MAX_SUMMARY_CHARS + 1) },
      { title: 'Ok', tags: Array.from({ length: WORK_REPORT_LIMITS.MAX_TAGS + 1 }, (_, i) => `t${i}`) },
      { title: 'Ok', deliverableIds: Array.from({ length: WORK_REPORT_LIMITS.MAX_DELIVERABLE_IDS + 1 }, (_, i) => `d${i}`) },
      { title: 'Ok', metrics: Array.from({ length: WORK_REPORT_LIMITS.MAX_METRICS + 1 }, (_, i) => ({ label: `m${i}`, value: '1' })) },
      { title: 'Ok', metrics: [{ label: 'a', value: '1', delta: '+1' }] },
      { title: 'Ok', serverId: 'srv-spoofed' },
      { title: 'Ok', sessionName: 'deck_spoofed_brain' },
      { title: 'Ok', projectDir: '/spoofed' },
      { title: 'Bad\u0000Title' },
    ];
    for (const payload of cases) {
      const res = await handlers[WORK_REPORT_MCP_TOOLS.SUBMIT](payload);
      expect(res).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    }
    expect(submitWorkReport).not.toHaveBeenCalled();

    const crossServerList = await handlers[WORK_REPORT_MCP_TOOLS.LIST]({ serverId: 'srv-other' });
    expect(crossServerList).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
    const badRange = await handlers[WORK_REPORT_MCP_TOOLS.LIST]({ fromTs: 200, toTs: 100 });
    expect(badRange).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(listWorkReports).not.toHaveBeenCalled();

    const badDelete = await handlers[WORK_REPORT_MCP_TOOLS.DELETE]({ id: '   ' });
    expect(badDelete).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    const nulDelete = await handlers[WORK_REPORT_MCP_TOOLS.DELETE]({ id: 'wr\u0000bad' });
    expect(nulDelete).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(deleteWorkReport).not.toHaveBeenCalled();
  });

  it('forwards list filters without forcing default serverId, handles submit/delete, and sanitizes errors', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        report: sampleReport(),
        created: true,
        updated: false,
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        items: [sampleReport()],
        total: 1,
        page: 2,
        pageSize: 10,
        counts: {
          total: 1,
          unread: 1,
          needsDecision: 0,
          todayDone: 1,
          failedOrAttention: 0,
          starred: 0,
          byCategory: emptyWorkReportCategoryCounts(),
          byProject: [],
        },
        groups: [],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        deleted: true,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: WORK_REPORT_ERRORS.NOT_FOUND }), { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: 'internal',
        detail: `boom Authorization: Bearer ${ENDPOINT.token}`,
      }), { status: 500 }));

    const submitRes = await workReportMcpSubmit(
      { title: 'Daily Video Report', summary: 'All green' },
      { endpoint: ENDPOINT, fetchImpl: fetchMock },
    );
    expect(submitRes).toMatchObject({ status: 'ok', created: true, updated: false });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(`${WORK_REPORTS_API_PATH}?serverId=srv-1`);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ serverId: 'srv-1' });

    const listRes = await workReportMcpList({
      q: 'video',
      category: WORK_REPORT_CATEGORIES.TASK_RESULT,
      outcome: WORK_REPORT_OUTCOMES.SUCCESS,
      reviewStatus: WORK_REPORT_REVIEW_STATUSES.UNREAD,
      starredOnly: true,
      needsDecisionOnly: false,
      failedOrAttentionOnly: true,
      projectName: 'proj',
      fromTs: 1000,
      toTs: 2000,
      page: 2,
      pageSize: 10,
    }, { endpoint: ENDPOINT, fetchImpl: fetchMock });
    expect(listRes).toMatchObject({ status: 'ok', total: 1, page: 2, pageSize: 10 });
    const listUrl = new URL(String(fetchMock.mock.calls[1]?.[0]));
    expect(listUrl.pathname).toBe(WORK_REPORTS_API_PATH);
    expect(listUrl.searchParams.has('serverId')).toBe(false);
    expect(listUrl.searchParams.get('q')).toBe('video');
    expect(listUrl.searchParams.get('category')).toBe(WORK_REPORT_CATEGORIES.TASK_RESULT);
    expect(listUrl.searchParams.get('outcome')).toBe(WORK_REPORT_OUTCOMES.SUCCESS);
    expect(listUrl.searchParams.get('reviewStatus')).toBe(WORK_REPORT_REVIEW_STATUSES.UNREAD);
    expect(listUrl.searchParams.get('starredOnly')).toBe('true');
    expect(listUrl.searchParams.get('needsDecisionOnly')).toBe('false');
    expect(listUrl.searchParams.get('failedOrAttentionOnly')).toBe('true');
    expect(listUrl.searchParams.get('projectName')).toBe('proj');
    expect(listUrl.searchParams.get('fromTs')).toBe('1000');
    expect(listUrl.searchParams.get('toTs')).toBe('2000');
    expect(listUrl.searchParams.get('page')).toBe('2');
    expect(listUrl.searchParams.get('pageSize')).toBe('10');

    const delOk = await workReportMcpDelete('wr-1', { endpoint: ENDPOINT, fetchImpl: fetchMock });
    expect(delOk).toEqual({ status: 'ok', deleted: true, id: 'wr-1' });

    const delMissing = await workReportMcpDelete('wr-missing', { endpoint: ENDPOINT, fetchImpl: fetchMock });
    expect(delMissing).toEqual({ status: 'ok', deleted: false, id: 'wr-missing', reason: WORK_REPORT_ERRORS.NOT_FOUND });

    const serverErr = await workReportMcpSubmit(
      { title: 'Boom' },
      { endpoint: ENDPOINT, fetchImpl: fetchMock },
    );
    expect(serverErr).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.INTERNAL_ERROR });
    expect((serverErr as { message: string }).message).not.toContain(ENDPOINT.token);
  });

  it('fails closed cleanly when daemon credentials are missing', async () => {
    const res = await workReportMcpSubmit({ title: 'No Creds' }, { endpoint: null });
    expect(res).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.IDENTITY_REJECTED });
  });

  it('forwards per-turn shared-machine authority from cronOptions across all 3 registered tools, blocks on load failure, and refreshes on 403 invalidation', async () => {
    const seenHeaders: Array<{ method: string; url: string; authority: string | null }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const headers = new Headers(init?.headers);
      const method = init?.method ?? 'GET';
      const authority = headers.get(SHARED_MACHINE_AUTHORITY_HEADER);
      seenHeaders.push({ method, url: String(url), authority });
      if (method === 'POST') {
        if (authority === 'trg_stale_token') {
          return new Response(
            JSON.stringify({ error: TURN_AUTHORITY_INVALIDATED_REASON }),
            { status: 403, headers: { [AUTHORITY_DENIAL_HEADER]: TURN_AUTHORITY_INVALIDATED_REASON } },
          );
        }
        return new Response(JSON.stringify({ report: sampleReport(), created: true, updated: false }), { status: 201 });
      }
      if (method === 'GET') {
        return new Response(JSON.stringify({
          items: [sampleReport()],
          total: 1,
          page: 1,
          pageSize: 20,
          counts: {
            total: 1,
            unread: 1,
            needsDecision: 0,
            todayDone: 1,
            failedOrAttention: 0,
            starred: 0,
            byCategory: emptyWorkReportCategoryCounts(),
            byProject: [],
          },
          groups: [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
    });

    const loadSharedMachineAuthority = vi.fn<() => Promise<string | null>>()
      .mockResolvedValueOnce('trg_participant_post')
      .mockResolvedValueOnce('trg_participant_get')
      .mockResolvedValueOnce('trg_participant_delete')
      .mockRejectedValueOnce(new DaemonSharedMachineAuthorityError('participant authority unavailable'))
      .mockResolvedValueOnce('trg_stale_token');

    const refreshSharedMachineAuthority = vi.fn(async () => ({
      retry: true as const,
      authority: 'trg_refreshed_token',
    }));

    const server = createMemoryMcpServer(
      makeCaller({ isParticipantTurn: true }),
      {
        cronOptions: {
          loadSharedMachineAuthority,
          refreshSharedMachineAuthority,
        },
      },
      {
        workReportClientOptions: {
          endpoint: ENDPOINT,
          fetchImpl: fetchMock,
        },
      },
    );
    const client = new Client({ name: 'wr-auth-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const sub = await client.callTool({
        name: WORK_REPORT_MCP_TOOLS.SUBMIT,
        arguments: { title: 'Participant Report', summary: 'Scoped' },
      });
      expect(sub.isError).not.toBe(true);
      expect(seenHeaders[0]).toMatchObject({ method: 'POST', authority: 'trg_participant_post' });

      const lst = await client.callTool({
        name: WORK_REPORT_MCP_TOOLS.LIST,
        arguments: { q: 'Participant' },
      });
      expect(lst.isError).not.toBe(true);
      expect(seenHeaders[1]).toMatchObject({ method: 'GET', authority: 'trg_participant_get' });

      const del = await client.callTool({
        name: WORK_REPORT_MCP_TOOLS.DELETE,
        arguments: { id: 'wr-1' },
      });
      expect(del.isError).not.toBe(true);
      expect(seenHeaders[2]).toMatchObject({ method: 'DELETE', authority: 'trg_participant_delete' });

      // Load failure fails closed with zero HTTP request
      const callsBeforeFail = fetchMock.mock.calls.length;
      const failLoad = await client.callTool({
        name: WORK_REPORT_MCP_TOOLS.SUBMIT,
        arguments: { title: 'Should Not Send' },
      });
      expect(failLoad.isError).toBe(true);
      expect(failLoad.structuredContent).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
      expect(fetchMock.mock.calls.length).toBe(callsBeforeFail);

      // 403 invalidation refreshes and retries with the NEW authority token (never falls back to owner)
      const refreshed = await client.callTool({
        name: WORK_REPORT_MCP_TOOLS.SUBMIT,
        arguments: { title: 'Refreshed Report' },
      });
      expect(refreshed.isError).not.toBe(true);
      expect(refreshSharedMachineAuthority).toHaveBeenCalledTimes(1);
      expect(seenHeaders[3]).toMatchObject({ method: 'POST', authority: 'trg_stale_token' });
      expect(seenHeaders[4]).toMatchObject({ method: 'POST', authority: 'trg_refreshed_token' });
      expect(loadSharedMachineAuthority).toHaveBeenCalledTimes(5);
    } finally {
      await client.close();
    }
  });

  it('returns structured VALIDATION_FAILED without hitting network for registered Client.callTool and fallbackCall schema failures', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const server = createMemoryMcpServer(
      makeCaller(),
      {},
      {
        workReportClientOptions: {
          endpoint: ENDPOINT,
          fetchImpl: fetchMock,
        },
      },
    );
    const client = new Client({ name: 'wr-validation-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const invalidDirectCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [
        { name: WORK_REPORT_MCP_TOOLS.SUBMIT, arguments: { title: 'x'.repeat(WORK_REPORT_LIMITS.MAX_TITLE_CHARS + 1) } },
        { name: WORK_REPORT_MCP_TOOLS.SUBMIT, arguments: { title: 'Ok', summary: 's'.repeat(WORK_REPORT_LIMITS.MAX_SUMMARY_CHARS + 1) } },
        { name: WORK_REPORT_MCP_TOOLS.SUBMIT, arguments: { title: 'Ok', metrics: Array.from({ length: WORK_REPORT_LIMITS.MAX_METRICS + 1 }, (_, i) => ({ label: `m${i}`, value: '1' })) } },
        { name: WORK_REPORT_MCP_TOOLS.SUBMIT, arguments: { title: 'Ok', tags: Array.from({ length: WORK_REPORT_LIMITS.MAX_TAGS + 1 }, (_, i) => `t${i}`) } },
        { name: WORK_REPORT_MCP_TOOLS.SUBMIT, arguments: { title: 'Ok', deliverableIds: Array.from({ length: WORK_REPORT_LIMITS.MAX_DELIVERABLE_IDS + 1 }, (_, i) => `d${i}`) } },
        { name: WORK_REPORT_MCP_TOOLS.SUBMIT, arguments: { title: 'Ok', sessionName: 'deck_spoof_brain' } },
        { name: WORK_REPORT_MCP_TOOLS.LIST, arguments: { pageSize: WORK_REPORT_LIMITS.MAX_PAGE_SIZE + 1 } },
        { name: WORK_REPORT_MCP_TOOLS.DELETE, arguments: { id: '' } },
      ];
      for (const call of invalidDirectCalls) {
        const res = await client.callTool(call);
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toMatchObject({
          status: 'error',
          reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
        });
      }

      const fallbackRes = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: WORK_REPORT_MCP_TOOLS.SUBMIT,
          fallbackCall: {
            name: WORK_REPORT_MCP_TOOLS.SUBMIT,
            arguments: { title: 'y'.repeat(WORK_REPORT_LIMITS.MAX_TITLE_CHARS + 1) },
          },
        },
      });
      expect(fallbackRes.isError).toBe(true);
      expect(fallbackRes.structuredContent).toMatchObject({
        status: 'error',
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      });

      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('forwards optional subjectKind and subjectId through direct and fallbackCall submit_work_report to HTTP', async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.body) seenBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({
        report: sampleReport({ subjectKind: 'work_plan', subjectId: 'wp_123' }),
        created: true,
        updated: false,
      }), { status: 201 });
    });

    const server = createMemoryMcpServer(
      makeCaller(),
      {},
      { workReportClientOptions: { endpoint: ENDPOINT, fetchImpl: fetchMock } },
    );
    const client = new Client({ name: 'wr-subject-link-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const directRes = await client.callTool({
        name: WORK_REPORT_MCP_TOOLS.SUBMIT,
        arguments: {
          title: 'Plan step 1 finished',
          subjectKind: 'work_plan',
          subjectId: 'wp_123',
        },
      });
      expect(directRes.isError).not.toBe(true);
      expect(seenBodies[0]).toMatchObject({
        title: 'Plan step 1 finished',
        subjectKind: 'work_plan',
        subjectId: 'wp_123',
      });

      const fallbackRes = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: {
          query: WORK_REPORT_MCP_TOOLS.SUBMIT,
          fallbackCall: {
            name: WORK_REPORT_MCP_TOOLS.SUBMIT,
            arguments: {
              title: 'Plan step 2 finished',
              subjectKind: 'work_plan',
              subjectId: 'wp_123',
            },
          },
        },
      });
      expect(fallbackRes.isError).not.toBe(true);
      expect(seenBodies[1]).toMatchObject({
        title: 'Plan step 2 finished',
        subjectKind: 'work_plan',
        subjectId: 'wp_123',
      });

      // Invalid / unsafe subject fields rejected without hitting HTTP
      const callsBeforeBad = fetchMock.mock.calls.length;
      const badSubject = await client.callTool({
        name: WORK_REPORT_MCP_TOOLS.SUBMIT,
        arguments: { title: 'Bad subject', subjectKind: 'work\u0000plan' },
      });
      expect(badSubject.isError).toBe(true);
      expect(badSubject.structuredContent).toMatchObject({
        status: 'error',
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      });
      const overLongSubjectId = await client.callTool({
        name: WORK_REPORT_MCP_TOOLS.SUBMIT,
        arguments: { title: 'Too long', subjectId: 'x'.repeat(WORK_REPORT_LIMITS.MAX_SUBJECT_ID_CHARS + 1) },
      });
      expect(overLongSubjectId.isError).toBe(true);
      expect(overLongSubjectId.structuredContent).toMatchObject({
        status: 'error',
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      });
      expect(fetchMock.mock.calls.length).toBe(callsBeforeBad);
    } finally {
      await client.close();
    }
  });

  it('publishes concise human-facing submit_work_report guidance excluding routine Q&A and internal task-pair/Brain states', async () => {
    const server = createMemoryMcpServer(makeCaller(), {}, { workReportClientOptions: { endpoint: ENDPOINT } });
    const client = new Client({ name: 'wr-desc-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const tools = (await client.listTools()).tools;
      const submit = tools.find((tool) => tool.name === WORK_REPORT_MCP_TOOLS.SUBMIT);
      expect(submit?.description).toContain('human-facing');
      expect(submit?.description).toContain('milestones');
      expect(submit?.description).toContain('completed plans');
      expect(submit?.description).toContain('real incidents');
      expect(submit?.description).toContain('offline owner decisions');
      expect(submit?.description).toContain('same dedupKey with category="task_result", outcome="success"');
      expect(submit?.description).toContain('Skip routine Q&A, internal task-pair/Brain states, and live ask_question prompts');
    } finally {
      await client.close();
    }
  });
});
