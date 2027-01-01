import { useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  hasRenderableVoiceSummaryPayload,
  type LiveControlVoiceSummaryPayload,
} from '@shared/live-control-voice-summary.js';

export interface LiveVoiceSummaryCardProps {
  payload: unknown;
  ts?: number;
}

function formatCallDuration(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1_000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins <= 0) return `${secs}s`;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

/**
 * Default-collapsed durable summary card for realtime chat voice/video calls.
 * Clicking the header expands to display the sanitized voice transcript turns.
 */
export function LiveVoiceSummaryCard({ payload }: LiveVoiceSummaryCardProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  if (!hasRenderableVoiceSummaryPayload(payload)) return null;
  const data: LiveControlVoiceSummaryPayload = payload;
  const turnCount = data.turnCount || data.turns.length;
  const dispatchCount = data.dispatchCount || 0;
  const durationLabel = formatCallDuration(data.durationMs || 0);
  const usedCamera = data.usedMediaModes?.includes('camera') ?? false;
  const usedScreen = data.usedMediaModes?.includes('screen') ?? false;

  return (
    <div
      class={`live-voice-summary-card${expanded ? ' is-expanded' : ''}`}
      data-testid="live-voice-summary-card"
    >
      <button
        type="button"
        class="live-voice-summary-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span class="live-voice-summary-icon" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <path d="M2.5 6.5v3" />
            <path d="M5.5 4v8" />
            <path d="M8.5 2.5v11" />
            <path d="M11.5 5v6" />
            <path d="M14 6.8v2.4" />
          </svg>
        </span>
        <span class="live-voice-summary-main">
          <span class="live-voice-summary-title-row">
            <strong class="live-voice-summary-title">{t('live_control.voice_summary_title')}</strong>
            <span class="live-voice-summary-badge">{durationLabel}</span>
            <span class="live-voice-summary-badge">
              {t('live_control.voice_summary_turns', { count: turnCount })}
            </span>
            {dispatchCount > 0 && (
              <span class="live-voice-summary-badge is-accent">
                {t('live_control.voice_summary_dispatched', { count: dispatchCount })}
              </span>
            )}
            {usedCamera && (
              <span class="live-voice-summary-badge">{t('live_control.chat_camera_short')}</span>
            )}
            {usedScreen && (
              <span class="live-voice-summary-badge">{t('live_control.chat_screen_short')}</span>
            )}
          </span>
          {!expanded && data.summary && (
            <span class="live-voice-summary-preview">{data.summary}</span>
          )}
        </span>
        <span class="live-voice-summary-chevron" aria-hidden="true">
          {expanded ? '▾' : '▸'}
        </span>
      </button>

      {expanded && (
        <div class="live-voice-summary-body">
          {data.turns.map((turn, idx) => (
            <div key={`${data.callId}_${idx}`} class={`live-voice-summary-turn is-${turn.role}`}>
              <span class="live-voice-summary-role">
                {t(turn.role === 'user' ? 'live_control.role_user' : 'live_control.role_assistant')}
              </span>
              <span class="live-voice-summary-text">{turn.text}</span>
            </div>
          ))}
          {data.truncatedTurns && (
            <div class="live-voice-summary-note">{t('live_control.voice_summary_truncated')}</div>
          )}
        </div>
      )}
    </div>
  );
}
