import {
  NON_DEVELOPER_MODE_PREF_VALUES,
  type NonDeveloperModePrefValue,
} from '@shared/non-developer-mode.js';
import {
  SUPERVISION_DEFAULTS_SCOPE,
  SUPERVISION_MODE,
  normalizeSupervisorDefaultConfig,
  parseSupervisorDefaultConfig,
  type SupervisorDefaultConfig,
  type SupervisorDefaultsEffectiveScope,
} from '@shared/supervision-config.js';

export type OnboardingRole = NonDeveloperModePrefValue;

export interface NewUserGuidePref {
  pending: boolean;
  completed: boolean;
  disabled: boolean;
}

export interface TeamDiscussionGuidePref {
  dismissed: boolean;
}

export interface NewUserGuideStepDef {
  selector?: string;
  titleKey: string;
  bodyKeys: string[];
  /** Restrict step to specific UI modes. Omitted means shown in all modes. */
  modes?: readonly OnboardingRole[];
}

export const DEFAULT_NEW_USER_GUIDE_PREF: NewUserGuidePref = {
  pending: false,
  completed: false,
  disabled: false,
};

export const DEFAULT_TEAM_DISCUSSION_GUIDE_PREF: TeamDiscussionGuidePref = {
  dismissed: false,
};

export function shouldMarkNewUserGuidePending(
  pref: NewUserGuidePref,
  sessionsLoaded: boolean,
  mainSessionCount: number,
  sawLoadedEmptySessions: boolean,
): boolean {
  return sessionsLoaded
    && sawLoadedEmptySessions
    && mainSessionCount > 0
    && !pref.pending
    && !pref.completed
    && !pref.disabled;
}

export function shouldShowNewUserGuidePrompt(
  pref: NewUserGuidePref,
  sessionsLoaded: boolean,
  mainSessionCount: number,
): boolean {
  return sessionsLoaded
    && mainSessionCount > 0
    && pref.pending
    && !pref.completed
    && !pref.disabled;
}

export function shouldShowTeamDiscussionGuide(
  pref: TeamDiscussionGuidePref,
  sessionsLoaded: boolean,
  mainSessionCount: number,
  blockedByModal: boolean,
): boolean {
  return sessionsLoaded
    && mainSessionCount > 0
    && !pref.dismissed
    && !blockedByModal;
}

export function findVisibleOnboardingElement(
  selector: string,
  doc: Document | null = typeof document !== 'undefined' ? document : null,
  win: Window | null = typeof window !== 'undefined' ? window : null,
): HTMLElement | null {
  if (!doc || !selector) return null;
  let nodes: NodeListOf<Element>;
  try {
    nodes = doc.querySelectorAll(selector);
  } catch {
    return null;
  }
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i] as HTMLElement | null;
    if (!el || typeof el.getBoundingClientRect !== 'function') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (win && typeof win.getComputedStyle === 'function') {
      const style = win.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        continue;
      }
    }
    return el;
  }
  return null;
}

export function isStepVisibleInDom(
  selector?: string,
  doc: Document | null = typeof document !== 'undefined' ? document : null,
  win: Window | null = typeof window !== 'undefined' ? window : null,
): boolean {
  if (!selector) return true;
  return findVisibleOnboardingElement(selector, doc, win) !== null;
}

export function filterGuideStepsForMode<T extends { selector?: string; modes?: readonly OnboardingRole[] }>(
  steps: readonly T[],
  mode: OnboardingRole,
  isVisible?: (selector?: string) => boolean,
): T[] {
  return steps.filter((step) => {
    if (step.modes && step.modes.length > 0 && !step.modes.includes(mode)) {
      return false;
    }
    if (isVisible && !isVisible(step.selector)) {
      return false;
    }
    return true;
  });
}

export interface ScopedOnboardingDefaultsState {
  accountDefaults?: unknown;
  deviceDefaults?: unknown;
  deviceOverrideEnabled?: unknown;
  effectiveScope?: unknown;
  canEditAccountDefaults?: unknown;
}

export interface ScopedOnboardingDefaultsTarget {
  scope: typeof SUPERVISION_DEFAULTS_SCOPE.ACCOUNT | typeof SUPERVISION_DEFAULTS_SCOPE.DEVICE;
  deviceOverrideEnabled?: true;
  current: SupervisorDefaultConfig;
}

