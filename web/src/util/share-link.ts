import { copyToClipboard } from './clipboard.js';

export type ShareLinkResult = 'shared' | 'copied' | 'cancelled' | 'failed';

export interface ShareLinkPayload {
  title?: string;
  text?: string;
  url: string;
}

export function copyLinkToClipboard(url: string): Promise<boolean> {
  if (!url) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    copyToClipboard(
      url,
      () => resolve(true),
      () => resolve(false),
    );
  });
}

export async function shareLinkToApps(payload: ShareLinkPayload): Promise<ShareLinkResult> {
  if (!payload.url) return 'failed';
  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({
        title: payload.title,
        text: payload.text,
        url: payload.url,
      });
      return 'shared';
    } catch (err) {
      if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') {
        return 'cancelled';
      }
      // Non-abort error (e.g., share unsupported in this WebView context): fall back to copy.
    }
  }
  return (await copyLinkToClipboard(payload.url)) ? 'copied' : 'failed';
}
