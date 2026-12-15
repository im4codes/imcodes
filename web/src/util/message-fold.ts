import type { RefObject } from 'preact';
import { useLayoutEffect, useState } from 'preact/hooks';

export function countHardLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').length;
}

/**
 * Measure visual line overflow from the browser's rendered box. `scrollHeight`
 * includes soft-wrapped content even while the element is capped, so this
 * catches long paragraphs without guessing from character count.
 */
export function renderedUserMessageExceedsLineLimit(
  element: HTMLElement,
  lineLimit = 10,
): boolean | null {
  const style = window.getComputedStyle(element);
  const fontSize = Number.parseFloat(style.fontSize);
  const rawLineHeight = Number.parseFloat(style.lineHeight);
  const lineHeight = style.lineHeight.endsWith('px')
    ? rawLineHeight
    : Number.isFinite(rawLineHeight) && Number.isFinite(fontSize)
      ? rawLineHeight * fontSize
      : Number.NaN;
  if (!Number.isFinite(lineHeight) || lineHeight <= 0 || element.scrollHeight <= 0) return null;
  return element.scrollHeight > (lineHeight * lineLimit) + 0.5;
}

export function useMessageLineFold(
  contentRef: RefObject<HTMLDivElement>,
  text: string,
  lineLimit: number,
  visible: boolean,
  disabled = false,
) {
  const hardLineOverflow = !disabled && countHardLines(text) > lineLimit;
  const [renderedOverflow, setRenderedOverflow] = useState<boolean | null>(
    disabled ? false : (hardLineOverflow ? true : null),
  );
  const [expanded, setExpanded] = useState(false);
  const shouldFold = !disabled && renderedOverflow === true;
  const measuring = !disabled && renderedOverflow === null;
  const folded = shouldFold && !expanded;

  useLayoutEffect(() => {
    if (disabled) {
      setRenderedOverflow((current) => current === false ? current : false);
      return undefined;
    }
    if (hardLineOverflow) {
      setRenderedOverflow((current) => current === true ? current : true);
      return undefined;
    }
    if (!visible) return undefined;
    const content = contentRef.current;
    if (!content) return undefined;
    let active = true;
    const measure = () => {
      if (!active) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (content.clientWidth <= 0 && content.scrollHeight <= 0) return;
      const measured = renderedUserMessageExceedsLineLimit(content, lineLimit);
      const next = hardLineOverflow || measured;
      if (next === null) return;
      setRenderedOverflow((current) => current === next ? current : next);
    };

    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(content);
    if (content.firstElementChild) observer?.observe(content.firstElementChild);
    if (content.parentElement) observer?.observe(content.parentElement);
    window.addEventListener('resize', measure);

    const fonts = document.fonts;
    fonts?.addEventListener?.('loadingdone', measure);
    void fonts?.ready.then(() => {
      if (active) measure();
    });

    return () => {
      active = false;
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      fonts?.removeEventListener?.('loadingdone', measure);
    };
  }, [contentRef, hardLineOverflow, text, lineLimit, visible, disabled]);

  return {
    shouldFold,
    measuring,
    folded,
    expanded,
    toggleExpanded: () => setExpanded((value) => !value),
  };
}
