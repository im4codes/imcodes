import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { ASK_QUESTION_WAIT_MS, ASK_QUESTION_RETENTION_MS } from '@shared/ask-question-timing.js';
import { getAskQuestionSignature, getDefaultAskQuestionSelections, type AskOption, type AskQuestionItem } from '@shared/ask-question-normalize.js';
import type { AskQuestionAdvisoryCouncilSummary } from '@shared/advisory-council.js';
import { fallbackReadableSessionDisplay, isInternalSessionDisplayValue, pickReadableSessionDisplay } from '@shared/session-display.js';
import { getPendingQuestionKey } from '../ask-question-dismiss.js';
import { isSubSessionName } from '../session-list-merge.js';
import { AskQuestionCouncilBanner } from './AskQuestionCouncilBanner.js';

export type { AskOption, AskQuestionItem };
export { getPendingQuestionKey };

export interface PendingQuestion {
  sessionName: string;
  toolUseId: string;
  /** Timeline event ID fallback used when toolUseId is empty (e.g. codex-watcher without a call id). */
  eventId?: string;
  questions: AskQuestionItem[];
  /** ms the model pauses for an answer before self-continuing (drives the countdown). */
  waitMs?: number;
  nonBlocking?: boolean;
  /** Origin kind of this prompt: native tool_use pause vs MCP ask_user vs fallback tool.call. */
  askKind?: 'native' | 'mcp' | 'mcp_fallback';
  /** True once a post-ask idle occurred while still within the blocking wait window. */
  sawPostAskIdle?: boolean;
  /** Optional Advisory Council review summary attached to escalated prompts. */
  advisoryCouncil?: AskQuestionAdvisoryCouncilSummary;
}

export interface AskQuestionDeckItem {
  pending: PendingQuestion;
  onSubmit: (answer: string) => void;
  onDismiss: () => void;
  /** Called only when the countdown retention timer auto-expires (local hide, never sends ask.cancel). */
  onExpire?: () => void;
  sourceServerLabel?: string;
  sourceLabel?: string;
  sourceParentLabel?: string;
  sourceKind?: 'tab' | 'subsession';
  onJumpToSession?: () => void;
}

export interface AskQuestionSourceInfo {
  kind: 'tab' | 'subsession';
  label: string;
  parentLabel?: string;
  serverLabel?: string;
}

function readableSessionFallback(sessionName: string): string {
  const trimmed = sessionName.trim();
  if (!trimmed) return '';
  return !isInternalSessionDisplayValue(trimmed)
    ? trimmed
    : fallbackReadableSessionDisplay(trimmed);
}

/** Resolve human-readable tab/sub-session source identity for AskQuestionDialog. */
export function resolveAskQuestionSource(
  sessionName: string,
  sessions: ReadonlyArray<{ name: string; label?: string | null; project?: string | null }>,
  subSessions: ReadonlyArray<{ sessionName: string; label?: string | null; parentSession?: string | null }>,
  serverName?: string | null,
): AskQuestionSourceInfo {
  const normalizedServerLabel = serverName?.trim() || undefined;
  const serverField = normalizedServerLabel ? { serverLabel: normalizedServerLabel } : {};
  if (isSubSessionName(sessionName)) {
    const sub = subSessions.find((s) => s.sessionName === sessionName);
    const label = pickReadableSessionDisplay([sub?.label], sessionName)
      ?? readableSessionFallback(sessionName);
    const parent = sub?.parentSession
      ? sessions.find((s) => s.name === sub.parentSession)
      : undefined;
    const parentLabel = parent
      ? (pickReadableSessionDisplay([parent.label, parent.project], parent.name)
        ?? readableSessionFallback(parent.name))
      : undefined;
    return parentLabel
      ? { kind: 'subsession', label, parentLabel, ...serverField }
      : { kind: 'subsession', label, ...serverField };
  }
  const main = sessions.find((s) => s.name === sessionName);
  const label = pickReadableSessionDisplay([main?.label, main?.project], sessionName)
    ?? readableSessionFallback(sessionName);
  return { kind: 'tab', label, ...serverField };
}

