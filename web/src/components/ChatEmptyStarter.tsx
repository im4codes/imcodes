/**
 * ChatEmptyStarter — empty main-session onboarding rendered directly with the
 * existing AskQuestion timeline card primitives and styles (zero custom CSS).
 */
import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  AskQuestionOption,
  useAskQuestionFormState,
  type AskQuestionItem,
} from './AskQuestionDialog.js';
import { getChatStarterCards } from './chat-starter-prompts.js';

export interface ChatEmptyStarterProps {
  nonDeveloperMode: boolean;
  disabled?: boolean;
  onSelectPrompt: (prompt: string) => void | boolean | Promise<void | boolean>;
}

const CLICK_LOCK_MS = 600;
const STARTER_RESET_KEY = 'chat-empty-starter';

export function ChatEmptyStarter({
  nonDeveloperMode,
  disabled = false,
  onSelectPrompt,
}: ChatEmptyStarterProps) {
  const { t } = useTranslation();
  const rawInstanceId = useId();
  const radioName = `chat-starter-${rawInstanceId.replace(/[^A-Za-z0-9_-]/gu, '')}`;
  const [locked, setLocked] = useState(false);
  const inFlightRef = useRef(false);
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

  const cards = useMemo(() => getChatStarterCards(nonDeveloperMode), [nonDeveloperMode]);
  const displayQuestions = useMemo<AskQuestionItem[]>(() => [{
    header: t('chat_starter.title'),
    question: t('chat_starter.subtitle'),
    options: cards.map((card, idx) => ({
      label: `${card.icon} ${t(card.titleKey)}`,
      description: t(card.descKey),
      ...(idx === 0 || card.featured ? { recommended: true } : {}),
    })),
  }], [cards, t]);

  const { selections, selectSingleOption } = useAskQuestionFormState(
    STARTER_RESET_KEY,
    displayQuestions,
  );
  const selectedIndex = selections[0]?.values().next().value;
  const question = displayQuestions[0]!;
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
    if (disabled || inFlightRef.current || selectedIndex === undefined) return;
    const card = cards[selectedIndex];
    if (!card) return;
    inFlightRef.current = true;
    setLocked(true);
    try {
      const result = onSelectPrompt(t(card.promptKey));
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
      class="chat-event ask-question-timeline-card ask-question-timeline-card-interactive"
      data-chat-empty="true"
      data-testid="chat-empty-starter"
      aria-label={t('chat_starter.title')}
      style={{ margin: 'auto', width: '100%', boxSizing: 'border-box' }}
      onSubmit={(e) => {
        e.preventDefault();
        handleSubmit();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
          const target = e.target as HTMLElement | null;
          if (target?.tagName === 'BUTTON') return;
          e.preventDefault();
          handleSubmit();
        }
      }}
    >
      <div class="ask-question-timeline-list">
        <div class="ask-question-timeline-item">
          <div class="ask-header ask-question-timeline-header">{question.header}</div>
          <div class="ask-question ask-question-timeline-question">{question.question}</div>
          <div class="ask-options ask-question-timeline-options">
            {question.options?.map((opt, oi) => (
              <AskQuestionOption
                key={cards[oi]!.id}
                label={opt.label}
                description={opt.description}
                multiSelect={false}
                name={radioName}
                selected={Boolean(selections[0]?.has(oi))}
                optionClassName="ask-question-timeline-option"
                onChange={() => selectSingleOption(0, oi)}
              />
            ))}
          </div>
          {disabled && (
            <div class="ask-status ask-status-retained" role="status" data-testid="chat-starter-disconnected">
              {t('chat_starter.disconnected_hint')}
            </div>
          )}
        </div>
      </div>
      <div class="ask-actions ask-question-timeline-actions">
        <button
          type="submit"
          class="ask-btn-submit"
          data-testid="chat-starter-submit"
          disabled={isDisabled || selectedIndex === undefined}
        >
          {t('askQuestion.answer', { defaultValue: 'Answer' })}
        </button>
      </div>
    </form>
  );
}
