/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import {
  createDefaultLocalAutomationConfig,
  type LocalAutomationAction,
  type LocalAutomationState,
} from '@shared/local-automation.js';
import type { QuickCollabCandidatesResponse } from '@shared/quick-collab-agents.js';
import type { PcAppLocalAutomationBridge } from '../../src/native-platform.js';
import { LocalAutomationPanel } from '../../src/components/LocalAutomationPanel.js';
import { ActionListEditor } from '../../src/components/local-automation/ActionListEditor.js';
import type { WorkPlanSessionOption } from '../../src/api/work-plans.js';

const enJson = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../src/i18n/locales/en.json'), 'utf8'),
) as Record<string, any>;

function lookupEn(key: string, opts?: Record<string, unknown>): string {
  const parts = key.split('.');
  let cur: any = enJson;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in cur) cur = cur[p];
    else return key;
  }
  if (typeof cur !== 'string') return key;
  if (!opts) return cur;
  return cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts[k] ?? ''));
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => lookupEn(key, opts),
    i18n: { language: 'en' },
  }),
}));

const mockListQuickCollabCandidates = vi.fn();
vi.mock('../../src/api/quick-collab.js', () => ({
  listQuickCollabCandidates: (...args: unknown[]) => mockListQuickCollabCandidates(...args),
}));

const mockFetchChannelSessionOptions = vi.fn();
vi.mock('../../src/api/channels.js', () => ({
  fetchChannelSessionOptions: (...args: unknown[]) => mockFetchChannelSessionOptions(...args),
}));

function makeCandidatesResponse(): QuickCollabCandidatesResponse {
  return {
    currentSubs: [
      {
        serverId: 'srv-local',
        serverName: 'Local Mac',
        sessionKey: 'deck_sub_worker1',
        sessionId: null,
        kind: 'sub',
        defaultName: 'Local-Mac:Helper',
        online: true,
        alreadyAdded: false,
        projectName: 'demo',
        sessionLabel: 'Helper Sub',
        subLabel: 'Helper Sub',
        parentSession: 'deck_demo_brain',
        state: 'idle',
        agentType: 'claude-code-sdk',
      },
    ],
    sameServer: [
      {
        serverId: 'srv-local',
        serverName: 'Local Mac',
        sessionKey: 'deck_alpha_brain',
        sessionId: null,
        kind: 'main',
        defaultName: 'Local-Mac:alpha',
        online: true,
        alreadyAdded: false,
        projectName: 'alpha',
        sessionLabel: 'Alpha Primary',
        subLabel: null,
        parentSession: null,
        state: 'idle',
        agentType: 'codex-sdk',
      },
    ],
    remoteServers: [
      {
        serverId: 'srv-remote',
        serverName: 'Remote Linux',
        online: true,
        sessions: [
          {
            serverId: 'srv-remote',
            serverName: 'Remote Linux',
            sessionKey: 'deck_ops_brain',
            sessionId: null,
            kind: 'main',
            defaultName: 'Remote-Linux:ops',
            online: true,
            alreadyAdded: false,
            projectName: 'ops',
            sessionLabel: 'Ops Brain',
            subLabel: null,
            parentSession: null,
            state: 'idle',
            agentType: 'agy-sdk',
          },
        ],
      },
    ],
  };
}

function makeFallbackSessions(): WorkPlanSessionOption[] {
  return [
    {
      serverId: 'srv-local',
      serverName: 'Local Mac',
      sessionName: 'deck_alpha_brain',
      sessionLabel: 'Alpha Primary',
      projectName: 'alpha',
      online: true,
    },
    {
      serverId: 'srv-remote',
      serverName: 'Remote Linux',
      sessionName: 'deck_ops_brain',
      sessionLabel: 'Ops Brain',
      projectName: 'ops',
      online: true,
    },
  ];
}

function makeMockBridge(initialState: LocalAutomationState): PcAppLocalAutomationBridge & {
  updateConfig: ReturnType<typeof vi.fn>;
  upsertRule: ReturnType<typeof vi.fn>;
} {
  let state = initialState;
  return {
    getState: vi.fn(async () => state),
    updateConfig: vi.fn(async (cfg) => {
      state = { ...state, config: cfg };
      return { ok: true, state };
    }),
    upsertRule: vi.fn(async (rule) => {
      const nextRules = [...state.config.phoneKeywordRules.filter((r) => r.id !== rule.id), rule];
      state = { ...state, config: { ...state.config, phoneKeywordRules: nextRules } };
      return { ok: true, state };
    }),
    deleteRule: vi.fn(async () => ({ ok: true, state })),
    refreshDevices: vi.fn(async () => ({ ok: true, state })),
    setProximityUnlockEnabled: vi.fn(async () => ({ ok: true, state })),
    testAction: vi.fn(async () => ({ ok: true, results: [], state })),
    onChanged: vi.fn(() => () => {}),
    onNotifySession: vi.fn(() => () => {}),
  };
}

