/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { OpenSpecAutoDeliverLauncher } from '../../src/components/OpenSpecAutoDeliver.js';

const prefState = vi.hoisted(() => ({
  value: null as boolean | null,
  save: vi.fn(async (_next: boolean) => undefined),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('../../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({
    value: prefState.value,
    rawValue: prefState.value,
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    save: prefState.save,
    set: () => undefined,
    reload: async () => prefState.value,
  }),
}));

beforeEach(() => {
  prefState.value = null;
  prefState.save.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('OpenSpecAutoDeliverLauncher', () => {
  it('renders minimal task-system handoff modal and dispatches changeName + autoCommitPush', () => {
    const onLaunch = vi.fn();
    const onClose = vi.fn();

    render(
      <OpenSpecAutoDeliverLauncher
        open
        changeName="simplify-openspec"
        onClose={onClose}
        onLaunch={onLaunch}
      />,
    );

    expect(screen.getByTestId('openspec-auto-launcher')).toBeTruthy();
    expect(screen.getByText('simplify-openspec')).toBeTruthy();
    expect(screen.getByText('openspec.auto.task_handoff_desc')).toBeTruthy();
    expect(screen.queryByTestId('openspec-auto-details')).toBeNull();

    const checkbox = screen.getByTestId('openspec-auto-commit-push-checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(prefState.save).toHaveBeenCalledWith(true);
    expect(checkbox.checked).toBe(true);

    fireEvent.click(screen.getByTestId('openspec-auto-dispatch-btn'));
    expect(onLaunch).toHaveBeenCalledWith('simplify-openspec', { autoCommitPush: true });
  });

  it.each(['../escape', 'bad\u00a0name', 'bad\u2028name', 'bad\u0085name', 'bad`tick'])(
    'rejects invalid change name %j and disables dispatch',
    (badName) => {
      const onLaunch = vi.fn();

      render(
        <OpenSpecAutoDeliverLauncher
          open
          changeName={badName}
          onClose={vi.fn()}
          onLaunch={onLaunch}
        />,
      );

      expect(screen.getByTestId('openspec-auto-error')).toBeTruthy();
      const dispatchBtn = screen.getByTestId('openspec-auto-dispatch-btn') as HTMLButtonElement;
      expect(dispatchBtn.disabled).toBe(true);
      fireEvent.click(dispatchBtn);
      expect(onLaunch).not.toHaveBeenCalled();
    },
  );

  it('hydrates saved autoCommitPush preference when opening', () => {
    prefState.value = true;

    render(
      <OpenSpecAutoDeliverLauncher
        open
        changeName="valid-change"
        onClose={vi.fn()}
        onLaunch={vi.fn()}
      />,
    );

    const checkbox = screen.getByTestId('openspec-auto-commit-push-checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
  });
});
