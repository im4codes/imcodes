/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const buildAttachmentDownloadUrl = vi.hoisted(() => vi.fn());
vi.mock('../src/api.js', () => ({ buildAttachmentDownloadUrl }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key) }),
}));
vi.mock('../src/components/ImageLightbox.js', async () => {
  const { createPortal } = await import('preact/compat');
  return {
    ImageLightbox: ({ src, onClose, onImageError, overlayClass }: { src: string; onClose(): void; onImageError?: () => void; overlayClass?: string }) => {
      const node = (
        <div data-testid="lightbox" data-src={src} class={overlayClass}>
          <button onClick={onClose}>close</button>
          <button onClick={() => onImageError?.()}>image-error</button>
        </div>
      );
      return typeof document !== 'undefined' && document.body ? createPortal(node, document.body) : node;
    },
  };
});

import { ComposerAttachmentBadge } from '../src/components/ComposerAttachmentBadge.js';
import { forgetAttachmentPreview, rememberAttachmentPreview } from '../src/attachment-preview-cache.js';
import { ATTACHMENT_PREVIEW_LAYER_CLASS } from '../src/components/ComposerAttachmentBadge.js';
import { attachmentPreviewSize, attachmentPreviewLeft, ATTACHMENT_PREVIEW_CHROME } from '../src/attachment-preview-size.js';
import { resolve } from 'node:path';
import { readStylesheetWithImports } from './helpers/read-css.js';

const base = { seq: 1, name: 'image.png', path: '/tmp/up/image.png', removing: false, onRemove: vi.fn() };

// Preact binds `onPointerEnter` to the lowercase event only when the DOM has an
// `onpointerenter` property; older jsdom builds do not, and it then listens for
// the literal `PointerEnter`. Real browsers always have it, so dispatch
// whichever name this environment is listening on.
function firePointer(el: Element, base: 'enter' | 'leave' | 'move', pointerType: string, clientX?: number, clientY?: number) {
  const name = `pointer${base}`;
  const fallback = `Pointer${base[0]!.toUpperCase()}${base.slice(1)}`;
  const build = (type: string) => {
    const event = new MouseEvent(type, {
      bubbles: base === 'move',
      clientX: clientX ?? 0,
      clientY: clientY ?? 0,
    }) as MouseEvent & { pointerType?: string };
    Object.defineProperty(event, 'pointerType', { value: pointerType, configurable: true });
    return event;
  };
  act(() => {
    if (`on${name}` in el) {
      el.dispatchEvent(build(name));
    } else {
      if (base === 'move') el.dispatchEvent(build(name));
      el.dispatchEvent(build(fallback));
    }
  });
}
const enter = (el: Element, pointerType: string) => firePointer(el, 'enter', pointerType);

