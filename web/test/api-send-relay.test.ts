/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';

const relayApiFetchMock = vi.fn(async () => undefined);

vi.mock('../src/multi-relay.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/multi-relay.js')>();
  return {
    ...actual,
    relayApiFetch: (...args: unknown[]) => relayApiFetchMock(...(args as [])),
  };
});

import { cancelSessionViaHttp, sendSessionViaHttp } from '../src/api.js';

describe('sendSessionViaHttp / cancelSessionViaHttp external relay routing (Round 1 P0 #1)', () => {
  it('routes externalRelayOrigin sends and cancels through relayApiFetch instead of primary fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    try {
      relayApiFetchMock.mockClear();
      await sendSessionViaHttp(
        'srv-1',
        { sessionName: 'deck_cd_brain', text: 'ext-send' },
        { externalRelayOrigin: 'https://relay-b.example' },
      );
      expect(relayApiFetchMock).toHaveBeenCalledWith(
        'https://relay-b.example',
        '/api/server/srv-1/session/send',
        { method: 'POST', body: JSON.stringify({ sessionName: 'deck_cd_brain', text: 'ext-send' }) },
      );
      expect(fetchSpy).not.toHaveBeenCalled();

      relayApiFetchMock.mockClear();
      await cancelSessionViaHttp(
        'srv-1',
        { sessionName: 'deck_cd_brain', commandId: 'cmd-1' },
        { externalRelayOrigin: 'https://relay-b.example' },
      );
      expect(relayApiFetchMock).toHaveBeenCalledWith(
        'https://relay-b.example',
        '/api/server/srv-1/session/cancel',
        { method: 'POST', body: JSON.stringify({ sessionName: 'deck_cd_brain', commandId: 'cmd-1' }) },
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
