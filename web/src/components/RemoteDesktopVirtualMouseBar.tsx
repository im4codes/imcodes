import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  clearKeyPressedTimers,
  flashKeyPressedElement,
  reapplyKeyPressedTimers,
} from './key-tap-flash.js';

export type VirtualMouseBarButton = 'left' | 'right';

export interface RemoteDesktopVirtualMouseBarProps {
  inputEnabled: boolean;
  onButtonPointer: (event: PointerEvent, button: VirtualMouseBarButton, down: boolean) => void;
  onWheelPointerDown?: (event: PointerEvent) => void;
  onHandlePointerDown?: (event: PointerEvent) => void;
  onPointerMove?: (event: PointerEvent) => void;
  onPointerUp?: (event: PointerEvent) => void;
  onPointerCancel?: (event: PointerEvent) => void;
  onLostPointerCapture?: (event: PointerEvent) => void;
  style?: JSX.CSSProperties | string;
}

export function RemoteDesktopVirtualMouseBar({
  inputEnabled,
  onButtonPointer,
  onWheelPointerDown,
  onHandlePointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onLostPointerCapture,
  style,
}: RemoteDesktopVirtualMouseBarProps) {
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

  return (
    <div
      class="remote-desktop-virtual-mouse"
      role="group"
      aria-label={t('remote_desktop.mouse_controls')}
      style={style}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onLostPointerCapture}
    >
      <div class="remote-desktop-virtual-mouse-buttons">
        {(['left', 'right'] as const).map((button) => (
          <button
            key={button}
            type="button"
            data-mouse-button={button}
            aria-label={t(`remote_desktop.mouse_${button}`)}
            disabled={!inputEnabled}
            onPointerDown={(event) => {
              if (inputEnabled) {
                flashKeyPressedElement(event.currentTarget as HTMLElement, tapTimersRef.current);
              }
              onButtonPointer(event, button, true);
            }}
            onPointerUp={(event) => onButtonPointer(event, button, false)}
            onPointerCancel={(event) => onButtonPointer(event, button, false)}
            onLostPointerCapture={(event) => onButtonPointer(event, button, false)}
          >{t(`remote_desktop.mouse_${button}_short`)}</button>
        ))}
        <button
          type="button"
          class="remote-desktop-virtual-wheel"
          aria-label={t('remote_desktop.mouse_wheel')}
          disabled={!inputEnabled}
          onPointerDown={(event) => {
            if (inputEnabled) {
              flashKeyPressedElement(event.currentTarget as HTMLElement, tapTimersRef.current);
            }
            onWheelPointerDown?.(event);
          }}
        ><span aria-hidden="true" /></button>
      </div>
      <button
        type="button"
        class="remote-desktop-virtual-mouse-handle"
        aria-label={t('remote_desktop.mouse_drag')}
        disabled={!inputEnabled}
        onPointerDown={(event) => {
          if (inputEnabled) {
            flashKeyPressedElement(event.currentTarget as HTMLElement, tapTimersRef.current);
          }
          onHandlePointerDown?.(event);
        }}
      ><span aria-hidden="true">✥</span></button>
    </div>
  );
}
