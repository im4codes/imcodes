/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  QUICK_COLLAB_SEND_FIELD,
  QUICK_COLLAB_TIMELINE_EVENTS,
  QUICK_COLLAB_WS_MSG,
  buildQuickCollabAllComposerReference,
  buildQuickCollabComposerReference,
  type QuickCollabAgentDto,
  type QuickCollabCandidatesResponse,
} from '@shared/quick-collab-agents.js';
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

    await waitFor(() => expect(screen.getByTestId('quick-collab-add-srv-host-deck_sub_w1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('quick-collab-add-srv-host-deck_sub_w1'));
    expect(onAdd).toHaveBeenCalledWith({
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_sub_w1',
    });

    // Switch to sameServer & remoteServers tabs
    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
    await waitFor(() => expect(screen.getByTestId('quick-collab-candidate-srv-host-deck_ops_brain')).toBeTruthy());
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

    // tab_same_server counts ONLY main sessions (1), NOT collapsed/orphan/version-skew subs
    await waitFor(() => {
      expect(screen.getByTestId('quick-collab-tab-sameServer').textContent).toContain('(1)');
    });

    // Switch to sameServer: ONLY main row visible by default; ALL subs collapsed
    fireEvent.click(screen.getByTestId('quick-collab-tab-sameServer'));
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
});
