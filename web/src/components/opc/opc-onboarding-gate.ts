/**
 * Account-scoped onboarding gate aligning `ChatEmptyStarter` with OPC 2.0
 * One-Person Group semantics:
 * - Subordinate OPC departments NEVER show onboarding cards.
 * - Chairman's Office (root unit, `parentId === null`) shows a streamlined
 *   1-step Chairman Preference Card once per account.
 * - Non-OPC accounts show the generic 3-question onboarding series once per
 *   account (not repeated on every new session).
 * - Cold cache / active org-unit loading defers rendering so OPC department
 *   sessions never flash the generic wizard during hydration.
 */
import { isSubSessionName } from '@shared/session-scope.js';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  type OrgUnitBinding,
  type OrgUnitRecord,
} from '@shared/org-units.js';
import { wrapHiddenPromptDirectives } from '@shared/hidden-prompt-directives.js';
import { sessionIdentitySessionKey } from '@shared/session-identity.js';
import { registerAuthScopedCleanup } from '../../stores/auth-scope.js';

export const CHAT_STARTER_ACCOUNT_STORAGE_KEY = 'imcodes:chat-starter-account-done:v1' as const;

export type AccountOnboardingKind = 'generic' | 'opc_chairman';
export type ChatStarterOnboardingMode = 'suppress' | 'generic' | 'opc_chairman';

interface AccountOnboardingEntry {
  generic?: true;
  opc_chairman?: true;
}

const MAX_ACCOUNT_ENTRIES = 64;
const memoryDoneByAccount = new Map<string, AccountOnboardingEntry>();
let cleanupRegistered = false;

function ensureCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    memoryDoneByAccount.clear();
  }, { scope: 'memory' });
}

