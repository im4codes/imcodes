import { useCallback, useRef } from 'preact/hooks';

/**
 * Explicitly clears iframe document state before DOM removal or editor destroy
 * so WebKit releases JS heaps and page caches immediately instead of pinning
 * closed preview documents in memory.
 */
export function teardownIframeElement(iframe: HTMLIFrameElement | null | undefined): void {
  if (!iframe) return;
  try {
    iframe.removeAttribute('srcdoc');
  } catch {
    // Ignore detached or restricted frame errors during teardown.
  }
  try {
    const win = iframe.contentWindow;
    if (win?.location && typeof win.location.replace === 'function') {
      try {
        win.location.replace('about:blank');
      } catch {
        // Cross-origin frames forbid location.replace; falling back to src below.
      }
    }
  } catch {
    // Cross-origin contentWindow access may throw in hardened contexts.
  }
  try {
    iframe.src = 'about:blank';
  } catch {
    // Ignore errors on already torn-down frames.
  }
}

/**
 * Tears down every `<iframe>` descendant inside `host` and returns how many
 * iframe elements were processed.
 */
export function teardownHostIframes(host: ParentNode | null | undefined): number {
  if (!host || typeof host.querySelectorAll !== 'function') return 0;
  const frames = host.querySelectorAll('iframe');
  for (let i = 0; i < frames.length; i += 1) {
    teardownIframeElement(frames[i] as HTMLIFrameElement);
  }
  return frames.length;
}

/**
 * Callback ref that tears down an `<iframe>` synchronously inside Preact's
 * `unmount()` hook BEFORE `removeNode()` detaches it (`isConnected === true`),
 * covering offload, key replacement, and parent unmount alike.
 */
export function useIframeTeardownRef(
  externalRef?: { current: HTMLIFrameElement | null },
): (el: HTMLIFrameElement | null) => void {
  const prevRef = useRef<HTMLIFrameElement | null>(null);
  return useCallback((el: HTMLIFrameElement | null) => {
    const prev = prevRef.current;
    if (prev && prev !== el) {
      teardownIframeElement(prev);
    }
    prevRef.current = el;
    if (externalRef) externalRef.current = el;
  }, [externalRef]);
}

/**
 * Callback ref for imperative editor hosts (e.g. ONLYOFFICE) that tears down
 * all descendant iframes synchronously inside Preact's `unmount()` hook BEFORE
 * child unmounts and `removeNode()` detach the host (`isConnected === true`).
 */
export function useHostIframesTeardownRef(
  externalRef?: { current: HTMLDivElement | null },
): (el: HTMLDivElement | null) => void {
  const prevRef = useRef<HTMLDivElement | null>(null);
  return useCallback((el: HTMLDivElement | null) => {
    const prev = prevRef.current;
    if (prev && prev !== el) {
      teardownHostIframes(prev);
    }
    prevRef.current = el;
    if (externalRef) externalRef.current = el;
  }, [externalRef]);
}
