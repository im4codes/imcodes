/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ORG_UNIT_WS } from '@shared/org-units.js';
import { ORG_DISPATCH_WS_MSG } from '@shared/org-dispatches.js';

const mockHandleOrgUnitsWsChanged = vi.fn();
const mockHandleOrgDispatchesWsUpdated = vi.fn();

vi.mock('../src/stores/org-units-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/stores/org-units-store.js')>();
  return {
    ...actual,
    handleOrgUnitsWsChanged: (...args: unknown[]) => mockHandleOrgUnitsWsChanged(...args),
  };
});

vi.mock('../src/stores/org-dispatches-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/stores/org-dispatches-store.js')>();
  return {
    ...actual,
    handleOrgDispatchesWsUpdated: (...args: unknown[]) => mockHandleOrgDispatchesWsUpdated(...args),
  };
});

import { configure, configureExpectedUserId } from '../src/api.js';
import { WsClient } from '../src/ws-client.js';
import { getCurrentAuthScopeKey } from '../src/stores/auth-scope.js';

function dispatchInternal(client: WsClient, msg: unknown): void {
  (client as unknown as { dispatch(m: unknown): void }).dispatch(msg);
}

describe('WsClient org-units and org-dispatches live push auth scope', () => {
  beforeEach(() => {
    mockHandleOrgUnitsWsChanged.mockReset();
    mockHandleOrgDispatchesWsUpdated.mockReset();
    configure('https://relay-primary.example');
    configureExpectedUserId('usr_primary');
  });

  afterEach(() => {
    configureExpectedUserId(null);
    configure('');
    vi.restoreAllMocks();
  });

  it('passes accountUserId undefined on primary socket so auth-scope resolves to the signed-in user', () => {
    const primaryWs = new WsClient('https://relay-primary.example', 'srv-1');
    expect(primaryWs.getAccountUserId()).toBeNull();

    const unitsMsg = { type: ORG_UNIT_WS.CHANGED, version: 7 };
    const dispatchMsg = { type: ORG_DISPATCH_WS_MSG, dispatchId: 'od_1' };

    dispatchInternal(primaryWs, unitsMsg);
    dispatchInternal(primaryWs, dispatchMsg);

    expect(mockHandleOrgUnitsWsChanged).toHaveBeenCalledWith(unitsMsg, {
      relayOrigin: null,
      accountUserId: undefined,
    });
    expect(mockHandleOrgDispatchesWsUpdated).toHaveBeenCalledWith(dispatchMsg, {
      relayOrigin: null,
      accountUserId: undefined,
    });

    // Passing undefined resolves to the signed-in user's scope bucket, NOT anonymous "".
    const passedUnitsScope = mockHandleOrgUnitsWsChanged.mock.calls[0]![1] as { relayOrigin: null; accountUserId: undefined };
    expect(getCurrentAuthScopeKey(passedUnitsScope.relayOrigin, passedUnitsScope.accountUserId))
      .toBe(getCurrentAuthScopeKey(null, 'usr_primary'));
    expect(getCurrentAuthScopeKey(passedUnitsScope.relayOrigin, passedUnitsScope.accountUserId))
      .not.toBe(getCurrentAuthScopeKey(null, null));

    const passedDispatchScope = mockHandleOrgDispatchesWsUpdated.mock.calls[0]![1] as { relayOrigin: null; accountUserId: undefined };
    expect(getCurrentAuthScopeKey(passedDispatchScope.relayOrigin, passedDispatchScope.accountUserId))
      .toBe(getCurrentAuthScopeKey(null, 'usr_primary'));
  });

  it('preserves explicit companion accountUserId and ignores external relay and share sockets', () => {
    const companionWs = new WsClient('https://relay-primary.example', 'srv-1', {
      accountUserId: 'usr_companion',
    });
    const unitsMsg = { type: ORG_UNIT_WS.CHANGED, version: 8 };
    const dispatchMsg = { type: ORG_DISPATCH_WS_MSG, dispatchId: 'od_2' };

    dispatchInternal(companionWs, unitsMsg);
    dispatchInternal(companionWs, dispatchMsg);

    expect(mockHandleOrgUnitsWsChanged).toHaveBeenCalledWith(unitsMsg, {
      relayOrigin: null,
      accountUserId: 'usr_companion',
    });
    expect(mockHandleOrgDispatchesWsUpdated).toHaveBeenCalledWith(dispatchMsg, {
      relayOrigin: null,
      accountUserId: 'usr_companion',
    });

    // Companion scope must stay strictly isolated from primary user bucket.
    expect(getCurrentAuthScopeKey(null, 'usr_companion'))
      .not.toBe(getCurrentAuthScopeKey(null, 'usr_primary'));

    mockHandleOrgUnitsWsChanged.mockReset();
    mockHandleOrgDispatchesWsUpdated.mockReset();

    const relayWs = new WsClient('https://relay-primary.example', 'srv-1', {
      externalRelayOrigin: 'https://relay-b.example',
    });
    dispatchInternal(relayWs, unitsMsg);
    dispatchInternal(relayWs, dispatchMsg);

    const shareWs = new WsClient('https://relay-primary.example', 'srv-1', {
      shareTarget: { token: 'sh_1' } as never,
    });
    dispatchInternal(shareWs, unitsMsg);
    dispatchInternal(shareWs, dispatchMsg);

    expect(mockHandleOrgUnitsWsChanged).not.toHaveBeenCalled();
    expect(mockHandleOrgDispatchesWsUpdated).not.toHaveBeenCalled();
  });
});
