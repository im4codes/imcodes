import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import { MobileServerMenu } from '../../src/components/MobileServerMenu.js';
import { MobileServerMenuItem } from '../../src/components/MobileServerMenuItem.js';

const originalOnPointerDown = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'onpointerdown');

beforeAll(() => {
  // Preact binds native lowercase `pointerdown` only when `onpointerdown` is present on the DOM prototype;
  // jsdom lacks it and otherwise binds `PointerDown`.
  Object.defineProperty(HTMLElement.prototype, 'onpointerdown', {
    configurable: true,
    writable: true,
    value: null,
  });
});

afterAll(() => {
  if (originalOnPointerDown) {
    Object.defineProperty(HTMLElement.prototype, 'onpointerdown', originalOnPointerDown);
  } else {
    delete (HTMLElement.prototype as HTMLElement & { onpointerdown?: unknown }).onpointerdown;
  }
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('MobileServerMenu', () => {
  it('fills space below its actual anchor and tracks rotation/keyboard without changing the content', () => {
    const viewport = Object.assign(new EventTarget(), { offsetTop: 0, height: 700 });
    vi.stubGlobal('visualViewport', viewport);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 60 } as DOMRect);
    const removed = vi.spyOn(viewport, 'removeEventListener');
    const { container, unmount } = render(<MobileServerMenu><button>Server</button></MobileServerMenu>);
    const menu = container.firstElementChild as HTMLElement;
    const available = () => menu.style.getPropertyValue('--mobile-server-menu-available-height');
    expect(available()).toBe('640px');
    viewport.height = 360;
    viewport.dispatchEvent(new Event('resize'));
    expect(available()).toBe('300px');
    viewport.offsetTop = 20;
    viewport.dispatchEvent(new Event('scroll'));
    expect(available()).toBe('320px');
    viewport.height = 20;
    viewport.offsetTop = 0;
    window.dispatchEvent(new Event('resize'));
    expect(available()).toBe('0px');
    expect(menu.textContent).toBe('Server');
    unmount();
    expect(removed.mock.calls.map(([event]) => event)).toEqual(['resize', 'scroll']);
  });
  it('falls back to the layout viewport when visualViewport is absent', () => {
    vi.stubGlobal('visualViewport', undefined);
    vi.stubGlobal('innerHeight', 600);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 72 } as DOMRect);
    const { container } = render(<MobileServerMenu>Servers</MobileServerMenu>);
    expect((container.firstElementChild as HTMLElement).style.getPropertyValue('--mobile-server-menu-available-height')).toBe('528px');
  });

  it('defers MobileServerMenuItem label measurement out of synchronous mount and skips touch pointerdown prewarm', () => {
    const queuedRaf: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      queuedRaf.push(cb);
      return queuedRaf.length;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const measureRectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    const onPrewarm = vi.fn();
    const onClick = vi.fn();

    const { container } = render(
      <MobileServerMenuItem
        server={{ id: 'srv-touch', name: 'Touch Box', remark: null, isSharedIn: false }}
        presence="online"
        pushEnabled={false}
        onPrewarm={onPrewarm}
        onClick={onClick}
        onContextMenu={vi.fn()}
      />,
    );

    // First paint completes without forcing synchronous getBoundingClientRect per server item.
    expect(measureRectSpy).not.toHaveBeenCalled();
    expect(queuedRaf.length).toBe(1);

    const btn = container.querySelector('.mobile-server-menu-server') as HTMLButtonElement;
    fireEvent(btn, new Event('pointerdown', { bubbles: true }));
    expect(onPrewarm).toHaveBeenCalledTimes(1);

    onPrewarm.mockClear();
    const touchDown = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(touchDown, 'pointerType', { value: 'touch' });
    fireEvent(btn, touchDown);
    expect(onPrewarm).not.toHaveBeenCalled();

    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
