/** @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNativeProUnlocked } from '../src/hooks/useNativeProUnlocked.js';
import { PRO_ENTITLEMENT_CHANGED_EVENT } from '../src/pro-extension.js';

function Harness({ explicit }: { explicit?: boolean }) {
  const unlocked = useNativeProUnlocked(explicit);
  return <div data-testid="pro-flag">{String(unlocked)}</div>;
}

describe('useNativeProUnlocked', () => {
  beforeEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('keeps newer false event or newer false status read over stale slow true responses', async () => {
    const resolvers: Array<(res: { unlocked: boolean; verified: boolean; isTrialEligible: boolean }) => void> = [];
    const getProStatus = vi.fn(
      () =>
        new Promise<{ unlocked: boolean; verified: boolean; isTrialEligible: boolean }>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { getProStatus } },
    });

    render(<Harness />);
    await waitFor(() => expect(getProStatus).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('pro-flag').textContent).toBe('false');

    // Empty detail triggers a newer refresh (#2)
    await act(async () => {
      window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, { detail: {} }));
    });
    await waitFor(() => expect(getProStatus).toHaveBeenCalledTimes(2));

    // Newer read #2 resolves unlocked=true, then superseded read #1 resolves unlocked=false -> stays true
    await act(async () => {
      resolvers[1]!({ unlocked: true, verified: true, isTrialEligible: false });
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('pro-flag').textContent).toBe('true');
    });

    await act(async () => {
      resolvers[0]!({ unlocked: false, verified: true, isTrialEligible: false });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('pro-flag').textContent).toBe('true');

    // Trigger read #3, then revoke explicitly via event before #3 resolves true -> stays false
    await act(async () => {
      window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, { detail: {} }));
    });
    await waitFor(() => expect(getProStatus).toHaveBeenCalledTimes(3));

    await act(async () => {
      window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, { detail: { unlocked: false, active: false } }));
    });
    expect(screen.getByTestId('pro-flag').textContent).toBe('false');

    await act(async () => {
      resolvers[2]!({ unlocked: true, verified: true, isTrialEligible: false });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('pro-flag').textContent).toBe('false');
  });
});
