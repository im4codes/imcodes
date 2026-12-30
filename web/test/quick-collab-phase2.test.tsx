/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  QUICK_COLLAB_SEND_FIELD,
  QUICK_COLLAB_TIMELINE_EVENTS,
  QUICK_COLLAB_WS_MSG,
  buildQuickCollabAllComposerReference,
  buildQuickCollabComposerReference,
  buildQuickCollabDefaultName,
  type QuickCollabAgentDto,
  type QuickCollabCandidatesResponse,
} from '@shared/quick-collab-agents.js';
import { SESSION_IDENTITY_WS } from '@shared/session-identity-ws.js';
import {
  DIRECT_FILE_TRANSFER_LEASE_CAPABILITY,
  DIRECT_FILE_TRANSFER_PREVIEW_DOWNLOAD_CAPABILITY,
  DIRECT_FILE_TRANSFER_UPLOAD_RECOVERY_CAPABILITY,
} from '@shared/direct-file-transfer.js';
import enLocale from '../src/i18n/locales/en.json';
import zhCNLocale from '../src/i18n/locales/zh-CN.json';
import zhTWLocale from '../src/i18n/locales/zh-TW.json';
import esLocale from '../src/i18n/locales/es.json';
import ruLocale from '../src/i18n/locales/ru.json';
import jaLocale from '../src/i18n/locales/ja.json';
import koLocale from '../src/i18n/locales/ko.json';

function lookupEnKey(key: string, opts?: Record<string, unknown>): string {
  const parts = key.split('.');
  let cur: unknown = enLocale;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p];
    } else {
      return typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
    }
  }
  if (typeof cur !== 'string') return key;
  return cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts?.[k] ?? `{{${k}}}`));
}

const stableMockT = (key: string, opts?: string | Record<string, unknown>) =>
  typeof opts === 'string' ? lookupEnKey(key, { defaultValue: opts }) : lookupEnKey(key, opts);
const stableMockI18n = { language: 'en', resolvedLanguage: 'en' };
const stableUseTranslationResult = { t: stableMockT, i18n: stableMockI18n };

vi.mock('react-i18next', () => ({
  useTranslation: () => stableUseTranslationResult,
}));
import { AtPicker } from '../src/components/AtPicker.js';
import { ChatMarkdown } from '../src/components/ChatMarkdown.js';
import { QuickCollabAgentsModal } from '../src/components/QuickCollabAgentsModal.js';
import {
  QUICK_COLLAB_OPEN_MANAGER_EVENT,
  useQuickCollabAgents,
  __resetQuickCollabAgentsCacheForTests,
} from '../src/hooks/useQuickCollabAgents.js';
import { buildQuickCollabSendExtra } from '../src/util/quick-collab-send.js';
import { splitInlineReferenceTokens } from '../src/util/inline-reference-tokens.js';
import { renderTextIntoComposerElement } from '../src/util/composer-inline-tokens.js';
import { dispatchCollabJump } from '../src/util/collab-jump.js';

