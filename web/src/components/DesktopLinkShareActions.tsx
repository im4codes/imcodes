import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { copyLinkToClipboard, shareLinkToApps } from '../util/share-link.js';

interface Props {
  url: string;
  shareTitle: string;
  shareText: string;
  copyTestId: string;
  shareTestId: string;
  buttonClass?: string;
}

type FeedbackState = 'copied' | 'shared' | 'failed' | null;

export function DesktopLinkShareActions({
  url,
  shareTitle,
  shareText,
  copyTestId,
  shareTestId,
  buttonClass = 'client-downloads-btn',
}: Props) {
  const { t } = useTranslation();
  const [feedback, setFeedback] = useState<FeedbackState>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showFeedback = (next: FeedbackState) => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setFeedback(next);
    if (next !== null) {
      timerRef.current = setTimeout(() => {
        setFeedback(null);
        timerRef.current = null;
      }, 2200);
    }
  };

  useEffect(() => () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const handleCopy = async () => {
    const ok = await copyLinkToClipboard(url);
    showFeedback(ok ? 'copied' : 'failed');
  };

  const handleShare = async () => {
    const result = await shareLinkToApps({
      title: shareTitle,
      text: shareText,
      url,
    });
    if (result === 'cancelled') return;
    showFeedback(result);
  };

  const copyLabel = feedback === 'copied'
    ? t('client_downloads.copied')
    : feedback === 'failed'
      ? t('client_downloads.copy_failed')
      : t('client_downloads.copy_link');
  const shareLabel = feedback === 'shared'
    ? t('client_downloads.shared')
    : t('client_downloads.share_link');

  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
      <button
        type="button"
        class={buttonClass}
        data-testid={copyTestId}
        style={{ flex: '1 1 0', minWidth: 0, fontSize: 12 }}
        onClick={() => { void handleCopy(); }}
      >
        {copyLabel}
      </button>
      <button
        type="button"
        class={buttonClass}
        data-testid={shareTestId}
        style={{ flex: '1 1 0', minWidth: 0, fontSize: 12 }}
        onClick={() => { void handleShare(); }}
      >
        {shareLabel}
      </button>
    </div>
  );
}