interface Props {
  pending: PendingQuestion;
  onSubmit: (answer: string) => void;
  onDismiss: () => void;
  /** Called only when the countdown retention timer auto-expires (local hide, never sends ask.cancel). */
  onExpire?: () => void;
  sourceServerLabel?: string;
  sourceLabel?: string;
  sourceParentLabel?: string;
  sourceKind?: 'tab' | 'subsession';
  onJumpToSession?: () => void;
  /** Multi-card list when multiple sessions emit concurrent ask.question prompts. */
  pendingItems?: ReadonlyArray<AskQuestionDeckItem>;
}

const AUTO_DELIVER_HEADER = 'OpenSpec Auto Deliver';
const AUTO_DELIVER_REASON_RE = /Auto Deliver stopped with reason "([^"]+)"/;

function humanizeMachineReason(reason: string): string {
  return reason.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function localizeAskQuestionItem(q: AskQuestionItem, t: (key: string, options?: Record<string, unknown>) => string): AskQuestionItem {
  const match = q.question.match(AUTO_DELIVER_REASON_RE);
  const isAutoDeliverQuestion = q.header === AUTO_DELIVER_HEADER || match !== null;
  if (!isAutoDeliverQuestion) return q;

  const reasonCode = match?.[1] ?? '';
  const reason = reasonCode
    ? t(`openspec.auto.reason.${reasonCode}`, { defaultValue: humanizeMachineReason(reasonCode) })
    : q.question;

  return {
    ...q,
    header: t('openspec.auto.ask.header', { defaultValue: AUTO_DELIVER_HEADER }),
    question: reasonCode
      ? t('openspec.auto.ask.needs_human_question', {
        reason,
        defaultValue: `Auto Deliver needs human input: ${reason}`,
      })
      : q.question,
    options: q.options?.map((opt) => {
      if (opt.label === 'Review the failure and continue manually') {
        return {
          ...opt,
          label: t('openspec.auto.ask.review_continue', { defaultValue: opt.label }),
          description: t('openspec.auto.ask.review_continue_desc', { defaultValue: opt.description ?? '' }),
        };
      }
      if (opt.label === 'Stop here and summarize the current state') {
        return {
          ...opt,
          label: t('openspec.auto.ask.stop_summarize', { defaultValue: opt.label }),
          description: t('openspec.auto.ask.stop_summarize_desc', { defaultValue: opt.description ?? '' }),
        };
      }
      return opt;
    }),
  };
}

export function buildAskQuestionAnswer(
  questions: readonly AskQuestionItem[],
  selections: readonly ReadonlySet<number>[],
  texts: readonly string[],
): string {
  return questions.map((q, qi) => {
    const parts: string[] = [];
    const selectedSet = selections[qi];
    if (q.options && q.options.length > 0 && selectedSet) {
      const selected = [...selectedSet]
        .sort((a, b) => a - b)
        .map((i) => q.options![i]?.label)
        .filter((label): label is string => Boolean(label));
      if (selected.length > 0) parts.push(...selected);
    }
    const customText = texts[qi]?.trim() ?? '';
    if (customText) parts.push(customText);
    const ans = parts.length > 0 ? parts.join(', ') : 'skip';
    return q.header ? `[${q.header}] ${ans}` : ans;
  }).join('\n');
}

export interface AskQuestionOptionProps {
  label: string;
  description?: string;
  multiSelect?: boolean;
  name: string;
  selected: boolean;
  optionClassName?: string;
  onChange: () => void;
}

/** Shared accessible option row for both modal dialogs and inline timeline cards. */
export function AskQuestionOption({
  label,
  description,
  multiSelect,
  name,
  selected,
  optionClassName,
  onChange,
}: AskQuestionOptionProps) {
  const classes = ['ask-option', optionClassName, selected ? 'ask-option-selected' : '']
    .filter(Boolean)
    .join(' ');
  return (
    <label class={classes}>
      <input
        type={multiSelect ? 'checkbox' : 'radio'}
        name={name}
        checked={selected}
        onChange={onChange}
      />
      <span
        class={`ask-option-indicator${multiSelect ? ' is-checkbox' : ' is-radio'}`}
        aria-hidden="true"
      />
      <span class="ask-option-content">
        <span class="ask-option-label">{label}</span>
        {description && <span class="ask-option-desc">{description}</span>}
      </span>
    </label>
  );
}

/** Shared keyboard-accessible clear-selection button for single-select questions. */
export function AskQuestionClearButton({
  visible,
  label,
  onClear,
}: {
  visible: boolean;
  label: string;
  onClear: () => void;
}) {
  if (!visible) return null;
  return (
    <button type="button" class="ask-btn-clear" onClick={onClear}>
      {label}
    </button>
  );
}

interface AskQuestionFormState {
  resetKey: string;
  selections: Array<Set<number>>;
  texts: string[];
}

/**
 * Shared render-synchronized form state for AskQuestionDialog and AskQuestionTimelineCard.
 * Resolves fresh recommended defaults and empty texts synchronously on render whenever
 * `resetKey` changes, eliminating stale-index submits before post-paint effects run.
 */
export function useAskQuestionFormState(
  resetKey: string,
  displayQuestions: readonly AskQuestionItem[],
) {
  const [formState, setFormState] = useState<AskQuestionFormState>(() => ({
    resetKey,
    selections: getDefaultAskQuestionSelections(displayQuestions),
    texts: displayQuestions.map(() => ''),
  }));

  const isFresh = formState.resetKey === resetKey;
  const selections = isFresh ? formState.selections : getDefaultAskQuestionSelections(displayQuestions);
  const texts = isFresh ? formState.texts : displayQuestions.map(() => '');

  useEffect(() => {
    setFormState((prev) => {
      if (prev.resetKey === resetKey) return prev;
      return {
        resetKey,
        selections: getDefaultAskQuestionSelections(displayQuestions),
        texts: displayQuestions.map(() => ''),
      };
    });
  }, [resetKey, displayQuestions]);

  function resolveBase(prev: AskQuestionFormState): { baseSelections: Array<Set<number>>; baseTexts: string[] } {
    if (prev.resetKey === resetKey) {
      return { baseSelections: prev.selections, baseTexts: prev.texts };
    }
    return {
      baseSelections: getDefaultAskQuestionSelections(displayQuestions),
      baseTexts: displayQuestions.map(() => ''),
    };
  }

  function clearQuestionSelection(qi: number) {
    setFormState((prev) => {
      const { baseSelections, baseTexts } = resolveBase(prev);
      const nextSelections = displayQuestions.map((_, idx) => new Set(baseSelections[idx] ?? []));
      if (nextSelections[qi]) nextSelections[qi] = new Set();
      return { resetKey, selections: nextSelections, texts: baseTexts };
    });
  }

  function selectSingleOption(qi: number, oi: number) {
    setFormState((prev) => {
      const { baseSelections, baseTexts } = resolveBase(prev);
      const nextSelections = displayQuestions.map((_, idx) => new Set(baseSelections[idx] ?? []));
      if (nextSelections[qi]) nextSelections[qi] = new Set([oi]);
      return { resetKey, selections: nextSelections, texts: baseTexts };
    });
  }

  function toggleMultiOption(qi: number, oi: number) {
    setFormState((prev) => {
      const { baseSelections, baseTexts } = resolveBase(prev);
      const nextSelections = displayQuestions.map((_, idx) => new Set(baseSelections[idx] ?? []));
      if (nextSelections[qi]) {
        if (nextSelections[qi].has(oi)) nextSelections[qi].delete(oi);
        else nextSelections[qi].add(oi);
      }
      return { resetKey, selections: nextSelections, texts: baseTexts };
    });
  }

  function setQuestionText(qi: number, value: string) {
    setFormState((prev) => {
      const { baseSelections, baseTexts } = resolveBase(prev);
      const nextTexts = displayQuestions.map((_, idx) => (idx === qi ? value : (baseTexts[idx] ?? '')));
      return { resetKey, selections: baseSelections, texts: nextTexts };
    });
  }

  return {
    selections,
    texts,
    clearQuestionSelection,
    selectSingleOption,
    toggleMultiOption,
    setQuestionText,
  };
}

/**
 * Synchronized horizontal scroll-snap pager hook keyed by stable per-item IDs.
 * - Preserves the currently viewed item when background items are appended or removed.
 * - Clamps to the nearest surviving item when the currently viewed item disappears.
 * - Keeps DOM track scrollLeft in sync with activeIndex whenever itemKeys membership changes.
 */
export function useHorizontalPager(itemKeys: ReadonlyArray<string>, scopeKey: string) {
  const [pagerState, setPagerState] = useState<{
    scopeKey: string;
    activeItemKey: string | null;
    fallbackIndex: number;
  }>(() => ({
    scopeKey,
    activeItemKey: itemKeys[0] ?? null,
    fallbackIndex: 0,
  }));
  const trackRef = useRef<HTMLDivElement | null>(null);
  const keysSig = itemKeys.join('\0');
  const prevKeysSigRef = useRef(keysSig);
  const prevScopeKeyRef = useRef(scopeKey);
  const maxIndex = Math.max(0, itemKeys.length - 1);

  let activeIndex = 0;
  let resolvedItemKey: string | null = itemKeys[0] ?? null;
  if (itemKeys.length > 0 && pagerState.scopeKey === scopeKey) {
    const matchedIdx = pagerState.activeItemKey !== null ? itemKeys.indexOf(pagerState.activeItemKey) : -1;
    if (matchedIdx >= 0) {
      activeIndex = matchedIdx;
      resolvedItemKey = itemKeys[matchedIdx]!;
    } else {
      activeIndex = Math.min(Math.max(0, pagerState.fallbackIndex), maxIndex);
      resolvedItemKey = itemKeys[activeIndex] ?? null;
    }
  }

  useEffect(() => {
    setPagerState((prev) => {
      if (
        prev.scopeKey === scopeKey
        && prev.activeItemKey === resolvedItemKey
        && prev.fallbackIndex === activeIndex
      ) {
        return prev;
      }
      return {
        scopeKey,
        activeItemKey: resolvedItemKey,
        fallbackIndex: activeIndex,
      };
    });
  }, [scopeKey, resolvedItemKey, activeIndex]);

  useLayoutEffect(() => {
    const membershipChanged = prevKeysSigRef.current !== keysSig || prevScopeKeyRef.current !== scopeKey;
    prevKeysSigRef.current = keysSig;
    prevScopeKeyRef.current = scopeKey;
    if (!membershipChanged) return;
    const track = trackRef.current;
    if (track && track.clientWidth > 0) {
      const targetLeft = activeIndex * track.clientWidth;
      if (Math.abs(track.scrollLeft - targetLeft) > 1) {
        track.scrollLeft = targetLeft;
      }
    }
  }, [keysSig, scopeKey, activeIndex]);

  function scrollToIndex(nextIndex: number) {
    const clamped = Math.min(Math.max(0, nextIndex), maxIndex);
    setPagerState({
      scopeKey,
      activeItemKey: itemKeys[clamped] ?? null,
      fallbackIndex: clamped,
    });
    const track = trackRef.current;
    if (track && track.clientWidth > 0) {
      if (typeof track.scrollTo === 'function') {
        track.scrollTo({ left: clamped * track.clientWidth, behavior: 'smooth' });
      } else {
        track.scrollLeft = clamped * track.clientWidth;
      }
    }
  }

  function handleTrackScroll() {
    const track = trackRef.current;
    if (!track || track.clientWidth <= 0) return;
    const nextIdx = Math.min(Math.max(0, Math.round(track.scrollLeft / track.clientWidth)), maxIndex);
    const nextKey = itemKeys[nextIdx] ?? null;
    setPagerState((prev) => (
      prev.scopeKey === scopeKey && prev.activeItemKey === nextKey && prev.fallbackIndex === nextIdx
        ? prev
        : { scopeKey, activeItemKey: nextKey, fallbackIndex: nextIdx }
    ));
  }

  return {
    activeIndex,
    trackRef,
    scrollToIndex,
    handleTrackScroll,
  };
}

/** Shared prev/next + counter pill bar used on mobile/narrow viewports when count > 1. */
export function AskQuestionPagerControls({
  activeIndex,
  count,
  prevLabel,
  nextLabel,
  pagerText,
  className,
  onSelect,
}: {
  activeIndex: number;
  count: number;
  prevLabel: string;
  nextLabel: string;
  pagerText: string;
  className?: string;
  onSelect: (index: number) => void;
}) {
  if (count <= 1) return null;
  const classes = ['ask-pager-controls', className].filter(Boolean).join(' ');
  return (
    <div class={classes}>
      <button
        type="button"
        class="ask-pager-btn is-prev"
        aria-label={prevLabel}
        disabled={activeIndex <= 0}
        onClick={() => onSelect(activeIndex - 1)}
      >
        ‹
      </button>
      <div class="ask-pager-status">
        <span class="ask-pager-counter">{pagerText}</span>
        {count <= 6 && (
          <span class="ask-pager-dots" aria-hidden="true">
            {Array.from({ length: count }, (_, idx) => (
              <span
                key={idx}
                class={`ask-pager-dot${idx === activeIndex ? ' is-active' : ''}`}
              />
            ))}
          </span>
        )}
      </div>
      <button
        type="button"
        class="ask-pager-btn is-next"
        aria-label={nextLabel}
        disabled={activeIndex >= count - 1}
        onClick={() => onSelect(activeIndex + 1)}
      >
        ›
      </button>
    </div>
  );
}

function AskQuestionCard({
  item,
  isDeckMulti,
}: {
  item: AskQuestionDeckItem;
  isDeckMulti: boolean;
}) {
  const { pending, onSubmit, onDismiss, onExpire, sourceServerLabel, sourceLabel, sourceParentLabel, sourceKind, onJumpToSession } = item;
  const { t } = useTranslation();
  const { questions } = pending;
  const resolvedKind = sourceKind ?? (isSubSessionName(pending.sessionName) ? 'subsession' : 'tab');
  const displayServerLabel = sourceServerLabel?.trim() || undefined;
  const displaySourceLabel = sourceLabel?.trim() || readableSessionFallback(pending.sessionName) || undefined;
  const displayParentLabel = sourceParentLabel?.trim() || undefined;
  const fullSourceName = displaySourceLabel
    ? [displayServerLabel, displayParentLabel, displaySourceLabel].filter(Boolean).join(' › ')
    : undefined;
  const displayQuestions = useMemo(
    () => questions.map((q) => localizeAskQuestionItem(q, t)),
    [questions, t],
  );
  const questionsSignature = useMemo(
    () => getAskQuestionSignature(displayQuestions),
    [displayQuestions],
  );

  // ── Countdown / retention phases ──────────────────────────────────────────
  // Phase 1 (≤ waitMs): the model is PAUSED waiting — answering steers it in the
  // same turn. Phase 2 (next ASK_QUESTION_RETENTION_MS): the model self-continued
  // but the card lingers so the user can force-interrupt with a different choice.
  // After that, the card auto-dismisses.
  const waitMs = typeof pending.waitMs === 'number' && pending.waitMs > 0 ? pending.waitMs : ASK_QUESTION_WAIT_MS;
  const totalMs = waitMs + ASK_QUESTION_RETENTION_MS;
  const cardKey = getPendingQuestionKey(pending.sessionName, pending.toolUseId, pending.eventId);
  const startedAtRef = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    startedAtRef.current = Date.now();
    setNow(Date.now());
  }, [cardKey]);
  useEffect(() => {
    if (pending.nonBlocking) return;
    const sync = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      setNow(Date.now());
    };
    const id = setInterval(sync, 1000);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', sync);
    return () => {
      clearInterval(id);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', sync);
    };
  }, [pending.nonBlocking]);
  const elapsed = now - startedAtRef.current;
  const expired = !pending.nonBlocking && elapsed >= totalMs;
  useEffect(() => {
    if (expired) (onExpire ?? onDismiss)();
  }, [expired]); // eslint-disable-line react-hooks/exhaustive-deps
  const inWaitPhase = elapsed < waitMs;
  const waitRemainSec = Math.max(0, Math.ceil((waitMs - elapsed) / 1000));
  const retentionRemainSec = Math.max(0, Math.ceil((totalMs - elapsed) / 1000));

  const resetKey = `${cardKey}\0${questionsSignature}`;
  const {
    selections,
    texts,
    clearQuestionSelection,
    selectSingleOption,
    toggleMultiOption,
    setQuestionText,
  } = useAskQuestionFormState(resetKey, displayQuestions);
  const questionKeys = useMemo(
    () => displayQuestions.map((_, idx) => String(idx)),
    [displayQuestions],
  );
  const questionPager = useHorizontalPager(questionKeys, resetKey);

  function buildAnswer(): string {
    return buildAskQuestionAnswer(displayQuestions, selections, texts);
  }

  function renderQuestionBlock(q: AskQuestionItem, qi: number) {
    return (
      <div key={qi} class="ask-question-block">
        {q.header && <div class="ask-header">{q.header}</div>}
        <div class="ask-question">{q.question}</div>
        {q.options && q.options.length > 0 && (
          <>
            <div class="ask-options">
              {q.options.map((opt, oi) => (
                <AskQuestionOption
                  key={oi}
                  label={opt.label}
                  description={opt.description}
                  multiSelect={q.multiSelect}
                  name={`ask-modal-${pending.sessionName}-${pending.toolUseId || pending.eventId || '0'}-${qi}`}
                  selected={Boolean(selections[qi]?.has(oi))}
                  onChange={() => {
                    if (q.multiSelect) toggleMultiOption(qi, oi);
                    else selectSingleOption(qi, oi);
                  }}
                />
              ))}
            </div>
            <AskQuestionClearButton
              visible={!q.multiSelect && (selections[qi]?.size ?? 0) > 0}
              label={t('askQuestion.clearSelection', { defaultValue: 'Clear selection' })}
              onClear={() => clearQuestionSelection(qi)}
            />
          </>
        )}
        <input
          class="ask-custom-input"
          type="text"
          placeholder={q.options && q.options.length > 0
            ? t('askQuestion.customPlaceholder', { defaultValue: 'Custom / extra (optional)' })
            : t('askQuestion.answerPlaceholder', { defaultValue: 'Your answer' })}
          value={texts[qi] ?? ''}
          onInput={(e) => {
            setQuestionText(qi, (e.target as HTMLInputElement).value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              onSubmit(buildAnswer());
            }
          }}
        />
      </div>
    );
  }

  const isMultiQuestions = displayQuestions.length > 1;
  const dialogClasses = [
    'ask-dialog',
    isDeckMulti ? 'in-deck' : '',
    isMultiQuestions ? 'is-multi-questions' : '',
  ].filter(Boolean).join(' ');

  return (
    <div class={dialogClasses} data-tool-use-id={pending.toolUseId} data-card-key={cardKey}>
      {(fullSourceName || onJumpToSession) && (
        <div class="ask-source-bar">
          {fullSourceName && (
            <div class="ask-source-info">
              <span class={`ask-source-kind${resolvedKind === 'subsession' ? ' is-subsession' : ''}`}>
                {resolvedKind === 'subsession'
                  ? t('askQuestion.fromSubSession', { defaultValue: 'From sub-session' })
                  : t('askQuestion.fromTab', { defaultValue: 'From tab' })}
              </span>
              <span class="ask-source-name" title={fullSourceName}>
                {fullSourceName}
              </span>
            </div>
          )}
          {onJumpToSession && (
            <button type="button" class="ask-btn-jump" onClick={onJumpToSession}>
              {t('askQuestion.goToSession', { defaultValue: 'Go to chat' })}
            </button>
          )}
        </div>
      )}
      <div class={`ask-status ${inWaitPhase ? 'ask-status-waiting' : 'ask-status-retained'}`}>
        {pending.nonBlocking ? t('askQuestion.nonBlocking') : inWaitPhase
          ? t('askQuestion.waiting', {
            seconds: waitRemainSec,
            defaultValue: `Waiting for your answer — the model continues on its own in ${waitRemainSec}s`,
          })
          : t('askQuestion.retained', {
            seconds: retentionRemainSec,
            defaultValue: `The model already continued — you can still interrupt it (${retentionRemainSec}s)`,
          })}
      </div>
      <AskQuestionCouncilBanner summary={pending.advisoryCouncil} />
      {isMultiQuestions ? (
        <>
          <AskQuestionPagerControls
            className="ask-question-pager"
            activeIndex={questionPager.activeIndex}
            count={displayQuestions.length}
            prevLabel={t('askQuestion.prevQuestion', { defaultValue: 'Previous question' })}
            nextLabel={t('askQuestion.nextQuestion', { defaultValue: 'Next question' })}
            pagerText={t('askQuestion.questionPager', {
              current: questionPager.activeIndex + 1,
              total: displayQuestions.length,
              defaultValue: `${questionPager.activeIndex + 1} / ${displayQuestions.length}`,
            })}
            onSelect={questionPager.scrollToIndex}
          />
          <div
            class="ask-questions-grid is-multi"
            ref={questionPager.trackRef}
            data-active-index={questionPager.activeIndex}
            onScroll={questionPager.handleTrackScroll}
          >
            {displayQuestions.map((q, qi) => renderQuestionBlock(q, qi))}
          </div>
        </>
      ) : (
        displayQuestions.map((q, qi) => renderQuestionBlock(q, qi))
      )}
      <div class="ask-actions">
        <button class="ask-btn-cancel" onClick={onDismiss}>
          {t('askQuestion.dismiss', { defaultValue: 'Dismiss' })}
        </button>
        <button class="ask-btn-submit" onClick={() => onSubmit(buildAnswer())}>
          {pending.nonBlocking || inWaitPhase
            ? t('askQuestion.answer', { defaultValue: 'Answer' })
            : t('askQuestion.interrupt', { defaultValue: 'Interrupt with this' })}
        </button>
      </div>
    </div>
  );
}

