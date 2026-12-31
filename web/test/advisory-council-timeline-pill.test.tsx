/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import {
  QUICK_COLLAB_VOTE_STATUS,
  normalizeQuickCollabVoteRecord,
  type QuickCollabVoteRecord,
} from '@shared/quick-collab-votes.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import { QuickCollabVoteCard } from '../src/components/QuickCollabVoteCard.js';
import {
  __resetAdvisoryCouncilStoreForTests,
  setAdvisoryCouncilVoteUpdate,
} from '../src/stores/advisory-council-store.js';
import { __resetQuickCollabVoteStoreForTests } from '../src/stores/quick-collab-vote-store.js';

function makeVote(overrides: Partial<QuickCollabVoteRecord> = {}): QuickCollabVoteRecord {
  return normalizeQuickCollabVoteRecord({
    id: 'vote_council_1',
    threadId: null,
    hostServerId: 'srv_1',
    hostSessionKey: 'deck_app_brain',
    question: 'Ship migration 185 now?',
    options: ['Approve', 'Revise rollout'],
    eligibleVoters: [
      { voterKey: 'srv_1/deck_sub_a1', serverId: 'srv_1', sessionKey: 'deck_sub_a1', alias: 'Risk', isHuman: false },
      { voterKey: 'srv_1/deck_sub_a2', serverId: 'srv_1', sessionKey: 'deck_sub_a2', alias: 'Arch', isHuman: false },
      { voterKey: 'srv_1/deck_sub_a3', serverId: 'srv_1', sessionKey: 'deck_sub_a3', alias: 'Ops', isHuman: false },
    ],
    ballots: [
      {
        voterKey: 'srv_1/deck_sub_a1',
        serverId: 'srv_1',
        sessionKey: 'deck_sub_a1',
        alias: 'Risk',
        isHuman: false,
        optionIndex: 0,
        castAt: 1001,
        reason: 'Low blast radius with additive column.',
      },
    ],
    status: QUICK_COLLAB_VOTE_STATUS.OPEN,
    reviewKind: 'council',
    decisionSummary: 'Additive schema change with zero locks.',
    winnerIndex: null,
    version: 1,
    createdAt: 1000,
    closedAt: null,
    ...overrides,
  });
}

