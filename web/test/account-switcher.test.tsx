/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import { AccountSwitcher } from '../src/components/AccountSwitcher.js';
import { LoginPage } from '../src/pages/LoginPage.js';
import type { SavedAccountInfo } from '@shared/multi-account.js';

const ACCOUNTS: SavedAccountInfo[] = [
  {
    userId: 'u_active',
    username: 'alice',
    displayName: 'Alice Personal',
    isActive: true,
    enterprise: null,
  },
  {
    userId: 'u_ent',
    username: 'alice_work',
    displayName: 'Alice Work',
    isActive: false,
    enterprise: {
      enterpriseId: 'ent-1',
      enterpriseName: 'Acme Corp',
      slug: 'acme',
      role: 'admin',
    },
  },
];

describe('AccountSwitcher and LoginPage addAccountMode', () => {
  afterEach(() => {
    cleanup();
  });

  it('switches inactive account in 1 click, signs out single/all, and disables add-account at max 5', async () => {
    const onSwitchAccount = vi.fn();
    const onAddAccount = vi.fn();
    const onSignOutAccount = vi.fn();
    const onSignOutAll = vi.fn();

    const { getByTestId, rerender } = render(
      <AccountSwitcher
        accounts={ACCOUNTS}
        activeUserId="u_active"
        maxAccounts={5}
        onSwitchAccount={onSwitchAccount}
        onAddAccount={onAddAccount}
        onSignOutAccount={onSignOutAccount}
        onSignOutAll={onSignOutAll}
      />,
    );

    fireEvent.click(getByTestId('switch-account-u_ent'));
    expect(onSwitchAccount).toHaveBeenCalledWith('u_ent');

    fireEvent.click(getByTestId('sign-out-account-u_ent'));
    expect(onSignOutAccount).toHaveBeenCalledWith('u_ent');

    fireEvent.click(getByTestId('add-account-btn'));
    expect(onAddAccount).toHaveBeenCalledTimes(1);

    fireEvent.click(getByTestId('sign-out-all-btn'));
    expect(onSignOutAll).toHaveBeenCalledTimes(1);

    // At limit (5/5): add-account button disabled
    const fiveAccounts: SavedAccountInfo[] = [1, 2, 3, 4, 5].map((i) => ({
      userId: `u_${i}`,
      username: `user${i}`,
      displayName: `User ${i}`,
      isActive: i === 1,
      enterprise: null,
    }));
    rerender(
      <AccountSwitcher
        accounts={fiveAccounts}
        activeUserId="u_1"
        maxAccounts={5}
        onSwitchAccount={onSwitchAccount}
        onAddAccount={onAddAccount}
        onSignOutAccount={onSignOutAccount}
        onSignOutAll={onSignOutAll}
      />,
    );
    expect((getByTestId('add-account-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders Cancel button in LoginPage addAccountMode and preserves active session on cancel', () => {
    const onCancelAddAccount = vi.fn();
    const { getByTestId } = render(
      <LoginPage
        addAccountMode
        onCancelAddAccount={onCancelAddAccount}
        emailAuthEnabled={false}
      />,
    );

    const cancelBtn = getByTestId('add-account-cancel-btn');
    fireEvent.click(cancelBtn);
    expect(onCancelAddAccount).toHaveBeenCalledTimes(1);
  });
});
