import { describe, expect, it } from 'vitest';
import { TRANSPORT_SESSION_AGENT_TYPES } from '../../shared/agent-types.js';
import {
  CRON_JOB_NAME_FIELD_DESC,
  CRON_JOB_NAME_LANGUAGE_RULE,
  CRON_SCRIPT_FIRST_SYSTEM_GUIDANCE,
} from '../../shared/cron-types.js';
import {
  MEMORY_MCP_TOOL_CONTRACTS,
  MEMORY_MCP_TOOL_NAMES,
} from '../../shared/memory-mcp-contracts.js';
import { buildOpenSpecTaskDeliveryPrompt } from '../../shared/openspec-auto-deliver.js';
import {
  TASK_PAIR_MULTI_PHASE_CRON_RULE,
  buildTaskPairMarkerContract,
} from '../../shared/task-pair.js';
import { buildTransportImcodesIdentityPrompt } from '../../shared/transport-runtime-prompts.js';
import { buildProviderContextPayload } from '../../src/agent/transport-runtime-assembly.js';
import type { TransportProvider } from '../../src/agent/transport-provider.js';

function makeProvider(providerId: string): TransportProvider {
  return {
    id: providerId,
    displayName: providerId,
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
      contextInjection: 'full-normalized-context-injection',
    },
    initialize: async () => { throw new Error('unused'); },
    createSession: async () => '',
    send: async () => {},
    endSession: async () => {},
    listModels: async () => [],
  } as unknown as TransportProvider;
}

