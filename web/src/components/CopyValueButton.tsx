import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { copyToClipboard } from '../util/clipboard.js';

const COPIED_RESET_DELAY_MS = 1500;

export interface CopyValueButtonProps {
  value: string;
  className?: string;
  testId?: string;
}

export function CopyValueButton({ value, className, testId }: CopyValueButtonProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const trimmedValue = value.trim();
  const isDisabled = trimmedValue.length === 0;

  useEffect(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopied(false);
  }, [trimmedValue]);

  useEffect(() => () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const handleClick = () => {
    if (!trimmedValue) return;
    copyToClipboard(trimmedValue, () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      setCopied(true);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, COPIED_RESET_DELAY_MS);
    });
  };

  const label = copied ? t('common.copied') : t('common.copy');

  return (
    <button
      type="button"
      class={`btn btn-secondary${copied ? ' is-copied' : ''}${className ? ` ${className}` : ''}`}
      data-testid={testId}
      disabled={isDisabled}
      onClick={handleClick}
      title={label}
      aria-label={label}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        flexShrink: 0,
        whiteSpace: 'nowrap',
      }}
    >
      {copied ? (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="9" y="9" width="11" height="11" rx="2" ry="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
      )}
      <span>{label}</span>
    </button>
  );
}
