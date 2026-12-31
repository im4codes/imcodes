import { useEffect, useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  QUICK_COLLAB_VOTE_STATUS,
  QUICK_COLLAB_VOTE_VISIBILITY,
  QUICK_COLLAB_VOTE_WS_MSG,
  normalizeQuickCollabVoteRecord,
  normalizeQuickCollabVoteVisibility,
  quickCollabVoteOwnerKey,
  shouldAcceptQuickCollabVoteSnapshot,
  type QuickCollabVoteRecord,
  type QuickCollabVoteUpdatedFrame,
} from '@shared/quick-collab-votes.js';
import {
  ADVISORY_COUNCIL_REVIEW_KIND,
} from '@shared/advisory-council.js';
import { castQuickCollabVote, closeQuickCollabVote } from '../api/quick-collab-votes.js';
import { useQuickCollabVoteUpdate } from '../stores/quick-collab-vote-store.js';
import { AdvisoryCouncilTimelinePill } from './AdvisoryCouncilTimelinePill.js';

export interface QuickCollabVoteCardProps {
  eventId: string;
  initialVote: QuickCollabVoteRecord;
  serverId?: string | null;
  relayOrigin?: string | null;
  ws?: { onMessage?: (handler: (msg: unknown) => void) => () => void } | null;
  currentUserId?: string | null;
  ts?: number;
}

export function QuickCollabVoteCard(props: QuickCollabVoteCardProps) {
  if (props.initialVote.reviewKind === ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL) {
    return (
      <AdvisoryCouncilTimelinePill
        eventId={props.eventId}
        initialVote={props.initialVote}
        serverId={props.serverId}
        relayOrigin={props.relayOrigin}
      />
    );
  }
  return <QuickCollabVoteCardInner {...props} />;
}

