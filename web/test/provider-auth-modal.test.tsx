import { fireEvent, render } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_AUTH_MSG,
  PROVIDER_AUTH_STATUS,
  TRAE_AUTH_ACCOUNT_TYPES,
  type ProviderAuthStateMessage,
} from '@shared/provider-auth.js';
import { TRAE_CLI_PROVIDER_ID } from '@shared/trae-cli.js';
import { CODEBUDDY_PROVIDER_IDS } from '@shared/codebuddy.js';
import { ProviderAuthModal } from '../src/components/ProviderAuthModal.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
  }),
}));

describe('ProviderAuthModal TRAE account-type picker', () => {
  it('renders Personal and Enterprise choices when needsAccountType is true, hides QR/link/code, and transitions after selection', () => {
    const onSelectAccountType = vi.fn();
    const onSubmitCode = vi.fn();
    const onCancel = vi.fn();
    const onRetry = vi.fn();
    const onClose = vi.fn();

    const waitingState: ProviderAuthStateMessage = {
      type: PROVIDER_AUTH_MSG.STATE,
      flowId: 'pauth_trae_1',
      agentId: TRAE_CLI_PROVIDER_ID,
      status: PROVIDER_AUTH_STATUS.AWAITING_USER,
      needsAccountType: true,
      sessionName: 'deck_demo_brain',
      authUrl: 'https://www.trae.cn/should-stay-hidden',
      needsCodeInput: true,
      updatedAt: 1,
    };

    const { getByTestId, queryByTestId, rerender } = render(
      <ProviderAuthModal
        state={waitingState}
        onSubmitCode={onSubmitCode}
        onSelectAccountType={onSelectAccountType}
        onCancel={onCancel}
        onRetry={onRetry}
        onClose={onClose}
      />,
    );

    expect(getByTestId('provider-auth-status').textContent).toContain('provider_auth.status.select_account_type');
    expect(getByTestId('provider-auth-account-types')).toBeTruthy();
    expect(queryByTestId('provider-auth-qr-box')).toBeNull();
    expect(queryByTestId('provider-auth-open-link')).toBeNull();
    expect(queryByTestId('provider-auth-code-form')).toBeNull();

    fireEvent.click(getByTestId('provider-auth-account-personal'));
    expect(onSelectAccountType).toHaveBeenCalledWith(
      TRAE_CLI_PROVIDER_ID,
      TRAE_AUTH_ACCOUNT_TYPES.PERSONAL,
      'deck_demo_brain',
    );
    fireEvent.click(getByTestId('provider-auth-account-enterprise'));
    expect(onSelectAccountType).toHaveBeenCalledWith(
      TRAE_CLI_PROVIDER_ID,
      TRAE_AUTH_ACCOUNT_TYPES.ENTERPRISE,
      'deck_demo_brain',
    );

    // Once daemon clears needsAccountType and emits authUrl + needsCodeInput, picker disappears and link/code appear.
    rerender(
      <ProviderAuthModal
        state={{
          ...waitingState,
          needsAccountType: undefined,
          accountType: TRAE_AUTH_ACCOUNT_TYPES.PERSONAL,
          authUrl: 'https://www.trae.cn/authorization?state=ok',
          needsCodeInput: true,
        }}
        onSubmitCode={onSubmitCode}
        onSelectAccountType={onSelectAccountType}
        onCancel={onCancel}
        onRetry={onRetry}
        onClose={onClose}
      />,
    );
    expect(queryByTestId('provider-auth-account-types')).toBeNull();
    expect(getByTestId('provider-auth-open-link').getAttribute('href')).toBe('https://www.trae.cn/authorization?state=ok');
    expect(getByTestId('provider-auth-code-form')).toBeTruthy();

    // Terminal failure Retry calls onRetry with (agentId, sessionName) and no accountType.
    rerender(
      <ProviderAuthModal
        state={{
          type: PROVIDER_AUTH_MSG.STATE,
          flowId: 'pauth_trae_1',
          agentId: TRAE_CLI_PROVIDER_ID,
          status: PROVIDER_AUTH_STATUS.FAILED,
          sessionName: 'deck_demo_brain',
          error: 'boom',
          updatedAt: 2,
        }}
        onSubmitCode={onSubmitCode}
        onSelectAccountType={onSelectAccountType}
        onCancel={onCancel}
        onRetry={onRetry}
        onClose={onClose}
      />,
    );
    fireEvent.click(getByTestId('provider-auth-retry-btn'));
    expect(onRetry).toHaveBeenCalledWith(TRAE_CLI_PROVIDER_ID, 'deck_demo_brain');
    expect(onRetry.mock.calls[0]).toHaveLength(2);
  });

  it('never renders account-type picker for non-TRAE providers', () => {
    const { queryByTestId } = render(
      <ProviderAuthModal
        state={{
          type: PROVIDER_AUTH_MSG.STATE,
          flowId: 'pauth_cb_1',
          agentId: CODEBUDDY_PROVIDER_IDS.CHINA,
          status: PROVIDER_AUTH_STATUS.AWAITING_USER,
          authUrl: 'https://copilot.tencent.com/login',
          updatedAt: 1,
        }}
        onSubmitCode={vi.fn()}
        onSelectAccountType={vi.fn()}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(queryByTestId('provider-auth-account-types')).toBeNull();
    expect(queryByTestId('provider-auth-open-link')).toBeTruthy();
  });
});
