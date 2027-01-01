/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_KINDS,
  type OrgUnitBinding,
  type OrgUnitRecord,
} from '@shared/org-units.js';
import { HIDDEN_PROMPT_DIRECTIVES_START } from '@shared/hidden-prompt-directives.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

vi.mock('../src/hooks/useNonDeveloperMode.js', () => ({
  useNonDeveloperMode: () => ({ enabled: false, setEnabled: vi.fn() }),
}));

vi.mock('../src/components/file-browser-lazy.js', () => ({
  FileBrowser: () => null,
}));

import {
  __resetOpcOnboardingGateForTests,
  buildOpcChairmanOnboardingPrompt,
  CHAT_STARTER_ACCOUNT_STORAGE_KEY,
  isAccountOnboardingDone,
  markAccountOnboardingDone,
  resolveChatStarterMode,
} from '../src/components/opc/opc-onboarding-gate.js';
import { ChatEmptyStarter } from '../src/components/ChatEmptyStarter.js';
import { ChatView } from '../src/components/ChatView.js';
import {
  __resetOrgUnitsStoreForTests,
  applyOrgUnitsSnapshot,
} from '../src/stores/org-units-store.js';
import { __resetChatStarterSkippedForTests, markChatStarterSkipped } from '../src/components/chat-starter-prompts.js';

