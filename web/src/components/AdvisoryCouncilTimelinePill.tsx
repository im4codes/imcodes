import { useEffect, useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ADVISORY_COUNCIL_OUTCOME,
  computeCouncilVoteOutcome,
  type AdvisoryCouncilOutcome,
} from '@shared/advisory-council.js';
import {
  QUICK_COLLAB_VOTE_STATUS,
  normalizeQuickCollabVoteRecord,
  shouldAcceptQuickCollabVoteSnapshot,
  type QuickCollabVoteRecord,
} from '@shared/quick-collab-votes.js';
import { useAdvisoryCouncilVoteUpdate } from '../stores/advisory-council-store.js';
import { useQuickCollabVoteUpdate } from '../stores/quick-collab-vote-store.js';

const MAX_DISPLAY_REASON_CHARS = 240;

function truncateReason(raw: string): string {
  const trimmed = raw.trim();
  const chars = [...trimmed];
  if (chars.length <= MAX_DISPLAY_REASON_CHARS) return trimmed;
  return `${chars.slice(0, MAX_DISPLAY_REASON_CHARS).join('')}…`;
}

export interface AdvisoryCouncilTimelinePillProps {
  eventId: string;
  initialVote: QuickCollabVoteRecord;
  serverId?: string | null;
  relayOrigin?: string | null;
}

/**
 * Silent collapsed timeline pill for `reviewKind === 'council'` reviews.
 * Subscribes strictly via fine-grained external stores (zero App() state, zero
 * localStorage writes, zero polling timers). Click toggles a compact detail
 * drawer styled for 375px mobile single-column wrapping.
 */
