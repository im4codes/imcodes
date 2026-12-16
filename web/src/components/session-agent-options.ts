import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE, type SessionAgentType } from '@shared/agent-types.js';
import { CUSTOM_PROVIDER_SDK_AGENT_TYPES } from '@shared/cc-presets.js';
import { CODEBUDDY_PROVIDER_IDS } from '@shared/codebuddy.js';
import { DOUBAO_CLI_PROVIDER_ID } from '@shared/doubao-cli.js';
import { HERMES_AGENT_PROVIDER_ID } from '@shared/hermes-agent.js';
import { TRAE_CLI_PROVIDER_ID } from '@shared/trae-cli.js';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';

export const DEFAULT_CUSTOM_PROVIDER_SDK = 'codex-sdk' as const;

export type SessionAgentGroupId = 'transport' | 'process';
export type SessionAgentSurface = 'new-session' | 'sub-session';

export interface SessionAgentChoice {
  id: SessionAgentType;
  icon: string;
  fallbackLabel: string;
  labelKey?: string;
  group: SessionAgentGroupId;
  surfaces: SessionAgentSurface[];
  /**
   * True to hide this choice's card from the picker grid without removing
   * it from the data model — the data stays intact (existing
   * `agentType === 'qwen'` sessions, presets, and their tests keep working
   * unmodified) while a new session/sub-session can no longer pick it.
   * Consumers must render hidden choices with `display: none` (not simply
   * omit them from the mapped array), so the card is invisible and
   * unreachable to real users/assistive tech while remaining a real DOM
   * node for any test still querying it directly by `data-agent-type`.
   */
  hidden?: boolean;
}

export const SESSION_AGENT_GROUP_LABEL_KEYS: Record<SessionAgentGroupId, string> = {
  transport: 'session.agentGroup.transport_sdk',
  process: 'session.agentGroup.cli_process',
};

const SESSION_AGENT_CHOICES: SessionAgentChoice[] = [
  {
    id: AGY_SDK_PROVIDER_ID,
    icon: '◈',
    fallbackLabel: 'Antigravity',
    labelKey: 'session.agentType.agy_sdk',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'codex-sdk',
    icon: '📦',
    fallbackLabel: 'Codex SDK',
    labelKey: 'session.agentType.codex_sdk',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'claude-code-sdk',
    icon: '⚡',
    fallbackLabel: 'Claude Code SDK',
    labelKey: 'session.agentType.claude_code_sdk',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: CLAUDE_CODE_CLI_SDK_AGENT_TYPE,
    icon: '⚡',
    fallbackLabel: 'CC CLI SDK',
    labelKey: 'session.agentType.cc_cli_sdk',
    hidden: true,
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'qoder-sdk',
    icon: 'Q',
    fallbackLabel: 'Qoder SDK',
    labelKey: 'session.agentType.qoder_sdk',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'copilot-sdk',
    icon: '🐙',
    fallbackLabel: 'Copilot',
    labelKey: 'session.agentType.copilot_sdk',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'cursor-headless',
    icon: '⌘',
    fallbackLabel: 'Cursor',
    labelKey: 'session.agentType.cursor_headless',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'opencode-sdk',
    icon: '🔆',
    fallbackLabel: 'OpenCode SDK',
    labelKey: 'session.agentType.opencode_sdk',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'grok-sdk',
    icon: '𝕏',
    fallbackLabel: 'Grok Build',
    labelKey: 'session.agentType.grok_sdk',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'kimi-sdk',
    icon: '月',
    fallbackLabel: 'Kimi Code',
    labelKey: 'session.agentType.kimi_sdk',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'muse-code-sdk',
    icon: 'M',
    fallbackLabel: 'Muse Code',
    labelKey: 'session.agentType.muse_code_sdk',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: HERMES_AGENT_PROVIDER_ID,
    icon: 'H',
    fallbackLabel: 'Hermes Agent',
    labelKey: 'session.agentType.hermes_agent',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'deepseek-harness',
    icon: '🐳',
    fallbackLabel: 'DeepSeek Harness',
    labelKey: 'session.agentType.deepseek_harness',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'pi',
    icon: 'π',
    fallbackLabel: 'Pi',
    labelKey: 'session.agentType.pi',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: CODEBUDDY_PROVIDER_IDS.CHINA,
    icon: '云',
    fallbackLabel: 'CodeBuddy 中国版',
    labelKey: 'session.agentType.codebuddy_china',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: CODEBUDDY_PROVIDER_IDS.INTERNATIONAL,
    icon: 'CB',
    fallbackLabel: 'CodeBuddy International',
    labelKey: 'session.agentType.codebuddy_international',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: TRAE_CLI_PROVIDER_ID,
    icon: 'Tr',
    fallbackLabel: 'TRAE CLI',
    labelKey: 'session.agentType.trae_cli',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: DOUBAO_CLI_PROVIDER_ID,
    icon: 'Db',
    fallbackLabel: 'Doubao CLI',
    labelKey: 'session.agentType.doubao_cli',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'qwen',
    icon: '千',
    fallbackLabel: 'Qwen Code',
    labelKey: 'session.agentType.qwen',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
    hidden: true,
  },
  {
    id: 'openclaw',
    icon: '🦞',
    fallbackLabel: 'OpenClaw',
    labelKey: 'session.agentType.openclaw',
    group: 'transport',
    surfaces: ['new-session', 'sub-session'],
  },
  {
    id: 'claude-code',
    icon: '⚡',
    fallbackLabel: 'Claude Code',
    labelKey: 'session.agentType.claude_code_cli',
    group: 'process',
    surfaces: ['new-session', 'sub-session'],
    hidden: true,
  },
  {
    id: 'codex',
    icon: '📦',
    fallbackLabel: 'Codex',
    labelKey: 'session.agentType.codex_cli',
    group: 'process',
    surfaces: ['new-session', 'sub-session'],
    hidden: true,
  },
  {
    id: 'opencode',
    icon: '🔆',
    fallbackLabel: 'OpenCode',
    group: 'process',
    surfaces: ['new-session', 'sub-session'],
    hidden: true,
  },
  {
    id: 'shell',
    icon: '🐚',
    fallbackLabel: 'Shell',
    group: 'process',
    surfaces: ['sub-session'],
  },
  {
    id: 'script',
    icon: '🔄',
    fallbackLabel: 'Script',
    group: 'process',
    surfaces: ['sub-session'],
  },
];

