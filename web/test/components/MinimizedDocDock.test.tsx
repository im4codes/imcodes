/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { MinimizedDocDock } from '../../src/components/MinimizedDocDock.js';
import {
  getMinimizedDocFlights,
  resetMinimizedDocFlights,
  triggerMinimizedDocFlight,
} from '../../src/minimized-doc-flight.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && typeof opts.title === 'string' ? `${key}:${opts.title}` : key,
  }),
}));

function mockRect(el: Element, rect: { left: number; top: number; width: number; height: number }): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      ...rect,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => rect,
    }),
  });
}

function stubMatchMedia(reducedMotion: boolean): void {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })));
}

beforeEach(() => {
  vi.useFakeTimers();
  resetMinimizedDocFlights();
  stubMatchMedia(false);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 16));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
});

afterEach(() => {
  cleanup();
  resetMinimizedDocFlights();
  document.querySelectorAll('.minimized-doc-flight-ghost').forEach((n) => n.remove());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MinimizedDocDock', () => {
  it('renders nothing when there are no minimized documents or active flights', () => {
    const { container } = render(<MinimizedDocDock items={[]} />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId('minimized-doc-dock')).toBeNull();
  });

  it('renders a single prominent cloud doc pill with restore cue and independent close handler', () => {
    const onRestore = vi.fn();
    const onClose = vi.fn();
    render(
      <MinimizedDocDock
        zIndex={10040}
        items={[
          {
            key: 'cloud-docs',
            kind: 'cloud_doc',
            title: 'Q4 规划文档.docx',
            fullLabel: 'Q4 规划文档.docx',
            onRestore,
            onClose,
          },
        ]}
      />,
    );

    const dock = screen.getByTestId('minimized-doc-dock') as HTMLElement;
    expect(dock.getAttribute('role')).toBe('region');
    expect(dock.getAttribute('aria-label')).toBe('docDock.aria_label');
    expect(dock.style.zIndex).toBe('10040');

    const item = screen.getByTestId('minimized-doc-dock-item-cloud-docs');
    expect(item.classList.contains('is-cloud_doc')).toBe(true);
    expect(item.querySelector('.minimized-doc-dock-icon')).not.toBeNull();
    expect(item.querySelector('.minimized-doc-dock-restore-cue')).not.toBeNull();

    const restoreBtn = screen.getByTestId('minimized-doc-dock-restore-cloud-docs');
    expect(restoreBtn.getAttribute('title')).toBe('Q4 规划文档.docx');
    expect(restoreBtn.textContent).toContain('Q4 规划文档.docx');

    fireEvent.click(restoreBtn);
    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    const closeBtn = screen.getByTestId('minimized-doc-dock-close-cloud-docs');
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRestore).toHaveBeenCalledTimes(1);
  });

  it('stacks multiple mixed documents vertically with full tooltips for long, CJK, and spaced names', () => {
    const longName = '2026 年度产品路线图 super long filename with spaces and details.md';
    const handlers = {
      cloud: { restore: vi.fn(), close: vi.fn() },
      file1: { restore: vi.fn(), close: vi.fn() },
      file2: { restore: vi.fn(), close: vi.fn() },
    };

    render(
      <MinimizedDocDock
        items={[
          {
            key: 'cloud-docs',
            kind: 'cloud_doc',
            title: 'Spec.docx',
            fullLabel: 'Spec.docx',
            onRestore: handlers.cloud.restore,
            onClose: handlers.cloud.close,
          },
          {
            key: 'file-a',
            kind: 'file',
            title: longName,
            fullLabel: `/repo/docs/${longName}`,
            onRestore: handlers.file1.restore,
            onClose: handlers.file1.close,
          },
          {
            key: 'file-b',
            kind: 'file',
            title: 'notes.ts',
            fullLabel: '/repo/src/notes.ts',
            onRestore: handlers.file2.restore,
            onClose: handlers.file2.close,
          },
        ]}
      />,
    );

    const dock = screen.getByTestId('minimized-doc-dock');
    const items = dock.querySelectorAll('.minimized-doc-dock-item');
    expect(items).toHaveLength(3);
    expect(items[0].classList.contains('is-cloud_doc')).toBe(true);
    expect(items[1].classList.contains('is-file')).toBe(true);
    expect(items[2].classList.contains('is-file')).toBe(true);

    const longRestore = screen.getByTestId('minimized-doc-dock-restore-file-a');
    expect(longRestore.getAttribute('title')).toBe(`/repo/docs/${longName}`);

    fireEvent.click(screen.getByTestId('minimized-doc-dock-close-file-a'));
    expect(handlers.file1.close).toHaveBeenCalledTimes(1);
    expect(handlers.cloud.close).not.toHaveBeenCalled();
    expect(handlers.file2.close).not.toHaveBeenCalled();
    expect(handlers.file1.restore).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('minimized-doc-dock-restore-file-b'));
    expect(handlers.file2.restore).toHaveBeenCalledTimes(1);
    expect(handlers.cloud.restore).not.toHaveBeenCalled();
  });

  it('spawns a GPU minimize flight ghost toward the dock pill, marks arrival pop on landing, and cleans up deterministically', () => {
    const view = render(
      <MinimizedDocDock
        items={[
          {
            key: 'cloud-docs',
            kind: 'cloud_doc',
            title: 'Spec.docx',
            onRestore: () => {},
            onClose: () => {},
          },
        ]}
      />,
    );
    const pill = screen.getByTestId('minimized-doc-dock-item-cloud-docs');
    mockRect(pill, { left: 1080, top: 340, width: 180, height: 36 });

    act(() => {
      triggerMinimizedDocFlight({
        key: 'cloud-docs',
        kind: 'cloud_doc',
        title: 'Spec.docx',
        direction: 'minimize',
        fromRect: { left: 120, top: 80, width: 900, height: 600 },
      });
    });

    const ghost = document.querySelector('[data-testid="minimized-doc-flight-ghost-cloud-docs"]') as HTMLElement | null;
    expect(ghost).not.toBeNull();
    expect(ghost?.getAttribute('data-direction')).toBe('minimize');
    expect(ghost?.style.transform).toBe('translate3d(120px, 80px, 0) scale(1, 1)');
    expect(pill.classList.contains('is-arriving')).toBe(false);

    // Next frame applies GPU translate3d + scale straight to measured dock pill rect
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(ghost?.style.transform).toBe('translate3d(1080px, 340px, 0) scale(0.2, 0.06)');
    expect(ghost?.style.transition).toContain('transform 280ms');

    // Completing transition removes ghost and triggers one-shot arrival pop on the dock pill
    act(() => {
      const ev = new Event('transitionend', { bubbles: true });
      Object.defineProperty(ev, 'propertyName', { value: 'transform' });
      ghost?.dispatchEvent(ev);
    });
    expect(document.querySelector('[data-testid="minimized-doc-flight-ghost-cloud-docs"]')).toBeNull();
    expect(pill.classList.contains('is-arriving')).toBe(true);

    // One-shot animationend clears .is-arriving
    act(() => {
      pill.dispatchEvent(new Event('animationend', { bubbles: true }));
    });
    expect(pill.classList.contains('is-arriving')).toBe(false);

    // Fallback timeout clears both ghost and arrival even if browser drops events
    act(() => {
      triggerMinimizedDocFlight({
        key: 'cloud-docs',
        kind: 'cloud_doc',
        title: 'Spec.docx',
        direction: 'minimize',
        fromRect: { left: 0, top: 0, width: 400, height: 800 },
      });
    });
    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(0);
    expect(pill.classList.contains('is-arriving')).toBe(true);
    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(pill.classList.contains('is-arriving')).toBe(false);

    view.unmount();
  });

  it('plays restore flight ghost even after the last dock item is removed and handles rapid stacked/quoted-key flights', () => {
    const fileKey = 'file:srv-1:/docs/my "quoted" report.docx';
    const view = render(<MinimizedDocDock items={[]} />);

    act(() => {
      triggerMinimizedDocFlight({
        key: fileKey,
        kind: 'file',
        title: 'my "quoted" report.docx',
        direction: 'restore',
        fromRect: { left: 1090, top: 380, width: 170, height: 36 },
        toRect: { left: 200, top: 100, width: 700, height: 500 },
      });
    });

    // Dock region is omitted, while the restore ghost still renders and animates
    expect(screen.queryByTestId('minimized-doc-dock')).toBeNull();
    const restoreGhost = document.querySelector('.minimized-doc-flight-ghost.is-file.is-restore') as HTMLElement | null;
    expect(restoreGhost).not.toBeNull();

    // Rapid re-minimize for the same key replaces the prior ghost (never leaves duplicate ghosts)
    act(() => {
      triggerMinimizedDocFlight({
        key: fileKey,
        kind: 'file',
        title: 'my "quoted" report.docx',
        direction: 'minimize',
        fromRect: { left: 200, top: 100, width: 700, height: 500 },
      });
    });
    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(1);
    expect(document.querySelector('.minimized-doc-flight-ghost')?.getAttribute('data-direction')).toBe('minimize');

    // A second distinct doc animates independently alongside the first
    act(() => {
      triggerMinimizedDocFlight({
        key: 'cloud-docs',
        kind: 'cloud_doc',
        title: 'Spec.docx',
        direction: 'minimize',
        fromRect: { left: 40, top: 40, width: 900, height: 600 },
      });
    });
    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(2);

    // Unmount cleans up all pending timers without crashing
    view.unmount();
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(0);
  });

  it('skips flight ghosts and arrival animations when prefers-reduced-motion is reduce', () => {
    stubMatchMedia(true);
    const view = render(<MinimizedDocDock items={[]} />);

    act(() => {
      const id = triggerMinimizedDocFlight({
        key: 'cloud-docs',
        kind: 'cloud_doc',
        title: 'Spec.docx',
        direction: 'minimize',
        fromRect: { left: 100, top: 100, width: 800, height: 600 },
      });
      expect(id).toBeNull();
    });

    view.rerender(
      <MinimizedDocDock
        items={[
          {
            key: 'cloud-docs',
            kind: 'cloud_doc',
            title: 'Spec.docx',
            onRestore: () => {},
            onClose: () => {},
          },
        ]}
      />,
    );

    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(0);
    expect(screen.getByTestId('minimized-doc-dock-item-cloud-docs').classList.contains('is-arriving')).toBe(false);
  });

  it('purges active and unrendered flights on dock unmount / key remount so old titles never reappear after account switch', () => {
    const view = render(
      <MinimizedDocDock
        key="account-1"
        items={[
          {
            key: 'cloud-docs',
            kind: 'cloud_doc',
            title: 'Account1-Secret.docx',
            onRestore: () => {},
            onClose: () => {},
          },
        ]}
      />,
    );

    act(() => {
      triggerMinimizedDocFlight({
        key: 'cloud-docs',
        kind: 'cloud_doc',
        title: 'Account1-Secret.docx',
        direction: 'minimize',
        fromRect: { left: 100, top: 80, width: 800, height: 500 },
      });
    });
    expect(document.querySelector('.minimized-doc-flight-ghost')?.textContent).toContain('Account1-Secret.docx');
    expect(getMinimizedDocFlights()).toHaveLength(1);

    // 1. Key remount (like InternalMainApp account switch) clears the old flight synchronously
    view.rerender(<MinimizedDocDock key="account-2" items={[]} />);
    expect(getMinimizedDocFlights()).toEqual([]);
    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(0);
    expect(document.body.textContent).not.toContain('Account1-Secret.docx');

    // 2. Unmount mid-flight clears store snapshot so a brand-new mount cannot resurrect it
    act(() => {
      triggerMinimizedDocFlight({
        key: 'file:acct2-doc',
        kind: 'file',
        title: 'Account2-Private.pdf',
        direction: 'minimize',
        fromRect: { left: 50, top: 50, width: 600, height: 400 },
      });
    });
    expect(getMinimizedDocFlights()).toHaveLength(1);
    view.unmount();
    expect(getMinimizedDocFlights()).toEqual([]);
    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(0);

    const remounted = render(<MinimizedDocDock key="account-3" items={[]} />);
    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(0);
    expect(document.body.textContent).not.toContain('Account2-Private.pdf');

    // 3. Restoring the last pill (items -> []) while dock stays mounted still plays the restore ghost
    remounted.rerender(
      <MinimizedDocDock
        key="account-3"
        items={[
          {
            key: 'cloud-docs',
            kind: 'cloud_doc',
            title: 'LastDoc.docx',
            onRestore: () => {},
            onClose: () => {},
          },
        ]}
      />,
    );
    act(() => {
      triggerMinimizedDocFlight({
        key: 'cloud-docs',
        kind: 'cloud_doc',
        title: 'LastDoc.docx',
        direction: 'restore',
        fromRect: { left: 1080, top: 340, width: 180, height: 36 },
        toRect: { left: 100, top: 80, width: 800, height: 500 },
      });
    });
    remounted.rerender(<MinimizedDocDock key="account-3" items={[]} />);
    expect(getMinimizedDocFlights()).toHaveLength(1);
    expect(document.querySelector('.minimized-doc-flight-ghost.is-restore')?.textContent).toContain('LastDoc.docx');
    act(() => {
      vi.advanceTimersByTime(450);
    });
    expect(getMinimizedDocFlights()).toEqual([]);
    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(0);
  });

  it('instantly scrolls clipped dock items into view on short mobile viewports before measuring flight target and cleans up on rapid switch', () => {
    const items = Array.from({ length: 8 }, (_, idx) => ({
      key: `file:f${idx}`,
      kind: 'file' as const,
      title: `doc-${idx}.pdf`,
      onRestore: () => {},
      onClose: () => {},
    }));
    const view = render(<MinimizedDocDock items={items} />);
    const dock = screen.getByTestId('minimized-doc-dock') as HTMLElement;
    dock.style.paddingTop = '6px';
    dock.style.paddingBottom = '6px';
    let scrollTop = 0;
    Object.defineProperty(dock, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, v);
      },
    });
    // Simulate 844x390 landscape mobile dock clipped at bottom 342px
    mockRect(dock, { left: 660, top: 48, width: 178, height: 294 });

    const newItem = {
      key: 'file:f8',
      kind: 'file' as const,
      title: 'doc-8.pdf',
      onRestore: () => {},
      onClose: () => {},
    };
    view.rerender(<MinimizedDocDock items={[...items, newItem]} />);

    // Bind dynamic rect for the 9th pill: starts clipped at 422..460px, shifts by -scrollTop
    const pill8 = screen.getByTestId('minimized-doc-dock-item-file:f8');
    Object.defineProperty(pill8, 'getBoundingClientRect', {
      configurable: true,
      value: () => {
        const top = 422 - scrollTop;
        return { left: 664, top, width: 170, height: 38, right: 834, bottom: top + 38, x: 664, y: top, toJSON: () => ({}) };
      },
    });

    act(() => {
      triggerMinimizedDocFlight({
        key: 'file:f8',
        kind: 'file',
        title: 'doc-8.pdf',
        direction: 'minimize',
        fromRect: { left: 0, top: 0, width: 844, height: 390 },
      });
    });
    act(() => {
      vi.advanceTimersByTime(20);
    });

    // Dock scrolled internally so item bottom (460 - 124 = 336) sits inside visible bottom (342 - 6 = 336)
    expect(scrollTop).toBe(124);
    const ghost = document.querySelector('[data-testid="minimized-doc-flight-ghost-file:f8"]') as HTMLElement | null;
    expect(ghost).not.toBeNull();
    const match = ghost?.style.transform.match(/translate3d\(([^,]+)px,\s*([^,]+)px,\s*0\)/);
    expect(match).not.toBeNull();
    const targetY = Number(match![2]);
    expect(targetY).toBeGreaterThanOrEqual(48 + 6);
    expect(targetY + 38).toBeLessThanOrEqual(342 - 6);

    // Rapid switch to restore cancels minimize flight and cleans up cleanly
    act(() => {
      triggerMinimizedDocFlight({
        key: 'file:f8',
        kind: 'file',
        title: 'doc-8.pdf',
        direction: 'restore',
        fromRect: { left: 664, top: targetY, width: 170, height: 38 },
        toRect: { left: 0, top: 0, width: 844, height: 390 },
      });
    });
    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(1);
    expect(document.querySelector('.minimized-doc-flight-ghost')?.getAttribute('data-direction')).toBe('restore');
    act(() => {
      vi.advanceTimersByTime(450);
    });
    expect(getMinimizedDocFlights()).toEqual([]);
    expect(document.querySelectorAll('.minimized-doc-flight-ghost')).toHaveLength(0);
  });
});
