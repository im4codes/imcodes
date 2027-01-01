/**
 * ChatEmptyStarter — skippable 3-question onboarding series split across 2
 * compact steps (`1 / 2`: Q1 role + Q2 tone; `2 / 2`: Q3 demo) using the
 * existing AskQuestion timeline card primitives and styles (zero custom CSS).
 *
 * Submitting from Step 2 sends a single message whose visible portion shows
 * only the user's clean natural answers while hidden directives ask the LLM to
 * save Q1+Q2 into `user` identity via MCP `session_identity_set`
 * (`identityScope: "user"`, `append: true`). Selecting Q1=`dev` also turns
 * Developer Mode ON.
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
  hasStarterDevScenarioSelected,
} from './chat-starter-prompts.js';
import { OpcChairmanOnboardingCard } from './opc/OpcChairmanOnboardingCard.js';

export interface ChatEmptyStarterProps {
  sessionId?: string | null;
  mode?: 'generic' | 'opc_chairman';
  chairmanName?: string;
  nonDeveloperMode: boolean;
  disabled?: boolean;
  onSelectPrompt: (prompt: string) => void | boolean | Promise<void | boolean>;
  onSetNonDeveloperMode?: (enabled: boolean) => void | Promise<void>;
  onSkip?: () => void;
}

const CLICK_LOCK_MS = 600;

export function ChatEmptyStarter(props: ChatEmptyStarterProps) {
  if (props.mode === 'opc_chairman') {
    return (
      <OpcChairmanOnboardingCard
        chairmanName={props.chairmanName}
        disabled={props.disabled}
        onSelectPrompt={props.onSelectPrompt}
        onSkip={props.onSkip}
      />
    );
  }
  return <ChatEmptyStarterGeneric {...props} />;
}

function ChatEmptyStarterGeneric({
  sessionId,
  nonDeveloperMode,
  disabled = false,
  onSelectPrompt,
  onSetNonDeveloperMode,
  onSkip,
}: ChatEmptyStarterProps) {
  const { t } = useTranslation();
  const rawInstanceId = useId();
  const radioPrefix = `chat-starter-${rawInstanceId.replace(/[^A-Za-z0-9_-]/gu, '')}`;
  const [locked, setLocked] = useState(false);
  const [saveError, setSaveError] = useState('');
  const inFlightRef = useRef(false);
  const submitAttemptRef = useRef(0);
  const composingRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const disabledRef = useRef(disabled);
  const onSelectPromptRef = useRef(onSelectPrompt);
  const onSetNonDeveloperModeRef = useRef(onSetNonDeveloperMode);

  disabledRef.current = disabled;
  onSelectPromptRef.current = onSelectPrompt;
  onSetNonDeveloperModeRef.current = onSetNonDeveloperMode;

  const invalidatePendingSubmit = () => {
    submitAttemptRef.current += 1;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    inFlightRef.current = false;
    if (mountedRef.current) setLocked(false);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitAttemptRef.current += 1;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  // Anchor the mode used for this starter session once onboarding itself
  // triggers a switch to Developer Mode. `usePref.save` mutates
  // `nonDeveloperMode` synchronously before the PUT settles (and stays false
  // if no confirmed value exists to roll back), so without anchoring,
  // `resetKey` would flip `non-dev -> dev`, wipe the user's Q1/Q2/Q3 answers
  // to dev defaults (`technical` + `browser_bing`), and skip retrying the
  // failed preference write.
  const pendingDevModeRef = useRef<{
    sessionId: string | null | undefined;
    baseNonDeveloperMode: boolean;
    confirmed: boolean;
    attemptId: number;
  } | null>(null);
  const anchoredDevMode = pendingDevModeRef.current?.sessionId === sessionId
    ? pendingDevModeRef.current
    : null;
  const effectiveNonDeveloperMode = anchoredDevMode
    ? anchoredDevMode.baseNonDeveloperMode
    : nonDeveloperMode;

  const questionDefs = useMemo(
    () => getChatStarterSeriesQuestions(effectiveNonDeveloperMode),
    [effectiveNonDeveloperMode],
  );
  const questionKeys = useMemo(() => questionDefs.map((q) => q.id), [questionDefs]);
  const resetKey = `${sessionId ?? ''}:${effectiveNonDeveloperMode ? 'non-dev' : 'dev'}`;

  useEffect(() => {
    return () => {
      pendingDevModeRef.current = null;
      invalidatePendingSubmit();
      if (mountedRef.current) setSaveError('');
    };
  }, [sessionId]);

  useEffect(() => {
    if (disabled) {
      invalidatePendingSubmit();
    }
  }, [disabled]);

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

  const [stepState, setStepState] = useState<{ resetKey: string; step: 0 | 1 }>(() => ({
    resetKey,
    step: 0,
  }));
  const step: 0 | 1 = stepState.resetKey === resetKey ? stepState.step : 0;
  const setStep = (next: 0 | 1) => setStepState({ resetKey, step: next });

  useEffect(() => {
    setStepState((prev) => (prev.resetKey === resetKey ? prev : { resetKey, step: 0 }));
  }, [resetKey]);

  const visibleIndices = useMemo(
    () => (step === 0 ? [0, 1] : [2]).filter((idx) => idx < displayQuestions.length),
    [step, displayQuestions.length],
  );
  const isMultiQuestionStep = visibleIndices.length > 1;
  const activeStepKeys = useMemo(
    () => visibleIndices.map((idx) => questionKeys[idx] ?? '').filter(Boolean),
    [visibleIndices, questionKeys],
  );
  const pagerResetKey = `${resetKey}:step-${step}`;
  const pager = useHorizontalPager(activeStepKeys, pagerResetKey);

  const hasAnyAnswer = displayQuestions.some(
    (_, qi) => (selections[qi]?.size ?? 0) > 0 || Boolean(texts[qi]?.trim()),
  );
  const isDisabled = disabled || locked;

  const isAttemptCurrent = (attemptId: number): boolean => (
    submitAttemptRef.current === attemptId
    && mountedRef.current
    && !disabledRef.current
  );

  const unlockNow = (attemptId?: number) => {
    if (attemptId !== undefined && submitAttemptRef.current !== attemptId) return;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    inFlightRef.current = false;
    if (mountedRef.current) setLocked(false);
  };

  const scheduleUnlock = (attemptId: number) => {
    if (submitAttemptRef.current !== attemptId) return;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      if (submitAttemptRef.current !== attemptId) return;
      timerRef.current = null;
      inFlightRef.current = false;
      if (mountedRef.current) setLocked(false);
    }, CLICK_LOCK_MS);
  };

  const dispatchPrompt = (attemptId: number, prompt: string) => {
    if (!isAttemptCurrent(attemptId) || !prompt.trim()) {
      unlockNow(attemptId);
      return;
    }
    try {
      const result = onSelectPromptRef.current(prompt);
      if (result === false) {
        unlockNow(attemptId);
        return;
      }
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).then(
          (resolved) => {
            if (!isAttemptCurrent(attemptId)) {
              unlockNow(attemptId);
              return;
            }
            if (resolved === false) {
              unlockNow(attemptId);
            } else {
              scheduleUnlock(attemptId);
            }
          },
          () => {
            unlockNow(attemptId);
          },
        );
        return;
      }
      scheduleUnlock(attemptId);
    } catch {
      unlockNow(attemptId);
    }
  };

  const handleSkip = () => {
    pendingDevModeRef.current = null;
    invalidatePendingSubmit();
    onSkip?.();
  };

  const handleNext = () => {
    if (disabledRef.current || inFlightRef.current) return;
    // Clear composition guard in case an unmounted Step 1 input never emits compositionend.
    composingRef.current = false;
    setStep(1);
  };

  const handleBack = () => {
    if (inFlightRef.current) return;
    composingRef.current = false;
    setStep(0);
  };

  const handleAdvanceOrSubmit = () => {
    if (step === 0) {
      handleNext();
    } else {
      handleSubmit();
    }
  };

  const handleSubmit = () => {
    if (disabledRef.current || inFlightRef.current || !hasAnyAnswer) return;
    const prompt = buildStarterSeriesPrompt({
      questions: questionDefs,
      selections,
      texts,
      t,
    });
    if (!prompt.trim()) return;

    const currentAnchor = pendingDevModeRef.current?.sessionId === sessionId
      ? pendingDevModeRef.current
      : null;
    const devModeConfirmed = currentAnchor?.confirmed === true;
    const shouldEnableDevMode = effectiveNonDeveloperMode
      && !devModeConfirmed
      && hasStarterDevScenarioSelected(questionDefs, selections);
    const attemptId = ++submitAttemptRef.current;

    inFlightRef.current = true;
    setLocked(true);
    if (saveError) setSaveError('');

    if (!shouldEnableDevMode || !onSetNonDeveloperModeRef.current) {
      dispatchPrompt(attemptId, prompt);
      return;
    }

    pendingDevModeRef.current = {
      sessionId,
      baseNonDeveloperMode: effectiveNonDeveloperMode,
      confirmed: false,
      attemptId,
    };

    const markDevModeConfirmed = (confirmedAttemptId: number) => {
      const active = pendingDevModeRef.current;
      if (active && active.sessionId === sessionId && active.attemptId === confirmedAttemptId) {
        pendingDevModeRef.current = {
          ...active,
          confirmed: true,
        };
      }
    };

    let syncResult: void | Promise<void>;
    try {
      syncResult = onSetNonDeveloperModeRef.current(false);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (isAttemptCurrent(attemptId)) {
        setSaveError(t('chat_starter.dev_mode_save_failed', { error: detail }));
      }
      unlockNow(attemptId);
      return;
    }

    if (syncResult && typeof (syncResult as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(syncResult).then(
        () => {
          if (!isAttemptCurrent(attemptId)) {
            unlockNow(attemptId);
            return;
          }
          markDevModeConfirmed(attemptId);
          dispatchPrompt(attemptId, prompt);
        },
        (err: unknown) => {
          const detail = err instanceof Error ? err.message : String(err);
          if (isAttemptCurrent(attemptId)) {
            setSaveError(t('chat_starter.dev_mode_save_failed', { error: detail }));
          }
          unlockNow(attemptId);
        },
      );
      return;
    }

    markDevModeConfirmed(attemptId);
    dispatchPrompt(attemptId, prompt);
  };

  return (
    <form
      class={`chat-event ask-question-timeline-card ask-question-timeline-card-interactive${isMultiQuestionStep ? ' is-multi-questions' : ''}`}
      data-chat-empty="true"
      data-starter-step={step + 1}
      data-testid="chat-empty-starter"
      aria-label={t('chat_starter.title')}
      style={{ margin: 'auto', width: '100%', boxSizing: 'border-box' }}
      onSubmit={(e) => {
        e.preventDefault();
        if (composingRef.current) return;
        handleAdvanceOrSubmit();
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
        handleAdvanceOrSubmit();
      }}
    >
      <span
        class="ask-question-timeline-header ask-pager-counter"
        data-testid="chat-starter-step-indicator"
      >
        {t('chat_starter.step_indicator', { current: step + 1, total: 2 })}
      </span>
      {isMultiQuestionStep && (
        <AskQuestionPagerControls
          className="ask-question-pager"
          activeIndex={pager.activeIndex}
          count={visibleIndices.length}
          prevLabel={t('askQuestion.prevQuestion', { defaultValue: 'Previous question' })}
          nextLabel={t('askQuestion.nextQuestion', { defaultValue: 'Next question' })}
          pagerText={t('askQuestion.questionPager', {
            current: pager.activeIndex + 1,
            total: visibleIndices.length,
            defaultValue: `${pager.activeIndex + 1} / ${visibleIndices.length}`,
          })}
          onSelect={pager.scrollToIndex}
        />
      )}
      <div
        class={`ask-question-timeline-list${isMultiQuestionStep ? ' ask-questions-grid is-multi' : ''}`}
        ref={isMultiQuestionStep ? pager.trackRef : undefined}
        data-active-index={isMultiQuestionStep ? pager.activeIndex : undefined}
        onScroll={isMultiQuestionStep ? pager.handleTrackScroll : undefined}
      >
        {visibleIndices.map((qi) => {
          const q = displayQuestions[qi]!;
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
                      handleAdvanceOrSubmit();
                    }
                  }
                }}
              />
            </div>
          );
        })}
      </div>
      {disabled && (
        <div key="disconnected" class="ask-status ask-status-retained" role="status" data-testid="chat-starter-disconnected">
          {t('chat_starter.disconnected_hint')}
        </div>
      )}
      {saveError && (
        <div key="error" class="ask-status ask-status-retained" role="alert" data-testid="chat-starter-error">
          {saveError}
        </div>
      )}
      <div key="actions" class="ask-actions ask-question-timeline-actions">
        {onSkip && (
          <button
            type="button"
            class="ask-btn-cancel"
            data-testid="chat-starter-skip"
            onClick={handleSkip}
          >
            {t('chat_starter.skip')}
          </button>
        )}
        {step === 0 ? (
          <button
            type="button"
            class="ask-btn-submit"
            data-testid="chat-starter-next"
            disabled={isDisabled}
            onClick={handleNext}
          >
            {t('chat_starter.next')}
          </button>
        ) : (
          <>
            <button
              type="button"
              class="ask-btn-cancel"
              data-testid="chat-starter-back"
              disabled={locked}
              onClick={handleBack}
            >
              {t('chat_starter.back')}
            </button>
            <button
              type="submit"
              class="ask-btn-submit"
              data-testid="chat-starter-submit"
              disabled={isDisabled || !hasAnyAnswer}
            >
              {t('chat_starter.submit')}
            </button>
          </>
        )}
      </div>
    </form>
  );
}
