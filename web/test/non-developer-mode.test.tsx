/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { h } from 'preact';
import { __resetPrefCacheForTests } from '../src/hooks/usePref.js';
import { __resetSharedResourcesForTests } from '../src/stores/shared-resource.js';
import {
  PREF_KEY_NON_DEV_SUPERVISION_DISABLED,
  PREF_KEY_NON_DEVELOPER_MODE,
} from '../src/constants/prefs.js';
import { NON_DEVELOPER_MODE_PREF_VALUES } from '../src/hooks/useNonDeveloperMode.js';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import { CLAUDE_WEEKLY_QUOTA_PREF_KEY } from '@shared/claude-quota.js';
import { CODEX_SERVICE_TIER } from '@shared/codex-service-tier.js';
import { QWEN_AUTH_TYPES } from '@shared/qwen-auth.js';
import {
  SESSION_SEND_DELIVERY_MODES,
  SESSION_SEND_DELIVERY_USER_PREF_KEY,
} from '@shared/session-send-delivery.js';
import { SUPERVISION_AUTO_RESOLVE_ERROR } from '@shared/supervision-auto-resolve.js';
import {
  buildTransportConfigWithSupervision,
  parseSessionSupervisionSnapshot,
  SUPERVISION_MODE,
} from '@shared/supervision-config.js';

const prefStore = new Map<string, unknown>();
const prefListeners = new Set<(event: { key: string; value: unknown }) => void>();
const saveUserPrefMock = vi.fn(async (key: string, value: unknown) => {
  prefStore.set(key, value);
  for (const listener of prefListeners) listener({ key, value });
});
const autoResolveSessionSupervisionMock = vi.fn();
const autoResolveServerSupervisionMock = vi.fn();
const patchSessionSupervisionMock = vi.fn(async () => ({ supervision: { mode: 'off' } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, opts?: Record<string, unknown>) => {
      const table: Record<string, string> = {
        'non_dev_mode.toggle_label': 'Non-Dev',
        'non_dev_mode.toggle_aria': 'Toggle Global Non-Developer Mode',
        'non_dev_mode.toggle_on_hint': 'Switch to Non-Developer Mode',
        'non_dev_mode.toggle_off_hint': 'Switch to Developer Mode',
        'non_dev_mode.supervision_on': 'Co-pilot: On',
        'non_dev_mode.supervision_off': 'Co-pilot: Off',
        'non_dev_mode.stop_active_automation': 'Stop running workflow',
        'session.supervision.no_logged_in_provider': 'Please sign in to at least one AI provider.',
        'chat.tool_activity_nondev_done': 'Used {{count}} tools',
        'chat.tool_activity_nondev_running': 'Running tools ({{count}} called)',
        'chat.tool_activity_label': 'Tools',
        'chat.tool_activity_summary': '{{total}} tools: {{completed}} completed, {{running}} running, {{failed}} failed',
        'peerAuditQuick.shortLabel': 'Audit',
        'openspec.title': 'OpenSpec',
        'subsessionBar.new_sub_session': 'New sub-session',
        'subsessionBar.add_sub_session_short': '+ Sub',
        'subsessionBar.p2p_discussions': 'Discussions',
        'p2p.picker.files': 'Files',
        'p2p.picker.team': 'Team',
        'delegation.picker.agents': 'Agents',
        'alias.category': 'Aliases',
        'skill.category': 'Skills',
        'machine.category': 'Machines',
      };
      const raw = table[key] ?? key;
      if (!opts) return raw;
      return raw.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts[k] ?? ''));
    },
  }),
}));

const getUserPrefMock = vi.fn(async (key: string) => prefStore.get(key) ?? null);

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    getUserPref: (key: string) => getUserPrefMock(key),
    saveUserPref: (key: string, value: unknown) => saveUserPrefMock(key, value),
    onUserPrefChanged: (listener: (event: { key: string; value: unknown }) => void) => {
      prefListeners.add(listener);
      return () => prefListeners.delete(listener);
    },
    autoResolveSessionSupervision: (...args: unknown[]) => autoResolveSessionSupervisionMock(...args),
    autoResolveServerSupervision: (...args: unknown[]) => autoResolveServerSupervisionMock(...args),
    patchSessionSupervision: (...args: unknown[]) => patchSessionSupervisionMock(...args),
    fetchSessionSupervisorDefaults: vi.fn(async () => null),
    fetchSupervisorDefaults: vi.fn(async () => null),
    saveSessionSupervisorDefaults: vi.fn(async () => ({})),
    fetchSessionIdentityProfile: vi.fn(async () => null),
    deleteAttachment: vi.fn(async () => undefined),
    patchSession: vi.fn(async () => undefined),
    patchSubSession: vi.fn(async () => undefined),
    sendSessionViaHttp: vi.fn(async () => undefined),
    cancelSessionViaHttp: vi.fn(async () => undefined),
    listCloudDocsApi: vi.fn(async () => ({ docs: [{ id: 'cdoc_1', title: 'Report.docx', fileType: 'docx' }] })),
    listUserAliases: vi.fn(async () => [{ name: 'prod', value: 'root@prod', description: 'Prod alias', tags: [], updatedAt: 1 }]),
    listControllableMachines: vi.fn(async () => [{ serverId: 'm1', nodeId: 'node_1', displayName: 'Office PC', online: true, groupName: null }]),
    uploadFile: vi.fn(),
    getMessagePins: vi.fn(async () => []),
  };
});

vi.mock('../src/api/agent-skills.js', () => ({
  listAgentSkills: vi.fn(async () => []),
}));

vi.mock('../src/api/usage-summary.js', () => ({
  fetchUsageSummary: vi.fn(() => new Promise(() => undefined)),
}));

vi.mock('../src/cost-tracker.js', () => ({
  getSessionCost: () => 1.25,
  getWeeklyCost: () => 4.5,
  getMonthlyCost: () => 12.0,
  formatCost: (n: number) => `$${n.toFixed(2)}`,
}));

vi.mock('../src/components/VoiceInput.js', () => ({
  isAvailable: () => false,
}));

vi.mock('../src/components/SessionRepoBranchSummary.js', () => ({
  SessionRepoBranchSummary: () => <div data-testid="mock-repo-branch-summary">main</div>,
}));

import { UsageFooter } from '../src/components/UsageFooter.js';
import { SessionControls } from '../src/components/SessionControls.js';
import { SubSessionBar } from '../src/components/SubSessionBar.js';
import { ChatView, getToolActivityCounts, __buildViewItemsForTests } from '../src/components/ChatView.js';
import { PREF_KEY_SHOW_TOOL_CALLS } from '../src/constants/prefs.js';
import { AtPicker } from '../src/components/AtPicker.js';
import { NewSessionDialog } from '../src/components/NewSessionDialog.js';
import { SessionSettingsDialog } from '../src/components/SessionSettingsDialog.js';
import type { SessionInfo } from '../src/types.js';
import type { TimelineEvent } from '../src/ws-client.js';

function makeWs() {
  return {
    connected: true,
    sessionName: 'deck_app_brain',
    send: vi.fn(),
    sendSessionCommand: vi.fn(),
    onMessage: vi.fn(() => () => undefined),
    onDaemonCapabilitySnapshot: vi.fn(() => () => undefined),
    getDaemonCapabilitySnapshot: () => ({ capabilities: [] }),
    isDaemonCapabilityStale: () => false,
  };
}

function makeBrainSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    name: 'deck_app_brain',
    project: 'app',
    role: 'brain',
    agentType: 'claude-code-sdk',
    runtimeType: 'transport',
    state: 'idle',
    projectDir: '/home/k/proj',
    requestedModel: 'opus',
    activeModel: 'opus',
    transportConfig: null,
    ...overrides,
  };
}

