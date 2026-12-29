/**
 * ChatEmptyStarter — skippable 3-question onboarding series rendered directly
 * with the existing multi-question AskQuestion timeline card primitives and
 * styles (zero custom CSS).
 */
import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  AskQuestionOption,
  AskQuestionPagerControls,
  useAskQuestionFormState,
  useHorizontalPager,
  type AskQuestionItem,
} from './AskQuestionDialog.js';
import {
  buildStarterSeriesPrompt,
  getChatStarterSeriesQuestions,
} from './chat-starter-prompts.js';

export interface ChatEmptyStarterProps {
  sessionId?: string | null;
  nonDeveloperMode: boolean;
  disabled?: boolean;
  onSelectPrompt: (prompt: string) => void | boolean | Promise<void | boolean>;
  onSkip?: () => void;
}

const CLICK_LOCK_MS = 600;

export function ChatEmptyStarter({
  sessionId,
  nonDeveloperMode,
  disabled = false,
  onSelectPrompt,
  onSkip,
}: ChatEmptyStarterProps) {
  const { t } = useTranslation();
  const rawInstanceId = useId();
  const radioPrefix = `chat-starter-${rawInstanceId.replace(/[^A-Za-z0-9_-]/gu, '')}`;
  const [locked, setLocked] = useState(false);
  const inFlightRef = useRef(false);
  const composingRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const questionDefs = useMemo(
    () => getChatStarterSeriesQuestions(nonDeveloperMode),
    [nonDeveloperMode],
  );
  const questionKeys = useMemo(() => questionDefs.map((q) => q.id), [questionDefs]);
  const resetKey = `${sessionId ?? ''}:${nonDeveloperMode ? 'non-dev' : 'dev'}`;

  const displayQuestions = useMemo<AskQuestionItem[]>(
    () => questionDefs.map((qDef) => ({
      header: t(qDef.headerKey),
      question: t(qDef.questionKey),
      options: qDef.options.map((opt) => ({
        label: opt.icon ? `${opt.icon} ${t(opt.labelKey)}` : t(opt.labelKey),
        description: t(opt.descKey),
        ...(opt.recommended ? { recommended: true } : {}),
      })),
    })),
    [questionDefs, t],
  );

  const {
    selections,
    texts,
    selectSingleOption,
    setQuestionText,
  } = useAskQuestionFormState(resetKey, displayQuestions);
  const pager = useHorizontalPager(questionKeys, resetKey);

  const hasAnyAnswer = displayQuestions.some(
    (_, qi) => (selections[qi]?.size ?? 0) > 0 || Boolean(texts[qi]?.trim()),
  );
  const isDisabled = disabled || locked;

  const unlockNow = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    inFlightRef.current = false;
    if (mountedRef.current) setLocked(false);
  };

  const scheduleUnlock = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      inFlightRef.current = false;
      if (mountedRef.current) setLocked(false);
    }, CLICK_LOCK_MS);
  };

  const handleSubmit = () => {
    if (disabled || inFlightRef.current || !hasAnyAnswer) return;
    const prompt = buildStarterSeriesPrompt({
      questions: questionDefs,
      selections,
      texts,
      t,
    });
    if (!prompt.trim()) return;
    inFlightRef.current = true;
    setLocked(true);
    try {
      const result = onSelectPrompt(prompt);
      if (result === false) {
        unlockNow();
        return;
      }
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).then(
          (resolved) => {
            if (resolved === false) unlockNow();
            else scheduleUnlock();
          },
          () => {
            unlockNow();
          },
        );
        return;
      }
      scheduleUnlock();
    } catch {
      unlockNow();
    }
  };

  return (
    <form
      class="chat-event ask-question-timeline-card ask-question-timeline-card-interactive is-multi-questions"
      data-chat-empty="true"
      data-testid="chat-empty-starter"
      aria-label={t('chat_starter.title')}
      style={{ margin: 'auto', width: '100%', boxSizing: 'border-box' }}
      onSubmit={(e) => {
        e.preventDefault();
        if (composingRef.current) return;
        handleSubmit();
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter') return;
        if (e.isComposing || e.keyCode === 229 || composingRef.current) {
          e.preventDefault();
          return;
        }
        const target = e.target as HTMLElement | null;
        if (target?.tagName === 'BUTTON') return;
        e.preventDefault();
        handleSubmit();
      }}
    >
      <AskQuestionPagerControls
        className="ask-question-pager"
        activeIndex={pager.activeIndex}
        count={displayQuestions.length}
        prevLabel={t('askQuestion.prevQuestion', { defaultValue: 'Previous question' })}
        nextLabel={t('askQuestion.nextQuestion', { defaultValue: 'Next question' })}
        pagerText={t('askQuestion.questionPager', {
          current: pager.activeIndex + 1,
          total: displayQuestions.length,
          defaultValue: `${pager.activeIndex + 1} / ${displayQuestions.length}`,
        })}
        onSelect={pager.scrollToIndex}
      />
      <div
        class="ask-question-timeline-list ask-questions-grid is-multi"
        ref={pager.trackRef}
        data-active-index={pager.activeIndex}
        onScroll={pager.handleTrackScroll}
      >
        {displayQuestions.map((q, qi) => {
          const qDef = questionDefs[qi]!;
          const radioName = `${radioPrefix}-${qDef.id}`;
          return (
            <div class="ask-question-timeline-item" key={qDef.id} data-starter-question={qDef.id}>
              <div class="ask-header ask-question-timeline-header">{q.header}</div>
              <div class="ask-question ask-question-timeline-question">{q.question}</div>
              <div class="ask-options ask-question-timeline-options">
                {q.options?.map((opt, oi) => (
                  <AskQuestionOption
                    key={qDef.options[oi]!.id}
                    label={opt.label}
                    description={opt.description}
                    multiSelect={false}
                    name={radioName}
                    selected={Boolean(selections[qi]?.has(oi))}
                    optionClassName="ask-question-timeline-option"
                    onChange={() => selectSingleOption(qi, oi)}
                  />
                ))}
              </div>
              <input
                class="ask-custom-input ask-question-timeline-input"
                type="text"
                data-testid={`chat-starter-input-${qDef.id}`}
                placeholder={t('askQuestion.customPlaceholder', { defaultValue: 'Custom / extra (optional)' })}
                value={texts[qi] ?? ''}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={() => { composingRef.current = false; }}
                onInput={(e) => setQuestionText(qi, (e.target as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!e.isComposing && e.keyCode !== 229 && !composingRef.current) {
                      handleSubmit();
                    }
                  }
                }}
              />
            </div>
          );
        })}
      </div>
      {disabled && (
        <div class="ask-status ask-status-retained" role="status" data-testid="chat-starter-disconnected">
          {t('chat_starter.disconnected_hint')}
        </div>
      )}
      <div class="ask-actions ask-question-timeline-actions">
        {onSkip && (
          <button
            type="button"
            class="ask-btn-cancel"
            data-testid="chat-starter-skip"
            onClick={onSkip}
          >
            {t('chat_starter.skip')}
          </button>
        )}
        <button
          type="submit"
          class="ask-btn-submit"
          data-testid="chat-starter-submit"
          disabled={isDisabled || !hasAnyAnswer}
        >
          {t('chat_starter.submit')}
        </button>
      </div>
    </form>
  );
}
