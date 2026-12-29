import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { NewUserRolePrompt } from '../src/components/NewUserRolePrompt.js';
import { NewUserGuide } from '../src/components/NewUserGuide.js';
import { NON_DEVELOPER_MODE_PREF_VALUES } from '@shared/non-developer-mode.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' },
  }),
}));

function makeEl(onboardingId: string, rect: { top: number; left: number; width: number; height: number }, display = 'block'): HTMLButtonElement {
  const el = document.createElement('button');
  el.setAttribute('data-onboarding', onboardingId);
  el.style.display = display;
  el.getBoundingClientRect = () => ({
    top: rect.top,
    left: rect.left,
    width: rect.width,
    height: rect.height,
    bottom: rect.top + rect.height,
    right: rect.left + rect.width,
    x: rect.left,
    y: rect.top,
    toJSON: () => ({}),
  });
  return el;
}

describe('onboarding UI & i18n contracts', () => {
  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('NewUserRolePrompt lets users choose Coding, Daily Office, Disable, Later, or Escape', () => {
    const onSelectRole = vi.fn();
    const onDisable = vi.fn();
    const onLater = vi.fn();

    render(
      <NewUserRolePrompt
        open
        onSelectRole={onSelectRole}
        onDisable={onDisable}
        onLater={onLater}
      />,
    );

    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('onboarding-role-developer'));
    expect(onSelectRole).toHaveBeenCalledWith(NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER);

    fireEvent.click(screen.getByTestId('onboarding-role-non-developer'));
    expect(onSelectRole).toHaveBeenCalledWith(NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);

    fireEvent.click(screen.getByTestId('onboarding-prompt-disable'));
    expect(onDisable).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('onboarding-prompt-later'));
    expect(onLater).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onLater).toHaveBeenCalledTimes(2);
  });

  it('NewUserGuide skips missing/hidden selectors, updates on mode switch, and clamps to 390px mobile and 1280px desktop viewports', async () => {
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    const devBtn = makeEl('dev-btn', { top: 40, left: 320, width: 60, height: 36 });
    const officeBtn = makeEl('office-btn', { top: 680, left: 20, width: 80, height: 36 });
    const hiddenBtn = makeEl('hidden-btn', { top: 100, left: 100, width: 80, height: 36 }, 'none');
    document.body.append(devBtn, officeBtn, hiddenBtn);

    const steps = [
      { selector: '[data-onboarding="missing-btn"]', titleKey: 'missing', bodyKeys: ['m1'] },
      { selector: '[data-onboarding="hidden-btn"]', titleKey: 'hidden', bodyKeys: ['h1'] },
      { selector: '[data-onboarding="dev-btn"]', titleKey: 'dev', bodyKeys: ['d1'], modes: [NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER] },
      { selector: '[data-onboarding="office-btn"]', titleKey: 'office', bodyKeys: ['o1'], modes: [NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER] },
    ];
    const onClose = vi.fn();
    const onComplete = vi.fn();

    try {
      const { rerender } = render(
        <NewUserGuide
          open
          mode={NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER}
          steps={steps}
          onClose={onClose}
          onComplete={onComplete}
        />,
      );

      expect(screen.getByText('dev')).toBeTruthy();
      expect(screen.queryByText('missing')).toBeNull();
      expect(screen.queryByText('hidden')).toBeNull();

      await waitFor(() => {
        const card = screen.getByTestId('new-user-guide-dialog');
        const left = parseFloat(card.style.left);
        const width = parseFloat(card.style.width);
        const top = parseFloat(card.style.top);
        const hl = screen.getByTestId('onboarding-highlight');
        expect(left).toBeGreaterThanOrEqual(16);
        expect(left + width).toBeLessThanOrEqual(390 - 16 + 0.5);
        expect(top).toBeGreaterThanOrEqual(16);
        expect(top).toBeLessThanOrEqual(844 - 16);
        expect(parseFloat(hl.style.left) + parseFloat(hl.style.width)).toBeLessThanOrEqual(390);
      });

      // Verify desktop clamping too (1280x800, button near bottom-right corner).
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
      devBtn.getBoundingClientRect = () => ({
        top: 740,
        left: 1180,
        width: 80,
        height: 40,
        bottom: 780,
        right: 1260,
        x: 1180,
        y: 740,
        toJSON: () => ({}),
      });
      fireEvent(window, new Event('resize'));
      await waitFor(() => {
        const card = screen.getByTestId('new-user-guide-dialog');
        const left = parseFloat(card.style.left);
        const width = parseFloat(card.style.width);
        const top = parseFloat(card.style.top);
        expect(left).toBeGreaterThanOrEqual(16);
        expect(left + width).toBeLessThanOrEqual(1280 - 16 + 0.5);
        expect(top).toBeGreaterThanOrEqual(16);
        expect(top + 230).toBeLessThanOrEqual(800 - 16 + 0.5);
      });

      rerender(
        <NewUserGuide
          open
          mode={NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER}
          steps={steps}
          onClose={onClose}
          onComplete={onComplete}
        />,
      );

      await waitFor(() => {
        expect(screen.getByText('office')).toBeTruthy();
        expect(screen.queryByText('dev')).toBeNull();
      });

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origHeight });
    }
  });

  it('NewUserGuide skips an active target removed from the DOM without resize or scroll and never flashes stale highlight', async () => {
    const first = makeEl('first-btn', { top: 40, left: 40, width: 80, height: 36 });
    const second = makeEl('second-btn', { top: 240, left: 160, width: 90, height: 36 });
    document.body.append(first, second);
    const onClose = vi.fn();
    const onComplete = vi.fn();

    render(
      <NewUserGuide
        open
        mode={NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER}
        steps={[
          { selector: '[data-onboarding="first-btn"]', titleKey: 'step.first', bodyKeys: ['b1'] },
          { selector: '[data-onboarding="second-btn"]', titleKey: 'step.second', bodyKeys: ['b2'] },
        ]}
        onClose={onClose}
        onComplete={onComplete}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('step.first')).toBeTruthy();
      expect(parseFloat(screen.getByTestId('onboarding-highlight').style.top)).toBeCloseTo(34, 0);
    });

    // Remove the active target without firing scroll or resize.
    first.remove();

    await waitFor(() => {
      expect(screen.queryByText('step.first')).toBeNull();
      expect(screen.getByText('step.second')).toBeTruthy();
      expect(parseFloat(screen.getByTestId('onboarding-highlight').style.top)).toBeCloseTo(234, 0);
    });

    // Remove the last remaining target too -> closes cleanly instead of leaving an orphan box.
    second.remove();
    await waitFor(() => {
      expect(screen.queryByTestId('new-user-guide-dialog')).toBeNull();
      expect(screen.queryByTestId('onboarding-highlight')).toBeNull();
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('NewUserGuide reclamps an open guide when resizing from desktop 1280px to mobile 390px with a fixed target rect', async () => {
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

    const target = makeEl('fixed-btn', { top: 100, left: 100, width: 80, height: 36 });
    document.body.append(target);

    try {
      render(
        <NewUserGuide
          open
          mode={NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER}
          steps={[{ selector: '[data-onboarding="fixed-btn"]', titleKey: 'fixed', bodyKeys: ['f1'] }]}
          onClose={vi.fn()}
          onComplete={vi.fn()}
        />,
      );

      await waitFor(() => {
        const card = screen.getByTestId('new-user-guide-dialog');
        expect(parseFloat(card.style.width)).toBe(420);
      });

      // Shrink viewport WITHOUT moving the target rect.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
      fireEvent(window, new Event('resize'));

      await waitFor(() => {
        const card = screen.getByTestId('new-user-guide-dialog');
        const left = parseFloat(card.style.left);
        const width = parseFloat(card.style.width);
        expect(width).toBe(358);
        expect(left).toBeGreaterThanOrEqual(16);
        expect(left + width).toBeLessThanOrEqual(390 - 16 + 0.5);
      });
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origHeight });
    }
  });

  it('NewUserGuide gracefully closes without rendering an orphan card when zero targets are visible', async () => {
    const onClose = vi.fn();
    const onComplete = vi.fn();

    render(
      <NewUserGuide
        open
        mode={NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER}
        steps={[{ selector: '[data-onboarding="absent"]', titleKey: 'absent', bodyKeys: ['a1'] }]}
        onClose={onClose}
        onComplete={onComplete}
      />,
    );

    expect(screen.queryByTestId('new-user-guide-dialog')).toBeNull();
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps onboarding and Settings replay keys complete across all 7 locales', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const readLocale = (code: string) =>
      JSON.parse(readFileSync(resolve(__dirname, `../src/i18n/locales/${code}.json`), 'utf8'));

    const en = readLocale('en');
    const expectedPromptKeys = Object.keys(en.onboarding.prompt).sort();
    const expectedStepKeys = Object.keys(en.onboarding.steps).sort();
    const replayKeys = ['replay_guide_title', 'replay_guide_desc', 'replay_guide_btn'];

    for (const code of locales) {
      const data = readLocale(code);
      expect(Object.keys(data.onboarding.prompt).sort(), `${code} onboarding.prompt`).toEqual(expectedPromptKeys);
      expect(Object.keys(data.onboarding.steps).sort(), `${code} onboarding.steps`).toEqual(expectedStepKeys);
      for (const k of expectedPromptKeys) {
        expect(typeof data.onboarding.prompt[k]).toBe('string');
        expect(data.onboarding.prompt[k].trim().length, `${code} prompt.${k}`).toBeGreaterThan(0);
      }
      for (const k of expectedStepKeys) {
        expect(Object.keys(data.onboarding.steps[k]).sort(), `${code} steps.${k}`).toEqual(
          Object.keys(en.onboarding.steps[k]).sort(),
        );
      }
      for (const k of replayKeys) {
        expect(typeof data.settings[k], `${code} settings.${k}`).toBe('string');
        expect(data.settings[k].trim().length, `${code} settings.${k}`).toBeGreaterThan(0);
      }
    }
  });

  it('SettingsPage renders the Replay Guide button under the Guide tab and calls onReplayNewUserGuide', async () => {
    const { SettingsPage } = await import('../src/pages/SettingsPage.js');
    const onReplay = vi.fn();

    render(
      <SettingsPage
        displayName="Test User"
        username="tester"
        hasPassword
        initialTab="guide"
        onBack={vi.fn()}
        onReplayNewUserGuide={onReplay}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );

    const btn = screen.getByTestId('settings-replay-guide-btn');
    fireEvent.click(btn);
    expect(onReplay).toHaveBeenCalledTimes(1);
  });

  it('defines responsive mobile layout and light-theme overrides for the role onboarding card', () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'));
    expect(css).toContain('.onboarding-role-grid');
    expect(css).toMatch(/@media\s*\(max-width:\s*540px\)\s*\{\s*\.onboarding-role-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(lightCss).toContain('html[data-theme="light"] .onboarding-role-card');
  });
});
