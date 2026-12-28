/**
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubSession } from '../../src/hooks/useSubSessions.js';
import type { WsClient } from '../../src/ws-client.js';
import * as formatLabelMod from '../../src/format-label.js';
import { DAEMON_STATS_MSG } from '@shared/daemon-stats.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

import { SubSessionBar, __setDaemonStatsModalRenderProbeForTests } from '../../src/components/SubSessionBar.js';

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
    __setDaemonStatsModalRenderProbeForTests(null);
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

  it('updates DaemonStatsModal clock every second strictly inside DaemonModalLocalClock without re-rendering DaemonStatsModal', async () => {
    let modalRenderCount = 0;
    __setDaemonStatsModalRenderProbeForTests(() => {
      modalRenderCount += 1;
    });
    let wsListener: ((msg: Record<string, unknown>) => void) | null = null;
    const mockWs = {
      onMessage: (cb: (msg: Record<string, unknown>) => void) => {
        wsListener = cb;
        return () => {
          if (wsListener === cb) wsListener = null;
        };
      },
    } as unknown as WsClient;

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
        ws={mockWs}
        connected={true}
        onDiff={vi.fn()}
        onHistory={vi.fn()}
      />,
    );

    act(() => {
      wsListener?.({
        type: DAEMON_STATS_MSG,
        daemonVersion: '1.2.3',
        cpu: 12,
        memUsed: 4096,
        memTotal: 16384,
        load1: 0.5,
        load5: 0.4,
        load15: 0.3,
        uptime: 3600,
      });
    });

    const trigger = view.container.querySelector('.daemon-stats-trigger') as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    fireEvent.click(trigger!);

    const modal = document.querySelector('.daemon-details-modal, [role="dialog"]') as HTMLElement | null;
    const clockEl = document.querySelector('.daemon-details-clock') as HTMLElement | null;
    expect(modal).not.toBeNull();
    expect(clockEl?.textContent).toBe('2026-05-12 07:08:09');

    const rendersBeforeTicks = modalRenderCount;
    expect(rendersBeforeTicks).toBeGreaterThanOrEqual(1);

    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => {
      mutations.push(...records);
    });
    observer.observe(modal!, { childList: true, characterData: true, attributes: true, subtree: true });
    observer.takeRecords();

    await act(async () => {
      vi.advanceTimersByTime(3_000);
      vi.advanceTimersByTime(50);
    });

    const drained = observer.takeRecords();
    observer.disconnect();
    const allMutations = [...mutations, ...drained];

    expect(clockEl?.textContent).toBe('2026-05-12 07:08:12');
    expect(modalRenderCount).toBe(rendersBeforeTicks);
    expect(allMutations.length).toBeGreaterThan(0);
    for (const rec of allMutations) {
      const owner = rec.target.nodeType === Node.TEXT_NODE ? rec.target.parentElement : rec.target;
      expect(owner === clockEl || clockEl!.contains(owner)).toBe(true);
    }
  });
});
