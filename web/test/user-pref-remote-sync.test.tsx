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
import { applyRemoteUserPrefChanged, onUserPrefChanged } from '../src/api.js';
import { useNonDeveloperMode } from '../src/hooks/useNonDeveloperMode.js';
import { __resetPrefCacheForTests } from '../src/hooks/usePref.js';
import { WsClient } from '../src/ws-client.js';

function ModeProbe() {
  const { enabled, loaded } = useNonDeveloperMode();
  return <div data-testid="mode" data-loaded={String(loaded)}>{enabled ? 'non_developer' : 'developer'}</div>;
}

describe('user_pref.changed live WebSocket sync', () => {
  beforeEach(() => {
    __resetPrefCacheForTests();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      value: NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
  });

  afterEach(() => {
    __resetPrefCacheForTests();
    vi.unstubAllGlobals();
  });

  it('updates mounted useNonDeveloperMode immediately on user_pref.changed WS frame and ignores stale revisions', async () => {
    const events: Array<{ key: string; value: unknown; source: string }> = [];
    const unsub = onUserPrefChanged((key, value, meta) => {
      events.push({ key, value, source: meta.source });
    });
    try {
      const { getByTestId } = render(<ModeProbe />);
      await waitFor(() => expect(getByTestId('mode').getAttribute('data-loaded')).toBe('true'));
      expect(getByTestId('mode').textContent).toBe('developer');

      const client = new WsClient('ws://localhost/test');
      (client as unknown as { dispatch: (msg: unknown) => void }).dispatch({
        type: USER_PREF_CHANGED_WS_TYPE,
        key: NON_DEVELOPER_MODE_PREF_KEY,
        value: NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER,
        revision: 10,
      });

      await waitFor(() => expect(getByTestId('mode').textContent).toBe('non_developer'));
      expect(events[events.length - 1]).toEqual({
        key: NON_DEVELOPER_MODE_PREF_KEY,
        value: NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER,
        source: 'broadcast',
      });

      // Stale lower-revision push must be ignored.
      expect(applyRemoteUserPrefChanged(NON_DEVELOPER_MODE_PREF_KEY, NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER, 5)).toBe(false);
      expect(getByTestId('mode').textContent).toBe('non_developer');

      // Newer revision flips back to developer immediately.
      expect(applyRemoteUserPrefChanged(NON_DEVELOPER_MODE_PREF_KEY, NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER, 11)).toBe(true);
      await waitFor(() => expect(getByTestId('mode').textContent).toBe('developer'));
    } finally {
      unsub();
    }
  });
});
