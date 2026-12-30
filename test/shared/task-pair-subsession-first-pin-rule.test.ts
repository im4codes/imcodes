/**
 * Owner requirements:
 * 1. "还有 我让AI配流水线 他经常就直接建立主会话了, 这个不可取, 优先子会话 除非完全不相关,并且需要配合子会话做复杂任务的的才去做新的主会话"
 * 2. "子会话pin了之后就脱离pair派任务了 这个AI要知道"
 */
import { describe, expect, it } from 'vitest';
import {
  TASK_PAIR_SESSION_ISOLATION_AND_POOL_RULE,
  TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE,
  buildTaskPairMarkerContract,
} from '../../shared/task-pair.js';
import {
  MEMORY_MCP_TOOL_CONTRACTS,
  MEMORY_MCP_TOOL_NAMES,
} from '../../shared/memory-mcp-contracts.js';
import catalog from '../../src/daemon/memory-mcp-bootstrap-catalog.json';
import { buildProviderContextPayload } from '../../src/agent/transport-runtime-assembly.js';

const mockProvider = {
  id: 'mock',
  displayName: 'Mock',
  connectionMode: 'sdk',
  sessionOwnership: 'managed',
  capabilities: {
    streaming: true,
    reasoning: false,
    toolCalling: true,
    imageInput: false,
    fileInput: false,
    maxContextTokens: 128000,
    compact: { supported: false },
  },
  initialize: async () => { throw new Error('unused'); },
  createSession: async () => '',
  send: async () => {},
  endSession: async () => {},
  listModels: async () => [],
} as never;

describe('sub-session first and pin exclusion contract rule', () => {
  it('states sub-session first and pin exclusion clearly', () => {
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('prefer sub-sessions');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('session_create');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('completely unrelated');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('sub-sessions for complex tasks');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('session_pin(target, pinned=true)');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('📌');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('removes it from automatic Task Pair / execution-pool dispatch');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('send_im_message');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('send_message');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('session_pin(target, pinned=false)');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('kind="sub"');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('session_identity_set');
    expect(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE).toContain('human approval');
  });

  it('is included in both developer and non-developer task_pair_markers_v1 contracts', () => {
    for (const nonDeveloperMode of [false, true]) {
      const contract = buildTaskPairMarkerContract({ nonDeveloperMode });
      expect(contract).toContain(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE);
      expect(contract.indexOf(TASK_PAIR_SESSION_ISOLATION_AND_POOL_RULE))
        .toBeLessThan(contract.indexOf(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE));
    }
  });

  it('reaches transport Brain payloads in both developer and non-developer modes only on pairs engine', () => {
    for (const nonDeveloperMode of [false, true]) {
      const payload = buildProviderContextPayload(mockProvider, {
        userMessage: 'set up a pipeline',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled: true,
        brainContractRegistered: false,
        taskPairEngine: 'pairs',
        nonDeveloperMode,
      });
      expect(payload.sessionSystemText).toContain(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE);
    }

    for (const engine of ['off', 'legacy'] as const) {
      const inert = buildProviderContextPayload(mockProvider, {
        userMessage: 'set up a pipeline',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled: true,
        brainContractRegistered: false,
        taskPairEngine: engine,
      });
      expect(inert.sessionSystemText ?? '').not.toContain(TASK_PAIR_SUBSESSION_FIRST_AND_PIN_RULE);
    }
  });

  it('documents sub-session first, kind="sub" identity, and external auth constraint in session_create MCP contract and static catalog', () => {
    const contract = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SESSION_CREATE];
    expect(contract.description).toContain('Prefer sub-sessions');
    expect(contract.description).toContain('session_pin');
    expect(contract.description).toContain('completely unrelated');
    expect(contract.description).toContain('sub-sessions for complex work');
    expect(contract.description).toContain('kind="sub"');
    expect(contract.description).toContain('session identity');
    expect(contract.inputSchema.required ?? []).toEqual([]);
    expect(contract.inputSchema.properties).toHaveProperty('kind');
    expect(contract.inputSchema.properties).toHaveProperty('pin');
    expect(contract.inputSchema.properties).toHaveProperty('identity');

    const catalogEntry = catalog.static_full.find(
      (entry) => entry.name === MEMORY_MCP_TOOL_NAMES.SESSION_CREATE,
    ) as { description?: string; inputSchema?: { required?: string[]; properties?: Record<string, unknown> } } | undefined;
    expect(catalogEntry?.description).toBe(contract.description);
    expect(catalogEntry?.inputSchema?.required ?? []).toEqual([]);
    expect(catalogEntry?.inputSchema?.properties).toHaveProperty('kind');
    expect(catalogEntry?.inputSchema?.properties).toHaveProperty('pin');
    expect(catalogEntry?.inputSchema?.properties).toHaveProperty('identity');
  });
});