describe('AdvisoryCouncilTimelinePill', () => {
  let setItemSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    __resetAdvisoryCouncilStoreForTests();
    __resetQuickCollabVoteStoreForTests();
    setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
  });

  afterEach(() => {
    setItemSpy.mockRestore();
    cleanup();
  });

  it('renders council reviews as a silent collapsed pill and keeps general votes on QuickCollabVoteCard', () => {
    const { getByTestId, queryByTestId } = render(
      <QuickCollabVoteCard
        eventId="ev_council"
        initialVote={makeVote()}
        serverId="srv_1"
      />,
    );
    expect(getByTestId('advisory-council-timeline-pill')).toBeTruthy();
    expect(queryByTestId('quick-collab-vote-card')).toBeNull();
    expect(queryByTestId('advisory-council-drawer')).toBeNull();
    expect(getByTestId('advisory-council-pill-button').textContent).toContain('advisoryCouncil.timeline.inProgress');

    // Ordinary vote without reviewKind stays on QuickCollabVoteCard unchanged.
    cleanup();
    const general = render(
      <QuickCollabVoteCard
        eventId="ev_general"
        initialVote={makeVote({ id: 'vote_general_1', reviewKind: undefined })}
        serverId="srv_1"
      />,
    );
    expect(general.getByTestId('quick-collab-vote-card')).toBeTruthy();
    expect(general.queryByTestId('advisory-council-timeline-pill')).toBeNull();
  });

  it('updates live from external store, expands detail drawer, and truncates long reasons to 240 chars with zero localStorage writes', async () => {
    const longReason = 'R'.repeat(300);
    const { getByTestId } = render(
      <QuickCollabVoteCard
        eventId="ev_council"
        initialVote={makeVote()}
        serverId="srv_1"
      />,
    );

    setAdvisoryCouncilVoteUpdate(makeVote({
      status: QUICK_COLLAB_VOTE_STATUS.CLOSED,
      councilOutcome: 'self_corrected',
      winnerIndex: 1,
      version: 2,
      closedAt: 2000,
      ballots: [
        {
          voterKey: 'srv_1/deck_sub_a1',
          serverId: 'srv_1',
          sessionKey: 'deck_sub_a1',
          alias: 'Risk',
          isHuman: false,
          optionIndex: 1,
          castAt: 1500,
          reason: longReason,
        },
        {
          voterKey: 'srv_1/deck_sub_a2',
          serverId: 'srv_1',
          sessionKey: 'deck_sub_a2',
          alias: 'Arch',
          isHuman: false,
          optionIndex: 1,
          castAt: 1600,
          reason: 'Add backfill guard first.',
        },
        {
          voterKey: 'srv_1/deck_sub_a3',
          serverId: 'srv_1',
          sessionKey: 'deck_sub_a3',
          alias: 'Ops',
          isHuman: false,
          optionIndex: 0,
          castAt: 1700,
        },
      ],
    }), { serverId: 'srv_1' });

    await waitFor(() => {
      expect(getByTestId('advisory-council-pill-button').textContent).toContain('advisoryCouncil.timeline.selfCorrected');
    });

    fireEvent.click(getByTestId('advisory-council-pill-button'));
    expect(getByTestId('advisory-council-decision-summary').textContent).toBe('Additive schema change with zero locks.');
    const rows = document.querySelectorAll('[data-testid="advisory-council-stance-row"]');
    expect(rows.length).toBe(3);
    const reasonText = rows[0]!.querySelector('.advisory-council-stance-reason')?.textContent ?? '';
    expect([...reasonText].length).toBe(241); // 240 chars + ellipsis
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('shows exact option-0 approval count for 2-1 majority and 3-0 unanimous approved outcomes', () => {
    const majority = render(
      <QuickCollabVoteCard
        eventId="ev_council_majority"
        serverId="srv_1"
        initialVote={makeVote({
          id: 'vote_council_majority',
          status: QUICK_COLLAB_VOTE_STATUS.CLOSED,
          councilOutcome: 'approved',
          winnerIndex: 0,
          version: 2,
          closedAt: 2000,
          ballots: [
            { voterKey: 'srv_1/deck_sub_a1', serverId: 'srv_1', sessionKey: 'deck_sub_a1', alias: 'Risk', isHuman: false, optionIndex: 0, castAt: 1500 },
            { voterKey: 'srv_1/deck_sub_a2', serverId: 'srv_1', sessionKey: 'deck_sub_a2', alias: 'Arch', isHuman: false, optionIndex: 0, castAt: 1600 },
            { voterKey: 'srv_1/deck_sub_a3', serverId: 'srv_1', sessionKey: 'deck_sub_a3', alias: 'Ops', isHuman: false, optionIndex: 1, castAt: 1700 },
          ],
        })}
      />,
    );
    expect(majority.getByTestId('advisory-council-pill-button').textContent).toContain('advisoryCouncil.timeline.approved:{"voted":2,"total":3}');
    majority.unmount();

    const unanimous = render(
      <QuickCollabVoteCard
        eventId="ev_council_unanimous"
        serverId="srv_1"
        initialVote={makeVote({
          id: 'vote_council_unanimous',
          status: QUICK_COLLAB_VOTE_STATUS.CLOSED,
          councilOutcome: 'approved',
          winnerIndex: 0,
          version: 2,
          closedAt: 2000,
          ballots: [
            { voterKey: 'srv_1/deck_sub_a1', serverId: 'srv_1', sessionKey: 'deck_sub_a1', alias: 'Risk', isHuman: false, optionIndex: 0, castAt: 1500 },
            { voterKey: 'srv_1/deck_sub_a2', serverId: 'srv_1', sessionKey: 'deck_sub_a2', alias: 'Arch', isHuman: false, optionIndex: 0, castAt: 1600 },
            { voterKey: 'srv_1/deck_sub_a3', serverId: 'srv_1', sessionKey: 'deck_sub_a3', alias: 'Ops', isHuman: false, optionIndex: 0, castAt: 1700 },
          ],
        })}
      />,
    );
    expect(unanimous.getByTestId('advisory-council-pill-button').textContent).toContain('advisoryCouncil.timeline.approved:{"voted":3,"total":3}');
  });
});
