import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  REMOTE_DESKTOP_MACOS_SPACE_DIRECTION,
  type RemoteDesktopMacosSpaceDirection,
} from '../remote-desktop-keyboard.js';
import { REMOTE_DESKTOP_POINTER_OVERLAY_CLASS } from '../remote-desktop-pointer-overlay.js';
import {
  clearKeyPressedTimers,
  flashKeyPressedElement,
  reapplyKeyPressedTimers,
} from './key-tap-flash.js';

export const REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT = {
  OVERLAY: 'overlay',
  TOOLBAR: 'toolbar',
} as const;

export type RemoteDesktopMacosSpaceSwitcherPlacement =
  (typeof REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT)[keyof typeof REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT];

export interface RemoteDesktopMacSpaceSwitcherProps {
  inputEnabled: boolean;
  elevated?: boolean;
  placement?: RemoteDesktopMacosSpaceSwitcherPlacement;
  onSwitchSpace: (direction: RemoteDesktopMacosSpaceDirection) => void;
}

function stopOverlayEvent(event: Event): void {
  event.stopPropagation();
}

function preventFocusStealAndStop(event: MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

export function RemoteDesktopMacSpaceSwitcher({
  inputEnabled,
  elevated = false,
  placement = REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT.OVERLAY,
  onSwitchSpace,
}: RemoteDesktopMacSpaceSwitcherProps) {
  const isToolbar = placement === REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT.TOOLBAR;
  const { t } = useTranslation();
  const tapTimersRef = useRef<Map<HTMLElement, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    if (!inputEnabled) {
      clearKeyPressedTimers(tapTimersRef.current);
    }
  }, [inputEnabled]);

  useEffect(() => () => {
    clearKeyPressedTimers(tapTimersRef.current);
  }, []);

  useLayoutEffect(() => {
    reapplyKeyPressedTimers(tapTimersRef.current);
  });

  const renderDirectionButton = (direction: RemoteDesktopMacosSpaceDirection) => {
    const isPrev = direction === REMOTE_DESKTOP_MACOS_SPACE_DIRECTION.PREV;
    const label = t(isPrev ? 'remote_desktop.macos_space_prev' : 'remote_desktop.macos_space_next');
    return (
      <button
        type="button"
        class="remote-desktop-macos-space-btn"
        data-space-direction={direction}
        aria-label={label}
        title={label}
        disabled={!inputEnabled}
        onPointerDown={(event) => {
          event.stopPropagation();
          if (inputEnabled) {
            flashKeyPressedElement(event.currentTarget as HTMLElement, tapTimersRef.current);
          }
        }}
        onPointerMove={stopOverlayEvent}
        onPointerUp={stopOverlayEvent}
        onPointerCancel={stopOverlayEvent}
        onGotPointerCapture={stopOverlayEvent}
        onLostPointerCapture={stopOverlayEvent}
        onTouchEnd={stopOverlayEvent}
        onMouseDown={preventFocusStealAndStop}
        onMouseMove={stopOverlayEvent}
        onMouseUp={stopOverlayEvent}
        onWheel={stopOverlayEvent}
        onKeyDown={stopOverlayEvent}
        onKeyUp={stopOverlayEvent}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (inputEnabled) {
            onSwitchSpace(direction);
          }
        }}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d={isPrev ? 'M10 3.5L5.5 8L10 12.5' : 'M6 3.5L10.5 8L6 12.5'}
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>
    );
  };

  return (
    <div
      class={`remote-desktop-macos-space-switcher ${REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}${isToolbar ? ' is-toolbar' : (elevated ? ' is-elevated' : '')}`}
      data-testid="remote-desktop-macos-space-switcher"
      data-placement={placement}
      role="group"
      aria-label={t('remote_desktop.macos_space_switcher_label')}
      onPointerDown={stopOverlayEvent}
      onPointerMove={stopOverlayEvent}
      onPointerUp={stopOverlayEvent}
      onPointerCancel={stopOverlayEvent}
      onGotPointerCapture={stopOverlayEvent}
      onLostPointerCapture={stopOverlayEvent}
      onTouchEnd={stopOverlayEvent}
      onMouseDown={preventFocusStealAndStop}
      onMouseMove={stopOverlayEvent}
      onMouseUp={stopOverlayEvent}
      onWheel={stopOverlayEvent}
      onKeyDown={stopOverlayEvent}
      onKeyUp={stopOverlayEvent}
      onClick={stopOverlayEvent}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {renderDirectionButton(REMOTE_DESKTOP_MACOS_SPACE_DIRECTION.PREV)}
      <span class="remote-desktop-macos-space-divider" aria-hidden="true" />
      {renderDirectionButton(REMOTE_DESKTOP_MACOS_SPACE_DIRECTION.NEXT)}
    </div>
  );
}