function makeBaseState(config = createDefaultLocalAutomationConfig()): LocalAutomationState {
  return {
    available: true,
    running: true,
    reason: null,
    configPath: '/tmp/test-user-data/local-automation.json',
    config,
    pcLocked: false,
    proximityUnlockEnabled: false,
    proximityUnlock: {
      edgeReachable: true,
      supported: true,
      autoUnlockConfigured: true,
      enabled: false,
      screenLocked: false,
      remoteControlLocked: false,
    },
    bluetoothDevices: [],
    phoneDevices: [{ id: 'ph-1', platform: 'android', name: 'Pixel', connected: true, capabilities: ['ui_text'] }],
  };
}

describe('LocalAutomation notify_session AgentSessionPicker integration', () => {
  beforeEach(() => {
    mockListQuickCollabCandidates.mockReset();
    mockFetchChannelSessionOptions.mockReset();
    mockListQuickCollabCandidates.mockResolvedValue(makeCandidatesResponse());
    mockFetchChannelSessionOptions.mockResolvedValue({
      servers: [
        { id: 'srv-local', name: 'Local Mac', online: true },
        { id: 'srv-remote', name: 'Remote Linux', online: true },
      ],
      sessions: makeFallbackSessions(),
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('replaces raw text input with AgentSessionPicker, persists same-server/remote-server selection, and clears both fields', async () => {
    const config = createDefaultLocalAutomationConfig();
    config.phoneKeywordRules = [];
    const bridge = makeMockBridge(makeBaseState(config));

    render(h(LocalAutomationPanel, {
      bridgeOverride: bridge,
      activeServerId: 'srv-local',
      activeSessionName: 'deck_demo_brain',
      serverNamesById: { 'srv-local': 'Local Mac', 'srv-remote': 'Remote Linux' },
    }));

    await waitFor(() => {
      expect(screen.getByTestId('la-add-rule-btn')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('la-add-rule-btn'));
    fireEvent.input(screen.getByTestId('la-rule-keywords'), { target: { value: 'Alert' } });

    const editor = within(screen.getByTestId('la-rule-editor'));
    fireEvent.click(editor.getByText('Add action'));

    const trigger = editor.getByTestId('la-notify-session-trigger-0');
    expect(trigger.textContent).toContain('Current active session (default)');
    // Only the message template input should exist in the notify_session action item (no raw sessionName text input)
    const actionItem = trigger.closest('.la-action-item')!;
    expect(actionItem.querySelectorAll('input')).toHaveLength(1);

    // Open modal (portaled to document.body) and pick a same-server session
    fireEvent.click(trigger);
    const modal = await waitFor(() => screen.getByTestId('la-notify-session-picker-modal'));
    expect(document.body.contains(modal)).toBe(true);
    expect(modal.getAttribute('data-agent-session-picker-modal')).toBe('true');

    const sameOption = await waitFor(() => screen.getByTestId('la-notify-session-picker-option-srv-local-deck_alpha_brain'));
    fireEvent.click(sameOption);

    await waitFor(() => {
      expect(screen.queryByTestId('la-notify-session-picker-modal')).toBeNull();
    });
    expect(editor.getByTestId('la-notify-session-trigger-0').textContent).toContain('Alpha Primary');

    // Save rule and verify BOTH serverId and sessionName are persisted
    fireEvent.click(screen.getByTestId('la-save-rule-btn'));
    await waitFor(() => {
      expect(bridge.upsertRule).toHaveBeenCalledTimes(1);
    });
    expect(bridge.upsertRule.mock.calls[0][0].actions[0]).toEqual({
      type: 'notify_session',
      serverId: 'srv-local',
      sessionName: 'deck_alpha_brain',
      messageTemplate: '{{keyword}}',
    });

    // Re-open rule, switch to remote-server session, verify persistence
    fireEvent.click(screen.getByText('Edit'));
    const editEditor = within(await waitFor(() => screen.getByTestId('la-rule-editor')));
    fireEvent.click(editEditor.getByTestId('la-notify-session-trigger-0'));
    await waitFor(() => expect(screen.getByTestId('la-notify-session-picker-modal')).toBeTruthy());

    fireEvent.click(screen.getByTestId('la-notify-session-picker-tab-remoteServers'));
    const remoteOption = await waitFor(() => screen.getByTestId('la-notify-session-picker-option-srv-remote-deck_ops_brain'));
    fireEvent.click(remoteOption);

    await waitFor(() => {
      expect(editEditor.getByTestId('la-notify-session-trigger-0').textContent).toContain('Ops Brain');
    });

    fireEvent.click(screen.getByTestId('la-save-rule-btn'));
    await waitFor(() => {
      expect(bridge.upsertRule).toHaveBeenCalledTimes(2);
    });
    expect(bridge.upsertRule.mock.calls[1][0].actions[0]).toEqual({
      type: 'notify_session',
      serverId: 'srv-remote',
      sessionName: 'deck_ops_brain',
      messageTemplate: '{{keyword}}',
    });

    // Re-open rule and clear via trigger X button -> resets both serverId and sessionName to null
    fireEvent.click(screen.getByText('Edit'));
    const clearEditor = within(await waitFor(() => screen.getByTestId('la-rule-editor')));
    fireEvent.click(clearEditor.getByTestId('la-notify-session-clear-0'));
    expect(clearEditor.getByTestId('la-notify-session-trigger-0').textContent).toContain('Current active session (default)');

    fireEvent.click(screen.getByTestId('la-save-rule-btn'));
    await waitFor(() => {
      expect(bridge.upsertRule).toHaveBeenCalledTimes(3);
    });
    expect(bridge.upsertRule.mock.calls[2][0].actions[0]).toEqual({
      type: 'notify_session',
      serverId: null,
      sessionName: null,
      messageTemplate: '{{keyword}}',
    });
  });

  it('supports picking sub-sessions and preserves readable label after modal closes', async () => {
    const config = createDefaultLocalAutomationConfig();
    config.bluetooth.lockActions = [
      { type: 'notify_session', messageTemplate: 'locked' },
    ];
    const bridge = makeMockBridge(makeBaseState(config));

    render(h(LocalAutomationPanel, {
      bridgeOverride: bridge,
      activeServerId: 'srv-local',
      activeSessionName: 'deck_demo_brain',
      serverNamesById: { 'srv-local': 'Local Mac' },
    }));

    const trigger = await waitFor(() => screen.getByTestId('la-notify-session-trigger-0'));
    fireEvent.click(trigger);

    const showSubs = await waitFor(() => screen.getByTestId('la-notify-session-picker-show-subs-toggle'));
    fireEvent.click(showSubs);
    fireEvent.click(await waitFor(() => screen.getByTestId('la-notify-session-picker-tab-currentSubs')));
    fireEvent.click(await waitFor(() => screen.getByTestId('la-notify-session-picker-current-subs-toggle')));
    fireEvent.click(await waitFor(() => screen.getByTestId('la-notify-session-picker-option-srv-local-deck_sub_worker1')));

    await waitFor(() => {
      expect(screen.queryByTestId('la-notify-session-picker-modal')).toBeNull();
    });
    const updatedTrigger = screen.getByTestId('la-notify-session-trigger-0');
    expect(updatedTrigger.textContent).toContain('Helper Sub');
    expect(updatedTrigger.textContent).not.toContain('deck_sub_worker1');

    fireEvent.click(screen.getByText('Save settings'));
    await waitFor(() => {
      expect(bridge.updateConfig).toHaveBeenCalledTimes(1);
    });
    expect(bridge.updateConfig.mock.calls[0][0].bluetooth.lockActions[0]).toEqual({
      type: 'notify_session',
      serverId: 'srv-local',
      sessionName: 'deck_sub_worker1',
      messageTemplate: 'locked',
    });
  });

  it('renders legacy sessionName-only and offline targets cleanly and clears via modal clear button', async () => {
    let actions: LocalAutomationAction[] = [
      { type: 'notify_session', sessionName: 'legacy-offline-session', messageTemplate: 'hi' },
    ];
    const onChange = vi.fn((next: LocalAutomationAction[]) => {
      actions = next;
    });

    const { rerender } = render(h(ActionListEditor, {
      actions,
      onChange,
      defaultPlatform: 'android',
      defaultDeviceId: '',
      hostServerId: null,
      hostSessionName: null,
      availableSessions: [],
      t: lookupEn,
    }));

    const trigger = screen.getByTestId('la-notify-session-trigger-0');
    expect(trigger.textContent).toContain('legacy-offline-session');

    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByTestId('la-notify-session-picker-modal')).toBeTruthy());
    fireEvent.click(screen.getByTestId('la-notify-session-picker-clear'));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(actions[0]).toEqual({
      type: 'notify_session',
      serverId: null,
      sessionName: null,
      messageTemplate: 'hi',
    });

    rerender(h(ActionListEditor, {
      actions,
      onChange,
      defaultPlatform: 'android',
      defaultDeviceId: '',
      hostServerId: null,
      hostSessionName: null,
      availableSessions: [],
      t: lookupEn,
    }));
    expect(screen.getByTestId('la-notify-session-trigger-0').textContent).toContain('Current active session (default)');
  });

  it('falls back gracefully to availableSessions when candidate API fails', async () => {
    mockListQuickCollabCandidates.mockRejectedValueOnce(new Error('network_down'));
    const onChange = vi.fn();
    render(h(ActionListEditor, {
      actions: [{ type: 'notify_session', messageTemplate: 'ping' }],
      onChange,
      defaultPlatform: 'android',
      defaultDeviceId: '',
      hostServerId: 'srv-local',
      hostSessionName: 'deck_demo_brain',
      availableSessions: makeFallbackSessions(),
      t: lookupEn,
    }));

    fireEvent.click(screen.getByTestId('la-notify-session-trigger-0'));
    await waitFor(() => expect(screen.getByTestId('la-notify-session-picker-modal')).toBeTruthy());
    const fallbackOption = await waitFor(() => screen.getByTestId('la-notify-session-picker-option-srv-local-deck_alpha_brain'));
    fireEvent.click(fallbackOption);

    expect(onChange).toHaveBeenCalledWith([
      {
        type: 'notify_session',
        serverId: 'srv-local',
        sessionName: 'deck_alpha_brain',
        messageTemplate: 'ping',
      },
    ]);
  });

  it('distinguishes remounted unknown deck_sub_* targets and never binds legacy sessionName-only configs to remote servers', async () => {
    let actions: LocalAutomationAction[] = [
      { type: 'notify_session', serverId: 'srv-local', sessionName: 'deck_sub_alpha111', messageTemplate: 'one' },
      { type: 'notify_session', serverId: 'srv-local', sessionName: 'deck_sub_beta222', messageTemplate: 'two' },
      { type: 'notify_session', serverId: null, sessionName: 'deck_ops_brain', messageTemplate: 'legacy' },
    ];
    const onChange = vi.fn((next: LocalAutomationAction[]) => {
      actions = next;
    });

    render(h(ActionListEditor, {
      actions,
      onChange,
      defaultPlatform: 'android',
      defaultDeviceId: '',
      hostServerId: 'srv-local',
      hostSessionName: 'deck_demo_brain',
      availableSessions: makeFallbackSessions(),
      serverNamesById: { 'srv-local': 'Local Mac', 'srv-remote': 'Remote Linux' },
      t: lookupEn,
    }));

    // Both remounted unknown sub-sessions remain distinguishable by their saved session keys.
    const subTrigger0 = screen.getByTestId('la-notify-session-trigger-0');
    const subTrigger1 = screen.getByTestId('la-notify-session-trigger-1');
    expect(subTrigger0.textContent).toContain('deck_sub_alpha111');
    expect(subTrigger0.textContent).toContain('Local Mac');
    expect(subTrigger1.textContent).toContain('deck_sub_beta222');
    expect(subTrigger1.textContent).toContain('Local Mac');
    expect(subTrigger0.textContent).not.toBe(subTrigger1.textContent);

    // Legacy sessionName-only config does NOT match remote server's deck_ops_brain.
    const legacyTrigger = screen.getByTestId('la-notify-session-trigger-2');
    expect(legacyTrigger.textContent).toContain('deck_ops_brain');
    expect(legacyTrigger.textContent).not.toContain('Ops Brain');
    expect(legacyTrigger.textContent).not.toContain('Remote Linux');

    // Opening modal for legacy config does NOT mark the remote row as selected, and Clear writes null/null.
    fireEvent.click(legacyTrigger);
    await waitFor(() => expect(screen.getByTestId('la-notify-session-picker-modal')).toBeTruthy());
    fireEvent.click(screen.getByTestId('la-notify-session-picker-tab-remoteServers'));
    const remoteRow = await waitFor(() => screen.getByTestId('la-notify-session-picker-option-srv-remote-deck_ops_brain'));
    expect(remoteRow.className).not.toContain('is-selected');
    fireEvent.click(screen.getByTestId('la-notify-session-picker-clear'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(actions[2]).toEqual({
      type: 'notify_session',
      serverId: null,
      sessionName: null,
      messageTemplate: 'legacy',
    });
  });

  it('keeps picker modal z-index above SettingsPage (9995) and preserves theme styles', () => {
    const workPlansCss = readFileSync(path.resolve(__dirname, '../../src/styles/18-work-plans.css'), 'utf8');
    const localAutoCss = readFileSync(path.resolve(__dirname, '../../src/styles/22-local-automation.css'), 'utf8');
    const match = /\.quick-collab-modal-backdrop\.agent-session-picker-backdrop\s*\{[^}]*z-index:\s*(\d+)/s.exec(workPlansCss);
    expect(match).toBeTruthy();
    expect(Number(match![1])).toBeGreaterThan(9995);
    expect(localAutoCss).toContain('.la-field .agent-session-picker-trigger-wrap');
  });
});
