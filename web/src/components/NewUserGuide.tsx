import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { NON_DEVELOPER_MODE_PREF_VALUES } from '@shared/non-developer-mode.js';
import {
  filterGuideStepsForMode,
  findVisibleOnboardingElement,
  isStepVisibleInDom,
  type NewUserGuideStepDef,
  type OnboardingRole,
} from '../onboarding.js';

export type NewUserGuideStep = NewUserGuideStepDef;

interface Props {
  open: boolean;
  steps: NewUserGuideStep[];
  mode?: OnboardingRole;
  onClose: () => void;
  onComplete: () => void;
}

interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

interface MeasuredTarget {
  key: string;
  rect: Rect;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function measureRect(el: HTMLElement): Rect {
  const rect = el.getBoundingClientRect();
  return {
    top: rect.top,
    left: rect.left,
    width: rect.width,
    height: rect.height,
  };
}

export function NewUserGuide({ open, steps, mode, onClose, onComplete }: Props) {
  const { t } = useTranslation();
  const [stepIndex, setStepIndex] = useState(0);
  const [layoutTick, setLayoutTick] = useState(0);
  const [measured, setMeasured] = useState<MeasuredTarget | null>(null);
  const [viewport, setViewport] = useState(() => ({
    vw: typeof window !== 'undefined' ? window.innerWidth : 1280,
    vh: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));
  const cardRef = useRef<HTMLDivElement | null>(null);
  const scrolledKeyRef = useRef<string | null>(null);
  const emptyCloseFiredRef = useRef(false);
  const effectiveMode = mode ?? NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER;

  const visibleSteps = useMemo(() => {
    if (!open) return [] as NewUserGuideStep[];
    return filterGuideStepsForMode(steps, effectiveMode, (selector) => isStepVisibleInDom(selector));
    // Re-evaluate whenever viewport/DOM layout tick advances (resize, scroll, mutation, mode switch).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, steps, effectiveMode, layoutTick]);

  useEffect(() => {
    if (!open) {
      emptyCloseFiredRef.current = false;
      scrolledKeyRef.current = null;
      setMeasured(null);
      return;
    }
    setStepIndex(0);
    setMeasured(null);
    scrolledKeyRef.current = null;
    emptyCloseFiredRef.current = false;
    setViewport({ vw: window.innerWidth, vh: window.innerHeight });
    // Wait two animation frames after open/mode switch so newly mounted/unmounted controls settle.
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        setLayoutTick((tick) => tick + 1);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [open, effectiveMode]);

  useEffect(() => {
    if (!open) return;
    if (visibleSteps.length === 0) {
      const raf = requestAnimationFrame(() => {
        const rechecked = filterGuideStepsForMode(steps, effectiveMode, (selector) => isStepVisibleInDom(selector));
        if (rechecked.length > 0) {
          setLayoutTick((tick) => tick + 1);
        } else if (!emptyCloseFiredRef.current) {
          emptyCloseFiredRef.current = true;
          onClose();
        }
      });
      return () => cancelAnimationFrame(raf);
    }
    emptyCloseFiredRef.current = false;
    if (stepIndex >= visibleSteps.length) {
      setStepIndex(Math.max(0, visibleSteps.length - 1));
    }
    return undefined;
  }, [open, visibleSteps.length, stepIndex, steps, effectiveMode, onClose]);

  const safeStepIndex = visibleSteps.length > 0 ? Math.min(stepIndex, visibleSteps.length - 1) : 0;
  const step = visibleSteps[safeStepIndex];
  const stepKey = step ? `${effectiveMode}:${safeStepIndex}:${step.selector ?? ''}:${step.titleKey}` : '';

  // Observe DOM mounts/unmounts and visibility changes while the guide is open,
  // coalescing checks to one animation frame to avoid layout thrashing.
  useEffect(() => {
    if (!open || typeof MutationObserver === 'undefined' || typeof document === 'undefined' || !document.body) {
      return undefined;
    }
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setLayoutTick((tick) => tick + 1);
      });
    };
    const observer = new MutationObserver((records) => {
      // Ignore mutations strictly inside our own overlay so positioning updates never re-trigger.
      const relevant = records.some((record) => {
        const target = record.target as Node | null;
        const hostEl = target instanceof Element ? target : target?.parentElement;
        if (hostEl && hostEl.closest('.onboarding-overlay')) {
          return false;
        }
        return true;
      });
      if (relevant) schedule();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden', 'data-onboarding'],
    });
    return () => {
      observer.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [open]);

  // Measure and bind the target rect synchronously to the current step key so
  // step transitions never flash a previous step's highlight or an orphan card.
  useLayoutEffect(() => {
    if (!open || !step || !stepKey) {
      setMeasured(null);
      return;
    }
    if (!step.selector) {
      setMeasured(null);
      return;
    }
    const update = (allowScroll: boolean) => {
      const el = findVisibleOnboardingElement(step.selector!);
      if (!el) {
        setMeasured(null);
        setLayoutTick((tick) => tick + 1);
        return;
      }
      if (allowScroll && scrolledKeyRef.current !== stepKey) {
        scrolledKeyRef.current = stepKey;
        try {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
        } catch {
          if (typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ block: 'center', inline: 'center' });
          }
        }
      }
      const nextRect = measureRect(el);
      setMeasured((prev) => {
        if (
          prev
          && prev.key === stepKey
          && prev.rect.top === nextRect.top
          && prev.rect.left === nextRect.left
          && prev.rect.width === nextRect.width
          && prev.rect.height === nextRect.height
        ) {
          return prev;
        }
        return { key: stepKey, rect: nextRect };
      });
    };

    update(true);
    const onResize = () => {
      setViewport({ vw: window.innerWidth, vh: window.innerHeight });
      setLayoutTick((tick) => tick + 1);
      update(false);
    };
    const onScroll = () => update(false);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, step, stepKey, layoutTick]);

  useEffect(() => {
    if (!open || !step) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowRight') {
        if (safeStepIndex < visibleSteps.length - 1) {
          e.preventDefault();
          setStepIndex(safeStepIndex + 1);
        }
      } else if (e.key === 'ArrowLeft') {
        if (safeStepIndex > 0) {
          e.preventDefault();
          setStepIndex(safeStepIndex - 1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, step, safeStepIndex, visibleSteps.length, onClose]);

  const activeRect = useMemo(() => {
    if (!open || !step?.selector) return null;
    if (measured?.key === stepKey) return measured.rect;
    // Measure synchronously for the current stepKey on first mount or step switch
    // so valid targets render immediately without ever flashing a prior step's rect.
    const el = findVisibleOnboardingElement(step.selector);
    return el ? measureRect(el) : null;
  }, [open, step, stepKey, measured]);

  const cardStyle = useMemo(() => {
    if (!activeRect) return undefined;
    const { vw, vh } = viewport;
    const cardWidth = Math.min(420, Math.max(240, vw - 32));
    const measuredHeight = cardRef.current?.getBoundingClientRect?.().height ?? 0;
    const cardHeight = measuredHeight > 0 ? measuredHeight : 230;
    const gap = 16;
    const prefersBelow = activeRect.top < vh * 0.45;
    const maxTop = Math.max(16, vh - cardHeight - 16);
    const top = prefersBelow
      ? clamp(activeRect.top + activeRect.height + gap, 16, maxTop)
      : clamp(activeRect.top - cardHeight - gap, 16, maxTop);
    const left = clamp(activeRect.left + (activeRect.width / 2) - (cardWidth / 2), 16, vw - cardWidth - 16);
    return { top: `${top}px`, left: `${left}px`, width: `${cardWidth}px` };
  }, [activeRect, viewport]);

  const highlightStyle = useMemo(() => {
    if (!activeRect) return undefined;
    const { vw, vh } = viewport;
    const top = clamp(activeRect.top - 6, 2, vh - 8);
    const left = clamp(activeRect.left - 6, 2, vw - 8);
    const width = clamp(activeRect.width + 12, 0, Math.max(0, vw - left - 2));
    const height = clamp(activeRect.height + 12, 0, Math.max(0, vh - top - 2));
    return {
      top: `${top}px`,
      left: `${left}px`,
      width: `${width}px`,
      height: `${height}px`,
    };
  }, [activeRect, viewport]);

  if (!open || !step) return null;
  // Never render a selector-bound card until the current step's visible target is measured.
  if (step.selector && !activeRect) return null;

  const isLast = safeStepIndex === visibleSteps.length - 1;

  return (
    <div class="onboarding-overlay" onClick={onClose}>
      {activeRect && highlightStyle && (
        <div
          class="onboarding-highlight"
          data-testid="onboarding-highlight"
          style={highlightStyle}
        />
      )}
      <div
        ref={cardRef}
        class={`onboarding-card${activeRect ? ' onboarding-card-floating' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-guide-title"
        data-testid="new-user-guide-dialog"
        style={cardStyle}
        onClick={(e) => e.stopPropagation()}
      >
        <div class="onboarding-step">
          {t('onboarding.step_counter', { current: safeStepIndex + 1, total: visibleSteps.length })}
        </div>
        <div id="onboarding-guide-title" class="onboarding-title">{t(step.titleKey)}</div>
        <div class="onboarding-body">
          {step.bodyKeys.map((key) => (
            <div key={key}>{t(key)}</div>
          ))}
        </div>
        <div class="ask-actions">
          <button class="ask-btn-cancel" onClick={onClose}>{t('common.close')}</button>
          {safeStepIndex > 0 && (
            <button class="ask-btn-cancel" onClick={() => setStepIndex((idx) => Math.max(0, idx - 1))}>
              {t('onboarding.prev')}
            </button>
          )}
          <button
            class="ask-btn-submit"
            onClick={() => {
              if (isLast) onComplete();
              else setStepIndex((idx) => Math.min(visibleSteps.length - 1, idx + 1));
            }}
          >
            {isLast ? t('onboarding.finish') : t('onboarding.next')}
          </button>
        </div>
      </div>
    </div>
  );
}