describe('ComposerAttachmentBadge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    buildAttachmentDownloadUrl.mockReset();
    buildAttachmentDownloadUrl.mockResolvedValue('https://srv/api/server/s1/uploads/att1/download');
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = vi.fn(() => 'blob:local-1');
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    cleanup();
    forgetAttachmentPreview(base.path);
    vi.useRealTimers();
  });

  it('previews an image on mouse hover, from the local copy when the upload is still in memory', () => {
    rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }));
    const { container } = render(<ComposerAttachmentBadge {...base} />);
    const badge = container.querySelector('.attachment-badge')!;
    enter(badge, 'mouse');
    expect(document.querySelector('.attachment-hover-preview')).toBeNull(); // not before the short delay
    act(() => { vi.advanceTimersByTime(200); });
    const preview = document.querySelector('.attachment-hover-preview img') as HTMLImageElement;
    expect(preview.getAttribute('src')).toBe('blob:local-1');
    expect(document.querySelector('.attachment-hover-preview-caption')!.textContent).toContain('#1 image.png');
    expect(buildAttachmentDownloadUrl).not.toHaveBeenCalled();

    firePointer(badge, 'leave', 'mouse');
    expect(document.querySelector('.attachment-hover-preview')).toBeNull();
  });

  it('falls back to the authenticated download URL for an attachment restored from a saved draft', async () => {
    const { container } = render(
      <ComposerAttachmentBadge {...base} attachmentId="att1" serverId="s1" sessionName="deck_x" />,
    );
    enter(container.querySelector('.attachment-badge')!, 'mouse');
    await act(async () => { vi.advanceTimersByTime(200); await Promise.resolve(); });
    expect(buildAttachmentDownloadUrl).toHaveBeenCalledWith('s1', 'att1', 'deck_x');
    expect((document.querySelector('.attachment-hover-preview img') as HTMLImageElement).getAttribute('src'))
      .toBe('https://srv/api/server/s1/uploads/att1/download');
  });

  // The live server's CSP had no `blob:` in img-src, so a chip's local preview <img src="blob:..."> never loaded (the
  // browser blocks it and fires `error`). The chip must then use the uploaded file's download URL instead of staying blank.
  it('hover: a local preview the page refuses to load falls back to the download URL', async () => {
    rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }), { serverId: 's1', sessionName: 'deck_x' });
    const { container } = render(<ComposerAttachmentBadge {...base} attachmentId="att1" serverId="s1" sessionName="deck_x" />);
    enter(container.querySelector('.attachment-badge')!, 'mouse');
    act(() => { vi.advanceTimersByTime(200); });
    const blocked = document.querySelector('.attachment-hover-preview img') as HTMLImageElement;
    expect(blocked.getAttribute('src')).toBe('blob:local-1');
    expect(buildAttachmentDownloadUrl).not.toHaveBeenCalled();
    await act(async () => { fireEvent.error(blocked); await Promise.resolve(); await Promise.resolve(); });
    expect(buildAttachmentDownloadUrl).toHaveBeenCalledWith('s1', 'att1', 'deck_x');
    expect((document.querySelector('.attachment-hover-preview img') as HTMLImageElement).getAttribute('src'))
      .toBe('https://srv/api/server/s1/uploads/att1/download');
    // The refused object URL is released and not offered again.
    expect((URL as unknown as { revokeObjectURL: ReturnType<typeof vi.fn> }).revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
  });

  it('tap: the full preview falls back the same way, and once the download URL fails too it says so', async () => {
    rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }), { serverId: 's1' });
    const { container, getByRole, getByTestId } = render(<ComposerAttachmentBadge {...base} attachmentId="att1" serverId="s1" />);
    fireEvent.click(getByRole('button', { name: /upload\.preview_attachment/ }));
    expect(getByTestId('lightbox').getAttribute('data-src')).toBe('blob:local-1');
    await act(async () => { fireEvent.click(getByRole('button', { name: 'image-error' })); await Promise.resolve(); await Promise.resolve(); });
    expect(getByTestId('lightbox').getAttribute('data-src')).toBe('https://srv/api/server/s1/uploads/att1/download');
    // The download URL is refused too: no loop, an honest message.
    await act(async () => { fireEvent.click(getByRole('button', { name: 'image-error' })); await Promise.resolve(); });
    expect(buildAttachmentDownloadUrl).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="lightbox"]')).toBeNull();
    expect(document.querySelector('.attachment-lightbox-pending')!.textContent).toBe('upload.preview_unavailable');
  });

  it('a local preview that fails with no uploaded file to fall back to says so', async () => {
    rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }));
    const { container } = render(<ComposerAttachmentBadge {...base} />);
    enter(container.querySelector('.attachment-badge')!, 'mouse');
    act(() => { vi.advanceTimersByTime(200); });
    await act(async () => { fireEvent.error(document.querySelector('.attachment-hover-preview img')!); await Promise.resolve(); });
    expect(document.querySelector('.attachment-hover-preview img')).toBeNull();
    expect(document.querySelector('.attachment-hover-preview-state')!.textContent).toBe('upload.preview_unavailable');
  });

  it('several attachments each fall back to their own download URL', async () => {
    buildAttachmentDownloadUrl.mockImplementation(async (_server: string, id: string) => `https://srv/dl/${id}`);
    const paths = ['/tmp/up/a/one.png', '/tmp/up/b/two.jpg'];
    let counter = 0;
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = vi.fn(() => `blob:local-${++counter}`);
    for (const path of paths) rememberAttachmentPreview(path, new File(['x'], path.split('/').pop()!, { type: 'image/png' }), { serverId: 's1' });
    const { container } = render(
      <>
        <ComposerAttachmentBadge {...base} seq={1} name="one.png" path={paths[0]!} attachmentId="aaa" serverId="s1" />
        <ComposerAttachmentBadge {...base} seq={2} name="two.jpg" path={paths[1]!} attachmentId="bbb" serverId="s1" />
      </>,
    );
    const badges = [...container.querySelectorAll('.attachment-badge')];
    for (const [index, badge] of badges.entries()) {
      enter(badge, 'mouse');
      act(() => { vi.advanceTimersByTime(200); });
      const img = document.querySelector('.attachment-hover-preview img') as HTMLImageElement;
      expect(img.getAttribute('src')).toBe(`blob:local-${index + 1}`);
      await act(async () => { fireEvent.error(img); await Promise.resolve(); await Promise.resolve(); });
      expect((document.querySelector('.attachment-hover-preview img') as HTMLImageElement).getAttribute('src')).toBe(`https://srv/dl/${index === 0 ? 'aaa' : 'bbb'}`);
      firePointer(badge, 'leave', 'mouse');
    }
    for (const path of paths) forgetAttachmentPreview(path, undefined, { serverId: 's1' });
  });

  it('keeps the serverId in the restored preview URL instead of using a host-global route', async () => {
    buildAttachmentDownloadUrl.mockResolvedValue('https://srv/api/server/server-211/uploads/att1/download?sessionName=deck_x');
    const { container } = render(
      <ComposerAttachmentBadge {...base} attachmentId="att1" serverId="server-211" sessionName="deck_x" />,
    );
    enter(container.querySelector('.attachment-badge')!, 'mouse');
    await act(async () => { vi.advanceTimersByTime(200); await Promise.resolve(); });
    const source = (document.querySelector('.attachment-hover-preview img') as HTMLImageElement).getAttribute('src');
    expect(source).toContain('/api/server/server-211/uploads/att1/download');
    expect(buildAttachmentDownloadUrl).toHaveBeenCalledWith('server-211', 'att1', 'deck_x');
  });

  it('does not open a hover popover for touch, but a tap opens the full preview', async () => {
    rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }));
    const { container, getByRole, getByTestId } = render(<ComposerAttachmentBadge {...base} />);
    enter(container.querySelector('.attachment-badge')!, 'touch');
    act(() => { vi.advanceTimersByTime(500); });
    expect(document.querySelector('.attachment-hover-preview')).toBeNull();

    fireEvent.click(getByRole('button', { name: /upload\.preview_attachment/ }));
    expect(getByTestId('lightbox').getAttribute('data-src')).toBe('blob:local-1');
    fireEvent.click(getByRole('button', { name: 'close' }));
    expect(document.querySelector('[data-testid="lightbox"]')).toBeNull();
  });

  it('says so when a preview cannot be produced', async () => {
    buildAttachmentDownloadUrl.mockRejectedValue(new Error('nope'));
    const { container } = render(<ComposerAttachmentBadge {...base} attachmentId="att1" serverId="s1" />);
    enter(container.querySelector('.attachment-badge')!, 'mouse');
    await act(async () => { vi.advanceTimersByTime(200); await Promise.resolve(); await Promise.resolve(); });
    expect(document.querySelector('.attachment-hover-preview-state')!.textContent).toBe('upload.preview_unavailable');
  });

  it('leaves non-image attachments as plain chips', () => {
    const { container } = render(
      <ComposerAttachmentBadge {...base} name="report.pdf" path="/tmp/up/report.pdf" />,
    );
    expect(container.querySelector('.attachment-badge-main')).toBeNull();
    expect(container.querySelector('.attachment-badge')!.classList.contains('is-previewable')).toBe(false);
    enter(container.querySelector('.attachment-badge')!, 'mouse');
    act(() => { vi.advanceTimersByTime(500); });
    expect(document.querySelector('.attachment-hover-preview')).toBeNull();
  });

  it('keeps the original display name while normalizing the storage basename', () => {
    const { container } = render(
      <ComposerAttachmentBadge {...base} name="a<b>:c?.png" path="/tmp/up/a_b_c_.png" />,
    );
    expect(container.querySelector('.attachment-badge-name')?.textContent).toBe('a<b>:c?.png');
    expect(container.querySelector('.attachment-badge')?.classList.contains('is-previewable')).toBe(true);
  });

  it('removing does not open the preview', () => {
    const onRemove = vi.fn();
    const { container } = render(<ComposerAttachmentBadge {...base} onRemove={onRemove} />);
    fireEvent.click(container.querySelector('.attachment-badge-remove')!);
    expect(onRemove).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-testid="lightbox"]')).toBeNull();
  });

  // "手机的预览图不要被其他组件挡住": the chip lives in `.attachment-badges` (position: relative; z-index: 1), so an overlay
  // rendered there ranks as z-index 1 against the app bars and the composer. Every overlay the chip opens goes to <body>.
  describe('layering', () => {
    const insideChip = (el: Element | null) => !!el?.closest('.attachment-badges, .attachment-badge');
    const composer = (children: preact.ComponentChild) => (
      <div class="controls"><div class="attachment-badges">{children}</div></div>
    );

    it('renders the hover popover, the lightbox and the loading cover as direct children of <body>, not inside the composer', async () => {
      rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }));
      const { container, getByRole } = render(composer(<ComposerAttachmentBadge {...base} />));
      enter(container.querySelector('.attachment-badge')!, 'mouse');
      act(() => { vi.advanceTimersByTime(200); });
      const hover = document.querySelector('.attachment-hover-preview')!;
      expect(hover.parentElement).toBe(document.body);
      expect(hover.classList.contains(ATTACHMENT_PREVIEW_LAYER_CLASS)).toBe(true);
      expect(insideChip(hover)).toBe(false);
      expect(container.querySelector('.attachment-hover-preview')).toBeNull();

      fireEvent.click(getByRole('button', { name: /upload\.preview_attachment/ }));
      const lightbox = document.querySelector('[data-testid="lightbox"]')!;
      expect(lightbox.parentElement).toBe(document.body);
      expect(lightbox.classList.contains(ATTACHMENT_PREVIEW_LAYER_CLASS)).toBe(true);
      expect(insideChip(lightbox)).toBe(false);
      fireEvent.click(getByRole('button', { name: 'close' }));
      expect(document.querySelector('[data-testid="lightbox"]')).toBeNull();

      // The cover shown while the picture loads (or when it cannot) is layered the same way.
      buildAttachmentDownloadUrl.mockImplementation(() => new Promise(() => {}));
      const second = render(composer(<ComposerAttachmentBadge {...base} name="two.png" path="/tmp/up/two.png" attachmentId="b" serverId="s1" />));
      fireEvent.click(second.container.querySelector('.attachment-badge-main')!);
      const cover = document.querySelector('.attachment-lightbox-pending')!;
      expect(cover.parentElement).toBe(document.body);
      expect(cover.classList.contains(ATTACHMENT_PREVIEW_LAYER_CLASS)).toBe(true);
    });

    it('gives the overlay class to the real lightbox overlay and removes every overlay with the chip', () => {
      rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }));
      const view = render(composer(<ComposerAttachmentBadge {...base} />));
      fireEvent.click(view.getByRole('button', { name: /upload\.preview_attachment/ }));
      expect(document.body.querySelectorAll('[data-testid="lightbox"]')).toHaveLength(1);
      view.unmount();
      expect(document.body.querySelector('[data-testid="lightbox"]')).toBeNull();
      expect(document.body.querySelector('.attachment-hover-preview')).toBeNull();
    });

    it('the layer sits above every other app layer except the settings / OpenSpec dialogs, and follows the visual viewport', () => {
      const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'));
      const layer = Number(/--layer-attachment-preview:\s*(\d+)/.exec(css)![1]);
      const zIndexes = [...css.matchAll(/z-index:\s*(\d+)/g)].map((m) => Number(m[1]));
      const DIALOG_FLOOR = 2147483645;
      expect(Math.max(...zIndexes.filter((z) => z < DIALOG_FLOOR))).toBeLessThan(layer);
      expect(layer).toBeLessThan(DIALOG_FLOOR);
      const ruleOf = (selector: string) => css.slice(css.indexOf(selector), css.indexOf('}', css.indexOf(selector)));
      expect(ruleOf('.attachment-hover-preview {')).toContain('z-index: var(--layer-attachment-preview)');
      expect(ruleOf('.attachment-lightbox-pending {')).toContain('z-index: var(--layer-attachment-preview)');
      // The lightbox shares `.fb-lightbox` (z-index 9999 for the file browser); the chip's layer class overrides it.
      expect(ruleOf('.fb-lightbox.attachment-preview-layer')).toContain('z-index: var(--layer-attachment-preview)');
      // A phone's soft keyboard shrinks the visual viewport, not the layout one: the cover takes --vvh like the other full-screen layers.
      expect(css).toMatch(/\.fb-lightbox\.attachment-preview-layer[^{]*\{[^}]*height: var\(--vvh, var\(--imcodes-ui-dvh\)\)/);
    });
  });

  describe('size of the hover bubble', () => {
    const setViewport = (width: number, height: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
    };
    const loadImage = (img: HTMLImageElement, width: number, height: number) => {
      Object.defineProperty(img, 'naturalWidth', { configurable: true, value: width });
      Object.defineProperty(img, 'naturalHeight', { configurable: true, value: height });
      act(() => { img.dispatchEvent(new Event('load')); });
    };
    const chipAt = (container: HTMLElement, rect: { left: number; top: number }) => {
      const badge = container.querySelector('.attachment-badge') as HTMLElement;
      vi.spyOn(badge, 'getBoundingClientRect').mockReturnValue({ left: rect.left, top: rect.top, right: rect.left + 90, bottom: rect.top + 24, width: 90, height: 24, x: rect.left, y: rect.top, toJSON: () => ({}) } as DOMRect);
      return badge;
    };

    it('is sized from the viewport and the picture\'s own pixels: a 1970 x 350 chat screenshot is shown wide, not as a 264 px sliver', () => {
      setViewport(1440, 900);
      rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }));
      const { container } = render(<ComposerAttachmentBadge {...base} />);
      enter(chipAt(container, { left: 40, top: 840 }), 'mouse');
      act(() => { vi.advanceTimersByTime(200); });
      const img = document.querySelector('.attachment-hover-preview img') as HTMLImageElement;
      // Until the picture has been decoded it is measured out of sight and the loading text shows.
      expect(img.classList.contains('is-measuring')).toBe(true);
      expect(document.querySelector('.attachment-hover-preview-state')!.textContent).toBe('upload.preview_loading');
      loadImage(img, 1970, 350);
      const expected = attachmentPreviewSize({ viewport: { width: 1440, height: 900 }, natural: { width: 1970, height: 350 }, availableHeight: 900 - (900 - 840 + 8) - 12 });
      expect(img.style.width).toBe(`${expected.width}px`);
      expect(img.style.height).toBe(`${expected.height}px`);
      expect(expected.width).toBeGreaterThan(1200);
      expect(img.classList.contains('is-measuring')).toBe(false);
      expect(document.querySelector('.attachment-hover-preview-state')).toBeNull();
      // It is the ORIGINAL (the same object URL, no thumbnail), the bubble stays in the viewport and out of the pointer's way.
      expect(img.getAttribute('src')).toBe('blob:local-1');
      const bubble = document.querySelector('.attachment-hover-preview') as HTMLElement;
      const left = Number.parseFloat(bubble.style.left);
      expect(left).toBe(attachmentPreviewLeft({ anchorLeft: 40, outerWidth: expected.width + ATTACHMENT_PREVIEW_CHROME.width, viewportWidth: 1440 }));
      expect(left + expected.width + ATTACHMENT_PREVIEW_CHROME.width).toBeLessThanOrEqual(1440);
      expect(bubble.getAttribute('aria-label')).toBe('image.png');
    });

    it('a chip near the right edge pulls the bubble left so none of it is cut off, and a tall picture is limited by the room above the chip', () => {
      setViewport(1440, 900);
      rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }));
      const { container } = render(<ComposerAttachmentBadge {...base} />);
      enter(chipAt(container, { left: 1300, top: 400 }), 'mouse');
      act(() => { vi.advanceTimersByTime(200); });
      const img = document.querySelector('.attachment-hover-preview img') as HTMLImageElement;
      loadImage(img, 1200, 1600);
      const bubble = document.querySelector('.attachment-hover-preview') as HTMLElement;
      const outer = Number.parseFloat(img.style.width) + ATTACHMENT_PREVIEW_CHROME.width;
      expect(Number.parseFloat(bubble.style.left) + outer).toBeLessThanOrEqual(1440 - 12);
      // chip top 400 -> only ~380 px above it: the picture plus its caption fit there
      expect(Number.parseFloat(img.style.height) + ATTACHMENT_PREVIEW_CHROME.height).toBeLessThanOrEqual(400 - 8);
    });

    it('a tiny picture is not stretched, and the bubble neither takes pointer input nor the keyboard focus (no hover loop, no focus steal)', () => {
      setViewport(1440, 900);
      rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }));
      const { container } = render(<ComposerAttachmentBadge {...base} />);
      enter(chipAt(container, { left: 40, top: 840 }), 'mouse');
      act(() => { vi.advanceTimersByTime(200); });
      const img = document.querySelector('.attachment-hover-preview img') as HTMLImageElement;
      loadImage(img, 16, 16);
      expect(img.style.width).toBe('16px');
      expect(img.style.height).toBe('16px');
      const active = document.activeElement;
      const bubble = document.querySelector('.attachment-hover-preview') as HTMLElement;
      expect(bubble.tabIndex).toBe(-1);
      expect(bubble.querySelector('button, a, input, [tabindex]')).toBeNull();
      expect(document.activeElement).toBe(active);
    });

    it('the size follows the source: after a fallback to the download URL the new picture is measured again', async () => {
      setViewport(1440, 900);
      rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }), { serverId: 's1' });
      const { container } = render(<ComposerAttachmentBadge {...base} attachmentId="att1" serverId="s1" />);
      enter(chipAt(container, { left: 40, top: 840 }), 'mouse');
      act(() => { vi.advanceTimersByTime(200); });
      loadImage(document.querySelector('.attachment-hover-preview img') as HTMLImageElement, 400, 300);
      await act(async () => { fireEvent.error(document.querySelector('.attachment-hover-preview img')!); await Promise.resolve(); await Promise.resolve(); });
      const next = document.querySelector('.attachment-hover-preview img') as HTMLImageElement;
      expect(next.getAttribute('src')).toBe('https://srv/api/server/s1/uploads/att1/download');
      expect(next.classList.contains('is-measuring')).toBe(true);
      loadImage(next, 1970, 350);
      expect(Number.parseFloat(next.style.width)).toBeGreaterThan(1200);
    });

    it('several chips are each sized from their own picture', () => {
      setViewport(1440, 900);
      const paths = ['/tmp/up/a/one.png', '/tmp/up/b/two.png'];
      let counter = 0;
      (URL as unknown as { createObjectURL: unknown }).createObjectURL = vi.fn(() => `blob:size-${++counter}`);
      for (const path of paths) rememberAttachmentPreview(path, new File(['x'], 'x.png', { type: 'image/png' }));
      const { container } = render(
        <>
          <ComposerAttachmentBadge {...base} seq={1} name="one.png" path={paths[0]!} />
          <ComposerAttachmentBadge {...base} seq={2} name="two.png" path={paths[1]!} />
        </>,
      );
      const badges = [...container.querySelectorAll('.attachment-badge')] as HTMLElement[];
      const sizes: string[] = [];
      for (const [index, badge] of badges.entries()) {
        vi.spyOn(badge, 'getBoundingClientRect').mockReturnValue({ left: 40 + index * 100, top: 840, right: 130, bottom: 864, width: 90, height: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
        enter(badge, 'mouse');
        act(() => { vi.advanceTimersByTime(200); });
        const img = document.querySelector('.attachment-hover-preview img') as HTMLImageElement;
        loadImage(img, index === 0 ? 1970 : 1200, index === 0 ? 350 : 1600);
        sizes.push(`${img.style.width}x${img.style.height}`);
        firePointer(badge, 'leave', 'mouse');
      }
      expect(sizes[0]).not.toBe(sizes[1]);
      expect(Number.parseFloat(sizes[0]!)).toBeGreaterThan(1200);
    });
  });

  it('closes active preview and suppresses pointer hover after shortcut navigation until real pointer coordinate change without resetting debounce', async () => {
    const { suppressHoverPreviewsUntilPointerMove, resetHoverPreviewGateForTests } = await import('../src/hover-preview-gate.js');
    resetHoverPreviewGateForTests();
    rememberAttachmentPreview(base.path, new File(['x'], 'image.png', { type: 'image/png' }));
    const { container } = render(<ComposerAttachmentBadge {...base} />);
    const badge = container.querySelector('.attachment-badge')!;

    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 80, clientY: 90 })); });
    enter(badge, 'mouse');
    act(() => { vi.advanceTimersByTime(200); });
    expect(document.querySelector('.attachment-hover-preview')).not.toBeNull();

    // Shortcut suppresses & closes active preview.
    act(() => { suppressHoverPreviewsUntilPointerMove(); });
    expect(document.querySelector('.attachment-hover-preview')).toBeNull();

    // Synthetic pointerenter and same-coord pointermove must not schedule or open preview.
    enter(badge, 'mouse');
    firePointer(badge, 'move', 'mouse', 80, 90);
    act(() => { vi.advanceTimersByTime(250); });
    expect(document.querySelector('.attachment-hover-preview')).toBeNull();

    // Touch pointermove must not lift suppression.
    firePointer(badge, 'move', 'touch', 85, 95);
    act(() => { vi.advanceTimersByTime(250); });
    expect(document.querySelector('.attachment-hover-preview')).toBeNull();

    // Real pointer move inside badge schedules hover preview, and a consecutive move does not reset the 140ms timer.
    firePointer(badge, 'move', 'mouse', 82, 90);
    act(() => { vi.advanceTimersByTime(100); });
    firePointer(badge, 'move', 'mouse', 83, 90);
    act(() => { vi.advanceTimersByTime(45); });
    expect(document.querySelector('.attachment-hover-preview')).not.toBeNull();
    resetHoverPreviewGateForTests();
  });
});
