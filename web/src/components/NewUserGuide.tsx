import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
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

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

export function NewUserGuide({ open, steps, mode, onClose, onComplete }: Props) {
  const { t } = useTranslation();
  const [stepIndex, setStepIndex] = useState(0);
  const [layoutTick, setLayoutTick] = useState(0);
  const [targetRect, setTargetRect] = useState<Rect | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const emptyCloseFiredRef = useRef(false);
  const effectiveMode = mode ?? NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER;

  const visibleSteps = useMemo(() => {
    if (!open) return [] as NewUserGuideStep[];
    return filterGuideStepsForMode(steps, effectiveMode, (selector) => isStepVisibleInDom(selector));
    // Re-evaluate whenever viewport/DOM layout tick advances (resize, scroll, mode switch).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, steps, effectiveMode, layoutTick]);

  useEffect(() => {
    if (!open) {
      emptyCloseFiredRef.current = false;
      setTargetRect(null);
      return;
    }
    setStepIndex(0);
    emptyCloseFiredRef.current = false;
    // Wait one animation frame after mode switch so newly mounted/unmounted controls settle.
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

  useEffect(() => {
    if (!open || !step) return;

    let raf = 0;
    const update = () => {
      if (!step.selector) {
        setTargetRect(null);
        return;
      }
      const el = findVisibleOnboardingElement(step.selector);
      if (!el) {
        setTargetRect(null);
        setLayoutTick((tick) => tick + 1);
        return;
      }
      try {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
      } catch {
        if (typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'center', inline: 'center' });
        }
      }
      const rect = el.getBoundingClientRect();
      setTargetRect({
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      });
    };

    raf = requestAnimationFrame(update);
    const onResize = () => {
      setLayoutTick((tick) => tick + 1);
      update();
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', update, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, step]);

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

  const cardStyle = useMemo(() => {
    if (!targetRect) return undefined;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cardWidth = Math.min(420, Math.max(240, vw - 32));
    const measuredHeight = cardRef.current?.getBoundingClientRect?.().height ?? 0;
    const cardHeight = measuredHeight > 0 ? measuredHeight : 230;
    const gap = 16;
    const prefersBelow = targetRect.top < vh * 0.45;
    const maxTop = Math.max(16, vh - cardHeight - 16);
    const top = prefersBelow
      ? clamp(targetRect.top + targetRect.height + gap, 16, maxTop)
      : clamp(targetRect.top - cardHeight - gap, 16, maxTop);
    const left = clamp(targetRect.left + (targetRect.width / 2) - (cardWidth / 2), 16, vw - cardWidth - 16);
    return { top: `${top}px`, left: `${left}px`, width: `${cardWidth}px` };
  }, [targetRect]);

  const highlightStyle = useMemo(() => {
    if (!targetRect) return undefined;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const top = clamp(targetRect.top - 6, 2, vh - 8);
    const left = clamp(targetRect.left - 6, 2, vw - 8);
    const width = clamp(targetRect.width + 12, 0, Math.max(0, vw - left - 2));
    const height = clamp(targetRect.height + 12, 0, Math.max(0, vh - top - 2));
    return {
      top: `${top}px`,
      left: `${left}px`,
      width: `${width}px`,
      height: `${height}px`,
    };
  }, [targetRect]);

  if (!open || !step) return null;

  const isLast = safeStepIndex === visibleSteps.length - 1;

  return (
    <div class="onboarding-overlay" onClick={onClose}>
      {targetRect && highlightStyle && (
        <div
          class="onboarding-highlight"
          data-testid="onboarding-highlight"
          style={highlightStyle}
        />
      )}
      <div
        ref={cardRef}
        class={`onboarding-card${targetRect ? ' onboarding-card-floating' : ''}`}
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