function makeAgent(overrides: Partial<QuickCollabAgentDto> = {}): QuickCollabAgentDto {
  return {
    id: 'qca_1',
    hostServerId: 'srv-host',
    hostSessionKey: 'deck_app_brain',
    targetServerId: 'srv-1',
    targetSessionKey: 'deck_api_brain',
    targetSessionId: 'ses-1',
    targetKind: 'main',
    customAlias: 'ApiBot',
    defaultName: 'srv-1:api',
    effectiveAlias: 'ApiBot',
    serverName: 'Server One',
    online: true,
    sessionLabel: 'api',
    projectName: 'api',
    subLabel: null,
    parentSession: null,
    state: 'idle',
    agentType: 'claude-code',
    missing: false,
    sortOrder: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

beforeEach(() => {
  __resetQuickCollabAgentsCacheForTests();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Quick-Collab Phase 2', () => {
  it('keeps 100% 7-locale parity for quick_collab keys and renames legacy delegation.picker.agents to Sub-window', () => {
    const locales: Record<string, { delegation?: { picker?: { agents?: string } }; quick_collab?: Record<string, string> }> = {
      en: enLocale,
      'zh-CN': zhCNLocale,
      'zh-TW': zhTWLocale,
      es: esLocale,
      ru: ruLocale,
      ja: jaLocale,
      ko: koLocale,
    };
    const expectedLabels: Record<string, string> = {
      en: 'Sub-window',
      'zh-CN': '子窗口',
      'zh-TW': '子視窗',
      es: 'Subventana',
      ru: 'Подокно',
      ja: 'サブウィンドウ',
      ko: '서브 창',
    };
    const baseKeys = Object.keys(enLocale.quick_collab).sort();
    for (const [lang, bundle] of Object.entries(locales)) {
      expect(bundle.delegation?.picker?.agents).toBe(expectedLabels[lang]);
      expect(Object.keys(bundle.quick_collab ?? {}).sort()).toEqual(baseKeys);
    }
  });

  it('splits and renders clickable @<alias> capsules in composer DOM and ChatMarkdown (including tables)', () => {
    const marker = buildQuickCollabComposerReference('srv-remote', 'deck_sub_xyz99', 'Worker');
    const text = `Check with ${marker} now`;
    const segments = splitInlineReferenceTokens(text);
    const token = segments.find((s) => s.type === 'token' && s.kind === 'quick_collab_ref');
    expect(token).toBeTruthy();
    if (token && token.type === 'token') {
      expect(token.id).toBe('srv-remote');
      expect(token.sessionKey).toBe('deck_sub_xyz99');
      expect(token.label).toBe('Worker');
    }

    // Composer atomic capsule
    const div = document.createElement('div');
    renderTextIntoComposerElement(div, text);
    const composerChip = div.querySelector('[data-composer-token-kind="quick_collab_ref"]') as HTMLElement | null;
    expect(composerChip).not.toBeNull();
    expect(composerChip?.getAttribute('data-quick-collab-server-id')).toBe('srv-remote');
    expect(composerChip?.getAttribute('data-quick-collab-session-key')).toBe('deck_sub_xyz99');
    expect(composerChip?.getAttribute('role')).toBe('button');
    expect(composerChip?.textContent).toBe('Worker');

    // Timeline ChatMarkdown clickable capsule (prose + table cell)
    const onCollabJump = vi.fn();
    render(
      <ChatMarkdown
        text={`Ask ${marker}\n\n| Target |\n| --- |\n| ${marker} |`}
        onCollabJump={onCollabJump}
      />,
    );
    const chips = screen.getAllByTestId('chat-quick-collab-chip');
    expect(chips.length).toBe(2);
    fireEvent.click(chips[0]!);
    expect(onCollabJump).toHaveBeenCalledWith({
      serverId: 'srv-remote',
      sessionName: 'deck_sub_xyz99',
      requireOnline: true,
    });
  });

  it('navigates main, sub-session, remote, and unavailable targets cleanly via dispatchCollabJump', () => {
    const navigateToTargetServerAndSession = vi.fn();
    const notifyUnavailable = vi.fn();
    const trySelectAggregateTab = vi.fn(() => true);

    // Local main
    expect(dispatchCollabJump(
      { serverId: 'srv-1', sessionName: 'deck_app_brain' },
      { servers: [{ id: 'srv-1' }], navigateToTargetServerAndSession, notifyUnavailable },
    )).toBe(true);
    expect(navigateToTargetServerAndSession).toHaveBeenCalledWith('srv-1', 'deck_app_brain');

    // Remote sub-session in aggregate view
    expect(dispatchCollabJump(
      { serverId: 'srv-2', sessionName: 'deck_sub_abc123' },
      {
        servers: [{ id: 'srv-1' }, { id: 'srv-2' }],
        isAggregateViewActive: true,
        trySelectAggregateTab,
        navigateToTargetServerAndSession,
        notifyUnavailable,
      },
    )).toBe(true);
    expect(navigateToTargetServerAndSession).toHaveBeenCalledWith('srv-2', 'deck_sub_abc123', {
      preferWorkspaceAggregate: true,
      requirePinnedParent: true,
    });

    // Offline/missing server shows unavailable toast
    expect(dispatchCollabJump(
      { serverId: 'srv-missing', sessionName: 'deck_app_brain', serverName: 'Ghost' },
      { servers: [{ id: 'srv-1' }], navigateToTargetServerAndSession, notifyUnavailable },
    )).toBe(false);
    expect(notifyUnavailable).toHaveBeenCalledWith('Ghost');
  });

  it('AtPicker defaults focus to top horizontal strip, filters inline without auto-jumping to files, handles ←/→/↓/↑/Enter, and preserves lower categories', () => {
    const a1 = makeAgent({ id: 'qca_1', effectiveAlias: 'Alpha', targetSessionKey: 'deck_alpha_brain' });
    const a2 = makeAgent({ id: 'qca_2', effectiveAlias: 'Beta', targetSessionKey: 'deck_sub_beta1', targetKind: 'sub' });
    const onSelectQuickCollabAgent = vi.fn();
    const onOpenQuickCollabManager = vi.fn();
    const onStageChange = vi.fn();
    const ws = { connected: true, send: vi.fn(), onMessage: () => () => {} };

    const { rerender } = render(
      <AtPicker
        query=""
        sessions={[]}
        rootSession="deck_app_brain"
        wsClient={ws}
        quickCollabAgents={[a1, a2]}
        onSelectQuickCollabAgent={onSelectQuickCollabAgent}
        onOpenQuickCollabManager={onOpenQuickCollabManager}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onClose={vi.fn()}
        onStageChange={onStageChange}
        visible={true}
      />,
    );

    expect(screen.getByTestId('at-picker-quick-collab-row')).toBeTruthy();
    expect(screen.getByTestId('at-picker-quick-agent-qca_1').getAttribute('data-quick-hl')).toBe('true');

    // Move right -> Beta, right -> '+' add button
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    expect(screen.getByTestId('at-picker-quick-agent-qca_2').getAttribute('data-quick-hl')).toBe('true');
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    expect(screen.getByTestId('at-picker-quick-add-btn').getAttribute('data-quick-hl')).toBe('true');
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onOpenQuickCollabManager).toHaveBeenCalledTimes(1);

    // Move left back to Beta and select
    fireEvent.keyDown(document, { key: 'ArrowLeft' });
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onSelectQuickCollabAgent).toHaveBeenCalledWith(a2);

    // Typing filters inline WITHOUT auto-jumping to 'files'
    rerender(
      <AtPicker
        query="bet"
        sessions={[]}
        rootSession="deck_app_brain"
        wsClient={ws}
        quickCollabAgents={[a1, a2]}
        onSelectQuickCollabAgent={onSelectQuickCollabAgent}
        onOpenQuickCollabManager={onOpenQuickCollabManager}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onClose={vi.fn()}
        onStageChange={onStageChange}
        visible={true}
      />,
    );
    expect(onStageChange).not.toHaveBeenCalledWith('files');
    expect(screen.queryByTestId('at-picker-quick-agent-qca_1')).toBeNull();
    expect(screen.getByTestId('at-picker-quick-agent-qca_2')).toBeTruthy();

    // ↓ moves into lower categories (preserving files & legacy Sub-window)
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(screen.getByText('Sub-window')).toBeTruthy();
    // ↑ from top category returns to quick-collab strip
    fireEvent.keyDown(document, { key: 'ArrowUp' });
    expect(screen.getByTestId('at-picker-quick-agent-qca_2').getAttribute('data-quick-hl')).toBe('true');
  });

  it('useQuickCollabAgents updates immediately on QUICK_COLLAB_WS_MSG.AGENTS_UPDATED (MCP pull/kick real-time sync)', async () => {
    let roster: QuickCollabAgentDto[] = [makeAgent({ id: 'qca_1', effectiveAlias: 'One' })];
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ agents: roster }),
    })));
    const listeners = new Set<(msg: unknown) => void>();
    const ws = {
      onMessage: (fn: (msg: unknown) => void) => {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
    };

    function Probe() {
      const qc = useQuickCollabAgents(ws, 'srv-host', 'deck_app_brain');
      return <div data-testid="probe">{qc.agents.map((a) => a.effectiveAlias).join(',')}</div>;
    }

    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('One'));

    // Unrelated window event ignored
    roster = [makeAgent({ id: 'qca_1', effectiveAlias: 'One' }), makeAgent({ id: 'qca_2', effectiveAlias: 'Two' })];
    act(() => {
      for (const fn of listeners) {
        fn({
          type: QUICK_COLLAB_WS_MSG.AGENTS_UPDATED,
          hostServerId: 'srv-other',
          hostSessionKey: 'deck_other',
          count: 2,
        });
      }
    });
    expect(screen.getByTestId('probe').textContent).toBe('One');

    // Matching window event triggers immediate refetch
    act(() => {
      for (const fn of listeners) {
        fn({
          type: QUICK_COLLAB_WS_MSG.AGENTS_UPDATED,
          hostServerId: 'srv-host',
          hostSessionKey: 'deck_app_brain',
          count: 2,
        });
      }
    });
    await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('One,Two'));
  });

  it('QuickCollabAgentsModal supports 3-tab add, inline rename (empty resets default), and remove', async () => {
    const candidates: QuickCollabCandidatesResponse = {
      currentSubs: [{
        serverId: 'srv-host',
        serverName: 'Host',
        online: true,
        sessionKey: 'deck_sub_w1',
        sessionId: 'w1',
        kind: 'sub',
        sessionLabel: 'app',
        projectName: 'app',
        subLabel: 'worker',
        parentSession: 'deck_app_brain',
        state: 'idle',
        agentType: 'claude-code',
        defaultName: 'Host:app:worker',
        alreadyAdded: false,
      }],
      sameServer: [{
        serverId: 'srv-host',
        serverName: 'Host',
        online: true,
        sessionKey: 'deck_ops_brain',
        sessionId: 'ops1',
        kind: 'main',
        sessionLabel: 'ops',
        projectName: 'ops',
        subLabel: null,
        parentSession: null,
        state: 'idle',
        agentType: 'codex',
        defaultName: 'Host:ops',
        alreadyAdded: false,
      }],
      remoteServers: [{
        serverId: 'srv-2',
        serverName: 'Mini',
        online: true,
        sessions: [{
          serverId: 'srv-2',
          serverName: 'Mini',
          online: true,
          sessionKey: 'deck_ios_brain',
          sessionId: 'ios1',
          kind: 'main',
          sessionLabel: 'ios',
          projectName: 'ios',
          subLabel: null,
          parentSession: null,
          state: 'idle',
          agentType: 'claude-code',
          defaultName: 'Mini:ios',
          alreadyAdded: false,
        }],
      }],
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => candidates,
    })));
    const onAdd = vi.fn(async () => makeAgent());
    const onUpdate = vi.fn(async () => makeAgent({ customAlias: null, effectiveAlias: 'srv-1:api' }));
    const onRemove = vi.fn(async () => true);

    render(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        agents={[makeAgent({ id: 'qca_1', effectiveAlias: 'ApiBot', customAlias: 'ApiBot' })]}
        onClose={vi.fn()}
        onAdd={onAdd}
        onUpdate={onUpdate}
        onRemove={onRemove}
      />,
    );

    // Default open: main-first picks sameServer; external toggle is unchecked; currentSubs tab stays visible
    await waitFor(() => expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_ops_brain')).toBeTruthy());
    expect((screen.getByTestId('quick-collab-show-subs-toggle') as HTMLInputElement).checked).toBe(false);
    expect(screen.getByTestId('quick-collab-tab-sameServer').getAttribute('aria-selected')).toBe('true');

    // Switch to currentSubs -> collapsed by default, expand via toggle to add
    fireEvent.click(screen.getByTestId('quick-collab-tab-currentSubs'));
    expect(screen.queryByTestId('quick-collab-add-srv-host-deck_sub_w1')).toBeNull();
    const curToggle = screen.getByTestId('quick-collab-current-subs-toggle');
    expect(curToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(curToggle);
    expect(curToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('quick-collab-add-srv-host-deck_sub_w1')).toBeTruthy();

    fireEvent.click(screen.getByTestId('quick-collab-add-srv-host-deck_sub_w1'));
    expect(onAdd).toHaveBeenCalledWith({
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_sub_w1',
    });

    // Switch to remoteServers tab
    fireEvent.click(screen.getByTestId('quick-collab-tab-remoteServers'));
    await waitFor(() => expect(screen.getByTestId('quick-collab-candidate-srv-2-deck_ios_brain')).toBeTruthy());

    // Rename cleared -> sends customAlias: null (reset to auto default name)
    fireEvent.click(screen.getByTestId('quick-collab-rename-btn-qca_1'));
    const renameInput = screen.getByTestId('quick-collab-rename-input-qca_1') as HTMLInputElement;
    fireEvent.input(renameInput, { target: { value: '' } });
    fireEvent.click(screen.getByTestId('quick-collab-rename-save-qca_1'));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('qca_1', { customAlias: null }));

    // Remove
    fireEvent.click(screen.getByTestId('quick-collab-remove-btn-qca_1'));
    await waitFor(() => expect(onRemove).toHaveBeenCalledWith('qca_1'));
  });

  it('attaches resolvedQuickCollabAgents only for mid-sentence mentions (canonical or plain @alias)', () => {
    const a1 = makeAgent({ effectiveAlias: 'ApiBot', defaultName: 'srv-1:api' });
    expect(buildQuickCollabSendExtra('normal message', [a1])).toEqual({});

    const midPlain = buildQuickCollabSendExtra('please ask @ApiBot about the deploy', [a1]);
    expect(midPlain[QUICK_COLLAB_SEND_FIELD]).toEqual([{
      alias: 'ApiBot',
      serverId: 'srv-1',
      sessionKey: 'deck_api_brain',
      kind: 'main',
      defaultName: 'srv-1:api',
      online: true,
    }]);

    const marker = buildQuickCollabComposerReference('srv-2', 'deck_sub_w2', 'Worker2');
    const midCanonical = buildQuickCollabSendExtra(`check ${marker} output`, []);
    expect(midCanonical[QUICK_COLLAB_SEND_FIELD]).toEqual([{
      alias: 'Worker2',
      serverId: 'srv-2',
      sessionKey: 'deck_sub_w2',
      kind: 'sub',
    }]);

    // Sanity check timeline event constants match Phase 1 contract
    expect(QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND).toBe('quick_collab.outbound');
    expect(QUICK_COLLAB_TIMELINE_EVENTS.REPLY).toBe('quick_collab.reply');
  });

  it('Phase 3: AtPicker shows @all (N) chip, filters by all, and clicking @all capsule opens manager modal', () => {
    const a1 = makeAgent({ id: 'qca_1', effectiveAlias: 'Alpha', targetSessionKey: 'deck_alpha_brain' });
    const a2 = makeAgent({ id: 'qca_2', effectiveAlias: 'Beta', targetSessionKey: 'deck_sub_beta1', targetKind: 'sub' });
    const a3 = makeAgent({ id: 'qca_3', effectiveAlias: 'Gone', missing: true });
    const onSelectQuickCollabAll = vi.fn();
    const ws = { connected: true, send: vi.fn(), onMessage: () => () => {} };

    render(
      <AtPicker
        query="all"
        sessions={[]}
        rootSession="deck_app_brain"
        wsClient={ws}
        quickCollabAgents={[a1, a2, a3]}
        onSelectQuickCollabAgent={vi.fn()}
        onSelectQuickCollabAll={onSelectQuickCollabAll}
        onOpenQuickCollabManager={vi.fn()}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onClose={vi.fn()}
        visible={true}
      />,
    );

    const allChip = screen.getByTestId('at-picker-quick-all-chip');
    expect(allChip.textContent).toContain('(2)'); // excludes missing member
    fireEvent.click(allChip);
    expect(onSelectQuickCollabAll).toHaveBeenCalledTimes(1);

    // Clicking @(all/all)-(all) capsule dispatches manager open event
    const openSpy = vi.fn();
    window.addEventListener(QUICK_COLLAB_OPEN_MANAGER_EVENT, openSpy);
    const allMarker = buildQuickCollabAllComposerReference('all');
    render(<ChatMarkdown text={`Broadcast ${allMarker}`} />);
    fireEvent.click(screen.getByTestId('chat-quick-collab-all-chip'));
    expect(openSpy).toHaveBeenCalledTimes(1);
    window.removeEventListener(QUICK_COLLAB_OPEN_MANAGER_EVENT, openSpy);
  });

  it('QuickCollabAgentsModal collapses parented, orphan, and version-skew deck_sub_* items by default, counts only mains on tab_same_server, and auto-expands matching parents on search', async () => {
    const candidates: QuickCollabCandidatesResponse = {
      currentSubs: [],
      sameServer: [
        {
          serverId: 'srv-host',
          serverName: 'Host',
          online: true,
          sessionKey: 'deck_ops_brain',
          sessionId: 'ops1',
          kind: 'main',
          sessionLabel: 'Ops',
          projectName: 'ops',
          subLabel: null,
          parentSession: null,
          state: 'idle',
          agentType: 'codex',
          defaultName: 'Host:Ops',
          alreadyAdded: false,
        },
        {
          serverId: 'srv-host',
          serverName: 'Host',
          online: true,
          sessionKey: 'deck_sub_ops_child',
          sessionId: 'ops_child',
          kind: 'sub',
          sessionLabel: 'Ops',
          projectName: 'ops',
          subLabel: 'DeployBot',
          parentSession: 'deck_ops_brain',
          state: 'idle',
          agentType: 'codex-sdk',
          defaultName: 'Host:Ops:DeployBot',
          alreadyAdded: false,
        },
        // Version-skew item from an older server: kind='main' but sessionKey starts with deck_sub_
        {
          serverId: 'srv-host',
          serverName: 'Host',
          online: true,
          sessionKey: 'deck_sub_3x8cb',
          sessionId: '3x8cb',
          kind: 'main',
          sessionLabel: 'Legacy',
          projectName: 'legacy',
          subLabel: null,
          parentSession: null,
          state: 'idle',
          agentType: 'codex-sdk',
          defaultName: 'Host:Ag15',
          alreadyAdded: false,
        },
        {
          serverId: 'srv-host',
          serverName: 'Host',
          online: true,
          sessionKey: 'deck_sub_direct_share',
          sessionId: 'direct_share',
          kind: 'sub',
          sessionLabel: null,
          projectName: null,
          subLabel: 'SharedSub',
          parentSession: 'deck_missing_parent_brain',
          state: null,
          agentType: 'claude-code',
          defaultName: 'Host:SharedSub',
          alreadyAdded: false,
        },
      ],
      remoteServers: [{
        serverId: 'srv-2',
        serverName: 'Remote',
        online: true,
        sessions: [
          {
            serverId: 'srv-2',
            serverName: 'Remote',
            online: true,
            sessionKey: 'deck_web_brain',
            sessionId: 'web1',
            kind: 'main',
            sessionLabel: 'Web',
            projectName: 'web',
            subLabel: null,
            parentSession: null,
            state: 'idle',
            agentType: 'claude-code',
            defaultName: 'Remote:Web',
            alreadyAdded: false,
          },
          {
            serverId: 'srv-2',
            serverName: 'Remote',
            online: true,
            sessionKey: 'deck_sub_web_qa',
            sessionId: 'web_qa',
            kind: 'sub',
            sessionLabel: 'Web',
            projectName: 'web',
            subLabel: 'QAWorker',
            parentSession: 'deck_web_brain',
            state: 'idle',
            agentType: 'agy-sdk',
            defaultName: 'Remote:Web:QAWorker',
            alreadyAdded: false,
          },
          {
            serverId: 'srv-2',
            serverName: 'Remote',
            online: true,
            sessionKey: 'deck_sub_web_ag2',
            sessionId: 'web_ag2',
            kind: 'sub',
            sessionLabel: 'Web',
            projectName: 'web',
            subLabel: 'Ag2',
            parentSession: 'deck_web_brain',
            state: 'idle',
            agentType: 'codex-sdk',
            defaultName: 'Remote:Web:Ag2',
            alreadyAdded: false,
          },
          {
            serverId: 'srv-2',
            serverName: 'Remote',
            online: true,
            sessionKey: 'deck_sub_rem_orphan',
            sessionId: 'rem_orphan',
            kind: 'main',
            sessionLabel: null,
            projectName: null,
            subLabel: 'OrphanAg2',
            parentSession: null,
            state: null,
            agentType: 'codex-sdk',
            defaultName: 'Remote:OrphanAg2',
            alreadyAdded: false,
          },
          {
            serverId: 'srv-2',
            serverName: 'Remote',
            online: true,
            sessionKey: 'deck_sub_rem_other',
            sessionId: 'rem_other',
            kind: 'sub',
            sessionLabel: null,
            projectName: null,
            subLabel: 'OtherOrphan',
            parentSession: null,
            state: null,
            agentType: 'codex-sdk',
            defaultName: 'Remote:OtherOrphan',
            alreadyAdded: false,
          },
        ],
      }],
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => candidates,
    })));

    render(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        agents={[]}
        onClose={vi.fn()}
        onAdd={vi.fn(async () => null)}
        onUpdate={vi.fn(async () => null)}
        onRemove={vi.fn(async () => true)}
      />,
    );

    // Default open: main-first picks sameServer; external toggle is unchecked, sameServer hides external subs
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer').textContent).toContain('(1)');
    });
    expect(screen.getByTestId('quick-collab-tab-sameServer').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_ops_brain')).toBeTruthy();
    expect(screen.queryByTestId('quick-collab-expand-srv-host-deck_ops_brain')).toBeNull();
    expect(screen.queryByTestId('quick-collab-orphan-group-same')).toBeNull();
    // Searching an external sub-session name while unchecked does not surface hidden external sub-sessions
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: 'DeployBot' } });
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_ops_child')).toBeNull();
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: '' } });

    // Enable showSubSessions: external parent/orphan toggles appear on sameServer & remoteServers
    fireEvent.click(screen.getByTestId('quick-collab-show-subs-toggle'));
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_ops_brain')).toBeTruthy();
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_ops_child')).toBeNull();
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_3x8cb')).toBeNull();
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_direct_share')).toBeNull();

    // Expand parent reveals parented sub
    fireEvent.click(screen.getByTestId('quick-collab-expand-srv-host-deck_ops_brain'));
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_ops_child')).toBeTruthy();

    // Expand orphan group reveals version-skew deck_sub_3x8cb badged as Sub (never Main!)
    const orphanToggle = screen.getByTestId('quick-collab-orphan-toggle-same');
    expect(orphanToggle.textContent).toContain('2');
    fireEvent.click(orphanToggle);
    const skewRow = screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_3x8cb');
    expect(skewRow.textContent).toContain('Sub');
    expect(skewRow.textContent).not.toContain('Main');
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_direct_share')).toBeTruthy();

    // Collapse back, then search for DeployBot AND full display name Host:Ops:DeployBot -> parent stays visible and auto-expands
    fireEvent.click(screen.getByTestId('quick-collab-expand-srv-host-deck_ops_brain'));
    fireEvent.click(orphanToggle);
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_ops_child')).toBeNull();
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: 'DeployBot' } });
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_ops_brain')).toBeTruthy();
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_ops_child')).toBeTruthy();
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_3x8cb')).toBeNull();

    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: 'Host:Ops:DeployBot' } });
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_ops_brain')).toBeTruthy();
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_ops_child')).toBeTruthy();

    // Legacy version-skew sub whose sessionKey (deck_sub_3x8cb) does NOT contain 'Ag15' and subLabel is null
    // MUST still be searchable by 'Ag15', 'Host:Ag15', and 'Legacy'
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: 'Ag15' } });
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_3x8cb')).toBeTruthy();
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: 'Host:Ag15' } });
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_3x8cb')).toBeTruthy();
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: 'Legacy' } });
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_3x8cb')).toBeTruthy();

    // Clear search and check remoteServers tab defaults to collapsed parented + orphan subs
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('quick-collab-tab-remoteServers'));
    expect(screen.getByTestId('quick-collab-candidate-srv-2-deck_web_brain')).toBeTruthy();
    expect(screen.queryByTestId('quick-collab-candidate-srv-2-deck_sub_web_qa')).toBeNull();
    expect(screen.queryByTestId('quick-collab-candidate-srv-2-deck_sub_web_ag2')).toBeNull();
    expect(screen.queryByTestId('quick-collab-candidate-srv-2-deck_sub_rem_orphan')).toBeNull();
    expect(screen.queryByTestId('quick-collab-candidate-srv-2-deck_sub_rem_other')).toBeNull();

    // Searching remote server name ONLY ('Remote') keeps parent & orphan groups collapsed by default
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: 'Remote' } });
    expect(screen.getByTestId('quick-collab-candidate-srv-2-deck_web_brain')).toBeTruthy();
    expect(screen.queryByTestId('quick-collab-candidate-srv-2-deck_sub_web_qa')).toBeNull();
    expect(screen.queryByTestId('quick-collab-candidate-srv-2-deck_sub_web_ag2')).toBeNull();
    expect(screen.queryByTestId('quick-collab-candidate-srv-2-deck_sub_rem_orphan')).toBeNull();
    expect(screen.queryByTestId('quick-collab-candidate-srv-2-deck_sub_rem_other')).toBeNull();

    // Full remote display name search ('Remote:Web:QAWorker') auto-expands parent and displays QAWorker
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: 'Remote:Web:QAWorker' } });
    expect(screen.getByTestId('quick-collab-candidate-srv-2-deck_web_brain')).toBeTruthy();
    expect(screen.getByTestId('quick-collab-candidate-srv-2-deck_sub_web_qa')).toBeTruthy();
    expect(screen.queryByTestId('quick-collab-candidate-srv-2-deck_sub_web_ag2')).toBeNull();

    // Searching '2' matches BOTH serverId ('srv-2') AND sub names ('Ag2' / 'OrphanAg2'):
    // MUST auto-expand matching parent & orphan groups and prioritize showing ONLY matching subs
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: '2' } });
    expect(screen.getByTestId('quick-collab-candidate-srv-2-deck_web_brain')).toBeTruthy();
    expect(screen.getByTestId('quick-collab-candidate-srv-2-deck_sub_web_ag2')).toBeTruthy();
    expect(screen.queryByTestId('quick-collab-candidate-srv-2-deck_sub_web_qa')).toBeNull();
    const remOrphan = screen.getByTestId('quick-collab-candidate-srv-2-deck_sub_rem_orphan');
    expect(remOrphan.textContent).toContain('Sub');
    expect(remOrphan.textContent).not.toContain('Main');
    expect(screen.queryByTestId('quick-collab-candidate-srv-2-deck_sub_rem_other')).toBeNull();
  });

  it('QuickCollabAgentsModal formats raw deck_<project>_brain in auto-generated aliases, candidates, placeholders, titles, subtitles, and Identity modal while preserving custom aliases and canonical jump keys', async () => {
    const rawMainDefault = buildQuickCollabDefaultName({
      serverName: 'remote',
      serverId: 'srv-remote',
      sessionLabel: 'deck_cd_brain',
      projectName: 'MyProject',
      sessionKey: 'deck_cd_brain',
      targetKind: 'main',
    });
    const rawSubDefault = buildQuickCollabDefaultName({
      serverName: 'remote',
      serverId: 'srv-remote',
      sessionLabel: 'deck_cd_brain',
      projectName: 'MyProject',
      sessionKey: 'deck_cd_brain',
      subLabel: 'Ag3',
      targetKind: 'sub',
    });
    const longRawLabel = 'deck_very_long_project_name_that_forces_alias_truncation_limit_brain';
    const rawTruncatedDefault = buildQuickCollabDefaultName({
      serverName: 'remote',
      serverId: 'srv-remote',
      sessionLabel: longRawLabel,
      projectName: 'ShortProj',
      sessionKey: longRawLabel,
      targetKind: 'main',
    });
    // Confirm the real helper still emits raw main keys (proving this test catches the exact P0 class).
    expect(rawMainDefault).toBe('remote:deck_cd_brain');
    expect(rawSubDefault).toBe('remote:deck_cd_brain:Ag3');
    expect(rawTruncatedDefault.length).toBe(64);
    expect(rawTruncatedDefault.startsWith('remote:deck_very_long_')).toBe(true);

    const rawCandMainDefault = buildQuickCollabDefaultName({
      serverName: 'remote',
      serverId: 'srv-remote',
      sessionLabel: 'deck_ops_brain',
      projectName: 'OpsProject',
      sessionKey: 'deck_ops_brain',
      targetKind: 'main',
    });
    const rawCandSubDefault = buildQuickCollabDefaultName({
      serverName: 'remote',
      serverId: 'srv-remote',
      sessionLabel: 'deck_ops_brain',
      projectName: 'OpsProject',
      sessionKey: 'deck_ops_brain',
      subLabel: 'OpsWorker',
      targetKind: 'sub',
    });
    expect(rawCandMainDefault).toBe('remote:deck_ops_brain');
    expect(rawCandSubDefault).toBe('remote:deck_ops_brain:OpsWorker');

    const candidates: QuickCollabCandidatesResponse = {
      currentSubs: [],
      sameServer: [],
      remoteServers: [{
        serverId: 'srv-remote',
        serverName: 'remote',
        online: true,
        sessions: [
          {
            serverId: 'srv-remote',
            serverName: 'remote',
            online: true,
            sessionKey: 'deck_ops_brain',
            sessionId: 'ops1',
            kind: 'main',
            sessionLabel: 'deck_ops_brain',
            projectName: 'OpsProject',
            subLabel: null,
            parentSession: null,
            state: 'idle',
            agentType: 'claude-code',
            defaultName: rawCandMainDefault,
            alreadyAdded: false,
          },
          {
            serverId: 'srv-remote',
            serverName: 'remote',
            online: true,
            sessionKey: 'deck_sub_ops_worker',
            sessionId: 'opsw',
            kind: 'sub',
            sessionLabel: 'deck_ops_brain',
            projectName: 'OpsProject',
            subLabel: 'OpsWorker',
            parentSession: 'deck_ops_brain',
            state: 'idle',
            agentType: 'codex-sdk',
            defaultName: rawCandSubDefault,
            alreadyAdded: false,
          },
        ],
      }],
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(candidates), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })));

    const autoMain = makeAgent({
      id: 'qca_auto_main',
      targetServerId: 'srv-remote',
      targetSessionKey: 'deck_cd_brain',
      targetKind: 'main',
      serverName: 'remote',
      sessionLabel: 'deck_cd_brain',
      projectName: 'MyProject',
      subLabel: null,
      parentSession: null,
      customAlias: null,
      defaultName: rawMainDefault,
      effectiveAlias: rawMainDefault,
    });
    const autoSub = makeAgent({
      id: 'qca_auto_sub',
      targetServerId: 'srv-remote',
      targetSessionKey: 'deck_sub_ag3',
      targetKind: 'sub',
      serverName: 'remote',
      sessionLabel: 'deck_cd_brain',
      projectName: 'MyProject',
      subLabel: 'Ag3',
      parentSession: 'deck_cd_brain',
      customAlias: null,
      defaultName: rawSubDefault,
      effectiveAlias: rawSubDefault,
    });
    const explicitCustom = makeAgent({
      id: 'qca_custom',
      targetServerId: 'srv-remote',
      targetSessionKey: 'deck_cd_brain',
      targetKind: 'main',
      serverName: 'remote',
      sessionLabel: 'deck_cd_brain',
      projectName: 'MyProject',
      customAlias: 'CustomBot',
      defaultName: rawMainDefault,
      effectiveAlias: 'CustomBot',
    });
    const autoTruncated = makeAgent({
      id: 'qca_trunc',
      targetServerId: 'srv-remote',
      targetSessionKey: longRawLabel,
      targetKind: 'main',
      serverName: 'remote',
      sessionLabel: longRawLabel,
      projectName: 'ShortProj',
      customAlias: null,
      defaultName: rawTruncatedDefault,
      effectiveAlias: rawTruncatedDefault,
    });

    const onJump = vi.fn();
    render(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        agents={[autoMain, autoSub, explicitCustom, autoTruncated]}
        onClose={vi.fn()}
        onAdd={vi.fn(async () => null)}
        onUpdate={vi.fn(async () => null)}
        onRemove={vi.fn(async () => true)}
        onJump={onJump}
      />,
    );

    // Pinned list visible text never leaks raw main session IDs for auto aliases.
    const pinnedList = screen.getByTestId('quick-collab-pinned-list');
    expect(pinnedList.textContent).toContain('@remote:MyProject');
    expect(pinnedList.textContent).toContain('@remote:MyProject:Ag3');
    expect(pinnedList.textContent).toContain('@CustomBot');
    expect(pinnedList.textContent).toContain('@remote:ShortProj');
    expect(pinnedList.textContent).not.toContain('deck_cd_brain');
    expect(pinnedList.textContent).not.toContain('deck_very_long_');

    // Jump & identity button titles use human-readable alias; jump still sends canonical sessionKey.
    const mainRow = screen.getByTestId('quick-collab-pinned-qca_auto_main');
    const mainJump = mainRow.querySelector('.quick-collab-pinned-jump') as HTMLButtonElement;
    expect(mainJump.title).toBe('Open @remote:MyProject');
    expect((screen.getByTestId('quick-collab-identity-btn-qca_auto_main') as HTMLButtonElement).title).toBe(
      'Edit session identity for @remote:MyProject',
    );
    fireEvent.click(mainJump);
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'srv-remote',
      sessionName: 'deck_cd_brain',
    }));

    const subRow = screen.getByTestId('quick-collab-pinned-qca_auto_sub');
    const subJump = subRow.querySelector('.quick-collab-pinned-jump') as HTMLButtonElement;
    expect(subJump.title).toBe('Open @remote:MyProject:Ag3');
    expect((screen.getByTestId('quick-collab-identity-btn-qca_auto_sub') as HTMLButtonElement).title).toBe(
      'Edit session identity for @remote:MyProject:Ag3',
    );
    fireEvent.click(subJump);
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'srv-remote',
      sessionName: 'deck_sub_ag3',
    }));

    // Inline rename placeholder shows formatted default name (no raw deck_cd_brain).
    fireEvent.click(screen.getByTestId('quick-collab-rename-btn-qca_custom'));
    const renameInput = screen.getByTestId('quick-collab-rename-input-qca_custom') as HTMLInputElement;
    expect(renameInput.value).toBe('CustomBot');
    expect(renameInput.placeholder).toBe('remote:MyProject');

    // Identity sub-modal aria-label, title, and subtitle use formatted alias & project name.
    fireEvent.click(screen.getByTestId('quick-collab-identity-btn-qca_auto_main'));
    const idModal = screen.getByTestId('quick-collab-identity-modal');
    expect(idModal.getAttribute('aria-label')).toBe('Session Identity · @remote:MyProject');
    expect(idModal.textContent).toContain('Session Identity · @remote:MyProject');
    expect(idModal.textContent).toContain('remote · MyProject');
    expect(idModal.textContent).not.toContain('deck_cd_brain');
    fireEvent.keyDown(document, { key: 'Escape' });

    // Candidates (main + expanded sub) visible text and alias placeholders use formatted names;
    // search still matches both formatted 'OpsProject' and raw 'deck_ops_brain'.
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-remoteServers').textContent).toContain('(1)');
    });
    fireEvent.click(screen.getByTestId('quick-collab-show-subs-toggle'));
    fireEvent.click(screen.getByTestId('quick-collab-tab-remoteServers'));
    const mainCand = screen.getByTestId('quick-collab-candidate-srv-remote-deck_ops_brain');
    expect(mainCand.textContent).toContain('remote:OpsProject');
    expect(mainCand.textContent).not.toContain('deck_ops_brain');
    expect((mainCand.querySelector('.quick-collab-alias-input') as HTMLInputElement).placeholder).toBe('remote:OpsProject');

    fireEvent.click(screen.getByTestId('quick-collab-expand-srv-remote-deck_ops_brain'));
    const subCand = screen.getByTestId('quick-collab-candidate-srv-remote-deck_sub_ops_worker');
    expect(subCand.textContent).toContain('remote:OpsProject:OpsWorker');
    expect(subCand.textContent).not.toContain('deck_ops_brain');
    expect((subCand.querySelector('.quick-collab-alias-input') as HTMLInputElement).placeholder).toBe('remote:OpsProject:OpsWorker');

    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: 'remote:OpsProject:OpsWorker' } });
    expect(screen.getByTestId('quick-collab-candidate-srv-remote-deck_sub_ops_worker')).toBeTruthy();
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: 'deck_ops_brain' } });
    expect(screen.getByTestId('quick-collab-candidate-srv-remote-deck_ops_brain')).toBeTruthy();
  });

  it('hides sub-only remote servers when unchecked, preserves pinned sub-sessions, falls back from currentSubs on uncheck, and resets on reopen', async () => {
    const pinnedSub = makeAgent({
      id: 'qca_pinned_sub',
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_sub_pinned',
      targetKind: 'sub',
      parentSession: 'deck_app_brain',
      subLabel: 'PinnedWorker',
      effectiveAlias: 'PinnedWorker',
      customAlias: 'PinnedWorker',
    });
    const candidates: QuickCollabCandidatesResponse = {
      currentSubs: [
        {
          serverId: 'srv-host',
          serverName: 'Host',
          sessionKey: 'deck_sub_cur',
          kind: 'sub',
          parentSession: 'deck_app_brain',
          subLabel: 'CurSub',
          online: true,
          alreadyAdded: false,
          defaultName: 'Host:App:CurSub',
        },
      ],
      sameServer: [
        {
          serverId: 'srv-host',
          serverName: 'Host',
          sessionKey: 'deck_ops_brain',
          kind: 'main',
          projectName: 'Ops',
          online: true,
          alreadyAdded: false,
          defaultName: 'Host:Ops',
        },
      ],
      remoteServers: [
        {
          serverId: 'srv-main',
          serverName: 'MainRemote',
          online: true,
          sessions: [
            {
              serverId: 'srv-main',
              serverName: 'MainRemote',
              sessionKey: 'deck_api_brain',
              kind: 'main',
              projectName: 'Api',
              online: true,
              alreadyAdded: false,
              defaultName: 'MainRemote:Api',
            },
          ],
        },
        {
          serverId: 'srv-sub-only',
          serverName: 'SubOnlyRemote',
          online: true,
          sessions: [
            {
              serverId: 'srv-sub-only',
              serverName: 'SubOnlyRemote',
              sessionKey: 'deck_sub_orphan',
              kind: 'sub',
              subLabel: 'OrphanSub',
              online: true,
              alreadyAdded: false,
              defaultName: 'SubOnlyRemote:OrphanSub',
            },
          ],
        },
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/quick-collab/candidates')) {
        return new Response(JSON.stringify(candidates), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    }));

    const { rerender } = render(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        agents={[pinnedSub]}
        onClose={vi.fn()}
        onAdd={vi.fn(async () => null)}
        onUpdate={vi.fn(async () => null)}
        onRemove={vi.fn(async () => true)}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer').getAttribute('aria-selected')).toBe('true');
      expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_ops_brain')).toBeTruthy();
    });

    // Main-first defaults to sameServer; currentSubs tab stays visible & collapsed without checking external toggle
    expect((screen.getByTestId('quick-collab-show-subs-toggle') as HTMLInputElement).checked).toBe(false);
    expect(screen.getByTestId('quick-collab-tab-currentSubs').textContent).toContain('(1)');

    // Pinned sub-session stays visible even when showSubSessions is false
    expect(screen.getByTestId('quick-collab-pinned-qca_pinned_sub')).toBeTruthy();
    // Sub-only remote server is excluded from count and list while unchecked
    expect(screen.getByTestId('quick-collab-tab-remoteServers').textContent).toContain('(1)');
    fireEvent.click(screen.getByTestId('quick-collab-tab-remoteServers'));
    expect(screen.getByText('MainRemote')).toBeTruthy();
    expect(screen.queryByText('SubOnlyRemote')).toBeNull();

    // Check showSubSessions -> count becomes 2 and SubOnlyRemote appears
    fireEvent.click(screen.getByTestId('quick-collab-show-subs-toggle'));
    expect(screen.getByTestId('quick-collab-tab-remoteServers').textContent).toContain('(2)');
    expect(screen.getByText('SubOnlyRemote')).toBeTruthy();

    // Switch to currentSubs: collapsed by default, expands on click, stays visible after unchecking external toggle
    fireEvent.click(screen.getByTestId('quick-collab-tab-currentSubs'));
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_cur')).toBeNull();
    fireEvent.click(screen.getByTestId('quick-collab-current-subs-toggle'));
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_cur')).toBeTruthy();
    fireEvent.click(screen.getByTestId('quick-collab-show-subs-toggle'));
    expect(screen.getByTestId('quick-collab-tab-currentSubs').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_cur')).toBeTruthy();

    // Re-check, switch away, close, then reopen -> resets to unchecked, sameServer active, and currentSubs collapsed
    fireEvent.click(screen.getByTestId('quick-collab-show-subs-toggle'));
    fireEvent.click(screen.getByTestId('quick-collab-tab-remoteServers'));
    rerender(
      <QuickCollabAgentsModal
        open={false}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        agents={[pinnedSub]}
        onClose={vi.fn()}
        onAdd={vi.fn(async () => null)}
        onUpdate={vi.fn(async () => null)}
        onRemove={vi.fn(async () => true)}
      />,
    );
    rerender(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        agents={[pinnedSub]}
        onClose={vi.fn()}
        onAdd={vi.fn(async () => null)}
        onUpdate={vi.fn(async () => null)}
        onRemove={vi.fn(async () => true)}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_ops_brain')).toBeTruthy();
    });
    expect((screen.getByTestId('quick-collab-show-subs-toggle') as HTMLInputElement).checked).toBe(false);
    expect(screen.getByTestId('quick-collab-tab-sameServer').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('quick-collab-tab-remoteServers').textContent).toContain('(1)');
    fireEvent.click(screen.getByTestId('quick-collab-tab-currentSubs'));
    expect(screen.getByTestId('quick-collab-current-subs-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_cur')).toBeNull();
  });

  it('defaults to remoteServers when sameServer has no mains, falls back to collapsed currentSubs when both are empty, auto-expands on search, and respects early user tab clicks', async () => {
    // 1. Remote main only -> selects remoteServers
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      currentSubs: [{
        serverId: 'srv-host', serverName: 'Host', sessionKey: 'deck_sub_1', kind: 'sub',
        subLabel: 'SubOne', online: true, alreadyAdded: false, defaultName: 'Host:SubOne',
      }],
      sameServer: [],
      remoteServers: [{
        serverId: 'srv-2', serverName: 'Mini', online: true,
        sessions: [{
          serverId: 'srv-2', serverName: 'Mini', sessionKey: 'deck_api_brain', kind: 'main',
          projectName: 'Api', online: true, alreadyAdded: false, defaultName: 'Mini:Api',
        }],
      }],
    } satisfies QuickCollabCandidatesResponse), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const v1 = render(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        agents={[]}
        onClose={vi.fn()}
        onAdd={vi.fn(async () => null)}
        onUpdate={vi.fn(async () => null)}
        onRemove={vi.fn(async () => true)}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-remoteServers').getAttribute('aria-selected')).toBe('true');
      expect(screen.getByTestId('quick-collab-candidate-srv-2-deck_api_brain')).toBeTruthy();
    });
    v1.unmount();

    // 2. Only currentSubs -> falls back to currentSubs, list starts collapsed, search auto-expands, clearing re-collapses
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      currentSubs: [
        {
          serverId: 'srv-host', serverName: 'Host', sessionKey: 'deck_sub_alpha', kind: 'sub',
          subLabel: 'AlphaSub', online: true, alreadyAdded: false, defaultName: 'Host:AlphaSub',
        },
        {
          serverId: 'srv-host', serverName: 'Host', sessionKey: 'deck_sub_beta', kind: 'sub',
          subLabel: 'BetaSub', online: true, alreadyAdded: false, defaultName: 'Host:BetaSub',
        },
      ],
      sameServer: [],
      remoteServers: [],
    } satisfies QuickCollabCandidatesResponse), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const v2 = render(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        agents={[]}
        onClose={vi.fn()}
        onAdd={vi.fn(async () => null)}
        onUpdate={vi.fn(async () => null)}
        onRemove={vi.fn(async () => true)}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-currentSubs').getAttribute('aria-selected')).toBe('true');
      expect(screen.getByTestId('quick-collab-current-subs-toggle').getAttribute('aria-expanded')).toBe('false');
    });
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_alpha')).toBeNull();
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_beta')).toBeNull();

    // Search auto-expands matching current sub-session
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: 'Alpha' } });
    expect(screen.getByTestId('quick-collab-current-subs-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_sub_alpha')).toBeTruthy();
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_beta')).toBeNull();

    // Clearing search returns to collapsed state
    fireEvent.input(screen.getByTestId('quick-collab-search-input'), { target: { value: '' } });
    expect(screen.getByTestId('quick-collab-current-subs-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('quick-collab-candidate-srv-host-deck_sub_alpha')).toBeNull();
    v2.unmount();

    // 3. Early tab click before candidates resolve must NOT be overridden
    let resolveCand!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((res) => { resolveCand = res; })));
    render(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        agents={[]}
        onClose={vi.fn()}
        onAdd={vi.fn(async () => null)}
        onUpdate={vi.fn(async () => null)}
        onRemove={vi.fn(async () => true)}
      />,
    );
    fireEvent.click(screen.getByTestId('quick-collab-tab-currentSubs'));
    expect(screen.getByTestId('quick-collab-tab-currentSubs').getAttribute('aria-selected')).toBe('true');
    await act(async () => {
      resolveCand(new Response(JSON.stringify({
        currentSubs: [{
          serverId: 'srv-host', serverName: 'Host', sessionKey: 'deck_sub_late', kind: 'sub',
          subLabel: 'LateSub', online: true, alreadyAdded: false, defaultName: 'Host:LateSub',
        }],
        sameServer: [{
          serverId: 'srv-host', serverName: 'Host', sessionKey: 'deck_ops_brain', kind: 'main',
          projectName: 'Ops', online: true, alreadyAdded: false, defaultName: 'Host:Ops',
        }],
        remoteServers: [],
      } satisfies QuickCollabCandidatesResponse), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-current-subs-toggle')).toBeTruthy();
    });
    expect(screen.getByTestId('quick-collab-tab-currentSubs').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('quick-collab-current-subs-toggle').getAttribute('aria-expanded')).toBe('false');
  });

  it('QuickCollabAgentsModal hides raw deck_<project>_brain labels in subtitles, preserves canonical jump keys, and opens session-only Identity modal with cross-server ws isolation', async () => {
    const emptyCandidates: QuickCollabCandidatesResponse = {
      currentSubs: [],
      sameServer: [],
      remoteServers: [],
    };
    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      fetchCalls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
      if (url.includes('/quick-collab/candidates')) {
        return new Response(JSON.stringify(emptyCandidates), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/identity')) {
        if (method === 'PUT') {
          const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
          return new Response(JSON.stringify({
            profile: {
              scope: parsed.scope ?? 'session',
              scopeKey: parsed.scopeKey ?? '',
              content: parsed.content ?? '',
              contentHash: 'h1',
              revision: 2,
              updatedAt: 2000,
              source: 'web',
            },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'DELETE') {
          return new Response(JSON.stringify({ deleted: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          profile: {
            scope: 'session',
            scopeKey: 'srv:key',
            content: 'Existing session identity',
            contentHash: 'h0',
            revision: 1,
            updatedAt: 1000,
            source: 'web',
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    const subWithLabel = makeAgent({
      id: 'qca_sub_label',
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_sub_ag1',
      targetKind: 'sub',
      serverName: 'server',
      sessionLabel: 'MyLabel',
      projectName: 'cd',
      subLabel: 'Ag1',
      parentSession: 'deck_cd_brain',
      effectiveAlias: 'Ag1',
    });
    const subNoLabel = makeAgent({
      id: 'qca_sub_nolabel',
      targetServerId: 'srv-remote',
      targetSessionKey: 'deck_sub_ag2',
      targetKind: 'sub',
      serverName: 'remote',
      sessionLabel: null,
      projectName: 'cd',
      subLabel: 'Ag2',
      parentSession: 'deck_cd_brain',
      effectiveAlias: 'Ag2',
    });
    const subRawFallback = makeAgent({
      id: 'qca_sub_raw',
      targetServerId: 'srv-remote',
      targetSessionKey: 'deck_sub_ag3',
      targetKind: 'sub',
      serverName: 'remote',
      sessionLabel: 'deck_cd_brain',
      projectName: null,
      subLabel: 'Ag3',
      parentSession: 'deck_cd_brain',
      effectiveAlias: 'Ag3',
    });
    const mainRaw = makeAgent({
      id: 'qca_main_raw',
      targetServerId: 'srv-remote',
      targetSessionKey: 'deck_cd_brain',
      targetKind: 'main',
      serverName: 'remote',
      sessionLabel: 'deck_cd_brain',
      projectName: null,
      subLabel: null,
      parentSession: null,
      effectiveAlias: 'CdMain',
    });
    const missingAgent = makeAgent({
      id: 'qca_missing',
      targetServerId: 'srv-remote',
      targetSessionKey: 'deck_sub_gone',
      targetKind: 'sub',
      missing: true,
      effectiveAlias: 'Gone',
    });

    const onJump = vi.fn();
    const onClose = vi.fn();
    const wsSend = vi.fn();
    vi.stubGlobal('RTCPeerConnection', class MockRTCPeerConnection {});
    const ws = {
      connected: true,
      send: wsSend,
      onMessage: vi.fn(() => () => {}),
      getDaemonCapabilitySnapshot: () => ({
        capabilities: [
          DIRECT_FILE_TRANSFER_LEASE_CAPABILITY,
          DIRECT_FILE_TRANSFER_UPLOAD_RECOVERY_CAPABILITY,
          DIRECT_FILE_TRANSFER_PREVIEW_DOWNLOAD_CAPABILITY,
        ],
      }),
    } as never;

    const { rerender } = render(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        ws={ws}
        agents={[subWithLabel, subNoLabel, subRawFallback, mainRaw, missingAgent]}
        onClose={onClose}
        onAdd={vi.fn(async () => null)}
        onUpdate={vi.fn(async () => null)}
        onRemove={vi.fn(async () => true)}
        onJump={onJump}
      />,
    );

    // Header renders cross-project / cross-server title
    const modal = screen.getByTestId('quick-collab-modal');
    expect(modal.textContent).toContain('Quick-Collab Agents (Cross-Project, Cross-Server)');

    // Subtitles never leak raw deck_cd_brain
    expect(screen.getByTestId('quick-collab-pinned-qca_sub_label').textContent).toContain('server · MyLabel · Ag1');
    expect(screen.getByTestId('quick-collab-pinned-qca_sub_nolabel').textContent).toContain('remote · cd · Ag2');
    expect(screen.getByTestId('quick-collab-pinned-qca_sub_raw').textContent).toContain('remote · cd · Ag3');
    expect(screen.getByTestId('quick-collab-pinned-qca_main_raw').textContent).toContain('remote · cd');
    expect(screen.getByTestId('quick-collab-pinned-list').textContent).not.toContain('deck_cd_brain');

    // Clicking jump still preserves canonical targetSessionKey
    const mainJump = screen.getByTestId('quick-collab-pinned-qca_main_raw').querySelector('.quick-collab-pinned-jump')!;
    fireEvent.click(mainJump);
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'srv-remote',
      sessionName: 'deck_cd_brain',
    }));

    // Missing peer disables Identity button
    const missingBtn = screen.getByTestId('quick-collab-identity-btn-qca_missing') as HTMLButtonElement;
    expect(missingBtn.disabled).toBe(true);

    // Open Identity sub-modal for CROSS-SERVER peer: must NOT touch host ws
    fetchCalls.length = 0;
    wsSend.mockClear();
    fireEvent.click(screen.getByTestId('quick-collab-identity-btn-qca_sub_nolabel'));
    const idModal = screen.getByTestId('quick-collab-identity-modal');
    expect(idModal.querySelector('[role="tablist"]')).toBeNull();
    expect(idModal.textContent).toContain('remote · cd · Ag2');

    await waitFor(() => {
      const identityGets = fetchCalls.filter((c) => c.url.includes('/identity') && c.method === 'GET');
      expect(identityGets).toHaveLength(1);
      expect(identityGets[0]!.url).toContain('/api/server/srv-remote/sessions/deck_sub_ag2/identity?scope=session');
    });
    expect(fetchCalls.some((c) => /scope=(user|project|pair)/.test(c.url))).toBe(false);
    expect(wsSend).not.toHaveBeenCalled();

    // Parent re-render with updated agents array must NOT re-fetch scope=session
    rerender(
      <QuickCollabAgentsModal
        open={true}
        hostServerId="srv-host"
        hostSessionKey="deck_app_brain"
        ws={ws}
        agents={[subWithLabel, { ...subNoLabel, online: false }, subRawFallback, mainRaw, missingAgent]}
        onClose={onClose}
        onAdd={vi.fn(async () => null)}
        onUpdate={vi.fn(async () => null)}
        onRemove={vi.fn(async () => true)}
        onJump={onJump}
      />,
    );
    await waitFor(() => {
      const textarea = idModal.querySelector('textarea') as HTMLTextAreaElement;
      expect(textarea.value).toBe('Existing session identity');
    });
    expect(fetchCalls.filter((c) => c.url.includes('/identity') && c.method === 'GET')).toHaveLength(1);

    // Save on cross-server peer uses PUT to targetServerId and does NOT send refresh on host ws
    const textarea = idModal.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'Updated remote rule' } });
    fireEvent.click(screen.getByText('Apply identity'));
    await waitFor(() => {
      const putCall = fetchCalls.find((c) => c.method === 'PUT' && c.url.includes('/api/server/srv-remote/sessions/deck_sub_ag2/identity'));
      expect(putCall).toBeTruthy();
      expect(JSON.parse(putCall!.body!)).toMatchObject({ scope: 'session', content: 'Updated remote rule' });
    });
    expect(wsSend).not.toHaveBeenCalled();

    // Clear on cross-server peer uses DELETE to targetServerId and does NOT touch host ws
    fireEvent.click(screen.getByText('Clear identity'));
    fireEvent.click(screen.getByText('Apply identity'));
    await waitFor(() => {
      expect(fetchCalls.some((c) => c.method === 'DELETE' && c.url.includes('/api/server/srv-remote/sessions/deck_sub_ag2/identity?scope=session'))).toBe(true);
    });
    expect(wsSend).not.toHaveBeenCalled();

    // Escape closes ONLY the identity sub-modal, leaving quick-collab-modal open
    onClose.mockClear();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('quick-collab-identity-modal')).toBeNull();
    expect(screen.getByTestId('quick-collab-modal')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    // Open Identity sub-modal for SAME-SERVER peer: passes host ws (direct resolve sent on host ws)
    wsSend.mockClear();
    fireEvent.click(screen.getByTestId('quick-collab-identity-btn-qca_sub_label'));
    await waitFor(() => {
      expect(wsSend).toHaveBeenCalledWith(expect.objectContaining({
        type: SESSION_IDENTITY_WS.RESOLVE_QUERY,
        scope: 'session',
        sessionName: 'deck_sub_ag1',
      }));
    });

    // Escape twice closes sub-modal first, then outer modal
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('quick-collab-identity-modal')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
