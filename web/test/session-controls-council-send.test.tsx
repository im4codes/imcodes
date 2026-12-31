/**
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADVISORY_COUNCIL_WIRE_MSG,
  type AdvisoryCouncilConfig,
} from '@shared/advisory-council.js';
import {
  QUICK_COLLAB_API_PATH,
  QUICK_COLLAB_SEND_STATUS,
  buildQuickCollabCouncilComposerReference,
} from '@shared/quick-collab-agents.js';

const { relayApiFetchMock, fetchCouncilMock, mockPrimaryBaseUrl } = vi.hoisted(() => ({
  relayApiFetchMock: vi.fn(),
  fetchCouncilMock: vi.fn(),
  mockPrimaryBaseUrl: { value: 'https://primary-a.example' },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string) => key,
  }),
}));

vi.mock('../src/api.js', () => ({
  apiFetch: vi.fn().mockResolvedValue({}),
  getApiBaseUrl: () => mockPrimaryBaseUrl.value,
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  fetchSupervisorDefaults: vi.fn().mockResolvedValue(null),
  getUserPref: vi.fn().mockResolvedValue(null),
  onUserPrefChanged: vi.fn(() => () => {}),
  patchSession: vi.fn().mockResolvedValue(undefined),
  patchSessionSupervision: vi.fn().mockResolvedValue(null),
  patchSubSession: vi.fn().mockResolvedValue(undefined),
  saveSessionSupervisorDefaults: vi.fn(async (_s: string, _n: string, v: unknown) => v),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  sendSessionViaHttp: vi.fn().mockResolvedValue(undefined),
  uploadFile: vi.fn(),
}));

vi.mock('../src/api/advisory-council.js', () => ({
  fetchAdvisoryCouncilConfig: (...args: unknown[]) => fetchCouncilMock(...args),
}));

vi.mock('../src/multi-relay.js', async () => {
  const actual = await vi.importActual<typeof import('../src/multi-relay.js')>('../src/multi-relay.js');
  return {
    ...actual,
    relayApiFetch: (...args: unknown[]) => relayApiFetchMock(...args),
  };
});

vi.mock('../src/components/AtPicker.js', () => ({ AtPicker: () => null }));
vi.mock('../src/components/CommandPicker.js', () => ({ CommandPicker: () => null }));
vi.mock('../src/components/VoiceInput.js', () => ({ isAvailable: () => false, VoiceInput: () => null }));
vi.mock('../src/components/SessionIdentityTabs.js', () => ({ SessionIdentityTabs: () => null }));

import { SessionControls, readComposerElementText } from '../src/components/SessionControls.js';
import { __resetQuickCollabAgentsCacheForTests } from '../src/hooks/useQuickCollabAgents.js';
import { __resetAdvisoryCouncilStoreForTests } from '../src/stores/advisory-council-store.js';
import { setFileRelayUser } from '../src/r2-relay-preference.js';

function makeWs() {
  const handlers = new Set<(msg: Record<string, unknown>) => void>();
  return {
    connected: true,
    send: vi.fn(),
    sendRaw: vi.fn(),
    onMessage: vi.fn((fn: (msg: Record<string, unknown>) => void) => {
      handlers.add(fn);
      return () => handlers.delete(fn);
    }),
    emit: (msg: Record<string, unknown>) => {
      for (const h of handlers) h(msg);
    },
    getSnapshot: vi.fn(() => ({ connected: true })),
    subscribe: vi.fn(() => () => {}),
    getServerId: vi.fn(() => 'srv-host'),
  };
}

const quickData = {
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(),
  addCommand: vi.fn(),
  addPhrase: vi.fn(),
  removeHistory: vi.fn(),
  removeCommand: vi.fn(),
  removePhrase: vi.fn(),
  updateCommand: vi.fn(),
  updatePhrase: vi.fn(),
};

const councilConfigWithAdvisor: AdvisoryCouncilConfig = {
  templateId: 'ops_infra_2',
  slots: [
    {
      slotId: 'slot_1',
      roleKey: 'risk_auditor',
      roleLabel: 'Risk Advisor',
      agentType: 'codex-sdk',
      sessionName: 'deck_sub_adv1',
    },
  ],
  defaultVisibility: 'blind',
  timeoutSec: 75,
  updatedAt: 1000,
};

beforeEach(() => {
  __resetQuickCollabAgentsCacheForTests();
  __resetAdvisoryCouncilStoreForTests();
  relayApiFetchMock.mockReset();
  fetchCouncilMock.mockReset();
  mockPrimaryBaseUrl.value = 'https://primary-a.example';
  setFileRelayUser('user-a');
});

afterEach(() => {
  cleanup();
  setFileRelayUser(null);
  vi.restoreAllMocks();
});

describe('SessionControls broadcast empty-group guard and fresh async dependencies', () => {
  it('blocks empty @council (capsule & plain) and empty @all, keeps draft, and never falls back to host send', async () => {
    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents`)) return { agents: [] };
      return {};
    });
    fetchCouncilMock.mockResolvedValue({ config: { ...councilConfigWithAdvisor, slots: [] } });

    const ws = makeWs();
    const onSend = vi.fn();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={{ name: 'deck_app_brain', project: 'app', role: 'brain', agentType: 'claude-code', state: 'idle' } as any}
        connected
        serverId="srv-host"
        quickData={quickData as any}
        onSend={onSend}
      />,
    );
    const input = view.container.querySelector('.controls-input[contenteditable="true"]') as HTMLDivElement;

    // 1. Empty @council capsule
    const capsule = buildQuickCollabCouncilComposerReference('council');
    input.textContent = `${capsule} review this`;
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(view.container.textContent).toContain('advisoryCouncil.error_empty_council');
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(readComposerElementText(input)).toContain('review this');

    // 2. Empty plain @council
    input.textContent = '@council review plain';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(view.container.textContent).toContain('advisoryCouncil.error_empty_council');
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(readComposerElementText(input)).toContain('review plain');

    // 3. Empty plain @all (even after council advisor arrives via WS)
    await act(async () => {
      ws.emit({
        type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_UPDATED,
        serverId: 'srv-host',
        sessionName: 'deck_app_brain',
        config: councilConfigWithAdvisor,
      });
    });
    input.textContent = '@all team update';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(view.container.textContent).toContain('quick_collab.error_empty_roster');
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(readComposerElementText(input)).toContain('team update');
    expect(relayApiFetchMock.mock.calls.some(([, p]) => String(p).startsWith(`${QUICK_COLLAB_API_PATH}/send`))).toBe(false);
  });

  it('sends @council immediately after async advisory_council.config_updated without stale closure deps', async () => {
    const sendPayloads: Array<Record<string, unknown>> = [];
    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string, init?: { method?: string; body?: string }) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents`)) return { agents: [] };
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/send`) && init?.method === 'POST') {
        sendPayloads.push(JSON.parse(init.body ?? '{}') as Record<string, unknown>);
        return {
          correlationId: 'qcc_council_test',
          threadId: 'qct_test',
          isCouncil: true,
          results: [{ serverId: 'srv-host', sessionKey: 'deck_sub_adv1', alias: 'Risk Advisor', status: QUICK_COLLAB_SEND_STATUS.DELIVERED }],
        };
      }
      return {};
    });
    fetchCouncilMock.mockResolvedValue({ config: { ...councilConfigWithAdvisor, slots: [] } });

    const ws = makeWs();
    const onSend = vi.fn();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={{ name: 'deck_app_brain', project: 'app', role: 'brain', agentType: 'claude-code', state: 'idle' } as any}
        connected
        serverId="srv-host"
        quickData={quickData as any}
        subSessions={[{ sessionName: 'deck_sub_adv1', label: 'Risk Advisor', state: 'idle', parentSession: 'deck_app_brain' }] as any}
        onSend={onSend}
      />,
    );
    const input = view.container.querySelector('.controls-input[contenteditable="true"]') as HTMLDivElement;

    // Initially empty config -> blocked.
    input.textContent = '@council async check';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(view.container.textContent).toContain('advisoryCouncil.error_empty_council');
    });
    expect(sendPayloads).toHaveLength(0);

    // Async config arrives via WS -> pressing Enter immediately routes to council (no stale callback!).
    await act(async () => {
      ws.emit({
        type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_UPDATED,
        serverId: 'srv-host',
        sessionName: 'deck_app_brain',
        config: councilConfigWithAdvisor,
      });
    });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(sendPayloads).toHaveLength(1);
    });
    expect(sendPayloads[0]!.council).toBe(true);
    expect(sendPayloads[0]!.all).toBeUndefined();
    expect(sendPayloads[0]!.body).toBe('async check');
    expect(onSend).not.toHaveBeenCalled();
  });
});
