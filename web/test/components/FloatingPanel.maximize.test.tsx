/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { FloatingPanel } from '../../src/components/FloatingPanel.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => ({
      'window.maximize': 'Maximize',
      'window.restore': 'Restore',
      'window.minimize': 'Minimize',
      'window.close': 'Close',
      'sidebar.pin_to_sidebar': 'Pin to sidebar',
    })[key] ?? key,
  }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('FloatingPanel maximize integration', () => {
  it('shows a maximize control for an opted-in file browser panel', () => {
    render(
      <FloatingPanel
        id="filebrowser"
        title="Files"
        onClose={() => {}}
        enableMaximize
        isMaximized={false}
        onToggleMaximized={() => {}}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    expect(screen.getByRole('button', { name: 'Maximize' })).toBeTruthy();
  });

  it('does not show a maximize control for other panels by default', () => {
    render(
      <FloatingPanel id="repo" title="Repo" onClose={() => {}}>
        <div>content</div>
      </FloatingPanel>,
    );

    expect(screen.queryByTestId('floating-maximize-toggle')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Maximize' })).toBeNull();
  });

  it('does not show a maximize control when desktop layout capability is disabled', () => {
    render(
      <FloatingPanel
        id="filebrowser"
        title="Files"
        onClose={() => {}}
        enableMaximize
        isMaximized={false}
        desktopLayoutCapable={false}
        onToggleMaximized={() => {}}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    expect(screen.queryByTestId('floating-maximize-toggle')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Maximize' })).toBeNull();
  });

  it('renders maximized geometry exactly from workspace bounds', () => {
    render(
      <FloatingPanel
        id="filebrowser"
        title="Files"
        onClose={() => {}}
        enableMaximize
        isMaximized
        onToggleMaximized={() => {}}
        getMaximizeBounds={() => ({ x: 240, y: 72, w: 1180, h: 720 })}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    const panel = screen.getByTestId('floating-panel-filebrowser') as HTMLElement;
    expect(panel.style.left).toBe('240px');
    expect(panel.style.top).toBe('72px');
    expect(panel.style.width).toBe('1180px');
    expect(panel.style.height).toBe('720px');
    expect(screen.getByRole('button', { name: 'Restore' })).toBeTruthy();
    expect(screen.getByTitle('Files')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
  });

  it('normalizes malformed stored normal geometry instead of rendering NaN styles', () => {
    localStorage.setItem('rcc_float_filebrowser', JSON.stringify({ x: Number.NaN, y: 'bad', w: null, h: Infinity }));

    render(
      <FloatingPanel id="filebrowser" title="Files" onClose={() => {}}>
        <div>content</div>
      </FloatingPanel>,
    );

    const panel = screen.getByTestId('floating-panel-filebrowser') as HTMLElement;
    expect(panel.style.left).not.toContain('NaN');
    expect(panel.style.top).not.toContain('NaN');
    expect(panel.style.width).not.toContain('NaN');
    expect(panel.style.height).not.toContain('NaN');
  });

  it('keeps normal floating geometry above the reserved sub-session strip', () => {
    localStorage.setItem('rcc_float_filebrowser', JSON.stringify({ x: 80, y: 999, w: 700, h: 520 }));

    render(
      <FloatingPanel id="filebrowser" title="Files" onClose={() => {}}>
        <div>content</div>
      </FloatingPanel>,
    );

    const panel = screen.getByTestId('floating-panel-filebrowser') as HTMLElement;
    expect(parseFloat(panel.style.top) + parseFloat(panel.style.height)).toBeLessThanOrEqual(window.innerHeight - 100);
  });

  it('restores offscreen normal floating geometry fully inside the viewport', () => {
    localStorage.setItem('rcc_float_filebrowser', JSON.stringify({ x: 99999, y: 80, w: 700, h: 520 }));

    render(
      <FloatingPanel id="filebrowser" title="Files" onClose={() => {}}>
        <div>content</div>
      </FloatingPanel>,
    );

    const panel = screen.getByTestId('floating-panel-filebrowser') as HTMLElement;
    expect(parseFloat(panel.style.left) + parseFloat(panel.style.width)).toBeLessThanOrEqual(window.innerWidth);
  });

  it('does not persist maximized workspace geometry as normal panel geometry', () => {
    const saved = { x: 80, y: 90, w: 700, h: 520 };
    localStorage.setItem('rcc_float_filebrowser', JSON.stringify(saved));

    render(
      <FloatingPanel
        id="filebrowser"
        title="Files"
        onClose={() => {}}
        enableMaximize
        isMaximized
        onToggleMaximized={() => {}}
        getMaximizeBounds={() => ({ x: 240, y: 72, w: 1180, h: 720 })}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    expect(JSON.parse(localStorage.getItem('rcc_float_filebrowser') ?? '{}')).toEqual(saved);
  });

  it('hides drag and resize affordances while maximized', () => {
    localStorage.setItem('rcc_float_filebrowser', JSON.stringify({ x: 80, y: 90, w: 700, h: 520 }));

    render(
      <FloatingPanel
        id="filebrowser"
        title="Files"
        onClose={() => {}}
        enableMaximize
        isMaximized
        onToggleMaximized={() => {}}
        getMaximizeBounds={() => ({ x: 240, y: 72, w: 1180, h: 720 })}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    expect(screen.queryByTestId('floating-bottom-drag')).toBeNull();
    expect(screen.queryByTestId('floating-resize-se')).toBeNull();
  });

  it('keeps close and minimize behavior unchanged', () => {
    const onClose = vi.fn();
    render(
      <FloatingPanel
        id="filebrowser"
        title="Files"
        onClose={onClose}
        enableMaximize
        isMaximized
        onToggleMaximized={() => {}}
        getMaximizeBounds={() => ({ x: 240, y: 72, w: 1180, h: 720 })}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    fireEvent.click(screen.getByTitle('Minimize'));
    fireEvent.click(screen.getByTitle('Close'));

    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('toggles maximize without starting titlebar drag', () => {
    const onFocus = vi.fn();
    const onToggleMaximized = vi.fn();
    render(
      <FloatingPanel
        id="filebrowser"
        title="Files"
        onClose={() => {}}
        onFocus={onFocus}
        enableMaximize
        isMaximized={false}
        onToggleMaximized={onToggleMaximized}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    const panel = screen.getByTestId('floating-panel-filebrowser') as HTMLElement;
    const before = { left: panel.style.left, top: panel.style.top };
    const button = screen.getByRole('button', { name: 'Maximize' });

    fireEvent.mouseDown(button, { clientX: 120, clientY: 80 });
    fireEvent.mouseMove(document, { clientX: 320, clientY: 260 });
    fireEvent.mouseUp(document);
    fireEvent.click(button);

    expect(onToggleMaximized).toHaveBeenCalledTimes(1);
    expect(onFocus).toHaveBeenCalledTimes(1);
    expect(panel.style.left).toBe(before.left);
    expect(panel.style.top).toBe(before.top);
  });

  describe('double-clicking the window chrome toggles the same in-window maximize', () => {
    it('toggles on a title-bar double-click and again on the next one (restore)', () => {
      const onToggleMaximized = vi.fn();
      const onFocus = vi.fn();
      render(
        <FloatingPanel
          id="filebrowser" title="Files" onClose={() => {}} onFocus={onFocus}
          enableMaximize isMaximized={false} onToggleMaximized={onToggleMaximized}
        >
          <div>content</div>
        </FloatingPanel>,
      );
      const titlebar = document.querySelector('.floating-panel-titlebar') as HTMLElement;
      fireEvent.dblClick(screen.getByTitle('Files'));
      expect(onToggleMaximized).toHaveBeenCalledTimes(1);
      expect(onFocus).toHaveBeenCalled();
      fireEvent.dblClick(titlebar);
      expect(onToggleMaximized).toHaveBeenCalledTimes(2);
    });

    it('does not toggle when the double-click lands on a title-bar button', () => {
      const onToggleMaximized = vi.fn();
      render(
        <FloatingPanel
          id="filebrowser" title="Files" onClose={() => {}} onPin={() => {}}
          enableMaximize isMaximized={false} onToggleMaximized={onToggleMaximized}
        >
          <div>content</div>
        </FloatingPanel>,
      );
      fireEvent.dblClick(screen.getByRole('button', { name: 'Minimize' }));
      fireEvent.dblClick(screen.getByRole('button', { name: 'Close' }));
      fireEvent.dblClick(screen.getByRole('button', { name: 'Maximize' }));
      fireEvent.dblClick(screen.getByTitle('Pin to sidebar'));
      expect(onToggleMaximized).not.toHaveBeenCalled();
    });

    it('does not toggle from the panel body, when maximize is not enabled, or without desktop capability', () => {
      const onToggleMaximized = vi.fn();
      const view = render(
        <FloatingPanel id="a" title="A" onClose={() => {}} enableMaximize isMaximized={false} onToggleMaximized={onToggleMaximized}>
          <div data-testid="body">content</div>
        </FloatingPanel>,
      );
      fireEvent.dblClick(screen.getByTestId('body'));
      expect(onToggleMaximized).not.toHaveBeenCalled();
      view.unmount();

      render(
        <FloatingPanel id="b" title="B" onClose={() => {}} isMaximized={false} onToggleMaximized={onToggleMaximized}>
          <div>content</div>
        </FloatingPanel>,
      );
      fireEvent.dblClick(screen.getByTitle('B'));
      cleanup();

      render(
        <FloatingPanel id="c" title="C" onClose={() => {}} enableMaximize desktopLayoutCapable={false} isMaximized={false} onToggleMaximized={onToggleMaximized}>
          <div>content</div>
        </FloatingPanel>,
      );
      fireEvent.dblClick(screen.getByTitle('C'));
      expect(onToggleMaximized).not.toHaveBeenCalled();
    });

    it('preserves versioned manual cloud-docs geometry across maximize and restore', () => {
      vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1600);
      vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(1000);
      const saved = { x: 140, y: 90, w: 960, h: 610, _dv: 2 };
      localStorage.setItem('rcc_float_cloud-docs', JSON.stringify(saved));

      const view = render(
        <FloatingPanel
          id="cloud-docs"
          title="Cloud Docs"
          onClose={() => {}}
          defaultW={1080}
          defaultH={760}
          minW={640}
          minH={440}
          defaultVersion={2}
          getDefaultGeometry={() => ({ x: 240, y: 72, w: 1200, h: 760 })}
          enableMaximize
          isMaximized
          onToggleMaximized={() => {}}
          getMaximizeBounds={() => ({ x: 240, y: 72, w: 1280, h: 820 })}
        >
          <div>content</div>
        </FloatingPanel>,
      );

      const maxPanel = screen.getByTestId('floating-panel-cloud-docs') as HTMLElement;
      expect(maxPanel.style.width).toBe('1280px');
      expect(maxPanel.style.height).toBe('820px');
      expect(JSON.parse(localStorage.getItem('rcc_float_cloud-docs') ?? '{}')).toEqual(saved);

      view.rerender(
        <FloatingPanel
          id="cloud-docs"
          title="Cloud Docs"
          onClose={() => {}}
          defaultW={1080}
          defaultH={760}
          minW={640}
          minH={440}
          defaultVersion={2}
          getDefaultGeometry={() => ({ x: 240, y: 72, w: 1200, h: 760 })}
          enableMaximize
          isMaximized={false}
          onToggleMaximized={() => {}}
          getMaximizeBounds={() => ({ x: 240, y: 72, w: 1280, h: 820 })}
        >
          <div>content</div>
        </FloatingPanel>,
      );

      const restoredPanel = screen.getByTestId('floating-panel-cloud-docs') as HTMLElement;
      expect(restoredPanel.style.left).toBe('140px');
      expect(restoredPanel.style.top).toBe('90px');
      expect(restoredPanel.style.width).toBe('960px');
      expect(restoredPanel.style.height).toBe('610px');
      expect(JSON.parse(localStorage.getItem('rcc_float_cloud-docs') ?? '{}')).toEqual(saved);
    });

    it('supports a hidden title bar through its declared drag handle (remote desktop window)', () => {
      const onToggleMaximized = vi.fn();
      render(
        <FloatingPanel
          id="remote-desktop-srv" title="Remote" onClose={() => {}} hideTitleBar
          dragHandleSelector=".remote-desktop-toolbar"
          enableMaximize isMaximized={false} onToggleMaximized={onToggleMaximized}
        >
          <div class="remote-desktop-toolbar">
            <span data-testid="toolbar-status">connected</span>
            <select data-testid="toolbar-select"><option>a</option></select>
            <button type="button">Files</button>
          </div>
          <div data-testid="canvas">frame</div>
        </FloatingPanel>,
      );
      fireEvent.dblClick(screen.getByTestId('canvas'));
      fireEvent.dblClick(screen.getByTestId('toolbar-select'));
      fireEvent.dblClick(screen.getByRole('button', { name: 'Files' }));
      expect(onToggleMaximized).not.toHaveBeenCalled();
      fireEvent.dblClick(screen.getByTestId('toolbar-status'));
      expect(onToggleMaximized).toHaveBeenCalledTimes(1);
    });
  });

  it('uses a compact mobile title bar while keeping safe-area and close control tappable', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)');
    const onClose = vi.fn();

    render(
      <FloatingPanel id="cloud-docs" title="Cloud Docs" onClose={onClose}>
        <div>content</div>
      </FloatingPanel>,
    );

    const safeArea = document.querySelector('.floating-panel-safe-area') as HTMLElement;
    expect(safeArea).toBeTruthy();
    expect(safeArea.style.height).toContain('--sat');
    expect(safeArea.style.height).toContain('env(safe-area-inset-top, 0px)');

    const titlebar = document.querySelector('.floating-panel-titlebar') as HTMLElement;
    expect(titlebar).toBeTruthy();
    expect(titlebar.style.padding).toBe('3px 10px');
    expect(titlebar.style.minHeight).toBe('28px');

    const title = screen.getByTitle('Cloud Docs') as HTMLElement;
    expect(title.style.fontSize).toBe('12px');

    const closeBtn = screen.getByRole('button', { name: 'Close' }) as HTMLElement;
    expect(closeBtn.style.fontSize).toBe('15px');
    expect(closeBtn.style.padding).toBe('2px 6px');
    expect(closeBtn.style.minWidth).toBe('28px');
    expect(closeBtn.style.minHeight).toBe('22px');
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('applies geometryRequest updates when undocking and snapping to target bounds', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X)');
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });

    const { rerender } = render(
      <FloatingPanel
        id="cloud-docs"
        title="Cloud Docs"
        onClose={() => {}}
        enableMaximize
        isMaximized
        getMaximizeBounds={() => ({ x: 240, y: 40, w: 1200, h: 860 })}
        onToggleMaximized={() => {}}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    const panel = document.querySelector('.floating-panel') as HTMLElement;
    expect(panel.style.left).toBe('240px');
    expect(panel.style.width).toBe('1200px');

    rerender(
      <FloatingPanel
        id="cloud-docs"
        title="Cloud Docs"
        onClose={() => {}}
        enableMaximize
        isMaximized={false}
        getMaximizeBounds={() => ({ x: 240, y: 40, w: 1200, h: 860 })}
        geometryRequest={{ version: 1, geometry: { x: 840, y: 48, w: 592, h: 680 } }}
        onToggleMaximized={() => {}}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    expect(panel.style.left).toBe('840px');
    expect(panel.style.top).toBe('48px');
    expect(panel.style.width).toBe('592px');
    expect(panel.style.height).toBe('680px');
  });

  it('expands maximizeFullViewport panels to full browser tab viewport and restores exact saved floating geometry', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X)');
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
    localStorage.setItem(
      'rcc_float_cloud-docs',
      JSON.stringify({ x: 320, y: 80, w: 900, h: 640, _dv: 2 }),
    );

    const onToggleMaximized = vi.fn();
    const { rerender } = render(
      <FloatingPanel
        id="cloud-docs"
        title="Cloud Docs"
        onClose={() => {}}
        defaultVersion={2}
        zIndex={5102}
        enableMaximize
        maximizeFullViewport
        isMaximized={false}
        getMaximizeBounds={() => ({ x: 240, y: 40, w: 1200, h: 820 })}
        onToggleMaximized={onToggleMaximized}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    const panel = document.querySelector('.floating-panel') as HTMLElement;
    expect(panel.classList.contains('is-full-viewport-maximized')).toBe(false);
    expect(panel.style.left).toBe('320px');
    expect(panel.style.top).toBe('80px');
    expect(panel.style.width).toBe('900px');
    expect(panel.style.height).toBe('640px');
    expect(panel.style.borderRadius).toBe('14px');

    // Double-clicking the title bar invokes maximize toggle
    fireEvent.dblClick(document.querySelector('.floating-panel-titlebar')!);
    expect(onToggleMaximized).toHaveBeenCalledTimes(1);

    // Maximized: fills full viewport above workspace bounds without clobbering saved geometry
    rerender(
      <FloatingPanel
        id="cloud-docs"
        title="Cloud Docs"
        onClose={() => {}}
        defaultVersion={2}
        zIndex={5102}
        enableMaximize
        maximizeFullViewport
        isMaximized
        getMaximizeBounds={() => ({ x: 240, y: 40, w: 1200, h: 820 })}
        onToggleMaximized={onToggleMaximized}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    expect(panel.classList.contains('is-full-viewport-maximized')).toBe(true);
    expect(panel.style.position).toBe('fixed');
    expect(panel.style.top).toBe('0px');
    expect(panel.style.right).toBe('0px');
    expect(panel.style.bottom).toBe('0px');
    expect(panel.style.left).toBe('0px');
    expect(panel.style.width).toBe('100%');
    expect(panel.style.height).toBe('var(--vvh, 100%)');
    expect(panel.style.maxHeight).toBe('var(--vvh, 100%)');
    expect(Number(panel.style.zIndex)).toBeGreaterThanOrEqual(9990);
    expect(panel.style.borderRadius).toBe('0px');

    // Unmaximize: restores exact pre-maximized floating geometry
    rerender(
      <FloatingPanel
        id="cloud-docs"
        title="Cloud Docs"
        onClose={() => {}}
        defaultVersion={2}
        zIndex={5102}
        enableMaximize
        maximizeFullViewport
        isMaximized={false}
        getMaximizeBounds={() => ({ x: 240, y: 40, w: 1200, h: 820 })}
        onToggleMaximized={onToggleMaximized}
      >
        <div>content</div>
      </FloatingPanel>,
    );

    expect(panel.classList.contains('is-full-viewport-maximized')).toBe(false);
    expect(panel.style.left).toBe('320px');
    expect(panel.style.top).toBe('80px');
    expect(panel.style.width).toBe('900px');
    expect(panel.style.height).toBe('640px');
    expect(panel.style.borderRadius).toBe('14px');
  });
});