export function getSessionAgentGroups(surface: SessionAgentSurface): Array<{ id: SessionAgentGroupId; items: SessionAgentChoice[] }> {
  return [
    {
      id: 'transport',
      items: SESSION_AGENT_CHOICES.filter((choice) => choice.group === 'transport' && choice.surfaces.includes(surface)),
    },
    {
      id: 'process',
      items: SESSION_AGENT_CHOICES.filter((choice) => choice.group === 'process' && choice.surfaces.includes(surface)),
    },
  ];
}

export function getSessionAgentLabel(
  t: (key: string, params?: Record<string, unknown>) => string,
  choice: SessionAgentChoice,
): string {
  return choice.labelKey ? t(choice.labelKey) : choice.fallbackLabel;
}

export function getSessionAgentLabelById(
  t: (key: string, params?: Record<string, unknown>) => string,
  agentId: string,
): string {
  const match = SESSION_AGENT_CHOICES.find((choice) => choice.id === agentId);
  return match ? getSessionAgentLabel(t, match) : agentId;
}

/** Frontend selection policy only; historical types and backend parsing stay intact. */
export function isSessionAgentTypeSelectable(agentType: string): boolean {
  return agentType !== CLAUDE_CODE_CLI_SDK_AGENT_TYPE && agentType !== 'gemini' && agentType !== 'gemini-sdk';
}

/**
 * Whether an agent choice must remain hidden on the given surface.
 * Hidden CLI process runners (`claude-code`, `codex`, `opencode`) are never
 * restored by allow-lists, while non-CLI hidden entries (e.g. `qwen` inside
 * supervision pool pickers) can still be opted in explicitly via `allowedAgentTypeSet`.
 */
export function isSessionAgentChoiceHidden(
  choice: SessionAgentChoice,
  allowedAgentTypeSet?: ReadonlySet<string> | null,
): boolean {
  if (!choice.hidden) return false;
  if (!isSessionAgentTypeSelectable(choice.id)) return true;
  if (choice.group === 'process') return true;
  return !allowedAgentTypeSet?.has(choice.id);
}

export function isSessionAgentChoiceNonInteractive(choice: SessionAgentChoice): boolean {
  return !isSessionAgentTypeSelectable(choice.id) || Boolean(choice.hidden && choice.group === 'process');
}

export function isSessionAgentTypeHiddenProcess(agentType: string): boolean {
  return SESSION_AGENT_CHOICES.some(
    (choice) => choice.id === agentType && Boolean(choice.hidden && choice.group === 'process'),
  );
}

/**
 * True when `agentType` supports custom API provider presets and belongs to the
 * `transport` SDK group (excluding CLI `process` runners such as `claude-code`
 * and `codex`).
 */
export function isCustomProviderTransportSdk(agentType: string): boolean {
  if (!CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(agentType)) return false;
  const choice = SESSION_AGENT_CHOICES.find((item) => item.id === agentType);
  return choice?.group === 'transport';
}

/**
 * Agent types offered for a project's default coder/auditor role (AddProject,
 * ProjectSettings) — a narrower, differently-curated list than
 * `SESSION_AGENT_CHOICES` above (no openclaw/shell/script: those aren't
 * meaningful "which agent fills this project role" choices). Single source
 * so AddProject.tsx and ProjectSettings.tsx can't drift out of sync with
 * each other, the way their previous hand-duplicated copies of this exact
 * array could.
 */
export const PROJECT_ROLE_AGENT_TYPES: string[] = [
  AGY_SDK_PROVIDER_ID, 'claude-code', 'claude-code-sdk', CLAUDE_CODE_CLI_SDK_AGENT_TYPE, 'codex', 'codex-sdk', 'qoder-sdk', 'copilot-sdk',
  'cursor-headless', 'opencode-sdk', 'opencode', 'grok-sdk',
  'kimi-sdk', 'muse-code-sdk', HERMES_AGENT_PROVIDER_ID, 'deepseek-harness', 'pi',
  CODEBUDDY_PROVIDER_IDS.CHINA, CODEBUDDY_PROVIDER_IDS.INTERNATIONAL,
  TRAE_CLI_PROVIDER_ID, DOUBAO_CLI_PROVIDER_ID,
].filter(isSessionAgentTypeSelectable);
