/**
 * @vitest-environment jsdom
 */
import { act, cleanup, render } from '@testing-library/preact';
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubSession } from '../../src/hooks/useSubSessions.js';
import * as formatLabelMod from '../../src/format-label.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

import { SubSessionBar } from '../../src/components/SubSessionBar.js';

function makeSubSession(): SubSession {
  return {
    id: 'sub_1',
    sessionName: 'deck_proj_w1',
    type: 'codex-sdk',
    state: 'idle',
    label: 'W1',
    cwd: '/tmp/proj',
    runtimeType: 'transport',
    parentSession: 'deck_proj_brain',
  };
}

describe('SubSessionBar clock tick isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 12, 7, 8, 9));
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.clear();
  });

  it('updates the mobile footer local clock every second without re-rendering SubSessionBar', () => {
    const formatLabelSpy = vi.spyOn(formatLabelMod, 'formatLabel');
    const view = render(
      <SubSessionBar
        subSessions={[makeSubSession()]}
        openIds={new Set()}
        collapsed={true}
        desktopLayoutCapable={false}
        daemonBadgeState="online"
        onOpen={vi.fn()}
        onClose={vi.fn()}
        onRestart={vi.fn()}
        ws={null}
        connected={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    const clock = view.getByTestId('mobile-subsession-footer-clock');
    expect(clock.querySelector('.daemon-local-clock-time')?.textContent).toBe('07:08:09');
    const initialFormatCalls = formatLabelSpy.mock.calls.length;
    expect(initialFormatCalls).toBeGreaterThanOrEqual(1);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(clock.querySelector('.daemon-local-clock-time')?.textContent).toBe('07:08:19');
    expect(formatLabelSpy).toHaveBeenCalledTimes(initialFormatCalls);
  });
});
