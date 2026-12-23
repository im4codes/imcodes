import {
  NON_DEVELOPER_MODE_PREF_VALUES,
  type NonDeveloperModePrefValue,
} from '@shared/non-developer-mode.js';
import {
  SUPERVISION_MODE,
  normalizeSupervisorDefaultConfig,
  parseSupervisorDefaultConfig,
  type SupervisorDefaultConfig,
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

/**
 * Compute updated account supervisor defaults for an onboarding role choice
 * while preserving every already-configured field (execution pool entries,
 * models, backend, presets, backups, custom instructions, concurrency cap).
 *
 * Returns `changed: false` when the recommended setting is already applied.
 */
export function buildRoleRecommendedSupervisorDefaults(
  current: SupervisorDefaultConfig | null,
  role: OnboardingRole,
): { next: SupervisorDefaultConfig; changed: boolean } {
  const isDeveloper = role === NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER;
  const desiredMode = isDeveloper ? SUPERVISION_MODE.SUPERVISED_AUDIT : SUPERVISION_MODE.OFF;
  const currentMode = current?.mode ?? SUPERVISION_MODE.OFF;
  const desiredPairEngine = isDeveloper ? 'pairs' : (current?.pairEngine ?? 'pairs');
  const changed = current === null
    || currentMode !== desiredMode
    || (isDeveloper && current.pairEngine !== 'pairs');
  const next = normalizeSupervisorDefaultConfig({
    ...(current ?? {}),
    pairEngine: desiredPairEngine,
    mode: desiredMode,
  });
  return { next, changed };
}

/**
 * Safely read and apply the role-recommended `auditByDefault` setting to the
 * account supervisor defaults preference without overwriting existing pool
 * entries or throwing when offline/unavailable/read-only.
 */
export async function applyRoleRecommendedSupervisorDefaults(
  role: OnboardingRole,
  deps: {
    read: () => Promise<{ ok: true; value: unknown } | { ok: false }>;
    save: (next: SupervisorDefaultConfig) => Promise<void>;
  },
): Promise<'updated' | 'unchanged' | 'skipped'> {
  let readResult: { ok: true; value: unknown } | { ok: false };
  try {
    readResult = await deps.read();
  } catch {
    return 'skipped';
  }
  if (!readResult.ok) return 'skipped';
  let candidate: unknown = readResult.value;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed) {
      candidate = null;
    } else {
      try {
        candidate = JSON.parse(trimmed);
      } catch {
        return 'skipped';
      }
    }
  }
  let parsed: SupervisorDefaultConfig | null = null;
  if (candidate !== null && candidate !== undefined) {
    parsed = parseSupervisorDefaultConfig(candidate);
    if (!parsed) return 'skipped';
  }
  const { next, changed } = buildRoleRecommendedSupervisorDefaults(parsed, role);
  if (!changed) return 'unchanged';
  try {
    await deps.save(next);
    return 'updated';
  } catch {
    return 'skipped';
  }
}
