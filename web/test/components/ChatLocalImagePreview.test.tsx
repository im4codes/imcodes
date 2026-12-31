/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
// i18n stub: t must be reference-stable so effects do not re-run every render.
const stableT = (key: string) => key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: stableT, i18n: { language: 'en', changeLanguage: () => Promise.resolve() } }),
  Trans: ({ children }: { children?: unknown }) => children,
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

const { ChatLocalImagePreview } = await import('../../src/components/ChatLocalImagePreview.js');

// tsk_5rf R2 / Cx P1-1. Streamed previews resolve a URL, not bytes. Treating a
// resolved URL as success meant a dead or expired handle rendered a broken
// image forever while the component claimed 'ok'. The visible state must stay
// loading until the real <img> load event, and an error must fail explicitly.
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const STREAM_URL = 'https://host/api/server/s1/uploads/dl-1/download';

describe('ChatLocalImagePreview streamed load lifecycle (tsk_5rf R2)', () => {
  it('stays loading until the real image load event fires', async () => {
    const loader = vi.fn(async () => ({ dataUrl: STREAM_URL, alt: 'pic.png' }));
    const { container } = render(<ChatLocalImagePreview path="/repo/pic.png" loadImagePreview={loader} />);

    // The URL resolves, but no bytes have loaded yet: still loading.
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    expect(container.querySelector('.chat-local-image-preview-loading')).not.toBeNull();

    const img = container.querySelector('img') as HTMLImageElement;
    fireEvent.load(img);

    await waitFor(() => expect(container.querySelector('.chat-local-image-preview-loading')).toBeNull());
    expect(container.querySelector('img')).not.toBeNull();
  });

  it('fails explicitly and drops the image when the streamed URL errors', async () => {
    const loader = vi.fn(async () => ({ dataUrl: STREAM_URL, alt: 'pic.png' }));
    const { container } = render(<ChatLocalImagePreview path="/repo/pic.png" loadImagePreview={loader} />);
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());

    fireEvent.error(container.querySelector('img') as HTMLImageElement);

    // A dead handle must not leave a broken image on screen.
    await waitFor(() => expect(container.querySelector('img')).toBeNull());
    expect(container.querySelector('.chat-local-image-preview-loading')).toBeNull();
    // ...and the failure must be VISIBLE. Rendering null made a broken preview
    // indistinguishable from a message that never had an image at all.
    expect(container.querySelector('.chat-local-image-preview-error')).not.toBeNull();
    expect(container.textContent ?? '').not.toBe('');
  });

  it('reports the failure so the cached URL is evicted and the retry re-mints (tsk_5rf R2)', async () => {
    // Without this the component would fail visually while the loader cache
    // kept replaying the same dead URL on every retry.
    const onLoadFailed = vi.fn();
    const loader = vi.fn(async () => ({ dataUrl: STREAM_URL, alt: 'pic.png', onLoadFailed }));
    const { container } = render(<ChatLocalImagePreview path="/repo/pic.png" loadImagePreview={loader} />);
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());

    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    await waitFor(() => expect(onLoadFailed).toHaveBeenCalledTimes(1));
  });

  it('does not report a failure on a successful load (tsk_5rf R2)', async () => {
    const onLoadFailed = vi.fn();
    const loader = vi.fn(async () => ({ dataUrl: STREAM_URL, alt: 'pic.png', onLoadFailed }));
    const { container } = render(<ChatLocalImagePreview path="/repo/pic.png" loadImagePreview={loader} />);
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());

    fireEvent.load(container.querySelector('img') as HTMLImageElement);
    await waitFor(() => expect(container.querySelector('.chat-local-image-preview-loading')).toBeNull());
    expect(onLoadFailed).not.toHaveBeenCalled();
  });

  it('renders caption slot on loaded and error cards without duplicating it during pending settle', async () => {
    const loader = vi.fn(async () => ({ dataUrl: STREAM_URL, alt: 'shot.png' }));
    const { container } = render(
      <ChatLocalImagePreview
        path="/repo/shot.png"
        loadImagePreview={loader}
        caption={<span data-testid="img-cap">#1 shot.png</span>}
      />,
    );

    // Loading placeholder preserves caption cleanly
    expect(container.querySelectorAll('.chat-local-image-preview-caption')).toHaveLength(1);
    expect(container.querySelector('[data-testid="img-cap"]')?.textContent).toBe('#1 shot.png');

    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    // Pending settling renders only 1 caption inside the card
    expect(container.querySelectorAll('.chat-local-image-preview-caption')).toHaveLength(1);

    fireEvent.load(container.querySelector('img') as HTMLImageElement);
    await waitFor(() => expect(container.querySelector('.chat-local-image-preview-loading')).toBeNull());
    expect(container.querySelector('.chat-local-image-preview-caption [data-testid="img-cap"]')).toBeTruthy();

    // Error state preserves caption for click/download fallback
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    await waitFor(() => expect(container.querySelector('.chat-local-image-preview-error')).not.toBeNull());
    expect(container.querySelector('.chat-local-image-preview-error .chat-local-image-preview-caption [data-testid="img-cap"]')).toBeTruthy();
  });

  it('renders lazily with async decoding and recovers from error when retry is clicked', async () => {
    const onLoadFailed = vi.fn();
    const loader = vi
      .fn()
      .mockResolvedValueOnce({ dataUrl: 'https://host/api/server/s1/uploads/dead/download', alt: 'pic.png', onLoadFailed })
      .mockResolvedValueOnce({ dataUrl: STREAM_URL, alt: 'pic.png' });

    const { container } = render(
      <ChatLocalImagePreview
        path="/repo/pic.png"
        loadImagePreview={loader}
        caption={<span data-testid="img-cap">#1 pic.png</span>}
      />,
    );

    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    const initialImg = container.querySelector('img') as HTMLImageElement;
    expect(initialImg.getAttribute('loading')).toBe('lazy');
    expect(initialImg.getAttribute('decoding')).toBe('async');

    // Expire / fail load -> enters error state with retry button, invokes onLoadFailed once.
    fireEvent.error(initialImg);
    await waitFor(() => expect(container.querySelector('.chat-local-image-preview-error')).not.toBeNull());
    expect(onLoadFailed).toHaveBeenCalledTimes(1);

    const retryBtn = container.querySelector('.chat-local-image-preview-retry-btn') as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();
    fireEvent.click(retryBtn!);

    // Retry re-invokes loader cleanly without calling stale onLoadFailed a second time.
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe(STREAM_URL));
    fireEvent.load(container.querySelector('img') as HTMLImageElement);
    await waitFor(() => expect(container.querySelector('.chat-local-image-preview-error')).toBeNull());
    expect(container.querySelector('.chat-local-image-preview-loading')).toBeNull();
    expect(onLoadFailed).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.chat-local-image-preview-caption [data-testid="img-cap"]')).toBeTruthy();
  });

  it('does not flash loading or re-call loadImagePreview when callback identity changes under stable scopeKey or on remount (tsk_103f0d801c)', async () => {
    const cache = new Map<string, { dataUrl: string; alt: string }>();
    const loadCount = vi.fn();

    const makeScopedLoader = (sessionLabel: string) => {
      const fn = (async (targetPath: string) => {
        loadCount(sessionLabel, targetPath);
        const entry = { dataUrl: 'blob:cached-shot', alt: 'shot.png' };
        cache.set(targetPath, entry);
        return entry;
      }) as import('../../src/components/ChatLocalImagePreview.js').ChatLocalImagePreviewLoader;
      fn.scopeKey = 'server:srv-1:cwd:/repo';
      fn.peek = (targetPath: string) => {
        const hit = cache.get(targetPath);
        return hit ? { result: hit, isMaterialized: true, loaded: true } : undefined;
      };
      return fn;
    };

    const loaderTab1 = makeScopedLoader('tab-1');
    const { container, rerender, unmount } = render(
      <ChatLocalImagePreview path="/repo/shot.png" loadImagePreview={loaderTab1} />,
    );
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cached-shot'));
    fireEvent.load(container.querySelector('img') as HTMLImageElement);
    await waitFor(() => expect(container.querySelector('.chat-local-image-preview-loading')).toBeNull());
    expect(loadCount).toHaveBeenCalledTimes(1);

    // Switch tab while mounted -> new loader function identity, same scopeKey -> zero loading flash & zero reload
    const loaderTab2 = makeScopedLoader('tab-2');
    rerender(<ChatLocalImagePreview path="/repo/shot.png" loadImagePreview={loaderTab2} />);
    expect(container.querySelector('.chat-local-image-preview-loading')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cached-shot');
    expect(loadCount).toHaveBeenCalledTimes(1);

    // Unmount and remount (tab switch that unmounts ChatView and switches back) -> immediate 'ok' render with zero loading flash
    unmount();
    const loaderTab1Again = makeScopedLoader('tab-1-again');
    const remounted = render(
      <ChatLocalImagePreview path="/repo/shot.png" loadImagePreview={loaderTab1Again} />,
    );
    expect(remounted.container.querySelector('.chat-local-image-preview-loading')).toBeNull();
    expect(remounted.container.querySelector('img')?.getAttribute('src')).toBe('blob:cached-shot');
    expect(loadCount).toHaveBeenCalledTimes(1);
  });

  it('portals ImageLightbox to document.body when opened inside a contained .chat-virtual-item and cleans up on close/unmount', async () => {
    const loader = vi.fn(async () => ({ dataUrl: STREAM_URL, alt: 'contained.png' }));
    const { container, unmount } = render(
      <div class="chat-virtual-item" style={{ contain: 'layout style' }}>
        <ChatLocalImagePreview path="/repo/contained.png" loadImagePreview={loader} />
      </div>,
    );

    const virtualItem = container.querySelector('.chat-virtual-item') as HTMLElement;
    expect(virtualItem).not.toBeNull();

    await waitFor(() => expect(virtualItem.querySelector('img')).not.toBeNull());
    const thumb = virtualItem.querySelector('img') as HTMLImageElement;
    fireEvent.load(thumb);
    await waitFor(() => expect(virtualItem.querySelector('.chat-local-image-preview-loading')).toBeNull());

    fireEvent.click(thumb);

    await waitFor(() => expect(document.querySelector('[role="dialog"].fb-lightbox')).not.toBeNull());
    const lightbox = document.querySelector('[role="dialog"].fb-lightbox') as HTMLElement;
    expect(lightbox.parentElement).toBe(document.body);
    expect(virtualItem.contains(lightbox)).toBe(false);
    expect(virtualItem.querySelector('.fb-lightbox')).toBeNull();

    // Closing removes the portal cleanly
    fireEvent.click(lightbox.querySelector('.fb-lightbox-close')!);
    await waitFor(() => expect(document.querySelector('[role="dialog"].fb-lightbox')).toBeNull());

    // Reopen and unmount parent -> portal must also be cleanly removed
    fireEvent.click(thumb);
    await waitFor(() => expect(document.querySelector('[role="dialog"].fb-lightbox')).not.toBeNull());
    unmount();
    expect(document.querySelector('[role="dialog"].fb-lightbox')).toBeNull();
  });

  it('live-updates mounted thumbnail and open ImageLightbox on cache update, and closes on deleted event', async () => {
    const listeners = new Set<(event: { kind: 'updated'; result: { dataUrl: string; alt?: string }; isMaterialized: boolean } | { kind: 'deleted' }) => void>();
    const revalidate = vi.fn(async () => ({ status: 'not_modified' }));
    const loader = Object.assign(
      vi.fn(async () => ({ dataUrl: 'data:image/png;base64,OLD=', alt: 'chart.png' })),
      {
        peek: () => ({
          result: { dataUrl: 'data:image/png;base64,OLD=', alt: 'chart.png' },
          isMaterialized: true,
          loaded: true,
        }),
        revalidate,
        subscribe: (_p: string, cb: (event: any) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        scopeKey: 'live-update-scope',
      },
    );

    const { container } = render(<ChatLocalImagePreview path="/repo/chart.png" loadImagePreview={loader} />);
    const thumb = container.querySelector('img') as HTMLImageElement;
    expect(thumb.getAttribute('src')).toBe('data:image/png;base64,OLD=');
    // Peek hit still triggers lightweight background revalidation
    expect(revalidate).toHaveBeenCalledWith('/repo/chart.png');

    // Open lightbox
    fireEvent.click(thumb);
    await waitFor(() => expect(document.querySelector('.fb-lightbox img')?.getAttribute('src')).toBe('data:image/png;base64,OLD='));

    // Disk file replaced -> update broadcast updates BOTH thumbnail and open lightbox in place
    for (const cb of listeners) {
      cb({ kind: 'updated', result: { dataUrl: 'data:image/png;base64,NEW=', alt: 'chart.png' }, isMaterialized: true });
    }
    await waitFor(() => {
      expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,NEW=');
      expect(document.querySelector('.fb-lightbox img')?.getAttribute('src')).toBe('data:image/png;base64,NEW=');
    });

    // Disk file deleted -> error card shown and lightbox closed
    for (const cb of listeners) {
      cb({ kind: 'deleted' });
    }
    await waitFor(() => {
      expect(container.querySelector('.chat-local-image-preview-error')).not.toBeNull();
      expect(document.querySelector('.fb-lightbox')).toBeNull();
    });
  });

  it('ignores late initial load resolution/rejection after a broadcast already delivered a newer image, and ignores stale img.onError', async () => {
    let resolveLoad!: (v: { dataUrl: string; alt?: string }) => void;
    const listeners = new Set<(event: any) => void>();
    const loader = Object.assign(
      vi.fn(() => new Promise<{ dataUrl: string; alt?: string }>((resolve) => {
        resolveLoad = resolve;
      })),
      {
        subscribe: (_p: string, cb: (event: any) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        scopeKey: 'late-load-scope',
      },
    );

    const { container } = render(<ChatLocalImagePreview path="/repo/race.png" loadImagePreview={loader} />);

    // Broadcast newer image v2 BEFORE the initial load() resolves
    for (const cb of listeners) {
      cb({ kind: 'updated', result: { dataUrl: 'data:image/png;base64,V2=', alt: 'race.png' }, isMaterialized: true });
    }
    await waitFor(() => expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,V2='));

    // Now the stale initial load resolves with v1 -> MUST be ignored
    resolveLoad({ dataUrl: 'data:image/png;base64,V1=', alt: 'race.png' });
    await new Promise((r) => setTimeout(r, 10));
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,V2=');

    // A stale img.onError whose src does not match the current preview MUST be ignored
    const img = container.querySelector('img') as HTMLImageElement;
    const origGetAttribute = img.getAttribute.bind(img);
    img.getAttribute = (name: string) => (name === 'src' ? 'data:image/png;base64,V1=' : origGetAttribute(name));
    fireEvent.error(img);
    expect(container.querySelector('.chat-local-image-preview-error')).toBeNull();
    img.getAttribute = origGetAttribute;
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,V2=');
  });
});
