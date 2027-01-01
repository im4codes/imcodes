// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string) => k,
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

import { AtPicker } from '../src/components/AtPicker.js';
import { QuickCollabAgentsModal } from '../src/components/QuickCollabAgentsModal.js';
import { renderQuickCollabRefAction } from '../src/chat-path-actions.js';
import {
  QUICK_COLLAB_COUNCIL_SERVER_ID,
  QUICK_COLLAB_COUNCIL_SESSION_KEY,
  QUICK_COLLAB_TARGET_KINDS,
  buildQuickCollabCouncilComposerReference,
  type QuickCollabAgentDto,
} from '@shared/quick-collab-agents.js';
import type { AdvisoryCouncilPickerMember } from '../src/hooks/useAdvisoryCouncilMentions.js';

vi.mock('../src/api/quick-collab.js', () => ({
  listQuickCollabCandidates: vi.fn(async () => ({
    currentSubs: [
      {
        serverId: 'srv-1',
        serverName: 'host',
        online: true,
        sessionKey: 'deck_sub_adv1',
        sessionId: 'adv1',
        kind: 'sub',
        sessionLabel: 'app',
        projectName: 'app',
        subLabel: '风控架构参谋',
        parentSession: 'deck_app_brain',
        state: 'idle',
        agentType: 'codex-sdk',
        defaultName: 'host:app:风控架构参谋',
        alreadyAdded: false,
      },
      {
        serverId: 'srv-1',
        serverName: 'host',
        online: true,
        sessionKey: 'deck_sub_worker',
        sessionId: 'worker',
        kind: 'sub',
        sessionLabel: 'app',
        projectName: 'app',
        subLabel: 'worker',
        parentSession: 'deck_app_brain',
        state: 'idle',
        agentType: 'claude-code',
        defaultName: 'host:app:worker',
        alreadyAdded: false,
      },
    ],
    sameServer: [],
    remoteServers: [],
  })),
}));

const extAgent: QuickCollabAgentDto = {
  id: 'qa_ext',
  hostServerId: 'srv-1',
  hostSessionKey: 'deck_app_brain',
  targetServerId: 'srv-2',
  targetSessionKey: 'deck_other_brain',
  targetSessionId: 's_ext',
  targetKind: QUICK_COLLAB_TARGET_KINDS.MAIN,
  customAlias: 'ext-brain',
  defaultName: 'srv2:other',
  effectiveAlias: 'ext-brain',
  serverName: 'srv2',
  online: true,
  sessionLabel: 'other',
  projectName: 'other',
  subLabel: null,
  parentSession: null,
  state: 'idle',
  agentType: 'claude-code',
  missing: false,
  sortOrder: 0,
  createdAt: 1,
  updatedAt: 1,
};

const staleAdvisorAgent: QuickCollabAgentDto = {
  ...extAgent,
  id: 'qa_adv1',
  targetServerId: 'srv-1',
  targetSessionKey: 'deck_sub_adv1',
  targetKind: QUICK_COLLAB_TARGET_KINDS.SUB,
  customAlias: '风控架构参谋',
  effectiveAlias: '风控架构参谋',
};

const councilMembers: AdvisoryCouncilPickerMember[] = [
  {
    slotId: 'slot_1',
    roleKey: 'risk_auditor',
    roleLabel: '风控架构参谋',
    serverId: 'srv-1',
    sessionKey: 'deck_sub_adv1',
    kind: QUICK_COLLAB_TARGET_KINDS.SUB,
    effectiveAlias: '风控架构参谋',
    defaultName: '风控架构参谋',
    agentType: 'codex-sdk',
    online: true,
    missing: false,
  },
  {
    slotId: 'slot_2',
    roleKey: 'pragmatist',
    roleLabel: '务实产品参谋',
    serverId: 'srv-1',
    sessionKey: 'deck_sub_adv2',
    kind: QUICK_COLLAB_TARGET_KINDS.SUB,
    effectiveAlias: '务实产品参谋',
    defaultName: '务实产品参谋',
    agentType: 'agy-sdk',
    online: true,
    missing: false,
  },
];