function readPersistedMap(): Record<string, AccountOnboardingEntry> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(CHAT_STARTER_ACCOUNT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, AccountOnboardingEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!k || !v || typeof v !== 'object' || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const entry: AccountOnboardingEntry = {};
      if (rec.generic === true) entry.generic = true;
      if (rec.opc_chairman === true) entry.opc_chairman = true;
      if (entry.generic || entry.opc_chairman) out[k] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

export function isAccountOnboardingDone(
  accountKey: string,
  kind: AccountOnboardingKind,
): boolean {
  if (!accountKey) return false;
  ensureCleanup();
  const mem = memoryDoneByAccount.get(accountKey);
  if (mem?.[kind] === true) return true;
  const persisted = readPersistedMap();
  const stored = persisted[accountKey];
  if (stored?.[kind] === true) {
    memoryDoneByAccount.set(accountKey, { ...mem, ...stored });
    return true;
  }
  return false;
}

export function markAccountOnboardingDone(
  accountKey: string,
  kind: AccountOnboardingKind,
): void {
  if (!accountKey) return;
  ensureCleanup();
  const prevMem = memoryDoneByAccount.get(accountKey) ?? {};
  memoryDoneByAccount.set(accountKey, { ...prevMem, [kind]: true });
  try {
    if (typeof localStorage === 'undefined') return;
    const map = readPersistedMap();
    const prev = map[accountKey] ?? {};
    delete map[accountKey];
    map[accountKey] = { ...prev, [kind]: true };
    const keys = Object.keys(map);
    if (keys.length > MAX_ACCOUNT_ENTRIES) {
      for (const k of keys.slice(0, keys.length - MAX_ACCOUNT_ENTRIES)) {
        delete map[k];
      }
    }
    localStorage.setItem(CHAT_STARTER_ACCOUNT_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Graceful memory-only fallback when localStorage is unavailable or throws.
  }
}

export interface ResolveSessionOrgUnitInput {
  serverId?: string | null;
  sessionId?: string | null;
  projectKey?: string | null;
  canonicalProjectKey?: string | null;
}

/**
 * Resolve the OrgUnitRecord owning a chat session.
 * Priority:
 * 1. Exact session binding (`serverId:sessionName`).
 * 2. Unit head binding (`headServerId === serverId && headSessionKey === sessionName`).
 * 3. Canonical/plain project key binding.
 */
export function resolveMatchedOrgUnitForSession(
  input: ResolveSessionOrgUnitInput,
  units: readonly OrgUnitRecord[],
  bindings: readonly OrgUnitBinding[],
): OrgUnitRecord | null {
  if (units.length === 0) return null;
  const unitsById = new Map<string, OrgUnitRecord>();
  for (const unit of units) unitsById.set(unit.id, unit);

  const serverId = input.serverId?.trim() ?? '';
  const sessionId = input.sessionId?.trim() ?? '';

  if (serverId && sessionId) {
    const sessionKey = sessionIdentitySessionKey(serverId, sessionId);
    const sessionBinding = bindings.find(
      (b) => b.targetType === ORG_UNIT_BINDING_TARGET_TYPES.SESSION && b.targetKey === sessionKey,
    );
    if (sessionBinding) {
      const unit = unitsById.get(sessionBinding.unitId);
      if (unit) return unit;
    }

    const headMatch = units.find(
      (u) => u.headServerId?.trim() === serverId && u.headSessionKey?.trim() === sessionId,
    );
    if (headMatch) return headMatch;
  }

  const canonicalKey = input.canonicalProjectKey?.trim() ?? '';
  const plainKey = input.projectKey?.trim() ?? '';
  const candidates: string[] = [];
  if (canonicalKey && (!canonicalKey.startsWith('local/') || !plainKey)) {
    candidates.push(canonicalKey);
  }
  if (plainKey && !candidates.includes(plainKey)) {
    candidates.push(plainKey);
  }

  for (const key of candidates) {
    const projBinding = bindings.find(
      (b) => b.targetType === ORG_UNIT_BINDING_TARGET_TYPES.PROJECT && b.targetKey === key,
    );
    if (projBinding) {
      const unit = unitsById.get(projBinding.unitId);
      if (unit) {
        // A project binding must never reclassify an unrelated main session as
        // the Chairman's Office once the root unit already has a bound head session.
        if (unit.parentId === null && unit.headSessionKey?.trim()) {
          return null;
        }
        return unit;
      }
    }
  }

  return null;
}

export interface ResolveChatStarterModeInput {
  accountKey: string;
  serverId?: string | null;
  sessionId?: string | null;
  projectKey?: string | null;
  canonicalProjectKey?: string | null;
  hasActiveServerContext: boolean;
  orgUnitsLoaded: boolean;
  orgUnitsLoading: boolean;
  orgUnitsError: string | null;
  units: readonly OrgUnitRecord[];
  bindings: readonly OrgUnitBinding[];
}

export interface ChatStarterModeResult {
  mode: ChatStarterOnboardingMode;
  matchedUnit: OrgUnitRecord | null;
}

export function resolveChatStarterMode(input: ResolveChatStarterModeInput): ChatStarterModeResult {
  const {
    accountKey,
    serverId,
    sessionId,
    projectKey,
    canonicalProjectKey,
    hasActiveServerContext,
    orgUnitsLoaded,
    orgUnitsLoading,
    orgUnitsError,
    units,
    bindings,
  } = input;

  if (!sessionId || isSubSessionName(sessionId) || !accountKey) {
    return { mode: 'suppress', matchedUnit: null };
  }

  if (units.length > 0) {
    const matched = resolveMatchedOrgUnitForSession(
      { serverId, sessionId, projectKey, canonicalProjectKey },
      units,
      bindings,
    );
    if (!matched || matched.parentId !== null) {
      return { mode: 'suppress', matchedUnit: matched };
    }
    if (isAccountOnboardingDone(accountKey, 'opc_chairman')) {
      return { mode: 'suppress', matchedUnit: matched };
    }
    return { mode: 'opc_chairman', matchedUnit: matched };
  }

  // Only show the generic onboarding wizard when the current account's org-unit
  // snapshot has SUCCESSFULLY loaded empty with zero errors. Loading, cold cache,
  // or load failures must stay suppressed so OPC accounts never see a wrong wizard.
  if (orgUnitsLoading || orgUnitsError || (hasActiveServerContext && !orgUnitsLoaded) || !orgUnitsLoaded) {
    return { mode: 'suppress', matchedUnit: null };
  }

  if (isAccountOnboardingDone(accountKey, 'generic')) {
    return { mode: 'suppress', matchedUnit: null };
  }

  return { mode: 'generic', matchedUnit: null };
}

export const OPC_CHAIRMAN_REPORT_STYLE_IDS = ['concise', 'detailed', 'bullets'] as const;
export type OpcChairmanReportStyleId = (typeof OPC_CHAIRMAN_REPORT_STYLE_IDS)[number];

export const OPC_CHAIRMAN_APPROVAL_HABIT_IDS = ['auto_high_risk', 'plan_first', 'daily_digest'] as const;
export type OpcChairmanApprovalHabitId = (typeof OPC_CHAIRMAN_APPROVAL_HABIT_IDS)[number];

export function buildOpcChairmanOnboardingPrompt(input: {
  reportStyle: OpcChairmanReportStyleId | null;
  approvalHabit: OpcChairmanApprovalHabitId | null;
  customText: string;
  t: (key: string) => string;
}): string {
  const { reportStyle, approvalHabit, customText, t } = input;
  const lines: string[] = [];
  if (reportStyle) {
    lines.push(
      `- ${t('chat_starter.opc_chairman.report_style.header')}: ${t(`chat_starter.opc_chairman.report_style.options.${reportStyle}.label`)}`,
    );
  }
  if (approvalHabit) {
    lines.push(
      `- ${t('chat_starter.opc_chairman.approval_habit.header')}: ${t(`chat_starter.opc_chairman.approval_habit.options.${approvalHabit}.label`)}`,
    );
  }
  const cleanCustom = customText.trim();
  if (cleanCustom) {
    lines.push(`- ${cleanCustom}`);
  }
  if (lines.length === 0) return '';
  const visible = `${t('chat_starter.opc_chairman.prompt_intro')}\n${lines.join('\n')}`;
  return wrapHiddenPromptDirectives(visible, t('chat_starter.opc_chairman.prompt_identity_rule'));
}

export function __resetOpcOnboardingGateForTests(): void {
  memoryDoneByAccount.clear();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(CHAT_STARTER_ACCOUNT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors during test cleanup.
  }
}