function makeUnit(
  id: string,
  parentId: string | null,
  name: string,
  serverId: string | null,
  sessionKey: string | null,
): OrgUnitRecord {
  return {
    id,
    userId: 'u1',
    parentId,
    kind: parentId === null ? ORG_UNIT_KINDS.GROUP : ORG_UNIT_KINDS.DEPARTMENT,
    name,
    icon: null,
    sortOrder: 0,
    headServerId: serverId,
    headSessionKey: sessionKey,
    identityContent: '',
    identityHash: '',
    identityRevision: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe('OPC 2.0 onboarding gate & Chairman-only initialization', () => {
  const rootUnit = makeUnit('u_hq', null, '董事长办公室', 'srv-1', 'deck_hq_brain');
  const salesUnit = makeUnit('u_sales', 'u_hq', '业务拓展与客户部', 'srv-1', 'deck_sales_brain');
  const opsUnit = makeUnit('u_ops', 'u_hq', '行政运营与财务助手部', null, null);
  const rootProjectBinding: OrgUnitBinding = {
    id: 'b_hq_proj',
    userId: 'u1',
    targetType: ORG_UNIT_BINDING_TARGET_TYPES.PROJECT,
    targetKey: 'hq-proj',
    unitId: 'u_hq',
    createdAt: 1000,
  };
  const opsProjectBinding: OrgUnitBinding = {
    id: 'b_ops',
    userId: 'u1',
    targetType: ORG_UNIT_BINDING_TARGET_TYPES.PROJECT,
    targetKey: 'ops-proj',
    unitId: 'u_ops',
    createdAt: 1000,
  };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    __resetOpcOnboardingGateForTests();
    __resetOrgUnitsStoreForTests();
    __resetChatStarterSkippedForTests();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('suppresses onboarding on load errors, cold cache, empty accountKey, subordinate depts, and same-project non-head sessions', () => {
    const units = [rootUnit, salesUnit, opsUnit];
    const bindings = [rootProjectBinding, opsProjectBinding];

    // Load error with loaded=true & units=[] MUST suppress (never flash generic wizard!)
    expect(resolveChatStarterMode({
      accountKey: 'acc_1',
      serverId: 'srv-1',
      sessionId: 'deck_sales_brain',
      hasActiveServerContext: true,
      orgUnitsLoaded: true,
      orgUnitsLoading: false,
      orgUnitsError: 'network_error',
      units: [],
      bindings: [],
    }).mode).toBe('suppress');

    // Recovering to confirmed empty snapshot -> generic
    expect(resolveChatStarterMode({
      accountKey: 'acc_1',
      serverId: 'srv-1',
      sessionId: 'deck_sales_brain',
      hasActiveServerContext: true,
      orgUnitsLoaded: true,
      orgUnitsLoading: false,
      orgUnitsError: null,
      units: [],
      bindings: [],
    }).mode).toBe('generic');

    // Empty accountKey -> suppress
    expect(resolveChatStarterMode({
      accountKey: '',
      serverId: 'srv-1',
      sessionId: 'deck_hq_brain',
      hasActiveServerContext: true,
      orgUnitsLoaded: true,
      orgUnitsLoading: false,
      orgUnitsError: null,
      units: [],
      bindings: [],
    }).mode).toBe('suppress');

    // Different session sharing root's project binding while root already has headSessionKey -> MUST NOT trigger opc_chairman!
    expect(resolveChatStarterMode({
      accountKey: 'acc_1',
      serverId: 'srv-1',
      sessionId: 'deck_other_hq_project_brain',
      projectKey: 'hq-proj',
      hasActiveServerContext: true,
      orgUnitsLoaded: true,
      orgUnitsLoading: false,
      orgUnitsError: null,
      units,
      bindings,
    }).mode).toBe('suppress');

    // Subordinate dept matched by headServerId + headSessionKey
    expect(resolveChatStarterMode({
      accountKey: 'acc_1',
      serverId: 'srv-1',
      sessionId: 'deck_sales_brain',
      hasActiveServerContext: true,
      orgUnitsLoaded: true,
      orgUnitsLoading: false,
      orgUnitsError: null,
      units,
      bindings,
    }).mode).toBe('suppress');

    // Subordinate dept matched by project binding
    expect(resolveChatStarterMode({
      accountKey: 'acc_1',
      serverId: 'srv-2',
      sessionId: 'deck_ops_brain',
      projectKey: 'ops-proj',
      hasActiveServerContext: true,
      orgUnitsLoaded: true,
      orgUnitsLoading: false,
      orgUnitsError: null,
      units,
      bindings,
    }).mode).toBe('suppress');

    // Root Chairman's Office exact match -> opc_chairman until done
    expect(resolveChatStarterMode({
      accountKey: 'acc_1',
      serverId: 'srv-1',
      sessionId: 'deck_hq_brain',
      hasActiveServerContext: true,
      orgUnitsLoaded: true,
      orgUnitsLoading: false,
      orgUnitsError: null,
      units,
      bindings,
    }).mode).toBe('opc_chairman');
  });

  it('isolates account A -> B -> A switching without clearing storage even with identical serverId/sessionId and legacy pane keys', () => {
    // Seed empty org-unit snapshots for both Account A and Account B (primary vs relay scope).
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1, units: [], bindings: [] });
    applyOrgUnitsSnapshot(
      { version: 1, updatedAt: 1, units: [], bindings: [] },
      { relayOrigin: 'https://relay-b.example' },
    );

    // Pre-seed a legacy per-pane skip key that must NOT suppress Account B.
    markChatStarterSkipped('srv-1\0deck_shared_brain');

    const onStarter = vi.fn();
    // Account A sees generic starter and skips it
    const viewA = render(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv-1"
        sessionId="deck_shared_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(viewA.getByTestId('chat-empty-starter')).toBeTruthy();
    act(() => {
      fireEvent.click(viewA.getByTestId('chat-starter-skip'));
    });
    expect(viewA.queryByTestId('chat-empty-starter')).toBeNull();
    viewA.unmount();

    // Switch to Account B (same serverId & sessionId, NO storage cleared!) -> MUST STILL show starter!
    const viewB = render(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv-1"
        externalRelayOrigin="https://relay-b.example"
        sessionId="deck_shared_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(viewB.getByTestId('chat-empty-starter')).toBeTruthy();
    viewB.unmount();

    // Switch back to Account A -> MUST remain suppressed!
    const viewA2 = render(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv-1"
        sessionId="deck_shared_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(viewA2.queryByTestId('chat-empty-starter')).toBeNull();
    viewA2.unmount();

    expect(isAccountOnboardingDone('acc_test_isolated', 'generic')).toBe(false);
    markAccountOnboardingDone('acc_test_isolated', 'generic');
    expect(JSON.parse(localStorage.getItem(CHAT_STARTER_ACCOUNT_STORAGE_KEY) ?? '{}')).toHaveProperty('acc_test_isolated');
  });

  it('renders streamlined 1-step Chairman card and wraps identity directive in hidden markers', () => {
    const onSelect = vi.fn();
    const onSkip = vi.fn();
    const { getByTestId, queryByTestId } = render(
      <ChatEmptyStarter
        mode="opc_chairman"
        chairmanName="董事长办公室"
        nonDeveloperMode={false}
        onSelectPrompt={onSelect}
        onSkip={onSkip}
      />,
    );
    expect(getByTestId('opc-chairman-starter').className).toContain('opc-chairman-starter-card');
    expect(queryByTestId('chat-empty-starter')).toBeNull();
    fireEvent.input(getByTestId('opc-chairman-custom-input'), { target: { value: 'Call me Chairman' } });
    fireEvent.click(getByTestId('chat-starter-submit'));
    expect(onSelect).toHaveBeenCalledTimes(1);
    const sent = onSelect.mock.calls[0]![0] as string;
    expect(sent).toContain('Call me Chairman');
    expect(sent).toContain(HIDDEN_PROMPT_DIRECTIVES_START);
    expect(sent).toContain('chat_starter.opc_chairman.prompt_identity_rule');

    fireEvent.click(getByTestId('chat-starter-skip'));
    expect(onSkip).toHaveBeenCalledTimes(1);

    expect(buildOpcChairmanOnboardingPrompt({
      reportStyle: null,
      approvalHabit: null,
      customText: '   ',
      t: (k) => k,
    })).toBe('');
  });

  it('ChatView suppresses subordinate department chats and shows Chairman card once per account', () => {
    applyOrgUnitsSnapshot(
      { version: 1, updatedAt: 1000, units: [rootUnit, salesUnit], bindings: [] },
    );
    const onStarter = vi.fn();

    // Subordinate department empty chat -> NO starter card!
    const deptView = render(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv-1"
        sessionId="deck_sales_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(deptView.queryByTestId('chat-empty-starter')).toBeNull();
    expect(deptView.queryByTestId('opc-chairman-starter')).toBeNull();
    deptView.unmount();

    // Chairman's Office empty chat -> shows opc-chairman-starter once.
    const hqView = render(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv-1"
        sessionId="deck_hq_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(hqView.getByTestId('opc-chairman-starter')).toBeTruthy();
    expect(hqView.queryByTestId('chat-empty-starter')).toBeNull();
    act(() => {
      fireEvent.click(hqView.getByTestId('chat-starter-skip'));
    });
    expect(hqView.queryByTestId('opc-chairman-starter')).toBeNull();
    hqView.unmount();

    // Remounting Chairman's Office stays suppressed!
    const hqRemount = render(
      <ChatView
        events={[]}
        loading={false}
        serverId="srv-1"
        sessionId="deck_hq_brain"
        onStarterPrompt={onStarter}
      />,
    );
    expect(hqRemount.queryByTestId('opc-chairman-starter')).toBeNull();
    expect(hqRemount.queryByTestId('chat-empty-starter')).toBeNull();
  });
});
