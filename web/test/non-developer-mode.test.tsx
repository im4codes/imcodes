/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { h } from 'preact';
import { __resetPrefCacheForTests } from '../src/hooks/usePref.js';
import { __resetSharedResourcesForTests } from '../src/stores/shared-resource.js';
import {
  PREF_KEY_NON_DEV_SUPERVISION_DISABLED,
  PREF_KEY_NON_DEVELOPER_MODE,
} from '../src/constants/prefs.js';
import { NON_DEVELOPER_MODE_PREF_VALUES } from '../src/hooks/useNonDeveloperMode.js';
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
import { ChatView, getToolActivityCounts } from '../src/components/ChatView.js';
import { AtPicker } from '../src/components/AtPicker.js';
import { NewSessionDialog } from '../src/components/NewSessionDialog.js';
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
    defaults: { mode: 'supervised_audit' },
    transportConfig: buildTransportConfigWithSupervision(null, validSnapshot),
    autoConfigured: true,
  });
  autoResolveServerSupervisionMock.mockResolvedValue({
    ok: true,
    defaults: { mode: 'supervised_audit' },
    transportConfig: null,
    autoConfigured: true,
  });
});

afterEach(() => {
  cleanup();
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
    const toolsWrapper = container.querySelector('.shortcut-btn-tools-wrapper')!;
    expect(toolsWrapper).toBeTruthy();
    expect(toggleBtn.nextElementSibling).toBe(toolsWrapper);
    expect(container.querySelector('.session-usage-tokens')).toBeTruthy();
    expect(container.querySelector('.session-usage-cost')).toBeTruthy();

    fireEvent.click(toggleBtn);

    await waitFor(() => {
      expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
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
      expect(container.querySelector('.shortcut-btn-tools-wrapper')).toBeTruthy();
    });
  });

  it('syncs Non-Developer Mode toggle reactively across UsageFooter and SessionControls, hiding dev controls while preserving Stop, Target Machine, and quick triggers', async () => {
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

    // Developer Mode initially shows Peer Audit, Model selector, Team/P2P
    expect(container.querySelector('[data-testid="peer-audit-icon"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="session-model-trigger"]')).toBeTruthy();
    expect(container.querySelector('.p2p-mode-btn')).toBeTruthy();
    expect(container.querySelector('.p2p-settings-btn')).toBeTruthy();

    // Flip Non-Developer Mode ON via UsageFooter button
    fireEvent.click(screen.getByTestId('nondev-mode-toggle'));

    await waitFor(() => {
      expect(container.querySelector('[data-testid="peer-audit-icon"]')).toBeNull();
      expect(container.querySelector('[data-testid="session-model-trigger"]')).toBeNull();
      expect(container.querySelector('.p2p-mode-btn')).toBeNull();
      expect(container.querySelector('.p2p-settings-btn')).toBeNull();
      // Target Machine + Stop remain visible
      expect(container.querySelector('[data-testid="target-machine-btn"]')).toBeTruthy();
      expect(container.querySelector('.shortcut-btn-stop')).toBeTruthy();
      // Clean 1-click Background Supervision pill is rendered and auto-enabled without opening Settings
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('Co-pilot: On');
    });

    expect(autoResolveSessionSupervisionMock).toHaveBeenCalledWith('srv-1', 'deck_app_brain');
    expect(onSettings).not.toHaveBeenCalled();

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
      expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_NON_DEV_SUPERVISION_DISABLED, ['deck_app_brain']);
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
      expect(chip.textContent).toContain('Used 2 tools');
    });

    // No repo branch summary, no usage stats button, no thinking, no diffs, no tool names/commands/paths, no peek
    expect(container.querySelector('[data-testid="mock-repo-branch-summary"]')).toBeNull();
    expect(container.querySelector('.chat-session-usage-btn')).toBeNull();
    expect(container.textContent).not.toContain('internal chain of thought');
    expect(container.textContent).not.toContain('cat /etc/passwd');
    expect(container.textContent).not.toContain('/src/app.ts');
    expect(container.textContent).not.toContain('Bash');
    expect(container.querySelector('.chat-tool-activity-details')).toBeNull();
    expect(document.querySelector('.chat-tool-peek')).toBeNull();

    // Clicking / hovering non-dev tool summary must NOT expand details or open peek
    fireEvent.mouseEnter(screen.getByTestId('chat-tool-nondev-summary'));
    fireEvent.click(screen.getByTestId('chat-tool-nondev-summary'));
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
});
