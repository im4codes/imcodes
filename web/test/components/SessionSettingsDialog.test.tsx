/**
 * @vitest-environment jsdom
 */
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from '../../../shared/agent-types.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/preact';
import {
  CLAUDE_CODE_MODEL_IDS,
  CODEX_MODEL_IDS,
  DEFAULT_CLAUDE_CODE_MODEL_ID,
} from '../../../src/shared/models/options.js';
import { AGY_DEFAULT_MODEL_ID, AGY_SDK_PROVIDER_ID } from '../../../shared/agy-agent.js';
import { loadAgyModelPreference } from '../../src/agy-model-preference.js';
import { __clearTransportModelCacheForTests } from '../../src/hooks/useTransportModels.js';
import { resetExecutionPoolQuickSwitchStoreForTests } from '../../src/execution-pool-quick-switch-store.js';
import {
  DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS,
  buildSupervisionExecutionCapabilityId,
} from '../../../shared/supervision-execution-pool.js';
import {
  buildTransportConfigWithSupervision,
  hasInvalidSessionSupervisionSnapshot,
} from '../../../shared/supervision-config.js';

const patchSessionMock = vi.fn();
const patchSubSessionMock = vi.fn();
const fetchSupervisorDefaultsMock = vi.fn();
const fetchExecutionPoolCatalogMock = vi.fn();
const saveSupervisorDefaultsMock = vi.fn();
const switchExecutionPoolModelsMock = vi.fn();
const fetchSessionIdentityProfileMock = vi.fn();
const saveSessionIdentityProfileMock = vi.fn();
const clearSessionIdentityProfileMock = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const parts = key.split('.');
      const leaf = parts[parts.length - 1];
      if (params?.value && typeof params.value === 'string') return `${leaf}:${params.value}`;
      if (params?.backend && params?.model) return `${leaf}:${params.backend}:${params.model}`;
      if (params?.auditor && params?.loops != null) return `${leaf}:${params.auditor}:${params.loops}`;
      if (params?.loops != null) return `${leaf}:${params.loops}`;
      if (params?.streak != null && params?.total != null) return `${leaf}:${params.streak}:${params.total}`;
      if (params?.promptVersion) return `${leaf}:${params.promptVersion}`;
      return leaf;
    },
  }),
}));

vi.mock('../../src/api.js', () => ({
  patchSession: (...args: unknown[]) => patchSessionMock(...args),
  patchSubSession: (...args: unknown[]) => patchSubSessionMock(...args),
  fetchSupervisorDefaults: (...args: unknown[]) => fetchSupervisorDefaultsMock(...args),
  fetchSessionSupervisorDefaults: (...args: unknown[]) => fetchSupervisorDefaultsMock(...args),
  fetchSessionSupervisorExecutionPoolCatalog: (...args: unknown[]) => fetchExecutionPoolCatalogMock(...args),
  saveSessionSupervisorDefaults: (_serverId: string, _sessionName: string, value: unknown) => saveSupervisorDefaultsMock(value),
  saveSessionSupervisorDefaultsState: async (
    _serverId: string,
    _sessionName: string,
    value: unknown,
    options?: { deviceOverrideEnabled?: boolean },
  ) => {
    const res = await saveSupervisorDefaultsMock(value);
    if (res && typeof res === 'object' && ('accountUpdateFailed' in res || 'effectiveScope' in res)) {
      return res;
    }
    const deviceOverrideEnabled = options?.deviceOverrideEnabled === true;
    return {
      defaults: res,
      accountDefaults: deviceOverrideEnabled ? null : res,
      deviceDefaults: deviceOverrideEnabled ? res : null,
      deviceOverrideEnabled,
      effectiveScope: deviceOverrideEnabled ? 'device' : 'account',
      canEditAccountDefaults: true,
    };
  },
  saveSupervisorDefaults: (...args: unknown[]) => saveSupervisorDefaultsMock(...args),
  switchExecutionPoolModels: (...args: unknown[]) => switchExecutionPoolModelsMock(...args),
  getUserPref: (key?: string) => (
    key === 'non_developer_mode' || key === 'non_dev_supervision_disabled_sessions'
      ? Promise.resolve(null)
      : fetchSupervisorDefaultsMock()
  ),
  saveUserPref: (_key: string, value: unknown) => saveSupervisorDefaultsMock(value),
  onUserPrefChanged: () => () => undefined,
  fetchSessionIdentityProfile: (...args: unknown[]) => fetchSessionIdentityProfileMock(...args),
  saveSessionIdentityProfile: (...args: unknown[]) => saveSessionIdentityProfileMock(...args),
  clearSessionIdentityProfile: (...args: unknown[]) => clearSessionIdentityProfileMock(...args),
}));

vi.mock('../../src/components/file-browser-lazy.js', () => ({
  FileBrowser: ({ onConfirm }: { onConfirm: (paths: string[], preview: unknown) => void }) => (
    <button
      type="button"
      onClick={() => onConfirm(
        ['/home/dev/identities/release-agent.md'],
        { status: 'ok', path: '/home/dev/identities/release-agent.md', content: 'Identity loaded outside the project.' },
      )}
    >confirm-external-identity-file</button>
  ),
}));

import {
  SESSION_MODEL_CONFIRMATION_TIMEOUT_MS,
  SessionSettingsDialog,
  SupervisionSettingsDialog,
  buildSupervisionExecutionPoolCandidates,
} from '../../src/components/SessionSettingsDialog.js';

function inputForLabel(label: string, index = 0): HTMLInputElement {
  const labels = screen.getAllByText(label);
  const container = labels[index]?.parentElement;
  const input = container?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) {
    throw new Error(`Missing input for label ${label} at index ${index}`);
  }
  return input;
}

function changeSelect(select: HTMLElement, value: string): void {
  const element = select as HTMLSelectElement;
  element.value = value;
  fireEvent.input(element);
  fireEvent.change(element);
}

function makePeerAuditSession(overrides: Record<string, unknown> = {}) {
  return {
    sessionName: 'deck_sub_peer',
    parentSession: 'deck_proj_brain',
    type: 'codex-sdk',
    runtimeType: 'transport' as const,
    label: 'Peer',
    state: 'idle',
    sessionInstanceId: 'peer-instance-1',
    runtimeEpoch: 'peer-runtime-1',
    activeModel: 'gpt-5.6',
    requestedModel: 'gpt-5.6',
    providerId: 'openai',
    ...overrides,
  };
}

function makeIdentityAckWs() {
  const handlers = new Set<(message: any) => void>();
  const ws = {
    connected: true,
    send: vi.fn((message: Record<string, unknown>) => {
      if (message.type !== 'session.identity.refresh') return;
      queueMicrotask(() => handlers.forEach((handler) => handler({
        type: 'command.ack',
        commandId: message.commandId,
        session: message.sessionName,
        status: 'ok',
      })));
    }),
    onMessage: vi.fn((handler: (message: any) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }),
    sendSessionMessage: vi.fn(),
    subSessionSetModel: vi.fn(),
  };
  return ws;
}

