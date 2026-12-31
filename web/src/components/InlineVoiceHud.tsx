import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { normalizeVoiceWaveformLevel } from '../voice-waveform.js';

export const PC_APP_VOICE_HUD_ROOT_ID = 'imcodes-voice-hud-root';
export const INLINE_VOICE_HUD_BAR_COUNT = 16;
export const INLINE_VOICE_HUD_LEVEL_MIN_INTERVAL_MS = 66;
export const INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX = 5;
export const INLINE_VOICE_HUD_BAR_MAX_HEIGHT_PX = 32;

export type InlineVoiceHudMode = 'hidden' | 'loading' | 'listening';

export interface PcAppVoiceHudMount {
  root: HTMLElement;
  mode: string;
}

export interface InlineVoiceHudBarStyle {
  heightPx: number;
  opacity: string;
}

export interface InlineVoiceHudLevelChannel {
  push(rawLevel: number): void;
  reset(): void;
  subscribe(listener: (normalizedLevel: number) => void): () => void;
}

/**
 * Lightweight imperative audio-level channel so 15Hz microphone metering updates
 * the 16 HUD bar DOM nodes directly without triggering parent/App re-renders.
 */
export function createInlineVoiceHudLevelChannel(
  now: () => number = () => Date.now(),
): InlineVoiceHudLevelChannel {
  const listeners = new Set<(normalizedLevel: number) => void>();
  let lastPushAt = 0;

  return {
    push(rawLevel: number) {
      const ts = now();
      if (lastPushAt > 0 && ts - lastPushAt < INLINE_VOICE_HUD_LEVEL_MIN_INTERVAL_MS) {
        return;
      }
      lastPushAt = ts;
      const normalized = normalizeVoiceWaveformLevel(rawLevel);
      for (const listener of listeners) {
        listener(normalized);
      }
    },
    reset() {
      lastPushAt = 0;
      for (const listener of listeners) {
        listener(0);
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Compute bar heights and opacities matching apps/pc-app/src/voice-hud.ts:
 * rolling 16-sample history with center-weighted envelope and subtle jitter.
 */
export function computeInlineVoiceHudBars(
  history: readonly number[],
  tick: number,
): InlineVoiceHudBarStyle[] {
  const out: InlineVoiceHudBarStyle[] = [];
  const half = (INLINE_VOICE_HUD_BAR_COUNT - 1) / 2;
  for (let i = 0; i < INLINE_VOICE_HUD_BAR_COUNT; i += 1) {
    const sample = Math.max(0, Math.min(1, Number(history[i]) || 0));
    const centerDist = Math.abs(i - half) / half;
    const envelope = 1 - centerDist * 0.25;
    const jitter = sample > 0.01 ? 0.85 + 0.15 * Math.sin((tick + i) * 0.9) : 1;
    const heightPx = Math.round(
      INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX
        + Math.min(1, sample * envelope * jitter)
          * (INLINE_VOICE_HUD_BAR_MAX_HEIGHT_PX - INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX),
    );
    out.push({
      heightPx,
      opacity: sample > 0.02 ? '1' : '0.55',
    });
  }
  return out;
}

/**
 * Observe PC App's main-process `#imcodes-voice-hud-root` so Web inline voice
 * yields immediately whenever the native local voice HUD is visible.
 */
export function usePcAppVoiceHudMount(active: boolean): PcAppVoiceHudMount | null {
  const [mount, setMount] = useState<PcAppVoiceHudMount | null>(null);

  useEffect(() => {
    if (!active) {
      setMount(null);
      return;
    }
    if (typeof document === 'undefined' || !document.body) {
      setMount(null);
      return;
    }

    let currentRoot: HTMLElement | null = null;
    let attrObserver: MutationObserver | null = null;

    const readVisibleHud = (): PcAppVoiceHudMount | null => {
      const el = document.getElementById(PC_APP_VOICE_HUD_ROOT_ID);
      if (!el) return null;
      const mode = el.getAttribute('data-mode') ?? '';
      if (mode === 'hidden' || el.style.display === 'none') return null;
      return { root: el, mode };
    };

    const syncHudMount = () => {
      const el = document.getElementById(PC_APP_VOICE_HUD_ROOT_ID);
      if (el !== currentRoot) {
        attrObserver?.disconnect();
        attrObserver = null;
        currentRoot = el;
        if (currentRoot && typeof MutationObserver !== 'undefined') {
          attrObserver = new MutationObserver(() => {
            syncHudMount();
          });
          attrObserver.observe(currentRoot, {
            attributes: true,
            attributeFilter: ['data-mode', 'style'],
          });
        }
      }
      const next = readVisibleHud();
      setMount((prev) => {
        if (prev?.root === next?.root && prev?.mode === next?.mode) return prev;
        return next;
      });
    };

    syncHudMount();
    const bodyObserver = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          syncHudMount();
        })
      : null;
    bodyObserver?.observe(document.body, { childList: true });

    return () => {
      bodyObserver?.disconnect();
      attrObserver?.disconnect();
      setMount(null);
    };
  }, [active]);

  return mount;
}

export interface InlineVoiceHudProps {
  mode: InlineVoiceHudMode;
  serviceLabel?: string;
  serviceChip?: ComponentChildren;
  levelChannel?: InlineVoiceHudLevelChannel | null;
  level?: number;
}

const BAR_INDICES = Array.from({ length: INLINE_VOICE_HUD_BAR_COUNT }, (_, i) => i);

/**
 * Unified bottom floating voice bar and 16-bar live waveform for Official,
 * remote, and browser inline voice input. Matches PC App's local voice HUD.
 */
export function InlineVoiceHud({
  mode,
  serviceLabel,
  serviceChip,
  levelChannel,
  level,
}: InlineVoiceHudProps) {
  const { t } = useTranslation();
  const barRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const historyRef = useRef<number[]>(new Array(INLINE_VOICE_HUD_BAR_COUNT).fill(0));
  const tickRef = useRef(0);

  const resetBarsDom = () => {
    const history = historyRef.current;
    for (let i = 0; i < INLINE_VOICE_HUD_BAR_COUNT; i += 1) {
      history[i] = 0;
      const node = barRefs.current[i];
      if (node) {
        node.style.height = `${INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX}px`;
        node.style.opacity = '0.55';
      }
    }
    tickRef.current = 0;
  };

  const pushSampleToDom = (normalizedLevel: number) => {
    const history = historyRef.current;
    history.shift();
    history.push(Math.max(0, Math.min(1, Number(normalizedLevel) || 0)));
    tickRef.current += 1;
    const styles = computeInlineVoiceHudBars(history, tickRef.current);
    for (let i = 0; i < INLINE_VOICE_HUD_BAR_COUNT; i += 1) {
      const node = barRefs.current[i];
      const next = styles[i];
      if (node && next) {
        node.style.height = `${next.heightPx}px`;
        node.style.opacity = next.opacity;
      }
    }
  };

  useEffect(() => {
    if (mode !== 'listening') {
      resetBarsDom();
      return;
    }
    if (!levelChannel) return;
    return levelChannel.subscribe((normalized) => {
      pushSampleToDom(normalized);
    });
  }, [levelChannel, mode]);

  useEffect(() => {
    if (mode !== 'listening' || levelChannel || level === undefined) return;
    pushSampleToDom(normalizeVoiceWaveformLevel(level));
  }, [level, levelChannel, mode]);

  if (mode === 'hidden') return null;

  const isLoading = mode === 'loading';
  const labelText = isLoading ? t('voice.loading_model') : t('voice.hud_listening');
  const renderedChip = serviceChip ?? (serviceLabel ? (
    <div
      data-testid="inline-voice-service-chip"
      class="voice-active-service-chip"
      role="status"
      aria-live="polite"
      title={serviceLabel}
    >
      <span class="voice-active-service-dot" aria-hidden="true" />
      <span class="voice-active-service-text">{serviceLabel}</span>
    </div>
  ) : null);

  return (
    <div
      data-testid="inline-voice-hud"
      class="inline-voice-hud-root"
      data-mode={mode}
    >
      <span
        data-testid="inline-voice-hud-dot"
        class={`inline-voice-hud-dot${isLoading ? '' : ' is-listening'}`}
        aria-hidden="true"
      />
      <span
        data-testid={isLoading ? 'voice-model-loading-chip' : 'inline-voice-hud-label'}
        class="inline-voice-hud-label"
        role="status"
        aria-live="polite"
      >
        {labelText}
      </span>
      <div
        data-testid="inline-voice-hud-bars"
        class={`inline-voice-hud-bars${isLoading ? '' : ' is-active'}`}
        aria-hidden="true"
      >
        {BAR_INDICES.map((i) => (
          <span
            key={i}
            ref={(el) => {
              barRefs.current[i] = el;
            }}
            class="inline-voice-hud-bar"
          />
        ))}
      </div>
      {renderedChip}
    </div>
  );
}
