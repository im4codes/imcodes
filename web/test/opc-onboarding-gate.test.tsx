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
import { __resetChatStarterSkippedForTests } from '../src/components/chat-starter-prompts.js';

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
  const projectBinding: OrgUnitBinding = {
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

  it('suppresses generic onboarding for subordinate departments, non-org sessions in OPC, and cold-loading snapshots', () => {
    const units = [rootUnit, salesUnit, opsUnit];
    const bindings = [projectBinding];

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

    // Unbound ordinary session when OPC group exists
    expect(resolveChatStarterMode({
      accountKey: 'acc_1',
      serverId: 'srv-1',
      sessionId: 'deck_other_brain',
      hasActiveServerContext: true,
      orgUnitsLoaded: true,
      orgUnitsLoading: false,
      orgUnitsError: null,
      units,
      bindings,
    }).mode).toBe('suppress');

    // Cold cache / still loading on active server -> suppress to prevent flash
    expect(resolveChatStarterMode({
      accountKey: 'acc_1',
      serverId: 'srv-1',
      sessionId: 'deck_sales_brain',
      hasActiveServerContext: true,
      orgUnitsLoaded: false,
      orgUnitsLoading: true,
      orgUnitsError: null,
      units: [],
      bindings: [],
    }).mode).toBe('suppress');

    expect(resolveChatStarterMode({
      accountKey: 'acc_1',
      serverId: 'srv-1',
      sessionId: 'deck_sales_brain',
      hasActiveServerContext: true,
      orgUnitsLoaded: false,
      orgUnitsLoading: false,
      orgUnitsError: null,
      units: [],
      bindings: [],
    }).mode).toBe('suppress');

    // Root Chairman's Office -> opc_chairman until done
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

    // After marking opc_chairman done for acc_1, Chairman's Office is suppressed for acc_1 only
    markAccountOnboardingDone('acc_1', 'opc_chairman');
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
    }).mode).toBe('suppress');
    expect(resolveChatStarterMode({
      accountKey: 'acc_2',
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

  it('persists generic onboarding completion at account level and isolates across accounts', () => {
    expect(resolveChatStarterMode({
      accountKey: 'acc_a',
      serverId: 'srv-1',
      sessionId: 'deck_s1_brain',
      hasActiveServerContext: true,
      orgUnitsLoaded: true,
      orgUnitsLoading: false,
      orgUnitsError: null,
      units: [],
      bindings: [],
    }).mode).toBe('generic');

    markAccountOnboardingDone('acc_a', 'generic');
    expect(isAccountOnboardingDone('acc_a', 'generic')).toBe(true);
    expect(isAccountOnboardingDone('acc_b', 'generic')).toBe(false);
    expect(JSON.parse(localStorage.getItem(CHAT_STARTER_ACCOUNT_STORAGE_KEY) ?? '{}')).toEqual({
      acc_a: { generic: true },
    });

    // Another session on another server for acc_a is suppressed!
    expect(resolveChatStarterMode({
      accountKey: 'acc_a',
      serverId: 'srv-2',
      sessionId: 'deck_s2_brain',
      hasActiveServerContext: true,
      orgUnitsLoaded: true,
      orgUnitsLoading: false,
      orgUnitsError: null,
      units: [],
      bindings: [],
    }).mode).toBe('suppress');

    // Account B still sees generic onboarding.
    expect(resolveChatStarterMode({
      accountKey: 'acc_b',
      serverId: 'srv-1',
      sessionId: 'deck_s1_brain',
      hasActiveServerContext: true,
      orgUnitsLoaded: true,
      orgUnitsLoading: false,
      orgUnitsError: null,
      units: [],
      bindings: [],
    }).mode).toBe('generic');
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
    expect(getByTestId('opc-chairman-starter')).toBeTruthy();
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

    const emptyPrompt = buildOpcChairmanOnboardingPrompt({
      reportStyle: null,
      approvalHabit: null,
      customText: '   ',
      t: (k) => k,
    });
    expect(emptyPrompt).toBe('');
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
