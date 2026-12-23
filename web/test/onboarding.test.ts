import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_NEW_USER_GUIDE_PREF,
  DEFAULT_TEAM_DISCUSSION_GUIDE_PREF,
  applyRoleRecommendedSupervisorDefaults,
  buildRoleRecommendedSupervisorDefaults,
  filterGuideStepsForMode,
  findVisibleOnboardingElement,
  shouldMarkNewUserGuidePending,
  shouldShowNewUserGuidePrompt,
  shouldShowTeamDiscussionGuide,
  type NewUserGuidePref,
  type NewUserGuideStepDef,
} from '../src/onboarding.js';
import { NON_DEVELOPER_MODE_PREF_VALUES } from '@shared/non-developer-mode.js';
import { SUPERVISION_MODE, normalizeSupervisorDefaultConfig } from '@shared/supervision-config.js';

describe('new user onboarding gating', () => {
  it('marks guide pending only after first main session appears following an empty loaded state', () => {
    const pref: NewUserGuidePref = { ...DEFAULT_NEW_USER_GUIDE_PREF };

    expect(shouldMarkNewUserGuidePending(pref, false, 0, false)).toBe(false);
    expect(shouldMarkNewUserGuidePending(pref, true, 0, true)).toBe(false);
    expect(shouldMarkNewUserGuidePending(pref, true, 1, false)).toBe(false);
    expect(shouldMarkNewUserGuidePending(pref, true, 1, true)).toBe(true);
  });

  it('does not re-mark guide pending after completion or permanent dismissal', () => {
    expect(
      shouldMarkNewUserGuidePending(
        { pending: false, completed: true, disabled: false },
        true,
        1,
        true,
      ),
    ).toBe(false);

    expect(
      shouldMarkNewUserGuidePending(
        { pending: false, completed: false, disabled: true },
        true,
        1,
        true,
      ),
    ).toBe(false);
    expect(
      shouldMarkNewUserGuidePending(
        { pending: true, completed: false, disabled: false },
        true,
        1,
        true,
      ),
    ).toBe(false);
  });

  it('shows prompt only while pending for an account with at least one main session', () => {
    expect(
      shouldShowNewUserGuidePrompt(
        { pending: true, completed: false, disabled: false },
        true,
        1,
      ),
    ).toBe(true);

    expect(
      shouldShowNewUserGuidePrompt(
        { pending: true, completed: false, disabled: false },
        false,
        1,
      ),
    ).toBe(false);
    expect(
      shouldShowNewUserGuidePrompt(
        { pending: true, completed: false, disabled: false },
        true,
        0,
      ),
    ).toBe(false);
    expect(
      shouldShowNewUserGuidePrompt(
        { pending: false, completed: false, disabled: false },
        true,
        1,
      ),
    ).toBe(false);
    expect(
      shouldShowNewUserGuidePrompt(
        { pending: true, completed: true, disabled: false },
        true,
        1,
      ),
    ).toBe(false);
    expect(
      shouldShowNewUserGuidePrompt(
        { pending: true, completed: false, disabled: true },
        true,
        1,
      ),
    ).toBe(false);
  });

  it('shows the Team discussion guide once a main session exists unless dismissed or blocked', () => {
    expect(shouldShowTeamDiscussionGuide(DEFAULT_TEAM_DISCUSSION_GUIDE_PREF, true, 1, false)).toBe(true);
    expect(shouldShowTeamDiscussionGuide({ dismissed: true }, true, 1, false)).toBe(false);
    expect(shouldShowTeamDiscussionGuide(DEFAULT_TEAM_DISCUSSION_GUIDE_PREF, false, 1, false)).toBe(false);
    expect(shouldShowTeamDiscussionGuide(DEFAULT_TEAM_DISCUSSION_GUIDE_PREF, true, 0, false)).toBe(false);
    expect(shouldShowTeamDiscussionGuide(DEFAULT_TEAM_DISCUSSION_GUIDE_PREF, true, 1, true)).toBe(false);
  });

  it('filters walkthrough steps by mode and visibility without dropping selectorless steps', () => {
    const steps: NewUserGuideStepDef[] = [
      { selector: '[data-onboarding="shared"]', titleKey: 'shared', bodyKeys: [] },
      { selector: '[data-onboarding="dev-only"]', titleKey: 'dev', bodyKeys: [], modes: [NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER] },
      { selector: '[data-onboarding="office-only"]', titleKey: 'office', bodyKeys: [], modes: [NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER] },
      { selector: '[data-onboarding="missing"]', titleKey: 'missing', bodyKeys: [] },
      { titleKey: 'intro', bodyKeys: [] },
    ];
    const visible = (selector?: string) => !selector || selector !== '[data-onboarding="missing"]';

    expect(filterGuideStepsForMode(steps, NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER, visible).map((s) => s.titleKey))
      .toEqual(['shared', 'dev', 'intro']);
    expect(filterGuideStepsForMode(steps, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER, visible).map((s) => s.titleKey))
      .toEqual(['shared', 'office', 'intro']);
  });

  it('picks the first visibly rendered element when duplicate onboarding hooks exist', () => {
    const hidden = document.createElement('button');
    hidden.setAttribute('data-onboarding', 'dup-btn');
    hidden.style.display = 'none';
    hidden.getBoundingClientRect = () => ({ top: 0, left: 0, width: 40, height: 30, bottom: 30, right: 40, x: 0, y: 0, toJSON: () => ({}) });

    const zeroSized = document.createElement('button');
    zeroSized.setAttribute('data-onboarding', 'dup-btn');
    zeroSized.getBoundingClientRect = () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0, x: 0, y: 0, toJSON: () => ({}) });

    const visible = document.createElement('button');
    visible.setAttribute('data-onboarding', 'dup-btn');
    visible.getBoundingClientRect = () => ({ top: 10, left: 20, width: 80, height: 32, bottom: 42, right: 100, x: 20, y: 10, toJSON: () => ({}) });

    document.body.append(hidden, zeroSized, visible);
    try {
      expect(findVisibleOnboardingElement('[data-onboarding="dup-btn"]')).toBe(visible);
    } finally {
      hidden.remove();
      zeroSized.remove();
      visible.remove();
    }
  });

  it('preserves existing execution pool entries/models when applying role-recommended auditByDefault', () => {
    const configured = normalizeSupervisorDefaultConfig({
      backend: 'codex-sdk',
      model: 'gpt-5',
      customInstructions: 'Keep terse.',
      pairEngine: 'pairs',
      pairMaxConcurrency: 4,
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            id: 'exec-1',
            backend: 'codex-sdk',
            model: 'gpt-5',
            role: 'executor',
          }],
          controls: {
            maxConcurrency: 3,
            maxSpawned: 6,
            leaseMs: 60_000,
            changeBudget: 2,
            auditHeadroomPerProviderFamily: 1,
          },
        },
        economyTaskPool: {
          configs: [{
            id: 'econ-1',
            backend: 'agy-sdk',
            model: 'gemini-2.5-flash',
            role: 'executor',
          }],
          controls: {
            maxConcurrency: 2,
            maxSpawned: 4,
            leaseMs: 60_000,
            changeBudget: 1,
            auditHeadroomPerProviderFamily: 0,
          },
        },
      },
    });

    const devRes = buildRoleRecommendedSupervisorDefaults(configured, NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER);
    expect(devRes.changed).toBe(true);
    expect(devRes.next.mode).toBe(SUPERVISION_MODE.SUPERVISED_AUDIT);
    expect(devRes.next.pairEngine).toBe('pairs');
    expect(devRes.next.customInstructions).toBe('Keep terse.');
    expect(devRes.next.pairMaxConcurrency).toBe(4);
    expect(devRes.next.executionPools.state).toBe('configured');
    expect(devRes.next.executionPools.primaryDevelopmentPool.configs).toEqual(configured.executionPools.primaryDevelopmentPool.configs);
    expect(devRes.next.executionPools.economyTaskPool.configs).toEqual(configured.executionPools.economyTaskPool.configs);

    const officeRes = buildRoleRecommendedSupervisorDefaults(devRes.next, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    expect(officeRes.changed).toBe(true);
    expect(officeRes.next.mode).toBeUndefined();
    expect(officeRes.next.executionPools.state).toBe('configured');
    expect(officeRes.next.executionPools.primaryDevelopmentPool.configs).toEqual(configured.executionPools.primaryDevelopmentPool.configs);
    expect(officeRes.next.executionPools.economyTaskPool.configs).toEqual(configured.executionPools.economyTaskPool.configs);

    const unchangedOffice = buildRoleRecommendedSupervisorDefaults(officeRes.next, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    expect(unchangedOffice.changed).toBe(false);
  });

  it('skips saving supervisor defaults when read fails, returns ok:false, or has corrupted payload', async () => {
    const save = vi.fn(async () => {});
    expect(await applyRoleRecommendedSupervisorDefaults(NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER, {
      read: async () => { throw new Error('offline'); },
      save,
    })).toBe('skipped');
    expect(await applyRoleRecommendedSupervisorDefaults(NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER, {
      read: async () => ({ ok: false }),
      save,
    })).toBe('skipped');
    expect(await applyRoleRecommendedSupervisorDefaults(NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER, {
      read: async () => ({ ok: true, value: '{not-json' }),
      save,
    })).toBe('skipped');
    expect(save).not.toHaveBeenCalled();

    expect(await applyRoleRecommendedSupervisorDefaults(NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER, {
      read: async () => ({ ok: true, value: null }),
      save,
    })).toBe('updated');
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![0]).toMatchObject({
      pairEngine: 'pairs',
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
    });
  });
});
