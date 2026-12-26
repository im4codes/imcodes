/** @vitest-environment jsdom */
import { act, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerLatencyIndicator } from '../src/components/ServerLatencyIndicator.js';
import {
  getServerLatencyMs,
  setServerLatencyMs,
  subscribeServerLatency,
  useServerLatencyMs,
} from '../src/server-latency-store.js';

describe('server-latency-store', () => {
  beforeEach(() => {
    setServerLatencyMs(null);
  });

  afterEach(() => {
    setServerLatencyMs(null);
  });

  it('deduplicates identical latency values and notifies subscribers only on changes', () => {
    const listener = vi.fn();
    const unsub = subscribeServerLatency(listener);

    setServerLatencyMs(null);
    expect(listener).toHaveBeenCalledTimes(0);

    setServerLatencyMs(25);
    expect(getServerLatencyMs()).toBe(25);
    expect(listener).toHaveBeenCalledTimes(1);

    setServerLatencyMs(25);
    expect(listener).toHaveBeenCalledTimes(1);

    setServerLatencyMs(180);
    expect(getServerLatencyMs()).toBe(180);
    expect(listener).toHaveBeenCalledTimes(2);

    setServerLatencyMs(null);
    expect(getServerLatencyMs()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(3);

    unsub();
    setServerLatencyMs(42);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('updates ServerLatencyIndicator via store without re-rendering parent and keeps explicit prop compatibility', () => {
    let parentRenders = 0;
    function Parent() {
      parentRenders += 1;
      return <ServerLatencyIndicator connected={true} className="mobile-server-latency" />;
    }

    const { container, rerender } = render(<Parent />);
    expect(parentRenders).toBe(1);
    const el = container.querySelector('.mobile-server-latency') as HTMLElement;
    expect(el.textContent).toBe('●');
    expect(el.getAttribute('title')).toBe('Connected');

    act(() => {
      setServerLatencyMs(42);
    });
    expect(parentRenders).toBe(1);
    expect(el.textContent).toBe('● 42ms');
    expect(el.getAttribute('title')).toBe('42ms');
    expect(el.style.color).toBe('rgb(74, 222, 128)');

    act(() => {
      setServerLatencyMs(220);
    });
    expect(parentRenders).toBe(1);
    expect(el.textContent).toBe('● 220ms');
    expect(el.style.color).toBe('rgb(245, 158, 11)');

    act(() => {
      setServerLatencyMs(450);
    });
    expect(el.style.color).toBe('rgb(239, 68, 68)');

    // Explicit prop takes precedence and ignores store mutations.
    rerender(<ServerLatencyIndicator connected={true} latencyMs={15} className="desktop-server-latency" />);
    const explicitEl = container.querySelector('.desktop-server-latency') as HTMLElement;
    expect(explicitEl.textContent).toBe('● 15ms');
    act(() => {
      setServerLatencyMs(999);
    });
    expect(explicitEl.textContent).toBe('● 15ms');
  });

  it('does not subscribe or re-render when enabled is false', () => {
    let renders = 0;
    function DisabledLeaf() {
      renders += 1;
      const val = useServerLatencyMs(false);
      return <span data-val={val == null ? '' : String(val)} />;
    }

    const { container } = render(<DisabledLeaf />);
    expect(renders).toBe(1);
    act(() => {
      setServerLatencyMs(77);
    });
    expect(renders).toBe(1);
    expect(container.querySelector('span')?.getAttribute('data-val')).toBe('');
  });
});
