import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import {
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_MCP_GROUP_ID,
  ADVISORY_COUNCIL_MCP_TOOL,
  ADVISORY_COUNCIL_TEMPLATES,
} from '../../shared/advisory-council.js';
import { MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE, MCP_TOOL_GROUPS } from '../../shared/mcp-tool-discovery.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import {
  mapAdvisoryCouncilErrorReason,
  normalizeAdvisoryCouncilMcpInput,
} from '../../src/daemon/advisory-council-mcp.js';
import { createMemoryMcpServerFromEnv } from '../../src/daemon/memory-mcp-server.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';

describe('daemon/advisory-council-mcp', () => {
  it('registers advisory_council_manage lazily under group:advisory-council (not default active)', async () => {
    expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).not.toContain(ADVISORY_COUNCIL_MCP_TOOL);
    const group = MCP_TOOL_GROUPS.find((g) => g.id === ADVISORY_COUNCIL_MCP_GROUP_ID);
    expect(group?.tools).toEqual([ADVISORY_COUNCIL_MCP_TOOL]);

    const server = createMemoryMcpServerFromEnv({ env: {} });
    const client = new Client({ name: 'advisory-discovery-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const initial = await client.listTools();
      expect(initial.tools.map((t) => t.name)).not.toContain(ADVISORY_COUNCIL_MCP_TOOL);

      const search = await client.callTool({
        name: 'mcp_tool_search',
        arguments: { query: `group:${ADVISORY_COUNCIL_MCP_GROUP_ID}` },
      });
      expect(search.isError).toBeFalsy();

      const after = await client.listTools();
      expect(after.tools.map((t) => t.name)).toContain(ADVISORY_COUNCIL_MCP_TOOL);
    } finally {
      await client.close();
    }
  });

  it('passes strict SDK outputSchema validation via real callTool for apply_template, provision_custom, and remove_slot', async () => {
    const server = createMemoryMcpServerFromEnv({
      env: { IMCODES_DAEMON_SESSION_NAME: 'deck_app_brain' },
      toolDeps: {
        manageAdvisoryCouncil: async (input) => {
          if (input.action === 'provision_custom') {
            return {
              ok: true as const,
              config: { templateId: null, slots: input.slots ?? [], updatedAt: 1001 },
              reusedSlots: [],
              createdSlots: ['slot_1'],
              removedSlots: [],
              rosterSynced: false,
              rosterErrors: ['slot_1: roster offline'],
            };
          }
          return {
            ok: true as const,
            config: { templateId: input.templateId ?? 'general_3', slots: [], updatedAt: 1000 },
            reusedSlots: input.action === 'remove_slot' ? [] : ['slot_1'],
            createdSlots: [],
            removedSlots: input.action === 'remove_slot' ? [input.slotId ?? 'slot_1'] : [],
            rosterSynced: true,
          };
        },
      },
    });
    const client = new Client({ name: 'advisory-calltool-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      await client.callTool({ name: 'mcp_tool_search', arguments: { query: `group:${ADVISORY_COUNCIL_MCP_GROUP_ID}` } });

      const applied = await client.callTool({
        name: ADVISORY_COUNCIL_MCP_TOOL,
        arguments: { action: 'apply_template', templateId: 'general_3', driftWatchdogMode: 'on' },
      });
      expect(applied.isError).toBeFalsy();
      expect(applied.structuredContent).toEqual(expect.objectContaining({ status: 'ok', rosterSynced: true }));

      const custom = await client.callTool({
        name: ADVISORY_COUNCIL_MCP_TOOL,
        arguments: {
          action: 'provision_custom',
          slots: [{ slotId: 's1', roleKey: 'risk', roleLabel: 'Risk' }],
          driftWatchdogMode: 'off',
        },
      });
      expect(custom.isError).toBeFalsy();
      expect(custom.structuredContent).toEqual(
        expect.objectContaining({ status: 'ok', rosterSynced: false, rosterErrors: ['slot_1: roster offline'] }),
      );

      const removed = await client.callTool({
        name: ADVISORY_COUNCIL_MCP_TOOL,
        arguments: { action: 'remove_slot', slotId: 's1' },
      });
      expect(removed.isError).toBeFalsy();
      expect(removed.structuredContent).toEqual(expect.objectContaining({ status: 'ok', removedSlots: ['s1'] }));
    } finally {
      await client.close();
    }
  });

  it('normalizes input and maps error reasons cleanly', () => {
    expect(normalizeAdvisoryCouncilMcpInput({ action: 'list_templates' })).toEqual({
      ok: true,
      value: { action: 'list_templates' },
    });
    expect(normalizeAdvisoryCouncilMcpInput({ action: 'apply_template', templateId: 'general_3', driftWatchdogMode: 'on' })).toEqual({
      ok: true,
      value: { action: 'apply_template', templateId: 'general_3', driftWatchdogMode: 'on' },
    });
    expect(normalizeAdvisoryCouncilMcpInput({ action: 'apply_template', templateId: 'general_3', driftWatchdogMode: 'invalid' }).ok).toBe(false);
    expect(normalizeAdvisoryCouncilMcpInput({ action: 'apply_template', templateId: 'general_3', driftWatchdogMode: null }).ok).toBe(false);
    expect(normalizeAdvisoryCouncilMcpInput({ action: 'apply_template' }).ok).toBe(false);
    expect(normalizeAdvisoryCouncilMcpInput({ action: 'provision_custom' }).ok).toBe(false);
    expect(normalizeAdvisoryCouncilMcpInput({ action: 'remove_slot' }).ok).toBe(false);
    expect(
      normalizeAdvisoryCouncilMcpInput({
        action: 'provision_custom',
        slots: Array.from({ length: 6 }, (_, i) => ({ slotId: `s${i}`, roleKey: 'r', roleLabel: 'R' })),
      }).ok,
    ).toBe(false);

    expect(mapAdvisoryCouncilErrorReason({ ok: false, error: ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN, message: 'no' }))
      .toBe(MCP_ERROR_REASONS.SCOPE_FORBIDDEN);
    expect(mapAdvisoryCouncilErrorReason({ ok: false, error: ADVISORY_COUNCIL_ERRORS.TEMPLATE_NOT_FOUND, message: 'no' }))
      .toBe(MCP_ERROR_REASONS.MACHINE_NOT_FOUND);
    expect(mapAdvisoryCouncilErrorReason({ ok: false, error: ADVISORY_COUNCIL_ERRORS.LIMIT_EXCEEDED, message: 'no' }))
      .toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);
    expect(mapAdvisoryCouncilErrorReason({ ok: false, error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR, message: 'no' }))
      .toBe(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE);
  });

  it('dispatches advisory_council_manage and threads council fields on quick_collab_vote', async () => {
    const manageAdvisoryCouncil = vi.fn(async (input) => {
      if (input.action === 'list_templates') {
        return { ok: true as const, templates: [...ADVISORY_COUNCIL_TEMPLATES] };
      }
      return {
        ok: true as const,
        config: { templateId: input.templateId ?? null, slots: input.slots ?? [], updatedAt: 1000 },
        reusedSlots: [],
        createdSlots: ['slot_1'],
        removedSlots: [],
      };
    });
    const voteRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      voteRequests.push({
        url,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({ vote: { id: 'qcv_1', status: 'open', reviewKind: 'council' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const handlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_app_brain' },
      {
        manageAdvisoryCouncil,
        quickCollabDeps: {
          daemonDeps: {
            loadCredential: async () => ({ serverId: 'srv_1', token: 'tok_test', serverUrl: 'https://relay.example' }),
            fetchImpl: fetchImpl as unknown as typeof fetch,
          },
        },
      },
    );

    const listRes = await handlers[MEMORY_MCP_TOOL_NAMES.ADVISORY_COUNCIL_MANAGE]({ action: 'list_templates' });
    expect(listRes.isError).toBeFalsy();
    expect(manageAdvisoryCouncil).toHaveBeenCalledWith({ action: 'list_templates' });

    const applyRes = await handlers[MEMORY_MCP_TOOL_NAMES.ADVISORY_COUNCIL_MANAGE]({
      action: 'apply_template',
      templateId: 'general_3',
      driftWatchdogMode: 'on',
    });
    expect(applyRes.isError).toBeFalsy();
    expect(manageAdvisoryCouncil).toHaveBeenCalledWith({
      action: 'apply_template',
      templateId: 'general_3',
      driftWatchdogMode: 'on',
    });

    const customRes = await handlers[MEMORY_MCP_TOOL_NAMES.ADVISORY_COUNCIL_MANAGE]({
      action: 'provision_custom',
      slots: [{ slotId: 's1', roleKey: 'risk', roleLabel: 'Risk' }],
      driftWatchdogMode: 'off',
    });
    expect(customRes.isError).toBeFalsy();
    expect(manageAdvisoryCouncil).toHaveBeenCalledWith({
      action: 'provision_custom',
      slots: [{ slotId: 's1', roleKey: 'risk', roleLabel: 'Risk' }],
      driftWatchdogMode: 'off',
    });

    const badModeRes = await handlers[MEMORY_MCP_TOOL_NAMES.ADVISORY_COUNCIL_MANAGE]({
      action: 'apply_template',
      templateId: 'general_3',
      driftWatchdogMode: 'always',
    });
    expect(badModeRes).toEqual(expect.objectContaining({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED }));

    const voteRes = await handlers[MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_VOTE]({
      action: 'create',
      question: 'Ship phase 1?',
      options: ['Approve', 'Revise'],
      reviewKind: 'council',
      decisionSummary: 'Advisory Council foundation',
      objectiveAnchor: 'all tests green',
      timeoutSec: 60,
    });
    expect(voteRes.isError).toBeFalsy();
    expect(voteRequests).toHaveLength(1);
    expect(voteRequests[0]?.body).toEqual(
      expect.objectContaining({
        question: 'Ship phase 1?',
        reviewKind: 'council',
        decisionSummary: 'Advisory Council foundation',
        objectiveAnchor: 'all tests green',
        timeoutSec: 60,
      }),
    );
  });
});
