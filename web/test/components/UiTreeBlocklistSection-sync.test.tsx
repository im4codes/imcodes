/**
 * @vitest-environment jsdom
 */
import { cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY } from '@shared/computer-use.js';

const mockGetUserPref = vi.hoisted(() => vi.fn());
const mockSaveUserPref = vi.hoisted(() => vi.fn());

vi.mock('../../src/api.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/api.js')>();
  return {
    ...orig,
    getUserPref: (...args: unknown[]) => mockGetUserPref(...args),
    saveUserPref: (...args: unknown[]) => mockSaveUserPref(...args),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

import { applyRemoteUserPrefChanged, configureExpectedUserId } from '../../src/api.js';
import { UiTreeBlocklistSection } from '../../src/components/UiTreeBlocklistSection.js';

describe('UiTreeBlocklistSection live remote pref sync', () => {
  beforeEach(() => {
    configureExpectedUserId('owner-sync-1');
    mockGetUserPref.mockReset().mockResolvedValue({ version: 1, apps: ['WeChat'] });
    mockSaveUserPref.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    configureExpectedUserId(null);
  });

  it('updates a mounted settings section immediately when user_pref.changed arrives from MCP', async () => {
    const view = render(<UiTreeBlocklistSection />);
    await waitFor(() => {
      expect(view.getByTestId('ui-tree-blocklist-chip-WeChat')).toBeTruthy();
    });

    applyRemoteUserPrefChanged(
      COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
      { version: 1, apps: ['Telegram', 'Slack'] },
      { accountUserId: 'owner-sync-1' },
    );

    await waitFor(() => {
      expect(view.queryByTestId('ui-tree-blocklist-chip-WeChat')).toBeNull();
      expect(view.getByTestId('ui-tree-blocklist-chip-Telegram')).toBeTruthy();
      expect(view.getByTestId('ui-tree-blocklist-chip-Slack')).toBeTruthy();
    });

    // Empty array from MCP clears chips immediately and shows empty state
    applyRemoteUserPrefChanged(
      COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
      { version: 1, apps: [] },
      { accountUserId: 'owner-sync-1', revision: 5 },
    );

    await waitFor(() => {
      expect(view.getByTestId('ui-tree-blocklist-empty')).toBeTruthy();
    });

    // Delayed older revision (4 < 5) must be ignored and keep empty state
    applyRemoteUserPrefChanged(
      COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
      { version: 1, apps: ['StaleApp'] },
      { accountUserId: 'owner-sync-1', revision: 4 },
    );

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(view.queryByTestId('ui-tree-blocklist-chip-StaleApp')).toBeNull();
    expect(view.getByTestId('ui-tree-blocklist-empty')).toBeTruthy();
  });
});