export function AdvisoryCouncilTimelinePill({
  eventId,
  initialVote,
  serverId,
  relayOrigin,
}: AdvisoryCouncilTimelinePillProps) {
  const { t } = useTranslation();
  const effectiveServerId = serverId ?? initialVote.hostServerId;
  const scope = useMemo(
    () => ({ serverId: effectiveServerId, relayOrigin: relayOrigin ?? null }),
    [effectiveServerId, relayOrigin],
  );

  const [vote, setVote] = useState<QuickCollabVoteRecord>(() => normalizeQuickCollabVoteRecord(initialVote));
  const [expanded, setExpanded] = useState(false);

  const councilStoreVote = useAdvisoryCouncilVoteUpdate(initialVote.id, scope);
  const voteStoreVote = useQuickCollabVoteUpdate(initialVote.id, scope);

  const applySnapshot = (next: QuickCollabVoteRecord) => {
    const normalized = normalizeQuickCollabVoteRecord(next);
    setVote((prev) => {
      if (prev.id !== normalized.id) return normalized;
      return shouldAcceptQuickCollabVoteSnapshot(prev, normalized) ? normalized : prev;
    });
  };

  useEffect(() => {
    applySnapshot(initialVote);
  }, [initialVote]);

  useEffect(() => {
    if (councilStoreVote && councilStoreVote.id === initialVote.id) {
      applySnapshot(councilStoreVote);
    }
  }, [councilStoreVote, initialVote.id]);

  useEffect(() => {
    if (voteStoreVote && voteStoreVote.id === initialVote.id) {
      applySnapshot(voteStoreVote);
    }
  }, [voteStoreVote, initialVote.id]);

  const isClosed = vote.status === QUICK_COLLAB_VOTE_STATUS.CLOSED;
  const votedCount = vote.tally.eligibleVotedCount;
  const totalCount = vote.tally.eligibleCount;

  const outcome: AdvisoryCouncilOutcome | null = useMemo(() => {
    if (!isClosed) return null;
    if (vote.councilOutcome) return vote.councilOutcome;
    return computeCouncilVoteOutcome({
      totalVotes: vote.tally.totalVotes,
      eligibleCount: totalCount,
      winnerIndex: vote.tally.winnerIndex,
      isTie: vote.tally.isTie,
      closedByTimeout: false,
    });
  }, [isClosed, totalCount, vote.councilOutcome, vote.tally.isTie, vote.tally.totalVotes, vote.tally.winnerIndex]);

  const approvedCount = useMemo(() => {
    const opt0 = vote.tally.options.find((o) => o.index === 0);
    if (opt0 && typeof opt0.count === 'number' && Number.isFinite(opt0.count)) {
      return opt0.count;
    }
    return vote.ballots.filter((b) => b.optionIndex === 0).length;
  }, [vote.ballots, vote.tally.options]);

  const riskCount = useMemo(() => {
    const optionTotal = vote.tally.options
      .filter((o) => o.index > 0)
      .reduce((sum, o) => sum + (Number.isFinite(o.count) ? o.count : 0), 0);
    if (optionTotal > 0) return optionTotal;
    let count = 0;
    for (const ballot of vote.ballots) {
      if (ballot.optionIndex > 0) count += 1;
    }
    return count || vote.tally.totalVotes;
  }, [vote.ballots, vote.tally.options, vote.tally.totalVotes]);

  const stateClass = !isClosed
    ? 'is-open'
    : outcome === ADVISORY_COUNCIL_OUTCOME.APPROVED
      ? 'is-approved'
      : outcome === ADVISORY_COUNCIL_OUTCOME.SELF_CORRECTED
        ? 'is-self-corrected'
        : outcome === ADVISORY_COUNCIL_OUTCOME.TIMEOUT_CLOSED
          ? 'is-timeout'
          : 'is-escalated';

  const pillLabel = !isClosed
    ? t('advisoryCouncil.timeline.inProgress', { voted: votedCount, total: totalCount })
    : outcome === ADVISORY_COUNCIL_OUTCOME.APPROVED
      ? t('advisoryCouncil.timeline.approved', { voted: approvedCount, total: totalCount })
      : outcome === ADVISORY_COUNCIL_OUTCOME.SELF_CORRECTED
        ? t('advisoryCouncil.timeline.selfCorrected', { count: riskCount, total: totalCount })
        : outcome === ADVISORY_COUNCIL_OUTCOME.TIMEOUT_CLOSED
          ? t('advisoryCouncil.timeline.timeoutClosed', { voted: votedCount, total: totalCount })
          : t('advisoryCouncil.timeline.escalated', { voted: votedCount, total: totalCount });

  return (
    <div
      class="advisory-council-timeline-wrap"
      data-event-id={eventId}
      data-vote-id={vote.id}
      data-testid="advisory-council-timeline-pill"
    >
      <button
        type="button"
        class={`advisory-council-pill ${stateClass}`}
        data-testid="advisory-council-pill-button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span class="advisory-council-pill-dot" aria-hidden="true" />
        <span class="advisory-council-pill-label">{pillLabel}</span>
        <span class="advisory-council-pill-chevron" aria-hidden="true">{expanded ? '▴' : '▾'}</span>
      </button>

      {expanded && (
        <div
          class="advisory-council-drawer"
          role="region"
          aria-label={t('advisoryCouncil.timeline.detailAria')}
          data-testid="advisory-council-drawer"
        >
          {vote.decisionSummary && (
            <div class="advisory-council-drawer-summary" data-testid="advisory-council-decision-summary">
              {vote.decisionSummary}
            </div>
          )}
          <div class="advisory-council-drawer-question">{vote.question}</div>

          {vote.ballots.length === 0 ? (
            <div class="advisory-council-drawer-question">
              {t('advisoryCouncil.timeline.noBallotsYet')}
            </div>
          ) : (
            <div class="advisory-council-stance-list" data-testid="advisory-council-stance-list">
              {vote.ballots.map((ballot) => {
                const optionLabel = vote.options[ballot.optionIndex]
                  ?? t('advisoryCouncil.timeline.optionFallback', { index: ballot.optionIndex + 1 });
                return (
                  <div
                    key={`${vote.id}-${ballot.voterKey}`}
                    class="advisory-council-stance-row"
                    data-testid="advisory-council-stance-row"
                  >
                    <div class="advisory-council-stance-head">
                      <span class="advisory-council-role-tag">{ballot.alias}</span>
                      <span class="advisory-council-stance-option">{optionLabel}</span>
                    </div>
                    {ballot.reason && (
                      <div class="advisory-council-stance-reason">
                        {truncateReason(ballot.reason)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
