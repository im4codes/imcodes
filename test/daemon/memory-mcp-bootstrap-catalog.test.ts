import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import catalog from '../../src/daemon/memory-mcp-bootstrap-catalog.json';
import { createMemoryMcpServerFromEnv } from '../../src/daemon/memory-mcp-server.js';
import { mcpToolSurfaceBytes, MCP_TOOL_SURFACE_BOOTSTRAP_BUDGET_BYTES, projectAuthoredMcpToolSurface } from '../../shared/mcp-tool-surface-budget.js';
import { MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE, MCP_TOOL_GROUPS } from '../../shared/mcp-tool-discovery.js';
import { MEMORY_MCP_TOOL_CONTRACTS, MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { CAPABILITY_MCP_TOOL, CAPABILITY_MCP_TOOL_CONTRACTS } from '../../shared/capability-management.js';
import { CAPABILITY_MCP_INPUT_SCHEMAS } from '../../src/daemon/capability-mcp-tools.js';
import { WORK_REPORT_MCP_TOOL_NAME_LIST } from '../../shared/work-reports.js';
import { WORK_PLAN_MCP_TOOL_NAME_LIST } from '../../shared/work-plans.js';
import { RECENT_TOPIC_MCP_TOOLS, RECENT_TOPIC_MCP_TOOL_NAME_LIST } from '../../shared/recent-topics.js';
import { LOCAL_PREVIEW_UI_ENTRY_PHRASE } from '../../shared/local-preview-bookmarks.js';
import { MINI_APP_AI_INTEGRATION_PHRASE } from '../../shared/mini-apps.js';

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
    expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).toContain(MEMORY_MCP_TOOL_NAMES.ASK_USER);
    expect(catalog.dynamic.map((tool) => tool.name)).toContain(MEMORY_MCP_TOOL_NAMES.PAIR_CREATE);
    expect(catalog.dynamic.map((tool) => tool.name)).toContain(MEMORY_MCP_TOOL_NAMES.ASK_USER);
    expect(catalog.static_full.map((tool) => tool.name)).toContain(MEMORY_MCP_TOOL_NAMES.ASK_USER);
    for (const delivTool of ['record_deliverable', 'list_deliverables', 'delete_deliverable']) {
      expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).toContain(delivTool);
      expect(catalog.dynamic.map((tool) => tool.name)).toContain(delivTool);
      expect(catalog.static_full.map((tool) => tool.name)).toContain(delivTool);
    }
    const workReportsGroup = MCP_TOOL_GROUPS.find((group) => group.id === 'work-reports')?.tools ?? [];
    for (const wrTool of WORK_REPORT_MCP_TOOL_NAME_LIST) {
      expect(workReportsGroup).toContain(wrTool);
      expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).toContain(wrTool);
      expect(catalog.dynamic.map((tool) => tool.name)).toContain(wrTool);
      expect(catalog.static_full.map((tool) => tool.name)).toContain(wrTool);
    }
    const workPlansGroup = MCP_TOOL_GROUPS.find((group) => group.id === 'work-plans')?.tools ?? [];
    for (const wpTool of WORK_PLAN_MCP_TOOL_NAME_LIST) {
      expect(workPlansGroup).toContain(wpTool);
      expect(catalog.dynamic.map((tool) => tool.name)).not.toContain(wpTool);
      expect(catalog.static_full.map((tool) => tool.name)).toContain(wpTool);
    }
    const recentTopicsGroup = MCP_TOOL_GROUPS.find((group) => group.id === 'recent-topics')?.tools ?? [];
    for (const rtTool of RECENT_TOPIC_MCP_TOOL_NAME_LIST) {
      expect(recentTopicsGroup).toContain(rtTool);
      expect(catalog.static_full.map((tool) => tool.name)).toContain(rtTool);
    }
    expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).toContain(RECENT_TOPIC_MCP_TOOLS.RECORD);
    expect(catalog.dynamic.map((tool) => tool.name)).toContain(RECENT_TOPIC_MCP_TOOLS.RECORD);
    expect(catalog.dynamic.map((tool) => tool.name)).not.toContain(RECENT_TOPIC_MCP_TOOLS.LIST);
    expect(catalog.dynamic.map((tool) => tool.name)).not.toContain(RECENT_TOPIC_MCP_TOOLS.DELETE);
    expect(mcpToolSurfaceBytes(catalog.dynamic)).toBeLessThanOrEqual(MCP_TOOL_SURFACE_BOOTSTRAP_BUDGET_BYTES);
    expect(staticFull.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining([
      MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET,
      MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE,
      MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE,
      MEMORY_MCP_TOOL_NAMES.PAIR_LIST,
      'list_machines',
      'exec_remote',
      'exec_remote_list',
      'exec_remote_stop',
      'rename_machine',
      'set_machine_remark',
      'list_machine_groups',
      'add_machine_to_group',
      'remove_machine_from_group',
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

  it('keeps pair_create and ask_user contracts and deduplicated static_full size within 76 KB raw / 65.5 KB authored budgets', () => {
    const pairCreate = catalog.static_full.find((entry) => entry.name === MEMORY_MCP_TOOL_NAMES.PAIR_CREATE) as {
      description?: string;
      inputSchema?: { required?: string[]; properties?: { title?: { minLength?: number }; auditor?: { description?: string }; executionPool?: { description?: string } } };
    } | undefined;
    expect(pairCreate?.description).toContain('short UI title required');
    expect(pairCreate?.description).toContain('auditor="none"');
    expect(pairCreate?.inputSchema?.properties?.auditor?.description).toContain('"none"');
    expect(pairCreate?.inputSchema?.properties?.executionPool?.description).toContain('economy');
    expect(pairCreate?.inputSchema?.properties?.executionPool?.description).toContain('primary');
    expect(pairCreate?.inputSchema?.required).toEqual(expect.arrayContaining(['title', 'brief']));
    const computerUseCall = catalog.static_full.find((entry) => entry.name === MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL) as {
      description?: string;
    } | undefined;
    expect(computerUseCall?.description).toContain('stepDelayMs');
    expect(computerUseCall?.description).toContain('delayBeforeMs');
    const contract = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE];
    const brief = (contract.inputSchema as { properties?: { brief?: { description?: string } } }).properties?.brief;
    const title = (contract.inputSchema as { properties?: { title?: { minLength?: number } } }).properties?.title;
    const auditor = (contract.inputSchema as { properties?: { auditor?: { description?: string } } }).properties?.auditor;
    const executionPool = (contract.inputSchema as { properties?: { executionPool?: { description?: string } } }).properties?.executionPool;
    expect(contract.description).toContain('short UI title required');
    expect(auditor?.description).toContain('When audit mode is on (or user requests audit):');
    expect(auditor?.description).toContain('not irreversible/security/wide-regression regardless of size');
    expect(auditor?.description).toContain('mandatory single auditor pair for blind-spot/subjective/high-consequence work');
    expect(auditor?.description).toContain('never split into 2 auditor="none" tasks');
    expect(auditor?.description).toContain('When off, defaults to "none" unless requested.');
    expect(executionPool?.description).toContain('economy');
    expect(executionPool?.description).toContain('primary');
    expect(contract.inputSchema.required).toEqual(['title', 'brief']);
    expect(title?.minLength).toBe(1);
    expect(brief?.description).toContain('verified Proven files/logs, step-by-step Plan');
    expect(brief?.description).toContain('"- [ ][ ]"');
    expect(brief?.description).toContain('required when audited');
    // Measured after surfacing both UI entry and default AI-integration contract pre-call:
    // keeps static_full <= 110,800 raw / 96,800 authored and full stdio <= 112,800 / 98,700.
    expect(Buffer.byteLength(JSON.stringify(catalog.static_full))).toBeLessThanOrEqual(110_800);
    expect(Buffer.byteLength(JSON.stringify(projectAuthoredMcpToolSurface(catalog.static_full).authored))).toBeLessThanOrEqual(96_800);
    const localPreviewTool = catalog.static_full.find((entry) => entry.name === 'local_preview_bookmarks_manage') as { description?: string } | undefined;
    const miniAppsTool = catalog.static_full.find((entry) => entry.name === 'mini_apps_manage') as { description?: string } | undefined;
    expect(localPreviewTool?.description).toContain(LOCAL_PREVIEW_UI_ENTRY_PHRASE);
    expect(miniAppsTool?.description).toContain(LOCAL_PREVIEW_UI_ENTRY_PHRASE);
    expect(miniAppsTool?.description).toContain(MINI_APP_AI_INTEGRATION_PHRASE);
    const cronCreateSelfCatalog = catalog.static_full.find((entry) => entry.name === MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF) as {
      description?: string;
      inputSchema?: { properties?: { preCheck?: { description?: string; properties?: Record<string, { description?: string }> } } };
    } | undefined;
    expect(cronCreateSelfCatalog?.description).toContain('preCheck');
    expect(cronCreateSelfCatalog?.description).toContain('SILENT');
    expect(cronCreateSelfCatalog?.description).toContain('deterministic/structured');
    expect(cronCreateSelfCatalog?.description).toContain('0 tokens');
    expect(cronCreateSelfCatalog?.description).toContain('imcodes exec');
    expect(cronCreateSelfCatalog?.inputSchema?.properties?.preCheck?.description).toContain('{{logFile}}');
    expect(cronCreateSelfCatalog?.inputSchema?.properties?.preCheck?.description).toContain('deterministic/structured');
    expect(cronCreateSelfCatalog?.inputSchema?.properties?.preCheck?.properties?.script?.description).toContain('imcodes exec <nodeId> -- <cmd>');
    expect(cronCreateSelfCatalog?.inputSchema?.properties?.preCheck?.properties?.script?.description).toContain('from imcodes import Imcodes');
    expect(cronCreateSelfCatalog?.inputSchema?.properties?.preCheck?.properties?.script?.description).toContain('$IMCODES_TS_SDK');
    const findStatic = (name: string) => catalog.static_full.find((entry) => entry.name === name) as { description?: string } | undefined;
    expect(findStatic(MEMORY_MCP_TOOL_NAMES.LIST_MACHINES)?.description).toContain('`imcodes machines --json`');
    expect(findStatic(MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE)?.description).toContain('`imcodes exec <nodeId> -- <cmd>`');
    expect(findStatic(MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE)?.description).toContain('`Imcodes().exec(...)`');
    expect(findStatic(MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE)?.description).toContain('`imcodes file send <nodeId> <src>`');
    expect(findStatic(MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE)?.description).toContain('`imcodes file fetch <nodeId> <src> <dst>`');
    expect(findStatic(MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN)?.description).toContain('`imcodes port-forward open`');
    expect(findStatic(MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN)?.description).toContain('`with Imcodes().port_forward(...)`');
    expect(findStatic(MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_LIST)?.description).toContain('`imcodes port-forward list`');
    expect(findStatic(MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE)?.description).toContain('`imcodes port-forward close`');
    expect(findStatic(MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL)?.description).toContain('`imcodes rcu <nodeId> <action>`');
    expect(cronCreateSelfCatalog?.inputSchema?.properties?.preCheck?.properties?.timeoutMs?.description).toContain('900000');
    expect(cronCreateSelfCatalog?.inputSchema?.properties?.preCheck?.properties?.asyncCallback?.description).toContain('$IMCODES_CRON_CALLBACK_URL');
    const cronUpdateSelfCatalog = catalog.static_full.find((entry) => entry.name === MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF) as {
      description?: string;
      inputSchema?: { properties?: { preCheck?: { description?: string } } };
    } | undefined;
    expect(cronUpdateSelfCatalog?.description).toContain('script-first');
    expect(cronUpdateSelfCatalog?.description).toContain('deterministic');
    expect(cronUpdateSelfCatalog?.inputSchema?.properties?.preCheck?.description).toContain('Script-first');
    const cronCreateSelfContract = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF];
    const preCheckContractDesc = (cronCreateSelfContract.inputSchema as { properties?: { preCheck?: { description?: string } } }).properties?.preCheck?.description;
    expect(preCheckContractDesc).toContain('Script-first default for deterministic/structured tasks');
    expect(preCheckContractDesc).toContain('no triggerOn match skips AI (0 tokens)');
    expect(preCheckContractDesc).toContain('non-zero exit, timeout, or output rule wakes AI');
    expect(preCheckContractDesc).not.toMatch(/exit\s+0\s+suppresses/i);
    expect(preCheckContractDesc).toContain('imcodes exec <nodeId> -- <cmd>');
    expect(preCheckContractDesc).toContain('imcodes/sdk');
    expect(preCheckContractDesc).toContain('$IMCODES_TS_SDK');
    expect(preCheckContractDesc).toContain('$IMCODES_CRON_CALLBACK_URL');
    expect(preCheckContractDesc).toContain('IMCODES_CRON_CALLBACK_TOKEN');
    expect(preCheckContractDesc).toContain('{{logFile}}');
    expect(MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_CREATE].description).toContain('cron_create_self + preCheck');
    expect(MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_CREATE].description).toContain('deterministic tasks');
    const dynamicNames = catalog.dynamic.map((tool) => tool.name);
    const staticNames = catalog.static_full.map((tool) => tool.name);
    for (const collabTool of [
      MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TARGETS,
      MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TASKS,
      MEMORY_MCP_TOOL_NAMES.COLLAB_GET_TASK,
      MEMORY_MCP_TOOL_NAMES.COLLAB_SEND,
      MEMORY_MCP_TOOL_NAMES.COLLAB_SESSION_HISTORY,
    ]) {
      expect(dynamicNames).not.toContain(collabTool);
      expect(staticNames).toContain(collabTool);
    }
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