function QuickCollabVoteCardInner({
  eventId,
  initialVote,
  serverId,
  relayOrigin,
  ws,
  currentUserId,
}: QuickCollabVoteCardProps) {
  const { t } = useTranslation();
  const [vote, setVote] = useState<QuickCollabVoteRecord>(() => normalizeQuickCollabVoteRecord(initialVote));
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const effectiveServerId = serverId ?? initialVote.hostServerId;
  const storeVote = useQuickCollabVoteUpdate(initialVote.id, {
    serverId: effectiveServerId,
    relayOrigin: relayOrigin ?? null,
  });

  const applySnapshot = (next: QuickCollabVoteRecord, clearError = false) => {
    const normalized = normalizeQuickCollabVoteRecord(next);
    setVote((prev) => {
      if (prev.id !== normalized.id) return normalized;
      return shouldAcceptQuickCollabVoteSnapshot(prev, normalized) ? normalized : prev;
    });
    if (clearError) setErrorText(null);
  };

  useEffect(() => {
    applySnapshot(initialVote);
  }, [initialVote]);

  useEffect(() => {
    if (!storeVote || storeVote.id !== initialVote.id) return;
    applySnapshot(storeVote, true);
  }, [storeVote, initialVote.id]);

  useEffect(() => {
    if (!ws || typeof ws.onMessage !== 'function') return undefined;
    return ws.onMessage((msg) => {
      const frame = msg as Partial<QuickCollabVoteUpdatedFrame> | null;
      if (!frame || frame.type !== QUICK_COLLAB_VOTE_WS_MSG || !frame.vote) return;
      if (frame.vote.id !== vote.id) return;
      applySnapshot(frame.vote, true);
    });
  }, [vote.id, ws]);

  const ownerBallotOption = useMemo(() => {
    if (!currentUserId) return null;
    const ownerKey = quickCollabVoteOwnerKey(currentUserId);
    const found = vote.ballots.find((b) => b.isHuman && b.voterKey === ownerKey);
    return found ? found.optionIndex : null;
  }, [currentUserId, vote.ballots]);

  const isClosed = vote.status === QUICK_COLLAB_VOTE_STATUS.CLOSED;
  const visibility = normalizeQuickCollabVoteVisibility(vote.visibility);
  const isPublic = visibility === QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC;
  const visibilityLabel = isPublic
    ? t('quick_collab_vote.visibility_public')
    : t('quick_collab_vote.visibility_blind');
  const canInteract = !isClosed && pendingAction === null;

  const handleCast = async (optionIndex: number) => {
    if (!canInteract) return;
    setPendingAction(`cast:${optionIndex}`);
    setErrorText(null);
    try {
      const updated = await castQuickCollabVote(vote.id, optionIndex, {
        serverId: effectiveServerId,
        relayOrigin: relayOrigin ?? null,
      });
      applySnapshot(updated);
    } catch (err) {
      setErrorText(err instanceof Error && err.message ? err.message : t('quick_collab_vote.action_failed'));
    } finally {
      setPendingAction(null);
    }
  };

  const handleClose = async () => {
    if (!canInteract) return;
    setPendingAction('close');
    setErrorText(null);
    try {
      const updated = await closeQuickCollabVote(vote.id, effectiveServerId, relayOrigin ?? null);
      applySnapshot(updated);
    } catch (err) {
      setErrorText(err instanceof Error && err.message ? err.message : t('quick_collab_vote.action_failed'));
    } finally {
      setPendingAction(null);
    }
  };

  const statusLabel = isClosed ? t('quick_collab_vote.status_closed') : t('quick_collab_vote.status_open');
  const outcomeText = isClosed
    ? (vote.tally.totalVotes === 0
        ? t('quick_collab_vote.outcome_none')
        : vote.tally.isTie
          ? t('quick_collab_vote.outcome_tie')
          : vote.tally.winnerIndex !== null && vote.options[vote.tally.winnerIndex]
            ? t('quick_collab_vote.outcome_winner', { option: vote.options[vote.tally.winnerIndex] })
            : t('quick_collab_vote.status_closed'))
    : t('quick_collab_vote.progress', {
        voted: vote.tally.eligibleVotedCount,
        total: vote.tally.eligibleCount,
      });

  const maxCount = vote.tally.options.reduce((m, o) => Math.max(m, o.count), 0);

  return (
    <section
      class={`chat-event chat-assistant chat-quick-collab-card chat-quick-collab-vote-card${isClosed ? ' is-closed' : ''}`}
      data-event-id={eventId}
      data-vote-id={vote.id}
      data-testid="quick-collab-vote-card"
      aria-label={t('quick_collab_vote.card_aria', { question: vote.question })}
    >
      <header class="chat-quick-collab-card-header chat-quick-collab-vote-header" data-copy-ignore="true">
        <span class={`chat-quick-collab-card-badge${isClosed ? ' is-closed' : ' is-vote'}`}>
          {t('quick_collab_vote.badge')}
        </span>
        <span class={`chat-quick-collab-vote-status${isClosed ? ' is-closed' : ' is-open'}`}>
          {statusLabel}
        </span>
        <span class={`chat-quick-collab-vote-visibility${isPublic ? ' is-public' : ' is-blind'}`}>
          {visibilityLabel}
        </span>
        <span class="chat-quick-collab-vote-outcome">{outcomeText}</span>
        {!isClosed && (
          <button
            type="button"
            class="chat-quick-collab-end-btn chat-quick-collab-vote-close-btn"
            disabled={pendingAction !== null}
            onClick={() => { void handleClose(); }}
          >
            {pendingAction === 'close' ? t('quick_collab_vote.closing') : t('quick_collab_vote.close_button')}
          </button>
        )}
      </header>

      <div class="chat-quick-collab-vote-question">{vote.question}</div>

      <div class="chat-quick-collab-vote-options" role="group" aria-label={vote.question}>
        {vote.tally.options.map((opt) => {
          const isWinner = isClosed && vote.tally.winnerIndex === opt.index;
          const isTieLeader = isClosed && vote.tally.isTie && opt.count > 0 && opt.count === maxCount;
          const isOwnerPick = ownerBallotOption === opt.index;
          const optBallots = Array.isArray(opt.ballots) ? opt.ballots : [];
          return (
            <div
              key={`${vote.id}-opt-${opt.index}`}
              class={`chat-quick-collab-vote-option${isWinner ? ' is-winner' : ''}${isTieLeader ? ' is-tie' : ''}${isOwnerPick ? ' is-selected' : ''}`}
            >
              <button
                type="button"
                class="chat-quick-collab-vote-option-btn"
                disabled={!canInteract}
                aria-pressed={isOwnerPick}
                onClick={() => { void handleCast(opt.index); }}
              >
                <span
                  class="chat-quick-collab-vote-option-bar"
                  style={{ width: `${Math.max(0, Math.min(100, opt.percent))}%` }}
                  aria-hidden="true"
                />
                <span class="chat-quick-collab-vote-option-content">
                  <span class="chat-quick-collab-vote-option-label">
                    <span class="chat-quick-collab-vote-option-index">{opt.index}.</span>
                    <span>{opt.label}</span>
                    {isWinner && (
                      <span class="chat-quick-collab-vote-tag is-winner">{t('quick_collab_vote.winner_tag')}</span>
                    )}
                    {isTieLeader && (
                      <span class="chat-quick-collab-vote-tag is-tie">{t('quick_collab_vote.tie_tag')}</span>
                    )}
                    {isOwnerPick && (
                      <span class="chat-quick-collab-vote-tag is-you">{t('quick_collab_vote.your_vote_tag')}</span>
                    )}
                  </span>
                  <span class="chat-quick-collab-vote-option-count">
                    {t('quick_collab_vote.option_count', { count: opt.count, percent: opt.percent })}
                  </span>
                </span>
              </button>

              {optBallots.length > 0 && (
                <div class="chat-quick-collab-vote-voters">
                  {optBallots.map((ballot) => (
                    <span
                      key={`${vote.id}-b-${ballot.voterKey}`}
                      class={`chat-quick-collab-vote-voter${ballot.isHuman ? ' is-human' : ''}`}
                    >
                      <span class="chat-quick-collab-vote-voter-name">{ballot.alias}</span>
                      <span class="chat-quick-collab-vote-voter-kind">
                        {ballot.isHuman ? t('quick_collab_vote.human_label') : t('quick_collab_vote.ai_label')}
                      </span>
                      {ballot.reason && (
                        <span class="chat-quick-collab-vote-voter-reason">{ballot.reason}</span>
                      )}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {errorText && (
        <div class="chat-quick-collab-vote-error" role="alert">{errorText}</div>
      )}
    </section>
  );
}