/**
 * Resolve the single writable effective supervisor-defaults scope from a
 * scoped `/supervision/defaults` response. Returns `null` when unconfigured,
 * unloaded, read-only, or malformed so onboarding never creates empty shell
 * defaults or mutates a shadowed account preset.
 */
export function resolveScopedOnboardingDefaultsTarget(
  rawState: unknown,
): ScopedOnboardingDefaultsTarget | null {
  if (!rawState || typeof rawState !== 'object' || Array.isArray(rawState)) {
    return null;
  }
  const state = rawState as ScopedOnboardingDefaultsState;
  const effectiveScope = state.effectiveScope as SupervisorDefaultsEffectiveScope | undefined;
  const deviceOverrideEnabled = state.deviceOverrideEnabled === true;

  if (deviceOverrideEnabled) {
    const parsedDevice = parseSupervisorDefaultConfig(state.deviceDefaults);
    if (!parsedDevice) return null;
    return {
      scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
      deviceOverrideEnabled: true,
      current: parsedDevice,
    };
  }

  if (effectiveScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT) {
    if (state.canEditAccountDefaults !== true) return null;
    const parsedAccount = parseSupervisorDefaultConfig(state.accountDefaults);
    if (!parsedAccount) return null;
    return {
      scope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      current: parsedAccount,
    };
  }

  return null;
}

/**
 * Compute updated supervisor defaults for an onboarding role choice while
 * changing ONLY `auditByDefault` (its `mode` projection) and preserving every
 * other field (`pairEngine`, execution pool entries, models, backend, presets,
 * backups, custom instructions, concurrency cap).
 *
 * - Coding (`developer`): enables `supervised_audit` only when not already enabled.
 * - Daily Office (`non_developer`): steps `supervised_audit` down to `supervised`
 *   (never turns off non-audit `supervised` or mutates already-non-audit configs).
 *
 * Returns `changed: false` when the recommended audit boolean already matches.
 */
export function buildRoleRecommendedSupervisorDefaults(
  current: SupervisorDefaultConfig,
  role: OnboardingRole,
): { next: SupervisorDefaultConfig; changed: boolean } {
  const isDeveloper = role === NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER;
  const currentAuditEnabled = current.mode === SUPERVISION_MODE.SUPERVISED_AUDIT;
  if (currentAuditEnabled === isDeveloper) {
    return { next: current, changed: false };
  }
  const nextMode = isDeveloper ? SUPERVISION_MODE.SUPERVISED_AUDIT : SUPERVISION_MODE.SUPERVISED;
  const next = normalizeSupervisorDefaultConfig({
    ...current,
    mode: nextMode,
  });
  return { next, changed: true };
}

/**
 * Safely read and apply the role-recommended `auditByDefault` setting to the
 * active writable supervisor-defaults scope without overwriting existing pool
 * entries, leaking across account/server/session switches, or throwing when
 * offline/unavailable/read-only.
 */
export async function applyRoleRecommendedSupervisorDefaults(
  role: OnboardingRole,
  deps: {
    isCurrent?: () => boolean;
    read: () => Promise<{ ok: true; value: unknown } | { ok: false }>;
    save: (target: ScopedOnboardingDefaultsTarget, next: SupervisorDefaultConfig) => Promise<void>;
  },
): Promise<'updated' | 'unchanged' | 'skipped' | 'stale'> {
  const isCurrent = deps.isCurrent ?? (() => true);
  if (!isCurrent()) return 'stale';
  let readResult: { ok: true; value: unknown } | { ok: false };
  try {
    readResult = await deps.read();
  } catch {
    return 'skipped';
  }
  if (!isCurrent()) return 'stale';
  if (!readResult.ok) return 'skipped';
  const target = resolveScopedOnboardingDefaultsTarget(readResult.value);
  if (!target) return 'skipped';
  const { next, changed } = buildRoleRecommendedSupervisorDefaults(target.current, role);
  if (!changed) return 'unchanged';
  if (!isCurrent()) return 'stale';
  try {
    await deps.save(target, next);
    return 'updated';
  } catch {
    return 'skipped';
  }
}
