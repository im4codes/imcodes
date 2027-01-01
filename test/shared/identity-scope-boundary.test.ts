import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildTaskPairMarkerContract,
  TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE,
} from '../../shared/task-pair.js';
import {
  MEMORY_MCP_TOOL_CONTRACTS,
  MEMORY_MCP_TOOL_NAMES,
} from '../../shared/memory-mcp-contracts.js';
import {
  SESSION_IDENTITY_SCOPE_PARAM_DESCRIPTION,
  SESSION_IDENTITY_SET_ALL_PARAM_DESCRIPTION,
} from '../../shared/session-identity.js';
import { buildBrainSupervisedWorkDelegationContract } from '../../src/daemon/supervision-prompts.js';
import { buildBrainSystemPrompt } from '../../src/agent/templates/brain-prompt.js';
import catalog from '../../src/daemon/memory-mcp-bootstrap-catalog.json';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;

describe('project vs session identity inheritance boundary', () => {
  it('documents inheritance boundaries and Brain-only role placement in TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE', () => {
    const contract = buildTaskPairMarkerContract();
    expect(contract).toContain(TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE);
    expect(TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE).not.toMatch(/Prefer `project` or `user` scope/);
    expect(TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE).toMatch(/BOTH the main Brain AND EVERY child executor\/auditor sub-session/i);
    expect(TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE).toMatch(/NEVER write Brain-only lead\/owner\/coordinator\/approver roles/i);
    expect(TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE).toMatch(/THIS single window ONLY — NOT inherited by child sub-sessions/i);
    expect(TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE).toContain('总负责人');
    expect(TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE).toMatch(/never `all: true`/i);
    expect(TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE).toContain('`user`/`project`/`session`/`pair`');
    expect(TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE).toContain('Pre-write inheritance check');
  });

  it('aligns supervision prompt projectIdentityGovernance and Brain system prompt with the same boundary', () => {
    const expectedRule =
      'project_inherited_by_brain_and_all_child_sub_sessions_and_peers_repo_wide_rules_only_never_brain_only_lead_owner_roles_session_is_this_single_window_only_not_inherited_by_sub_sessions_use_for_brain_lead_owner_approver_and_per_window_roles_never_pass_all_true_for_brain_only_roles';
    for (const taskPairEngine of ['legacy', 'pairs'] as const) {
      const prompt = buildBrainSupervisedWorkDelegationContract('en', { taskPairEngine });
      expect(prompt).toContain(expectedRule);
      expect(prompt).not.toContain('prefer_project_repo_synced_across_servers');
    }

    const brainPrompt = buildBrainSystemPrompt({
      projectName: 'demo',
      projectDir: '/tmp/demo',
      workers: [],
    });
    expect(brainPrompt).toMatch(/inherited verbatim by BOTH the main Brain AND ALL child workers\/sub-sessions/i);
    expect(brainPrompt).toMatch(/NEVER write Brain-only lead\/owner\/coordinator\/approver roles into `project`/i);
    expect(brainPrompt).toMatch(/applies ONLY to that single window and is NOT inherited by child sub-sessions/i);
    expect(brainPrompt).toMatch(/never `all: true`/i);
    expect(brainPrompt).toMatch(/\*\*No append\*\*/i);
    expect(brainPrompt).toMatch(/deduplicate, drop superseded\/conflicting old rules/i);
    expect(brainPrompt).toMatch(/skip redundant `session_identity_get` only for a clearly visible target/i);
    expect(brainPrompt).toMatch(/localOverride.*hides the synced profile/i);
    expect(brainPrompt).toMatch(/call `session_identity_get` once first when editing the hidden synced `project` profile/i);
    expect(brainPrompt).not.toMatch(/append\s*[:=]\s*true/i);
  });

  it('propagates the shared scope/all descriptions to both contracts and the static_full wire catalog', () => {
    const contract = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET];
    const contractProps = contract.inputSchema.properties as Record<string, { description?: string }>;
    expect(contractProps.identityScope?.description).toBe(SESSION_IDENTITY_SCOPE_PARAM_DESCRIPTION);
    expect(contractProps.all?.description).toBe(SESSION_IDENTITY_SET_ALL_PARAM_DESCRIPTION);
    expect(contractProps.append).toBeUndefined();
    for (const desc of [
      contract.description,
      (catalog.static_full.find((entry) => entry.name === MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET) as { description?: string } | undefined)?.description ?? '',
    ]) {
      expect(desc).toMatch(/overwrite/i);
      expect(desc).toMatch(/no append/i);
      expect(desc).toMatch(/dedup/i);
      expect(desc).toMatch(/conflict/i);
      expect(desc).toMatch(/without over-compressing or losing core meaning/i);
      expect(desc).not.toMatch(/compact/i);
      expect(desc).toMatch(/get once if hidden\/localOverride/i);
    }
    expect(SESSION_IDENTITY_SCOPE_PARAM_DESCRIPTION).toContain('Brain+ALL sub-sessions+peers');
    expect(SESSION_IDENTITY_SCOPE_PARAM_DESCRIPTION).toContain('this window only');
    expect(SESSION_IDENTITY_SCOPE_PARAM_DESCRIPTION).toContain('not inherited');
    expect(SESSION_IDENTITY_SET_ALL_PARAM_DESCRIPTION).toContain('omit/false->window only');

    const wireTool = catalog.static_full.find(
      (entry) => entry.name === MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET,
    ) as { inputSchema?: { properties?: Record<string, { description?: string }> } } | undefined;
    expect(wireTool?.inputSchema?.properties?.identityScope?.description).toBe(SESSION_IDENTITY_SCOPE_PARAM_DESCRIPTION);
    expect(wireTool?.inputSchema?.properties?.all?.description).toBe(SESSION_IDENTITY_SET_ALL_PARAM_DESCRIPTION);
    expect(wireTool?.inputSchema?.properties?.append).toBeUndefined();
  });

  it('keeps identityHelp_project and identityHelp_session localized with inheritance warnings across all 7 locales', () => {
    const baseKeys = Object.keys(
      (JSON.parse(readFileSync(resolve(REPO_ROOT, 'web/src/i18n/locales/en.json'), 'utf8')) as { session: Record<string, string> }).session,
    ).sort();

    for (const locale of LOCALES) {
      const parsed = JSON.parse(
        readFileSync(resolve(REPO_ROOT, `web/src/i18n/locales/${locale}.json`), 'utf8'),
      ) as { session: Record<string, string> };
      expect(Object.keys(parsed.session).sort(), `${locale} session key parity`).toEqual(baseKeys);
      const proj = parsed.session.identityHelp_project ?? '';
      const sess = parsed.session.identityHelp_session ?? '';
      expect(proj.length, `${locale}.identityHelp_project`).toBeGreaterThan(20);
      expect(sess.length, `${locale}.identityHelp_session`).toBeGreaterThan(20);
    }

    const loadSession = (locale: string) => (
      JSON.parse(readFileSync(resolve(REPO_ROOT, `web/src/i18n/locales/${locale}.json`), 'utf8')) as { session: Record<string, string> }
    ).session;
    expect(loadSession('en').identityHelp_project).toMatch(/all child sub-sessions/i);
    expect(loadSession('en').identityHelp_session).toMatch(/NOT inherited by child sub-sessions/i);
    expect(loadSession('zh-CN').identityHelp_project).toContain('全部子会话都会继承');
    expect(loadSession('zh-CN').identityHelp_session).toContain('不会被子会话继承');
    expect(loadSession('zh-TW').identityHelp_project).toContain('全部子會話都會繼承');
    expect(loadSession('zh-TW').identityHelp_session).toContain('不會被子會話繼承');
    expect(loadSession('es').identityHelp_project).toMatch(/todas las subsesiones hijas/i);
    expect(loadSession('es').identityHelp_session).toMatch(/NO lo heredan las subsesiones hijas/i);
    expect(loadSession('ru').identityHelp_project).toMatch(/всем дочерним подсессиям/i);
    expect(loadSession('ru').identityHelp_session).toMatch(/НЕ наследуется дочерними подсессиями/i);
    expect(loadSession('ja').identityHelp_project).toContain('全子サブセッション');
    expect(loadSession('ja').identityHelp_session).toContain('子サブセッションには継承されません');
    expect(loadSession('ko').identityHelp_project).toContain('모든 하위 서브세션');
    expect(loadSession('ko').identityHelp_session).toContain('하위 서브세션에는 상속되지 않습니다');
  });
});
