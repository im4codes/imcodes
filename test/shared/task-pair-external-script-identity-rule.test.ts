/**
 * Owner rule: external integration scripts (webhook, bot, bridge, cron, `imcodes send`)
 * should place static handling rules/formats/SOPs once in session/project/user identity
 * instead of repeating them on every pushed message (avoids token waste and prefix cache busting).
 */
import { describe, expect, it } from 'vitest';
import {
  TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE,
  TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE,
  buildTaskPairMarkerContract,
} from '../../shared/task-pair.js';
import { buildProviderContextPayload } from '../../src/agent/transport-runtime-assembly.js';
import { buildBrainSupervisedWorkDelegationContract } from '../../src/daemon/supervision-prompts.js';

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

describe('external integration script identity rule', () => {
  it('defines concise, explicit placement and no-repeat-per-message constraints', () => {
    expect(TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE).toContain('webhook');
    expect(TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE).toContain('imcodes send');
    expect(TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE).toContain('`session` / `project` / `user` identity');
    expect(TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE).toContain('without `all: true`');
    expect(TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE).toContain('dynamic event/data payload');
    expect(TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE).toContain('NEVER repeat static rules');
    expect(TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE).toContain('prompt prefix cache');
    expect(TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE.length).toBeLessThan(650);
  });

  it('is unconditionally included in both developer and non-developer task_pair_markers_v1 contracts right after identity guidance', () => {
    for (const nonDeveloperMode of [false, true]) {
      const contract = buildTaskPairMarkerContract({ nonDeveloperMode });
      expect(contract).toContain(TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE);
      expect(contract.indexOf(TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE))
        .toBeLessThan(contract.indexOf(TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE));
    }
  });

  it('reaches transport Brain payloads on pairs engine in both modes and stays aligned with projectIdentityGovernance', () => {
    for (const nonDeveloperMode of [false, true]) {
      const payload = buildProviderContextPayload(mockProvider, {
        userMessage: 'write a webhook script',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled: true,
        brainContractRegistered: false,
        taskPairEngine: 'pairs',
        nonDeveloperMode,
      });
      expect(payload.sessionSystemText).toContain(TASK_PAIR_EXTERNAL_SCRIPT_IDENTITY_RULE);
    }

    const parsed = JSON.parse(
      buildBrainSupervisedWorkDelegationContract(undefined, { taskPairEngine: 'pairs' }),
    ) as { projectIdentityGovernance: Record<string, unknown> };
    const placement = String(parsed.projectIdentityGovernance.externalScriptRulePlacement);
    expect(placement).toContain('session_project_or_user_identity');
    expect(placement).toContain('without_all_true');
    expect(placement).toContain('dynamic_payload_per_message');
    expect(placement).toContain('never_repeat_static_rules');
  });
});
