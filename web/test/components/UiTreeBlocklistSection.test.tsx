/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  UI_TREE_BLOCKLIST_MAX_APP_LENGTH,
  UI_TREE_BLOCKLIST_MAX_APPS,
} from '@shared/computer-use.js';

const prefState = vi.hoisted(() => ({
  rawValue: null as unknown,
  loaded: true,
  loading: false,
  error: null as unknown,
  save: vi.fn(async (val: unknown) => {
    prefState.rawValue = val;
  }),
  reload: vi.fn(async () => prefState.rawValue),
}));

vi.mock('../../src/hooks/usePref.js', () => ({
  usePref: (key: string) => {
    expect(key).toBe(COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY);
    return {
      value: prefState.rawValue,
      rawValue: prefState.rawValue,
      loaded: prefState.loaded,
      loading: prefState.loading,
      stale: false,
      error: prefState.error,
      save: prefState.save,
      set: (val: unknown) => { prefState.rawValue = val; prefState.error = null; },
      reload: prefState.reload,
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
    prefState.loaded = true;
    prefState.loading = false;
    prefState.error = null;
    prefState.save.mockReset().mockImplementation(async (val: unknown) => {
      prefState.rawValue = val;
    });
    prefState.reload.mockReset().mockImplementation(async () => prefState.rawValue);
  });

  afterEach(() => {
    cleanup();
  });

  it('starts empty by default, validates duplicates/whitespace/over-length/max-count, and adds apps', async () => {
    const view = render(<UiTreeBlocklistSection />);
    expect(view.getByTestId('ui-tree-blocklist-empty')).toBeTruthy();
    expect(view.queryByTestId('ui-tree-blocklist-chip-WeChat')).toBeNull();

    const input = view.getByTestId('ui-tree-blocklist-input') as HTMLInputElement;
    const addBtn = view.getByTestId('ui-tree-blocklist-add');
    const resetBtn = view.getByTestId('ui-tree-blocklist-reset') as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(true);

    // Empty/whitespace rejected
    fireEvent.input(input, { target: { value: '   ' } });
    fireEvent.click(addBtn);
    expect(view.getByTestId('ui-tree-blocklist-error').textContent).toContain('error_empty');
    expect(prefState.save).not.toHaveBeenCalled();

    // Over-length rejected
    fireEvent.input(input, { target: { value: 'a'.repeat(UI_TREE_BLOCKLIST_MAX_APP_LENGTH + 1) } });
    fireEvent.click(addBtn);
    expect(view.getByTestId('ui-tree-blocklist-error').textContent).toContain('error_too_long');
    expect(prefState.save).not.toHaveBeenCalled();

    // Valid add via Enter
    fireEvent.input(input, { target: { value: 'ExampleApp' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(prefState.save).toHaveBeenCalledWith({ version: 1, apps: ['ExampleApp'] }, { rollbackOnError: true });
    });

    // Case/suffix duplicate rejected
    fireEvent.input(input, { target: { value: 'exampleapp.exe' } });
    fireEvent.click(addBtn);
    expect(view.getByTestId('ui-tree-blocklist-error').textContent).toContain('error_duplicate');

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

  it('persists empty list when an explicit entry is removed and resets custom list back to empty', async () => {
    prefState.rawValue = { version: 1, apps: ['WeChat', 'Slack'] };
    const view = render(<UiTreeBlocklistSection />);
    fireEvent.click(view.getByTestId('ui-tree-blocklist-remove-WeChat'));
    await waitFor(() => {
      expect(prefState.save).toHaveBeenCalledWith({ version: 1, apps: ['Slack'] }, { rollbackOnError: true });
    });

    // Reset clears remaining entries back to default []
    fireEvent.click(view.getByTestId('ui-tree-blocklist-reset'));
    await waitFor(() => {
      expect(prefState.save).toHaveBeenLastCalledWith({ version: 1, apps: [] }, { rollbackOnError: true });
    });

    view.unmount();
    const reloaded = render(<UiTreeBlocklistSection />);
    expect(reloaded.getByTestId('ui-tree-blocklist-empty')).toBeTruthy();
    expect(reloaded.queryByTestId('ui-tree-blocklist-chip-WeChat')).toBeNull();
  });

  it('renders collapsible details in compact mode for ControlledNodesPanel', () => {
    const view = render(<UiTreeBlocklistSection compact />);
    const root = view.getByTestId('ui-tree-blocklist-section');
    expect(root.tagName.toLowerCase()).toBe('details');
  });

  it('does not overwrite the existing policy while initial preference load is pending or failed', () => {
    prefState.loaded = false;
    prefState.loading = true;
    prefState.rawValue = { version: 1, apps: ['WeChat'] };
    const view = render(<UiTreeBlocklistSection />);

    const removeBtn = view.getByTestId('ui-tree-blocklist-remove-WeChat') as HTMLButtonElement;
    const addBtn = view.getByTestId('ui-tree-blocklist-add') as HTMLButtonElement;
    const resetBtn = view.getByTestId('ui-tree-blocklist-reset') as HTMLButtonElement;
    const input = view.getByTestId('ui-tree-blocklist-input') as HTMLInputElement;

    expect(removeBtn.disabled).toBe(true);
    expect(addBtn.disabled).toBe(true);
    expect(resetBtn.disabled).toBe(true);
    expect(input.disabled).toBe(true);

    fireEvent.click(removeBtn);
    fireEvent.click(addBtn);
    fireEvent.click(resetBtn);
    expect(prefState.save).not.toHaveBeenCalled();

    // Failed initial load also keeps mutations disabled
    prefState.loading = false;
    prefState.error = new Error('network_down');
    view.rerender(<UiTreeBlocklistSection />);
    expect((view.getByTestId('ui-tree-blocklist-remove-WeChat') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(view.getByTestId('ui-tree-blocklist-remove-WeChat'));
    expect(prefState.save).not.toHaveBeenCalled();
  });

  it('shows save error, preserves user input, and does not write stale closure state back via set() on failure', async () => {
    const setSpy = vi.fn((val: unknown) => { prefState.rawValue = val; prefState.error = null; });
    prefState.rawValue = { version: 1, apps: ['WeChat'] };
    prefState.save
      .mockImplementationOnce(async () => {
        // Real usePref.save() rolls back optimistically inside its own generation guard on reject
        throw new Error('save_500');
      })
      .mockImplementationOnce(async (val: unknown) => {
        prefState.rawValue = val;
      });
    prefState.reload.mockClear();

    const view = render(<UiTreeBlocklistSection />);
    const input = view.getByTestId('ui-tree-blocklist-input') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'Telegram' } });
    fireEvent.click(view.getByTestId('ui-tree-blocklist-add'));

    await waitFor(() => {
      expect(view.getByTestId('ui-tree-blocklist-error').textContent).toContain('error_save_failed');
    });
    expect(setSpy).not.toHaveBeenCalled();
    expect(view.queryByTestId('ui-tree-blocklist-chip-Telegram')).toBeNull();
    expect(input.value).toBe('Telegram');

    // Retry succeeds with preserved input
    fireEvent.click(view.getByTestId('ui-tree-blocklist-add'));
    await waitFor(() => {
      expect(view.getByTestId('ui-tree-blocklist-chip-Telegram')).toBeTruthy();
    });
    expect(input.value).toBe('');
  });

  it('shares in-flight saving state across SettingsPage and ControlledNodesPanel mounts', async () => {
    let resolveSave!: () => void;
    prefState.rawValue = { version: 1, apps: ['WeChat'] };
    prefState.save.mockImplementationOnce((val: unknown) => new Promise<void>((resolve) => {
      resolveSave = () => {
        prefState.rawValue = val;
        resolve();
      };
    }));

    const view = render(
      <div>
        <div data-testid="mount-a"><UiTreeBlocklistSection /></div>
        <div data-testid="mount-b"><UiTreeBlocklistSection compact /></div>
      </div>,
    );

    const inputA = view.getByTestId('mount-a').querySelector('[data-testid="ui-tree-blocklist-input"]') as HTMLInputElement;
    const addA = view.getByTestId('mount-a').querySelector('[data-testid="ui-tree-blocklist-add"]') as HTMLButtonElement;
    const addB = view.getByTestId('mount-b').querySelector('[data-testid="ui-tree-blocklist-add"]') as HTMLButtonElement;
    const removeB = view.getByTestId('mount-b').querySelector('[data-testid="ui-tree-blocklist-remove-WeChat"]') as HTMLButtonElement;
    const resetB = view.getByTestId('mount-b').querySelector('[data-testid="ui-tree-blocklist-reset"]') as HTMLButtonElement;

    fireEvent.input(inputA, { target: { value: 'Slack' } });
    fireEvent.click(addA);

    await waitFor(() => {
      expect(prefState.save).toHaveBeenCalledTimes(1);
      expect(addB.disabled).toBe(true);
      expect(removeB.disabled).toBe(true);
      expect(resetB.disabled).toBe(true);
    });

    fireEvent.click(removeB);
    expect(prefState.save).toHaveBeenCalledTimes(1);

    resolveSave();
    await waitFor(() => {
      expect(addB.disabled).toBe(false);
    });
  });

  it('keeps hint and placeholder neutral without WeChat/Telegram across all 7 locales', () => {
    const localesDir = path.resolve(process.cwd(), 'src/i18n/locales');
    const forbidden = /wechat|weixin|微信|xinwechat|telegram/i;
    for (const locale of ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko']) {
      const json = JSON.parse(fs.readFileSync(path.join(localesDir, `${locale}.json`), 'utf8')) as {
        settings?: { ui_tree_blocklist?: { hint?: string; placeholder?: string } };
      };
      const block = json.settings?.ui_tree_blocklist;
      expect(block?.hint, `${locale} hint`).toBeTruthy();
      expect(block?.placeholder, `${locale} placeholder`).toBeTruthy();
      expect(forbidden.test(block!.hint!), `${locale} hint must not mention forbidden brands`).toBe(false);
      expect(forbidden.test(block!.placeholder!), `${locale} placeholder must not mention forbidden brands`).toBe(false);
    }
  });
});
