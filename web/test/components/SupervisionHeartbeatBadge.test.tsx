/**
 * @vitest-environment jsdom
 */
import { act, cleanup, render, screen } from '@testing-library/preact';
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPERVISION_MODE } from '../../../shared/supervision-config.js';
import {
  SUPERVISION_HEARTBEAT_GLYPH,
  SUPERVISION_HEARTBEAT_KIND,
  SUPERVISION_HEARTBEAT_STATE,
} from '../../../shared/supervision-heartbeat.js';
import { mergeSessionListEntry } from '../../src/session-list-merge.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => {
      if (key.endsWith('.sending')) return 'sending…';
      if (key.endsWith('.idle')) return 'idle';
      if (key.endsWith('.needsInput')) return 'needs input';
      if (key.endsWith('.kind.waiting')) return 'supervision';
      if (key.endsWith('.kind.audit')) return 'audit';
      if (key.endsWith('.kind.implementation')) return 'implementation';
      if (key.endsWith('.kind.pair')) return 'task pair';
      return `${key}:${JSON.stringify(values ?? {})}`;
    },
  }),
}));

import {
  SupervisionHeartbeatBadge,
  formatSupervisionHeartbeatCountdown,
} from '../../src/components/SupervisionHeartbeatBadge.js';

describe('SupervisionHeartbeatBadge', () => {
  let visibility: DocumentVisibilityState;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('formats a clock-skew-safe local countdown, never goes negative, then pulses while sending', () => {
    render(<SupervisionHeartbeatBadge
      mode={SUPERVISION_MODE.SUPERVISED_AUDIT}
      heartbeat={{
        state: SUPERVISION_HEARTBEAT_STATE.ARMED,
        kind: SUPERVISION_HEARTBEAT_KIND.AUDIT,
        updatedAt: 50_000,
        nextHeartbeatAt: 111_000,
      }}
    />);
    expect(screen.getByRole('timer').textContent).toBe('❤️01:01');
    expect(screen.getByRole('timer').getAttribute('aria-label')).toContain('audit');

    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.getByRole('timer').textContent).toBe('❤️01:00');
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByRole('status').textContent).toBe('❤️sending…');
    expect(screen.getByRole('status').classList.contains('is-sending')).toBe(true);
    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.getByRole('status').textContent).not.toContain('-');
  });

  it('shows a task-pair heartbeat even when the session supervision mode is off', () => {
    render(<SupervisionHeartbeatBadge
      mode={SUPERVISION_MODE.OFF}
      heartbeat={{
        state: SUPERVISION_HEARTBEAT_STATE.ARMED,
        kind: SUPERVISION_HEARTBEAT_KIND.PAIR,
        updatedAt: 1_000_000,
        nextHeartbeatAt: 1_360_000,
      }}
    />);
    expect(screen.getByRole('timer').textContent).toBe('❤️06:00');
    expect(screen.getByRole('timer').getAttribute('aria-label')).toContain('task pair');
    cleanup();
    const { container } = render(<SupervisionHeartbeatBadge
      mode={SUPERVISION_MODE.OFF}
      heartbeat={{ state: SUPERVISION_HEARTBEAT_STATE.ARMED, kind: SUPERVISION_HEARTBEAT_KIND.AUDIT, updatedAt: 1, nextHeartbeatAt: 2 }}
    />);
    expect(container.textContent).toBe('');
  });

  it('does not tick while hidden and resynchronizes immediately when visible', () => {
    render(<SupervisionHeartbeatBadge
      mode={SUPERVISION_MODE.SUPERVISED}
      heartbeat={{
        state: SUPERVISION_HEARTBEAT_STATE.ARMED,
        kind: SUPERVISION_HEARTBEAT_KIND.WAITING,
        updatedAt: 100,
        nextHeartbeatAt: 10_100,
      }}
    />);
    expect(screen.getByRole('timer').textContent).toContain('00:10');
    visibility = 'hidden';
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    act(() => vi.advanceTimersByTime(5_000));
    expect(screen.getByRole('timer').textContent).toContain('00:10');
    visibility = 'visible';
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(screen.getByRole('timer').textContent).toContain('00:05');
  });

  it('reserves the pause glyph for needs-input and renders no false pause for absent or malformed data', () => {
    const view = render(<SupervisionHeartbeatBadge mode={SUPERVISION_MODE.SUPERVISED} />);
    expect(screen.queryByRole('status')).toBeNull();
    view.rerender(<SupervisionHeartbeatBadge
      mode={SUPERVISION_MODE.SUPERVISED}
      heartbeat={{ state: SUPERVISION_HEARTBEAT_STATE.IDLE, updatedAt: 1 }}
    />);
    expect(screen.getByRole('status').textContent).toBe(SUPERVISION_HEARTBEAT_GLYPH.IDLE);
    expect(screen.getByRole('status').textContent).not.toContain('⏸️');
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe('idle');
    view.rerender(<SupervisionHeartbeatBadge
      mode={SUPERVISION_MODE.SUPERVISED}
      heartbeat={{ state: SUPERVISION_HEARTBEAT_STATE.PAUSED_NEEDS_INPUT, updatedAt: 1 }}
    />);
    expect(screen.getByRole('status').textContent).toBe('⏸️');
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe('needs input');
    view.rerender(<SupervisionHeartbeatBadge
      mode={SUPERVISION_MODE.SUPERVISED}
      heartbeat={{
        state: SUPERVISION_HEARTBEAT_STATE.ARMED,
        kind: SUPERVISION_HEARTBEAT_KIND.WAITING,
        updatedAt: 1,
      }}
    />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('timer')).toBeNull();
    view.rerender(<SupervisionHeartbeatBadge
      mode={SUPERVISION_MODE.OFF}
      heartbeat={{ state: SUPERVISION_HEARTBEAT_STATE.IDLE, updatedAt: 1 }}
    />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('keeps a current-daemon armed session_list projection through sparse refreshes into the badge', () => {
    const incoming = {
      name: 'deck_demo_brain',
      project: 'demo',
      role: 'brain',
      agentType: 'codex-sdk',
      state: 'idle',
      runtimeType: 'transport',
    } as const;
    const armed = mergeSessionListEntry({
      ...incoming,
      supervisionHeartbeat: {
        state: SUPERVISION_HEARTBEAT_STATE.ARMED,
        kind: SUPERVISION_HEARTBEAT_KIND.WAITING,
        updatedAt: 500_000,
        nextHeartbeatAt: 560_000,
      },
    }, undefined);
    const refreshed = mergeSessionListEntry(incoming, armed);

    render(<SupervisionHeartbeatBadge
      mode={SUPERVISION_MODE.SUPERVISED_AUDIT}
      heartbeat={refreshed.supervisionHeartbeat}
    />);
    expect(screen.getByRole('timer').textContent).toBe('❤️01:00');
    expect(screen.queryByText('⏸️')).toBeNull();
  });

  it('formats boundary durations deterministically', () => {
    expect(formatSupervisionHeartbeatCountdown(-1)).toBe('00:00');
    expect(formatSupervisionHeartbeatCountdown(1)).toBe('00:01');
    expect(formatSupervisionHeartbeatCountdown(60_001)).toBe('01:01');
  });

  it('reuses the same badge inline without toolbar positioning semantics', () => {
    render(<SupervisionHeartbeatBadge
      mode={SUPERVISION_MODE.SUPERVISED_AUDIT}
      heartbeat={{ state: SUPERVISION_HEARTBEAT_STATE.IDLE, updatedAt: 1 }}
      inline
    />);
    expect(screen.getByRole('status').classList.contains('is-inline')).toBe(true);
  });

  it('caches toLocaleTimeString across 1s ticks, stops interval after reaching zero, and skips ticks while hidden', () => {
    const localeSpy = vi.spyOn(Date.prototype, 'toLocaleTimeString').mockReturnValue('12:00:00');
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');

    try {
      let vis: DocumentVisibilityState = 'visible';
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => vis,
      });

      vi.setSystemTime(1_000_000);
      render(<SupervisionHeartbeatBadge
        mode={SUPERVISION_MODE.SUPERVISED_AUDIT}
        heartbeat={{
          state: SUPERVISION_HEARTBEAT_STATE.ARMED,
          kind: SUPERVISION_HEARTBEAT_KIND.WAITING,
          updatedAt: 1_000_000,
          nextHeartbeatAt: 1_003_000,
        }}
      />);

      expect(localeSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('timer').textContent).toBe('❤️00:03');

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(screen.getByRole('timer').textContent).toBe('❤️00:02');
      expect(localeSpy).toHaveBeenCalledTimes(1);

      // Hidden tab: clears timer and does not tick while hidden
      act(() => {
        vis = 'hidden';
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const intervalCallsBeforeHidden = setIntervalSpy.mock.calls.length;
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(setIntervalSpy.mock.calls.length).toBe(intervalCallsBeforeHidden);

      // Returning visible past clientDeadline syncs to sending and does not arm a 1s loop
      act(() => {
        vis = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(screen.getByRole('status').textContent).toContain('sending…');
      expect(setIntervalSpy.mock.calls.length).toBe(intervalCallsBeforeHidden);
      expect(clearIntervalSpy).toHaveBeenCalled();
    } finally {
      if (originalVisibility) {
        Object.defineProperty(document, 'visibilityState', originalVisibility);
      } else {
        delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
      }
      localeSpy.mockRestore();
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });
});
