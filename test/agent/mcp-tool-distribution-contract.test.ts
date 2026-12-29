import { describe, expect, it } from 'vitest';
import {
  PROCESS_SESSION_AGENT_TYPES,
  SESSION_AGENT_TYPES,
  TRANSPORT_SESSION_AGENT_TYPES,
  CLAUDE_CODE_CLI_SDK_AGENT_TYPE,
} from '../../shared/agent-types.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import {
  MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS,
  MCP_TOOL_DISTRIBUTION_CONTRACT_VERSION,
  MCP_TOOL_RUNTIME_BOUNDARIES,
  MEMORY_MCP_SERVER_INSTRUCTIONS,
  getMcpToolDistributionContract,
} from '../../shared/mcp-tool-distribution.js';
import {
  getDefaultMcpServers,
  IMCODES_MEMORY_MCP_LAUNCH_ARGS,
  IMCODES_MEMORY_MCP_LAUNCH_COMMAND,
} from '../../src/agent/providers/getDefaultMcpServers.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../shared/memory-mcp-server-name.js';
import {
  AGENT_SKILL_FILE_NAME,
  AGENT_SKILLS_DIRECTORY_DISPLAY,
  BUILTIN_SKILL_NAMES,
} from '../../shared/agent-skills.js';
import { formatCloudDocQuoteBadge } from '../../web/src/cloud-docs-reference.js';

