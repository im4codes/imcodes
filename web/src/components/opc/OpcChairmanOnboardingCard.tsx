/**
 * Streamlined 1-step Chairman's Office onboarding card for OPC 2.0 One-Person
 * Group root sessions. Reuses existing AskQuestion card primitives and saves
 * reporting/approval preferences once at the account level.
 */
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { AskQuestionOption } from '../AskQuestionDialog.js';
import {
  buildOpcChairmanOnboardingPrompt,
  OPC_CHAIRMAN_APPROVAL_HABIT_IDS,
  OPC_CHAIRMAN_REPORT_STYLE_IDS,
  type OpcChairmanApprovalHabitId,
  type OpcChairmanReportStyleId,
} from './opc-onboarding-gate.js';

export interface OpcChairmanOnboardingCardProps {
  chairmanName?: string;
  disabled?: boolean;
  onSelectPrompt: (prompt: string) => void | boolean | Promise<void | boolean>;
  onSkip?: () => void;
}

export function OpcChairmanOnboardingCard({
  chairmanName,
  disabled = false,
  onSelectPrompt,
  onSkip,
}: OpcChairmanOnboardingCardProps) {
  const { t } = useTranslation();
  const rawInstanceId = useId();
  const radioPrefix = `opc-chairman-${rawInstanceId.replace(/[^A-Za-z0-9_-]/gu, '')}`;
  const [reportStyle, setReportStyle] = useState<OpcChairmanReportStyleId>('concise');
  const [approvalHabit, setApprovalHabit] = useState<OpcChairmanApprovalHabitId>('auto_high_risk');
  const [customText, setCustomText] = useState('');
  const [locked, setLocked] = useState(false);
  const composingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleSubmit = () => {
    if (disabled || locked) return;
    const prompt = buildOpcChairmanOnboardingPrompt({
      reportStyle,
      approvalHabit,
      customText,
      t,
    });
    if (!prompt.trim()) return;
    setLocked(true);
    try {
      const result = onSelectPrompt(prompt);
      if (result === false) {
        if (mountedRef.current) setLocked(false);
        return;
      }
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).then(
          (resolved) => {
            if (resolved === false && mountedRef.current) setLocked(false);
          },
          () => {
            if (mountedRef.current) setLocked(false);
          },
        );
      }
    } catch {
      if (mountedRef.current) setLocked(false);
    }
  };

  return (
    <form
      class="chat-event ask-question-timeline-card ask-question-timeline-card-interactive opc-chairman-starter-card"
      data-chat-empty="true"
      data-starter-mode="opc_chairman"
      data-testid="opc-chairman-starter"
      aria-label={t('chat_starter.opc_chairman.title')}
      style={{ margin: 'auto', width: '100%', boxSizing: 'border-box' }}
      onSubmit={(e) => {
        e.preventDefault();
        if (composingRef.current) return;
        handleSubmit();
      }}
    >
      <div class="ask-header ask-question-timeline-header">
        {chairmanName || t('chat_starter.opc_chairman.title')}
      </div>
      <div class="opc-muted" style={{ marginBottom: '10px' }}>
        {t('chat_starter.opc_chairman.subtitle')}
      </div>

      <div class="ask-question-timeline-list">
        <div class="ask-question-timeline-item" data-starter-question="report_style">
          <div class="ask-header ask-question-timeline-header">
            {t('chat_starter.opc_chairman.report_style.header')}
          </div>
          <div class="ask-question ask-question-timeline-question">
            {t('chat_starter.opc_chairman.report_style.question')}
          </div>
          <div class="ask-options ask-question-timeline-options">
            {OPC_CHAIRMAN_REPORT_STYLE_IDS.map((id) => (
              <AskQuestionOption
                key={id}
                label={t(`chat_starter.opc_chairman.report_style.options.${id}.label`)}
                description={t(`chat_starter.opc_chairman.report_style.options.${id}.desc`)}
                multiSelect={false}
                name={`${radioPrefix}-report`}
                selected={reportStyle === id}
                optionClassName="ask-question-timeline-option"
                onChange={() => setReportStyle(id)}
              />
            ))}
          </div>
        </div>

        <div class="ask-question-timeline-item" data-starter-question="approval_habit">
          <div class="ask-header ask-question-timeline-header">
            {t('chat_starter.opc_chairman.approval_habit.header')}
          </div>
          <div class="ask-question ask-question-timeline-question">
            {t('chat_starter.opc_chairman.approval_habit.question')}
          </div>
          <div class="ask-options ask-question-timeline-options">
            {OPC_CHAIRMAN_APPROVAL_HABIT_IDS.map((id) => (
              <AskQuestionOption
                key={id}
                label={t(`chat_starter.opc_chairman.approval_habit.options.${id}.label`)}
                description={t(`chat_starter.opc_chairman.approval_habit.options.${id}.desc`)}
                multiSelect={false}
                name={`${radioPrefix}-approval`}
                selected={approvalHabit === id}
                optionClassName="ask-question-timeline-option"
                onChange={() => setApprovalHabit(id)}
              />
            ))}
          </div>
          <input
            class="ask-custom-input ask-question-timeline-input"
            type="text"
            data-testid="opc-chairman-custom-input"
            placeholder={t('chat_starter.opc_chairman.custom_placeholder')}
            value={customText}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onInput={(e) => setCustomText((e.target as HTMLInputElement).value)}
          />
        </div>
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
            onClick={() => onSkip()}
          >
            {t('chat_starter.skip')}
          </button>
        )}
        <button
          type="submit"
          class="ask-btn-submit"
          data-testid="chat-starter-submit"
          disabled={disabled || locked}
        >
          {t('chat_starter.opc_chairman.submit')}
        </button>
      </div>
    </form>
  );
}
