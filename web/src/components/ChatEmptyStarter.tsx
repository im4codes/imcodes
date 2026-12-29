/**
 * ChatEmptyStarter — one-click onboarding starter cards rendered only inside
 * an empty main session chat timeline.
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { getChatStarterCards } from './chat-starter-prompts.js';

export interface ChatEmptyStarterProps {
  nonDeveloperMode: boolean;
  disabled?: boolean;
  onSelectPrompt: (prompt: string) => void | boolean | Promise<void | boolean>;
  onOpenIdentitySettings?: () => void;
}

const CLICK_LOCK_MS = 600;

export function ChatEmptyStarter({
  nonDeveloperMode,
  disabled = false,
  onSelectPrompt,
  onOpenIdentitySettings,
}: ChatEmptyStarterProps) {
  const { t } = useTranslation();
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
  const isDisabled = disabled || locked;

  const scheduleUnlock = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      inFlightRef.current = false;
      if (mountedRef.current) setLocked(false);
    }, CLICK_LOCK_MS);
  };

  const handleClick = (promptKey: string) => {
    if (disabled || inFlightRef.current) return;
    inFlightRef.current = true;
    setLocked(true);
    try {
      const result = onSelectPrompt(t(promptKey));
      if (result === false) {
        inFlightRef.current = false;
        setLocked(false);
        return;
      }
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).finally(scheduleUnlock);
        return;
      }
      scheduleUnlock();
    } catch {
      inFlightRef.current = false;
      if (mountedRef.current) setLocked(false);
    }
  };

  return (
    <section
      class="chat-empty-starter"
      data-chat-empty="true"
      data-testid="chat-empty-starter"
      aria-label={t('chat_starter.title')}
    >
      <div class="chat-empty-starter-inner">
        <div class="chat-empty-starter-header">
          <h2 class="chat-empty-starter-title">{t('chat_starter.title')}</h2>
          <p class="chat-empty-starter-subtitle">{t('chat_starter.subtitle')}</p>
        </div>

        <div class="chat-empty-starter-grid">
          {cards.map((card) => (
            <button
              key={card.id}
              type="button"
              class={`chat-empty-starter-card${card.featured ? ' is-featured' : ''}`}
              data-testid={`chat-starter-card-${card.id}`}
              disabled={isDisabled}
              onClick={() => handleClick(card.promptKey)}
            >
              <span class="chat-empty-starter-card-head">
                <span class="chat-empty-starter-card-icon" aria-hidden="true">{card.icon}</span>
                <span class="chat-empty-starter-card-title">{t(card.titleKey)}</span>
                {card.featured && (
                  <span class="chat-empty-starter-badge">{t('chat_starter.recommended_badge')}</span>
                )}
              </span>
              <span class="chat-empty-starter-card-desc">{t(card.descKey)}</span>
            </button>
          ))}
        </div>

        {disabled && (
          <div class="chat-empty-starter-hint" role="status" data-testid="chat-starter-disconnected">
            {t('chat_starter.disconnected_hint')}
          </div>
        )}

        {!nonDeveloperMode && onOpenIdentitySettings && (
          <div class="chat-empty-starter-footer">
            <button
              type="button"
              class="chat-empty-starter-link"
              data-testid="chat-starter-open-identity"
              onClick={onOpenIdentitySettings}
            >
              {t('chat_starter.open_identity_settings')}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
