/** @vitest-environment jsdom */
import { cleanup, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RemoteDesktopMinimizedDock,
  rememberMinimizeOrigin,
  type RemoteDesktopMinimizeOrigin,
} from '../src/components/RemoteDesktopMinimizedDock.js';

const rect = (left: number, top: number, width: number, height: number) => ({
  left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}),
}) as DOMRect;

function addAnchor(box: DOMRect): HTMLElement {
  const anchor = document.createElement('div');
  anchor.className = 'controlled-nodes-shortcut-group';
  anchor.getBoundingClientRect = () => box;
  document.body.appendChild(anchor);
  return anchor;
}

describe('RemoteDesktopMinimizedDock', () => {
  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
    delete (Element.prototype as { animate?: unknown }).animate;
  });

  it('sits directly under the AI Desk shortcut, and the next chip stacks below it', () => {
    addAnchor(rect(40, 100, 120, 30));
    const originRef = { current: null as RemoteDesktopMinimizeOrigin | null };
    const { container } = render(
      <>
        <RemoteDesktopMinimizedDock originRef={originRef} label="Workspace · 3" onRestore={vi.fn()} />
        <RemoteDesktopMinimizedDock originRef={originRef} label="Wall · 2" onRestore={vi.fn()} />
      </>,
    );
    const docks = container.querySelectorAll<HTMLButtonElement>('.remote-desktop-minimized-dock');
    expect(docks).toHaveLength(2);
    expect(docks[0]!.style.left).toBe('40px');
    expect(docks[0]!.style.top).toBe('135px');
    expect(docks[1]!.style.left).toBe('40px');
    expect(Number.parseInt(docks[1]!.style.top, 10)).toBeGreaterThan(135);
  });

  it('keeps the stylesheet corner placement when there is no AI Desk shortcut on screen', () => {
    const originRef = { current: null as RemoteDesktopMinimizeOrigin | null };
    const { container } = render(
      <RemoteDesktopMinimizedDock originRef={originRef} label="Workspace" onRestore={vi.fn()} />,
    );
    const dock = container.querySelector<HTMLButtonElement>('.remote-desktop-minimized-dock')!;
    expect(dock.style.left).toBe('');
    expect(dock.style.top).toBe('');
  });

  it('restores on click', () => {
    const onRestore = vi.fn();
    const originRef = { current: null as RemoteDesktopMinimizeOrigin | null };
    const { container } = render(
      <RemoteDesktopMinimizedDock originRef={originRef} label="Workspace" onRestore={onRestore} />,
    );
    container.querySelector<HTMLButtonElement>('.remote-desktop-minimized-dock')!.click();
    expect(onRestore).toHaveBeenCalledOnce();
  });

  it('shrinks a ghost of the window from where it was into the chip, then removes it', () => {
    addAnchor(rect(40, 100, 120, 30));
    const frames: Keyframe[][] = [];
    let finish: (() => void) | null = null;
    (Element.prototype as { animate?: unknown }).animate = function animate(keyframes: Keyframe[]) {
      frames.push(keyframes);
      const animation = { onfinish: null as null | (() => void), oncancel: null, cancel: vi.fn() };
      finish = () => animation.onfinish?.();
      return animation;
    };

    const windowEl = document.createElement('div');
    windowEl.className = 'floating-panel';
    windowEl.getBoundingClientRect = () => rect(300, 60, 1000, 700);
    const minimizeButton = document.createElement('button');
    windowEl.appendChild(minimizeButton);
    document.body.appendChild(windowEl);

    const originRef = { current: null as RemoteDesktopMinimizeOrigin | null };
    rememberMinimizeOrigin(originRef, minimizeButton);
    expect(originRef.current).toEqual({ left: 300, top: 60, width: 1000, height: 700 });

    const { container } = render(
      <RemoteDesktopMinimizedDock originRef={originRef} label="Workspace" onRestore={vi.fn()} />,
    );
    expect(originRef.current).toBeNull();
    expect(container.querySelector('.remote-desktop-minimize-ghost')).not.toBeNull();
    expect(frames).toHaveLength(1);
    expect(frames[0]![0]).toMatchObject({ left: '300px', top: '60px', width: '1000px', height: '700px' });
    // Ends at the chip's own box (jsdom reports zeros for it), with the window faded out.
    expect(frames[0]![1]).toMatchObject({ opacity: 0.15 });

    finish!();
    return Promise.resolve().then(() => {
      expect(container.querySelector('.remote-desktop-minimize-ghost')).toBeNull();
    });
  });

  it('restacks existing chip when a preceding chip mounts before it, and closes gap regardless of restore order', () => {
    addAnchor(rect(40, 100, 120, 30));
    const originRef = { current: null as RemoteDesktopMinimizeOrigin | null };
    const onRestoreTerminal = vi.fn();
    const onRestoreRd = vi.fn();
    const onRestoreWall = vi.fn();

    // Matches app.tsx DOM order: MachineTerminalPanel slot sits BEFORE RemoteDesktopWorkspace & RemoteDesktopWall.
    // Minimize RemoteDesktopWorkspace first -> sits at slot 0 (135px).
    const view = render(
      <>
        {false}
        <RemoteDesktopMinimizedDock originRef={originRef} label="Workspace · 3" onRestore={onRestoreRd} />
        {false}
      </>,
    );
    const rdChip = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.remote-desktop-minimized-dock'))
      .find((el) => el.textContent === 'Workspace · 3')!;
    expect(rdChip().style.top).toBe('135px');

    // Now minimize MachineTerminalPanel AFTER RemoteDesktopWorkspace -> Terminal takes preceding DOM slot 0 (135px),
    // and already-mounted RemoteDesktopWorkspace restacks down to slot 1 (163px).
    view.rerender(
      <>
        <RemoteDesktopMinimizedDock originRef={originRef} label="Terminal · 2" onRestore={onRestoreTerminal} />
        <RemoteDesktopMinimizedDock originRef={originRef} label="Workspace · 3" onRestore={onRestoreRd} />
        {false}
      </>,
    );
    const termChip = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.remote-desktop-minimized-dock'))
      .find((el) => el.textContent === 'Terminal · 2')!;
    expect(termChip().style.top).toBe('135px');
    expect(rdChip().style.top).toBe('163px');

    // Independently clickable without overlapping
    termChip().click();
    rdChip().click();
    expect(onRestoreTerminal).toHaveBeenCalledTimes(1);
    expect(onRestoreRd).toHaveBeenCalledTimes(1);

    // Mount Wall chip after Workspace -> stacks at slot 2 (191px)
    view.rerender(
      <>
        <RemoteDesktopMinimizedDock originRef={originRef} label="Terminal · 2" onRestore={onRestoreTerminal} />
        <RemoteDesktopMinimizedDock originRef={originRef} label="Workspace · 3" onRestore={onRestoreRd} />
        <RemoteDesktopMinimizedDock originRef={originRef} label="Wall · 1" onRestore={onRestoreWall} />
      </>,
    );
    const wallChip = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.remote-desktop-minimized-dock'))
      .find((el) => el.textContent === 'Wall · 1')!;
    expect(wallChip().style.top).toBe('191px');

    // Restore Terminal (first chip) -> Workspace & Wall close the gap to 135px / 163px
    view.rerender(
      <>
        {false}
        <RemoteDesktopMinimizedDock originRef={originRef} label="Workspace · 3" onRestore={onRestoreRd} />
        <RemoteDesktopMinimizedDock originRef={originRef} label="Wall · 1" onRestore={onRestoreWall} />
      </>,
    );
    expect(rdChip().style.top).toBe('135px');
    expect(wallChip().style.top).toBe('163px');

    // Re-minimize Terminal, then restore middle chip (Workspace) -> Terminal stays 135px, Wall closes gap to 163px
    view.rerender(
      <>
        <RemoteDesktopMinimizedDock originRef={originRef} label="Terminal · 2" onRestore={onRestoreTerminal} />
        <RemoteDesktopMinimizedDock originRef={originRef} label="Workspace · 3" onRestore={onRestoreRd} />
        <RemoteDesktopMinimizedDock originRef={originRef} label="Wall · 1" onRestore={onRestoreWall} />
      </>,
    );
    expect(termChip().style.top).toBe('135px');
    expect(rdChip().style.top).toBe('163px');
    expect(wallChip().style.top).toBe('191px');

    view.rerender(
      <>
        <RemoteDesktopMinimizedDock originRef={originRef} label="Terminal · 2" onRestore={onRestoreTerminal} />
        {false}
        <RemoteDesktopMinimizedDock originRef={originRef} label="Wall · 1" onRestore={onRestoreWall} />
      </>,
    );
    expect(termChip().style.top).toBe('135px');
    expect(wallChip().style.top).toBe('163px');
  });

  it('does not animate when the window position was not captured', () => {
    const originRef = { current: null as RemoteDesktopMinimizeOrigin | null };
    rememberMinimizeOrigin(originRef, document.createElement('button'));
    expect(originRef.current).toBeNull();
    const { container } = render(
      <RemoteDesktopMinimizedDock originRef={originRef} label="Workspace" onRestore={vi.fn()} />,
    );
    expect(container.querySelector('.remote-desktop-minimize-ghost')).toBeNull();
  });
});
