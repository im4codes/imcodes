import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { normalizeVoiceWaveformLevel } from '../voice-waveform.js';

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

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

const COMPETING_VOICE_OVERLAY_SELECTOR = '.voice-overlay, .voice-hold-hud';

function samePcAppVoiceHudMount(
  a: PcAppVoiceHudMount | null,
  b: PcAppVoiceHudMount | null,
): boolean {
  return a?.root === b?.root && a?.mode === b?.mode;
}

/**
 * Synchronously read PC App's main-process `#imcodes-voice-hud-root` if it is
 * currently mounted and visible.
 */
export function readVisiblePcAppVoiceHud(): PcAppVoiceHudMount | null {
  if (typeof document === 'undefined' || !document.body) return null;
  const el = document.getElementById(PC_APP_VOICE_HUD_ROOT_ID);
  if (!el) return null;
  const mode = el.getAttribute('data-mode') ?? '';
  if (mode === 'hidden' || el.style.display === 'none') return null;
  return { root: el, mode };
}

function isCompetingOverlayElementHidden(el: Element): boolean {
  if (el.hasAttribute('hidden')) return true;
  if (el instanceof HTMLElement && (el.style.display === 'none' || el.style.visibility === 'hidden')) {
    return true;
  }
  return false;
}

function nodeMatchesOrContainsCompetingOverlay(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  return (
    node.classList.contains('voice-overlay')
    || node.classList.contains('voice-hold-hud')
    || node.querySelector(COMPETING_VOICE_OVERLAY_SELECTOR) !== null
  );
}

/**
 * Synchronously return true if a modal `.voice-overlay` or `.voice-hold-hud`
 * (including `data-phase="ended"` while still visible) is present and visible.
 */
export function isCompetingVoiceOverlayVisible(): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const nodes = document.querySelectorAll(COMPETING_VOICE_OVERLAY_SELECTOR);
  for (const node of nodes) {
    if (!isCompetingOverlayElementHidden(node)) return true;
  }
  return false;
}

/**
 * Observe PC App's main-process `#imcodes-voice-hud-root` so Web inline voice
 * yields immediately (including on the very first frame) whenever the native
 * local voice HUD is visible.
 */
export function usePcAppVoiceHudMount(active: boolean): PcAppVoiceHudMount | null {
  const [, setMount] = useState<PcAppVoiceHudMount | null>(() => (
    active ? readVisiblePcAppVoiceHud() : null
  ));

  useIsoLayoutEffect(() => {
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
      const next = readVisiblePcAppVoiceHud();
      setMount((prev) => (samePcAppVoiceHudMount(prev, next) ? prev : next));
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

  // Read live DOM directly while active so initial activation never flashes a
  // duplicate Web HUD before observers/effects flush.
  return active ? readVisiblePcAppVoiceHud() : null;
}

/**
 * Observe `.voice-overlay` and `.voice-hold-hud` visibility while inline voice
 * is active so duplicate HUD bars never render alongside them.
 */
export function useCompetingVoiceOverlayVisible(active: boolean): boolean {
  const [, setVisible] = useState<boolean>(() => (
    active ? isCompetingVoiceOverlayVisible() : false
  ));

  useIsoLayoutEffect(() => {
    if (!active) {
      setVisible(false);
      return;
    }
    if (typeof document === 'undefined' || !document.body) {
      setVisible(false);
      return;
    }

    const sync = () => {
      const next = isCompetingVoiceOverlayVisible();
      setVisible((prev) => (prev === next ? prev : next));
    };

    sync();
    const observer = typeof MutationObserver !== 'undefined'
      ? new MutationObserver((records) => {
          let relevant = false;
          for (const r of records) {
            if (r.type === 'childList') {
              for (const n of r.addedNodes) {
                if (nodeMatchesOrContainsCompetingOverlay(n)) {
                  relevant = true;
                  break;
                }
              }
              if (!relevant) {
                for (const n of r.removedNodes) {
                  if (nodeMatchesOrContainsCompetingOverlay(n)) {
                    relevant = true;
                    break;
                  }
                }
              }
            } else if (r.type === 'attributes' && r.target instanceof Element) {
              if (
                r.target.classList.contains('voice-overlay')
                || r.target.classList.contains('voice-hold-hud')
                || (r.attributeName === 'class' && r.oldValue && /\b(?:voice-overlay|voice-hold-hud)\b/.test(r.oldValue))
              ) {
                relevant = true;
              }
            }
            if (relevant) break;
          }
          if (relevant) sync();
        })
      : null;
    observer?.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ['style', 'hidden', 'class'],
    });

    return () => {
      observer?.disconnect();
      setVisible(false);
    };
  }, [active]);

  return active ? isCompetingVoiceOverlayVisible() : false;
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
