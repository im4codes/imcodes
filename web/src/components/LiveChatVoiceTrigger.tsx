import { useTranslation } from 'react-i18next';
import { isSameBoundChatIdentity, liveControlBrainBridge } from '../lib/live-control/brain-bridge.js';
import { liveControlSessionHub, useLiveControlState } from '../lib/live-control/session-hub.js';

export interface LiveChatVoiceTriggerProps {
  sessionId: string;
  sessionLabel?: string;
  serverId?: string | null;
  externalRelayOrigin?: string | null;
  connected?: boolean;
  readOnly?: boolean;
}

/**
 * Compact leaf button mounted in `chat-top-actions` to launch a realtime
 * audio/video conversation bound to this chat session.
 */
export function LiveChatVoiceTrigger({
  sessionId,
  sessionLabel,
  serverId,
  externalRelayOrigin,
  connected = true,
  readOnly = false,
}: LiveChatVoiceTriggerProps) {
  const { t } = useTranslation();
  const state = useLiveControlState();

  const currentScope = liveControlBrainBridge.getCurrentScope();
  const targetScope = currentScope && currentScope.serverId === (serverId ?? currentScope.serverId)
    && (currentScope.externalRelayOrigin ?? null) === (externalRelayOrigin ?? null)
    ? currentScope
    : (serverId
        ? {
            accountScope: currentScope?.accountScope ?? 'default',
            serverId,
            externalRelayOrigin: externalRelayOrigin ?? null,
            accountUserId: currentScope?.accountUserId ?? null,
            shareTargetKey: 'owned',
          }
        : currentScope);
  const canWrite = !readOnly && liveControlBrainBridge.canWriteVoiceSummaryForScope(targetScope);
  if (!canWrite || !sessionId) return null;

  const isCallOnThisSession = state.open
    && state.entryContext === 'chat'
    && isSameBoundChatIdentity(state.boundChatSession, {
      sessionName: sessionId,
      serverId: targetScope?.serverId ?? serverId ?? null,
      externalRelayOrigin: targetScope?.externalRelayOrigin ?? externalRelayOrigin ?? null,
      accountUserId: targetScope?.accountUserId ?? null,
      shareTargetKey: targetScope?.shareTargetKey ?? null,
    });
  const isActiveOnThisSession = isCallOnThisSession
    && (state.connectionState === 'connected' || state.connectionState === 'connecting');

  const handleClick = () => {
    if (isActiveOnThisSession) {
      liveControlSessionHub.closeDock();
      return;
    }
    liveControlSessionHub.openChatCall(sessionId, sessionLabel || sessionId, targetScope);
  };

  const label = isActiveOnThisSession
    ? t('live_control.chat_voice_end')
    : t('live_control.chat_voice_start');

  return (
    <button
      type="button"
      class={`chat-panel-toggle live-chat-voice-trigger${isActiveOnThisSession ? ' is-active' : ''}`}
      data-testid="live-chat-voice-trigger"
      aria-pressed={isActiveOnThisSession}
      aria-label={label}
      title={label}
      disabled={!connected && !isActiveOnThisSession}
      onClick={handleClick}
    >
      <span class="live-chat-voice-trigger-icon" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
          <path d="M2.5 6.5v3" />
          <path d="M5.5 4v8" />
          <path d="M8.5 2.5v11" />
          <path d="M11.5 5v6" />
          <path d="M14 6.8v2.4" />
        </svg>
      </span>
      <span class="live-chat-voice-trigger-label">{t('live_control.chat_voice_short')}</span>
      {isActiveOnThisSession && <span class="live-chat-voice-trigger-dot" aria-hidden="true" />}
    </button>
  );
}
