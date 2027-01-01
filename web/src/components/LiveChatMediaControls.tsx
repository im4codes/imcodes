import { useEffect, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { LiveControlUiState } from '../lib/live-control/fleet-registry.js';
import { liveControlSessionHub } from '../lib/live-control/session-hub.js';

export interface LiveChatMediaControlsProps {
  state: LiveControlUiState;
  connected: boolean;
}

/**
 * Dedicated video-input toolbar (camera toggle, front/back flip, local screen
 * share toggle) for chat realtime calls. Keeps `LiveControlDock` lean.
 */
export function LiveChatMediaButtons({ state, connected }: LiveChatMediaControlsProps) {
  const { t } = useTranslation();
  const isCamera = state.chatMediaMode === 'camera';
  const isScreen = state.chatMediaMode === 'screen';

  return (
    <>
      {state.chatCanUseCamera && (
        <button
          type="button"
          class={`live-control-btn live-control-order-primary live-control-mobile-icon-btn live-chat-media-btn${isCamera ? ' is-active' : ''}`}
          data-testid="live-chat-camera-btn"
          disabled={!connected}
          aria-pressed={isCamera}
          aria-label={t(isCamera ? 'live_control.chat_camera_off' : 'live_control.chat_camera_on')}
          title={t(isCamera ? 'live_control.chat_camera_off' : 'live_control.chat_camera_on')}
          onClick={() => {
            void liveControlSessionHub.setChatMediaMode(isCamera ? 'audio' : 'camera');
          }}
        >
          <span class="live-control-btn-icon" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <rect x="1.5" y="4" width="9" height="8" rx="1.8" />
              <path d="M10.5 6.8l4-2.3v7l-4-2.3z" />
              {!isCamera && <path d="M2 2l12 12" />}
            </svg>
          </span>
          <span class="live-control-btn-label">{t('live_control.chat_camera_short')}</span>
        </button>
      )}

      {isCamera && (
        <button
          type="button"
          class="live-control-btn live-control-order-primary live-control-mobile-icon-btn live-chat-media-btn"
          data-testid="live-chat-flip-camera-btn"
          disabled={!connected}
          aria-label={t('live_control.chat_camera_flip')}
          title={t('live_control.chat_camera_flip')}
          onClick={() => { void liveControlSessionHub.flipChatCamera(); }}
        >
          <span class="live-control-btn-icon" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M13 6A5 5 0 0 0 4.5 3.6L3 5" />
              <path d="M3 2.5V5h2.5" />
              <path d="M3 10a5 5 0 0 0 8.5 2.4L13 11" />
              <path d="M13 13.5V11h-2.5" />
            </svg>
          </span>
          <span class="live-control-btn-label">{t('live_control.chat_camera_flip_short')}</span>
        </button>
      )}

      {state.chatCanShareScreen && (
        <button
          type="button"
          class={`live-control-btn live-control-order-primary live-control-mobile-icon-btn live-chat-media-btn${isScreen ? ' is-active' : ''}`}
          data-testid="live-chat-screen-btn"
          disabled={!connected}
          aria-pressed={isScreen}
          aria-label={t(isScreen ? 'live_control.chat_screen_off' : 'live_control.chat_screen_on')}
          title={t(isScreen ? 'live_control.chat_screen_off' : 'live_control.chat_screen_on')}
          onClick={() => {
            void liveControlSessionHub.setChatMediaMode(isScreen ? 'audio' : 'screen');
          }}
        >
          <span class="live-control-btn-icon" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <rect x="1.5" y="2.5" width="13" height="9" rx="1.6" />
              <path d="M5.5 13.5h5" />
              <path d="M8 11.5v2" />
              {isScreen && <path d="M6 7l2-2 2 2M8 5v4" />}
            </svg>
          </span>
          <span class="live-control-btn-label">{t('live_control.chat_screen_short')}</span>
        </button>
      )}
    </>
  );
}

/**
 * Compact PiP video/snapshot preview shown inside the chat realtime dock when
 * camera or local screen share is active.
 */
export function LiveChatMediaPreview({ state }: { state: LiveControlUiState }) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const isCamera = state.chatMediaMode === 'camera';
  const isScreen = state.chatMediaMode === 'screen';
  const hasPreview = isCamera || isScreen;

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    const stream = state.chatPreviewStream;
    (el as HTMLVideoElement & { srcObject?: MediaStream | null }).srcObject = stream ?? null;
    if (stream) {
      void Promise.resolve(el.play?.()).catch(() => undefined);
    }
    return () => {
      (el as HTMLVideoElement & { srcObject?: MediaStream | null }).srcObject = null;
    };
  }, [state.chatPreviewStream, hasPreview]);

  if (!hasPreview) return null;

  return (
    <div
      class={`live-chat-pip${isCamera && state.chatCameraFacing === 'user' ? ' is-mirrored' : ''}`}
      data-testid="live-chat-pip"
      data-media-mode={state.chatMediaMode}
    >
      {state.chatPreviewStream ? (
        <video
          ref={videoRef}
          class="live-chat-pip-video"
          muted
          playsInline
          autoPlay
        />
      ) : state.chatPreviewSnapshotUrl ? (
        <img
          class="live-chat-pip-video"
          src={state.chatPreviewSnapshotUrl}
          alt={t(isCamera ? 'live_control.chat_camera_short' : 'live_control.chat_screen_short')}
        />
      ) : (
        <div class="live-chat-pip-placeholder">
          <span>{t(isCamera ? 'live_control.chat_camera_short' : 'live_control.chat_screen_short')}</span>
        </div>
      )}
      <div class="live-chat-pip-badge">
        {t(isCamera ? 'live_control.chat_camera_live' : 'live_control.chat_screen_live')}
      </div>
      <div class="live-chat-pip-actions">
        {isCamera && (
          <button
            type="button"
            class="live-chat-pip-btn"
            aria-label={t('live_control.chat_camera_flip')}
            title={t('live_control.chat_camera_flip')}
            onClick={() => { void liveControlSessionHub.flipChatCamera(); }}
          >
            ↻
          </button>
        )}
        <button
          type="button"
          class="live-chat-pip-btn is-stop"
          aria-label={t(isCamera ? 'live_control.chat_camera_off' : 'live_control.chat_screen_off')}
          title={t(isCamera ? 'live_control.chat_camera_off' : 'live_control.chat_screen_off')}
          onClick={() => { void liveControlSessionHub.setChatMediaMode('audio'); }}
        >
          ×
        </button>
      </div>
    </div>
  );
}
