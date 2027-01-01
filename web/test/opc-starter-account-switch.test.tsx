/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/preact';
import { ORG_UNIT_KINDS } from '@shared/org-units.js';
import type { WsClient } from '../src/ws-client.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

import { ChatView } from '../src/components/ChatView.js';
import { __resetOrgUnitsStoreForTests, applyOrgUnitsSnapshot } from '../src/stores/org-units-store.js';
import { __resetOpcOnboardingGateForTests } from '../src/components/opc/opc-onboarding-gate.js';

function makeWs(serverId: string, accountUserId: string | undefined): WsClient {
  return {
    connected: true,
    targetsServer: (sid: string) => sid === serverId,
    getServerId: () => serverId,
    getExternalRelayOrigin: () => null,
    getExplicitAccountUserId: () => accountUserId,
    onMessage: () => () => {},
    send: () => {},
  } as unknown as WsClient;
}

describe('OPC empty starter gate during cross-account / cross-server switches', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'acct-a', baseUrl: window.location.origin }));
    __resetOpcOnboardingGateForTests();
    __resetOrgUnitsStoreForTests();
  });

  afterEach(() => {
    cleanup();
  });

  it('never flashes generic wizard for account B subordinate dept while WS target is still unresolved or transitioning from A', async () => {
    // Account A has a loaded EMPTY org snapshot (would normally trigger generic wizard).
    applyOrgUnitsSnapshot(
      { version: 1, updatedAt: 1000, units: [], bindings: [] },
      { accountUserId: 'acct-a' },
    );
    // Account B has a subordinate OPC department (must NEVER show any onboarding card).
    applyOrgUnitsSnapshot(
      {
        version: 1,
        updatedAt: 1000,
        units: [
          {
            id: 'u_hq_b',
            userId: 'acct-b',
            parentId: null,
            kind: ORG_UNIT_KINDS.GROUP,
            name: 'B Chairman Office',
            icon: null,
            sortOrder: 0,
            headServerId: 'srv-b',
            headSessionKey: 'deck_hq_brain',
            identityContent: '',
            identityHash: '',
            identityRevision: 1,
            createdAt: 1000,
            updatedAt: 1000,
          },
          {
            id: 'u_sales_b',
            userId: 'acct-b',
            parentId: 'u_hq_b',
            kind: ORG_UNIT_KINDS.DEPARTMENT,
            name: 'B Sales Dept',
            icon: null,
            sortOrder: 10,
            headServerId: 'srv-b',
            headSessionKey: 'deck_sales_brain',
            identityContent: '',
            identityHash: '',
            identityRevision: 1,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
        bindings: [],
      },
      { accountUserId: 'acct-b' },
    );

    const wsA = makeWs('srv-a', 'acct-a');
    const wsB = makeWs('srv-b', 'acct-b');

    // Step 1: switching to srv-b while ws still points to srv-a -> matchedWs is null, resolvedAccountReady=false!
    const view = render(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv-b"
        sessionId="deck_sales_brain"
        ws={wsA}
        sessions={[{ name: 'deck_sales_brain', project: 'sales', role: 'brain', state: 'idle' }] as never}
        onStarterPrompt={() => true}
        hideFilePanel={true}
        hideTaskPairPanel={true}
      />,
    );
    expect(view.queryByTestId('chat-starter-card')).toBeNull();
    expect(view.queryByTestId('chat-starter-skip')).toBeNull();
    expect(view.queryByTestId('opc-chairman-starter')).toBeNull();

    // Step 2: ws updates to srv-b (account B resolved) -> still MUST show no card!
    view.rerender(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv-b"
        sessionId="deck_sales_brain"
        ws={wsB}
        sessions={[{ name: 'deck_sales_brain', project: 'sales', role: 'brain', state: 'idle' }] as never}
        onStarterPrompt={() => true}
        hideFilePanel={true}
        hideTaskPairPanel={true}
      />,
    );
    await waitFor(() => {
      expect(view.queryByTestId('chat-starter-card')).toBeNull();
      expect(view.queryByTestId('chat-starter-skip')).toBeNull();
      expect(view.queryByTestId('opc-chairman-starter')).toBeNull();
    });
  });
});