const quickData = {
  data: { history: [], sessionHistory: {}, commands: ['/review'], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(),
  addCommand: vi.fn(),
  addPhrase: vi.fn(),
  removeCommand: vi.fn(),
  removePhrase: vi.fn(),
  removeHistory: vi.fn(),
  removeSessionHistory: vi.fn(),
  clearHistory: vi.fn(),
  clearSessionHistory: vi.fn(),
};

function makeEvent(
  eventId: string,
  type: TimelineEvent['type'],
  payload: Record<string, unknown>,
  ts = 1000,
): TimelineEvent {
  return {
    eventId,
    sessionId: 'deck_app_brain',
    type,
    payload,
    ts,
    seq: ts,
    epoch: 1,
  };
}

beforeEach(() => {
  prefStore.clear();
  prefListeners.clear();
  __resetPrefCacheForTests();
  __resetSharedResourcesForTests();
  vi.clearAllMocks();
  const validSnapshot = parseSessionSupervisionSnapshot({
    mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
    backend: 'claude-code-sdk',
    model: 'sonnet',
    timeoutMs: 30_000,
    promptVersion: 'supervision_decision_v1',
    executionPools: {
      state: 'configured',
      primaryDevelopmentPool: {
        configs: [{
          capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:sonnet',
          agentType: 'claude-code-sdk',
          providerFamily: 'anthropic',
          runtimeType: 'transport',
          model: 'sonnet',
        }],
        controls: {
          maxConcurrency: 2,
          maxSpawned: 4,
          leaseMs: 1_800_000,
          changeBudget: { maxTurns: 12 },
          auditHeadroomPerProviderFamily: 1,
        },
      },
      economyTaskPool: {
        configs: [],
        controls: {
          maxConcurrency: 1,
          maxSpawned: 2,
          leaseMs: 1_800_000,
          changeBudget: { maxTurns: 6 },
          auditHeadroomPerProviderFamily: 0,
        },
      },
    },
  })!;
  if (!validSnapshot) throw new Error('Test snapshot failed validation');
  autoResolveSessionSupervisionMock.mockResolvedValue({
    ok: true,
    defaults: validSnapshot,
    transportConfig: buildTransportConfigWithSupervision(null, validSnapshot),
    autoConfigured: true,
  });
  autoResolveServerSupervisionMock.mockResolvedValue({
    ok: true,
    defaults: validSnapshot,
    transportConfig: null,
    autoConfigured: true,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Global Non-Developer UI Mode', () => {
  it('places Global Non-Developer toggle immediately left of 🛠 in UsageFooter, persists pref, and hides developer telemetry when toggled ON', async () => {
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 1200, cacheTokens: 300, contextWindow: 200000 }}
        sessionName="deck_app_brain"
        agentType="claude-code-sdk"
        modelOverride="claude-opus-4-6"
        showCost
      />,
    );

    const toggleBtn = screen.getByTestId('nondev-mode-toggle');
    const readIconPaths = () => Array.from(toggleBtn.querySelectorAll('svg path'), (path) => path.getAttribute('d'));
    const developerPaths = readIconPaths();
    expect(toggleBtn.textContent?.trim()).toBe('');
    expect(toggleBtn.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    expect(toggleBtn.classList.contains('shortcut-btn-icon')).toBe(true);
    expect(toggleBtn.classList.contains('is-on')).toBe(false);
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
    expect(toggleBtn.getAttribute('aria-label')).toBe('Toggle Global Non-Developer Mode');
    expect(toggleBtn.getAttribute('title')).toBe('Switch to Non-Developer Mode');
    const toolsWrapper = container.querySelector('.shortcut-btn-tools-wrapper')!;
    expect(toolsWrapper).toBeTruthy();
    expect(toggleBtn.nextElementSibling).toBe(toolsWrapper);
    expect(container.querySelector('.session-usage-tokens')).toBeTruthy();
    expect(container.querySelector('.session-usage-cost')).toBeTruthy();

    fireEvent.click(toggleBtn);

    await waitFor(() => {
      expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
      expect(toggleBtn.textContent?.trim()).toBe('');
      expect(toggleBtn.classList.contains('is-on')).toBe(true);
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
      expect(toggleBtn.getAttribute('aria-label')).toBe('Toggle Global Non-Developer Mode');
      expect(toggleBtn.getAttribute('title')).toBe('Switch to Developer Mode');
      expect(readIconPaths()[0]).toBe(developerPaths[0]);
      expect(readIconPaths()[1]).not.toBe(developerPaths[1]);
      expect(container.querySelector('.shortcut-btn-tools-wrapper')).toBeNull();
      expect(container.querySelector('.session-usage-tokens')).toBeNull();
      expect(container.querySelector('.session-usage-cost')).toBeNull();
      expect(container.querySelector('.session-usage-model')).toBeNull();
      expect(container.querySelector('.session-ctx-bar')).toBeNull();
    });

    // Clicking again restores Developer Mode cleanly
    fireEvent.click(screen.getByTestId('nondev-mode-toggle'));
    await waitFor(() => {
      expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER);
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
      expect(toggleBtn.getAttribute('title')).toBe('Switch to Non-Developer Mode');
      expect(readIconPaths()).toEqual(developerPaths);
      expect(container.querySelector('.shortcut-btn-tools-wrapper')).toBeTruthy();
    });
  });

  it('preserves compact 5h and 7d quotas and Claude weekly authorization in Non-Developer Mode', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 1200, cacheTokens: 300, contextWindow: 200000 }}
        sessionName="deck_app_brain"
        agentType="claude-code-sdk"
        quotaMeta={{
          groups: [{
            id: 'claude',
            label: 'Claude',
            primary: { usedPercent: 43.2, windowDurationMins: 300, resetsAt: 7200, percentPrecision: 1 },
            secondary: { usedPercent: 34.4, windowDurationMins: 10080, resetsAt: 93600, percentPrecision: 1 },
          }],
        }}
        now={0}
        isMobile
      />,
    );

    await waitFor(() => expect(screen.getByTestId('nondev-mode-toggle').getAttribute('aria-pressed')).toBe('true'));
    const quotaLine = container.querySelector('.session-usage-codex-row .session-usage-codex-line-grouped');
    expect(quotaLine?.textContent).toMatch(/5h 43%.*7d 34%/);
    expect(quotaLine?.getAttribute('title')).toContain('7d');
    expect(container.querySelector('.session-usage-tokens')).toBeNull();

    const authorize = screen.getByRole('button', { name: 'session.weekly_quota_authorize' });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      fireEvent.click(authorize);
      expect(confirm).toHaveBeenCalled();
      await waitFor(() => expect(saveUserPrefMock).toHaveBeenCalledWith(CLAUDE_WEEKLY_QUOTA_PREF_KEY, true));
    } finally {
      confirm.mockRestore();
    }
  });

  it.each(['codex-sdk', AGY_SDK_PROVIDER_ID])('preserves %s reset credits in Non-Developer Mode', async (agentType) => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 0, cacheTokens: 0 }}
        sessionName="deck_app_brain"
        agentType={agentType}
        wsClient={makeWs() as never}
        codexCreditsBalance="10"
      />,
    );

    await waitFor(() => expect(screen.getByTestId('nondev-mode-toggle').getAttribute('aria-pressed')).toBe('true'));
    expect(container.querySelector('.session-usage-codex-row .codex-credits-trigger')).toBeTruthy();
    if (agentType === 'codex-sdk') {
      expect(container.querySelector('.session-usage-codex-row .codex-credit-balance-trigger')?.textContent).toContain('10');
    }
  });

  it('preserves inline quota while hiding telemetry in Non-Developer Mode and keeps Developer Mode order', async () => {
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 1200, cacheTokens: 300, contextWindow: 200000 }}
        sessionName="deck_app_brain"
        agentType="opencode"
        modelOverride="test-model"
        quotaLabel="7d 34%"
        onRunExecutionClones={vi.fn()}
        showCost
      />,
    );
    const stats = () => [...container.querySelectorAll('.session-usage-model, .session-usage-tokens, .session-usage-cost')];
    expect(stats().map((stat) => stat.className)).toEqual([
      'session-usage-model', 'session-usage-tokens', 'session-usage-tokens', 'session-usage-cost',
    ]);
    expect(stats()[2]?.textContent).toBe('7d 34%');

    fireEvent.click(screen.getByTestId('nondev-mode-toggle'));
    await waitFor(() => expect(screen.getByTestId('nondev-mode-toggle').getAttribute('aria-pressed')).toBe('true'));
    expect(stats().map((stat) => stat.textContent)).toEqual(['7d 34%']);
    expect(container.querySelector('.session-usage-codex-row')).toBeNull();
    expect(container.querySelector('.session-ctx-bar, .shortcut-btn-tools-wrapper, .shortcut-btn-execution-clones')).toBeNull();
  });

  it('keeps model switching, Stop, Target Machine and quick triggers when Non-Developer Mode is enabled', async () => {
    const ws = makeWs();
    const onSettings = vi.fn();
    const { container } = render(
      <div>
        <UsageFooter
          usage={{ inputTokens: 1000, cacheTokens: 0, contextWindow: 200000 }}
          sessionName="deck_app_brain"
          agentType="claude-code-sdk"
        />
        <SessionControls
          ws={ws as never}
          connected
          serverId="srv-1"
          activeSession={makeBrainSession()}
          quickData={quickData}
          onSettings={onSettings}
        />
      </div>,
    );

    // Developer Mode initially shows Skills toolbar button (not standalone Peer Audit), Model selector, Team/P2P
    expect(container.querySelector('[data-testid="peer-audit-icon"]')).toBeNull();
    expect(container.querySelector('[data-testid="quick-skills-btn"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="session-model-trigger"]')).toBeTruthy();
    expect(container.querySelector('.p2p-mode-btn')).toBeTruthy();
    expect(container.querySelector('.p2p-settings-btn')).toBeTruthy();

    // Flip Non-Developer Mode ON via UsageFooter button
    fireEvent.click(screen.getByTestId('nondev-mode-toggle'));

    await waitFor(() => {
      expect(container.querySelector('[data-testid="peer-audit-icon"]')).toBeNull();
      expect(container.querySelector('[data-testid="quick-skills-btn"]')).toBeTruthy();
      expect(screen.getByTestId('session-model-trigger')).toBeTruthy();
      expect(container.querySelector('.p2p-mode-btn')).toBeNull();
      expect(container.querySelector('.p2p-settings-btn')).toBeNull();
      expect(screen.queryByText('OpenSpec')).toBeNull();
      // Target Machine + Stop remain visible
      expect(container.querySelector('[data-testid="target-machine-btn"]')).toBeTruthy();
      expect(container.querySelector('.shortcut-btn-stop')).toBeTruthy();
      // Clean 1-click Background Supervision pill is rendered and auto-enabled without opening Settings
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: On');
    });

    expect(autoResolveSessionSupervisionMock).toHaveBeenCalledWith('srv-1', 'deck_app_brain');
    expect(onSettings).not.toHaveBeenCalled();

    const modelTrigger = screen.getByTestId('session-model-trigger');
    fireEvent.click(modelTrigger);
    expect(await screen.findByTestId('quick-sdk-model-split')).toBeTruthy();
    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(screen.queryByTestId('quick-sdk-model-split')).toBeNull());
    fireEvent.click(modelTrigger);
    fireEvent.click(await screen.findByRole('button', { name: /sonnet$/i }));
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_app_brain',
      text: '/model sonnet',
    }));

    // Quick composer triggers (& CloudDoc, ; Alias, ^ Machine, / Command) still open pickers in Non-Developer Mode
    const input = container.querySelector('[contenteditable="true"]') as HTMLElement;
    expect(input).toBeTruthy();
    for (const [trigger, selector] of [
      ['/', '.controls-slash-picker'],
      [';', '.controls-alias-picker'],
      ['^', '.controls-machine-picker'],
      ['&', '[role="listbox"]'],
    ] as const) {
      input.textContent = trigger;
      fireEvent.input(input);
      await waitFor(() => {
        expect(container.querySelector(selector)).toBeTruthy();
      });
    }
  });

  it.each([
    { width: 1280, variant: 'desktop' },
    { width: 390, variant: 'mobile' },
  ])('appends in Non-Developer Mode and restores Queue on $variant', async ({ width, variant }) => {
    vi.stubGlobal('innerWidth', width);
    prefStore.set(SESSION_SEND_DELIVERY_USER_PREF_KEY, SESSION_SEND_DELIVERY_MODES.QUEUE);
    const ws = makeWs();
    const { container } = render(
      <div>
        <UsageFooter
          usage={{ inputTokens: 1000, cacheTokens: 0, contextWindow: 200000 }}
          sessionName="deck_app_brain"
          agentType="claude-code-sdk"
        />
        <SessionControls
          ws={ws as never}
          connected
          serverId="srv-1"
          activeSession={makeBrainSession()}
          quickData={quickData}
        />
      </div>,
    );
    const deliveryToggle = `.composer-delivery-mode-${variant}`;
    await waitFor(() => expect(container.querySelector(deliveryToggle)?.classList.contains('is-queue')).toBe(true));

    const modeToggle = screen.getByTestId('nondev-mode-toggle');
    fireEvent.click(modeToggle);
    await waitFor(() => expect(container.querySelector('.composer-delivery-mode')).toBeNull());
    expect(container.querySelector('.composer-mobile-side-actions')).toBeNull();

    const input = screen.getByRole('textbox') as HTMLElement;
    const send = (text: string) => {
      input.textContent = text;
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter' });
      const payload = ws.sendSessionCommand.mock.calls.find(([command, args]) => (
        command === 'send' && args.text === text
      ))?.[1];
      expect(payload).toMatchObject({ sessionName: 'deck_app_brain', text });
      return payload;
    };
    expect(send('Append from the composer')).toHaveProperty('deliveryMode', SESSION_SEND_DELIVERY_MODES.APPEND);
    for (const command of ['/compact', '/clear']) {
      expect(send(command)).not.toHaveProperty('deliveryMode');
    }

    fireEvent.click(modeToggle);
    await waitFor(() => expect(container.querySelector(deliveryToggle)?.classList.contains('is-queue')).toBe(true));
    expect(send('Use the saved Queue preference')).not.toHaveProperty('deliveryMode');
    expect(prefStore.get(SESSION_SEND_DELIVERY_USER_PREF_KEY)).toBe(SESSION_SEND_DELIVERY_MODES.QUEUE);
    expect(saveUserPrefMock.mock.calls.some(([key]) => key === SESSION_SEND_DELIVERY_USER_PREF_KEY)).toBe(false);
  });

  it('keeps the stacked attachment button when the mobile Non-Developer composer becomes multiline', async () => {
    vi.stubGlobal('innerWidth', 390);
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    const { container } = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="srv-1"
        activeSession={makeBrainSession()}
        quickData={quickData}
      />,
    );
    await screen.findByTestId('nondev-supervision-toggle');
    const input = screen.getByRole('textbox') as HTMLElement;
    expect(container.querySelector('.composer-mobile-side-actions')).toBeNull();
    expect(container.querySelector('.btn-attachment-embedded')).toBeTruthy();
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
    input.textContent = 'A message that wraps to two lines';
    fireEvent.input(input);

    const sideActions = container.querySelector('.composer-mobile-side-actions');
    expect(sideActions?.querySelector('.btn-attachment-mobile-stacked')).toBeTruthy();
    expect(container.querySelector('.composer-delivery-mode-mobile, .btn-attachment-embedded')).toBeNull();
  });

  it.each([
    [{ agentType: 'codex-sdk', activeModel: 'gpt-5.4', effort: 'high', serviceTier: CODEX_SERVICE_TIER.FAST }, 'gpt-5.6'],
    [{ agentType: 'qwen', qwenAuthType: QWEN_AUTH_TYPES.CODING_PLAN, qwenModel: 'qwen3.5-plus' }, 'qwen3-coder-plus'],
    [{ agentType: 'cursor-headless', activeModel: 'composer-2.5-fast' }, 'composer-2.5'],
  ] as const)('switches models in a compact %j toolbar in Non-Developer Mode', async (session, model) => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    const ws = makeWs();
    const { container } = render(
      <SessionControls ws={ws as never} connected serverId="srv-1" compact
        activeSession={makeBrainSession({ ...session, requestedModel: undefined })} quickData={quickData} />,
    );

    await screen.findByTestId('nondev-supervision-toggle');
    expect(container.querySelector('.shortcut-btn-fast-warning')).toBeNull();
    expect(screen.queryByTitle(/session\.thinking/)).toBeNull();
    fireEvent.click(screen.getByTestId('session-model-trigger'));
    fireEvent.click(await screen.findByRole('button', { name: '○ ' + model }));
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_app_brain',
      text: `/model ${model}`,
    }));
  });

  it('opens the model menu for a compact process session with cross-SDK choices', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    const { container } = render(
      <SessionControls ws={makeWs() as never} connected serverId="srv-1" compact
        activeSession={makeBrainSession({
          agentType: 'opencode', runtimeType: 'process', activeModel: undefined, requestedModel: undefined,
        })} quickData={quickData} />,
    );

    await waitFor(() => expect(container.querySelector('.p2p-mode-btn')).toBeNull());
    fireEvent.click(screen.getByTestId('session-model-trigger'));
    expect(await screen.findByTestId('quick-sdk-model-split')).toBeTruthy();
  });

  it('respects manual Background Supervision disable across session reopen, allows 1-click re-enable, and warns when 0 AI providers are logged in', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, true);
    const ws = makeWs();

    const view1 = render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-1"
        activeSession={makeBrainSession()}
        quickData={quickData}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: On');
    });

    // Manually turn Background Supervision OFF
    fireEvent.click(screen.getByTestId('nondev-supervision-toggle'));
    await waitFor(() => {
      expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_NON_DEV_SUPERVISION_DISABLED, ['srv-1::deck_app_brain']);
      expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
        'srv-1',
        'deck_app_brain',
        expect.objectContaining({ mode: 'off' }),
      );
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: Off');
    });

    // Unmount and reopen the session -> must NOT auto-re-enable because manually disabled
    view1.unmount();
    autoResolveSessionSupervisionMock.mockClear();

    const view2 = render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-1"
        activeSession={makeBrainSession()}
        quickData={quickData}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: Off');
    });
    expect(autoResolveSessionSupervisionMock).not.toHaveBeenCalled();

    // Turning back ON when 0 providers are logged in surfaces concise error
    autoResolveSessionSupervisionMock.mockResolvedValueOnce({
      ok: false,
      error: SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER,
      message: 'No logged-in AI provider.',
    });
    fireEvent.click(screen.getByTestId('nondev-supervision-toggle'));
    await waitFor(() => {
      expect(view2.container.textContent).toContain('Please sign in to at least one AI provider.');
    });
  });

  it('keeps Team hidden in AtPicker while preserving Files, Agents, Aliases, Skills, and Machines', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, true);
    const ws = makeWs();
    render(
      <AtPicker
        query=""
        sessions={[]}
        wsClient={ws as never}
        projectDir="/home/k/proj"
        onSelectFile={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onClose={vi.fn()}
        visible
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Files')).toBeTruthy();
      expect(screen.getByText('Agents')).toBeTruthy();
      expect(screen.getByText('Aliases')).toBeTruthy();
      expect(screen.getByText('Skills')).toBeTruthy();
      expect(screen.getByText('Machines')).toBeTruthy();
      expect(screen.queryByText('Team')).toBeNull();
    });
  });

  it('hides OpenSpec / Discussions / Repo in SubSessionBar and retains a safe Stop control only for active automation runs', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, true);
    const onStopDiscussion = vi.fn();
    const onOpenSpecAutoStop = vi.fn();
    const ws = makeWs();

    const { container } = render(
      <SubSessionBar
        subSessions={[]}
        openIds={new Set()}
        maximizedIds={new Set()}
        onOpen={vi.fn()}
        onFocus={vi.fn()}
        onClose={vi.fn()}
        onCloseAllOpen={vi.fn()}
        onRestoreQuickClosed={vi.fn()}
        onRestart={vi.fn()}
        onNew={vi.fn()}
        onViewAutoDeliver={vi.fn()}
        onViewDiscussions={vi.fn()}
        onViewRepo={vi.fn()}
        openSpecAutoProjection={{
          runId: 'run-1',
          changeName: 'demo-change',
          phase: 'implementing',
          completedCount: 1,
          totalCount: 3,
          visibility: 'bar',
        } as never}
        onOpenSpecAutoStop={onOpenSpecAutoStop}
        discussions={[
          { id: 'disc-running', topic: 'Active', state: 'discussing', currentRound: 1, maxRounds: 2, completedHops: 0, totalHops: 2, activeAgent: 'codex', participants: [] },
          { id: 'disc-done', topic: 'Old', state: 'done', currentRound: 1, maxRounds: 1, completedHops: 2, totalHops: 2, activeAgent: null, participants: [] },
        ]}
        totalRunningDiscussions={1}
        onStopDiscussion={onStopDiscussion}
        ws={ws as never}
        connected
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-testid="subsession-auto-deliver-status"]')).toBeNull();
      expect(container.querySelector('[data-onboarding="discussion-history"]')).toBeNull();
      expect(container.querySelector('[data-onboarding="repo-page"]')).toBeNull();
    });

    const stopOpenSpec = screen.getByTestId('nondev-active-openspec-stop');
    const stopDiscButtons = screen.getAllByTestId('nondev-active-discussion-stop');
    expect(stopDiscButtons).toHaveLength(1);
    fireEvent.click(stopOpenSpec);
    fireEvent.click(stopDiscButtons[0]!);
    expect(onOpenSpecAutoStop).toHaveBeenCalledTimes(1);
    expect(onStopDiscussion).toHaveBeenCalledWith('disc-running');
  });

  it('deduplicates logical tool calls accurately in getToolActivityCounts and renders non-interactive pure count chip in ChatView', async () => {
    // Counterexample: unmerged tool.call + tool.result with matching toolCallId counts as 1 logical call, never 2!
    const dedupCounts = getToolActivityCounts([
      makeEvent('c1', 'tool.call', { tool: 'Bash', toolCallId: 'id-1', input: { command: 'ls -la' } }, 1),
      makeEvent('r1', 'tool.result', { toolCallId: 'id-1', output: 'file.ts' }, 2),
      makeEvent('c2', 'tool.call', { tool: 'Read', toolCallId: 'id-2', input: { file_path: '/secret/path.ts' }, _merged: true }, 3),
    ]);
    expect(dedupCounts).toEqual({ total: 2, completed: 2, failed: 0, running: 0 });

    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, true);
    const { container } = render(
      <ChatView
        events={[
          makeEvent('t1', 'assistant.thinking', { text: 'internal chain of thought secret' }, 1),
          makeEvent('fc1', 'file.change', { path: 'src/index.ts', diff: '+secret diff' }, 2),
          makeEvent('c1', 'tool.call', { tool: 'Bash', toolCallId: 'id-1', input: { command: 'cat /etc/passwd' } }, 3),
          makeEvent('r1', 'tool.result', { toolCallId: 'id-1', output: 'root:x:0:0' }, 4),
          makeEvent('c2', 'tool.call', { tool: 'Read', toolCallId: 'id-2', input: { file_path: '/src/app.ts' }, _merged: true }, 5),
          makeEvent('a1', 'assistant.text', { text: 'All done! Your document is ready.' }, 6),
        ]}
        loading={false}
        sessionId="deck_app_brain"
        workdir="/home/k/proj"
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      const chip = screen.getByTestId('chat-tool-nondev-summary');
      expect(chip.tagName).toBe('DIV');
      expect(chip.getAttribute('role')).toBe('status');
      expect(chip.querySelector('.chat-tool-activity-core')).not.toBeNull();
      expect(chip.querySelector('.chat-tool-activity-label')?.textContent).toBe('Tools');
      expect(chip.querySelector('.chat-tool-activity-total')?.textContent).toBe('3');
      expect(chip.querySelector('.chat-tool-activity-stat.is-complete')?.textContent).toBe('✓3');
      expect(chip.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('Read');
      expect(chip.querySelector('.chat-tool-activity-last-input')?.textContent).toBe('/src/app.ts');
      expect(chip.querySelector('.chat-tool-activity-rail .chat-tool-activity-segment.is-complete')).not.toBeNull();
      expect(chip.querySelector('.chat-tool-activity-chevron')).toBeNull();
    });

    // Still hides repo branch summary, usage stats button, thinking, diffs/file.change paths, earlier tool commands/outputs, details, and peek
    expect(container.querySelector('[data-testid="mock-repo-branch-summary"]')).toBeNull();
    expect(container.querySelector('.chat-session-usage-btn')).toBeNull();
    expect(container.textContent).not.toContain('internal chain of thought');
    expect(container.textContent).not.toContain('cat /etc/passwd');
    expect(container.textContent).not.toContain('root:x:0:0');
    expect(container.textContent).not.toContain('+secret diff');
    expect(container.textContent).not.toContain('src/index.ts');
    expect(container.textContent).not.toContain('Bash');
    expect(container.querySelector('.chat-tool-activity-details')).toBeNull();
    expect(document.querySelector('.chat-tool-peek')).toBeNull();

    // Clicking / hovering / focusing non-dev tool summary must NOT expand details or open peek
    const nonDevChip = screen.getByTestId('chat-tool-nondev-summary');
    expect(nonDevChip.hasAttribute('aria-expanded')).toBe(false);
    expect(nonDevChip.hasAttribute('aria-describedby')).toBe(false);
    fireEvent.mouseEnter(nonDevChip);
    fireEvent.mouseMove(nonDevChip);
    fireEvent.focus(nonDevChip);
    fireEvent.click(nonDevChip);
    expect(container.querySelector('.chat-tool-activity-details')).toBeNull();
    expect(document.querySelector('.chat-tool-peek')).toBeNull();
    expect(container.textContent).toContain('All done! Your document is ready.');
  });

  it('NewSessionDialog surfaces concise login error when zero providers are logged in under Non-Developer Mode', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, true);
    autoResolveServerSupervisionMock.mockResolvedValueOnce({
      ok: false,
      error: SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER,
      message: 'No logged-in AI provider.',
    });
    const ws = makeWs();
    render(
      <NewSessionDialog
        ws={ws as never}
        serverId="srv-1"
        onClose={vi.fn()}
        onSessionStarted={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_NON_DEVELOPER_MODE);
    });
    const nameInput = document.querySelector('input[type="text"]') as HTMLInputElement;
    fireEvent.input(nameInput, { target: { value: 'demo-proj' } });
    const startBtn = document.querySelector('.dialog-footer .btn-primary') as HTMLButtonElement;
    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(autoResolveServerSupervisionMock).toHaveBeenCalled();
      expect(document.body.textContent).toContain('Please sign in to at least one AI provider.');
    });
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('NewSessionDialog attaches supervised_audit initial transportConfig on start and aborts on 502/no_usable_preset', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    const ws = makeWs();
    const { unmount } = render(
      <NewSessionDialog
        ws={ws as never}
        serverId="srv-1"
        onClose={vi.fn()}
        onSessionStarted={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_NON_DEVELOPER_MODE);
    });
    const nameInput = document.querySelector('input[type="text"]') as HTMLInputElement;
    fireEvent.input(nameInput, { target: { value: 'demo-proj' } });
    fireEvent.click(document.querySelector('.dialog-footer .btn-primary') as HTMLButtonElement);

    await waitFor(() => {
      expect(ws.sendSessionCommand).toHaveBeenCalledWith(
        'start',
        expect.objectContaining({
          project: 'demo-proj',
          transportConfig: expect.objectContaining({
            supervision: expect.objectContaining({
              mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
              backend: 'claude-code-sdk',
              model: 'sonnet',
              executionPools: expect.objectContaining({ state: 'configured' }),
            }),
          }),
        }),
      );
    });
    unmount();

    // Non-NO_LOGGED_IN_PROVIDER errors (502/daemon offline/no_usable_preset) must also block start
    ws.sendSessionCommand.mockClear();
    autoResolveServerSupervisionMock.mockResolvedValueOnce({
      ok: false,
      error: SUPERVISION_AUTO_RESOLVE_ERROR.NO_USABLE_PRESET,
      message: 'Daemon resolve timeout',
    });
    render(
      <NewSessionDialog
        ws={ws as never}
        serverId="srv-1"
        onClose={vi.fn()}
        onSessionStarted={vi.fn()}
      />,
    );
    await waitFor(() => expect(getUserPrefMock).toHaveBeenCalled());
    fireEvent.input(document.querySelector('input[type="text"]') as HTMLInputElement, { target: { value: 'demo-fail' } });
    fireEvent.click(document.querySelector('.dialog-footer .btn-primary') as HTMLButtonElement);

    await waitFor(() => {
      expect(document.body.textContent).toContain('Daemon resolve timeout');
    });
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('SessionControls isolates disabled prefs per serverId, survives callback re-renders, retries after reconnect, and prevents stale auto-enable overwriting manual OFF or switched session', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    prefStore.set(PREF_KEY_NON_DEV_SUPERVISION_DISABLED, ['srv-1::deck_app_brain']);
    const ws = makeWs();

    // Machine srv-2 with the SAME sessionName deck_app_brain must still auto-enable
    const { rerender, unmount } = render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-2"
        activeSession={makeBrainSession()}
        quickData={quickData}
        onTransportConfigSaved={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(autoResolveSessionSupervisionMock).toHaveBeenCalledWith('srv-2', 'deck_app_brain');
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: On');
    });
    unmount();

    // Re-render with recreated onTransportConfigSaved during pending resolve + manual OFF race
    autoResolveSessionSupervisionMock.mockClear();
    patchSessionSupervisionMock.mockClear();
    let resolveAuto!: (val: unknown) => void;
    let resolveManualOn!: (val: unknown) => void;
    autoResolveSessionSupervisionMock
      .mockImplementationOnce(() => new Promise((r) => { resolveAuto = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveManualOn = r; }));
    const validSnap = parseSessionSupervisionSnapshot({
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      backend: 'claude-code-sdk',
      model: 'sonnet',
      timeoutMs: 30_000,
      promptVersion: 'supervision_decision_v1',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:sonnet',
            agentType: 'claude-code-sdk',
            providerFamily: 'anthropic',
            runtimeType: 'transport',
            model: 'sonnet',
          }],
        },
        economyTaskPool: { configs: [] },
      },
    })!;
    const resolvedTransport = buildTransportConfigWithSupervision(null, validSnap);

    const onSavedLatest = vi.fn();
    const viewRace = render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-3"
        activeSession={makeBrainSession()}
        quickData={quickData}
        onTransportConfigSaved={vi.fn()}
      />,
    );

    await waitFor(() => expect(autoResolveSessionSupervisionMock).toHaveBeenCalledTimes(1));
    // Parent re-renders with a new callback reference while auto-enable is in flight: response must NOT be dropped!
    viewRace.rerender(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-3"
        activeSession={makeBrainSession()}
        quickData={quickData}
        onTransportConfigSaved={onSavedLatest}
      />,
    );

    resolveAuto({
      ok: true,
      defaults: validSnap,
      transportConfig: resolvedTransport,
      autoConfigured: false,
    });
    await waitFor(() => {
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: On');
      expect(onSavedLatest).toHaveBeenCalledWith(resolvedTransport);
    });

    // Now test explicit toggle OFF -> explicit toggle ON (slow) -> explicit toggle OFF before slow ON settles
    fireEvent.click(screen.getByTestId('nondev-supervision-toggle'));
    await waitFor(() => expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: Off'));
    patchSessionSupervisionMock.mockClear();

    fireEvent.click(screen.getByTestId('nondev-supervision-toggle'));
    await waitFor(() => expect(autoResolveSessionSupervisionMock).toHaveBeenCalledTimes(2));
    resolveManualOn({
      ok: true,
      defaults: validSnap,
      transportConfig: resolvedTransport,
      autoConfigured: false,
    });
    await waitFor(() => expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: On'));

    // Now simulate explicit OFF winning over any trailing resolve
    fireEvent.click(screen.getByTestId('nondev-supervision-toggle'));
    await waitFor(() => {
      expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
        'srv-3',
        'deck_app_brain',
        expect.objectContaining({ mode: 'off' }),
      );
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: Off');
    });
    viewRace.unmount();

    // Explicit OFF clicked while an in-flight auto-enable is still pending ignores late auto-enable result
    autoResolveSessionSupervisionMock.mockReset();
    patchSessionSupervisionMock.mockClear();
    let resolveSlowAuto!: (val: unknown) => void;
    autoResolveSessionSupervisionMock.mockImplementationOnce(() => new Promise((r) => {
      resolveSlowAuto = r;
    }));
    const onSavedOffRace = vi.fn();
    const viewOffRace = render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-3b"
        activeSession={makeBrainSession()}
        quickData={quickData}
        onTransportConfigSaved={onSavedOffRace}
      />,
    );
    await waitFor(() => expect(autoResolveSessionSupervisionMock).toHaveBeenCalledWith('srv-3b', 'deck_app_brain'));
    // Another sync shows session enabled while auto-enable #1 is still in-flight; user immediately toggles OFF
    viewOffRace.rerender(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-3b"
        activeSession={makeBrainSession({ transportConfig: resolvedTransport })}
        quickData={quickData}
        onTransportConfigSaved={onSavedOffRace}
      />,
    );
    fireEvent.click(screen.getByTestId('nondev-supervision-toggle'));
    resolveSlowAuto({
      ok: true,
      defaults: validSnap,
      transportConfig: resolvedTransport,
      autoConfigured: false,
    });
    await waitFor(() => {
      expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
        'srv-3b',
        'deck_app_brain',
        expect.objectContaining({ mode: 'off' }),
      );
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: Off');
    });
    expect(onSavedOffRace).not.toHaveBeenCalledWith(resolvedTransport);
    viewOffRace.unmount();

    // Transient failure retries automatically after reconnect (connected false -> true)
    autoResolveSessionSupervisionMock.mockClear();
    autoResolveSessionSupervisionMock
      .mockResolvedValueOnce({
        ok: false,
        error: SUPERVISION_AUTO_RESOLVE_ERROR.DAEMON_OFFLINE,
        message: 'Daemon offline',
        status: 502,
      })
      .mockResolvedValueOnce({
        ok: true,
        defaults: validSnap,
        transportConfig: resolvedTransport,
        autoConfigured: true,
      });

    const viewReconnect = render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-4"
        activeSession={makeBrainSession()}
        quickData={quickData}
      />,
    );

    await waitFor(() => expect(autoResolveSessionSupervisionMock).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: Off');

    viewReconnect.rerender(
      <SessionControls
        ws={ws as never}
        connected={false}
        serverId="srv-4"
        activeSession={makeBrainSession()}
        quickData={quickData}
      />,
    );
    viewReconnect.rerender(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-4"
        activeSession={makeBrainSession()}
        quickData={quickData}
      />,
    );

    await waitFor(() => {
      expect(autoResolveSessionSupervisionMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: On');
    });
    viewReconnect.unmount();

    // Delayed response arriving after switching sessions does not pollute the new session
    let resolveSlowSessionA!: (val: unknown) => void;
    const savedSpy = vi.fn();
    autoResolveSessionSupervisionMock.mockReset();
    autoResolveSessionSupervisionMock
      .mockImplementationOnce(() => new Promise((r) => {
        resolveSlowSessionA = r;
      }))
      .mockResolvedValueOnce({
        ok: false,
        error: SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER,
        message: 'none',
      });

    const viewSwitch = render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-5"
        activeSession={makeBrainSession({ name: 'deck_alpha_brain', project: 'alpha' })}
        quickData={quickData}
        onTransportConfigSaved={savedSpy}
      />,
    );
    await waitFor(() => expect(autoResolveSessionSupervisionMock).toHaveBeenCalledWith('srv-5', 'deck_alpha_brain'));

    viewSwitch.rerender(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-5"
        activeSession={makeBrainSession({ name: 'deck_beta_brain', project: 'beta' })}
        quickData={quickData}
        onTransportConfigSaved={savedSpy}
      />,
    );
    await waitFor(() => expect(autoResolveSessionSupervisionMock).toHaveBeenCalledWith('srv-5', 'deck_beta_brain'));

    resolveSlowSessionA({
      ok: true,
      defaults: validSnap,
      transportConfig: resolvedTransport,
      autoConfigured: false,
    });
    await waitFor(() => {
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: Off');
    });
    expect(savedSpy).not.toHaveBeenCalled();
  });

  it('keeps active automation Stop visible even when SubSessionBar is collapsed with Team right rail, and strips supervision/technical controls from menus & SessionSettingsDialog', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    const railHost = document.createElement('div');
    document.body.appendChild(railHost);

    const { container, unmount } = render(
      <SubSessionBar
        subSessions={[]}
        openIds={new Set()}
        maximizedIds={new Set()}
        collapsed
        teamDiscussionLayout="right"
        teamDiscussionRailHost={railHost}
        onOpen={vi.fn()}
        onFocus={vi.fn()}
        onClose={vi.fn()}
        onCloseAllOpen={vi.fn()}
        onRestoreQuickClosed={vi.fn()}
        onRestart={vi.fn()}
        openSpecAutoProjection={{
          runId: 'run-hidden-prev',
          changeName: 'demo-change',
          phase: 'implementing',
          completedCount: 1,
          totalCount: 2,
          visibility: 'bar',
        } as never}
        onOpenSpecAutoStop={vi.fn()}
        discussions={[
          { id: 'disc-run-2', topic: 'Active', state: 'discussing', currentRound: 1, maxRounds: 2, completedHops: 0, totalHops: 2, activeAgent: 'codex', participants: [] },
        ]}
        totalRunningDiscussions={1}
        onStopDiscussion={vi.fn()}
        ws={makeWs() as never}
        connected
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-testid="p2p-desktop-compact-toggle"]')).toBeNull();
      expect(container.querySelector('[data-testid="p2p-compact-toggle"]')).toBeNull();
      expect(railHost.querySelector('[data-testid="team-discussion-rail"]')).toBeNull();
      expect(screen.getByTestId('nondev-active-openspec-stop')).toBeTruthy();
      expect(screen.getByTestId('nondev-active-discussion-stop')).toBeTruthy();
    });
    unmount();
    railHost.remove();

    // SessionControls "..." menu omits technical supervision settings item
    const ws = makeWs();
    const controls = render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-1"
        activeSession={makeBrainSession()}
        quickData={quickData}
        onSettings={vi.fn()}
      />,
    );
    const moreBtn = controls.container.querySelector('button[title="session.actions"]') as HTMLButtonElement;
    expect(moreBtn).toBeTruthy();
    fireEvent.click(moreBtn);
    await waitFor(() => {
      expect(document.body.textContent).toContain('session.settings');
      expect(document.body.textContent).not.toContain('session.supervision.settingsTitle');
    });
    controls.unmount();

    // SessionSettingsDialog hides technical fields and supervision settings in Non-Developer Mode
    const sendSessionMessage = vi.fn();
    const dlg = render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_app_brain"
        label="My Assistant"
        description=""
        cwd="/home/k/proj"
        type="claude-code-sdk"
        requestedModel="opus"
        canControlAutomaticSupervision
        ws={{ ...ws, sendSessionMessage } as never}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(document.querySelector('[data-testid="session-agent-type"]')).toBeNull();
      expect(document.querySelector('.session-identity-tabs')).toBeNull();
      expect(screen.queryByPlaceholderText('session.workingDirPlaceholder')).toBeNull();
      expect(document.querySelector('.session-settings-supervision-panel')).toBeNull();
    });
    const modelSettings = within(screen.getByTestId('session-model-settings'));
    fireEvent.input(modelSettings.getByRole('combobox'), { target: { value: 'sonnet' } });
    fireEvent.click(modelSettings.getByRole('button', { name: 'session.modelSettings.apply' }));
    await waitFor(() => expect(sendSessionMessage).toHaveBeenCalledWith('deck_app_brain', '/model sonnet'));
    dlg.unmount();
  });

  it('accurately counts standalone file.change edits, correlated tool.call+file.change, streaming updates, and multi-turn events without exposing paths/diffs', async () => {
    // 1) Standalone file.change (Claude Edit/Write / Codex fileChange batch with sourceToolCallIds) counts 1
    expect(getToolActivityCounts([
      makeEvent('fc-solo', 'file.change', {
        batch: {
          provider: 'claude-code',
          sourceEventId: 'se-1',
          sourceToolCallIds: ['edit-1'],
          patches: [{ filePath: '/repo/a.ts', operation: 'update', confidence: 'exact', toolCallId: 'edit-1' }],
        },
      }, 1),
    ])).toEqual({ total: 1, completed: 1, failed: 0, running: 0 });

    // 2) Correlated unmerged tool.call + file.change + streaming duplicate sourceEventId count as 1 total
    expect(getToolActivityCounts([
      makeEvent('tc-1', 'tool.call', { tool: 'Edit', toolCallId: 'edit-2' }, 1),
      makeEvent('fc-2a', 'file.change', {
        batch: {
          provider: 'codex-sdk',
          sourceEventId: 'se-2',
          sourceToolCallIds: ['edit-2'],
          patches: [{ filePath: '/repo/b.ts', operation: 'update', confidence: 'exact', toolCallId: 'edit-2' }],
        },
      }, 2),
      makeEvent('fc-2b', 'file.change', {
        batch: {
          provider: 'codex-sdk',
          sourceEventId: 'se-2',
          sourceToolCallIds: ['edit-2'],
          patches: [{ filePath: '/repo/b.ts', operation: 'update', confidence: 'exact', toolCallId: 'edit-2' }],
        },
      }, 3),
    ])).toEqual({ total: 1, completed: 1, failed: 0, running: 0 });

    // 3) Merged tool.call + tool.result + matching file.change count as 1 total
    expect(getToolActivityCounts([
      makeEvent('tc-3', 'tool.call', { tool: 'apply_patch', toolCallId: 'edit-3', _merged: true }, 1),
      makeEvent('fc-3', 'file.change', {
        batch: { provider: 'codex-sdk', sourceToolCallIds: ['edit-3'], patches: [] },
      }, 2),
    ])).toEqual({ total: 1, completed: 1, failed: 0, running: 0 });

    // 4) ChatView Non-Developer Mode multi-turn streaming delta + structured file.change count accurately with secrets hidden
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    const { container } = render(
      <ChatView
        events={[
          makeEvent('u1', 'user.message', { text: 'Edit files' }, 1),
          makeEvent('fc-turn1', 'file.change', {
            batch: {
              provider: 'claude-code',
              sourceEventId: 'src-fc-1',
              sourceToolCallIds: ['call-fc-1'],
              patches: [{ filePath: '/secret/private.ts', operation: 'update', confidence: 'exact', unifiedDiff: '+top_secret_token' }],
            },
          }, 2),
          makeEvent('tc-stream', 'tool.call', { tool: 'Bash', toolCallId: 'call-bash-1', input: 'echo hi' }, 3),
          makeEvent('tc-stream', 'tool.call', { tool: 'Bash', toolCallId: 'call-bash-1', input: 'echo hi' }, 4),
          makeEvent('tr-stream', 'tool.result', { toolCallId: 'call-bash-1', output: 'hi' }, 5),
          makeEvent('a1', 'assistant.text', { text: 'Turn 1 complete.' }, 6),
          makeEvent('u2', 'user.message', { text: 'Another turn' }, 7),
          makeEvent('tc-turn2', 'tool.call', { tool: 'Read', toolCallId: 'call-read-2', input: '/secret/b.ts' }, 8),
        ]}
        loading={false}
        sessionId="deck_app_brain"
        workdir="/home/k/proj"
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      const chips = screen.getAllByTestId('chat-tool-nondev-summary');
      expect(chips).toHaveLength(2);
      expect(chips[0]!.tagName).toBe('DIV');
      expect(chips[0]!.querySelector('.chat-tool-activity-total')?.textContent).toBe('2');
      expect(chips[0]!.querySelector('.chat-tool-activity-stat.is-complete')?.textContent).toBe('✓2');
      expect(chips[0]!.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('Bash');
      expect(chips[0]!.querySelector('.chat-tool-activity-last-input')?.textContent).toBe('echo hi');
      expect(chips[0]!.querySelector('.chat-tool-activity-chevron')).toBeNull();

      expect(chips[1]!.tagName).toBe('DIV');
      expect(chips[1]!.classList.contains('is-running')).toBe(true);
      expect(chips[1]!.querySelector('.chat-tool-activity-total')?.textContent).toBe('1');
      expect(chips[1]!.querySelector('.chat-tool-activity-stat.is-running')?.textContent).toBe('●1');
      expect(chips[1]!.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('Read');
      expect(chips[1]!.querySelector('.chat-tool-activity-last-input')?.textContent).toBe('/secret/b.ts');
      expect(chips[1]!.querySelector('.chat-tool-activity-chevron')).toBeNull();
    });
    expect(container.textContent).not.toContain('/secret/private.ts');
    expect(container.textContent).not.toContain('top_secret_token');
  });

  it('keeps structured file.change hidden in Developer Mode with wrench OFF while showing 1 read-only count in Non-Developer Mode', async () => {
    const fileEvents = [
      makeEvent('u-compare', 'user.message', { text: 'Edit files' }, 1),
      makeEvent('fc-compare-1', 'file.change', {
        batch: {
          provider: 'claude-code',
          sourceEventId: 'se-cmp-1',
          sourceToolCallIds: ['call-cmp-1'],
          patches: [{ filePath: '/secret/cmp.ts', operation: 'update', confidence: 'exact', toolCallId: 'call-cmp-1' }],
        },
      }, 2),
      makeEvent('a-compare', 'assistant.text', { text: 'Done.' }, 3),
    ];

    expect(__buildViewItemsForTests(fileEvents, false, false).some((i) => i.type === 'tool-activity')).toBe(false);
    expect(__buildViewItemsForTests(fileEvents, false, true).some((i) => i.type === 'tool-activity')).toBe(true);

    // 1) Developer Mode with Wrench OFF keeps file.change completely hidden
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER);
    prefStore.set(PREF_KEY_SHOW_TOOL_CALLS, false);
    const view = render(
      <div>
        <UsageFooter
          usage={{ inputTokens: 1000, cacheTokens: 0, contextWindow: 200000 }}
          sessionName="deck_app_brain"
          agentType="claude-code-sdk"
        />
        <ChatView
          events={fileEvents}
          loading={false}
          sessionId="deck_app_brain"
          workdir="/home/k/proj"
          serverId="srv-1"
        />
      </div>,
    );
    await waitFor(() => {
      expect(view.container.textContent).toContain('Done.');
    });
    expect(view.container.querySelector('[data-testid="chat-tool-nondev-summary"]')).toBeNull();
    expect(view.container.querySelector('.chat-tool-activity')).toBeNull();

    // 2) Clicking Non-Developer Mode ON shows 1 read-only file-change summary count (no last tool, fallback aria-label)
    fireEvent.click(screen.getByTestId('nondev-mode-toggle'));
    await waitFor(() => {
      const chips = screen.getAllByTestId('chat-tool-nondev-summary');
      expect(chips).toHaveLength(1);
      expect(chips[0]!.tagName).not.toBe('BUTTON');
      expect(chips[0]!.querySelector('.chat-tool-activity-label')?.textContent).toBe('Tools');
      expect(chips[0]!.querySelector('.chat-tool-activity-total')?.textContent).toBe('1');
      expect(chips[0]!.querySelector('.chat-tool-activity-stat.is-complete')?.textContent).toBe('✓1');
      expect(chips[0]!.querySelector('.chat-tool-activity-last')).toBeNull();
      expect(chips[0]!.getAttribute('aria-label')).toBe('Used 1 tools');
      expect(chips[0]!.querySelector('.chat-tool-activity-chevron')).toBeNull();
    });
    expect(view.container.textContent).not.toContain('/secret/cmp.ts');

    // 3) Clicking Non-Developer Mode OFF (wrench still OFF) re-hides it cleanly
    fireEvent.click(screen.getByTestId('nondev-mode-toggle'));
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="chat-tool-nondev-summary"]')).toBeNull();
      expect(view.container.querySelector('.chat-tool-activity')).toBeNull();
    });
    view.unmount();
  });

  it('aligns Non-Developer Mode chip across multi-tool search and error states', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    const searchAndErrorEvents = [
      makeEvent('c-read', 'tool.call', { tool: 'Read', toolCallId: 'c1', input: { file_path: '/a.ts' } }, 10_000),
      makeEvent('r-read', 'tool.result', { toolCallId: 'c1', output: 'ok' }, 10_100),
      makeEvent('c-web', 'tool.call', { tool: 'WebSearch', toolCallId: 'c2', input: { query: 'vite preact test' } }, 10_200),
      makeEvent('r-web', 'tool.result', { toolCallId: 'c2', output: 'search hits' }, 10_300),
      makeEvent('c-grep', 'tool.call', { tool: 'Grep', toolCallId: 'c3', input: { path: 'web/src', pattern: 'ToolActivitySummary' } }, 10_400),
      makeEvent('r-grep', 'tool.result', { toolCallId: 'c3', error: 'grep failed', detail: { durationMs: 2400 } }, 12_800),
    ];

    const firstView = render(
      <ChatView
        events={searchAndErrorEvents}
        loading={false}
        sessionId="deck_app_brain"
        workdir="/home/k/proj"
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      const chip = screen.getByTestId('chat-tool-nondev-summary');
      expect(chip.tagName).toBe('DIV');
      expect(chip.classList.contains('has-error')).toBe(true);
      expect(chip.querySelector('.chat-tool-activity-total')?.textContent).toBe('3');
      expect(chip.querySelector('.chat-tool-activity-stat.is-complete')?.textContent).toBe('✓2');
      expect(chip.querySelector('.chat-tool-activity-stat.is-failed')?.textContent).toBe('×1');
      expect(chip.querySelector('.chat-tool-activity-segment.is-failed')).not.toBeNull();
      expect(chip.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('Grep');
      // Prioritizes pattern over path for search-style calls
      expect(chip.querySelector('.chat-tool-activity-last-input')?.textContent).toBe('ToolActivitySummary');
      expect(chip.querySelector('.chat-tool-activity-start-time')?.textContent).toBeTruthy();
      expect(chip.querySelector('.chat-tool-activity-time')?.textContent).toBe('2.4s');
      expect(chip.querySelector('.chat-tool-activity-chevron')).toBeNull();
    });
    firstView.unmount();

    // Verify boolean search flag and generic placeholder fallback inside Non-Developer Mode
    const nonDevSearchView = render(
      <ChatView
        events={[
          makeEvent('ws-bool-call', 'tool.call', { tool: 'WebSearch', toolCallId: 'ws-bool', input: { search: true } }, 30_000),
          makeEvent('ws-bool-res', 'tool.result', { toolCallId: 'ws-bool', detail: { input: { query: 'nondev-needle' } }, output: 'ok' }, 30_500),
          makeEvent('ws-alt-call', 'tool.call', { tool: 'WebSearch', toolCallId: 'ws-alt', input: { query: '(other)', queries: ['nondev-alt'] } }, 31_000),
        ]}
        loading={false}
        sessionId="deck_app_brain"
        workdir="/home/k/proj"
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      const chip = screen.getByTestId('chat-tool-nondev-summary');
      expect(chip.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('WebSearch');
      expect(chip.querySelector('.chat-tool-activity-last-input')?.textContent).toBe('nondev-alt');
      expect(chip.textContent).not.toContain('(other)');
    });
    nonDevSearchView.unmount();

    const nonDevResultFallbackView = render(
      <ChatView
        events={[
          makeEvent('ws-bool2-call', 'tool.call', { tool: 'WebSearch', toolCallId: 'ws-bool2', input: { query: '', search: false } }, 32_000),
          makeEvent('ws-bool2-res', 'tool.result', { toolCallId: 'ws-bool2', detail: { input: { query: 'nondev-needle' } }, output: 'ok' }, 32_500),
        ]}
        loading={false}
        sessionId="deck_app_brain"
        workdir="/home/k/proj"
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      const chip = screen.getByTestId('chat-tool-nondev-summary');
      expect(chip.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('WebSearch');
      expect(chip.querySelector('.chat-tool-activity-last-input')?.textContent).toBe('nondev-needle');
      expect(chip.textContent).not.toContain('false');
    });
    nonDevResultFallbackView.unmount();

    const nonDevPathPlaceholderView = render(
      <ChatView
        events={[
          makeEvent('ws-path-call', 'tool.call', { tool: 'WebSearch', toolCallId: 'ws-p', input: { query: '(other)', path: '/src' } }, 33_000),
          makeEvent('ws-path-res', 'tool.result', { toolCallId: 'ws-p', detail: { input: { query: 'nondev-path-needle' } }, output: 'ok' }, 33_500),
        ]}
        loading={false}
        sessionId="deck_app_brain"
        workdir="/home/k/proj"
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      const chip = screen.getByTestId('chat-tool-nondev-summary');
      expect(chip.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('WebSearch');
      expect(chip.querySelector('.chat-tool-activity-last-input')?.textContent).toBe('nondev-path-needle');
      expect(chip.textContent).not.toContain('(other)');
      expect(chip.textContent).not.toContain('/src');
    });
    nonDevPathPlaceholderView.unmount();

    const nonDevUrlPlaceholderView = render(
      <ChatView
        events={[
          makeEvent('ws-url-call', 'tool.call', { tool: 'WebSearch', toolCallId: 'ws-u', input: { query: '(other)', url: 'https://example.com/q' } }, 34_000),
          makeEvent('ws-url-res', 'tool.result', { toolCallId: 'ws-u', detail: { input: { query: 'nondev-url-needle' } }, output: 'ok' }, 34_500),
        ]}
        loading={false}
        sessionId="deck_app_brain"
        workdir="/home/k/proj"
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      const chip = screen.getByTestId('chat-tool-nondev-summary');
      expect(chip.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('WebSearch');
      expect(chip.querySelector('.chat-tool-activity-last-input')?.textContent).toBe('nondev-url-needle');
      expect(chip.textContent).not.toContain('(other)');
      expect(chip.textContent).not.toContain('https://example.com/q');
    });
    nonDevUrlPlaceholderView.unmount();
  });

  it('closes expanded details and hover peek when toggling from Developer Mode into Non-Developer Mode', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER);
    prefStore.set(PREF_KEY_SHOW_TOOL_CALLS, false);
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(hover: hover)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    try {
      const switchEvents = [
        makeEvent('sw-call', 'tool.call', { tool: 'WebSearch', toolCallId: 'sw-1', input: { query: 'imcodes tool chip' } }, 20_000),
        makeEvent('sw-res', 'tool.result', { toolCallId: 'sw-1', output: '3 matches', detail: { durationMs: 1200 } }, 21_200),
      ];
      const toggleView = render(
        <div>
          <UsageFooter
            usage={{ inputTokens: 1000, cacheTokens: 0, contextWindow: 200000 }}
            sessionName="deck_app_brain"
            agentType="claude-code-sdk"
          />
          <ChatView
            events={switchEvents}
            loading={false}
            sessionId="deck_app_brain"
            workdir="/home/k/proj"
            serverId="srv-1"
          />
        </div>,
      );

      await waitFor(() => {
        const devChip = toggleView.container.querySelector('button.chat-tool-activity');
        expect(devChip).not.toBeNull();
        expect(devChip!.querySelector('.chat-tool-activity-last-input')?.textContent).toBe('imcodes tool chip');
      });

      const devBtn = toggleView.container.querySelector('button.chat-tool-activity') as HTMLElement;
      fireEvent.click(devBtn);
      expect(toggleView.container.querySelector('.chat-tool-activity-details')).not.toBeNull();
      fireEvent.mouseEnter(devBtn);
      expect(document.querySelector('.chat-tool-peek')).not.toBeNull();

      fireEvent.click(screen.getByTestId('nondev-mode-toggle'));
      await waitFor(() => {
        const nonDevChip = screen.getByTestId('chat-tool-nondev-summary');
        expect(nonDevChip.tagName).toBe('DIV');
        expect(nonDevChip.querySelector('.chat-tool-activity-last-name')?.textContent).toBe('WebSearch');
        expect(nonDevChip.querySelector('.chat-tool-activity-last-input')?.textContent).toBe('imcodes tool chip');
        expect(nonDevChip.querySelector('.chat-tool-activity-chevron')).toBeNull();
      });
      expect(toggleView.container.querySelector('.chat-tool-activity-details')).toBeNull();
      expect(document.querySelector('.chat-tool-peek')).toBeNull();

      // Leave mode cleanly toggled off
      fireEvent.click(screen.getByTestId('nondev-mode-toggle'));
      toggleView.unmount();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('aligns legacy pairEngine defaults, deployment disable, 409 conflict retries, and NewSessionDialog model/thinking hiding in Non-Developer Mode', async () => {
    // 1) NewSessionDialog hides Model & Thinking in Non-Dev mode and upgrades legacy defaults pairEngine=legacy -> pairs
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    autoResolveServerSupervisionMock.mockResolvedValueOnce({
      ok: true,
      autoConfigured: false,
      defaults: {
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        pairEngine: 'legacy',
        backend: 'claude-code-sdk',
        model: 'sonnet',
        timeoutMs: 30_000,
        promptVersion: 'supervision_decision_v1',
        executionPools: {
          state: 'configured',
          primaryDevelopmentPool: { configs: [{ agentType: 'claude-code-sdk', model: 'sonnet', role: 'both', enabled: true }] },
          economyTaskPool: { configs: [] },
        },
      },
    });
    const ws = {
      ...makeWs(),
      isTaskPairEngineEnvDisabled: () => false,
    };
    const dlg = render(
      <NewSessionDialog
        ws={ws as never}
        serverId="srv-1"
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(dlg.container.querySelector('input[placeholder*="project"]')).toBeTruthy();
    });
    // Thinking & Model controls are hidden in Non-Developer Mode
    expect(document.body.textContent).not.toContain('session.thinking');
    expect(document.body.textContent).not.toContain('session.supervision.model');

    fireEvent.input(document.querySelector('input[type="text"]') as HTMLInputElement, { target: { value: 'demo-legacy' } });
    fireEvent.click(document.querySelector('.dialog-footer .btn-primary') as HTMLButtonElement);

    await waitFor(() => {
      expect(ws.sendSessionCommand).toHaveBeenCalledWith(
        'start',
        expect.objectContaining({
          transportConfig: expect.objectContaining({
            supervision: expect.objectContaining({
              mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
            }),
          }),
        }),
      );
    });
    const sentTransportConfig = (ws.sendSessionCommand.mock.calls.at(-1)?.[1] as {
      transportConfig?: { supervision?: { pairEngine?: string } };
    })?.transportConfig;
    expect(sentTransportConfig?.supervision?.pairEngine).toBeUndefined();
    dlg.unmount();

    // 2) SessionControls with pairEngine=legacy on session snapshot shows Co-pilot: Off honestly until repaired,
    //    and respects deployment disable (taskPairEngineEnvDisabled: true -> disabled OFF).
    const legacySnapshotTransport = buildTransportConfigWithSupervision(null, parseSessionSupervisionSnapshot({
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      pairEngine: 'legacy',
      backend: 'claude-code-sdk',
      model: 'sonnet',
      timeoutMs: 30_000,
      promptVersion: 'supervision_decision_v1',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: { configs: [{ capabilityId: 'c1', agentType: 'claude-code-sdk', runtimeType: 'transport', providerFamily: 'anthropic', model: 'sonnet' }] },
        economyTaskPool: { configs: [] },
      },
    })!);

    const envDisabledView = render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-1"
        activeSession={makeBrainSession({ transportConfig: legacySnapshotTransport, taskPairEngineState: 'off', taskPairEngineEnvDisabled: true })}
        quickData={quickData}
      />,
    );
    const disabledBtn = screen.getByTestId('nondev-supervision-toggle') as HTMLButtonElement;
    expect(disabledBtn.textContent).toContain('Co-pilot: Off');
    expect(disabledBtn.disabled).toBe(true);

    // Reconnecting with a fresh session_list that omits taskPairEngineEnvDisabled clears the stale disabled flag on the same page
    const { mergeSessionListEntry } = await import('../src/session-list-merge.js');
    const reconnectedSession = mergeSessionListEntry(
      {
        name: 'deck_app_brain',
        project: 'app',
        role: 'brain',
        agentType: 'claude-code-sdk',
        state: 'idle',
        taskPairEngineState: 'off',
        transportConfig: null,
      },
      makeBrainSession({ transportConfig: legacySnapshotTransport, taskPairEngineState: 'off', taskPairEngineEnvDisabled: true }),
    );
    expect(reconnectedSession.taskPairEngineEnvDisabled).toBe(false);
    envDisabledView.rerender(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-1"
        activeSession={reconnectedSession}
        quickData={quickData}
      />,
    );
    const unlockedBtn = screen.getByTestId('nondev-supervision-toggle') as HTMLButtonElement;
    expect(unlockedBtn.disabled).toBe(false);
    envDisabledView.unmount();

    // 3) Explicit toggle ON retries once on 409 non-supervision CAS race, and respects concurrent OFF on 409
    await saveUserPrefMock(PREF_KEY_NON_DEV_SUPERVISION_DISABLED, ['srv-1::deck_app_brain']);
    autoResolveSessionSupervisionMock.mockReset();
    autoResolveSessionSupervisionMock
      .mockResolvedValueOnce({
        ok: false,
        error: 'stale_session_version',
        status: 409,
        transportConfig: null,
      })
      .mockResolvedValueOnce({
        ok: true,
        defaults: {},
        transportConfig: buildTransportConfigWithSupervision(null, parseSessionSupervisionSnapshot({
          mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
          pairEngine: 'pairs',
          backend: 'claude-code-sdk',
          model: 'sonnet',
          timeoutMs: 30_000,
          promptVersion: 'supervision_decision_v1',
          executionPools: {
            state: 'configured',
            primaryDevelopmentPool: { configs: [{ capabilityId: 'c1', agentType: 'claude-code-sdk', runtimeType: 'transport', providerFamily: 'anthropic', model: 'sonnet' }] },
            economyTaskPool: { configs: [] },
          },
        })!),
        autoConfigured: false,
      });

    const onClickView = render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-1"
        activeSession={makeBrainSession({ transportConfig: null })}
        quickData={quickData}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: Off'));
    fireEvent.click(screen.getByTestId('nondev-supervision-toggle'));
    await waitFor(() => {
      expect(autoResolveSessionSupervisionMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: On');
    });

    // Clicking OFF in Non-Developer Mode preserves pairEngine='pairs' for Developer Mode while
    // stamping explicit nonDeveloperAutoCollaboration='off' so daemon stops automatic heartbeat.
    const dualSurface = (
      <>
        <SessionControls
          ws={ws as never}
          connected
          serverId="srv-1"
          activeSession={makeBrainSession({
            taskPairEngineState: 'pairs',
            transportConfig: buildTransportConfigWithSupervision(null, parseSessionSupervisionSnapshot({
              mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
              pairEngine: 'pairs',
              backend: 'claude-code-sdk',
              model: 'sonnet',
              timeoutMs: 30_000,
              promptVersion: 'supervision_decision_v1',
              executionPools: {
                state: 'configured',
                primaryDevelopmentPool: { configs: [{ capabilityId: 'c1', agentType: 'claude-code-sdk', runtimeType: 'transport', providerFamily: 'anthropic', model: 'sonnet' }] },
                economyTaskPool: { configs: [] },
              },
            })!),
          })}
          quickData={quickData}
        />
        <UsageFooter
          usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 1000 }}
          sessionName="deck_app_brain"
          agentType="claude-code-sdk"
        />
      </>
    );
    onClickView.rerender(dualSurface);
    patchSessionSupervisionMock.mockImplementationOnce(async (_srv: unknown, _name: unknown, snap: unknown) => ({
      supervision: snap,
    }));
    fireEvent.click(screen.getByTestId('nondev-supervision-toggle'));
    await waitFor(() => {
      expect(patchSessionSupervisionMock).toHaveBeenCalled();
    });
    const offSnapshotArg = patchSessionSupervisionMock.mock.calls.at(-1)?.[2] as {
      mode?: string;
      pairEngine?: string;
      nonDeveloperAutoCollaboration?: string;
    };
    expect(offSnapshotArg.mode).toBe(SUPERVISION_MODE.OFF);
    expect(offSnapshotArg.pairEngine).toBe('pairs');
    expect(offSnapshotArg.nonDeveloperAutoCollaboration).toBe('off');

    // In Developer Mode, clicking Quick Auto -> Off preserves explicit pairEngine='pairs' and
    // omits nonDeveloperAutoCollaboration so Developer engine settings stay in control.
    fireEvent.click(screen.getByTestId('nondev-mode-toggle'));
    await waitFor(() => {
      expect(screen.queryByTestId('nondev-supervision-toggle')).toBeNull();
    });
    patchSessionSupervisionMock.mockClear();
    fireEvent.click(screen.getByTitle('session.supervision.quickTitle'));
    fireEvent.click(await screen.findByText(/session\.supervision\.mode\.off/));
    await waitFor(() => {
      expect(patchSessionSupervisionMock).toHaveBeenCalled();
    });
    const devOffSnapshotArg = patchSessionSupervisionMock.mock.calls.at(-1)?.[2] as {
      mode?: string;
      pairEngine?: string;
      nonDeveloperAutoCollaboration?: string;
    };
    expect(devOffSnapshotArg.mode).toBe(SUPERVISION_MODE.OFF);
    expect(devOffSnapshotArg.pairEngine).toBe('pairs');
    expect(devOffSnapshotArg.nonDeveloperAutoCollaboration).toBeUndefined();
    onClickView.unmount();

    // Turning Non-Developer Mode ON closes SessionControls' own OpenSpecAutoDeliverDetailsPanel
    __resetSharedResourcesForTests();
    __resetPrefCacheForTests();
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER);
    const detailHandlers = new Set<(msg: Record<string, unknown>) => void>();
    const detailWs = {
      ...ws,
      onMessage: (cb: (msg: Record<string, unknown>) => void) => {
        detailHandlers.add(cb);
        return () => detailHandlers.delete(cb);
      },
      send: vi.fn(),
    };
    const controlsWithDetails = render(
      <>
        <SessionControls
          ws={detailWs as never}
          connected
          serverId="srv-1"
          activeSession={makeBrainSession({ transportConfig: null })}
          quickData={quickData}
        />
        <UsageFooter
          usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 1000 }}
          sessionName="deck_app_brain"
          agentType="claude-code-sdk"
        />
      </>,
    );
    fireEvent.click(await screen.findByText('OpenSpec'));
    const { OPENSPEC_AUTO_DELIVER_MSG } = await import('@shared/openspec-auto-deliver-constants.js');
    for (const h of detailHandlers) {
      h({
        type: OPENSPEC_AUTO_DELIVER_MSG.PROJECTION,
        projection: {
          visibility: 'full',
          projectionVersion: 1,
          runId: 'ad-details-1',
          changeName: 'demo-change',
          presetId: 'standard',
          status: 'implementation_task_loop',
          stage: 'implementation_task_loop',
          owningMainSessionName: 'deck_app_brain',
        },
      });
    }
    fireEvent.click(await screen.findByText('openspec.auto.view'));
    expect(await screen.findByTestId('openspec-auto-details')).toBeTruthy();

    fireEvent.click(screen.getByTestId('nondev-mode-toggle'));
    await waitFor(() => {
      expect(screen.queryByTestId('openspec-auto-details')).toBeNull();
    });
    controlsWithDetails.unmount();

    // 4) SubSessionBar keeps machine-wide Team + Auto-Deliver stop buttons visible with failed retry state
    const onStopRun = vi.fn();
    const stopBar = render(
      <SubSessionBar
        subSessions={[]}
        openIds={new Set()}
        maximizedIds={new Set()}
        onOpen={vi.fn()}
        onFocus={vi.fn()}
        onClose={vi.fn()}
        onCloseAllOpen={vi.fn()}
        onRestoreQuickClosed={vi.fn()}
        onRestart={vi.fn()}
        nonDevActiveAutoDeliverRuns={[
          { runId: 'run-session-a', sessionName: 'deck_a_brain', stopPending: false, failed: true },
        ]}
        onStopAutoDeliverRun={onStopRun}
        nonDevActiveDiscussions={[
          { id: 'p2p_run-a', topic: 'Other session team', state: 'running', currentRound: 1, maxRounds: 2, completedHops: 0, totalHops: 2, participants: [] },
        ]}
        nonDevFailedStopDiscussionIds={new Set(['p2p_run-a'])}
        onStopDiscussion={vi.fn()}
        ws={ws as never}
        connected
        onDiff={vi.fn()}
        onHistory={vi.fn()}
        serverId="srv-1"
      />,
    );
    const autoStopBtn = screen.getByTestId('nondev-active-openspec-stop');
    const teamStopBtn = screen.getByTestId('nondev-active-discussion-stop');
    expect(autoStopBtn.getAttribute('data-stop-failed')).toBe('true');
    expect(teamStopBtn.getAttribute('data-stop-failed')).toBe('true');
    fireEvent.click(autoStopBtn);
    expect(onStopRun).toHaveBeenCalledWith('run-session-a');
    stopBar.unmount();
  });
});