describe('scheduled task naming-language system contract', () => {
  it('defines CRON_JOB_NAME_LANGUAGE_RULE covering all cron create/update tools and forbidding English slugs for non-English UI', () => {
    expect(CRON_JOB_NAME_LANGUAGE_RULE).toContain('cron_create');
    expect(CRON_JOB_NAME_LANGUAGE_RULE).toContain('cron_create_self');
    expect(CRON_JOB_NAME_LANGUAGE_RULE).toContain('cron_update');
    expect(CRON_JOB_NAME_LANGUAGE_RULE).toContain('cron_update_self');
    expect(CRON_JOB_NAME_LANGUAGE_RULE).toContain('User UI language');
    expect(CRON_JOB_NAME_LANGUAGE_RULE).toContain('human-readable');
    expect(CRON_JOB_NAME_LANGUAGE_RULE).toMatch(/Never use English kebab-case or snake_case slugs/);
    expect(CRON_SCRIPT_FIRST_SYSTEM_GUIDANCE.length).toBeGreaterThanOrEqual(700);
    expect(CRON_SCRIPT_FIRST_SYSTEM_GUIDANCE.length).toBeLessThanOrEqual(1180);
  });

  it('injects CRON_JOB_NAME_LANGUAGE_RULE into sessionSystemText right after script-first guidance across all providers, roles, modes, and engines, and suppresses it on raw slash controls', () => {
    for (const providerId of TRANSPORT_SESSION_AGENT_TYPES) {
      const payload = buildProviderContextPayload(makeProvider(providerId), {
        userMessage: 'create a check',
      });
      expect(payload.sessionSystemText, providerId).toContain(CRON_JOB_NAME_LANGUAGE_RULE);
      expect(payload.turnSystemText ?? '', providerId).not.toContain(CRON_JOB_NAME_LANGUAGE_RULE);
      expect(payload.assembledMessage, providerId).not.toContain(CRON_JOB_NAME_LANGUAGE_RULE);
      expect(payload.sessionSystemText!.indexOf(CRON_JOB_NAME_LANGUAGE_RULE), providerId)
        .toBeGreaterThan(payload.sessionSystemText!.indexOf(CRON_SCRIPT_FIRST_SYSTEM_GUIDANCE));
    }

    for (const variant of [
      { role: 'brain' as const, nonDeveloperMode: false, taskPairEngine: 'pairs' as const },
      { role: 'brain' as const, nonDeveloperMode: true, taskPairEngine: 'pairs' as const },
      { role: 'w1' as const, nonDeveloperMode: false, taskPairEngine: 'pairs' as const },
      { role: 'w1' as const, nonDeveloperMode: true, taskPairEngine: 'off' as const },
    ]) {
      const payload = buildProviderContextPayload(makeProvider('agy-sdk'), {
        userMessage: 'schedule job',
        nonDeveloperMode: variant.nonDeveloperMode,
        taskPairEngine: variant.taskPairEngine,
        uiLocale: 'zh-CN',
        sessionIdentity: {
          sessionName: `deck_proj_${variant.role}`,
          role: variant.role,
          label: variant.role,
        },
      });
      expect(payload.sessionSystemText).toContain(CRON_JOB_NAME_LANGUAGE_RULE);
      expect(payload.sessionSystemText).toContain('- User UI language: zh-CN');
    }

    const suppressed = buildProviderContextPayload(makeProvider('agy-sdk'), {
      userMessage: '/compact',
      suppressMcpMemorySearchGuidance: true,
      suppressAgentProgressGuidance: true,
      suppressFilePathReportingGuidance: true,
      uiLocale: 'zh-CN',
    });
    expect(suppressed.systemText).not.toContain(CRON_JOB_NAME_LANGUAGE_RULE);
  });

  it('normalizes valid uiLocale in buildTransportImcodesIdentityPrompt and stays byte-identical when omitted or invalid', () => {
    const baseline = buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain');
    expect(baseline).not.toContain('User UI language');

    for (const invalid of [
      undefined,
      null,
      '',
      '   ',
      'fr',
      'de-DE',
      'klingon',
      'en-@@@',
      'zh-not a locale',
      'zh-not-a-locale',
      'ja-\nINVALID',
      'en\n',
      'zh-TW\r',
      'en\t',
      'en-1901-1901',
      'zh-12',
      'en--US',
    ]) {
      expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', invalid)).toBe(baseline);
    }

    expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', 'zh-CN'))
      .toContain('- User UI language: zh-CN (use this language for user-facing task titles and scheduled task names)');
    expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', 'zh-Hans-CN'))
      .toContain('- User UI language: zh-CN ');
    expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', 'zh_CN'))
      .toContain('- User UI language: zh-CN ');
    expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', 'zh-Hant-HK'))
      .toContain('- User UI language: zh-TW ');
    expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', 'zh-Hant-HK-u-nu-hanidec'))
      .toContain('- User UI language: zh-TW ');
    expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', 'zh-CN-t-zh-hant'))
      .toContain('- User UI language: zh-CN ');
    expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', 'zh-CN-u-rg-twzzzz'))
      .toContain('- User UI language: zh-CN ');
    expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', 'es-419'))
      .toContain('- User UI language: es ');
    expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', 'ja'))
      .toContain('- User UI language: ja ');
    expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', 'ja-JP-u-ca-japanese'))
      .toContain('- User UI language: ja ');
    expect(buildTransportImcodesIdentityPrompt('deck_app_brain', 'App', 'brain', 'en'))
      .toContain('- User UI language: en ');
  });

  it('reinforces UI-language naming in task_pair_markers_v1, OpenSpec auto-deliver, and all 4 cron MCP tool name schemas', () => {
    expect(TASK_PAIR_MULTI_PHASE_CRON_RULE).toContain("owner's UI language");
    expect(TASK_PAIR_MULTI_PHASE_CRON_RULE).toContain('never an English slug');
    expect(buildTaskPairMarkerContract()).toContain(TASK_PAIR_MULTI_PHASE_CRON_RULE);

    const zhOpenSpec = buildOpenSpecTaskDeliveryPrompt({
      changeName: 'demo-change',
      autoCommitPush: false,
      locale: 'zh-CN',
    });
    const enOpenSpec = buildOpenSpecTaskDeliveryPrompt({
      changeName: 'demo-change',
      autoCommitPush: false,
      locale: 'en',
    });
    expect(zhOpenSpec).toContain('用户当前界面语言');
    expect(enOpenSpec).toContain("user's UI language");

    for (const toolName of [
      MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF,
      MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF,
      MEMORY_MCP_TOOL_NAMES.CRON_CREATE,
      MEMORY_MCP_TOOL_NAMES.CRON_UPDATE,
    ]) {
      const nameProp = (
        MEMORY_MCP_TOOL_CONTRACTS[toolName].inputSchema as {
          properties?: { name?: { description?: string } };
        }
      ).properties?.name;
      expect(nameProp?.description, toolName).toBe(CRON_JOB_NAME_FIELD_DESC);
      expect(nameProp?.description, toolName).toContain("user's UI language");
    }
  });
});
