/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QUICK_COLLAB_API_PATH,
  QUICK_COLLAB_SEND_STATUS,
  buildQuickCollabComposerReference,
  type QuickCollabAgentDto,
  type QuickCollabCandidatesResponse,
} from '@shared/quick-collab-agents.js';

const { relayApiFetchMock, mockPrimaryBaseUrl } = vi.hoisted(() => ({
  relayApiFetchMock: vi.fn(),
  mockPrimaryBaseUrl: { value: 'https://primary-a.example' },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, opts?: string | Record<string, unknown>) => {
      if (typeof opts === 'string') return opts;
      if (opts?.count !== undefined) return `${key}:${String(opts.count)}`;
      if (opts?.max !== undefined) return `${key}:${String(opts.max)}`;
      if (opts?.target) return `${key}:${String(opts.target)}`;
      if (opts?.server) return `${key}:${String(opts.server)}`;
      return key;
    },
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

vi.mock('../src/multi-relay.js', async () => {
  const actual = await vi.importActual<typeof import('../src/multi-relay.js')>('../src/multi-relay.js');
  return {
    ...actual,
    relayApiFetch: (...args: unknown[]) => relayApiFetchMock(...args),
  };
});

vi.mock('../src/components/AtPicker.js', () => ({
  AtPicker: ({
    visible,
    onOpenQuickCollabManager,
  }: {
    visible: boolean;
    onOpenQuickCollabManager?: () => void;
  }) => (visible ? (
    <div data-testid="mock-at-picker">
      <button
        type="button"
        data-testid="mock-at-picker-open-manager"
        onClick={() => onOpenQuickCollabManager?.()}
      >
        +
      </button>
    </div>
  ) : null),
}));

vi.mock('../src/components/CommandPicker.js', () => ({ CommandPicker: () => null }));
vi.mock('../src/components/VoiceInput.js', () => ({ isAvailable: () => false, VoiceInput: () => null }));
vi.mock('../src/components/SessionIdentityTabs.js', () => ({ SessionIdentityTabs: () => null }));
vi.mock('../src/components/QuickCollabAgentsModal.js', async () => {
  const actual = await vi.importActual<typeof import('../src/components/QuickCollabAgentsModal.js')>(
    '../src/components/QuickCollabAgentsModal.js',
  );
  return actual;
});

import { QuickCollabAgentsModal } from '../src/components/QuickCollabAgentsModal.js';
import { SessionControls, readComposerElementText } from '../src/components/SessionControls.js';
import { __resetQuickCollabAgentsCacheForTests } from '../src/hooks/useQuickCollabAgents.js';
import { setFileRelayUser } from '../src/r2-relay-preference.js';

function makeAgent(overrides: Partial<QuickCollabAgentDto> = {}): QuickCollabAgentDto {
  return {
    id: 'ag-1',
    hostServerId: 'srv-host',
    hostSessionKey: 'deck_app_brain',
    targetServerId: 'srv-host',
    targetSessionKey: 'deck_ops_brain',
    targetSessionId: 'ops-1',
    targetKind: 'main',
    customAlias: null,
    effectiveAlias: 'Host:Ops',
    defaultName: 'Host:Ops',
    serverName: 'Host',
    sessionLabel: 'Ops',
    projectName: 'ops',
    subLabel: null,
    parentSession: null,
    online: true,
    missing: false,
    state: 'idle',
    agentType: 'codex-sdk',
    sortOrder: 0,
    ...overrides,
  };
}

function makeWs() {
  return {
    connected: true,
    send: vi.fn(),
    sendSessionMessage: vi.fn(),
    sendSessionCommand: vi.fn(),
    sendFileChunk: vi.fn(),
    onMessage: vi.fn(() => () => {}),
    onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
    getDaemonCapabilitySnapshot: vi.fn(() => null),
    isDaemonCapabilityStale: vi.fn(() => false),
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

beforeEach(() => {
  __resetQuickCollabAgentsCacheForTests();
  relayApiFetchMock.mockReset();
  mockPrimaryBaseUrl.value = 'https://primary-a.example';
  setFileRelayUser('user-a');
});

afterEach(() => {
  cleanup();
  setFileRelayUser(null);
  vi.restoreAllMocks();
});

describe('QuickCollabAgentsModal dedup, worker filtering & direct @ mention', () => {
  it('deduplicates version-skew deck_sub_* entries in both orderings and across buckets, filters deck_*_wN workers, and keeps tab counts accurate', async () => {
    const candidates: QuickCollabCandidatesResponse = {
      currentSubs: [
        {
          serverId: 'srv-host', serverName: 'Host', online: false,
          sessionKey: 'deck_sub_cur_1', sessionId: 'cur_1', kind: 'sub',
          sessionLabel: 'App', projectName: 'app', subLabel: 'CurBot',
          parentSession: 'deck_app_brain', state: 'idle', agentType: 'codex-sdk',
          defaultName: 'Host:App:CurBot', alreadyAdded: false,
        },
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_sub_w1', sessionId: 'w1_sub', kind: 'sub',
          sessionLabel: 'App', projectName: 'app', subLabel: 'SubW1',
          parentSession: 'deck_app_brain', state: 'idle', agentType: 'codex-sdk',
          defaultName: 'Host:App:SubW1', alreadyAdded: false,
        },
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_app_w1', sessionId: 'w1', kind: 'main',
          sessionLabel: 'W1', projectName: 'app', subLabel: null,
          parentSession: null, state: 'idle', agentType: 'claude-code',
          defaultName: 'Host:W1', alreadyAdded: false,
        },
      ],
      sameServer: [
        // Cross-bucket version-skew duplicate: fake main projection of deck_sub_cur_1
        // carrying online=true & alreadyAdded=true must merge into currentSubs ONLY.
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_sub_cur_1', sessionId: 'cur_1', kind: 'main',
          sessionLabel: null, projectName: null, subLabel: null,
          parentSession: null, state: 'idle', agentType: 'codex-sdk',
          defaultName: 'Host:deck_sub_cur_1', alreadyAdded: true,
        },
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_ops_brain', sessionId: 'ops1', kind: 'main',
          sessionLabel: 'Ops', projectName: 'ops', subLabel: null,
          parentSession: null, state: 'idle', agentType: 'codex-sdk',
          defaultName: 'Host:Ops', alreadyAdded: false,
        },
        // Version-skew duplicate: fake main FIRST, real parented sub SECOND
        {
          serverId: 'srv-host', serverName: 'Host', online: false,
          sessionKey: 'deck_sub_dup_a', sessionId: 'dup_a', kind: 'main',
          sessionLabel: null, projectName: null, subLabel: null,
          parentSession: null, state: 'idle', agentType: 'codex-sdk',
          defaultName: 'Host:deck_sub_dup_a', alreadyAdded: false,
        },
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_sub_dup_a', sessionId: 'dup_a', kind: 'sub',
          sessionLabel: 'Ops', projectName: 'ops', subLabel: 'DupA',
          parentSession: 'deck_ops_brain', state: 'idle', agentType: 'codex-sdk',
          defaultName: 'Host:Ops:DupA', alreadyAdded: true,
        },
        // Reverse ordering: real parented sub FIRST, fake main SECOND
        {
          serverId: 'srv-host', serverName: 'Host', online: false,
          sessionKey: 'deck_sub_dup_b', sessionId: 'dup_b', kind: 'sub',
          sessionLabel: 'Ops', projectName: 'ops', subLabel: 'DupB',
          parentSession: 'deck_ops_brain', state: 'idle', agentType: 'agy-sdk',
          defaultName: 'Host:Ops:DupB', alreadyAdded: false,
        },
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_sub_dup_b', sessionId: 'dup_b', kind: 'main',
          sessionLabel: null, projectName: null, subLabel: null,
          parentSession: null, state: 'idle', agentType: 'agy-sdk',
          defaultName: 'Host:deck_sub_dup_b', alreadyAdded: true,
        },
        // Legacy labelled worker leaked by older server
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_cd_w132', sessionId: 'w132', kind: 'main',
          sessionLabel: 'Cx132', projectName: 'cd', subLabel: null,
          parentSession: null, state: 'idle', agentType: 'codex',
          defaultName: 'Host:Cx132', alreadyAdded: false,
        },
      ],
      remoteServers: [
        {
          serverId: 'srv-worker-only', serverName: 'Ghost', online: true,
          sessions: [
            {
              serverId: 'srv-worker-only', serverName: 'Ghost', online: true,
              sessionKey: 'deck_ghost_w2', sessionId: 'gw2', kind: 'main',
              sessionLabel: 'GhostW2', projectName: 'ghost', subLabel: null,
              parentSession: null, state: 'idle', agentType: 'codex',
              defaultName: 'Ghost:GhostW2', alreadyAdded: false,
            },
          ],
        },
        {
          serverId: 'srv-rem', serverName: 'Remote', online: true,
          sessions: [
            {
              serverId: 'srv-rem', serverName: 'Remote', online: true,
              sessionKey: 'deck_web_brain', sessionId: 'web1', kind: 'main',
              sessionLabel: 'Web', projectName: 'web', subLabel: null,
              parentSession: null, state: 'idle', agentType: 'agy-sdk',
              defaultName: 'Remote:Web', alreadyAdded: false,
            },
          ],
        },
      ],
    };

    relayApiFetchMock.mockResolvedValue(candidates);

    render(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        agents={[]}
        onClose={vi.fn()}
        onAdd={vi.fn()}
        onUpdate={vi.fn()}
        onRemove={vi.fn()}
        onMention={vi.fn()}
      />,
    );

    // Default open: main-first picks sameServer; currentSubs tab stays visible & collapsed without checking external toggle
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer').textContent).toContain('(1)');
    });
    expect(screen.getByTestId('quick-collab-tab-sameServer').getAttribute('aria-selected')).toBe('true');
    expect((screen.getByTestId('quick-collab-show-subs-toggle') as HTMLInputElement).checked).toBe(false);

    // Switch to currentSubs -> collapsed by default, click toggle to reveal merged CurBot & SubW1
    fireEvent.click(screen.getByTestId('quick-collab-tab-currentSubs'));
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_cur_1')).toBeNull();
    fireEvent.click(screen.getByTestId('quick-collab-current-subs-toggle'));
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_cur_1')).toBeTruthy();

    // Enable showSubSessions to inspect nested external sub-sessions in sameServer
    fireEvent.click(screen.getByTestId('quick-collab-show-subs-toggle'));

    expect(screen.getByTestId('quick-collab-tab-currentSubs').textContent).toContain('(2)');
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_w1')).toBeTruthy();
    // Cross-bucket merge keeps real CurBot in currentSubs with merged online=true & alreadyAdded=true
    const cur1Row = screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_cur_1');
    expect(cur1Row.textContent).toContain('CurBot');
    expect(cur1Row.querySelector('.quick-collab-dot.is-online')).not.toBeNull();
    expect((screen.getByTestId('quick-collab-add-srv-host-deck_sub_cur_1') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('quick-collab-tab-sameServer').textContent).toContain('(1)');
    expect(screen.getByTestId('quick-collab-tab-remoteServers').textContent).toContain('(1)');
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_app_w1')).toBeNull();

    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_cd_w132')).toBeNull();
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_cur_1')).toBeNull();
    expect(screen.queryByTestId('quick-collab-orphan-group-same')).toBeNull();

    fireEvent.click(screen.getByTestId('quick-collab-expand-srv-host-deck_ops_brain'));
    const dupA = screen.getAllByTestId('quick-collab-candidate-srv-host-deck_sub_dup_a');
    const dupB = screen.getAllByTestId('quick-collab-candidate-srv-host-deck_sub_dup_b');
    expect(dupA).toHaveLength(1);
    expect(dupB).toHaveLength(1);
    expect(dupA[0]!.textContent).toContain('DupA');
    expect(dupB[0]!.textContent).toContain('DupB');
    // Both merged alreadyAdded=true
    expect((screen.getByTestId('quick-collab-add-srv-host-deck_sub_dup_a') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('quick-collab-add-srv-host-deck_sub_dup_b') as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders @ button on pinned and all candidate rows across 3 tabs, respects draft/custom alias, disables missing pinned, and never calls onAdd', async () => {
    const pinnedOps = makeAgent({ id: 'ag-ops', customAlias: 'OpsLead', effectiveAlias: 'OpsLead' });
    const pinnedMissing = makeAgent({
      id: 'ag-miss',
      targetServerId: 'srv-old',
      targetSessionKey: 'deck_old_brain',
      effectiveAlias: 'Old',
      missing: true,
    });
    const candidates: QuickCollabCandidatesResponse = {
      currentSubs: [
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_sub_cur', sessionId: 'cur', kind: 'sub',
          sessionLabel: 'App', projectName: 'app', subLabel: 'CurBot',
          parentSession: 'deck_app_brain', state: 'idle', agentType: 'codex-sdk',
          defaultName: 'Host:App:CurBot', alreadyAdded: false,
        },
      ],
      sameServer: [
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_ops_brain', sessionId: 'ops-1', kind: 'main',
          sessionLabel: 'Ops', projectName: 'ops', subLabel: null,
          parentSession: null, state: 'idle', agentType: 'codex-sdk',
          defaultName: 'Host:Ops', alreadyAdded: true,
        },
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_sub_ops_child', sessionId: 'ops_child', kind: 'sub',
          sessionLabel: 'Ops', projectName: 'ops', subLabel: 'DeployBot',
          parentSession: 'deck_ops_brain', state: 'idle', agentType: 'codex-sdk',
          defaultName: 'Host:Ops:DeployBot', alreadyAdded: false,
        },
      ],
      remoteServers: [
        {
          serverId: 'srv-rem', serverName: 'Remote', online: true,
          sessions: [
            {
              serverId: 'srv-rem', serverName: 'Remote', online: true,
              sessionKey: 'deck_web_brain', sessionId: 'web1', kind: 'main',
              sessionLabel: 'Web', projectName: 'web', subLabel: null,
              parentSession: null, state: 'idle', agentType: 'agy-sdk',
              defaultName: 'Remote:Web', alreadyAdded: false,
            },
            {
              serverId: 'srv-rem', serverName: 'Remote', online: true,
              sessionKey: 'deck_sub_rem_qa', sessionId: 'rem_qa', kind: 'sub',
              sessionLabel: 'Web', projectName: 'web', subLabel: 'QABot',
              parentSession: 'deck_web_brain', state: 'idle', agentType: 'agy-sdk',
              defaultName: 'Remote:Web:QABot', alreadyAdded: false,
            },
          ],
        },
      ],
    };

    relayApiFetchMock.mockResolvedValue(candidates);
    const onAdd = vi.fn();
    const onMention = vi.fn();
    const onClose = vi.fn();

    render(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        agents={[pinnedOps, pinnedMissing]}
        onClose={onClose}
        onAdd={onAdd}
        onUpdate={vi.fn()}
        onRemove={vi.fn()}
        onMention={onMention}
      />,
    );

    // Default open: main-first picks sameServer; switch to currentSubs and expand to inspect row
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-mention-srv-host-deck_ops_brain')).toBeTruthy();
    });
    expect(screen.getByTestId('quick-collab-tab-sameServer').getAttribute('aria-selected')).toBe('true');

    // Missing pinned member disables @
    expect((screen.getByTestId('quick-collab-mention-pinned-ag-miss') as HTMLButtonElement).disabled).toBe(true);

    // Pinned member uses custom alias and closes modal
    fireEvent.click(screen.getByTestId('quick-collab-mention-pinned-ag-ops'));
    expect(onMention).toHaveBeenLastCalledWith({
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_ops_brain',
      effectiveAlias: 'OpsLead',
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Enable showSubSessions for later external sub-session expansion on sameServer/remoteServers
    fireEvent.click(screen.getByTestId('quick-collab-show-subs-toggle'));
    fireEvent.click(screen.getByTestId('quick-collab-tab-currentSubs'));
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_cur')).toBeNull();
    fireEvent.click(screen.getByTestId('quick-collab-current-subs-toggle'));
    const curRow = screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_cur');
    fireEvent.input(curRow.querySelector('input')!, { target: { value: '@@@' } });
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_sub_cur'));
    expect(onMention).toHaveBeenLastCalledWith({
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_sub_cur',
      effectiveAlias: 'Host:App:CurBot',
    });

    // Already-added same-server candidate uses pinned effectiveAlias
    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_ops_brain'));
    expect(onMention).toHaveBeenLastCalledWith({
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_ops_brain',
      effectiveAlias: 'OpsLead',
    });

    // Expanded same-server sub with custom draft alias
    fireEvent.click(screen.getByTestId('quick-collab-expand-srv-host-deck_ops_brain'));
    const opsChildRow = screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_ops_child');
    fireEvent.input(opsChildRow.querySelector('input')!, { target: { value: 'My Deploy' } });
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_sub_ops_child'));
    expect(onMention).toHaveBeenLastCalledWith({
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_sub_ops_child',
      effectiveAlias: 'My-Deploy',
    });

    // Remote main & expanded remote sub
    fireEvent.click(screen.getByTestId('quick-collab-tab-remoteServers'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-rem-deck_web_brain'));
    expect(onMention).toHaveBeenLastCalledWith({
      targetServerId: 'srv-rem',
      targetSessionKey: 'deck_web_brain',
      effectiveAlias: 'Remote:Web',
    });
    fireEvent.click(screen.getByTestId('quick-collab-expand-srv-rem-deck_web_brain'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-rem-deck_sub_rem_qa'));
    expect(onMention).toHaveBeenLastCalledWith({
      targetServerId: 'srv-rem',
      targetSessionKey: 'deck_sub_rem_qa',
      effectiveAlias: 'Remote:Web:QABot',
    });

    expect(onAdd).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(6);
  });

  it('inserts unpinned @ capsules in SessionControls (consecutive, AtPicker +, and 0 pinned agents) and sends directly via /api/quick-collab/send', async () => {
    const candidates: QuickCollabCandidatesResponse = {
      currentSubs: [
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_sub_helper', sessionId: 'helper', kind: 'sub',
          sessionLabel: 'App', projectName: 'app', subLabel: 'Helper',
          parentSession: 'deck_app_brain', state: 'idle', agentType: 'codex-sdk',
          defaultName: 'Host:App:Helper', alreadyAdded: false,
        },
      ],
      sameServer: [
        {
          serverId: 'srv-host', serverName: 'Host', online: true,
          sessionKey: 'deck_ops_brain', sessionId: 'ops1', kind: 'main',
          sessionLabel: 'Ops', projectName: 'ops', subLabel: null,
          parentSession: null, state: 'idle', agentType: 'codex-sdk',
          defaultName: 'Host:Ops', alreadyAdded: false,
        },
      ],
      remoteServers: [],
    };
    const sendPayloads: Array<Record<string, unknown>> = [];
    const addAgentCalls: Array<string> = [];

    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string, init?: RequestInit) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents?`)) {
        return { agents: [] };
      }
      if (path === `${QUICK_COLLAB_API_PATH}/agents` && init?.method === 'POST') {
        addAgentCalls.push(path);
        return {};
      }
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/candidates?`)) {
        return candidates;
      }
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/send?`)) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sendPayloads.push(body);
        return {
          correlationId: 'corr-adhoc',
          results: [
            { serverId: 'srv-host', sessionKey: 'deck_sub_helper', kind: 'sub', alias: 'Host-App-Helper', messageId: 'm1', status: QUICK_COLLAB_SEND_STATUS.DELIVERED },
            { serverId: 'srv-host', sessionKey: 'deck_ops_brain', kind: 'main', alias: 'Host-Ops', messageId: 'm2', status: QUICK_COLLAB_SEND_STATUS.DELIVERED },
          ],
        };
      }
      return {};
    });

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
    expect(input).not.toBeNull();

    // 1. Open from 👥 button with 0 pinned agents; switch to currentSubs, expand toggle, and click @ on unpinned current sub
    fireEvent.click(view.getByTestId('quick-collab-trigger-desktop'));
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer').getAttribute('aria-selected')).toBe('true');
    });
    fireEvent.click(screen.getByTestId('quick-collab-tab-currentSubs'));
    expect(screen.queryByTestId('quick-collab-mention-srv-host-deck_sub_helper')).toBeNull();
    fireEvent.click(screen.getByTestId('quick-collab-current-subs-toggle'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_sub_helper'));
    await waitFor(() => {
      expect(screen.queryByTestId('quick-collab-modal')).toBeNull();
    });
    const ref1 = buildQuickCollabComposerReference('srv-host', 'deck_sub_helper', 'Host:App:Helper');
    expect(readComposerElementText(input)).toContain(ref1);

    // 2. Open again from 👥 and mention a second unpinned target consecutively
    fireEvent.click(view.getByTestId('quick-collab-trigger-desktop'));
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_ops_brain'));
    await waitFor(() => {
      expect(screen.queryByTestId('quick-collab-modal')).toBeNull();
    });
    const ref2 = buildQuickCollabComposerReference('srv-host', 'deck_ops_brain', 'Host:Ops');
    expect(readComposerElementText(input)).toContain(ref1);
    expect(readComposerElementText(input)).toContain(ref2);

    // 3. Append message body and send directly without ever calling POST /api/quick-collab/agents
    input.textContent = `${readComposerElementText(input)}please sync`;
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(sendPayloads).toHaveLength(1);
    });
    expect(sendPayloads[0]!.body).toBe('please sync');
    expect(sendPayloads[0]!.targets).toEqual([
      expect.objectContaining({ serverId: 'srv-host', sessionKey: 'deck_sub_helper' }),
      expect.objectContaining({ serverId: 'srv-host', sessionKey: 'deck_ops_brain' }),
    ]);
    expect(addAgentCalls).toHaveLength(0);
    expect(onSend).not.toHaveBeenCalled();

    const setCaretEnd = (el: HTMLElement) => {
      const r = document.createRange();
      const node = el.firstChild;
      if (node) {
        r.setStart(node, (node.textContent ?? '').length);
        r.collapse(true);
        const s = window.getSelection();
        s?.removeAllRanges();
        s?.addRange(r);
      }
      el.focus();
    };

    // 4. Open from AtPicker '+' after typing '@' then '@op' and verify inline query is replaced
    input.textContent = '@';
    setCaretEnd(input);
    fireEvent.input(input);
    input.textContent = '@op';
    setCaretEnd(input);
    fireEvent.input(input);
    await waitFor(() => {
      expect(view.getByTestId('mock-at-picker-open-manager')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('mock-at-picker-open-manager'));
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_ops_brain'));
    await waitFor(() => {
      expect(screen.queryByTestId('quick-collab-modal')).toBeNull();
    });
    const afterAtPicker = readComposerElementText(input);
    expect(afterAtPicker).toContain(ref2);
    expect(afterAtPicker).not.toMatch(/^@op\b/);

    // 5. Stale inline trigger falls back cleanly without silently no-oping or stripping trailing email
    input.textContent = '@';
    setCaretEnd(input);
    fireEvent.input(input);
    input.textContent = '@op';
    setCaretEnd(input);
    fireEvent.input(input);
    await waitFor(() => {
      expect(view.getByTestId('mock-at-picker-open-manager')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('mock-at-picker-open-manager'));
    // Mutate composer text so the recorded '@op' trigger range is now stale and ends with an email
    input.textContent = '联系 alice@example.com';
    setCaretEnd(input);
    fireEvent.input(input);
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_ops_brain'));
    await waitFor(() => {
      expect(screen.queryByTestId('quick-collab-modal')).toBeNull();
    });
    const afterStale = readComposerElementText(input);
    expect(afterStale).toContain('联系 alice@example.com');
    expect(afterStale).toContain(ref2);

    // 6. Direct open from 👥 preserves trailing email verbatim (never strips @example.com)
    input.textContent = '联系 alice@example.com';
    setCaretEnd(input);
    fireEvent.input(input);
    fireEvent.click(view.getByTestId('quick-collab-trigger-desktop'));
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_ops_brain'));
    await waitFor(() => {
      expect(screen.queryByTestId('quick-collab-modal')).toBeNull();
    });
    const afterEmailDirect = readComposerElementText(input);
    expect(afterEmailDirect).toBe(`联系 alice@example.com ${ref2} `);

    // 7. Direct open from 👥 preserves existing canonical @ capsule with NO trailing space
    const existingFirst = buildQuickCollabComposerReference('srv-host', 'deck_sub_first', 'First');
    input.textContent = existingFirst;
    setCaretEnd(input);
    fireEvent.input(input);
    fireEvent.click(view.getByTestId('quick-collab-trigger-desktop'));
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_ops_brain'));
    await waitFor(() => {
      expect(screen.queryByTestId('quick-collab-modal')).toBeNull();
    });
    const afterNoSpaceRef = readComposerElementText(input);
    expect(afterNoSpaceRef).toBe(`${existingFirst} ${ref2} `);

    // 8. Direct open from 👥 preserves consecutive <br><br> blank lines
    input.innerHTML = 'Before<br><br>After';
    fireEvent.input(input);
    fireEvent.click(view.getByTestId('quick-collab-trigger-desktop'));
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_ops_brain'));
    await waitFor(() => {
      expect(screen.queryByTestId('quick-collab-modal')).toBeNull();
    });
    expect(readComposerElementText(input, { preserveEditingLines: true })).toBe(`Before\n\nAfter ${ref2} `);

    // 9. Direct open from 👥 preserves trailing empty block newline (<div><br></div>)
    input.innerHTML = 'Before<div><br></div>';
    fireEvent.input(input);
    fireEvent.click(view.getByTestId('quick-collab-trigger-desktop'));
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_ops_brain'));
    await waitFor(() => {
      expect(screen.queryByTestId('quick-collab-modal')).toBeNull();
    });
    expect(readComposerElementText(input, { preserveEditingLines: true })).toBe(`Before\n${ref2} `);

    // 10. Stale AtPicker '+' fallback preserves consecutive <br><br> and trailing empty block
    input.textContent = '@';
    setCaretEnd(input);
    fireEvent.input(input);
    input.textContent = '@op';
    setCaretEnd(input);
    fireEvent.input(input);
    await waitFor(() => {
      expect(view.getByTestId('mock-at-picker-open-manager')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('mock-at-picker-open-manager'));
    input.innerHTML = 'Before<br><br>After<div><br></div>';
    fireEvent.input(input);
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
    fireEvent.click(screen.getByTestId('quick-collab-mention-srv-host-deck_ops_brain'));
    await waitFor(() => {
      expect(screen.queryByTestId('quick-collab-modal')).toBeNull();
    });
    expect(readComposerElementText(input, { preserveEditingLines: true })).toBe(`Before\n\nAfter\n${ref2} `);
  });
});