describe('AtPicker, QuickCollabAgentsModal, and capsule council isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    cleanup();
  });

  it('navigates continuously from quick-collab strip ↓ council broadcast ↓ advisors ↓ categories and back ↑', () => {
    const onSelectCouncilAll = vi.fn();
    const onSelectCouncilMember = vi.fn();
    const { getByTestId } = render(
      <AtPicker
        visible
        query=""
        sessions={[]}
        rootSession="deck_app_brain"
        wsClient={{ onMessage: () => () => {} }}
        quickCollabAgents={[extAgent]}
        councilMembers={councilMembers}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onSelectQuickCollabAll={vi.fn()}
        onSelectQuickCollabAgent={vi.fn()}
        onSelectCouncilAll={onSelectCouncilAll}
        onSelectCouncilMember={onSelectCouncilMember}
        onClose={vi.fn()}
      />,
    );

    expect(getByTestId('at-picker-quick-all-chip')).toBeTruthy();
    expect(getByTestId('at-picker-council-section')).toBeTruthy();

    // Down from quick-collab strip enters @council broadcast row
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(getByTestId('at-picker-council-all-row').getAttribute('aria-selected')).toBe('true');

    // Enter selects @council broadcast
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onSelectCouncilAll).toHaveBeenCalledTimes(1);

    // Down selects advisor 1 -> advisor 2 -> Enter selects advisor 2
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(getByTestId('at-picker-council-member-slot_1').getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(getByTestId('at-picker-council-member-slot_2').getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onSelectCouncilMember).toHaveBeenCalledWith(councilMembers[1]);

    // Down exits council into categories; Up returns to last advisor row
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(getByTestId('at-picker-council-member-slot_2').getAttribute('aria-selected')).toBe('false');
    fireEvent.keyDown(document, { key: 'ArrowUp' });
    expect(getByTestId('at-picker-council-member-slot_2').getAttribute('aria-selected')).toBe('true');
  });

  it('hides @all when only council exists, and hides council section when no advisors exist', () => {
    const first = render(
      <AtPicker
        visible
        query=""
        sessions={[]}
        rootSession="deck_app_brain"
        wsClient={{ onMessage: () => () => {} }}
        quickCollabAgents={[]}
        councilMembers={councilMembers}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onSelectQuickCollabAll={vi.fn()}
        onSelectCouncilAll={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(first.queryByTestId('at-picker-quick-all-chip')).toBeNull();
    expect(first.getByTestId('at-picker-council-section')).toBeTruthy();
    cleanup();

    const second = render(
      <AtPicker
        visible
        query=""
        sessions={[]}
        rootSession="deck_app_brain"
        wsClient={{ onMessage: () => () => {} }}
        quickCollabAgents={[extAgent]}
        councilMembers={[]}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onSelectQuickCollabAll={vi.fn()}
        onSelectCouncilAll={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(second.getByTestId('at-picker-quick-all-chip')).toBeTruthy();
    expect(second.queryByTestId('at-picker-council-section')).toBeNull();
  });

  it('hides raw session keys, sub IDs, and fallback server IDs in council tooltips, missing quick chips, and delegate rows', () => {
    const missingQuickAgent: QuickCollabAgentDto = {
      ...extAgent,
      id: 'qa_missing_sub',
      targetServerId: 'srv_dead_id',
      serverName: 'srv_dead_id',
      targetSessionKey: 'deck_sub_xyz999',
      targetKind: QUICK_COLLAB_TARGET_KINDS.SUB,
      customAlias: null,
      defaultName: 'srv_dead_id:deck_sub_xyz999:xyz999',
      effectiveAlias: 'srv_dead_id:deck_sub_xyz999:xyz999',
      sessionLabel: null,
      projectName: null,
      subLabel: null,
      missing: true,
    };
    const { getByTestId } = render(
      <AtPicker
        visible
        query=""
        sessions={[{ name: 'deck_sub_unlabeled123', parentSession: 'deck_app_brain', label: '', project: 'codedeck', agentType: 'codex-sdk', state: 'idle' } as any]}
        rootSession="deck_app_brain"
        wsClient={{ onMessage: () => () => {} }}
        quickCollabAgents={[missingQuickAgent]}
        councilMembers={councilMembers}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onSelectQuickCollabAll={vi.fn()}
        onSelectQuickCollabAgent={vi.fn()}
        onSelectCouncilAll={vi.fn()}
        onSelectCouncilMember={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const councilRow = getByTestId('at-picker-council-member-slot_1');
    expect(councilRow.getAttribute('title')).toBe('@风控架构参谋');
    expect(councilRow.getAttribute('title')).not.toContain('deck_sub_adv1');

    const missingChip = getByTestId('at-picker-quick-agent-qa_missing_sub');
    expect(missingChip.textContent).toContain('@quick_collab_approval.kind_sub');
    expect(missingChip.textContent).not.toContain('srv_dead_id');
    expect(missingChip.textContent).not.toContain('deck_sub_xyz999');
    expect(missingChip.textContent).not.toContain('xyz999');
    expect(missingChip.getAttribute('title')).toBe('@quick_collab_approval.kind_sub');
  });

  it('uses localized sub fallback instead of raw sub session suffix in AtPicker delegate rows', () => {
    const { container, getByText } = render(
      <AtPicker
        visible
        query=""
        sessions={[{ name: 'deck_sub_unlabeled123', parentSession: 'deck_app_brain', label: '', project: 'codedeck', agentType: 'codex-sdk', state: 'idle' } as any]}
        rootSession="deck_app_brain"
        wsClient={{ onMessage: () => () => {} }}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(getByText('delegation.picker.agents'));
    expect(container.textContent).toContain('quick_collab_approval.kind_sub');
    expect(container.textContent).not.toContain('unlabeled123');
    expect(container.textContent).not.toContain('deck_sub_unlabeled123');
  });

  it('excludes Advisory Council sub-sessions from QuickCollabAgentsModal pinned list and candidates', async () => {
    const { queryByTestId, findByTestId } = render(
      <QuickCollabAgentsModal
        open
        hostServerId="srv-1"
        hostSessionKey="deck_app_brain"
        agents={[extAgent, staleAdvisorAgent]}
        excludedSessionKeys={new Set(['srv-1\0deck_sub_adv1'])}
        onClose={vi.fn()}
        onAdd={vi.fn(async () => null)}
        onUpdate={vi.fn(async () => null)}
        onRemove={vi.fn(async () => true)}
      />,
    );
    expect(queryByTestId('quick-collab-pinned-qa_ext')).toBeTruthy();
    expect(queryByTestId('quick-collab-pinned-qa_adv1')).toBeNull();
    const countEl = document.querySelector('.quick-collab-modal-count');
    expect(countEl?.textContent).toBe('1');
    await findByTestId('quick-collab-modal');
    expect(queryByTestId('quick-collab-candidate-srv-1-deck_sub_adv1')).toBeNull();
  });

  it('renders @council capsule with distinct .is-council styling and non-destructive click', () => {
    const onCollabJump = vi.fn();
    const marker = buildQuickCollabCouncilComposerReference('参谋团');
    const { getByTestId } = render(
      <div>
        {renderQuickCollabRefAction({
          key: 'council-1',
          serverId: QUICK_COLLAB_COUNCIL_SERVER_ID,
          sessionKey: QUICK_COLLAB_COUNCIL_SESSION_KEY,
          alias: '参谋团',
          raw: marker,
          onCollabJump,
        })}
      </div>,
    );
    const chip = getByTestId('chat-council-broadcast-chip');
    expect(chip.className).toContain('is-council');
    expect((chip as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(chip);
    expect(onCollabJump).not.toHaveBeenCalled();
  });
});
