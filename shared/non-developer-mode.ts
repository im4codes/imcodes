/**
 * Shared contract for User UI Mode (`non_developer` vs `developer`).
 * Single source of truth across server, daemon, and web.
 */

export const NON_DEVELOPER_MODE_PREF_KEY = 'non_developer_mode' as const;
export const USER_PREF_CHANGED_WS_TYPE = 'user_pref.changed' as const;

export interface UserPrefChangedWsMessage {
  type: typeof USER_PREF_CHANGED_WS_TYPE;
  key: string;
  value: unknown;
  userId?: string;
  revision?: number;
}

export const NON_DEVELOPER_MODE_PREF_VALUES = {
  NON_DEVELOPER: 'non_developer',
  DEVELOPER: 'developer',
} as const;

export type NonDeveloperModePrefValue =
  typeof NON_DEVELOPER_MODE_PREF_VALUES[keyof typeof NON_DEVELOPER_MODE_PREF_VALUES];

export const USER_UI_MODES = NON_DEVELOPER_MODE_PREF_VALUES;
export type UserUiMode = NonDeveloperModePrefValue;

export const DEFAULT_NEW_USER_NON_DEVELOPER_MODE_PREF: NonDeveloperModePrefValue =
  NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER;

export function isNonDeveloperModePrefValue(raw: unknown): raw is NonDeveloperModePrefValue {
  return (
    raw === NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER ||
    raw === NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER
  );
}

export function parseNonDeveloperModePref(raw: unknown): NonDeveloperModePrefValue | null {
  if (raw === NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER || raw === true || raw === 'true') {
    return NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER;
  }
  if (raw === NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER || raw === false || raw === 'false') {
    return NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER;
  }
  return null;
}

export function parseStoredNonDeveloperModePref(raw: string | null | undefined): boolean {
  if (raw == null || raw === '') return false;
  let candidate: unknown = raw;
  try {
    candidate = JSON.parse(raw);
  } catch {
    candidate = raw;
  }
  return parseNonDeveloperModePref(candidate) === NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER;
}

export function resolveUserUiMode(nonDeveloperMode: boolean): UserUiMode {
  return nonDeveloperMode ? USER_UI_MODES.NON_DEVELOPER : USER_UI_MODES.DEVELOPER;
}

export function buildUserUiModePromptSection(nonDeveloperMode: boolean): string {
  const mode = resolveUserUiMode(nonDeveloperMode);
  if (nonDeveloperMode) {
    return [
      `Current User UI Mode: ${mode} (Non-Developer Mode = enabled).`,
      'The user is in Non-Developer Mode (simplified mode; technical panels, execution pool settings, and model pickers are hidden).',
      'Operate fully automatically without asking the user to pick models, configure execution pools, inspect sub-sessions, or read code/git internals.',
      'Explain results in plain, concise user-facing language; only ask a question when genuine user-level ambiguity or destructive authorization requires it.',
      'Mandatory audit vs lightweight default: important or formal deliverables MUST use one independent executor + auditor pair (never auditor="none", and never skip the pair to self-author and ship alone) — including important files, formal external/executive reports, proposals, business plans, PPT decks, public copy, compliance/security/contract materials, critical financial/business/statistical data tables and reports, large/cross-cutting engineering tasks, or explicit user audit requests. Only simple tasks and routine lightweight internal non-code tasks (simple drafts/notes, temporary summaries, everyday read-only lookups, light ops) default to single-executor with auditor="none". Never split a single task requiring execution plus audit (or dual-model review) into two parallel auditor="none" tasks — use one executor + auditor pair.',
      'For pair creation and sub-agent execution, let the daemon automatically select and provision sessions (including falling back to your own exact Brain model when no secondary tier or pool entry is available) and skip interactive execution-pool configuration prompts.',
    ].join('\n');
  }
  return [
    `Current User UI Mode: ${mode} (Developer Mode = active; Non-Developer Mode = disabled).`,
    'The user is in full Developer Mode with access to technical controls, execution pool settings, sessions, and developer diagnostics.',
    'Follow normal developer workflow rules, including execution pool configuration and technical detail level.',
  ].join('\n');
}

export function buildUserUiModeTurnContext(nonDeveloperMode: boolean): string {
  const mode = resolveUserUiMode(nonDeveloperMode);
  if (nonDeveloperMode) {
    return `[User UI Mode: ${mode} (Non-Developer Mode ON — handle tasks end-to-end automatically in plain language; important/formal docs, reports, proposals, PPT decks, compliance & critical financial/business/stats data MUST use one independent executor+auditor pair (never split into two auditor="none" tasks); only simple & routine lightweight internal non-code tasks default to auditor="none"; do NOT ask the user to choose models, configure execution pools, or inspect developer internals)]`;
  }
  return `[User UI Mode: ${mode} (Developer Mode ON)]`;
}
