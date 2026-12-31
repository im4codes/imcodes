/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import {
  QUICK_COLLAB_VOTE_STATUS,
  QUICK_COLLAB_VOTE_VISIBILITY,
  QUICK_COLLAB_VOTE_WS_MSG,
  computeQuickCollabVoteTally,
  formatQuickCollabVoteSummary,
  normalizeQuickCollabVoteRecord,
  quickCollabVoteOwnerKey,
  shouldAcceptQuickCollabVoteSnapshot,
  type QuickCollabVoteRecord,
} from '@shared/quick-collab-votes.js';

const mockCast = vi.fn();
const mockClose = vi.fn();

vi.mock('../src/api/quick-collab-votes.js', () => ({
  castQuickCollabVote: (...args: unknown[]) => mockCast(...args),
  closeQuickCollabVote: (...args: unknown[]) => mockClose(...args),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key;
      return `${key}:${JSON.stringify(opts)}`;
    },
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import { QuickCollabVoteCard } from '../src/components/QuickCollabVoteCard.js';
import {
  __resetQuickCollabVoteStoreForTests,
  getQuickCollabVoteUpdate,
  setQuickCollabVoteUpdate,
} from '../src/stores/quick-collab-vote-store.js';

function makeVote(overrides?: Partial<QuickCollabVoteRecord>): QuickCollabVoteRecord {
  const options = overrides?.options ?? ['Option A', 'Option B'];
  const ballots = overrides?.ballots ?? [
    {
      voterKey: 'srv_1/deck_w1',
      alias: 'Alice',
      optionIndex: 0,
      reason: 'Lower latency',
      isHuman: false,
      votedAt: 1000,
    },
  ];
  const eligibleVoters = overrides?.eligibleVoters ?? [
    { voterKey: 'srv_1/deck_w1', serverId: 'srv_1', sessionKey: 'deck_w1', alias: 'Alice' },
    { voterKey: 'srv_1/deck_w2', serverId: 'srv_1', sessionKey: 'deck_w2', alias: 'Bob' },
  ];
  const status = overrides?.status ?? QUICK_COLLAB_VOTE_STATUS.OPEN;
  const tally = computeQuickCollabVoteTally(options, ballots, eligibleVoters, status);
  return {
    id: 'qcv_test_1',
    threadId: 'qct_1',
    hostServerId: 'srv_1',
    hostSessionKey: 'deck_proj_brain',
    question: 'Which approach?',
    options,
    eligibleVoters,
    ballots,
    status,
    winnerIndex: tally.winnerIndex,
    version: overrides && 'version' in overrides ? overrides.version : 1,
    createdAt: 1000,
    closedAt: status === QUICK_COLLAB_VOTE_STATUS.CLOSED ? 2000 : null,
    tally,
    ...overrides,
  };
}

describe('QuickCollabVoteCard', () => {
  beforeEach(() => {
    mockCast.mockReset();
    mockClose.mockReset();
    __resetQuickCollabVoteStoreForTests();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders open vote with progress, voter badges, reasons, and handles owner vote/recast & close', async () => {
    const initial = makeVote({ version: 1 });
    const afterOwnerVote = makeVote({
      version: 2,
      ballots: [
        ...initial.ballots,
        {
          voterKey: quickCollabVoteOwnerKey('u_owner'),
          alias: 'Owner',
          optionIndex: 1,
          isHuman: true,
          votedAt: 1500,
        },
      ],
    });
    const afterClose = makeVote({
      version: 3,
      ballots: afterOwnerVote.ballots,
      status: QUICK_COLLAB_VOTE_STATUS.CLOSED,
    });
    mockCast.mockResolvedValueOnce(afterOwnerVote);
    mockClose.mockResolvedValueOnce(afterClose);

    const { getByText, getAllByRole, queryByText } = render(
      <QuickCollabVoteCard
        eventId="quick-collab-vote:qcv_test_1"
        initialVote={initial}
        serverId="srv_1"
        currentUserId="u_owner"
      />,
    );

    expect(getByText('Which approach?')).toBeTruthy();
    expect(getByText('quick_collab_vote.visibility_blind')).toBeTruthy();
    expect(getByText('Alice')).toBeTruthy();
    expect(getByText('Lower latency')).toBeTruthy();
    expect(getByText('quick_collab_vote.ai_label')).toBeTruthy();

    const optionButtons = getAllByRole('button').filter((b) => b.className.includes('option-btn'));
    fireEvent.click(optionButtons[1]!);
    await waitFor(() => {
      expect(mockCast).toHaveBeenCalledWith('qcv_test_1', 1, { serverId: 'srv_1', relayOrigin: null });
      expect(getByText('quick_collab_vote.your_vote_tag')).toBeTruthy();
      expect(getByText('quick_collab_vote.human_label')).toBeTruthy();
    });

    fireEvent.click(getByText('quick_collab_vote.close_button'));
    await waitFor(() => {
      expect(mockClose).toHaveBeenCalledWith('qcv_test_1', 'srv_1', null);
      expect(getByText('quick_collab_vote.status_closed')).toBeTruthy();
      expect(queryByText('quick_collab_vote.close_button')).toBeNull();
    });
  });

  it('updates live via ws/store and drops stale snapshots from HTTP, WS, store, and initialVote prop', async () => {
    let listener: ((msg: unknown) => void) | null = null;
    const ws = {
      onMessage: (handler: (msg: unknown) => void) => {
        listener = handler;
        return () => { listener = null; };
      },
    };
    let resolveDelayedCast!: (v: QuickCollabVoteRecord) => void;
    mockCast.mockReturnValueOnce(new Promise<QuickCollabVoteRecord>((res) => { resolveDelayedCast = res; }));

    const initial = makeVote({ version: 1 });
    const { getByText, getAllByText, getAllByRole, queryByText, rerender } = render(
      <QuickCollabVoteCard
        eventId="quick-collab-vote:qcv_test_1"
        initialVote={initial}
        serverId="srv_1"
        ws={ws}
      />,
    );

    // Start an owner cast whose HTTP response (open v2) will resolve AFTER closed v3 arrives.
    const optionButtons = getAllByRole('button').filter((b) => b.className.includes('option-btn'));
    fireEvent.click(optionButtons[0]!);

    const closedV3 = makeVote({
      version: 3,
      ballots: [
        ...initial.ballots,
        {
          voterKey: 'srv_1/deck_w2',
          alias: 'Bob',
          optionIndex: 0,
          reason: 'Agree',
          isHuman: false,
          votedAt: 2000,
        },
      ],
      status: QUICK_COLLAB_VOTE_STATUS.CLOSED,
    });
    listener?.({ type: QUICK_COLLAB_VOTE_WS_MSG, vote: closedV3 });
    await waitFor(() => {
      expect(getByText('Bob')).toBeTruthy();
      expect(getAllByText('quick_collab_vote.winner_tag')).toHaveLength(1);
    });

    // Resolve delayed cast HTTP response with older OPEN v2: MUST NOT reopen closed card.
    resolveDelayedCast(makeVote({ version: 2, status: QUICK_COLLAB_VOTE_STATUS.OPEN, question: 'Stale open?' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(queryByText('Stale open?')).toBeNull();
    expect(getByText('quick_collab_vote.status_closed')).toBeTruthy();

    // Stale initialVote prop downgrade (v1) must also be ignored.
    rerender(
      <QuickCollabVoteCard
        eventId="quick-collab-vote:qcv_test_1"
        initialVote={makeVote({ version: 1, question: 'Downgraded?' })}
        serverId="srv_1"
        ws={ws}
      />,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(queryByText('Downgraded?')).toBeNull();

    // Store rejects stale v2 recast after v3 closed, and accepts newer v4.
    setQuickCollabVoteUpdate(closedV3, { serverId: 'srv_1', relayOrigin: null });
    setQuickCollabVoteUpdate(makeVote({ version: 2, status: QUICK_COLLAB_VOTE_STATUS.OPEN, question: 'Old recast?' }), {
      serverId: 'srv_1',
      relayOrigin: null,
    });
    expect(getQuickCollabVoteUpdate('qcv_test_1', { serverId: 'srv_1', relayOrigin: null })?.version).toBe(3);

    setQuickCollabVoteUpdate(makeVote({ version: 4, question: 'Updated v4?', status: QUICK_COLLAB_VOTE_STATUS.CLOSED }), {
      serverId: 'srv_1',
      relayOrigin: null,
    });
    await waitFor(() => {
      expect(getByText('Updated v4?')).toBeTruthy();
    });

    // Legacy unversioned compatibility: closed beats open.
    const legacyOpen = makeVote({ version: undefined, status: QUICK_COLLAB_VOTE_STATUS.OPEN });
    const legacyClosed = makeVote({ version: undefined, status: QUICK_COLLAB_VOTE_STATUS.CLOSED });
    expect(shouldAcceptQuickCollabVoteSnapshot(legacyOpen, legacyClosed)).toBe(true);
    expect(shouldAcceptQuickCollabVoteSnapshot(legacyClosed, legacyOpen)).toBe(false);
  });

  it('surfaces errors cleanly when vote API fails', async () => {
    mockCast.mockRejectedValueOnce(new Error('Network down'));
    const { getAllByRole, getByRole } = render(
      <QuickCollabVoteCard
        eventId="quick-collab-vote:qcv_test_1"
        initialVote={makeVote()}
        serverId="srv_1"
      />,
    );
    const optionButtons = getAllByRole('button').filter((b) => b.className.includes('option-btn'));
    fireEvent.click(optionButtons[0]!);
    await waitFor(() => {
      expect(getByRole('alert').textContent).toContain('Network down');
    });
  });

  it('defines all quick_collab_vote i18n keys identically across all 7 locales', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const readKeys = (locale: string) => {
      const json = JSON.parse(
        readFileSync(resolve(import.meta.dirname, `../src/i18n/locales/${locale}.json`), 'utf8'),
      ) as { quick_collab_vote?: Record<string, string> };
      expect(json.quick_collab_vote, `${locale} missing quick_collab_vote`).toBeTruthy();
      return Object.keys(json.quick_collab_vote!).sort();
    };
    const expected = readKeys('en');
    for (const locale of locales.slice(1)) {
      expect(readKeys(locale), `${locale} key mismatch`).toEqual(expected);
    }
  });

  it('self-heals legacy daemon depth-truncated tally.options[i].ballots strings without crashing', () => {
    const base = makeVote({
      version: 2,
      ballots: [
        {
          voterKey: 'srv_1/deck_w1',
          alias: 'Alice',
          optionIndex: 0,
          reason: 'Lower latency',
          isHuman: false,
          votedAt: 1000,
        },
        {
          voterKey: 'owner:u_owner',
          alias: 'Owner',
          optionIndex: 1,
          reason: 'Safer rollout',
          isHuman: true,
          votedAt: 1500,
        },
      ],
    });
    const corruptedLegacyVote = {
      ...base,
      tally: {
        ...base.tally,
        options: base.tally.options.map((opt) => ({
          ...opt,
          ballots: '[history omitted array:1]' as unknown as QuickCollabVoteRecord['ballots'],
        })),
      },
    } as QuickCollabVoteRecord;

    const { getByText, getAllByText } = render(
      <QuickCollabVoteCard
        eventId="quick-collab-vote:qcv_test_1"
        initialVote={corruptedLegacyVote}
        serverId="srv_1"
        currentUserId="u_owner"
      />,
    );

    expect(getByText('Alice')).toBeTruthy();
    expect(getByText('Lower latency')).toBeTruthy();
    expect(getByText('Owner')).toBeTruthy();
    expect(getByText('Safer rollout')).toBeTruthy();
    expect(getAllByText('quick_collab_vote.ai_label')).toHaveLength(1);
    expect(getAllByText('quick_collab_vote.human_label')).toHaveLength(1);
    expect(getByText('quick_collab_vote.your_vote_tag')).toBeTruthy();

    const summary = formatQuickCollabVoteSummary(corruptedLegacyVote);
    expect(summary).toContain('Alice (agent) — Lower latency');
    expect(summary).toContain('Owner (human) — Safer rollout');
  });

  it('handles TIGHT_POLICY-corrupted vote arrays, empty options, and corrupt ballots safely across card, store, and summary', () => {
    const tightCorrupted = {
      ...makeVote({ version: 5 }),
      ballots: ['[history omitted object]'] as unknown as QuickCollabVoteRecord['ballots'],
      eligibleVoters: '[history omitted array:2]' as unknown as QuickCollabVoteRecord['eligibleVoters'],
      tally: {
        totalVotes: 2,
        eligibleCount: 2,
        eligibleVotedCount: 2,
        options: '[history omitted array:2]',
        winnerIndex: null,
        isTie: false,
        allEligibleVoted: true,
      } as unknown as QuickCollabVoteRecord['tally'],
    } as QuickCollabVoteRecord;

    const normalized = normalizeQuickCollabVoteRecord(tightCorrupted);
    expect(normalized.ballots).toEqual([]);
    expect(normalized.eligibleVoters).toEqual([]);
    expect(normalized.tally.options).toHaveLength(2);
    expect(normalized.tally.options[0]?.ballots).toEqual([]);

    setQuickCollabVoteUpdate(tightCorrupted, { serverId: 'srv_1', relayOrigin: null });
    const stored = getQuickCollabVoteUpdate('qcv_test_1', { serverId: 'srv_1', relayOrigin: null });
    expect(stored?.tally.options[0]?.ballots).toEqual([]);

    expect(shouldAcceptQuickCollabVoteSnapshot(
      { ...makeVote({ version: undefined }), ballots: '[history omitted array:1]' as unknown as QuickCollabVoteRecord['ballots'] },
      tightCorrupted,
    )).toBe(true);

    const summary = formatQuickCollabVoteSummary(tightCorrupted);
    expect(summary).toContain('Outcome: No votes cast.');

    const { getByText } = render(
      <QuickCollabVoteCard
        eventId="quick-collab-vote:qcv_test_1"
        initialVote={tightCorrupted}
        serverId="srv_1"
      />,
    );
    expect(getByText('Which approach?')).toBeTruthy();

    cleanup();
    const emptyOptionsVote = makeVote({ id: 'qcv_empty', options: [], ballots: [], status: QUICK_COLLAB_VOTE_STATUS.CLOSED });
    const renderedEmpty = render(
      <QuickCollabVoteCard
        eventId="quick-collab-vote:qcv_empty"
        initialVote={emptyOptionsVote}
        serverId="srv_1"
      />,
    );
    expect(renderedEmpty.getByText('quick_collab_vote.outcome_none')).toBeTruthy();
  });

  it('displays public visibility pill for public votes and defaults legacy omitted visibility to blind', () => {
    const publicVote = makeVote({
      id: 'qcv_pub_1',
      visibility: QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC,
    });
    const pubRender = render(
      <QuickCollabVoteCard
        eventId="quick-collab-vote:qcv_pub_1"
        initialVote={publicVote}
        serverId="srv_1"
      />,
    );
    const pubPill = pubRender.getByText('quick_collab_vote.visibility_public');
    expect(pubPill.className).toContain('is-public');
    expect(pubRender.queryByText('quick_collab_vote.visibility_blind')).toBeNull();

    cleanup();
    const legacyVote = makeVote({ id: 'qcv_legacy_1' });
    delete legacyVote.visibility;
    const legacyRender = render(
      <QuickCollabVoteCard
        eventId="quick-collab-vote:qcv_legacy_1"
        initialVote={legacyVote}
        serverId="srv_1"
      />,
    );
    const blindPill = legacyRender.getByText('quick_collab_vote.visibility_blind');
    expect(blindPill.className).toContain('is-blind');
    expect(legacyRender.queryByText('quick_collab_vote.visibility_public')).toBeNull();
  });
});