describe('SessionSettingsDialog supervision', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __clearTransportModelCacheForTests();
    fetchSupervisorDefaultsMock.mockResolvedValue(null);
    fetchExecutionPoolCatalogMock.mockResolvedValue([]);
    saveSupervisorDefaultsMock.mockResolvedValue(undefined);
    fetchSessionIdentityProfileMock.mockResolvedValue(null);
    saveSessionIdentityProfileMock.mockImplementation(async (input: Record<string, unknown>) => ({
      ...input,
      contentHash: 'hash',
      revision: 1,
      updatedAt: 1,
      source: 'web',
    }));
    clearSessionIdentityProfileMock.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
    resetExecutionPoolQuickSwitchStoreForTests();
  });

  it.each([
    { type: 'codex-sdk', hiddenLabel: null },
    { type: CLAUDE_CODE_CLI_SDK_AGENT_TYPE, hiddenLabel: 'cc_cli_sdk' },
    { type: 'gemini-sdk', hiddenLabel: 'gemini-sdk' },
    { type: 'gemini', hiddenLabel: 'gemini' },
  ])('does not offer unavailable types ($type) while preserving historical type display', ({ type, hiddenLabel }) => {
    render(<SessionSettingsDialog serverId="srv-1" sessionName="deck_proj_brain" label="Brain"
      description="" cwd="/proj" type={type} surface="session" onClose={vi.fn()} onSaved={vi.fn()} />);
    const select = screen.getByTestId('session-agent-type') as HTMLSelectElement;
    expect(select.value).toBe(type);
    expect(screen.queryByRole('option', { name: 'cc_cli_sdk' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'gemini-sdk' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'gemini' })).toBeNull();
    for (const unavailableType of [CLAUDE_CODE_CLI_SDK_AGENT_TYPE, 'gemini-sdk', 'gemini']) {
      const legacy = select.querySelector<HTMLOptionElement>(`option[value="${unavailableType}"]`);
      if (type === unavailableType) {
        expect(legacy?.disabled).toBe(true);
        expect(legacy?.hidden).toBe(true);
        expect(legacy?.textContent).toBe(hiddenLabel);
      } else {
        expect(legacy).toBeNull();
      }
    }
    for (const allowed of ['claude-code-sdk', 'claude-code']) {
      expect(select.querySelector<HTMLOptionElement>(`option[value="${allowed}"]`)?.disabled).toBe(false);
    }
  });

  it('excludes unavailable types (CC CLI SDK, Gemini SDK, Gemini CLI) from new execution-pool choices without removing usable backends', () => {
    const candidates = buildSupervisionExecutionPoolCandidates({
      sessionName: 'deck_proj_brain',
      sessions: [CLAUDE_CODE_CLI_SDK_AGENT_TYPE, 'gemini-sdk', 'gemini', 'claude-code-sdk', 'claude-code'].map((type, index) => ({
        sessionName: `deck_proj_worker_${index}`, parentSession: 'deck_proj_brain', type,
        state: 'idle', activeModel: 'claude-sonnet-4-6', providerId: 'anthropic',
      })),
    });
    expect(candidates.map(candidate => candidate.config.agentType)).toEqual(expect.arrayContaining(['claude-code-sdk', 'claude-code']));
    expect(candidates.some(candidate => candidate.config.agentType === CLAUDE_CODE_CLI_SDK_AGENT_TYPE)).toBe(false);
    expect(candidates.some(candidate => candidate.config.agentType === 'gemini-sdk')).toBe(false);
    expect(candidates.some(candidate => candidate.config.agentType === 'gemini')).toBe(false);
  });

  it('keeps session and supervision fields on independent production surfaces', () => {
    const common = {
      serverId: 'srv-1', sessionName: 'deck_proj_brain', label: 'Brain', description: '',
      cwd: '/proj', type: 'codex-sdk', transportConfig: { supervision: { mode: 'off' } },
      ws: makeIdentityAckWs() as any, onClose: vi.fn(), onSaved: vi.fn(),
    };
    const { unmount } = render(<SessionSettingsDialog {...common} surface="session" />);
    expect(screen.getByTestId('session-model-settings')).toBeTruthy();
    expect(screen.queryByTestId('supervision-execution-pool-primary')).toBeNull();
    expect(screen.queryByTestId('audit-blocking-severities')).toBeNull();
    expect(screen.queryByTestId('task-pair-settings')).toBeNull();
    unmount();

    render(<SupervisionSettingsDialog {...common} canControlAutomaticSupervision />);
    expect(screen.getByTestId('supervision-execution-pool-primary')).toBeTruthy();
    expect(screen.getByTestId('supervision-execution-pool-economy')).toBeTruthy();
    expect(screen.getByTestId('audit-blocking-severities')).toBeTruthy();
    expect(screen.getByTestId('task-pair-settings')).toBeTruthy();
    expect(screen.queryByTestId('session-model-settings')).toBeNull();
    expect(screen.queryByLabelText('session-identity-content')).toBeNull();
  });

  it('saves each settings surface without leaking fields owned by the other dialog', async () => {
    const common = {
      serverId: 'srv-1', sessionName: 'deck_proj_brain', label: 'Brain', description: '', cwd: '/proj',
      type: 'codex-sdk', transportConfig: { supervision: { mode: 'off' } }, ws: makeIdentityAckWs() as any,
      onClose: vi.fn(), onSaved: vi.fn(),
    };
    const { unmount } = render(<SessionSettingsDialog {...common} surface="session" />);
    fireEvent.input(screen.getByDisplayValue('Brain'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'save' }));
    await waitFor(() => expect(patchSessionMock).toHaveBeenCalledWith('srv-1', 'deck_proj_brain', { label: 'Renamed' }));
    expect(patchSessionMock.mock.calls[0]?.[2]).not.toHaveProperty('transportConfig');
    unmount();

    vi.clearAllMocks();
    fetchSupervisorDefaultsMock.mockResolvedValue({
      backend: 'codex-sdk', model: CODEX_MODEL_IDS[0], timeoutMs: 18_000,
      executionPools: DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS,
    });
    render(<SupervisionSettingsDialog {...common} canControlAutomaticSupervision />);
    fireEvent.click(screen.getByTestId('audit-blocking-severity-P1'));
    await waitFor(() => expect((screen.getByRole('button', { name: 'save' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'save' }));
    await waitFor(() => expect(patchSessionMock).toHaveBeenCalled());
    const fields = patchSessionMock.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(fields).toHaveProperty('transportConfig');
    expect(fields).not.toHaveProperty('label');
    expect(fields).not.toHaveProperty('description');
    expect(fields).not.toHaveProperty('agentType');
  });

  it('switches the model through the shared session command and reports success', async () => {
    const ws = makeIdentityAckWs();
    const onSaved = vi.fn();
    const props = {
      serverId: 'srv-1', sessionName: 'deck_proj_brain', label: 'Brain', description: '', cwd: '/proj',
      type: 'codex-sdk', requestedModel: 'gpt-5.4', transportConfig: null, surface: 'session' as const,
      ws: ws as any, onClose: vi.fn(), onSaved,
    };
    const view = render(<SessionSettingsDialog
        surface="supervision" {...props} activeModel="gpt-5.4" />);
    changeSelect(screen.getByLabelText('label'), 'gpt-5.6');
    await waitFor(() => expect((screen.getByRole('button', { name: 'apply' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'apply' }));
    expect(screen.getByRole('button', { name: 'applying' })).toBeTruthy();
    await waitFor(() => expect(ws.sendSessionMessage).toHaveBeenCalledWith('deck_proj_brain', '/model gpt-5.6'));
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();

    view.rerender(<SessionSettingsDialog
        surface="supervision" {...props} requestedModel="gpt-5.6" activeModel="gpt-5.6" modelDisplay="gpt-5.6" />);
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({
      requestedModel: 'gpt-5.6', activeModel: 'gpt-5.6', modelDisplay: 'gpt-5.6',
    }));
    expect(screen.getByRole('status').textContent).toBe('applied');
  });

  it('uses the structured model command for process sub-sessions and explains unsupported types', async () => {
    const ws = makeIdentityAckWs();
    const common = {
      serverId: 'srv-1', sessionName: 'deck_proj_worker', subSessionId: 'sub-1', label: 'Worker',
      description: '', cwd: '/proj', activeModel: 'gpt-5.4', requestedModel: 'gpt-5.4',
      transportConfig: null, surface: 'session' as const, ws: ws as any, onClose: vi.fn(), onSaved: vi.fn(),
    };
    const view = render(<SessionSettingsDialog {...common} type="codex" />);
    changeSelect(screen.getByLabelText('label'), 'gpt-5.6');
    await waitFor(() => expect((screen.getByRole('button', { name: 'apply' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'apply' }));
    await waitFor(() => expect(ws.subSessionSetModel).toHaveBeenCalledWith('deck_proj_worker', 'gpt-5.6', '/proj'));
    expect(ws.sendSessionMessage).not.toHaveBeenCalled();
    expect(common.onSaved).not.toHaveBeenCalled();
    view.rerender(<SessionSettingsDialog {...common} type="codex" requestedModel="gpt-5.6" activeModel="gpt-5.6" />);
    await waitFor(() => expect(common.onSaved).toHaveBeenCalledWith({
      requestedModel: 'gpt-5.6', activeModel: 'gpt-5.6', modelDisplay: 'gpt-5.6',
    }));
    view.unmount();

    render(<SessionSettingsDialog {...common} type="shell" activeModel={null} requestedModel={null} />);
    expect(screen.getByText('unsupported')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'apply' })).toBeNull();
  });

  it('keeps Antigravity settings options when model discovery cannot dispatch', () => {
    const ws = Object.assign(makeIdentityAckWs(), { requestTransportModels: () => { throw new Error('offline probe'); } });
    render(<SessionSettingsDialog serverId="srv-1" sessionName="agy-settings" label="AG" description="" cwd="/proj" type="agy-sdk" activeModel={null} requestedModel={null} transportConfig={null} surface="session" ws={ws as any} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByRole('option', { name: 'gemini-3.8-flash-high' })).toBeDefined();
  });

  it('replaces Antigravity settings fallback options while preserving the current explicit choice', async () => {
    const handlers = new Set<(message: unknown) => void>();
    const ws = { connected: true, send: vi.fn(), onMessage: (cb: (message: unknown) => void) => { handlers.add(cb); return () => handlers.delete(cb); }, requestTransportModels: () => 'settings-cache-refresh' };
    render(<SessionSettingsDialog serverId="srv-1" sessionName="agy-catalog-settings" label="AG" description="" cwd="/proj" type="agy-sdk" activeModel="user-chosen-model" requestedModel="user-chosen-model" transportConfig={null} surface="session" ws={ws as any} onClose={vi.fn()} onSaved={vi.fn()} />);
    act(() => handlers.forEach(cb => cb({ type: 'transport.models_response', agentType: 'agy-sdk', requestId: 'settings-cache-refresh', models: [{ id: 'new-live-model' }], defaultModel: 'new-live-model' })));
    await waitFor(() => expect(screen.getByRole('option', { name: 'new-live-model' })).toBeDefined());
    expect(screen.queryByRole('option', { name: 'gemini-4-argon-medium' })).toBeNull();
    expect(screen.getByRole('option', { name: 'user-chosen-model' })).toBeDefined();
  });

  it('reports a model command dispatch failure without closing the settings dialog', async () => {
    const ws = makeIdentityAckWs();
    ws.sendSessionMessage.mockImplementation(() => { throw new Error('offline'); });
    const onClose = vi.fn();
    render(
      <SessionSettingsDialog
        serverId="srv-1" sessionName="deck_proj_brain" label="Brain" description="" cwd="/proj"
        type="codex-sdk" activeModel="gpt-5.4" requestedModel="gpt-5.4" transportConfig={null}
        surface="session" ws={ws as any} onClose={onClose} onSaved={vi.fn()}
      />,
    );
    changeSelect(screen.getByLabelText('label'), 'gpt-5.6');
    fireEvent.click(await screen.findByRole('button', { name: 'apply' }));
    expect((await screen.findByRole('alert')).textContent).toBe('failed');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('fails visibly when the daemon never confirms the active model', async () => {
    vi.useFakeTimers();
    try {
      const ws = makeIdentityAckWs();
      render(
        <SessionSettingsDialog
          serverId="srv-1" sessionName="deck_proj_brain" label="Brain" description="" cwd="/proj"
          type="codex-sdk" activeModel="gpt-5.4" requestedModel="gpt-5.4" transportConfig={null}
          surface="session" ws={ws as any} onClose={vi.fn()} onSaved={vi.fn()}
        />,
      );
      changeSelect(screen.getByLabelText('label'), 'gpt-5.6');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'apply' })); });
      expect(screen.getByRole('button', { name: 'applying' })).toBeTruthy();
      await act(async () => { vi.advanceTimersByTime(SESSION_MODEL_CONFIRMATION_TIMEOUT_MS); });
      expect(screen.getByRole('alert').textContent).toBe('failed');
      expect(screen.queryByRole('status')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows truthful pending-next-turn state for running Antigravity sessions without false 15s timeout, then confirms on settle', async () => {
    vi.useFakeTimers();
    try {
      const ws = makeIdentityAckWs();
      const onSaved = vi.fn();
      const props = {
        serverId: 'srv-1',
        sessionName: 'deck_proj_agy',
        label: 'AG',
        description: '',
        cwd: '/proj',
        type: 'agy-sdk',
        activeModel: 'gemini-3.8-flash-low',
        requestedModel: 'gemini-3.8-flash-low',
        transportConfig: null,
        surface: 'session' as const,
        ws: ws as any,
        onClose: vi.fn(),
        onSaved,
      };
      const view = render(<SessionSettingsDialog {...props} />);
      changeSelect(screen.getByLabelText('label'), 'claude-opus-5-5-low');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'apply' })); });
      expect(screen.getByRole('button', { name: 'applying' })).toBeTruthy();

      await act(async () => {
        for (const call of ws.onMessage.mock.calls) {
          call[0]({
            type: 'timeline.event',
            event: {
              sessionId: 'deck_proj_agy',
              type: 'assistant.text',
              payload: {
                noticeCode: 'model_switch_pending',
                noticeParams: { model: 'claude-opus-5-5-low' },
              },
            },
          });
        }
      });
      expect(screen.getByRole('status').textContent).toBe('pendingNextTurn');

      await act(async () => { vi.advanceTimersByTime(SESSION_MODEL_CONFIRMATION_TIMEOUT_MS + 5_000); });
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByRole('status').textContent).toBe('pendingNextTurn');
      expect(onSaved).not.toHaveBeenCalled();

      view.rerender(<SessionSettingsDialog {...props} requestedModel="claude-opus-5-5-low" activeModel="claude-opus-5-5-low" modelDisplay="claude-opus-5-5-low" />);
      await act(async () => {});
      expect(onSaved).toHaveBeenCalledWith({
        requestedModel: 'claude-opus-5-5-low',
        activeModel: 'claude-opus-5-5-low',
        modelDisplay: 'claude-opus-5-5-low',
      });
      expect(screen.getByRole('status').textContent).toBe('applied');
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces inline model switch refusal errors immediately without waiting 15 seconds', async () => {
    const ws = makeIdentityAckWs();
    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_agy"
        label="AG"
        description=""
        cwd="/proj"
        type="agy-sdk"
        activeModel="gemini-3.8-flash-low"
        requestedModel="gemini-3.8-flash-low"
        transportConfig={null}
        surface="session"
        ws={ws as any}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    changeSelect(screen.getByLabelText('label'), 'claude-opus-5-5-low');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'apply' })); });
    await act(async () => {
      for (const call of ws.onMessage.mock.calls) {
        call[0]({
          type: 'timeline.event',
          event: {
            sessionId: 'deck_proj_agy',
            type: 'assistant.text',
            payload: {
              noticeCode: 'session_inline_error',
              noticeParams: { detail: 'Selected Antigravity model is unavailable' },
            },
          },
        });
      }
    });
    expect(screen.getByRole('alert').textContent).toBe('failed');
  });

  it('saves a manually entered exact-session identity online and requests an immediate runtime refresh', async () => {
    const ws = makeIdentityAckWs();
    render(
      <SessionSettingsDialog
        surface="session"
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        transportConfig={null}
        ws={ws as any}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const identity = await screen.findByLabelText('session-identity-content') as HTMLTextAreaElement;
    await waitFor(() => expect(identity.disabled).toBe(false));
    fireEvent.input(identity, { target: { value: 'You are the release engineer.' } });
    fireEvent.click(screen.getByRole('button', { name: 'identityApply' }));

    await waitFor(() => expect(saveSessionIdentityProfileMock).toHaveBeenCalledWith({
      scope: 'session',
      scopeKey: 'srv-1:deck_proj_brain',
      content: 'You are the release engineer.',
    }, { serverId: 'srv-1', sessionName: 'deck_proj_brain' }));
    expect(ws.send).toHaveBeenCalledWith({
      type: 'session.identity.refresh',
      sessionName: 'deck_proj_brain',
      commandId: expect.any(String),
    });
    expect(patchSessionMock).not.toHaveBeenCalled();
  });

  it('directly overwrites an existing identity without optimistic revision coupling', async () => {
    fetchSessionIdentityProfileMock.mockImplementation(async (scope: string) => {
      if (scope !== 'session') return null;
      return {
        scope: 'session', scopeKey: 'srv-1:deck_proj_brain',
        content: 'Old identity', contentHash: 'hash', revision: 4,
        updatedAt: 1, source: 'web',
      };
    });

    render(
      <SessionSettingsDialog
        surface="session"
        serverId="srv-1" sessionName="deck_proj_brain" label="Brain" description="" cwd="/proj"
        type="codex-sdk" transportConfig={null} ws={makeIdentityAckWs() as any}
        onClose={vi.fn()} onSaved={vi.fn()}
      />,
    );

    const identity = await screen.findByLabelText('session-identity-content') as HTMLTextAreaElement;
    await waitFor(() => expect(identity.value).toBe('Old identity'));
    fireEvent.input(identity, { target: { value: 'My explicit update' } });
    fireEvent.click(screen.getByRole('button', { name: 'identityApply' }));

    await waitFor(() => expect(saveSessionIdentityProfileMock).toHaveBeenCalledOnce());
    expect(saveSessionIdentityProfileMock).toHaveBeenCalledWith({
      scope: 'session', scopeKey: 'srv-1:deck_proj_brain', content: 'My explicit update',
    }, { serverId: 'srv-1', sessionName: 'deck_proj_brain' });
  });

  it('reuses the host file browser, uploads its content, and records the selected source path', async () => {
    render(
      <SessionSettingsDialog
        surface="session"
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        transportConfig={null}
        ws={makeIdentityAckWs() as any}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const identity = await screen.findByLabelText('session-identity-content') as HTMLTextAreaElement;
    await waitFor(() => expect(identity.disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'identityChooseFile' }));
    fireEvent.click(screen.getByRole('button', { name: 'confirm-external-identity-file' }));
    expect(identity.value).toBe('Identity loaded outside the project.');
    expect(screen.getByText('identitySelectedFile')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'identityApply' }));
    await waitFor(() => expect(saveSessionIdentityProfileMock).toHaveBeenCalledWith(expect.objectContaining({
      scopeKey: 'srv-1:deck_proj_brain',
      content: 'Identity loaded outside the project.',
    }), { serverId: 'srv-1', sessionName: 'deck_proj_brain' }));
    expect(saveSessionIdentityProfileMock).toHaveBeenCalledWith(expect.objectContaining({
      sourceFile: '/home/dev/identities/release-agent.md',
    }), { serverId: 'srv-1', sessionName: 'deck_proj_brain' });
  });

  it('edits synchronized user and project identities from the four-tab settings surface', async () => {
    render(
      <SessionSettingsDialog
        surface="session"
        serverId="srv-1"
        sessionName="deck_proj_brain"
        projectKey="repo-stable-id"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        transportConfig={null}
        ws={makeIdentityAckWs() as any}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(await screen.findAllByRole('tab')).toHaveLength(4);
    expect(screen.getByRole('tab', { name: 'identityScope_pair' })).toBeDefined();
    fireEvent.click(screen.getByRole('tab', { name: 'identityScope_user' }));
    const userIdentity = screen.getByLabelText('session-identity-content') as HTMLTextAreaElement;
    await waitFor(() => expect(userIdentity.disabled).toBe(false));
    fireEvent.input(userIdentity, { target: { value: 'Shared across my machines.' } });
    fireEvent.click(screen.getByRole('button', { name: 'identityApply' }));
    await waitFor(() => expect(saveSessionIdentityProfileMock).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'user', scopeKey: '', content: 'Shared across my machines.',
    }), { serverId: 'srv-1', sessionName: 'deck_proj_brain' }));

    fireEvent.click(screen.getByRole('tab', { name: 'identityScope_project' }));
    const projectIdentity = screen.getByLabelText('session-identity-content') as HTMLTextAreaElement;
    await waitFor(() => expect(projectIdentity.disabled).toBe(false));
    fireEvent.input(projectIdentity, { target: { value: 'Use this project role.' } });
    fireEvent.click(screen.getByRole('button', { name: 'identityApply' }));
    await waitFor(() => expect(saveSessionIdentityProfileMock).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'project', scopeKey: 'repo-stable-id', content: 'Use this project role.',
    }), { serverId: 'srv-1', sessionName: 'deck_proj_brain' }));
  });

  it('renders authoritative supervision read-only for non-Brain sessions without unauthorized writes', () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision={false}
        serverId="srv-1"
        sessionName="deck_proj_worker"
        parentSession="deck_proj_brain"
        label="Worker"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        transportConfig={{
          supervision: {
            mode: 'supervised_audit',
            backend: 'codex-sdk',
            model: CODEX_MODEL_IDS[0],
            timeoutMs: 30_000,
            promptVersion: 'supervision_decision_v1',
            auditTargetSessionName: 'deck_sub_peer',
          },
        }}
        peerAuditSessions={[makePeerAuditSession()] as any}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.getByText('brainOnly')).toBeDefined();
    expect(screen.queryByTestId('audit-blocking-severities')).toBeNull();
    expect(screen.queryByTestId('task-pair-settings')).toBeNull();
    const poolCheckbox = within(screen.getByTestId('supervision-execution-pool-primary'))
      .getByLabelText('primary:deck_sub_peer') as HTMLInputElement;
    expect(poolCheckbox.disabled).toBe(true);
    const save = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
  });

  it('never writes supervision or execution pools from a shared-viewer read-only dialog', async () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision={false}
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Shared Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        transportConfig={null}
        supervisionMode="supervised_audit"
        peerAuditSessions={[makePeerAuditSession()] as any}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.getByText('brainOnly')).toBeDefined();
    expect(screen.queryByTestId('session-model-settings')).toBeNull();
    expect(screen.queryByTestId('audit-blocking-severities')).toBeNull();
    expect(screen.queryByTestId('task-pair-settings')).toBeNull();

    const poolCheckbox = within(screen.getByTestId('supervision-execution-pool-primary'))
      .getByLabelText('primary:deck_sub_peer') as HTMLInputElement;
    expect(poolCheckbox.disabled).toBe(true);
    fireEvent.click(poolCheckbox);

    const save = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    await Promise.resolve();
    expect(patchSessionMock).not.toHaveBeenCalled();
    expect(patchSubSessionMock).not.toHaveBeenCalled();
    expect(saveSupervisorDefaultsMock).not.toHaveBeenCalled();
  });

  it('shows the working directory as read-only and omits cwd when saving a main session', async () => {
    render(
      <SessionSettingsDialog
        surface="session"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        transportConfig={{
          supervision: {
            mode: 'supervised',
            backend: 'codex-sdk',
            model: CODEX_MODEL_IDS[0],
            timeoutMs: 30_000,
            promptVersion: 'supervision_decision_v1',
          },
        }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const cwdInput = inputForLabel('workingDir');
    expect(cwdInput.value).toBe('/proj');
    expect(cwdInput.disabled).toBe(true);

    fireEvent.input(inputForLabel('label'), { target: { value: 'Brain renamed' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => {
      expect(patchSessionMock).toHaveBeenCalledWith('srv-1', 'deck_proj_brain', expect.objectContaining({
        label: 'Brain renamed',
      }));
    });
    expect(patchSessionMock.mock.calls[0]?.[2]).not.toHaveProperty('cwd');
  });

  it('shows the working directory as read-only and omits cwd when saving a sub-session', async () => {
    render(
      <SessionSettingsDialog
        surface="session"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_sub_abcd1234"
        subSessionId="abcd1234"
        label="Worker"
        description=""
        cwd="/proj/sub"
        type="codex-sdk"
        parentSession="deck_proj_brain"
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const cwdInput = inputForLabel('workingDir');
    expect(cwdInput.value).toBe('/proj/sub');
    expect(cwdInput.disabled).toBe(true);

    fireEvent.input(inputForLabel('label'), { target: { value: 'Worker renamed' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => {
      expect(patchSubSessionMock).toHaveBeenCalledWith('srv-1', 'abcd1234', expect.objectContaining({
        label: 'Worker renamed',
      }));
    });
    expect(patchSubSessionMock.mock.calls[0]?.[2]).not.toHaveProperty('cwd');
  });

  it('renders only the 3 active supervision groups and retires all obsolete controls', () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        transportConfig={{ supervision: { mode: 'supervised_audit', backend: 'codex-sdk', model: CODEX_MODEL_IDS[0], timeoutMs: 30_000, promptVersion: 'supervision_decision_v1' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    // 3 active groups rendered
    expect(screen.getByTestId('supervision-execution-pool-primary')).toBeTruthy();
    expect(screen.getByTestId('supervision-execution-pool-economy')).toBeTruthy();
    expect(screen.getByTestId('audit-blocking-severities')).toBeTruthy();
    expect(screen.getByTestId('task-pair-max-concurrency')).toBeTruthy();

    // Retired controls absent
    expect(screen.queryByTestId('supervision-intro-toggle')).toBeNull();
    expect(screen.queryByLabelText('supervision-defaults:backend')).toBeNull();
    expect(screen.queryByLabelText('supervision-defaults-backup:backend')).toBeNull();
    expect(screen.queryByLabelText('supervision-defaults:timeout')).toBeNull();
    expect(screen.queryByLabelText('supervision-session:mode')).toBeNull();
    expect(screen.queryByTestId('supervision-merged-preview')).toBeNull();
    expect(screen.queryByTestId('audit-blocking-summary')).toBeNull();
    expect(screen.queryByTestId('task-pair-engine')).toBeNull();
    expect(screen.queryByText('maxAutoContinueStreak')).toBeNull();
    expect(screen.queryByText('maxAutoContinueTotal')).toBeNull();
    expect(screen.queryByText('globalCustomInstructionsLabel')).toBeNull();
    expect(screen.queryByText('customInstructionsLabel')).toBeNull();
    expect(screen.queryByText('maxAuditLoops')).toBeNull();
    expect(screen.queryByText('usesGlobalRuntime')).toBeNull();
    expect(document.querySelector('.session-settings-summary')).toBeNull();
  });

  it('does not block pool saves when stored legacy runtime defaults are empty', async () => {
    fetchSupervisorDefaultsMock.mockResolvedValue({
      backend: '',
      model: '',
      timeoutMs: 0,
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: { configs: [], controls: DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.primary },
        economyTaskPool: { configs: [], controls: DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.economy },
      },
    });
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession()]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const primaryCheckbox = await within(screen.getByTestId('supervision-execution-pool-primary'))
      .findByLabelText('primary:deck_sub_peer') as HTMLInputElement;
    fireEvent.click(primaryCheckbox);
    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(saveSupervisorDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({
        executionPools: expect.objectContaining({
          state: 'configured',
          primaryDevelopmentPool: expect.objectContaining({
            configs: expect.arrayContaining([
              expect.objectContaining({ agentType: 'codex-sdk', model: 'gpt-5.6' }),
            ]),
          }),
        }),
      }));
    });
  });

  for (const storedMode of ['off', 'supervised', 'supervised_audit'] as const) {
    it(`shows and saves blocking severities and max parallel pairs and preserves hidden snapshot fields when mode=${storedMode}`, async () => {
      const hiddenSnapshot = {
        mode: storedMode,
        backend: 'claude-code-sdk',
        model: 'haiku',
        preset: 'custom-claude-preset',
        backupBackend: 'claude-code-sdk',
        backupModel: 'claude-sonnet-4-6',
        timeoutMs: 45_000,
        promptVersion: 'supervision_decision_v1',
        customInstructions: 'session-note',
        customInstructionsOverride: true,
        globalCustomInstructions: 'global-note',
        maxParseRetries: 3,
        maxAutoContinueStreak: 4,
        maxAutoContinueTotal: 12,
        maxAuditLoops: 6,
        pairEngine: 'pairs',
        pairMaxConcurrency: 2,
        taskRunPromptVersion: 'task_run_status_v1',
      };
      render(
        <SessionSettingsDialog
          surface="supervision"
          canControlAutomaticSupervision
          serverId="srv-1"
          sessionName="deck_proj_brain"
          label="Brain"
          description="desc"
          cwd="/proj"
          type="codex-sdk"
          activeModel={CODEX_MODEL_IDS[0]}
          transportConfig={{ supervision: hiddenSnapshot }}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />,
      );

      expect(screen.getByTestId('audit-blocking-severities')).toBeTruthy();
      expect(screen.getByTestId('audit-non-finding-policy')).toBeTruthy();
      expect((screen.getByTestId('task-pair-max-concurrency') as HTMLInputElement).value).toBe('2');

      fireEvent.click(screen.getByTestId('audit-blocking-severity-P1'));
      fireEvent.input(screen.getByTestId('task-pair-max-concurrency'), { target: { value: '7' } });
      fireEvent.click(screen.getByRole('button', { name: /save/i }));

      await waitFor(() => expect(patchSessionMock).toHaveBeenCalled());
      const saved = patchSessionMock.mock.calls.at(-1)?.[2] as { transportConfig?: { supervision?: Record<string, unknown> } };
      expect(saved.transportConfig?.supervision).toEqual(expect.objectContaining({
        mode: storedMode,
        backend: 'claude-code-sdk',
        model: 'haiku',
        backupBackend: 'claude-code-sdk',
        backupModel: 'claude-sonnet-4-6',
        timeoutMs: 45_000,
        promptVersion: 'supervision_decision_v1',
        customInstructions: 'session-note',
        customInstructionsOverride: true,
        globalCustomInstructions: 'global-note',
        maxParseRetries: 3,
        maxAutoContinueStreak: 4,
        maxAutoContinueTotal: 12,
        maxAuditLoops: 6,
        pairEngine: 'pairs',
        pairMaxConcurrency: 7,
        auditBlockingSeverities: ['P0', 'P1'],
        taskRunPromptVersion: 'task_run_status_v1',
      }));
    });
  }

  it('keeps hidden account defaults when a pool edit precedes defaults hydration', async () => {
    let resolveDefaults!: (value: unknown) => void;
    fetchSupervisorDefaultsMock.mockReturnValue(new Promise((resolve) => {
      resolveDefaults = resolve;
    }));
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession()]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const primaryPeer = within(screen.getByTestId('supervision-execution-pool-primary'))
      .getByLabelText('primary:deck_sub_peer') as HTMLInputElement;
    fireEvent.click(primaryPeer);
    expect(primaryPeer.checked).toBe(true);

    // Save stays blocked while the authoritative defaults read is still pending.
    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
    fireEvent.click(saveButton);
    await Promise.resolve();
    expect(saveSupervisorDefaultsMock).not.toHaveBeenCalled();

    // Hydrate with hidden legacy global fields: they must all survive alongside the earlier pool edit.
    await act(async () => {
      resolveDefaults({
        backend: 'claude-code-sdk',
        model: 'haiku',
        backupBackend: 'claude-code-sdk',
        backupModel: 'claude-sonnet-4-6',
        timeoutMs: 45_000,
        maxAutoContinueStreak: 4,
        maxAutoContinueTotal: 12,
        customInstructions: 'KEEP-HIDDEN-GLOBAL',
      });
    });

    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(saveSupervisorDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({
        backend: 'claude-code-sdk',
        model: 'haiku',
        backupBackend: 'claude-code-sdk',
        backupModel: 'claude-sonnet-4-6',
        timeoutMs: 45_000,
        maxAutoContinueStreak: 4,
        maxAutoContinueTotal: 12,
        customInstructions: 'KEEP-HIDDEN-GLOBAL',
        executionPools: expect.objectContaining({
          state: 'configured',
          primaryDevelopmentPool: expect.objectContaining({
            configs: expect.arrayContaining([
              expect.objectContaining({ agentType: 'codex-sdk', model: 'gpt-5.6' }),
            ]),
          }),
        }),
      }));
    });
  });

  it('blocks pool saves when defaults fetch fails, preserves session-only saves, and recovers after refresh', async () => {
    fetchSupervisorDefaultsMock
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce({
        backend: 'claude-code-sdk',
        model: 'haiku',
        customInstructions: 'PRESERVED-AFTER-RETRY',
        timeoutMs: 45_000,
      });

    const existingSessionPoolConfig = {
      state: 'configured' as const,
      primaryDevelopmentPool: {
        configs: [{
          capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6',
          agentType: 'codex-sdk',
          runtimeType: 'transport' as const,
          providerFamily: 'openai',
          model: 'gpt-5.6',
        }],
      },
      economyTaskPool: { configs: [] },
    };

    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession({ sessionName: 'deck_sub_other', activeModel: 'gpt-5.5', requestedModel: 'gpt-5.5' })]}
        transportConfig={{
          supervision: {
            mode: 'supervised',
            backend: 'codex-sdk',
            model: CODEX_MODEL_IDS[0],
            timeoutMs: 30_000,
            promptVersion: 'supervision_decision_v1',
            executionPools: existingSessionPoolConfig,
          },
        }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('defaultsLoadFailed');

    // Session-only changes still save without touching global defaults or wiping existing session pools.
    fireEvent.click(screen.getByTestId('audit-blocking-severity-P1'));
    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);
    await waitFor(() => expect(patchSessionMock).toHaveBeenCalled());
    expect(saveSupervisorDefaultsMock).not.toHaveBeenCalled();
    expect((patchSessionMock.mock.calls.at(-1)?.[2] as {
      transportConfig?: { supervision?: { executionPools?: { primaryDevelopmentPool?: { configs?: unknown[] } } } };
    }).transportConfig?.supervision?.executionPools?.primaryDevelopmentPool?.configs).toEqual(
      existingSessionPoolConfig.primaryDevelopmentPool.configs,
    );

    // Editing pools while defaults read is failed must stay blocked from overwriting global defaults.
    fireEvent.click(within(screen.getByTestId('supervision-execution-pool-primary')).getByLabelText('primary:deck_sub_other'));
    expect(saveButton.disabled).toBe(true);
    fireEvent.click(saveButton);
    await Promise.resolve();
    expect(saveSupervisorDefaultsMock).not.toHaveBeenCalled();

    // Refresh loads authoritative defaults cleanly, merges the user's pool selection, and preserves hidden fields.
    fireEvent.click(within(alert).getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);
    await waitFor(() => {
      expect(saveSupervisorDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({
        backend: 'claude-code-sdk',
        model: 'haiku',
        customInstructions: 'PRESERVED-AFTER-RETRY',
        timeoutMs: 45_000,
        executionPools: expect.objectContaining({
          primaryDevelopmentPool: expect.objectContaining({
            configs: expect.arrayContaining([
              expect.objectContaining({ model: 'gpt-5.5' }),
            ]),
          }),
        }),
      }));
    });
  });

  it('isolates pre-hydration pool drafts and hidden defaults when switching session scope', async () => {
    let resolveScopeOne!: (value: unknown) => void;
    fetchSupervisorDefaultsMock.mockImplementation((_serverId: string, targetSessionName: string) => {
      if (targetSessionName === 'deck_proj_one') {
        return new Promise((resolve) => {
          resolveScopeOne = resolve;
        });
      }
      return Promise.resolve({
        backend: 'claude-code-sdk',
        model: 'haiku',
        customInstructions: 'SCOPE-2-HIDDEN',
        timeoutMs: 33_000,
      });
    });

    const view = render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_one"
        label="One"
        description=""
        cwd="/proj1"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession({ sessionName: 'deck_sub_one', parentSession: 'deck_proj_one', activeModel: 'gpt-5.5', requestedModel: 'gpt-5.5' })]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    fireEvent.click(within(screen.getByTestId('supervision-execution-pool-primary')).getByLabelText('primary:deck_sub_one'));
    expect((within(screen.getByTestId('supervision-execution-pool-primary')).getByLabelText('primary:deck_sub_one') as HTMLInputElement).checked).toBe(true);

    view.rerender(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-2"
        sessionName="deck_proj_two"
        label="Two"
        description=""
        cwd="/proj2"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession({ sessionName: 'deck_sub_two', parentSession: 'deck_proj_two', activeModel: 'gpt-5.6', requestedModel: 'gpt-5.6' })]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const peerTwo = await within(screen.getByTestId('supervision-execution-pool-primary'))
      .findByLabelText('primary:deck_sub_two') as HTMLInputElement;
    expect(peerTwo.checked).toBe(false);

    // Late scope-1 resolution must not pollute scope-2 hidden defaults or pool draft.
    await act(async () => {
      resolveScopeOne({
        backend: 'claude-code-sdk',
        customInstructions: 'STALE-SCOPE-1',
      });
    });

    fireEvent.click(peerTwo);
    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(saveSupervisorDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({
        backend: 'claude-code-sdk',
        model: 'haiku',
        customInstructions: 'SCOPE-2-HIDDEN',
        timeoutMs: 33_000,
      }));
    });
    const savedScopeTwo = saveSupervisorDefaultsMock.mock.calls.at(-1)?.[0] as {
      executionPools?: { primaryDevelopmentPool?: { configs?: Array<{ model?: string }> } };
    };
    expect(savedScopeTwo.executionPools?.primaryDevelopmentPool?.configs?.map((entry) => entry.model)).not.toContain('gpt-5.5');
    expect(savedScopeTwo.executionPools?.primaryDevelopmentPool?.configs?.map((entry) => entry.model)).toContain('gpt-5.6');
  });

  it('shared builder preserves supervision when mode=off has explicit auditBlockingSeverities without configured pools', () => {
    const built = buildTransportConfigWithSupervision(null, {
      mode: 'off',
      auditBlockingSeverities: ['P0', 'P1'],
    });
    expect(built).toEqual(expect.objectContaining({
      supervision: expect.objectContaining({
        mode: 'off',
        auditBlockingSeverities: ['P0', 'P1'],
      }),
    }));
  });

  it('quick-opens supervised_audit settings without showing or requiring a manual auditor', async () => {
    // Was: "seeds a quick-open audit draft immediately instead of leaving Save
    // disabled" -- it asserted the Settings picker appeared and had to be
    // satisfied. The picker is retired; quick-open must still land in
    // supervised_audit and Save must be reachable with no auditor chosen.
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision serverId="srv-1" sessionName="deck_proj_brain"
        label="Brain" description="desc" cwd="/proj" type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        sessionInstanceId="brain-instance-1" runtimeEpoch="brain-runtime-1"
        ws={{ connected: true, send() {}, onMessage: () => () => undefined } as any}
        peerAuditSessions={[makePeerAuditSession({ sessionInstanceId: 'peer-1', runtimeEpoch: 'peer-epoch-1' })]}
        openIntent={{ supervisionMode: 'supervised_audit' }}
        transportConfig={{}}
        onClose={vi.fn()} onSaved={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('session-supervision-peer-target-section')).toBeNull();
    expect(screen.queryByTestId('peer-audit-chooser-row')).toBeNull();
    expect((screen.getByRole('button', { name: /save/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  for (const [label, candidates] of [
    ['with eligible candidates', [makePeerAuditSession({ sessionInstanceId: 'peer-1', runtimeEpoch: 'peer-epoch-1' })]],
    ['with zero candidates', []],
  ] as const) {
    it(`retires the manual auditor picker from supervised_audit settings ${label}`, () => {
      // The auditor is routed from auditPolicy + the live pool. The legacy
      // picker is gone from Settings entirely -- including the eligible-candidate
      // case, which is what makes this non-vacuous. Real Quick delegation lives
      // in the independent QuickAgentDelegationDialog and is covered by its own
      // suite, which is the control for "non-supervision delegation preserved".
      render(
        <SessionSettingsDialog
        surface="supervision"
          canControlAutomaticSupervision serverId="srv-1" sessionName="deck_proj_brain"
          label="Brain" description="desc" cwd="/proj" type="codex-sdk"
          activeModel={CODEX_MODEL_IDS[0]}
          sessionInstanceId="brain-instance-1" runtimeEpoch="brain-runtime-1"
          ws={{ connected: true, send() {}, onMessage: () => () => undefined } as any}
          peerAuditSessions={candidates as never}
          transportConfig={{ supervision: {
            mode: 'supervised_audit', backend: 'codex-sdk', model: CODEX_MODEL_IDS[0],
            timeoutMs: 12_000, promptVersion: 'supervision_decision_v1', maxAuditLoops: 2,
          } }}
          onClose={vi.fn()} onSaved={vi.fn()}
        />,
      );
      expect(screen.queryByTestId('peer-audit-chooser-row')).toBeNull();
      expect(screen.queryByTestId('session-supervision-peer-target-section')).toBeNull();
      expect(
        (screen.getByRole('button', { name: /save/i }) as HTMLButtonElement).disabled,
        'an absent manual auditor must never gate Save',
      ).toBe(false);
    });
  }

  it('hides the legacy manual auditor block, saves with zero candidates, and strips legacy target fields', async () => {
    // Supervision/auto-audit routes the auditor from auditPolicy + the live pool.
    // The legacy "delegate recent work" manual picker is meaningless there: it
    // must not render, must not gate Save (supervisionValid), and must not leave
    // auditTargetSessionName / auditTargetFingerprint / peerAuditPromptVersion in
    // the saved payload.
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        sessionInstanceId="brain-instance-1"
        runtimeEpoch="brain-runtime-1"
        ws={{ connected: true, send() {}, onMessage: () => () => undefined } as any}
        peerAuditSessions={[]}
        transportConfig={{
          supervision: {
            mode: 'supervised_audit',
            backend: 'codex-sdk',
            model: CODEX_MODEL_IDS[0],
            timeoutMs: 12_000,
            promptVersion: 'supervision_decision_v1',
            maxAuditLoops: 2,
            auditTargetSessionName: 'deck_sub_legacy_peer',
            peerAuditPromptVersion: 'peer_audit_v1',
          },
        }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    // 1. hidden in supervision/audit mode
    expect(
      screen.queryByTestId('peer-audit-chooser-row'),
      'the legacy manual auditor block must not render in audit mode',
    ).toBeNull();

    // 2. no eligible candidate must NOT block Save
    const save = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    expect(save.disabled, 'an absent manual auditor must not gate Save').toBe(false);

    // 3. legacy target fields are stripped from the payload
    fireEvent.click(save);
    await waitFor(() => { expect(patchSessionMock).toHaveBeenCalled(); });
    const saved = patchSessionMock.mock.calls.at(-1)?.[2] as { transportConfig?: { supervision?: Record<string, unknown> } };
    const supervision = saved.transportConfig?.supervision ?? {};
    expect(supervision, 'legacy auditor target must not be persisted').not.toHaveProperty('auditTargetSessionName');
    expect(supervision).not.toHaveProperty('auditTargetFingerprint');
    expect(supervision).not.toHaveProperty('peerAuditPromptVersion');
    expect(
      hasInvalidSessionSupervisionSnapshot(saved.transportConfig ?? null),
      'the exact targetless Web payload must satisfy the canonical server validator',
    ).toBe(false);
  });

  const renderAuditDialog = (supervisionOverrides: Record<string, unknown> = {}) => render(
    <SessionSettingsDialog
        surface="supervision"
      canControlAutomaticSupervision
      serverId="srv-1"
      sessionName="deck_proj_brain"
      label="Brain"
      description="desc"
      cwd="/proj"
      type="codex-sdk"
      activeModel={CODEX_MODEL_IDS[0]}
      sessionInstanceId="brain-instance-1"
      runtimeEpoch="brain-runtime-1"
      ws={{ connected: true, send() {}, onMessage: () => () => undefined } as any}
      peerAuditSessions={[]}
      transportConfig={{
        supervision: {
          mode: 'supervised_audit',
          backend: 'codex-sdk',
          model: CODEX_MODEL_IDS[0],
          timeoutMs: 12_000,
          promptVersion: 'supervision_decision_v1',
          maxAuditLoops: 2,
          ...supervisionOverrides,
        },
      }}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  );

  const severityBox = (level: string) => screen.getByTestId(`audit-blocking-severity-${level}`) as HTMLInputElement;

  it('shows P0-P4 blocking checkboxes with definitions, defaulting a legacy snapshot to P0 only', () => {
    renderAuditDialog();
    expect(screen.getByText('auditBlockingSeverities')).toBeDefined();
    for (const level of ['P0', 'P1', 'P2', 'P3', 'P4']) {
      expect(screen.getByTestId(`audit-blocking-severity-description-${level}`).textContent).toBe(level);
      expect(severityBox(level).checked, `${level} checked`).toBe(level === 'P0');
    }
    // The single remaining level cannot be cleared.
    expect(severityBox('P0').disabled).toBe(true);
    expect(screen.getByTestId('audit-non-finding-policy').textContent).toBe(
      'auditNonFindingTitleauditNonFindingHelp',
    );
  });

  it('locks P0 permanently while letting P1-P4 be independently added and removed (including direct P2)', async () => {
    renderAuditDialog();
    // Directly add P2 without selecting P1: P0 remains checked & disabled; P2 is checked & enabled.
    fireEvent.click(severityBox('P2'));
    expect(severityBox('P0').checked).toBe(true);
    expect(severityBox('P0').disabled).toBe(true);
    expect(severityBox('P1').checked).toBe(false);
    expect(severityBox('P2').checked).toBe(true);
    expect(severityBox('P2').disabled).toBe(false);

    // Also add P1: P0 must STILL remain locked/disabled, and a click/uncheck attempt is ignored.
    fireEvent.click(severityBox('P1'));
    expect(severityBox('P0').checked).toBe(true);
    expect(severityBox('P0').disabled).toBe(true);
    severityBox('P0').click();
    expect(severityBox('P0').checked).toBe(true);
    // Even if disabled were bypassed and an uncheck change fired directly, P0 stays checked & persisted.
    severityBox('P0').disabled = false;
    fireEvent.click(severityBox('P0'));
    expect(severityBox('P0').checked).toBe(true);
    severityBox('P0').disabled = true;

    // Removing P1 drops back to P0 + P2, and saving persists ['P0', 'P2'].
    fireEvent.click(severityBox('P1'));
    expect(severityBox('P1').checked).toBe(false);
    expect(severityBox('P2').checked).toBe(true);
    expect(severityBox('P2').disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => { expect(patchSessionMock).toHaveBeenCalled(); });
    const saved = patchSessionMock.mock.calls.at(-1)?.[2] as { transportConfig?: { supervision?: Record<string, unknown> } };
    expect(saved.transportConfig?.supervision?.auditBlockingSeverities).toEqual(['P0', 'P2']);
    expect(hasInvalidSessionSupervisionSnapshot(saved.transportConfig ?? null)).toBe(false);

    // Optional level P2 can be unchecked back down to P0-only.
    fireEvent.click(severityBox('P2'));
    expect(severityBox('P2').checked).toBe(false);
    expect(severityBox('P0').checked).toBe(true);
    expect(severityBox('P0').disabled).toBe(true);
  });

  it('restores persisted blocking severities and self-heals a legacy snapshot missing P0', async () => {
    renderAuditDialog({ auditBlockingSeverities: ['P1'] });
    expect(severityBox('P0').checked).toBe(true);
    expect(severityBox('P0').disabled).toBe(true);
    expect(severityBox('P1').checked).toBe(true);
    expect(severityBox('P1').disabled).toBe(false);
    expect(severityBox('P2').checked).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => { expect(patchSessionMock).toHaveBeenCalled(); });
    const saved = patchSessionMock.mock.calls.at(-1)?.[2] as { transportConfig?: { supervision?: Record<string, unknown> } };
    expect(saved.transportConfig?.supervision?.auditBlockingSeverities).toEqual(['P0', 'P1']);
  });

  it('persists the default Brain model to account defaults without another pool interaction', async () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const primary = screen.getByTestId('supervision-execution-pool-primary');
    const economy = screen.getByTestId('supervision-execution-pool-economy');
    expect(within(primary).getByLabelText(`primary:configured:codex-sdk:${CODEX_MODEL_IDS[0]}`)).toHaveProperty('checked', true);
    expect(within(primary).getByTestId('supervision-execution-pool-primary-empty')).toBeDefined();
    expect(within(economy).getByTestId('supervision-execution-pool-economy-empty')).toBeDefined();

    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(saveSupervisorDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({
        executionPools: expect.objectContaining({
          state: 'configured',
          primaryDevelopmentPool: expect.objectContaining({
            configs: [expect.objectContaining({ model: CODEX_MODEL_IDS[0] })],
          }),
          economyTaskPool: expect.objectContaining({ configs: [] }),
        }),
      }));
      expect(patchSessionMock).not.toHaveBeenCalled();
    });
  });

  it('allows adding a low-tier model to the economy pool', async () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession({
          sessionName: 'deck_sub_spark',
          label: 'Spark helper',
          activeModel: 'gpt-5.3-codex-spark',
          requestedModel: 'gpt-5.3-codex-spark',
        })]}
        transportConfig={{
          supervision: {
            mode: 'supervised',
            backend: 'codex-sdk',
            model: CODEX_MODEL_IDS[0],
            timeoutMs: 30_000,
            promptVersion: 'supervision_decision_v1',
          },
        }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const primary = screen.getByTestId('supervision-execution-pool-primary');
    const economy = screen.getByTestId('supervision-execution-pool-economy');
    expect(within(primary).queryByLabelText('primary:deck_sub_spark')).toBeNull();
    const economySpark = within(economy).getByLabelText('economy:deck_sub_spark');
    fireEvent.click(economySpark);
    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(saveSupervisorDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({
        executionPools: expect.objectContaining({
          state: 'configured',
          primaryDevelopmentPool: expect.objectContaining({
            configs: [expect.objectContaining({ model: CODEX_MODEL_IDS[0] })],
          }),
          economyTaskPool: expect.objectContaining({
            configs: [expect.objectContaining({ model: 'gpt-5.3-codex-spark' })],
          }),
        }),
      }));
      expect(patchSessionMock).toHaveBeenCalledWith('srv-1', 'deck_proj_brain', expect.objectContaining({
        transportConfig: expect.objectContaining({
          supervision: expect.objectContaining({
            executionPools: expect.objectContaining({
              economyTaskPool: expect.objectContaining({
                configs: [expect.objectContaining({ model: 'gpt-5.3-codex-spark' })],
              }),
            }),
          }),
        }),
      }));
    });
  });

  it('derives pool candidates only from open reply-capable sub-sessions with known models', () => {
    const candidates = buildSupervisionExecutionPoolCandidates({
      sessionName: 'deck_proj_brain',
      sessions: [
        makePeerAuditSession({ sessionName: 'deck_sub_ready', label: 'Ready', state: 'idle', activeModel: 'gpt-5.6' }),
        makePeerAuditSession({ sessionName: 'deck_sub_starting', label: 'Starting', state: 'starting', activeModel: 'gpt-5.5' }),
        makePeerAuditSession({ sessionName: 'deck_sub_stopped', state: 'stopped' }),
        makePeerAuditSession({ sessionName: 'deck_sub_closed', closedAt: Date.now() }),
        makePeerAuditSession({ sessionName: 'deck_sub_shell', type: 'shell' }),
        makePeerAuditSession({ sessionName: 'deck_sub_unknown', activeModel: null, requestedModel: null, modelDisplay: null }),
        makePeerAuditSession({ sessionName: 'deck_sub_other', parentSession: 'deck_other_brain' }),
      ],
    });

    expect(candidates.map((candidate) => candidate.sessionNames)).toEqual([
      ['deck_sub_ready'],
      ['deck_sub_starting'],
    ]);
    expect(candidates[0]).toMatchObject({
      label: 'Ready',
      config: {
        agentType: 'codex-sdk',
        providerFamily: 'openai',
        runtimeType: 'transport',
        model: 'gpt-5.6',
      },
    });
  });

  it('deduplicates canonical constraints while retaining Cx, CC preset, Cursor, and Ds live evidence', () => {
    const candidates = buildSupervisionExecutionPoolCandidates({
      sessionName: 'deck_proj_brain',
      sessions: [
        makePeerAuditSession({ sessionName: 'deck_sub_cx1', label: 'Cx1', activeModel: 'gpt-5.6' }),
        makePeerAuditSession({ sessionName: 'deck_sub_cx2', label: 'Cx2', activeModel: 'gpt-5.6' }),
        makePeerAuditSession({ sessionName: 'deck_sub_cursor', label: 'Cursor', type: 'cursor-headless', providerId: 'cursor', activeModel: 'cursor-large' }),
        makePeerAuditSession({ sessionName: 'deck_sub_ds', label: 'Ds', type: 'deepseek-harness', providerId: 'deepseek', activeModel: 'deepseek-reasoner' }),
        makePeerAuditSession({ sessionName: 'deck_sub_cc_a1', label: 'CC A1', type: 'claude-code-sdk', providerId: 'anthropic', activeModel: 'MiniMax-M3', ccPresetId: 'preset-a' }),
        makePeerAuditSession({ sessionName: 'deck_sub_cc_a2', label: 'CC A2', type: 'claude-code-sdk', providerId: 'anthropic', activeModel: 'MiniMax-M3', ccPresetId: 'preset-a' }),
        makePeerAuditSession({ sessionName: 'deck_sub_cc_b', label: 'CC B', type: 'claude-code-sdk', providerId: 'anthropic', activeModel: 'MiniMax-M3', ccPresetId: 'preset-b' }),
        makePeerAuditSession({ sessionName: 'deck_sub_bad_preset', type: 'openclaw', ccPresetId: 'preset-a' }),
        makePeerAuditSession({ sessionName: 'deck_sub_clone', executionCloneKind: 'supervision-execution', parentRunId: 'run-1' }),
        makePeerAuditSession({ sessionName: 'deck_sub_parent_run', parentRunId: 'run-2' }),
        makePeerAuditSession({ sessionName: 'deck_sub_stopped', state: 'stopped' }),
        makePeerAuditSession({ sessionName: 'deck_sub_unknown', activeModel: null, requestedModel: null, modelDisplay: null }),
        makePeerAuditSession({ sessionName: 'deck_sub_shell', type: 'shell' }),
      ],
    });

    expect(candidates).toHaveLength(5);
    expect(candidates.find((candidate) => candidate.config.agentType === 'codex-sdk')).toMatchObject({
      sessionNames: ['deck_sub_cx1', 'deck_sub_cx2'],
      labels: ['Cx1', 'Cx2'],
      matchingSessionCount: 2,
      config: { providerFamily: 'openai', model: 'gpt-5.6' },
    });
    expect(candidates.map((candidate) => candidate.config.agentType)).toEqual(expect.arrayContaining([
      'cursor-headless', 'deepseek-harness', 'claude-code-sdk',
    ]));
    const presets = candidates
      .filter((candidate) => candidate.config.agentType === 'claude-code-sdk')
      .sort((left, right) => (left.config.ccPresetId ?? '').localeCompare(right.config.ccPresetId ?? ''));
    expect(presets.map((candidate) => [candidate.config.ccPresetId, candidate.sessionNames])).toEqual([
      ['preset-a', ['deck_sub_cc_a1', 'deck_sub_cc_a2']],
      ['preset-b', ['deck_sub_cc_b']],
    ]);
  });

  it('shows session, SDK, and model and keeps primary/economy selection mutually exclusive', () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession({
          sessionName: 'deck_sub_worker',
          label: 'Integration worker',
          activeModel: 'gpt-5.6',
          requestedModel: 'gpt-5.6',
        })]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const primary = screen.getByTestId('supervision-execution-pool-primary');
    const economy = screen.getByTestId('supervision-execution-pool-economy');
    const primaryWorker = within(primary).getByLabelText('primary:deck_sub_worker') as HTMLInputElement;
    const economyWorker = within(economy).getByLabelText('economy:deck_sub_worker') as HTMLInputElement;
    expect(primary.textContent).toContain('Integration worker');
    expect(primary.textContent).toContain('deck_sub_worker');
    expect(primary.textContent).toContain('codex_sdk · gpt-5.6');

    fireEvent.click(primaryWorker);
    expect(primaryWorker.checked).toBe(true);
    expect(economyWorker.checked).toBe(false);
    fireEvent.click(economyWorker);
    expect(primaryWorker.checked).toBe(false);
    expect(economyWorker.checked).toBe(true);
    fireEvent.click(primaryWorker);
    expect(primaryWorker.checked).toBe(true);
    expect(economyWorker.checked).toBe(false);
  });

  it('defaults a primary pool entry to the both role, offers executor/auditor/both, and persists the choice', async () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession({
          sessionName: 'deck_sub_worker',
          label: 'Integration worker',
          activeModel: 'gpt-5.6',
          requestedModel: 'gpt-5.6',
        })]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const primary = screen.getByTestId('supervision-execution-pool-primary');
    const economy = screen.getByTestId('supervision-execution-pool-economy');
    const primaryWorker = within(primary).getByLabelText('primary:deck_sub_worker') as HTMLInputElement;
    fireEvent.click(primaryWorker);

    const capabilityId = 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6';
    const roleSelect = within(primary).getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement;
    expect(roleSelect.value).toBe('both');
    // The economy pool never shows a role selector: auditors always come from primary.
    expect(within(economy).queryByTestId(`supervision-execution-pool-role-${capabilityId}`)).toBeNull();

    // A native 'change' dispatch (not the fireEvent.change/changeSelect
    // helper, whose synthetic event this nested-in-label <select> did not
    // react to in this environment), wrapped in act() so the resulting
    // state update is flushed before the very next interaction reads it.
    act(() => {
      roleSelect.value = 'executor';
      roleSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);

    await waitFor(() => expect(saveSupervisorDefaultsMock).toHaveBeenCalled());
    const saved = saveSupervisorDefaultsMock.mock.calls.at(-1)?.[0] as {
      executionPools?: { primaryDevelopmentPool?: { configs?: Array<Record<string, unknown>> } };
    };
    const config = saved.executionPools?.primaryDevelopmentPool?.configs?.find((entry) => entry.capabilityId === capabilityId);
    expect(config).toMatchObject({ role: 'executor' });
  });

  it.each(['executor', 'auditor', 'both'] as const)('reopens the live grouped candidate with the saved %s role', async (role) => {
    const props = {
      surface: 'supervision' as const, canControlAutomaticSupervision: true,
      serverId: 'srv-1', sessionName: 'deck_proj_brain', label: 'Brain', description: '', cwd: '/proj',
      type: 'codex-sdk', activeModel: CODEX_MODEL_IDS[0], transportConfig: null,
      peerAuditSessions: [makePeerAuditSession(), makePeerAuditSession({ sessionName: 'deck_sub_peer2' })],
      onClose: vi.fn(), onSaved: vi.fn(),
    };
    const capabilityId = 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6';
    const { unmount } = render(<SessionSettingsDialog {...props} />);
    const primary = screen.getByTestId('supervision-execution-pool-primary');
    fireEvent.click(within(primary).getByLabelText('primary:deck_sub_peer,deck_sub_peer2'));
    act(() => {
      const select = within(primary).getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement;
      select.value = role;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);
    await waitFor(() => expect(saveSupervisorDefaultsMock).toHaveBeenCalled());
    const saved = saveSupervisorDefaultsMock.mock.calls.at(-1)?.[0];
    unmount();
    fetchSupervisorDefaultsMock.mockResolvedValue(saved);
    render(<SessionSettingsDialog {...props} />);
    await waitFor(() => expect((screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement).value).toBe(role));
    const economy = screen.getByTestId('supervision-execution-pool-economy');
    fireEvent.click(within(economy).getByLabelText('economy:deck_sub_peer,deck_sub_peer2'));
    fireEvent.click(within(screen.getByTestId('supervision-execution-pool-primary')).getByLabelText('primary:deck_sub_peer,deck_sub_peer2'));
    expect((screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement).value).toBe(role);
  });

  it.each(['executor', 'auditor', 'both'] as const)('renders a configured-only %s entry without fabricating a live candidate', async (role) => {
    const capabilityId = 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6';
    fetchSupervisorDefaultsMock.mockResolvedValue({ executionPools: {
      state: 'configured', primaryDevelopmentPool: { configs: [{
        capabilityId, agentType: 'codex-sdk', runtimeType: 'transport', providerFamily: 'openai', model: 'gpt-5.6', role,
      }] }, economyTaskPool: { configs: [{
        capabilityId, agentType: 'codex-sdk', runtimeType: 'transport', providerFamily: 'openai', model: 'gpt-5.6', role: 'both',
      }] },
    } });
    render(<SupervisionSettingsDialog canControlAutomaticSupervision serverId="srv-1" sessionName="deck_proj_brain" label="" description="" cwd="/proj"
      type="codex-sdk" activeModel={CODEX_MODEL_IDS[0]} transportConfig={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect((screen.getByTestId(`supervision-execution-pool-role-${capabilityId}`) as HTMLSelectElement).value).toBe(role));
    const checkbox = screen.getByLabelText('primary:configured:codex-sdk:gpt-5.6');
    expect((checkbox as HTMLInputElement).checked).toBe(true);
    fireEvent.click(checkbox);
    expect(screen.queryByTestId(`supervision-execution-pool-role-${capabilityId}`)).toBeNull();
  });

  it('persists a CC preset constraint without binding it to a live session', async () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession({
          sessionName: 'deck_sub_cc_preset',
          label: 'CC preset worker',
          type: 'claude-code-sdk',
          providerId: 'anthropic',
          activeModel: 'MiniMax-M3',
          requestedModel: 'MiniMax-M3',
          ccPresetId: 'preset-a',
        })]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    fireEvent.click(within(screen.getByTestId('supervision-execution-pool-primary'))
      .getByLabelText('primary:deck_sub_cc_preset'));
    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);

    await waitFor(() => expect(saveSupervisorDefaultsMock).toHaveBeenCalled());
    const saved = saveSupervisorDefaultsMock.mock.calls.at(-1)?.[0] as {
      executionPools?: { primaryDevelopmentPool?: { configs?: Array<Record<string, unknown>> } };
    };
    const preset = saved.executionPools?.primaryDevelopmentPool?.configs
      ?.find((config) => config.ccPresetId === 'preset-a');
    expect(preset).toMatchObject({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      model: 'minimax-m3',
      ccPresetId: 'preset-a',
    });
    expect(preset).not.toHaveProperty('sessionName');
  });

  it('shows an owner-authoritative empty-pool catalog to a participant once per constraint and leaves it unchecked', async () => {
    fetchSupervisorDefaultsMock.mockResolvedValue({
      backend: 'codex-sdk',
      model: CODEX_MODEL_IDS[0],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: { configs: [], controls: DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.primary },
        economyTaskPool: { configs: [], controls: DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.economy },
      },
    });
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      {
        sessionName: 'deck_sub_cx_one', parentSession: 'deck_proj_brain', type: 'codex-sdk', runtimeType: 'transport',
        label: 'Cx one', activeModel: 'gpt-5.6', providerId: 'openai', ccPresetId: null,
        capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6', ownerCatalog: true,
      },
      {
        sessionName: 'deck_sub_cx_two', parentSession: 'deck_proj_brain', type: 'codex-sdk', runtimeType: 'transport',
        label: 'Cx two', activeModel: 'gpt-5.6', providerId: 'openai', ccPresetId: null,
        capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6', ownerCatalog: true,
      },
      {
        sessionName: 'deck_sub_cc_preset', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport',
        label: 'CC preset', activeModel: 'minimax-m3', providerId: 'anthropic', ccPresetId: 'preset-a',
        capabilityId: 'supervision-exec-v1-cc-preset:transport:claude-code-sdk:anthropic:preset-a:minimax-m3', ownerCatalog: true,
      },
    ]);
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const primary = screen.getByTestId('supervision-execution-pool-primary');
    const economy = screen.getByTestId('supervision-execution-pool-economy');
    const primaryCx = await within(primary).findByLabelText('primary:deck_sub_cx_one,deck_sub_cx_two') as HTMLInputElement;
    const economyCx = within(economy).getByLabelText('economy:deck_sub_cx_one,deck_sub_cx_two') as HTMLInputElement;
    const economyPreset = within(economy).getByLabelText('economy:deck_sub_cc_preset') as HTMLInputElement;
    expect(primaryCx.checked).toBe(false);
    expect(economyCx.checked).toBe(false);
    expect(economyPreset.checked).toBe(false);
    expect(primary.textContent).toContain('×2');
    await waitFor(() => expect(primary.querySelectorAll('input[type="checkbox"]')).toHaveLength(2));

    fireEvent.click(economyPreset);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(saveSupervisorDefaultsMock).toHaveBeenCalled());
    const saved = saveSupervisorDefaultsMock.mock.calls.at(-1)?.[0] as {
      executionPools?: {
        primaryDevelopmentPool?: { configs?: Array<Record<string, unknown>> };
        economyTaskPool?: { configs?: Array<Record<string, unknown>> };
      };
    };
    expect(saved.executionPools?.primaryDevelopmentPool?.configs).toEqual([]);
    expect(saved.executionPools?.economyTaskPool?.configs).toEqual([
      expect.objectContaining({ ccPresetId: 'preset-a' }),
    ]);
  });

  it('clears an owner catalog immediately when the covered session scope changes and the replacement load fails', async () => {
    fetchSupervisorDefaultsMock.mockResolvedValue(null);
    fetchExecutionPoolCatalogMock
      .mockResolvedValueOnce([{
        sessionName: 'deck_sub_old', parentSession: 'deck_proj_brain', type: 'codex-sdk', runtimeType: 'transport',
        label: 'Old owner candidate', activeModel: 'gpt-5.6', providerId: 'openai', ccPresetId: null,
        capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6', ownerCatalog: true,
      }])
      .mockRejectedValueOnce(new Error('new owner denied'));
    const view = render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        peerAuditSessions={[]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getAllByText('Old owner candidate')).toHaveLength(2));

    view.rerender(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-2"
        sessionName="deck_other_brain"
        label="Other"
        description="desc"
        cwd="/other"
        type="codex-sdk"
        peerAuditSessions={[]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.queryAllByText('Old owner candidate')).toHaveLength(0);
    await waitFor(() => expect(fetchExecutionPoolCatalogMock).toHaveBeenCalledWith('srv-2', 'deck_other_brain'));
    expect(screen.queryAllByText('Old owner candidate')).toHaveLength(0);
  });

  it('routes each pool add button to the existing sub-session launcher and accepts the new starting session immediately', () => {
    const onAddPoolSession = vi.fn();
    const view = render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[]}
        transportConfig={null}
        onAddPoolSession={onAddPoolSession}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    fireEvent.click(within(screen.getByTestId('supervision-execution-pool-primary'))
      .getByRole('button', { name: 'addPoolSession' }));
    expect(onAddPoolSession).toHaveBeenCalledWith('primary');

    view.rerender(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession({
          sessionName: 'deck_sub_new',
          label: 'New provider',
          state: 'starting',
          activeModel: 'gpt-5.5',
          requestedModel: 'gpt-5.5',
        })]}
        transportConfig={null}
        onAddPoolSession={onAddPoolSession}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(within(screen.getByTestId('supervision-execution-pool-primary'))
      .getByLabelText('primary:deck_sub_new')).toBeDefined();
  });

  it('portals above control overlays and always keeps Close and Cancel actionable', () => {
    const onClose = vi.fn();
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        transportConfig={null}
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );

    const overlay = document.querySelector('.session-settings-overlay');
    expect(overlay?.parentElement).toBe(document.body);
    fireEvent.click(screen.getByRole('button', { name: /^close$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('uses the responsive themed settings shell instead of native dialog chrome', () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const dialog = document.querySelector('.session-settings-dialog');
    expect(dialog).toBeTruthy();
    expect(dialog?.querySelector('.session-settings-header')).toBeTruthy();
    expect(dialog?.querySelector('.session-settings-body')).toBeTruthy();
    expect(dialog?.querySelector('.session-settings-footer')).toBeTruthy();
    expect(dialog?.querySelectorAll('.session-settings-card')).toHaveLength(2);
    expect(dialog?.querySelector('.session-settings-audit-severities')).toBeTruthy();
    expect(dialog?.querySelector('.session-settings-task-pairs')).toBeTruthy();
    expect(dialog?.querySelectorAll('.session-settings-subsection').length).toBeGreaterThanOrEqual(2);

    const close = screen.getByRole('button', { name: /^close$/i });
    expect(close.classList.contains('session-settings-close')).toBe(true);
    expect(close.textContent).toContain('×');
  });

  it('shows unsupported copy for process sessions', () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex"
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.getByText('unsupported')).toBeDefined();
  });

  it('shows an invalid stored config warning when the persisted supervision snapshot is corrupt', () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        transportConfig={{
          supervision: {
            mode: 'supervised',
            backend: 'bad-backend',
            model: '',
            timeoutMs: 0,
            promptVersion: '',
            maxParseRetries: 0,
          },
        }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.getByText('invalidStoredConfig')).toBeDefined();
  });

  it('submits sub-session supervision updates through patchSubSession without task-pair fields', async () => {
    const onSaved = vi.fn();
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_sub_abcd1234"
        subSessionId="abcd1234"
        label="Worker"
        description=""
        cwd="/proj"
        type="codex-sdk"
        parentSession="deck_proj_brain"
        peerAuditSessions={[makePeerAuditSession()]}
        transportConfig={{ supervision: { mode: 'supervised', backend: 'codex-sdk', model: CODEX_MODEL_IDS[0], timeoutMs: 30_000, promptVersion: 'supervision_decision_v1' } }}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );

    expect(screen.queryByTestId('task-pair-settings')).toBeNull();
    fireEvent.click(within(screen.getByTestId('supervision-execution-pool-primary')).getByLabelText('primary:deck_sub_peer'));
    fireEvent.click(screen.getByTestId('audit-blocking-severity-P1'));
    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(patchSubSessionMock).toHaveBeenCalledWith('srv-1', 'abcd1234', expect.objectContaining({
        transportConfig: expect.objectContaining({
          supervision: expect.objectContaining({
            mode: 'supervised',
            auditBlockingSeverities: ['P0', 'P1'],
          }),
        }),
      }));
    });
    const patchedSupervision = (patchSubSessionMock.mock.calls.at(-1)?.[2] as {
      transportConfig?: { supervision?: Record<string, unknown> };
    })?.transportConfig?.supervision;
    expect(patchedSupervision).not.toHaveProperty('pairEngine');
    expect(patchedSupervision).not.toHaveProperty('pairMaxConcurrency');
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({
      transportConfig: expect.objectContaining({
        supervision: expect.objectContaining({
          auditBlockingSeverities: ['P0', 'P1'],
        }),
      }),
    }));
  });

  it('persists execution pool updates onto the session snapshot even while stored mode stays off', async () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession()]}
        transportConfig={{ supervision: { mode: 'off' } }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    fireEvent.click(within(screen.getByTestId('supervision-execution-pool-primary')).getByLabelText('primary:deck_sub_peer'));
    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(saveSupervisorDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({
        executionPools: expect.objectContaining({
          state: 'configured',
          primaryDevelopmentPool: expect.objectContaining({
            configs: expect.arrayContaining([
              expect.objectContaining({ agentType: 'codex-sdk', model: 'gpt-5.6' }),
            ]),
          }),
        }),
      }));
    });
    await waitFor(() => {
      expect(patchSessionMock).toHaveBeenCalledWith('srv-1', 'deck_proj_brain', expect.objectContaining({
        transportConfig: expect.objectContaining({
          supervision: expect.objectContaining({
            mode: 'off',
            executionPools: expect.objectContaining({
              state: 'configured',
              primaryDevelopmentPool: expect.objectContaining({
                configs: expect.arrayContaining([
                  expect.objectContaining({ agentType: 'codex-sdk', model: 'gpt-5.6' }),
                ]),
              }),
            }),
          }),
        }),
      }));
    });
    expect(patchSubSessionMock).not.toHaveBeenCalled();
  });

  it('syncs model list and resets model when provider is switched', async () => {
    const ws = makeIdentityAckWs();
    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        requestedModel={CODEX_MODEL_IDS[0]}
        transportConfig={null}
        surface="session"
        ws={ws as any}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    // Initial state: model list contains Codex models, no Claude models
    const modelSelect = screen.getByLabelText('label') as HTMLSelectElement;
    const initialOptions = [...modelSelect.options].map((o) => o.value);
    expect(initialOptions.some((id) => CODEX_MODEL_IDS.includes(id as typeof CODEX_MODEL_IDS[number]))).toBe(true);
    expect(initialOptions.some((id) => CLAUDE_CODE_MODEL_IDS.includes(id as typeof CLAUDE_CODE_MODEL_IDS[number]))).toBe(false);

    // Switch provider to claude-code-sdk
    const typeSelect = screen.getByTestId('session-agent-type') as HTMLSelectElement;
    expect(typeSelect.value).toBe('codex-sdk');
    changeSelect(typeSelect, 'claude-code-sdk');

    // Model list must now contain Claude models
    await waitFor(() => {
      const options = [...modelSelect.options].map((o) => o.value);
      expect(options.some((id) => CLAUDE_CODE_MODEL_IDS.includes(id as typeof CLAUDE_CODE_MODEL_IDS[number]))).toBe(true);
    });

    // Selected model must have been reset to a Claude default (not a stale Codex model)
    await waitFor(() => {
      expect(modelSelect.value).toBe(DEFAULT_CLAUDE_CODE_MODEL_ID);
    });

    // A provider switch is committed by Save, not a separate /model command.
    const applyButton = await screen.findByRole('button', { name: 'apply' });
    expect((applyButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(patchSessionMock).toHaveBeenCalledWith('srv-1', 'deck_proj_brain', {
      agentType: 'claude-code-sdk', requestedModel: DEFAULT_CLAUDE_CODE_MODEL_ID, activeModel: null,
    }));
    expect(ws.sendSessionMessage).not.toHaveBeenCalled();
  });

  it('resets model to DEFAULT_CLAUDE_CODE_MODEL_ID when switching provider to claude-code CLI', async () => {
    const ws = makeIdentityAckWs();
    const onClose = vi.fn();
    render(<SessionSettingsDialog
      serverId="srv-1" sessionName="deck_proj_brain"
      label="Brain" description="" cwd="/proj" type="codex-sdk"
      activeModel={CODEX_MODEL_IDS[0]} requestedModel={CODEX_MODEL_IDS[0]} modelDisplay={CODEX_MODEL_IDS[0]}
      transportConfig={null} surface="session" ws={ws as any} onClose={onClose}
    />);

    const typeSelect = screen.getByTestId('session-agent-type') as HTMLSelectElement;
    changeSelect(typeSelect, 'claude-code');

    const modelSelect = screen.getByLabelText('label') as HTMLSelectElement;
    await waitFor(() => {
      expect(modelSelect.value).toBe(DEFAULT_CLAUDE_CODE_MODEL_ID);
    });

    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(patchSessionMock).toHaveBeenCalledWith('srv-1', 'deck_proj_brain', {
      agentType: 'claude-code', requestedModel: DEFAULT_CLAUDE_CODE_MODEL_ID, activeModel: null,
    }));
    expect(ws.sendSessionMessage).not.toHaveBeenCalled();
  });

  it.each([undefined, 'sub-1'])('saves Codex to AGY once for %s and clears the old active display', async (subSessionId) => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<SessionSettingsDialog
      serverId="srv-1" sessionName="deck_proj_brain" subSessionId={subSessionId}
      label="Brain" description="" cwd="/proj" type="codex-sdk"
      activeModel={CODEX_MODEL_IDS[0]} requestedModel={CODEX_MODEL_IDS[0]} modelDisplay={CODEX_MODEL_IDS[0]}
      transportConfig={null} surface="session" onClose={onClose} onSaved={onSaved}
    />);
    changeSelect(screen.getByTestId('session-agent-type'), AGY_SDK_PROVIDER_ID);
    await waitFor(() => expect((screen.getByLabelText('label') as HTMLSelectElement).value).toBe(AGY_DEFAULT_MODEL_ID));
    expect(onSaved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    const patch = subSessionId ? patchSubSessionMock : patchSessionMock;
    await waitFor(() => expect(patch).toHaveBeenCalledWith('srv-1', subSessionId ?? 'deck_proj_brain', {
      [subSessionId ? 'type' : 'agentType']: AGY_SDK_PROVIDER_ID,
      requestedModel: AGY_DEFAULT_MODEL_ID,
      activeModel: null,
    }));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({
      type: AGY_SDK_PROVIDER_ID, requestedModel: AGY_DEFAULT_MODEL_ID, activeModel: null, modelDisplay: null,
    }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps gemini-helium-high over upstream carbon-medium default, adopts a live default only when helium-high is absent, and remembers manual AGY choices', async () => {
    const handlers = new Set<(message: unknown) => void>();
    const ws = { connected: true, onMessage: (cb: (message: unknown) => void) => { handlers.add(cb); return () => handlers.delete(cb); }, requestTransportModels: () => 'agy-switch' };
    render(<SessionSettingsDialog serverId="srv-1" sessionName="deck_proj_brain" label="Brain" description="" cwd="/proj"
      type="codex-sdk" activeModel={CODEX_MODEL_IDS[0]} requestedModel={CODEX_MODEL_IDS[0]}
      transportConfig={null} surface="session" ws={ws as any} onClose={vi.fn()} onSaved={vi.fn()} />);
    changeSelect(screen.getByTestId('session-agent-type'), AGY_SDK_PROVIDER_ID);
    await waitFor(() => expect((screen.getByLabelText('label') as HTMLSelectElement).value).toBe(AGY_DEFAULT_MODEL_ID));

    // Upstream carbon-medium must NOT override gemini-helium-high when helium-high is in the catalog.
    act(() => handlers.forEach((handler) => handler({ type: 'transport.models_response', agentType: AGY_SDK_PROVIDER_ID,
      sessionName: 'deck_proj_brain', requestId: 'agy-switch', models: [{ id: AGY_DEFAULT_MODEL_ID }, { id: 'gemini-4-carbon-medium' }, { id: 'manual-choice' }], defaultModel: 'gemini-4-carbon-medium' })));
    await waitFor(() => expect((screen.getByLabelText('label') as HTMLSelectElement).value).toBe(AGY_DEFAULT_MODEL_ID));

    // When a catalog genuinely lacks gemini-helium-high, fall back to its defaultModel unless manually overridden.
    act(() => handlers.forEach((handler) => handler({ type: 'transport.models_response', agentType: AGY_SDK_PROVIDER_ID,
      sessionName: 'deck_proj_brain', requestId: 'agy-switch', models: [{ id: 'live-default' }, { id: 'manual-choice' }], defaultModel: 'live-default' })));
    await waitFor(() => expect((screen.getByLabelText('label') as HTMLSelectElement).value).toBe('live-default'));

    changeSelect(screen.getByLabelText('label'), 'manual-choice');
    act(() => handlers.forEach((handler) => handler({ type: 'transport.models_response', agentType: AGY_SDK_PROVIDER_ID,
      sessionName: 'deck_proj_brain', requestId: 'agy-switch', models: [{ id: AGY_DEFAULT_MODEL_ID }, { id: 'manual-choice' }, { id: 'later-default' }], defaultModel: 'later-default' })));
    expect((screen.getByLabelText('label') as HTMLSelectElement).value).toBe('manual-choice');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(patchSessionMock).toHaveBeenCalledWith('srv-1', 'deck_proj_brain', {
      agentType: AGY_SDK_PROVIDER_ID, requestedModel: 'manual-choice', activeModel: null,
    }));
    expect(loadAgyModelPreference()).toBe('manual-choice');
  });

  it.each([
    { from: AGY_SDK_PROVIDER_ID, to: 'codex-sdk', expected: CODEX_MODEL_IDS[0] },
    { from: 'codex-sdk', to: 'shell', expected: null },
  ])('uses the target default or clears models for $from to $to', async ({ from, to, expected }) => {
    const oldModel = from === AGY_SDK_PROVIDER_ID ? AGY_DEFAULT_MODEL_ID : CODEX_MODEL_IDS[0];
    const onSaved = vi.fn();
    render(<SessionSettingsDialog serverId="srv-1" sessionName="deck_proj_brain" label="Brain" description="" cwd="/proj"
      type={from} activeModel={oldModel} requestedModel={oldModel} transportConfig={null}
      surface="session" onClose={vi.fn()} onSaved={onSaved} />);
    changeSelect(screen.getByTestId('session-agent-type'), to);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(patchSessionMock).toHaveBeenCalledWith('srv-1', 'deck_proj_brain', {
      agentType: to, requestedModel: expected, activeModel: null,
    }));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({
      requestedModel: expected, activeModel: null, modelDisplay: null,
    }));
  });

  it('does not change model for metadata-only saves or publish a failed provider save', async () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    patchSessionMock.mockRejectedValueOnce(new Error('offline'));
    render(<SessionSettingsDialog serverId="srv-1" sessionName="deck_proj_brain" label="Brain" description="" cwd="/proj"
      type="codex-sdk" activeModel={CODEX_MODEL_IDS[0]} requestedModel={CODEX_MODEL_IDS[0]}
      transportConfig={null} surface="session" onClose={onClose} onSaved={onSaved} />);
    changeSelect(screen.getByTestId('session-agent-type'), AGY_SDK_PROVIDER_ID);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(document.querySelector('.session-settings-error')?.textContent).toContain('offline'));
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    changeSelect(screen.getByTestId('session-agent-type'), 'codex-sdk');
    fireEvent.input(inputForLabel('label'), { target: { value: 'New Brain' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(patchSessionMock).toHaveBeenLastCalledWith('srv-1', 'deck_proj_brain', { label: 'New Brain' }));
  });

  it('triggers providerChanged even when surface prop is omitted and sanitizes polluted agy-model preference', async () => {
    localStorage.setItem('imcodes-agy-model', 'gpt-6-sol');
    const onSaved = vi.fn();
    render(<SessionSettingsDialog serverId="srv-1" sessionName="deck_proj_brain" label="Brain" description="" cwd="/proj"
      type="codex-sdk" activeModel="gpt-6-sol" requestedModel="gpt-6-sol" transportConfig={null}
      onClose={vi.fn()} onSaved={onSaved} />);
    changeSelect(screen.getByTestId('session-agent-type'), AGY_SDK_PROVIDER_ID);
    await waitFor(() => expect((screen.getByLabelText('label') as HTMLSelectElement).value).toBe(AGY_DEFAULT_MODEL_ID));
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(patchSessionMock).toHaveBeenCalledWith('srv-1', 'deck_proj_brain', {
      agentType: AGY_SDK_PROVIDER_ID,
      requestedModel: AGY_DEFAULT_MODEL_ID,
      activeModel: null,
    }));
  });

  it('keeps shell and script agent options visible and selectable without share restriction', () => {
    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="codex-sdk"
        activeModel="gpt-6-sol"
        requestedModel="gpt-6-sol"
        transportConfig={null}
        surface="session"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const select = screen.getByTestId('session-agent-type') as HTMLSelectElement;
    const shellOption = select.querySelector('option[value="shell"]') as HTMLOptionElement | null;
    const scriptOption = select.querySelector('option[value="script"]') as HTMLOptionElement | null;
    expect(shellOption).not.toBeNull();
    expect(scriptOption).not.toBeNull();
    expect(shellOption!.disabled).toBe(false);
    expect(scriptOption!.disabled).toBe(false);
    expect(select.querySelector('option[value="claude-code"]')).not.toBeNull();
  });

  it('clears prior nonDeveloperAutoCollaboration override when Developer saves supervision settings with explicit pairEngine', async () => {
    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        peerAuditSessions={[makePeerAuditSession()]}
        transportConfig={{
          supervision: {
            mode: 'off',
            pairEngine: 'pairs',
            nonDeveloperAutoCollaboration: 'off',
          },
        }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const saveButton = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    await waitFor(() => expect(saveButton.disabled).toBe(false));
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(patchSessionMock).toHaveBeenCalled();
    });
    const savedPayload = patchSessionMock.mock.calls.at(-1)?.[2] as {
      transportConfig?: { supervision?: { pairEngine?: string; nonDeveloperAutoCollaboration?: string } };
    };
    expect(savedPayload.transportConfig?.supervision?.pairEngine).toBe('pairs');
    expect(savedPayload.transportConfig?.supervision?.nonDeveloperAutoCollaboration).toBeUndefined();
  });

  it('copies trimmed workingDir via one-click button, resets after 1500ms, and clears pending timer on unmount', async () => {
    const clipboardModule = await import('../../src/util/clipboard.js');
    const writeText = vi.fn().mockResolvedValue(undefined);
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const copySpy = vi.spyOn(clipboardModule, 'copyToClipboard');
    vi.useFakeTimers();
    try {
      const view = render(
        <SessionSettingsDialog
          serverId="srv-1"
          sessionName="deck_proj_brain"
          label="Brain"
          description="desc"
          cwd="  /Users/k/codes/codedeck/codedeck  "
          type="codex-sdk"
          activeModel={CODEX_MODEL_IDS[0]}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />,
      );

      const copyBtn = screen.getByTestId('session-working-dir-copy') as HTMLButtonElement;
      expect(copyBtn.type).toBe('button');
      expect(copyBtn.disabled).toBe(false);
      expect(copyBtn.textContent).toContain('copy');
      expect(copyBtn.closest('.input-with-browse')?.querySelector('input')?.disabled).toBe(true);

      await act(async () => {
        fireEvent.click(copyBtn);
        await Promise.resolve();
      });

      expect(copySpy).toHaveBeenCalledWith('/Users/k/codes/codedeck/codedeck', expect.any(Function));
      expect(writeText).toHaveBeenCalledWith('/Users/k/codes/codedeck/codedeck');
      expect(copyBtn.textContent).toContain('copied');
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(1500);
      });
      expect(copyBtn.textContent).toContain('copy');
      expect(vi.getTimerCount()).toBe(0);

      // Trigger copied state again and unmount before 1500ms expires -> timer is cleared cleanly
      await act(async () => {
        fireEvent.click(copyBtn);
        await Promise.resolve();
      });
      expect(vi.getTimerCount()).toBe(1);
      view.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      if (prevClipboard) {
        Object.defineProperty(navigator, 'clipboard', prevClipboard);
      } else {
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it('disables workingDir copy button when cwd is empty or whitespace-only', async () => {
    const clipboardModule = await import('../../src/util/clipboard.js');
    const copySpy = vi.spyOn(clipboardModule, 'copyToClipboard');
    try {
      const { rerender } = render(
        <SessionSettingsDialog
          serverId="srv-1"
          sessionName="deck_proj_brain"
          label="Brain"
          description="desc"
          cwd=""
          type="codex-sdk"
          activeModel={CODEX_MODEL_IDS[0]}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />,
      );

      let copyBtn = screen.getByTestId('session-working-dir-copy') as HTMLButtonElement;
      expect(copyBtn.disabled).toBe(true);
      fireEvent.click(copyBtn);
      expect(copySpy).not.toHaveBeenCalled();

      rerender(
        <SessionSettingsDialog
          serverId="srv-1"
          sessionName="deck_proj_brain"
          label="Brain"
          description="desc"
          cwd="   "
          type="codex-sdk"
          activeModel={CODEX_MODEL_IDS[0]}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />,
      );
      copyBtn = screen.getByTestId('session-working-dir-copy') as HTMLButtonElement;
      expect(copyBtn.disabled).toBe(true);
      fireEvent.click(copyBtn);
      expect(copySpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('supports batch switching execution pool models with unsaved-draft guard, preview, apply, and per-session results', async () => {
    switchExecutionPoolModelsMock.mockReset();
    fetchSupervisorDefaultsMock.mockResolvedValue({
      mode: 'supervised_audit',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [
            {
              capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:claude-sonnet-4-5',
              runtimeType: 'transport',
              agentType: 'claude-code-sdk',
              providerFamily: 'anthropic',
              model: 'claude-sonnet-4-5',
              role: 'executor',
            },
            {
              capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.4',
              runtimeType: 'transport',
              agentType: 'codex-sdk',
              providerFamily: 'openai',
              model: 'gpt-5.4',
              role: 'auditor',
            },
          ],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
        economyTaskPool: {
          configs: [],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
      },
    });
    fetchExecutionPoolCatalogMock.mockResolvedValue([]);
    switchExecutionPoolModelsMock.mockResolvedValueOnce({
      ok: true,
      dryRun: true,
      configUpdated: false,
      changed: true,
      updatedEntries: [{ pool: 'primary', ruleIndex: 0 }],
      unchangedEntries: [],
      matchedEntries: [{ pool: 'primary', ruleIndex: 0 }],
      sessionResults: [{
        sessionName: 'deck_sub_1',
        pool: 'primary',
        fromProvider: 'claude-code-sdk',
        toProvider: 'claude-code-sdk',
        fromModel: 'claude-sonnet-4-5',
        toModel: 'claude-opus-4-6',
        status: 'would_switch',
      }],
    }).mockResolvedValueOnce({
      ok: true,
      dryRun: false,
      configUpdated: true,
      changed: true,
      updatedEntries: [{ pool: 'primary', ruleIndex: 0 }],
      unchangedEntries: [],
      matchedEntries: [{ pool: 'primary', ruleIndex: 0 }],
      sessionResults: [{
        sessionName: 'deck_sub_1',
        pool: 'primary',
        fromProvider: 'claude-code-sdk',
        toProvider: 'claude-code-sdk',
        fromModel: 'claude-sonnet-4-5',
        toModel: 'claude-opus-4-6',
        status: 'skipped',
        reason: 'session_busy',
      }],
      sessionSwitchError: 'daemon_offline',
    });

    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const toggleBtn = await screen.findByTestId('execution-pool-batch-switch-toggle');
    fireEvent.click(toggleBtn);
    fireEvent.input(screen.getByTestId('batch-switch-to-model'), { target: { value: 'claude-opus-4-6' } });
    fireEvent.click(screen.getByTestId('batch-switch-sessions'));

    // Preview
    fireEvent.click(screen.getByTestId('batch-switch-preview-btn'));
    await waitFor(() => {
      expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1);
    });
    expect(switchExecutionPoolModelsMock.mock.calls[0]?.[2]).toMatchObject({
      switches: [{ pool: 'all', role: 'any', toModel: 'claude-opus-4-6' }],
      switchSessions: true,
      skipBusySessions: true,
      dryRun: true,
    });
    expect(screen.getByTestId('batch-switch-row-deck_sub_1').textContent).toContain('batchSwitchStatus_would_switch');

    // Apply
    const loadsBeforeApply = fetchSupervisorDefaultsMock.mock.calls.length;
    fireEvent.click(screen.getByTestId('batch-switch-apply-btn'));
    await waitFor(() => {
      expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2);
    });
    expect(switchExecutionPoolModelsMock.mock.calls[1]?.[2]).toMatchObject({ dryRun: false });
    expect(await screen.findByTestId('batch-switch-session-error')).toBeTruthy();
    expect(screen.getByTestId('batch-switch-row-deck_sub_1').textContent).toContain('batchSwitchStatus_skipped');
    expect(screen.getByTestId('batch-switch-row-deck_sub_1').textContent).toContain('batchSwitchReason_session_busy');
    await waitFor(() => {
      expect(fetchSupervisorDefaultsMock.mock.calls.length).toBeGreaterThan(loadsBeforeApply);
    });

    // Unsaved draft guard disables preview & apply and displays warning
    const checkbox = screen.getByLabelText('primary:configured:claude-code-sdk:claude-sonnet-4-5');
    fireEvent.click(checkbox);
    expect(screen.getByTestId('execution-pool-batch-switch-unsaved')).toBeTruthy();
    expect((screen.getByTestId('batch-switch-preview-btn') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('batch-switch-apply-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('supports inline same-provider quick model switching on checked live and configured-only cards without toggling checkboxes', async () => {
    const primaryCfgOnlyCap = 'supervision-exec-v1:transport:claude-code-sdk:anthropic:custom-claude-9';
    const economyLiveCap = 'supervision-exec-v1:transport:claude-code-sdk:anthropic:claude-sonnet-4-5';
    const uncheckedLiveCap = 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.4';

    fetchSupervisorDefaultsMock.mockResolvedValue({
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            capabilityId: primaryCfgOnlyCap,
            runtimeType: 'transport',
            agentType: 'claude-code-sdk',
            providerFamily: 'anthropic',
            model: 'custom-claude-9',
            role: 'executor',
          }],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
        economyTaskPool: {
          configs: [{
            capabilityId: economyLiveCap,
            runtimeType: 'transport',
            agentType: 'claude-code-sdk',
            providerFamily: 'anthropic',
            model: 'claude-sonnet-4-5',
            role: 'executor',
          }],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
      },
    });
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      {
        sessionName: 'deck_sub_eco_1', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport',
        label: 'Eco CC', activeModel: 'claude-sonnet-4-5', providerId: 'anthropic', ccPresetId: null,
        capabilityId: economyLiveCap, ownerCatalog: true,
      },
      {
        sessionName: 'deck_sub_cx_1', parentSession: 'deck_proj_brain', type: 'codex-sdk', runtimeType: 'transport',
        label: 'Live CX', activeModel: 'gpt-5.4', providerId: 'openai', ccPresetId: null,
        capabilityId: uncheckedLiveCap, ownerCatalog: true,
      },
    ]);
    switchExecutionPoolModelsMock
      .mockResolvedValueOnce({
        ok: true,
        dryRun: false,
        configUpdated: true,
        changed: true,
        updatedEntries: [{ pool: 'primary', ruleIndex: 0 }],
        unchangedEntries: [],
        matchedEntries: [{ pool: 'primary', ruleIndex: 0 }],
        sessionResults: [
          {
            sessionName: 'deck_sub_1',
            pool: 'primary',
            fromProvider: 'claude-code-sdk',
            toProvider: 'claude-code-sdk',
            fromModel: 'custom-claude-9',
            toModel: 'opus',
            status: 'switched',
          },
          {
            sessionName: 'deck_sub_2',
            pool: 'primary',
            fromProvider: 'claude-code-sdk',
            toProvider: 'claude-code-sdk',
            fromModel: 'custom-claude-9',
            toModel: 'opus',
            status: 'skipped',
            reason: 'session_busy',
          },
        ],
      })
      .mockRejectedValueOnce(new Error('quick_switch_failed'));

    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    // Checked configuredOnly card in primary renders inline dropdown, keeps custom current model, and excludes haiku.
    const primarySelect = await screen.findByTestId(
      `supervision-execution-pool-model-primary-${primaryCfgOnlyCap}`,
    ) as HTMLSelectElement;
    const primaryOptionValues = [...primarySelect.options].map((opt) => opt.value);
    expect(primaryOptionValues).toContain('custom-claude-9');
    const targetPrimaryModel = primaryOptionValues.find((id) => id.includes('opus'));
    expect(targetPrimaryModel).toBeTruthy();
    expect(primaryOptionValues.some((id) => id.includes('haiku'))).toBe(false);

    // Checked live card in economy renders inline dropdown and INCLUDES excluded development models like haiku.
    const economySelect = screen.getByTestId(
      `supervision-execution-pool-model-economy-${economyLiveCap}`,
    ) as HTMLSelectElement;
    const targetEconomyModel = [...economySelect.options].map((opt) => opt.value).find((id) => id.includes('haiku'));
    expect(targetEconomyModel).toBeTruthy();

    // Unchecked live cards ALSO render enabled inline model dropdowns (primary & economy).
    const uncheckedPrimarySelect = screen.getByTestId(
      `supervision-execution-pool-model-primary-${uncheckedLiveCap}`,
    ) as HTMLSelectElement;
    const uncheckedEconomySelect = screen.getByTestId(
      `supervision-execution-pool-model-economy-${uncheckedLiveCap}`,
    ) as HTMLSelectElement;
    expect(uncheckedPrimarySelect.disabled).toBe(false);
    expect(uncheckedEconomySelect.disabled).toBe(false);

    // Clicking card title or session list text does NOT toggle the checkbox; clicking checkbox itself DOES.
    const primaryCheckbox = screen.getByLabelText('primary:configured:claude-code-sdk:custom-claude-9') as HTMLInputElement;
    const economyCheckbox = screen.getByLabelText('economy:deck_sub_eco_1') as HTMLInputElement;
    const economySection = screen.getByTestId('supervision-execution-pool-economy');
    fireEvent.click(within(economySection).getByText('Eco CC'));
    fireEvent.click(within(economySection).getByText('deck_sub_eco_1 · ×1'));
    expect(economyCheckbox.checked).toBe(true);
    fireEvent.click(screen.getByText('configuredPoolModel'));
    expect(primaryCheckbox.checked).toBe(true);

    // Batch switch panel remains intact below.
    expect(screen.getByTestId('execution-pool-batch-switch-toggle')).toBeTruthy();

    // Clicking & switching inline dropdown must not toggle checkbox and calls switchExecutionPoolModels.
    const loadsBefore = fetchSupervisorDefaultsMock.mock.calls.length;
    expect(primarySelect.disabled).toBe(false);
    fireEvent.click(primarySelect);
    act(() => {
      primarySelect.value = targetPrimaryModel!;
      primarySelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1);
    });
    expect(primaryCheckbox.checked).toBe(true);
    expect(switchExecutionPoolModelsMock.mock.calls[0]?.[2]).toEqual({
      switches: [{
        pool: 'primary',
        capabilityId: primaryCfgOnlyCap,
        provider: 'claude-code-sdk',
        fromModel: 'custom-claude-9',
        toModel: targetPrimaryModel,
      }],
      switchSessions: true,
      skipBusySessions: true,
      dryRun: false,
      scope: 'device',
    });
    const feedback = await screen.findByTestId('execution-pool-quick-switch-feedback-primary');
    expect(feedback.textContent).toContain('quickSwitchSuccessWithCounts');
    await waitFor(() => {
      expect(fetchSupervisorDefaultsMock.mock.calls.length).toBeGreaterThan(loadsBefore);
    });

    // API failure shows inline error feedback without crashing or unchecking the card.
    let freshEconomySelect = economySelect;
    await waitFor(() => {
      freshEconomySelect = screen.getByTestId(
        `supervision-execution-pool-model-economy-${economyLiveCap}`,
      ) as HTMLSelectElement;
      expect(freshEconomySelect.disabled).toBe(false);
    });
    act(() => {
      freshEconomySelect.value = targetEconomyModel!;
      freshEconomySelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const ecoFeedback = await screen.findByTestId('execution-pool-quick-switch-feedback-economy');
    expect(ecoFeedback.textContent).toContain('quick_switch_failed');
    expect((screen.getByLabelText('economy:deck_sub_eco_1') as HTMLInputElement).checked).toBe(true);

    // Toggling a live checkbox off keeps inline dropdowns enabled, and toggling it back on clears unsaved draft state.
    const liveEcoToggle = screen.getByLabelText('economy:deck_sub_eco_1') as HTMLInputElement;
    fireEvent.click(liveEcoToggle);
    expect(liveEcoToggle.checked).toBe(false);
    const ecoSelectWithDraft = screen.getByTestId(`supervision-execution-pool-model-economy-${economyLiveCap}`) as HTMLSelectElement;
    expect(ecoSelectWithDraft.disabled).toBe(false);
    expect(ecoSelectWithDraft.title).toBe('');
    fireEvent.click(liveEcoToggle);
    expect(liveEcoToggle.checked).toBe(true);
    await waitFor(() => {
      expect(screen.queryByTestId('execution-pool-batch-switch-unsaved')).toBeNull();
    });

    // Unchecking the sole primary entry leaves an invalid draft, yet inline dropdowns stay enabled;
    // switching a checked economy card surfaces inline validation error instead of saving.
    fireEvent.click(screen.getByLabelText('primary:configured:claude-code-sdk:custom-claude-9'));
    const ecoSelectInvalidDraft = screen.getByTestId(`supervision-execution-pool-model-economy-${economyLiveCap}`) as HTMLSelectElement;
    expect(ecoSelectInvalidDraft.disabled).toBe(false);
    expect(ecoSelectInvalidDraft.title).toBe('');
    act(() => {
      ecoSelectInvalidDraft.value = targetEconomyModel!;
      ecoSelectInvalidDraft.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('execution-pool-quick-switch-feedback-economy').textContent).toContain('modelRequired');
    });
    expect(saveSupervisorDefaultsMock).not.toHaveBeenCalled();
  });

  it('supports unchecked sessionsOnly quick switching while preserving drafts, auto-saving valid checked drafts with downgrade, and fallback catalogs', async () => {
    const primaryLiveCap = 'supervision-exec-v1:transport:claude-code-sdk:anthropic:claude-sonnet-4-5';
    const cursorLiveCap = 'supervision-exec-v1:transport:cursor-headless:cursor:auto';
    const agyLiveCap = `supervision-exec-v1:transport:${AGY_SDK_PROVIDER_ID}:google:${AGY_DEFAULT_MODEL_ID}`;

    const initialDefaults = {
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            capabilityId: primaryLiveCap,
            runtimeType: 'transport',
            agentType: 'claude-code-sdk',
            providerFamily: 'anthropic',
            model: 'claude-sonnet-4-5',
            role: 'executor',
          }],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
        economyTaskPool: {
          configs: [],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
      },
    };
    fetchSupervisorDefaultsMock.mockResolvedValue(initialDefaults);
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      {
        sessionName: 'deck_sub_cc_1', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport',
        label: 'Live CC', activeModel: 'claude-sonnet-4-5', providerId: 'anthropic', ccPresetId: null,
        capabilityId: primaryLiveCap, ownerCatalog: true,
      },
      {
        sessionName: 'deck_sub_cursor_1', parentSession: 'deck_proj_brain', type: 'cursor-headless', runtimeType: 'transport',
        label: 'Live Cursor', activeModel: 'auto', providerId: 'cursor', ccPresetId: null,
        capabilityId: cursorLiveCap, ownerCatalog: true,
      },
      {
        sessionName: 'deck_sub_agy_1', parentSession: 'deck_proj_brain', type: AGY_SDK_PROVIDER_ID, runtimeType: 'transport',
        label: 'Live AGY', activeModel: AGY_DEFAULT_MODEL_ID, providerId: 'google', ccPresetId: null,
        capabilityId: agyLiveCap, ownerCatalog: true,
      },
    ]);
    // Seed a degraded single-model live catalog for agy-sdk to verify static fallback stays available.
    window.sessionStorage.setItem(
      `imcodes:transport-models:${AGY_SDK_PROVIDER_ID}\0\0deck_proj_brain`,
      JSON.stringify({
        models: [{ id: AGY_DEFAULT_MODEL_ID }],
        defaultModel: AGY_DEFAULT_MODEL_ID,
        hasLiveCatalog: true,
      }),
    );

    switchExecutionPoolModelsMock.mockResolvedValue({
      ok: true,
      dryRun: false,
      configUpdated: false,
      changed: false,
      updatedEntries: [],
      unchangedEntries: [],
      matchedEntries: [],
      sessionResults: [{
        sessionName: 'deck_sub_cursor_1',
        pool: 'primary',
        fromProvider: 'cursor-headless',
        toProvider: 'cursor-headless',
        fromModel: 'auto',
        toModel: 'composer-2.5',
        status: 'switched',
      }],
    });
    saveSupervisorDefaultsMock.mockResolvedValue({
      ok: true,
      accountUpdateFailed: true,
      accountUpdateFailureReason: 'shared_participant_account_defaults_forbidden',
      defaults: initialDefaults,
      accountDefaults: initialDefaults,
      deviceDefaults: initialDefaults,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
      canEditAccountDefaults: true,
    });

    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    // cursor-headless renders a multi-option dropdown with CURSOR_HEADLESS_MODEL_IDS.
    const cursorSelect = await screen.findByTestId(
      `supervision-execution-pool-model-primary-${cursorLiveCap}`,
    ) as HTMLSelectElement;
    expect([...cursorSelect.options].map((o) => o.value)).toEqual(
      expect.arrayContaining(['auto', 'composer-2.5-fast', 'composer-2.5']),
    );

    // Degraded single-model agy-sdk live catalog still falls back to static AGY_MODEL_IDS (>1 options).
    const agySelect = screen.getByTestId(
      `supervision-execution-pool-model-primary-${agyLiveCap}`,
    ) as HTMLSelectElement;
    expect(agySelect.options.length).toBeGreaterThan(1);

    // Create an unsaved draft by checking cursor into economy.
    const cursorEcoCheckbox = screen.getByLabelText('economy:deck_sub_cursor_1') as HTMLInputElement;
    fireEvent.click(cursorEcoCheckbox);
    expect(cursorEcoCheckbox.checked).toBe(true);

    // Unchecked primary cursor quick-switch sends sessionsOnly: true with sessionNames and preserves unsaved draft!
    act(() => {
      cursorSelect.value = 'composer-2.5';
      cursorSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1);
    });
    expect(switchExecutionPoolModelsMock.mock.calls[0]?.[2]).toEqual({
      switches: [{
        pool: 'primary',
        provider: 'cursor-headless',
        fromModel: 'auto',
        toModel: 'composer-2.5',
      }],
      sessionNames: ['deck_sub_cursor_1'],
      sessionsOnly: true,
      switchSessions: true,
      skipBusySessions: true,
      dryRun: false,
      scope: 'device',
    });
    await waitFor(() => {
      expect((screen.getByTestId(`supervision-execution-pool-model-primary-${cursorLiveCap}`) as HTMLSelectElement).disabled).toBe(false);
    });
    expect((screen.getByLabelText('economy:deck_sub_cursor_1') as HTMLInputElement).checked).toBe(true);

    // Unchecked primary CC card allows excluded dev model (haiku); checked primary CC card filters it out.
    const checkedPrimaryCcSelect = screen.getByTestId(
      `supervision-execution-pool-model-primary-${primaryLiveCap}`,
    ) as HTMLSelectElement;
    expect([...checkedPrimaryCcSelect.options].some((o) => o.value.includes('haiku'))).toBe(false);
    // Temporarily check cursor into primary and uncheck CC in primary so CC becomes an unchecked primary card.
    const cursorPrimaryCheckbox = screen.getByLabelText('primary:deck_sub_cursor_1') as HTMLInputElement;
    const ccPrimaryCheckbox = screen.getByLabelText('primary:deck_sub_cc_1') as HTMLInputElement;
    fireEvent.click(cursorPrimaryCheckbox);
    fireEvent.click(ccPrimaryCheckbox);
    const uncheckedPrimaryCcSelect = screen.getByTestId(
      `supervision-execution-pool-model-primary-${primaryLiveCap}`,
    ) as HTMLSelectElement;
    expect([...uncheckedPrimaryCcSelect.options].some((o) => o.value.includes('haiku'))).toBe(true);
    // Restore CC checked in primary and cursor unchecked in primary.
    fireEvent.click(ccPrimaryCheckbox);
    fireEvent.click(cursorPrimaryCheckbox);

    // Checked card quick-switch with valid unsaved draft auto-saves draft first;
    // when saveState downgrades account -> device, switchExecutionPoolModels runs with scope: 'device'.
    const accountToggle = screen.getByTestId('edit-account-defaults-toggle') as HTMLInputElement;
    fireEvent.click(accountToggle);
    fireEvent.click(screen.getByLabelText('economy:deck_sub_cursor_1'));
    const targetPrimaryModel = [...checkedPrimaryCcSelect.options].map((o) => o.value).find((id) => id.includes('opus'))!;
    act(() => {
      checkedPrimaryCcSelect.value = targetPrimaryModel;
      checkedPrimaryCcSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(saveSupervisorDefaultsMock).toHaveBeenCalledTimes(1);
      expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2);
    });
    expect(switchExecutionPoolModelsMock.mock.calls[1]?.[2]).toMatchObject({
      switches: [{
        pool: 'primary',
        capabilityId: primaryLiveCap,
        provider: 'claude-code-sdk',
        fromModel: 'claude-sonnet-4-5',
        toModel: targetPrimaryModel,
      }],
      switchSessions: true,
      skipBusySessions: true,
      dryRun: false,
      scope: 'device',
    });
  });

  it('always renders enabled select for no-catalog backends (grok-sdk) and single-option cards (openclaw)', async () => {
    const grokCap = buildSupervisionExecutionCapabilityId({
      runtimeType: 'transport',
      agentType: 'grok-sdk',
      providerFamily: 'xai',
      model: 'grok-4',
    });
    const openclawCap = buildSupervisionExecutionCapabilityId({
      runtimeType: 'transport',
      agentType: 'openclaw',
      providerFamily: 'openclaw',
      model: 'default',
    });
    fetchSupervisorDefaultsMock.mockResolvedValue({
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [
            {
              capabilityId: grokCap,
              runtimeType: 'transport',
              agentType: 'grok-sdk',
              providerFamily: 'xai',
              model: 'grok-4',
              role: 'executor',
            },
            {
              capabilityId: openclawCap,
              runtimeType: 'transport',
              agentType: 'openclaw',
              providerFamily: 'openclaw',
              model: 'default',
              role: 'executor',
            },
          ],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
        economyTaskPool: {
          configs: [],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
      },
    });
    fetchExecutionPoolCatalogMock.mockResolvedValue([]);

    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const grokSelect = await screen.findByTestId(
      `supervision-execution-pool-model-primary-${grokCap}`,
    ) as HTMLSelectElement;
    expect(grokSelect.tagName).toBe('SELECT');
    expect(grokSelect.disabled).toBe(false);
    expect([...grokSelect.options].map((o) => o.value)).toEqual(['grok-4']);

    const openclawSelect = screen.getByTestId(
      `supervision-execution-pool-model-primary-${openclawCap}`,
    ) as HTMLSelectElement;
    expect(openclawSelect.tagName).toBe('SELECT');
    expect(openclawSelect.disabled).toBe(false);
    expect([...openclawSelect.options].map((o) => o.value)).toEqual(['default']);
  });

  it('restores original role and order on recheck, clears dirty state for implicit/explicit both, and avoids spurious saves', async () => {
    const capA = 'supervision-exec-v1:transport:claude-code-sdk:anthropic:claude-sonnet-4-5';
    const capB = 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.4';
    fetchSupervisorDefaultsMock.mockResolvedValue({
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [
            {
              capabilityId: capA,
              runtimeType: 'transport',
              agentType: 'claude-code-sdk',
              providerFamily: 'anthropic',
              model: 'claude-sonnet-4-5',
              role: 'executor',
            },
            {
              capabilityId: capB,
              runtimeType: 'transport',
              agentType: 'codex-sdk',
              providerFamily: 'openai',
              model: 'gpt-5.4',
              // Implicit both (role omitted)
            },
          ],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
        economyTaskPool: {
          configs: [],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
      },
    });
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      {
        sessionName: 'deck_sub_a', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport',
        label: 'A', activeModel: 'claude-sonnet-4-5', providerId: 'anthropic', ccPresetId: null,
        capabilityId: capA, ownerCatalog: true,
      },
      {
        sessionName: 'deck_sub_b', parentSession: 'deck_proj_brain', type: 'codex-sdk', runtimeType: 'transport',
        label: 'B', activeModel: 'gpt-5.4', providerId: 'openai', ccPresetId: null,
        capabilityId: capB, ownerCatalog: true,
      },
    ]);
    switchExecutionPoolModelsMock.mockResolvedValue({
      ok: true,
      dryRun: false,
      configUpdated: true,
      changed: true,
      updatedEntries: [],
      unchangedEntries: [],
      matchedEntries: [],
      sessionResults: [],
    });

    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const toggleBtn = await screen.findByTestId('execution-pool-batch-switch-toggle');
    fireEvent.click(toggleBtn);
    expect(screen.queryByTestId('execution-pool-batch-switch-unsaved')).toBeNull();

    // 1. Uncheck executor A and re-check A -> role restored to executor, dirty cleared.
    const cbA = screen.getByLabelText('primary:deck_sub_a') as HTMLInputElement;
    const cbB = screen.getByLabelText('primary:deck_sub_b') as HTMLInputElement;
    fireEvent.click(cbA);
    expect(screen.getByTestId('execution-pool-batch-switch-unsaved')).toBeTruthy();
    fireEvent.click(cbA);
    expect((screen.getByTestId(`supervision-execution-pool-role-${capA}`) as HTMLSelectElement).value).toBe('executor');
    await waitFor(() => {
      expect(screen.queryByTestId('execution-pool-batch-switch-unsaved')).toBeNull();
    });

    // 2. Uncheck BOTH A and B, re-check B then A -> relative order [A, B] and roles preserved, dirty cleared.
    fireEvent.click(cbA);
    fireEvent.click(cbB);
    await waitFor(() => {
      expect(screen.queryByTestId('execution-pool-batch-switch')).toBeNull();
    });
    fireEvent.click(cbB);
    fireEvent.click(cbA);
    expect((screen.getByTestId(`supervision-execution-pool-role-${capA}`) as HTMLSelectElement).value).toBe('executor');
    // Re-expand batch panel (it unmounted when empty) and verify zero unsaved draft.
    fireEvent.click(await screen.findByTestId('execution-pool-batch-switch-toggle'));
    expect(await screen.findByTestId('batch-switch-preview-btn')).toBeTruthy();
    expect(screen.queryByTestId('execution-pool-batch-switch-unsaved')).toBeNull();
    // Also verify next quick-switch after unchecking/rechecking B then A does NOT call save (order [A, B] restored).
    // (Implicitly verified because canonicalizeSupervisorDefaultsForCompare preserves config array order!)

    // 3. Change implicit both B -> executor -> back to explicit both -> dirty cleared, next quick-switch does NOT save.
    const roleB = screen.getByTestId(`supervision-execution-pool-role-${capB}`) as HTMLSelectElement;
    expect(roleB.disabled).toBe(false);
    expect(roleB.value).toBe('both');
    act(() => {
      roleB.value = 'executor';
      roleB.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(await screen.findByTestId('execution-pool-batch-switch-unsaved')).toBeTruthy();
    act(() => {
      roleB.value = 'both';
      roleB.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('execution-pool-batch-switch-unsaved')).toBeNull();
    });

    const selA = screen.getByTestId(`supervision-execution-pool-model-primary-${capA}`) as HTMLSelectElement;
    const targetModel = [...selA.options].map((o) => o.value).find((id) => id.includes('opus'))!;
    act(() => {
      selA.value = targetModel;
      selA.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1);
    });
    expect(saveSupervisorDefaultsMock).not.toHaveBeenCalled();
  });

  it('auto-saves unpersisted default Brain card before first quick-switch and aborts POST when save fails', async () => {
    fetchSupervisorDefaultsMock.mockResolvedValue(null);
    fetchExecutionPoolCatalogMock.mockResolvedValue([]);
    const callOrder: string[] = [];
    saveSupervisorDefaultsMock.mockImplementationOnce(async () => {
      callOrder.push('save');
      throw new Error('save_failed');
    });

    const { unmount } = render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const brainCap = `supervision-exec-v1:transport:codex-sdk:openai:${CODEX_MODEL_IDS[0]}`;
    const sel = await screen.findByTestId(`supervision-execution-pool-model-primary-${brainCap}`) as HTMLSelectElement;
    const nextModel = [...sel.options].map((o) => o.value).find((m) => m !== CODEX_MODEL_IDS[0])!;
    act(() => {
      sel.value = nextModel;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('execution-pool-quick-switch-feedback-primary').textContent).toContain('save_failed');
    });
    expect(callOrder).toEqual(['save']);
    expect(switchExecutionPoolModelsMock).not.toHaveBeenCalled();

    unmount();
    callOrder.length = 0;
    saveSupervisorDefaultsMock.mockImplementationOnce(async (val: unknown) => {
      callOrder.push('save');
      return val;
    });
    switchExecutionPoolModelsMock.mockImplementationOnce(async () => {
      callOrder.push('switch');
      return {
        ok: true,
        dryRun: false,
        configUpdated: true,
        changed: true,
        updatedEntries: [],
        unchangedEntries: [],
        matchedEntries: [],
        sessionResults: [],
      };
    });

    render(
      <SessionSettingsDialog
        surface="supervision"
        canControlAutomaticSupervision
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/proj"
        type="codex-sdk"
        activeModel={CODEX_MODEL_IDS[0]}
        transportConfig={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const sel2 = await screen.findByTestId(`supervision-execution-pool-model-primary-${brainCap}`) as HTMLSelectElement;
    act(() => {
      sel2.value = nextModel;
      sel2.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(callOrder).toEqual(['save', 'switch']);
    });
    expect(switchExecutionPoolModelsMock.mock.calls[0]?.[2]).toMatchObject({
      switches: [{
        pool: 'primary',
        capabilityId: brainCap,
        provider: 'codex-sdk',
        fromModel: CODEX_MODEL_IDS[0],
        toModel: nextModel,
      }],
    });
  });

  it('reports accurate sessionsOnly feedback for zero-match, all-skipped, and switched outcomes', async () => {
    const primaryCap = 'supervision-exec-v1:transport:claude-code-sdk:anthropic:claude-sonnet-4-5';
    const cursorCap = 'supervision-exec-v1:transport:cursor-headless:cursor:auto';
    fetchSupervisorDefaultsMock.mockResolvedValue({
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            capabilityId: primaryCap,
            runtimeType: 'transport',
            agentType: 'claude-code-sdk',
            providerFamily: 'anthropic',
            model: 'claude-sonnet-4-5',
            role: 'both',
          }],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
        economyTaskPool: { configs: [], controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS } },
      },
    });
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      {
        sessionName: 'deck_sub_cursor_1', parentSession: 'deck_proj_brain', type: 'cursor-headless', runtimeType: 'transport',
        label: 'Cursor', activeModel: 'auto', providerId: 'cursor', ccPresetId: null,
        capabilityId: cursorCap, ownerCatalog: true,
      },
    ]);
    switchExecutionPoolModelsMock
      .mockResolvedValueOnce({
        ok: true, dryRun: false, configUpdated: false, changed: false,
        updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [],
      })
      .mockResolvedValueOnce({
        ok: true, dryRun: false, configUpdated: false, changed: false,
        updatedEntries: [], unchangedEntries: [], matchedEntries: [],
        sessionResults: [{
          sessionName: 'deck_sub_cursor_1', pool: 'primary',
          fromProvider: 'cursor-headless', toProvider: 'cursor-headless',
          fromModel: 'auto', toModel: 'composer-2.5',
          status: 'skipped', reason: 'session_busy',
        }],
      })
      .mockResolvedValueOnce({
        ok: true, dryRun: false, configUpdated: false, changed: false,
        updatedEntries: [], unchangedEntries: [], matchedEntries: [],
        sessionResults: [{
          sessionName: 'deck_sub_cursor_1', pool: 'primary',
          fromProvider: 'cursor-headless', toProvider: 'cursor-headless',
          fromModel: 'auto', toModel: 'composer-2.5',
          status: 'switched',
        }],
      });

    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const loadsBefore = fetchSupervisorDefaultsMock.mock.calls.length;
    const triggerSwitch = async () => {
      let sel!: HTMLSelectElement;
      await waitFor(() => {
        sel = screen.getByTestId(`supervision-execution-pool-model-primary-${cursorCap}`) as HTMLSelectElement;
        expect(sel.disabled).toBe(false);
      });
      act(() => {
        sel.value = 'composer-2.5';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };

    // 1. Zero matching sessions
    await triggerSwitch();
    const fb1 = await screen.findByTestId('execution-pool-quick-switch-feedback-primary');
    expect(fb1.textContent).toContain('quickSwitchNoMatchingSessions');
    expect(fb1.textContent).not.toContain('quickSwitchSuccessConfigOnly');
    await waitFor(() => {
      expect(fetchSupervisorDefaultsMock.mock.calls.length).toBeGreaterThan(loadsBefore);
    });

    // 2. All skipped (busy)
    await triggerSwitch();
    await waitFor(() => {
      expect(screen.getByTestId('execution-pool-quick-switch-feedback-primary').textContent)
        .toContain('quickSwitchNotSwitchedWithCounts');
    });
    expect(screen.getByTestId('execution-pool-quick-switch-feedback-primary').textContent)
      .not.toContain('quickSwitchSuccessWithCounts');

    // 3. Switched session-only success
    await triggerSwitch();
    await waitFor(() => {
      expect(screen.getByTestId('execution-pool-quick-switch-feedback-primary').textContent)
        .toContain('quickSwitchSessionsOnlySuccess');
    });
  });

  it('sends both capabilityId and ccPresetId when quick-switching a preset-backed checked card', async () => {
    const presetACap = buildSupervisionExecutionCapabilityId({
      runtimeType: 'transport',
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      model: 'claude-sonnet-4-5',
      ccPresetId: 'preset-A',
    });
    const presetBCap = buildSupervisionExecutionCapabilityId({
      runtimeType: 'transport',
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      model: 'claude-sonnet-4-5',
      ccPresetId: 'preset-B',
    });
    fetchSupervisorDefaultsMock.mockResolvedValue({
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [
            {
              capabilityId: presetACap, runtimeType: 'transport', agentType: 'claude-code-sdk',
              providerFamily: 'anthropic', model: 'claude-sonnet-4-5', ccPresetId: 'preset-A', role: 'executor',
            },
            {
              capabilityId: presetBCap, runtimeType: 'transport', agentType: 'claude-code-sdk',
              providerFamily: 'anthropic', model: 'claude-sonnet-4-5', ccPresetId: 'preset-B', role: 'executor',
            },
          ],
          controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
        },
        economyTaskPool: { configs: [], controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS } },
      },
    });
    fetchExecutionPoolCatalogMock.mockResolvedValue([]);
    switchExecutionPoolModelsMock.mockResolvedValue({
      ok: true, dryRun: false, configUpdated: true, changed: true,
      updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [],
    });

    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const selA = await screen.findByTestId(`supervision-execution-pool-model-primary-${presetACap}`) as HTMLSelectElement;
    const targetModel = [...selA.options].map((o) => o.value).find((m) => m.includes('opus'))!;
    act(() => {
      selA.value = targetModel;
      selA.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1);
    });
    expect(switchExecutionPoolModelsMock.mock.calls[0]?.[2]).toMatchObject({
      switches: [{
        pool: 'primary',
        capabilityId: presetACap,
        ccPresetId: 'preset-A',
        provider: 'claude-code-sdk',
        fromModel: 'claude-sonnet-4-5',
        toModel: targetModel,
      }],
    });
  });

  it('isolates single-card quick switching, supports parallel switches, keeps dialog/buttons enabled, and resumes across unmount/reopen', async () => {
    const capA = buildSupervisionExecutionCapabilityId({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: 'claude-sonnet-4-5',
    });
    const capB = buildSupervisionExecutionCapabilityId({
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      runtimeType: 'transport',
      model: 'gpt-5.6',
    });
    const capEco = buildSupervisionExecutionCapabilityId({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: 'claude-haiku-4-5',
    });

    let serverDefaults = {
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [
            { capabilityId: capA, agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-sonnet-4-5', role: 'executor' },
            { capabilityId: capB, agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6', role: 'auditor' },
          ],
        },
        economyTaskPool: {
          configs: [
            { capabilityId: capEco, agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-haiku-4-5' },
          ],
        },
      },
    };
    fetchSupervisorDefaultsMock.mockImplementation(async () => JSON.parse(JSON.stringify(serverDefaults)));
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      { sessionName: 'deck_sub_a', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport', label: 'SubA', state: 'idle', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5', providerId: 'anthropic' },
      { sessionName: 'deck_sub_b', parentSession: 'deck_proj_brain', type: 'codex-sdk', runtimeType: 'transport', label: 'SubB', state: 'idle', activeModel: 'gpt-5.6', requestedModel: 'gpt-5.6', providerId: 'openai' },
      { sessionName: 'deck_sub_eco', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport', label: 'SubEco', state: 'idle', activeModel: 'claude-haiku-4-5', requestedModel: 'claude-haiku-4-5', providerId: 'anthropic' },
    ]);

    let resolveA!: (v: unknown) => void;
    let resolveB!: (v: unknown) => void;
    switchExecutionPoolModelsMock
      .mockImplementationOnce(() => new Promise((r) => { resolveA = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveB = r; }));

    const onClose = vi.fn();
    const view = render(
      <SessionSettingsDialog
        serverId="srv-bg"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={onClose}
        onSaved={vi.fn()}
      />,
    );

    const selA = await screen.findByTestId(`supervision-execution-pool-model-primary-${capA}`) as HTMLSelectElement;
    const selB = screen.getByTestId(`supervision-execution-pool-model-primary-${capB}`) as HTMLSelectElement;
    const selEco = screen.getByTestId(`supervision-execution-pool-model-economy-${capEco}`) as HTMLSelectElement;
    const targetA = [...selA.options].map((o) => o.value).find((m) => m.includes('opus'))!;
    const targetB = [...selB.options].map((o) => o.value).find((m) => m !== 'gpt-5.6')!;

    // Switch Card A — ONLY Card A disables; Card B, Eco, toggles, Cancel, X stay enabled!
    act(() => {
      selA.value = targetA;
      selA.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1);
    });
    expect(selA.disabled).toBe(true);
    expect(selA.value).toBe(targetA);
    expect(screen.getByTestId(`supervision-execution-pool-switching-primary-${capA}`)).toBeTruthy();
    expect((screen.getByLabelText('primary:deck_sub_a') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId(`supervision-execution-pool-role-${capA}`) as HTMLSelectElement).disabled).toBe(true);

    // Other cards, scope toggles, and dialog footer/close buttons MUST stay enabled!
    expect(selB.disabled).toBe(false);
    expect(selEco.disabled).toBe(false);
    expect((screen.getByLabelText('primary:deck_sub_b') as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByTestId(`supervision-execution-pool-role-${capB}`) as HTMLSelectElement).disabled).toBe(false);
    expect((screen.getByTestId('device-override-toggle') as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByText('cancel') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText('close') as HTMLButtonElement).disabled).toBe(false);

    // Immediately switch Card B in parallel while Card A is still in flight!
    act(() => {
      selB.value = targetB;
      selB.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2);
    });
    expect(selB.disabled).toBe(true);

    // Close/unmount dialog while both requests are still in flight -> Cancel works and does NOT abort.
    fireEvent.click(screen.getByText('cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();

    // Card B completes while closed!
    const nextCapB = buildSupervisionExecutionCapabilityId({
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      runtimeType: 'transport',
      model: targetB,
    });
    serverDefaults = {
      ...serverDefaults,
      executionPools: {
        ...serverDefaults.executionPools,
        primaryDevelopmentPool: {
          configs: [
            serverDefaults.executionPools.primaryDevelopmentPool.configs[0]!,
            { capabilityId: nextCapB, agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: targetB, role: 'auditor' },
          ],
        },
      },
    };
    await act(async () => {
      resolveB({ ok: true, dryRun: false, configUpdated: true, changed: true, updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [] });
      await Promise.resolve();
    });

    // Reopen dialog before Card A finishes: Card A is STILL switching, Card B shows new model & enabled!
    const reopened = render(
      <SessionSettingsDialog
        serverId="srv-bg"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const selAReopened = await screen.findByTestId(`supervision-execution-pool-model-primary-${capA}`) as HTMLSelectElement;
    expect(selAReopened.disabled).toBe(true);
    expect(selAReopened.value).toBe(targetA);
    const selBReopened = screen.getByTestId(`supervision-execution-pool-model-primary-${nextCapB}`) as HTMLSelectElement;
    expect(selBReopened.disabled).toBe(false);
    expect(selBReopened.value).toBe(targetB);

    // User edits Card Eco (unchecks it) while Card A is still in flight; then Card A finishes -> silent reload preserves Eco edit!
    const ecoCheckbox = screen.getByLabelText('economy:deck_sub_eco') as HTMLInputElement;
    fireEvent.click(ecoCheckbox);
    expect(ecoCheckbox.checked).toBe(false);

    const nextCapA = buildSupervisionExecutionCapabilityId({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: targetA,
    });
    serverDefaults = {
      ...serverDefaults,
      executionPools: {
        ...serverDefaults.executionPools,
        primaryDevelopmentPool: {
          configs: [
            { capabilityId: nextCapA, agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: targetA, role: 'executor' },
            serverDefaults.executionPools.primaryDevelopmentPool.configs[1]!,
          ],
        },
      },
    };
    await act(async () => {
      resolveA({
        ok: true,
        dryRun: false,
        configUpdated: true,
        changed: true,
        updatedEntries: [{
          pool: 'primary',
          before: { capabilityId: capA, agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-sonnet-4-5', role: 'executor' },
          after: { capabilityId: nextCapA, agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: targetA, role: 'executor' },
        }],
        unchangedEntries: [],
        matchedEntries: [],
        sessionResults: [],
      });
    });

    await waitFor(() => {
      const updatedA = screen.getByTestId(`supervision-execution-pool-model-primary-${nextCapA}`) as HTMLSelectElement;
      expect(updatedA.disabled).toBe(false);
      expect(updatedA.value).toBe(targetA);
    });
    // Unsaved edit on Card Eco MUST survive the silent reload!
    expect((screen.getByLabelText('economy:deck_sub_eco') as HTMLInputElement).checked).toBe(false);
    reopened.unmount();
  });

  it('preserves an in-flight checked background switch when saving unrelated edits on another card', async () => {
    const capA = buildSupervisionExecutionCapabilityId({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: 'claude-sonnet-4-5',
    });
    const capB = buildSupervisionExecutionCapabilityId({
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      runtimeType: 'transport',
      model: 'gpt-5.6',
    });
    fetchSupervisorDefaultsMock.mockResolvedValue({
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [
            { capabilityId: capA, agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-sonnet-4-5', role: 'executor' },
            { capabilityId: capB, agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6', role: 'auditor' },
          ],
        },
        economyTaskPool: { configs: [] },
      },
    });
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      { sessionName: 'deck_sub_a', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport', label: 'SubA', state: 'idle', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5', providerId: 'anthropic' },
      { sessionName: 'deck_sub_b', parentSession: 'deck_proj_brain', type: 'codex-sdk', runtimeType: 'transport', label: 'SubB', state: 'idle', activeModel: 'gpt-5.6', requestedModel: 'gpt-5.6', providerId: 'openai' },
    ]);

    let resolveA!: (v: unknown) => void;
    switchExecutionPoolModelsMock.mockImplementationOnce(() => new Promise((r) => { resolveA = r; }));
    saveSupervisorDefaultsMock.mockImplementation(async (val: unknown) => val);

    render(
      <SessionSettingsDialog
        serverId="srv-save-race"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const selA = await screen.findByTestId(`supervision-execution-pool-model-primary-${capA}`) as HTMLSelectElement;
    const targetA = [...selA.options].map((o) => o.value).find((m) => m.includes('opus'))!;
    act(() => {
      selA.value = targetA;
      selA.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1));

    // Change Card B's role and click Save while Card A is still switching in the background.
    const roleB = screen.getByTestId(`supervision-execution-pool-role-${capB}`) as HTMLSelectElement;
    act(() => {
      roleB.value = 'both';
      roleB.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const saveBtn = screen.getByText('save') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);

    await waitFor(() => expect(saveSupervisorDefaultsMock).toHaveBeenCalledTimes(1));
    const savedArg = saveSupervisorDefaultsMock.mock.calls[0]?.[0] as {
      executionPools: { primaryDevelopmentPool: { configs: Array<{ model: string; role?: string }> } };
    };
    const savedA = savedArg.executionPools.primaryDevelopmentPool.configs[0];
    const savedB = savedArg.executionPools.primaryDevelopmentPool.configs[1];
    expect(savedA?.model).toBe(targetA);
    expect(savedB?.role).toBeUndefined(); // 'both' normalizes canonically to undefined

    await act(async () => {
      resolveA({ ok: true, dryRun: false, configUpdated: true, changed: true, updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [] });
    });
  });

  it('prevents duplicate cross-pool switching on an unchecked card and isolates state across sessions', async () => {
    const capUnchecked = buildSupervisionExecutionCapabilityId({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: 'claude-sonnet-4-5',
    });
    const capPrimary = buildSupervisionExecutionCapabilityId({
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      runtimeType: 'transport',
      model: 'gpt-5.6',
    });
    fetchSupervisorDefaultsMock.mockResolvedValue({
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{ capabilityId: capPrimary, agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6', role: 'both' }],
        },
        economyTaskPool: { configs: [] },
      },
    });
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      { sessionName: 'deck_sub_p', parentSession: 'deck_proj_brain', type: 'codex-sdk', runtimeType: 'transport', label: 'Primary', state: 'idle', activeModel: 'gpt-5.6', requestedModel: 'gpt-5.6', providerId: 'openai' },
      { sessionName: 'deck_sub_shared', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport', label: 'SharedUnchecked', state: 'idle', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5', providerId: 'anthropic' },
    ]);

    let resolveUnchecked!: (v: unknown) => void;
    switchExecutionPoolModelsMock.mockImplementationOnce(() => new Promise((r) => { resolveUnchecked = r; }));

    const first = render(
      <SessionSettingsDialog
        serverId="srv-iso-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const primaryRow = await screen.findByTestId(`supervision-execution-pool-model-primary-${capUnchecked}`) as HTMLSelectElement;
    const economyRow = screen.getByTestId(`supervision-execution-pool-model-economy-${capUnchecked}`) as HTMLSelectElement;
    const targetModel = [...primaryRow.options].map((o) => o.value).find((m) => m.includes('opus'))!;
    act(() => {
      primaryRow.value = targetModel;
      primaryRow.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1));
    // Both rows sharing the unchecked capabilityId are disabled; checked primary card remains enabled!
    expect(primaryRow.disabled).toBe(true);
    expect(economyRow.disabled).toBe(true);
    expect((screen.getByTestId(`supervision-execution-pool-model-primary-${capPrimary}`) as HTMLSelectElement).disabled).toBe(false);
    first.unmount();

    // Opening a DIFFERENT server/session shows NO leaked switching state!
    const other = render(
      <SessionSettingsDialog
        serverId="srv-iso-2"
        sessionName="deck_other_brain"
        label="OtherBrain"
        description="desc"
        cwd="/tmp/other"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const otherPrimaryRow = await screen.findByTestId(`supervision-execution-pool-model-primary-${capUnchecked}`) as HTMLSelectElement;
    expect(otherPrimaryRow.disabled).toBe(false);
    other.unmount();

    await act(async () => {
      resolveUnchecked({ ok: true, dryRun: false, configUpdated: true, changed: true, updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [] });
    });
  });

  it('Round 2 P0 regressions: pre-save preserves source card, delayed saveDraft keeps newer edits, device completion isolates account draft, same-tick completions merge all, target-ID stays locked on reopen, and Escape closes dialog', async () => {
    const capA = buildSupervisionExecutionCapabilityId({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: 'claude-sonnet-4-5',
    });
    const capB = buildSupervisionExecutionCapabilityId({
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      runtimeType: 'transport',
      model: 'gpt-5.6',
    });
    const capEco = buildSupervisionExecutionCapabilityId({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: 'claude-haiku-4-5',
    });
    const makeDefaults = (aModel = 'claude-sonnet-4-5', bModel = 'gpt-5.6') => ({
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [
            { capabilityId: buildSupervisionExecutionCapabilityId({ agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: aModel }), agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: aModel, role: 'executor' },
            { capabilityId: buildSupervisionExecutionCapabilityId({ agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: bModel }), agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: bModel, role: 'auditor' },
          ],
        },
        economyTaskPool: {
          configs: [
            { capabilityId: capEco, agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-haiku-4-5' },
          ],
        },
      },
    });

    // 1. Pre-save keeps Card A's source model intact & delayed saveDraft preserves newer edits on Card Eco!
    let resolveSaveDraft!: (v: unknown) => void;
    let resolveSwitchA!: (v: unknown) => void;
    let serverState = makeDefaults();
    fetchSupervisorDefaultsMock.mockImplementation(async () => JSON.parse(JSON.stringify(serverState)));
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      { sessionName: 'deck_sub_a', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport', label: 'SubA', state: 'idle', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5', providerId: 'anthropic' },
      { sessionName: 'deck_sub_b', parentSession: 'deck_proj_brain', type: 'codex-sdk', runtimeType: 'transport', label: 'SubB', state: 'idle', activeModel: 'gpt-5.6', requestedModel: 'gpt-5.6', providerId: 'openai' },
      { sessionName: 'deck_sub_eco', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport', label: 'SubEco', state: 'idle', activeModel: 'claude-haiku-4-5', requestedModel: 'claude-haiku-4-5', providerId: 'anthropic' },
    ]);
    saveSupervisorDefaultsMock.mockImplementationOnce(() => new Promise((r) => { resolveSaveDraft = r; }));
    switchExecutionPoolModelsMock.mockImplementationOnce(() => new Promise((r) => { resolveSwitchA = r; }));

    const onClose1 = vi.fn();
    const view1 = render(
      <SessionSettingsDialog
        serverId="srv-r2-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={onClose1}
        onSaved={vi.fn()}
      />,
    );

    const selA = await screen.findByTestId(`supervision-execution-pool-model-primary-${capA}`) as HTMLSelectElement;
    const roleB = screen.getByTestId(`supervision-execution-pool-role-${capB}`) as HTMLSelectElement;
    const targetA = [...selA.options].map((o) => o.value).find((m) => m.includes('opus'))!;
    const capATarget = buildSupervisionExecutionCapabilityId({ agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: targetA });

    // Edit Card B role -> creates unsaved draft.
    act(() => {
      roleB.value = 'both';
      roleB.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // Start Card A switch -> triggers delayed saveDraft PUT.
    act(() => {
      selA.value = targetA;
      selA.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(saveSupervisorDefaultsMock).toHaveBeenCalledTimes(1));
    const preSaved = saveSupervisorDefaultsMock.mock.calls[0]?.[0] as {
      executionPools: { primaryDevelopmentPool: { configs: Array<{ capabilityId: string; model: string }> } };
    };
    // Card A MUST remain at source model in pre-save PUT so subsequent POST still matches!
    expect(preSaved.executionPools.primaryDevelopmentPool.configs[0]?.model).toBe('claude-sonnet-4-5');
    expect(preSaved.executionPools.primaryDevelopmentPool.configs[0]?.capabilityId).toBe(capA);

    // While saveDraft PUT is pending, uncheck Card Eco -> MUST NOT be cleared when saveDraft resolves!
    const ecoCb = screen.getByLabelText('economy:deck_sub_eco') as HTMLInputElement;
    fireEvent.click(ecoCb);
    expect(ecoCb.checked).toBe(false);

    await act(async () => {
      resolveSaveDraft(preSaved);
      await Promise.resolve();
    });
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1));
    expect((screen.getByLabelText('economy:deck_sub_eco') as HTMLInputElement).checked).toBe(false);

    // 2. Escape closes dialog (ignored when poolSessionDialogOpen=true), background switch continues!
    view1.rerender(
      <SessionSettingsDialog
        serverId="srv-r2-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        poolSessionDialogOpen
        onClose={onClose1}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.keyDown(window, { key: 'Escape', bubbles: true });
    expect(onClose1).toHaveBeenCalledTimes(0);

    view1.rerender(
      <SessionSettingsDialog
        serverId="srv-r2-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        poolSessionDialogOpen={false}
        onClose={onClose1}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.keyDown(window, { key: 'Escape', bubbles: true });
    expect(onClose1).toHaveBeenCalledTimes(1);
    view1.unmount();

    // 3. Server already commits capATarget BEFORE daemon finishes; reopening MUST keep Card A locked!
    serverState = makeDefaults(targetA);
    const reopened = render(
      <SessionSettingsDialog
        serverId="srv-r2-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const selATargetReopened = await screen.findByTestId(`supervision-execution-pool-model-primary-${capATarget}`) as HTMLSelectElement;
    expect(selATargetReopened.disabled).toBe(true);
    expect(selATargetReopened.value).toBe(targetA);
    expect(screen.getByTestId(`supervision-execution-pool-switching-primary-${capATarget}`)).toBeTruthy();

    // Switch to account scope editing before device switch finishes -> device completion MUST NOT pollute account draft!
    const acctToggle = screen.getByTestId('edit-account-defaults-toggle') as HTMLInputElement;
    fireEvent.click(acctToggle);
    const ecoCbAcct = screen.getByLabelText('economy:deck_sub_eco') as HTMLInputElement;
    fireEvent.click(ecoCbAcct);
    expect(ecoCbAcct.checked).toBe(false);

    await act(async () => {
      resolveSwitchA({ ok: true, dryRun: false, configUpdated: true, changed: true, updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [] });
    });
    await waitFor(() => expect(selATargetReopened.disabled).toBe(false));
    expect((screen.getByLabelText('economy:deck_sub_eco') as HTMLInputElement).checked).toBe(false);
    reopened.unmount();

    // 4. Same-tick parallel completions: Card A (ok) + Card B (fail, draftSaved=false) in ONE act()!
    serverState = makeDefaults();
    let resA2!: (v: unknown) => void;
    let rejB2!: (e: Error) => void;
    switchExecutionPoolModelsMock
      .mockImplementationOnce(() => new Promise((r) => { resA2 = r; }))
      .mockImplementationOnce(() => new Promise((_, rej) => { rejB2 = rej; }));
    const view4 = render(
      <SessionSettingsDialog
        serverId="srv-r2-batch"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const selA4 = await screen.findByTestId(`supervision-execution-pool-model-primary-${capA}`) as HTMLSelectElement;
    const selB4 = screen.getByTestId(`supervision-execution-pool-model-primary-${capB}`) as HTMLSelectElement;
    const targetB = [...selB4.options].map((o) => o.value).find((m) => m !== 'gpt-5.6')!;
    act(() => {
      selA4.value = targetA;
      selA4.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2));
    act(() => {
      selB4.value = targetB;
      selB4.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(3));
    const loadsBeforeBatch = fetchSupervisorDefaultsMock.mock.calls.length;
    // Create an unsaved edit on Card Eco before both settle in the same tick.
    const ecoCb4 = screen.getByLabelText('economy:deck_sub_eco') as HTMLInputElement;
    fireEvent.click(ecoCb4);

    // Resolve A (ok) and reject B (fail) in the SAME act() tick!
    serverState = makeDefaults(targetA);
    await act(async () => {
      resA2({ ok: true, dryRun: false, configUpdated: true, changed: true, updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [] });
      rejB2(new Error('card_b_boom'));
    });

    // Silent reload MUST still fire for A even though B failed last, AND Card A merges to targetA while Eco edit survives!
    await waitFor(() => expect(fetchSupervisorDefaultsMock.mock.calls.length).toBeGreaterThan(loadsBeforeBatch));
    expect((screen.getByTestId(`supervision-execution-pool-model-primary-${capATarget}`) as HTMLSelectElement).value).toBe(targetA);
    expect((screen.getByLabelText('economy:deck_sub_eco') as HTMLInputElement).checked).toBe(false);
    view4.unmount();
  });

  it('Round 3 P0 regression: same capabilityId checked in BOTH primary and economy pools switches independently and keeps economy locked on reopen', async () => {
    const sharedCap = buildSupervisionExecutionCapabilityId({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: 'claude-sonnet-4-5',
    });
    fetchSupervisorDefaultsMock.mockResolvedValue({
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{ capabilityId: sharedCap, agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-sonnet-4-5', role: 'executor' }],
        },
        economyTaskPool: {
          configs: [{ capabilityId: sharedCap, agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport', model: 'claude-sonnet-4-5' }],
        },
      },
    });
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      { sessionName: 'deck_sub_shared', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport', label: 'Shared', state: 'idle', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5', providerId: 'anthropic' },
    ]);

    let resolvePrimary!: (v: unknown) => void;
    let resolveEconomy!: (v: unknown) => void;
    switchExecutionPoolModelsMock
      .mockImplementationOnce(() => new Promise((r) => { resolvePrimary = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveEconomy = r; }));

    const first = render(
      <SessionSettingsDialog
        serverId="srv-r3-dual"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const primarySel = await screen.findByTestId(`supervision-execution-pool-model-primary-${sharedCap}`) as HTMLSelectElement;
    const economySel = screen.getByTestId(`supervision-execution-pool-model-economy-${sharedCap}`) as HTMLSelectElement;
    const primaryTarget = [...primarySel.options].map((o) => o.value).find((m) => m.includes('opus'))!;
    const economyTarget = [...economySel.options].map((o) => o.value).find((m) => m.includes('haiku'))!;

    act(() => {
      primarySel.value = primaryTarget;
      primarySel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1));
    // Checked economy card with same ID remains interactive and starts its own independent task!
    expect(economySel.disabled).toBe(false);
    act(() => {
      economySel.value = economyTarget;
      economySel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2));
    expect(primarySel.disabled).toBe(true);
    expect(economySel.disabled).toBe(true);

    // Primary finishes FIRST while economy is still in-flight!
    await act(async () => {
      resolvePrimary({ ok: true, dryRun: false, configUpdated: true, changed: true, updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [] });
    });
    first.unmount();

    // Reopen dialog: primary MUST be enabled; economy MUST remain disabled with economyTarget!
    const reopened = render(
      <SessionSettingsDialog
        serverId="srv-r3-dual"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const primaryReopened = await screen.findByTestId(`supervision-execution-pool-model-primary-${sharedCap}`) as HTMLSelectElement;
    const economyReopened = screen.getByTestId(`supervision-execution-pool-model-economy-${sharedCap}`) as HTMLSelectElement;
    expect(primaryReopened.disabled).toBe(false);
    expect(economyReopened.disabled).toBe(true);
    expect(economyReopened.value).toBe(economyTarget);

    await act(async () => {
      resolveEconomy({ ok: true, dryRun: false, configUpdated: true, changed: true, updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [] });
    });
    await waitFor(() => expect(economyReopened.disabled).toBe(false));
    reopened.unmount();
  });

  it('Round 4 P0 regression: serializes draft PUTs across parallel quick-switches and replays completed switches on queued Save', async () => {
    const capA = buildSupervisionExecutionCapabilityId({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: 'claude-sonnet-4-5',
    });
    const capB = buildSupervisionExecutionCapabilityId({
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      runtimeType: 'transport',
      model: 'gpt-5.6',
    });
    let dbPools = {
      state: 'configured' as const,
      primaryDevelopmentPool: {
        configs: [
          { capabilityId: capA, agentType: 'claude-code-sdk' as const, providerFamily: 'anthropic', runtimeType: 'transport' as const, model: 'claude-sonnet-4-5', role: 'executor' as const },
          { capabilityId: capB, agentType: 'codex-sdk' as const, providerFamily: 'openai', runtimeType: 'transport' as const, model: 'gpt-5.6', role: 'auditor' as const },
        ],
      },
      economyTaskPool: { configs: [] },
    };
    fetchSupervisorDefaultsMock.mockImplementation(async () => ({
      mode: 'brain',
      auditBlockingSeverities: ['P0'],
      executionPools: structuredClone(dbPools),
    }));
    fetchExecutionPoolCatalogMock.mockResolvedValue([
      { sessionName: 'deck_sub_a', parentSession: 'deck_proj_brain', type: 'claude-code-sdk', runtimeType: 'transport', label: 'SubA', state: 'idle', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5', providerId: 'anthropic' },
      { sessionName: 'deck_sub_b', parentSession: 'deck_proj_brain', type: 'codex-sdk', runtimeType: 'transport', label: 'SubB', state: 'idle', activeModel: 'gpt-5.6', requestedModel: 'gpt-5.6', providerId: 'openai' },
    ]);

    const putDeferreds: Array<{ payload: { executionPools: typeof dbPools }; resolve: () => void }> = [];
    saveSupervisorDefaultsMock.mockImplementation(async (cfg: { executionPools: typeof dbPools }) => {
      await new Promise<void>((resolve) => {
        putDeferreds.push({ payload: structuredClone(cfg), resolve });
      });
      dbPools = structuredClone(cfg.executionPools);
      return {
        defaults: cfg,
        accountDefaults: cfg,
        deviceDefaults: cfg,
        deviceOverrideEnabled: true,
        effectiveScope: 'device',
        canEditAccountDefaults: true,
      };
    });

    switchExecutionPoolModelsMock.mockImplementation(async (_srv, _sess, req: {
      switches: Array<{ pool?: 'primary' | 'economy' | 'all'; capabilityId?: string; provider?: string; fromModel?: string; toModel: string }>;
      sessionsOnly?: boolean;
      sessionNames?: string[];
    }) => {
      if (req.sessionsOnly) {
        return {
          ok: true, dryRun: false, configUpdated: false, changed: false,
          updatedEntries: [], unchangedEntries: [], matchedEntries: [],
          sessionResults: (req.sessionNames ?? []).map((sessionName) => ({ sessionName, pool: 'primary', status: 'switched' })),
        };
      }
      const nextConfigs = dbPools.primaryDevelopmentPool.configs.map((entry) => {
        const rule = req.switches.find((r) => r.capabilityId === entry.capabilityId && r.fromModel === entry.model);
        if (!rule) return entry;
        const base = { ...entry, model: rule.toModel };
        return { ...base, capabilityId: buildSupervisionExecutionCapabilityId(base) };
      });
      dbPools = { ...dbPools, primaryDevelopmentPool: { configs: nextConfigs } };
      return {
        ok: true, dryRun: false, configUpdated: true, changed: true,
        updatedEntries: [], unchangedEntries: [], matchedEntries: [],
        sessionResults: [{ sessionName: 'switched', pool: 'primary', status: 'switched' }],
      };
    });

    render(
      <SessionSettingsDialog
        serverId="srv-r4-fifo"
        sessionName="deck_proj_brain"
        label="Brain"
        description="desc"
        cwd="/tmp/proj"
        type="claude-code-sdk"
        canControlAutomaticSupervision
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const roleB = await screen.findByTestId(`supervision-execution-pool-role-${capB}`) as HTMLSelectElement;
    act(() => {
      roleB.value = 'both';
      roleB.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const selA = screen.getByTestId(`supervision-execution-pool-model-primary-${capA}`) as HTMLSelectElement;
    const selB = screen.getByTestId(`supervision-execution-pool-model-primary-${capB}`) as HTMLSelectElement;
    const targetA = [...selA.options].map((o) => o.value).find((m) => m.includes('opus'))!;
    const targetB = [...selB.options].map((o) => o.value).find((m) => m !== 'gpt-5.6')!;

    // Trigger Card A switch -> PUT #1 fires and stays pending.
    act(() => {
      selA.value = targetA;
      selA.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(saveSupervisorDefaultsMock).toHaveBeenCalledTimes(1));

    // Trigger Card B switch while PUT #1 is still in flight!
    // PUT #2 MUST stay queued until PUT #1 finishes (no out-of-order PUT!).
    act(() => {
      selB.value = targetB;
      selB.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(saveSupervisorDefaultsMock).toHaveBeenCalledTimes(1);

    // Release PUT #1 (A) -> now PUT #2 (B) fires with { new A, old B, roleB=undefined (canonical 'both') }!
    await act(async () => {
      putDeferreds[0]!.resolve();
    });
    await waitFor(() => expect(saveSupervisorDefaultsMock).toHaveBeenCalledTimes(2));
    const put2Configs = putDeferreds[1]!.payload.executionPools.primaryDevelopmentPool.configs;
    expect(put2Configs[0]!.model).toBe(targetA);
    expect(put2Configs[1]!.model).toBe('gpt-5.6');
    expect(put2Configs[1]!.role).toBeUndefined(); // 'both' normalized

    // Release PUT #2 (B) -> both switches finish with DB holding { targetA, targetB, roleB='both' }!
    await act(async () => {
      putDeferreds[1]!.resolve();
    });
    await waitFor(() => expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(dbPools.primaryDevelopmentPool.configs[0]!.model).toBe(targetA);
      expect(dbPools.primaryDevelopmentPool.configs[1]!.model).toBe(targetB);
      expect(dbPools.primaryDevelopmentPool.configs[1]!.role).toBeUndefined();
    });
    const aCall = switchExecutionPoolModelsMock.mock.calls.find((c) => c[2]?.switches?.[0]?.toModel === targetA);
    const bCall = switchExecutionPoolModelsMock.mock.calls.find((c) => c[2]?.switches?.[0]?.toModel === targetB);
    expect(aCall).toBeDefined();
    expect(bCall).toBeDefined();
    expect(aCall?.[2]).not.toHaveProperty('sessionsOnly');
    expect(bCall?.[2]).not.toHaveProperty('sessionsOnly');
    // PUT #1 (A) kept old A and draft roleB='both'; PUT #2 (B) serialized AFTER PUT #1 preserved targetA and normalized roleB ('both' -> undefined)!
    expect(putDeferreds[0]!.payload.executionPools.primaryDevelopmentPool.configs[0]!.model).toBe('claude-sonnet-4-5');
    expect(putDeferreds[0]!.payload.executionPools.primaryDevelopmentPool.configs[1]!.role).toBe('both');
  });
});