describe('shared MCP tool distribution contract', () => {
  it('classifies every runtime without making provider activity an activation gate', () => {
    const contracts = SESSION_AGENT_TYPES.map(getMcpToolDistributionContract);
    expect(MCP_TOOL_DISTRIBUTION_CONTRACT_VERSION).toBe(1);
    expect(contracts.map(({ agentType }) => agentType)).toEqual([...SESSION_AGENT_TYPES]);
    expect(Object.keys(MCP_TOOL_RUNTIME_BOUNDARIES).sort()).toEqual([...SESSION_AGENT_TYPES].sort());
    expect(contracts.every((contract) => (
      contract.backendToolsAlreadyActive
      && contract.boundedPublication
      && contract.directCallRequiresPublishedSchema
    ))).toBe(true);

    const notApplicable = contracts
      .filter(({ delivery }) => delivery === 'not_applicable')
      .map(({ agentType }) => agentType)
      .sort();
    // OpenClaw uses its gateway-native tools, while raw shell/script sessions
    // have no MCP host. Every other IM.codes runtime either mounts managed MCP
    // or can consume the same server through its external CLI configuration.
    expect(notApplicable).toEqual(['openclaw', 'script', 'shell']);
    expect(getMcpToolDistributionContract('openclaw')).toMatchObject({
      boundary: 'gateway_native', managedMcp: false, exactFallback: false,
    });
    expect(contracts.filter(({ delivery }) => delivery !== 'not_applicable').every((contract) => (
      contract.exactFallback && contract.reconnectColdHydration
    ))).toBe(true);
  });

  it('uses the shared live-catalog adapter only where the host exposes mutation and the same exact fallback everywhere else', () => {
    expect(getMcpToolDistributionContract('pi')).toMatchObject({
      delivery: 'shared_catalog_with_exact_fallback',
      managedMcp: true,
    });
    expect(getMcpToolDistributionContract(AGY_SDK_PROVIDER_ID)).toMatchObject({
      delivery: 'external_config_with_exact_fallback',
      boundary: 'external_mcp_config',
      managedMcp: false,
      exactFallback: true,
    });
    expect(getMcpToolDistributionContract(CLAUDE_CODE_CLI_SDK_AGENT_TYPE)).toMatchObject({
      delivery: 'external_config_with_exact_fallback',
      boundary: 'external_mcp_config',
      managedMcp: false,
      exactFallback: true,
    });
    for (const agentType of TRANSPORT_SESSION_AGENT_TYPES) {
      if (agentType === 'pi' || agentType === 'openclaw' || agentType === AGY_SDK_PROVIDER_ID || agentType === CLAUDE_CODE_CLI_SDK_AGENT_TYPE) continue;
      expect(getMcpToolDistributionContract(agentType)).toMatchObject({
        delivery: 'host_refresh_with_exact_fallback',
        managedMcp: true,
        exactFallback: true,
      });
    }
    for (const agentType of PROCESS_SESSION_AGENT_TYPES) {
      if (agentType === 'shell' || agentType === 'script') continue;
      expect(getMcpToolDistributionContract(agentType)).toMatchObject({
        delivery: 'external_config_with_exact_fallback',
        managedMcp: false,
        exactFallback: true,
      });
    }
  });

  it('routes all managed adapters to the same bounded daemon MCP and persists the same-turn fallback guidance', () => {
    for (const { agentType, managedMcp } of SESSION_AGENT_TYPES.map(getMcpToolDistributionContract)) {
      if (!managedMcp) continue;
      const server = getDefaultMcpServers({
        sessionKey: `route-${agentType}`,
        sessionName: `deck_sub_${agentType}`,
        projectName: 'contract',
        providerId: agentType,
        cwd: '/tmp/contract',
      })[IMCODES_MEMORY_MCP_SERVER_NAME];
      expect(server, agentType).toMatchObject({
        type: 'stdio',
        command: IMCODES_MEMORY_MCP_LAUNCH_COMMAND,
        args: [...IMCODES_MEMORY_MCP_LAUNCH_ARGS],
      });
    }
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('already backend-active');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('complete paginated tools/list');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('current model turn');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('fallbackCall { name, arguments }');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('search the exact alias ocu');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('Cloud Docs');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('云文档');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('cloud doc');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('group:cloud-docs');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('cloud_docs');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('imcodes cloud-docs');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('ONLYOFFICE');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('every exact tool result includes its registered inputSchema');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('computer_use_docs or computer_use_call');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('never infer unavailability from the initial callable list');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('wildcard/prefix fallback');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('full long-tail publication must fail closed');
    const canonicalPattern = formatCloudDocQuoteBadge({ kind: 'cloud_doc', name: '<name>', docId: '<docId>' });
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain(canonicalPattern);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('id=<docId>');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toMatch(/every turn|turn 1|turn 2/i);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toMatch(/rename/i);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toMatch(/every mention/i);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('bare filename');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('call_mcp_tool');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('<appDataDir>/mcp/<serverName>/<toolName>.json');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('toolSummary');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('do not call nonexistent mcp_tool_search or mcp_<server>_* names');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toMatch(/outer wrapper keys.*follow the host wrapper schema.*target schema file governs only the inner Arguments object/i);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toMatch(/not inject host UI wrapper fields like toolSummary into target Arguments/i);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toMatch(/For OCU.*when mcp_tool_search is present, search the exact alias ocu.*in lazy call_mcp_tool mode without mcp_tool_search/i);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toMatch(/For Cloud Docs.*when mcp_tool_search is present, search "cloud doc".*in lazy call_mcp_tool mode without mcp_tool_search/i);
    expect(MEMORY_MCP_SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(240);
    expect(MEMORY_MCP_SERVER_INSTRUCTIONS).toContain(canonicalPattern);
    expect(MEMORY_MCP_SERVER_INSTRUCTIONS).toContain('EVERY turn and EVERY mention');
  });

  it('indexes core built-in host and browser skills concisely in MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS', () => {
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain(BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain(BUILTIN_SKILL_NAMES.EGO_BROWSER);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain(BUILTIN_SKILL_NAMES.IMCODES_GUIDE);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('imcodes guide');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain(AGENT_SKILLS_DIRECTORY_DISPLAY);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain(AGENT_SKILL_FILE_NAME);
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('xcodebuild/xcrun');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('playwright-cli/agent-browser/ego-browser');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toContain('exec_remote vs shell_session1');
    expect(MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS).toMatch(/read .*remote-host-tools.*on demand/i);
  });
});