export function AskQuestionDialog(props: Props) {
  const { t } = useTranslation();
  const items: ReadonlyArray<AskQuestionDeckItem> = props.pendingItems && props.pendingItems.length > 0
    ? props.pendingItems
    : [{
      pending: props.pending,
      onSubmit: props.onSubmit,
      onDismiss: props.onDismiss,
      onExpire: props.onExpire,
      sourceServerLabel: props.sourceServerLabel,
      sourceLabel: props.sourceLabel,
      sourceParentLabel: props.sourceParentLabel,
      sourceKind: props.sourceKind,
      onJumpToSession: props.onJumpToSession,
    }];
  const isMultiCards = items.length > 1;
  const deckItemKeys = useMemo(
    () => items.map((i) => getPendingQuestionKey(i.pending.sessionName, i.pending.toolUseId, i.pending.eventId)),
    [items],
  );
  const deckPager = useHorizontalPager(deckItemKeys, 'deck');

  return (
    <div
      class={`ask-dialog-overlay${isMultiCards ? ' has-multi-cards' : ''}`}
    >
      <div class={isMultiCards ? 'ask-dialog-deck is-multi-cards' : 'ask-dialog-deck-single'}>
        {isMultiCards && (
          <AskQuestionPagerControls
            className="ask-deck-pager"
            activeIndex={deckPager.activeIndex}
            count={items.length}
            prevLabel={t('askQuestion.prevCard', { defaultValue: 'Previous prompt' })}
            nextLabel={t('askQuestion.nextCard', { defaultValue: 'Next prompt' })}
            pagerText={t('askQuestion.questionPager', {
              current: deckPager.activeIndex + 1,
              total: items.length,
              defaultValue: `${deckPager.activeIndex + 1} / ${items.length}`,
            })}
            onSelect={deckPager.scrollToIndex}
          />
        )}
        <div
          class={isMultiCards ? 'ask-deck-track' : 'ask-deck-single-track'}
          ref={isMultiCards ? deckPager.trackRef : undefined}
          data-active-index={isMultiCards ? deckPager.activeIndex : undefined}
          onScroll={isMultiCards ? deckPager.handleTrackScroll : undefined}
        >
          {items.map((item) => {
            const cardKey = getPendingQuestionKey(item.pending.sessionName, item.pending.toolUseId, item.pending.eventId);
            return (
              <AskQuestionCard key={cardKey} item={item} isDeckMulti={isMultiCards} />
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function AskQuestionDialogDeck({ items }: { items: ReadonlyArray<AskQuestionDeckItem> }) {
  if (items.length === 0) return null;
  const first = items[0];
  return (
    <AskQuestionDialog
      pending={first.pending}
      onSubmit={first.onSubmit}
      onDismiss={first.onDismiss}
      onExpire={first.onExpire}
      sourceServerLabel={first.sourceServerLabel}
      sourceLabel={first.sourceLabel}
      sourceParentLabel={first.sourceParentLabel}
      sourceKind={first.sourceKind}
      onJumpToSession={first.onJumpToSession}
      pendingItems={items}
    />
  );
}
