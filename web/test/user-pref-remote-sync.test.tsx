/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/preact';
import {
  NON_DEVELOPER_MODE_PREF_KEY,
  NON_DEVELOPER_MODE_PREF_VALUES,
  USER_PREF_CHANGED_WS_TYPE,
} from '@shared/non-developer-mode.js';
import {
  __resetRemotePrefRevisionsForTests,
  applyRemoteUserPrefChanged,
  configureExpectedUserId,
  onUserPrefChanged,
} from '../src/api.js';
import { useNonDeveloperMode } from '../src/hooks/useNonDeveloperMode.js';
import { __resetPrefCacheForTests } from '../src/hooks/usePref.js';
import { WsClient } from '../src/ws-client.js';

function ModeProbe() {
  const { enabled, loaded } = useNonDeveloperMode();
  return <div data-testid="mode" data-loaded={String(loaded)}>{enabled ? 'non_developer' : 'developer'}</div>;
}

describe('user_pref.changed live WebSocket sync & account isolation', () => {
  beforeEach(() => {
    __resetPrefCacheForTests();
    __resetRemotePrefRevisionsForTests();
    configureExpectedUserId('user-a');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      value: NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
  });

  afterEach(() => {
    __resetPrefCacheForTests();
    __resetRemotePrefRevisionsForTests();
    configureExpectedUserId(null);
    vi.unstubAllGlobals();
  });

  it('isolates dual-account sockets and per-account revisions without cross-account overwrite or poisoning', async () => {
    const events: Array<{ key: string; value: unknown; source: string }> = [];
    const unsub = onUserPrefChanged((key, value, meta) => {
      events.push({ key, value, source: meta.source });
    });
    try {
      const { getByTestId } = render(<ModeProbe />);
      await waitFor(() => expect(getByTestId('mode').getAttribute('data-loaded')).toBe('true'));
      expect(getByTestId('mode').textContent).toBe('developer');

      const clientA = new WsClient('ws://localhost/a', 'srv-a');
      const clientB = new WsClient('ws://localhost/b', 'srv-b', { accountUserId: 'user-b' });

      // Account A revision 10 -> non_developer applies immediately
      (clientA as unknown as { dispatch: (msg: unknown) => void }).dispatch({
        type: USER_PREF_CHANGED_WS_TYPE,
        key: NON_DEVELOPER_MODE_PREF_KEY,
        value: NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER,
        userId: 'user-a',
        revision: 10,
      });
      await waitFor(() => expect(getByTestId('mode').textContent).toBe('non_developer'));
      expect(events[events.length - 1]).toEqual({
        key: NON_DEVELOPER_MODE_PREF_KEY,
        value: NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER,
        source: 'broadcast',
      });

      // Account B secondary socket revision 50 -> MUST NOT overwrite Account A or poison A's revision
      const countBeforeB = events.length;
      (clientB as unknown as { dispatch: (msg: unknown) => void }).dispatch({
        type: USER_PREF_CHANGED_WS_TYPE,
        key: NON_DEVELOPER_MODE_PREF_KEY,
        value: NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER,
        revision: 50,
      });
      expect(events).toHaveLength(countBeforeB);
      expect(getByTestId('mode').textContent).toBe('non_developer');

      // Account A revision 11 -> developer MUST still apply (not blocked by B's revision 50!)
      (clientA as unknown as { dispatch: (msg: unknown) => void }).dispatch({
        type: USER_PREF_CHANGED_WS_TYPE,
        key: NON_DEVELOPER_MODE_PREF_KEY,
        value: NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER,
        userId: 'user-a',
        revision: 11,
      });
      await waitFor(() => expect(getByTestId('mode').textContent).toBe('developer'));

      // Stale Account A revision 10 -> rejected
      expect(applyRemoteUserPrefChanged(NON_DEVELOPER_MODE_PREF_KEY, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER, {
        accountUserId: 'user-a',
        revision: 10,
      })).toBe(false);
      expect(getByTestId('mode').textContent).toBe('developer');

      // Switch active account to B -> B's own revision 50 applies independently
      configureExpectedUserId('user-b');
      expect(applyRemoteUserPrefChanged(NON_DEVELOPER_MODE_PREF_KEY, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER, {
        accountUserId: 'user-b',
        revision: 50,
      })).toBe(true);
      await waitFor(() => expect(getByTestId('mode').textContent).toBe('non_developer'));

      // While on B, A's frame (even higher revision 99) is ignored
      expect(applyRemoteUserPrefChanged(NON_DEVELOPER_MODE_PREF_KEY, NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER, {
        accountUserId: 'user-a',
        revision: 99,
      })).toBe(false);
      expect(getByTestId('mode').textContent).toBe('non_developer');
    } finally {
      unsub();
    }
  });
});
