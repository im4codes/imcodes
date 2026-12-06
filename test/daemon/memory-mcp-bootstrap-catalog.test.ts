import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import catalog from '../../src/daemon/memory-mcp-bootstrap-catalog.json';
import { createMemoryMcpServerFromEnv } from '../../src/daemon/memory-mcp-server.js';
import { mcpToolSurfaceBytes, MCP_TOOL_SURFACE_BOOTSTRAP_BUDGET_BYTES } from '../../shared/mcp-tool-surface-budget.js';
import { MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE, MCP_TOOL_GROUPS } from '../../shared/mcp-tool-discovery.js';
import { MEMORY_MCP_TOOL_CONTRACTS, MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { CAPABILITY_MCP_TOOL, CAPABILITY_MCP_TOOL_CONTRACTS } from '../../shared/capability-management.js';
import { CAPABILITY_MCP_INPUT_SCHEMAS } from '../../src/daemon/capability-mcp-tools.js';
import { TASK_PAIR_ECONOMY_POOL_SHORT_RULE, TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE } from '../../shared/task-pair.js';

async function liveCatalog(mode?: 'static_full') {
  const server = createMemoryMcpServerFromEnv({
    env: mode ? { IMCODES_MCP_TOOL_CATALOG_MODE: mode } : {},
  });
  const client = new Client({ name: 'catalog-parity-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    return JSON.parse(JSON.stringify((await client.listTools()).tools));
  } finally {
    await client.close();
  }
}

describe('memory MCP bootstrap catalog', () => {
  it('is byte-for-byte generated from the authoritative dynamic and static-full catalogs', async () => {
    const dynamic = await liveCatalog();
    const staticFull = await liveCatalog('static_full');
    expect(catalog.dynamic).toEqual(dynamic);
    expect(catalog.static_full).toEqual(staticFull);
    expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).toContain(MEMORY_MCP_TOOL_NAMES.PAIR_CREATE);
    expect(catalog.dynamic.map((tool) => tool.name)).toContain(MEMORY_MCP_TOOL_NAMES.PAIR_CREATE);
    expect(mcpToolSurfaceBytes(catalog.dynamic)).toBeLessThanOrEqual(MCP_TOOL_SURFACE_BOOTSTRAP_BUDGET_BYTES);
    expect(staticFull.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining([
      MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET,
      MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE,
      MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE,
      MEMORY_MCP_TOOL_NAMES.PAIR_LIST,
      'list_machines',
      'exec_remote',
      'cloud_docs',
    ]));
  });

  it('keeps the Computer Use request and result tool enums aligned', () => {
    for (const mode of ['dynamic', 'static_full'] as const) {
      const tool = catalog[mode].find((entry) => entry.name === 'computer_use_call') as {
        inputSchema?: { properties?: { tool?: { enum?: unknown[] } } };
        outputSchema?: { properties?: { result?: { properties?: { tool?: { enum?: unknown[] } } } } };
      } | undefined;
      if (!tool) continue;
      expect(tool.outputSchema?.properties?.result?.properties?.tool?.enum)
        .toEqual(tool.inputSchema?.properties?.tool?.enum);
    }
  });

  it('keeps pair decision tools in the supervision discovery path and static-full catalog', () => {
    const pairDecisionTools = [
      MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_RECORD,
      MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_HISTORY,
    ];
    const supervisionTools = MCP_TOOL_GROUPS.find((group) => group.id === 'supervision')?.tools ?? [];

    expect(supervisionTools).toEqual(expect.arrayContaining(pairDecisionTools));
    expect(catalog.static_full.map((tool) => tool.name)).toEqual(expect.arrayContaining(pairDecisionTools));
  });

  it('requires direct pair creation after a quick read-only check and a required non-empty title in pair_create', () => {
    const pairCreate = catalog.static_full.find((entry) => entry.name === MEMORY_MCP_TOOL_NAMES.PAIR_CREATE) as {
      description?: string;
      inputSchema?: { required?: string[]; properties?: { title?: { minLength?: number }; auditor?: { description?: string }; executionPool?: { description?: string } } };
    } | undefined;
    const expectedLead = 'do a quick read-only root-cause check and create a task pair directly without asking routine confirmation (short title required)';
    expect(pairCreate?.description).toContain(expectedLead);
    expect(pairCreate?.description).toContain(TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE);
    expect(pairCreate?.description).toContain(TASK_PAIR_ECONOMY_POOL_SHORT_RULE);
    expect(pairCreate?.inputSchema?.properties?.auditor?.description).toContain('default "none" for non-code/office tasks');
    expect(pairCreate?.inputSchema?.properties?.executionPool?.description).toContain('economy');
    expect(pairCreate?.inputSchema?.properties?.executionPool?.description).toContain('primary');
    expect(pairCreate?.inputSchema?.required).toEqual(expect.arrayContaining(['title', 'brief']));
    const contract = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE];
    const brief = (contract.inputSchema as { properties?: { brief?: { description?: string } } }).properties?.brief;
    const title = (contract.inputSchema as { properties?: { title?: { minLength?: number } } }).properties?.title;
    const auditor = (contract.inputSchema as { properties?: { auditor?: { description?: string } } }).properties?.auditor;
    const executionPool = (contract.inputSchema as { properties?: { executionPool?: { description?: string } } }).properties?.executionPool;
    expect(contract.description).toContain(expectedLead);
    expect(contract.description).toContain(TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE);
    expect(contract.description).toContain(TASK_PAIR_ECONOMY_POOL_SHORT_RULE);
    expect(auditor?.description).toContain('default "none" for non-code/office tasks');
    expect(executionPool?.description).toContain('economy');
    expect(executionPool?.description).toContain('primary');
    expect(contract.inputSchema.required).toEqual(['title', 'brief']);
    expect(title?.minLength).toBe(1);
    expect(brief?.description).toContain('verified Proven files/logs, step-by-step Plan');
    expect(brief?.description).toContain('"- [ ][ ]"');
    expect(brief?.description).toContain('required when audited');
  });

  it('preserves unique authorization, confirmation, and destructive-action warnings after description compression', () => {
    const findCatalogTool = (name: string) => catalog.static_full.find((entry) => entry.name === name) as {
      description?: string;
      inputSchema?: { properties?: Record<string, { description?: string }> };
    } | undefined;

    const sessionClose = findCatalogTool(MEMORY_MCP_TOOL_NAMES.SESSION_CLOSE);
    expect(sessionClose?.description).toMatch(/discards/i);
    expect(sessionClose?.description).toContain('never unread receipts');
    expect(sessionClose?.inputSchema?.properties?.force?.description).toMatch(/discard/i);
    expect(sessionClose?.inputSchema?.properties?.force?.description).toContain('never unread receipts');

    expect(
      CAPABILITY_MCP_INPUT_SCHEMAS[CAPABILITY_MCP_TOOL.INSTALL].shape.userIntent.description,
    ).toContain('never treated as confirmation');
    expect(
      (CAPABILITY_MCP_TOOL_CONTRACTS[CAPABILITY_MCP_TOOL.INSTALL].inputSchema.properties?.userIntent as { description?: string } | undefined)?.description,
    ).toContain('never treated as confirmation');

    expect(CAPABILITY_MCP_TOOL_CONTRACTS[CAPABILITY_MCP_TOOL.MANAGE].description).toMatch(/Explicit user.*uninstall/i);
    expect(CAPABILITY_MCP_TOOL_CONTRACTS[CAPABILITY_MCP_TOOL.MANAGE].description).toMatch(/retains credentials/i);
    expect(
      CAPABILITY_MCP_INPUT_SCHEMAS[CAPABILITY_MCP_TOOL.MANAGE].shape.userIntent.description,
    ).toMatch(/Explicit user instruction/i);
    expect(
      (CAPABILITY_MCP_TOOL_CONTRACTS[CAPABILITY_MCP_TOOL.MANAGE].inputSchema.properties?.userIntent as { description?: string } | undefined)?.description,
    ).toMatch(/Explicit user instruction/i);

    const destroyClone = findCatalogTool(MEMORY_MCP_TOOL_NAMES.DESTROY_EXECUTION_CLONE);
    expect(destroyClone?.description).toContain('target_not_found');

    const vmSet = findCatalogTool(MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_SET);
    expect(vmSet?.description).toContain('never uploads credentials');

    const vmVerify = findCatalogTool(MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_VERIFY);
    expect(vmVerify?.description).toMatch(/not connectivity/i);

    const sendFile = findCatalogTool(MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE);
    expect(sendFile?.description).toContain('unsafe/credential paths rejected');

    const cronCancelSelf = findCatalogTool(MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF);
    expect(cronCancelSelf?.inputSchema?.properties?.force?.description).toMatch(/explicit user/i);

    const voiceHotwordsSet = findCatalogTool('voice_hotwords_set');
    expect(voiceHotwordsSet?.inputSchema?.properties?.raw?.description).toContain('empty with replace clears');
    expect(voiceHotwordsSet?.inputSchema?.properties?.entries?.description).toContain('empty with replace clears');
  });
});
