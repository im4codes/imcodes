/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  UI_TREE_BLOCKLIST_MAX_APP_LENGTH,
  UI_TREE_BLOCKLIST_MAX_APPS,
} from '@shared/computer-use.js';

const prefState = vi.hoisted(() => ({
  rawValue: null as unknown,
  save: vi.fn(async (val: unknown) => {
    prefState.rawValue = val;
  }),
}));

vi.mock('../../src/hooks/usePref.js', () => ({
  usePref: (key: string) => {
    expect(key).toBe(COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY);
    return {
      value: prefState.rawValue,
      rawValue: prefState.rawValue,
      loaded: true,
      loading: false,
      stale: false,
      error: null,
      save: prefState.save,
      set: (val: unknown) => { prefState.rawValue = val; },
      reload: async () => prefState.rawValue,
    };
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key;
      return `${key}:${JSON.stringify(opts)}`;
    },
  }),
}));

import { UiTreeBlocklistSection } from '../../src/components/UiTreeBlocklistSection.js';

describe('UiTreeBlocklistSection', () => {
  beforeEach(() => {
    prefState.rawValue = null;
    prefState.save.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows WeChat by default, validates duplicates/whitespace/over-length/max-count, and adds apps', async () => {
    const view = render(<UiTreeBlocklistSection />);
    expect(view.getByTestId('ui-tree-blocklist-chip-WeChat')).toBeTruthy();

    const input = view.getByTestId('ui-tree-blocklist-input') as HTMLInputElement;
    const addBtn = view.getByTestId('ui-tree-blocklist-add');

    // Empty/whitespace rejected
    fireEvent.input(input, { target: { value: '   ' } });
    fireEvent.click(addBtn);
    expect(view.getByTestId('ui-tree-blocklist-error').textContent).toContain('error_empty');
    expect(prefState.save).not.toHaveBeenCalled();

    // Case/suffix duplicate rejected
    fireEvent.input(input, { target: { value: 'wechat.exe' } });
    fireEvent.click(addBtn);
    expect(view.getByTestId('ui-tree-blocklist-error').textContent).toContain('error_duplicate');
    expect(prefState.save).not.toHaveBeenCalled();

    // Over-length rejected
    fireEvent.input(input, { target: { value: 'a'.repeat(UI_TREE_BLOCKLIST_MAX_APP_LENGTH + 1) } });
    fireEvent.click(addBtn);
    expect(view.getByTestId('ui-tree-blocklist-error').textContent).toContain('error_too_long');
    expect(prefState.save).not.toHaveBeenCalled();

    // Valid add via Enter
    fireEvent.input(input, { target: { value: 'Telegram' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(prefState.save).toHaveBeenCalledWith({ version: 1, apps: ['WeChat', 'Telegram'] });
    });

    // Over max count rejected
    prefState.rawValue = {
      version: 1,
      apps: Array.from({ length: UI_TREE_BLOCKLIST_MAX_APPS }, (_, i) => `App${i}`),
    };
    view.rerender(<UiTreeBlocklistSection />);
    fireEvent.input(input, { target: { value: 'OneMore' } });
    fireEvent.click(addBtn);
    expect(view.getByTestId('ui-tree-blocklist-error').textContent).toContain('error_max_count');
  });

  it('persists empty list when WeChat is removed and does not resurrect it on reload, then restores default', async () => {
    const view = render(<UiTreeBlocklistSection />);
    fireEvent.click(view.getByTestId('ui-tree-blocklist-remove-WeChat'));
    await waitFor(() => {
      expect(prefState.save).toHaveBeenCalledWith({ version: 1, apps: [] });
    });

    // Simulate reload with persisted { version: 1, apps: [] }
    view.unmount();
    const reloaded = render(<UiTreeBlocklistSection />);
    expect(reloaded.getByTestId('ui-tree-blocklist-empty')).toBeTruthy();
    expect(reloaded.queryByTestId('ui-tree-blocklist-chip-WeChat')).toBeNull();

    // Restore default
    fireEvent.click(reloaded.getByTestId('ui-tree-blocklist-reset'));
    await waitFor(() => {
      expect(prefState.save).toHaveBeenLastCalledWith({ version: 1, apps: ['WeChat'] });
    });
  });

  it('renders collapsible details in compact mode for ControlledNodesPanel', () => {
    const view = render(<UiTreeBlocklistSection compact />);
    const root = view.getByTestId('ui-tree-blocklist-section');
    expect(root.tagName.toLowerCase()).toBe('details');
  });
});
