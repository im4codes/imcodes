import { useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ADVISORY_COUNCIL_OUTCOME,
  type AskQuestionAdvisoryCouncilSummary,
} from '@shared/advisory-council.js';

export interface AskQuestionCouncilBannerProps {
  summary?: AskQuestionAdvisoryCouncilSummary;
}

/**
 * Compact collapsible Advisory Council summary banner shown at the top of
 * AskQuestionDialog when an escalated decision carries `pending.advisoryCouncil`.
 * Keeps primary 1-tap decision buttons visible above the fold on 375px mobile.
 */
export function AskQuestionCouncilBanner({ summary }: AskQuestionCouncilBannerProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  if (!summary) return null;

  const outcomeClass = summary.outcome === ADVISORY_COUNCIL_OUTCOME.APPROVED
    ? 'is-approved'
    : summary.outcome === ADVISORY_COUNCIL_OUTCOME.SELF_CORRECTED
      ? 'is-self-corrected'
      : summary.outcome === ADVISORY_COUNCIL_OUTCOME.TIMEOUT_CLOSED
        ? 'is-timeout'
        : 'is-escalated';

  const outcomeLabel = t(`advisoryCouncil.banner.outcome.${summary.outcome}`, {
    defaultValue: t('advisoryCouncil.banner.title'),
  });

  const stances = Array.isArray(summary.stances) ? summary.stances : [];

  return (
    <div
      class={`ask-council-banner ${outcomeClass}`}
      data-testid="ask-question-council-banner"
    >
      <button
        type="button"
        class="ask-council-banner-toggle"
        data-testid="ask-question-council-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span class="ask-council-banner-head">
          <span class="ask-council-banner-title">{outcomeLabel}</span>
          <span class="ask-council-banner-tally">
            {t('advisoryCouncil.banner.tally', {
              voted: summary.totalVotes,
              total: summary.eligibleCount,
            })}
          </span>
        </span>
        <span aria-hidden="true">{expanded ? '▴' : '▾'}</span>
      </button>

      {expanded && (
        <div class="ask-council-banner-body" data-testid="ask-question-council-body">
          <div class="ask-council-banner-summary">{summary.summary}</div>
          {stances.map((entry, idx) => (
            <div
              key={`${entry.alias}-${entry.optionIndex}-${idx}`}
              class="ask-council-banner-stance"
              data-testid="ask-question-council-stance"
            >
              {entry.stance
                ? t('advisoryCouncil.banner.stanceWithText', {
                    alias: entry.alias,
                    stance: entry.stance,
                  })
                : t('advisoryCouncil.banner.stanceOption', {
                    alias: entry.alias,
                    option: entry.optionIndex + 1,
                  })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
