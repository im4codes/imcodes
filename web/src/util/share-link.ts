export type ShareLinkResult = 'shared' | 'copied' | 'cancelled' | 'failed';

export interface ShareLinkPayload {
  title?: string;
  text?: string;
  url: string;
}

function fallbackExecCopy(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

export async function copyLinkToClipboard(url: string): Promise<boolean> {
  if (!url) return false;
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(url);
      return true;
    } catch {
      // Fall through to execCommand fallback for restricted WebViews.
    }
  }
  return fallbackExecCopy(url);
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
