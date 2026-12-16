/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL_TASK_MODE_MSG } from '../../shared/global-task-mode.js';
import en from '../src/i18n/locales/en.json';
import { clearGlobalTaskModeSessionState, globalTaskModeStore } from '../src/global-task-mode-store.js';
import {
  buildTaskSummaryFingerprint,
  getCachedNativeProTaskSummary,
  PRO_ENTITLEMENT_CHANGED_EVENT,
  resetNativeProTaskSummaryCacheForTesting,
  summarizeTaskSummaryViaNativePro,
  TASK_SUMMARY_CACHE_MAX,
} from '../src/pro-extension.js';
import { prewarmGlobalTaskRows } from '../src/task-pro-summary.js';
import { TaskAuditVerdictStrip } from '../src/components/TaskAuditVerdictStrip.js';
import { TaskPairStatusPanel } from '../src/components/TaskPairStatusPanel.js';
import { TaskPairEventChip } from '../src/components/TaskPairEventChip.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: string | Record<string, unknown>) => {
      const lookup = (obj: Record<string, unknown>, path: string): string | undefined => {
        let cur: unknown = obj;
        for (const part of path.split('.')) {
          if (!cur || typeof cur !== 'object') return undefined;
          cur = (cur as Record<string, unknown>)[part];
        }
        return typeof cur === 'string' ? cur : undefined;
      };
      let text = lookup(en as unknown as Record<string, unknown>, key)
        ?? (typeof opts === 'string' ? opts : undefined)
        ?? (typeof opts === 'object' && opts && typeof opts.defaultValue === 'string' ? opts.defaultValue : key);
      if (opts && typeof opts === 'object') {
        for (const [k, v] of Object.entries(opts)) {
          text = text.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v));
        }
      }
      return text;
    },
    i18n: { resolvedLanguage: 'en-US', language: 'en-US' },
  }),
}));

describe('Task Pro summary prewarm & workspace/chat card rendering', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.lang = 'en-US';
    clearGlobalTaskModeSessionState();
    resetNativeProTaskSummaryCacheForTesting();
    (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = undefined;
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    clearGlobalTaskModeSessionState();
    resetNativeProTaskSummaryCacheForTesting();
    (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = undefined;
    vi.unstubAllGlobals();
  });

  it('TaskAuditVerdictStrip renders displaySummary even when audit.summary is absent', () => {
    render(
      <TaskAuditVerdictStrip
        audit={{
          verb: 'REWORK',
          round: 1,
          counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
          blocking: ['P0'],
          blockingCount: 1,
          findingsCount: 1,
        }}
        taskId="tsk_no_raw_sum"
        testIdPrefix="strip-test"
        displaySummary="AI: P0 missing WS ticket check"
        isAiSummary
      />,
    );

    expect(screen.getByTestId('strip-test-audit-ai-badge-tsk_no_raw_sum')).toBeTruthy();
    expect(screen.getByText('AI: P0 missing WS ticket check')).toBeTruthy();
  });

  it('TaskPairStatusPanel prewarms and renders Pro AI summary for REWORK/audit rows, sharing Task Mode fingerprint', async () => {
    const summarizeTaskSummary = vi.fn(async (args: { taskId: string; rawText: string }) => ({
      summary: `AI:${args.taskId}: P0 null check missing`,
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });

    (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = {
      serverId: 'srv-1',
      tasks: [
        {
          taskId: 'tsk_panel_rw',
          title: 'Fix auth ticket',
          status: 'rework',
          updatedAt: 2000,
          pair: {
            status: 'rework',
            flags: [],
            round: 1,
            blocking: ['P0'],
            executor: 'deck_sub_exec',
            auditor: 'deck_sub_aud',
            startedAt: 1000,
            updatedAt: 2000,
            lastAudit: {
              verb: 'REWORK',
              round: 1,
              counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
              blocking: ['P0'],
              blockingCount: 1,
              findingsCount: 1,
              summary: 'Round 1 REWORK at HEAD 0123456789abcdef0123456789abcdef01234567. Missing WS parent auth check.',
            },
          },
        },
      ],
    };

    render(<TaskPairStatusPanel events={[]} serverId="srv-1" visible />);
    fireEvent.click(screen.getByRole('button', { name: /Expand task status/i }));

    await waitFor(() => {
      expect(screen.getByTestId('task-pair-panel-audit-ai-badge-tsk_panel_rw')).toBeTruthy();
      expect(screen.getByText('AI:tsk_panel_rw: P0 null check missing')).toBeTruthy();
    });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);

    // Cache hit uses the exact same fingerprint GlobalTaskModeView expects.
    const cached = getCachedNativeProTaskSummary({
      taskId: 'tsk_panel_rw',
      title: 'Fix auth ticket',
      rawText: 'Round 1 REWORK at HEAD 0123456789abcdef0123456789abcdef01234567. Missing WS parent auth check.',
      status: 'rework',
      round: 1,
      locale: 'en-US',
    });
    expect(cached).toBe('AI:tsk_panel_rw: P0 null check missing');

    // Same-fingerprint update does NOT trigger duplicate native calls.
    act(() => {
      window.dispatchEvent(new CustomEvent('supervision:task-pairs', {
        detail: {
          serverId: 'srv-1',
          tasks: [
            {
              taskId: 'tsk_panel_rw',
              title: 'Fix auth ticket',
              status: 'rework',
              updatedAt: 3000,
              pair: {
                status: 'rework',
                flags: [],
                round: 1,
                blocking: ['P0'],
                executor: 'deck_sub_exec',
                auditor: 'deck_sub_aud',
                startedAt: 1000,
                updatedAt: 3000,
                lastAudit: {
                  verb: 'REWORK',
                  round: 1,
                  counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
                  blocking: ['P0'],
                  blockingCount: 1,
                  findingsCount: 1,
                  summary: 'Round 1 REWORK at HEAD 0123456789abcdef0123456789abcdef01234567. Missing WS parent auth check.',
                },
              },
            },
          ],
        },
      }));
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);
  });

  it('TaskPairStatusPanel renders Pro AI live/blocked summary row for REWORK/blocked state when lastAudit summary is absent', async () => {
    const summarizeTaskSummary = vi.fn(async (args: { taskId: string }) => ({
      summary: `AI-Live:${args.taskId}: SSH host key prompt blocking`,
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });

    (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = {
      serverId: 'srv-1',
      tasks: [
        {
          taskId: 'tsk_panel_live',
          title: 'Deploy node',
          status: 'rework',
          updatedAt: 2000,
          pair: {
            status: 'rework',
            flags: ['blocked'],
            round: 1,
            blocking: ['P0'],
            executor: 'deck_sub_exec',
            auditor: 'deck_sub_aud',
            startedAt: 1000,
            updatedAt: 2000,
            blockedNote: 'Blocked on interactive SSH host key verification',
          },
        },
      ],
    };

    render(<TaskPairStatusPanel events={[]} serverId="srv-1" visible />);
    fireEvent.click(screen.getByRole('button', { name: /Expand task status/i }));

    await waitFor(() => {
      expect(screen.getByTestId('task-pair-panel-live-ai-badge-tsk_panel_live')).toBeTruthy();
      expect(screen.getByText('AI-Live:tsk_panel_live: SSH host key prompt blocking')).toBeTruthy();
    });
  });

  it('non-Pro users trigger zero prewarm calls and zero AI UI changes on status panel and chat cards', async () => {
    const summarizeTaskSummary = vi.fn(async () => ({ summary: 'SHOULD_NOT_RUN', summarized: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: false, verified: false })),
          summarizeTaskSummary,
        },
      },
    });

    (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = {
      serverId: 'srv-1',
      tasks: [
        {
          taskId: 'tsk_nonpro',
          title: 'Non-Pro Task',
          status: 'rework',
          updatedAt: 2000,
          pair: {
            status: 'rework',
            flags: [],
            round: 1,
            blocking: ['P0'],
            startedAt: 1000,
            updatedAt: 2000,
            lastAudit: {
              verb: 'REWORK',
              round: 1,
              counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
              blocking: ['P0'],
              blockingCount: 1,
              findingsCount: 1,
              summary: 'Raw rework summary for non-pro',
            },
          },
        },
      ],
    };

    render(
      <>
        <TaskPairStatusPanel events={[]} serverId="srv-1" visible />
        <TaskPairEventChip
          eventId="evt_nonpro_rw"
          timestamp={5000}
          payload={{
            taskId: 'tsk_nonpro_chip',
            title: 'Chip Non-Pro',
            verb: 'REWORK',
            toStatus: 'rework',
            round: 1,
            noticeText: 'Audit found P0 issue',
            findings: [{ severity: 'P0', summary: 'Broken auth check', location: 'server/auth.ts' }],
          }}
        />
      </>,
    );

    await new Promise((r) => setTimeout(r, 40));
    expect(summarizeTaskSummary).not.toHaveBeenCalled();
    expect(screen.queryByTestId('task-pair-panel-audit-ai-badge-tsk_nonpro')).toBeNull();
    expect(screen.queryByTestId('task-pair-chip-overview-ai-tsk_nonpro_chip')).toBeNull();
    expect(screen.queryByTestId('task-pair-chip-ai-badge-tsk_nonpro_chip')).toBeNull();
  });

  it('TaskPairEventChip highlights core REWORK problem for Pro users and prevents history replay storm', async () => {
    const calls: string[] = [];
    const summarizeTaskSummary = vi.fn(async (args: { taskId: string; rawText: string }) => {
      calls.push(args.taskId);
      return {
        summary: `Core P0 (${args.taskId}): WS ticket bypasses parent verification`,
        summarized: true,
      };
    });
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });

    // Simulate chat history replay with 8 cards (only 2 REWORK + 6 historical working/done cards).
    const historyCards = [
      ...Array.from({ length: 6 }, (_, idx) => ({
        eventId: `evt_hist_${idx}`,
        ts: 1000 + idx,
        payload: {
          taskId: `tsk_hist_${idx}`,
          title: `Old Task ${idx}`,
          verb: idx % 2 === 0 ? 'WORKING' : 'PASS',
          toStatus: idx % 2 === 0 ? 'working' : 'passed',
          round: 1,
          noticeText: `Historical message ${idx}`,
        },
      })),
      {
        eventId: 'evt_rw_1',
        ts: 2000,
        payload: {
          taskId: 'tsk_rw_chip_1',
          title: 'Fix WS auth',
          verb: 'REWORK',
          toStatus: 'rework',
          round: 1,
          findings: [{ severity: 'P0', summary: 'Missing parent check on upgrade', location: 'server/ws.ts' }],
          noticeText: 'REWORK p0=1',
        },
      },
      {
        eventId: 'evt_rw_2',
        ts: 2500,
        payload: {
          taskId: 'tsk_rw_chip_2',
          title: 'Fix DB pool',
          verb: 'REWORK',
          toStatus: 'rework',
          round: 2,
          findings: [{ severity: 'P0', summary: 'Pool leak on disconnect', location: 'server/db.ts' }],
          noticeText: 'REWORK p0=1',
        },
      },
    ];

    render(
      <div>
        {historyCards.map((item) => (
          <TaskPairEventChip
            key={item.eventId}
            eventId={item.eventId}
            timestamp={item.ts}
            payload={item.payload}
          />
        ))}
      </div>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('task-pair-chip-overview-ai-tsk_rw_chip_1')).toBeTruthy();
      expect(screen.getByTestId('task-pair-chip-overview-ai-tsk_rw_chip_2')).toBeTruthy();
    });

    // Replay storm guard: only 2 highest-priority REWORK cards prewarmed out of 8!
    expect(calls.sort()).toEqual(['tsk_rw_chip_1', 'tsk_rw_chip_2']);
    expect(screen.getByTestId('task-pair-chip-ai-badge-tsk_rw_chip_1')).toBeTruthy();
    expect(screen.getByText('Core P0 (tsk_rw_chip_1): WS ticket bypasses parent verification')).toBeTruthy();
    expect(screen.getByTestId('task-pair-chip-overview-ai-tsk_rw_chip_1').classList.contains('is-ai-summary')).toBe(true);
    expect(screen.getByTestId('task-pair-chip-overview-ai-tsk_rw_chip_2').classList.contains('is-ai-summary')).toBe(true);

    // Mobile overview branch also renders is-ai-summary on task-pair-chip-overview-ai-*
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
    Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' });
    try {
      const mobileChip = render(
        <TaskPairEventChip
          eventId={historyCards[0]!.eventId}
          timestamp={historyCards[0]!.ts}
          payload={{ ...historyCards[0]!.payload, taskId: 'tsk_rw_chip_1' }}
        />,
      );
      await waitFor(() => {
        const mobEl = mobileChip.container.querySelector('[data-testid="task-pair-chip-overview-ai-tsk_rw_chip_1"]');
        expect(mobEl).not.toBeNull();
        expect(mobEl?.classList.contains('is-ai-summary')).toBe(true);
      });
      mobileChip.unmount();
    } finally {
      if (origUa) Object.defineProperty(window.navigator, 'userAgent', origUa);
      else delete (window.navigator as { userAgent?: string }).userAgent;
    }
  });

  it('globalTaskModeStore prewarms on UPSERT transitions for Pro users and stays idle for non-Pro', async () => {
    const summarizeTaskSummary = vi.fn(async (args: { taskId: string; rawText: string }) => ({
      summary: `Prewarmed:${args.taskId}`,
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });

    const handleFrame = (globalTaskModeStore as unknown as {
      handleServerFrame: (frame: Record<string, unknown>) => void;
    }).handleServerFrame.bind(globalTaskModeStore);

    handleFrame({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: {
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_cd_brain',
        brainLabel: 'Main',
        taskId: 'tsk_upsert_rw',
        title: 'Store Rework Test',
        status: 'rework',
        flags: [],
        round: 1,
        checklist: { total: 2, implemented: 2, audited: 1 },
        lastAudit: {
          verb: 'REWORK',
          round: 1,
          counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
          blocking: ['P0'],
          blockingCount: 1,
          findingsCount: 1,
          summary: 'Need P0 fix on reconnect',
        },
        createdAt: 1000,
        updatedAt: 2000,
        isTerminal: false,
        needsAttention: false,
      },
    });

    const expectedArgs = {
      taskId: 'tsk_upsert_rw',
      title: 'Store Rework Test',
      rawText: 'Need P0 fix on reconnect',
      status: 'rework',
      round: 1,
      locale: 'en-US',
    };
    await waitFor(() => {
      expect(getCachedNativeProTaskSummary(expectedArgs)).toBe('Prewarmed:tsk_upsert_rw');
    });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);
    expect(buildTaskSummaryFingerprint(expectedArgs)).toBeTruthy();

    // Flip entitlement to false -> subsequent UPSERT must not call native summarizeTaskSummary.
    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, {
      detail: { unlocked: false, active: false },
    }));
    handleFrame({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: {
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_cd_brain',
        brainLabel: 'Main',
        taskId: 'tsk_upsert_after_lock',
        title: 'Locked Test',
        status: 'rework',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 1, audited: 0 },
        lastAudit: {
          verb: 'REWORK',
          round: 1,
          counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
          blocking: ['P0'],
          blockingCount: 1,
          findingsCount: 1,
          summary: 'Locked raw text',
        },
        createdAt: 1000,
        updatedAt: 3000,
        isTerminal: false,
        needsAttention: false,
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);
  });

  it('TaskPairStatusPanel prewarms updated liveSummary progress after prior lastAudit without blocked/needs_input flags', async () => {
    const summarizeTaskSummary = vi.fn(async (args: { taskId: string; rawText: string }) => ({
      summary: `AI:${args.rawText}`,
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });

    (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = {
      serverId: 'srv-1',
      tasks: [
        {
          taskId: 'tsk_progress_after_audit',
          title: 'Fix parser',
          status: 'working',
          updatedAt: 2000,
          pair: {
            status: 'working',
            flags: [],
            round: 2,
            blocking: ['P0'],
            executor: 'deck_sub_exec',
            auditor: 'deck_sub_aud',
            startedAt: 1000,
            updatedAt: 2000,
            lastAudit: {
              verb: 'REWORK',
              round: 1,
              counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
              blocking: ['P0'],
              blockingCount: 1,
              findingsCount: 1,
              summary: 'Round 1 REWORK: missing null guard',
            },
            liveSummary: 'Step 1: patching parser null guard',
          },
        },
      ],
    };

    render(<TaskPairStatusPanel events={[]} serverId="srv-1" visible />);
    fireEvent.click(screen.getByRole('button', { name: /Expand task status/i }));

    await waitFor(() => {
      expect(getCachedNativeProTaskSummary({
        taskId: 'tsk_progress_after_audit',
        title: 'Fix parser',
        rawText: 'Step 1: patching parser null guard',
        status: 'working',
        round: 2,
        locale: 'en-US',
      })).toBe('AI:Step 1: patching parser null guard');
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('supervision:task-pairs', {
        detail: {
          serverId: 'srv-1',
          tasks: [
            {
              taskId: 'tsk_progress_after_audit',
              title: 'Fix parser',
              status: 'working',
              updatedAt: 3000,
              pair: {
                status: 'working',
                flags: [],
                round: 2,
                blocking: ['P0'],
                executor: 'deck_sub_exec',
                auditor: 'deck_sub_aud',
                startedAt: 1000,
                updatedAt: 3000,
                lastAudit: {
                  verb: 'REWORK',
                  round: 1,
                  counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
                  blocking: ['P0'],
                  blockingCount: 1,
                  findingsCount: 1,
                  summary: 'Round 1 REWORK: missing null guard',
                },
                liveSummary: 'Step 2: all parser tests green',
              },
            },
          ],
        },
      }));
    });

    await waitFor(() => {
      expect(getCachedNativeProTaskSummary({
        taskId: 'tsk_progress_after_audit',
        title: 'Fix parser',
        rawText: 'Step 2: all parser tests green',
        status: 'working',
        round: 2,
        locale: 'en-US',
      })).toBe('AI:Step 2: all parser tests green');
    });
  });

  it('drops queued UPSERT prewarm when lock event beats a slow stale getProStatus() response', async () => {
    let resolveStatus: ((val: { unlocked: boolean; verified: boolean }) => void) | null = null;
    const summarizeTaskSummary = vi.fn(async () => ({ summary: 'AI:never', summarized: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(
            () => new Promise<{ unlocked: boolean; verified: boolean }>((resolve) => {
              resolveStatus = resolve;
            }),
          ),
          summarizeTaskSummary,
        },
      },
    });

    const handleFrame = (globalTaskModeStore as unknown as {
      handleServerFrame: (frame: Record<string, unknown>) => void;
    }).handleServerFrame.bind(globalTaskModeStore);

    handleFrame({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: {
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_cd_brain',
        brainLabel: 'Main',
        taskId: 'tsk_upsert_race',
        title: 'Race Task',
        status: 'rework',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 1, audited: 0 },
        lastAudit: {
          verb: 'REWORK',
          round: 1,
          counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
          blocking: ['P0'],
          blockingCount: 1,
          findingsCount: 1,
          summary: 'Should not run after lock event',
        },
        createdAt: 1000,
        updatedAt: 2000,
        isTerminal: false,
        needsAttention: false,
      },
    });

    await waitFor(() => expect(resolveStatus).not.toBeNull());
    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, {
      detail: { unlocked: false, active: false },
    }));
    resolveStatus!({ unlocked: true, verified: true });

    await new Promise((r) => setTimeout(r, 40));
    expect(summarizeTaskSummary).not.toHaveBeenCalled();
  });

  it('retries failed prewarm after cooldown expires and recovers evicted cache entries', async () => {
    vi.useFakeTimers();
    let failFirst = true;
    const summarizeTaskSummary = vi.fn(async (args: { taskId: string; rawText: string }) => {
      if (args.taskId === 'tsk_recover' && failFirst) {
        failFirst = false;
        return { summarized: false };
      }
      return { summary: `AI:${args.taskId}:${args.rawText}`, summarized: true };
    });
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });

    const row = {
      taskId: 'tsk_recover',
      title: 'Recover',
      status: 'rework',
      round: 1,
      updatedAt: 2000,
      isTerminal: false,
      lastAudit: {
        verb: 'REWORK' as const,
        round: 1,
        counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
        blocking: ['P0'],
        blockingCount: 1,
        findingsCount: 1,
        summary: 'Initial transient rework summary',
      },
    };
    const expectedArgs = {
      taskId: 'tsk_recover',
      title: 'Recover',
      rawText: 'Initial transient rework summary',
      status: 'rework',
      round: 1,
      locale: 'en-US',
    };

    prewarmGlobalTaskRows([row], 'en-US');
    await vi.waitFor(() => expect(summarizeTaskSummary).toHaveBeenCalledTimes(1));
    expect(getCachedNativeProTaskSummary(expectedArgs)).toBeNull();

    // Within 30s cooldown: skipped cleanly.
    await vi.advanceTimersByTimeAsync(10_000);
    prewarmGlobalTaskRows([row], 'en-US');
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);

    // After 30s cooldown: retries same fingerprint and populates shared cache.
    await vi.advanceTimersByTimeAsync(21_000);
    prewarmGlobalTaskRows([row], 'en-US');
    await vi.waitFor(() => expect(getCachedNativeProTaskSummary(expectedArgs)).toBe('AI:tsk_recover:Initial transient rework summary'));
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(2);

    // Evict tsk_recover from LRU cache by filling > TASK_SUMMARY_CACHE_MAX distinct entries.
    for (let idx = 0; idx < TASK_SUMMARY_CACHE_MAX + 5; idx += 1) {
      await summarizeTaskSummaryViaNativePro({
        taskId: `tsk_fill_${idx}`,
        title: `Fill ${idx}`,
        rawText: `Filler summary ${idx}`,
        status: 'working',
        round: 1,
        locale: 'en-US',
      });
    }
    expect(getCachedNativeProTaskSummary(expectedArgs)).toBeNull();

    // Re-prewarming tsk_recover repopulates cache instead of staying blocked.
    prewarmGlobalTaskRows([row], 'en-US');
    await vi.waitFor(() => expect(getCachedNativeProTaskSummary(expectedArgs)).toBe('AI:tsk_recover:Initial transient rework summary'));
  });

  it('skips speculative global_tasks.snapshot batches and non-urgent UPSERTs when Task Mode surface is closed', async () => {
    const summarizeTaskSummary = vi.fn(async (args: { taskId: string }) => ({
      summary: `AI:${args.taskId}`,
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });

    const handleFrame = (globalTaskModeStore as unknown as {
      handleServerFrame: (frame: Record<string, unknown>) => void;
    }).handleServerFrame.bind(globalTaskModeStore);

    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, {
      detail: { unlocked: true, active: true },
    }));

    handleFrame({
      type: 'global_tasks.snapshot',
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'Main',
          taskId: 'tsk_bg_snap',
          title: 'Background Snapshot Task',
          status: 'rework',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          lastAudit: {
            verb: 'REWORK',
            round: 1,
            counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 1,
            findingsCount: 1,
            summary: 'Snapshot summary should not prewarm in closed Task Mode',
          },
          createdAt: 1000,
          updatedAt: 2000,
          isTerminal: false,
          needsAttention: false,
        },
      ],
      ts: 2000,
    });

    handleFrame({
      type: GLOBAL_TASK_MODE_MSG.UPSERT,
      task: {
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_cd_brain',
        brainLabel: 'Main',
        taskId: 'tsk_bg_working',
        title: 'Routine Working Task',
        status: 'working',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 0, audited: 0 },
        liveSummary: 'Routine working progress should not prewarm when Task Mode is closed',
        createdAt: 1000,
        updatedAt: 2100,
        isTerminal: false,
        needsAttention: false,
      },
    });

    await new Promise((r) => setTimeout(r, 50));
    expect(summarizeTaskSummary).not.toHaveBeenCalled();
  });

  it('skips TaskPairStatusPanel prewarm while collapsed on phone and triggers once expanded without losing initial diff', async () => {
    const summarizeTaskSummary = vi.fn(async (args: { taskId: string }) => ({
      summary: `AI-Expanded:${args.taskId}`,
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });
    const origUa = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
    const origWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    window.matchMedia = vi.fn((query: string) => ({
      matches: query.includes('max-width: 720px') || query.includes('pointer: coarse'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = {
      serverId: 'srv-1',
      tasks: [
        {
          taskId: 'tsk_phone_col_1',
          title: 'Phone Collapsed 1',
          status: 'working',
          updatedAt: 2000,
          pair: { status: 'working', flags: [], round: 1, blocking: ['P0'], startedAt: 1000, updatedAt: 2000, liveSummary: 'Collapsed background work 1' },
        },
        {
          taskId: 'tsk_phone_col_2',
          title: 'Phone Collapsed 2',
          status: 'working',
          updatedAt: 2100,
          pair: { status: 'working', flags: [], round: 1, blocking: ['P0'], startedAt: 1000, updatedAt: 2100, liveSummary: 'Collapsed background work 2' },
        },
      ],
    };

    try {
      render(<TaskPairStatusPanel events={[]} serverId="srv-1" visible />);
      await new Promise((r) => setTimeout(r, 50));
      expect(summarizeTaskSummary).not.toHaveBeenCalled();

      // Expanding on phone now triggers prewarm for the visible rows cleanly.
      fireEvent.click(screen.getByRole('button', { name: /Expand task status/i }));
      await waitFor(() => {
        expect(summarizeTaskSummary).toHaveBeenCalledTimes(2);
        expect(screen.getByText('AI-Expanded:tsk_phone_col_2')).toBeTruthy();
      });
    } finally {
      window.matchMedia = origMatchMedia;
      if (origWidth) Object.defineProperty(window, 'innerWidth', origWidth);
      if (origUa) Object.defineProperty(window.navigator, 'userAgent', origUa);
      else delete (window.navigator as { userAgent?: string }).userAgent;
    }
  });

  it('cancels unmounted and offscreen TaskPairEventChip prewarm before 80ms batch flush and stops queued prewarm when hidden', async () => {
    vi.useFakeTimers();
    const pending: Array<{ taskId: string; resolve: (v: { summary: string; summarized: boolean }) => void }> = [];
    const summarizeTaskSummary = vi.fn((args: { taskId: string }) => (
      new Promise<{ summary: string; summarized: boolean }>((resolve) => {
        pending.push({ taskId: args.taskId, resolve });
      })
    ));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });
    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, {
      detail: { unlocked: true, active: true },
    }));

    try {
      // 1. Mount & unmount before 80ms coalesce expires -> 0 native calls!
      const quickChip = render(
        <TaskPairEventChip
          eventId="evt_unmount_fast"
          timestamp={5000}
          payload={{
            taskId: 'tsk_unmount_fast',
            title: 'Fast Unmount',
            verb: 'REWORK',
            toStatus: 'rework',
            round: 1,
            findings: [{ severity: 'P0', summary: 'Should cancel on unmount', location: 'src/a.ts' }],
            noticeText: 'REWORK p0=1',
          }}
        />,
      );
      await vi.advanceTimersByTimeAsync(10);
      quickChip.unmount();
      await vi.advanceTimersByTimeAsync(200);
      expect(summarizeTaskSummary).not.toHaveBeenCalled();

      // 2. Offscreen IntersectionObserver prevents chip prewarm until scrolled into view
      const observers: Array<{ callback: IntersectionObserverCallback; el: Element }> = [];
      vi.stubGlobal('IntersectionObserver', class {
        private cb: IntersectionObserverCallback;
        constructor(cb: IntersectionObserverCallback) { this.cb = cb; }
        observe(el: Element) { observers.push({ callback: this.cb, el }); }
        disconnect() {}
        unobserve() {}
        takeRecords() { return []; }
      });
      const offscreenChip = render(
        <TaskPairEventChip
          eventId="evt_offscreen"
          timestamp={5100}
          payload={{
            taskId: 'tsk_offscreen_chip',
            title: 'Offscreen Chip',
            verb: 'REWORK',
            toStatus: 'rework',
            round: 1,
            findings: [{ severity: 'P0', summary: 'Offscreen finding', location: 'src/b.ts' }],
            noticeText: 'REWORK p0=1',
          }}
        />,
      );
      expect(observers.length).toBeGreaterThan(0);
      act(() => {
        const obs = observers[observers.length - 1]!;
        obs.callback([{ target: obs.el, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(summarizeTaskSummary).not.toHaveBeenCalled();
      offscreenChip.unmount();
      vi.unstubAllGlobals();
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
        Plugins: {
          ImcodesPro: {
            getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
            summarizeTaskSummary,
          },
        },
      });

      // 3. Queued serial prewarm item must NOT invoke native if page hides before slot grant, and skips cooldown!
      prewarmGlobalTaskRows([
        { taskId: 'tsk_serial_1', title: 'Serial 1', status: 'rework', round: 1, updatedAt: 2000, liveSummary: 'Serial running task 1' },
        { taskId: 'tsk_serial_2', title: 'Serial 2', status: 'rework', round: 1, updatedAt: 1900, liveSummary: 'Serial queued task 2' },
      ], 'en-US');
      await vi.advanceTimersByTimeAsync(10);
      expect(pending.map((p) => p.taskId)).toEqual(['tsk_serial_1']);

      const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      try {
        pending[0]!.resolve({ summary: 'AI serial 1', summarized: true });
        await vi.advanceTimersByTimeAsync(50);
        expect(pending.map((p) => p.taskId)).toEqual(['tsk_serial_1']);
      } finally {
        if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
        else Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      }
      // Returning visible and re-prewarming tsk_serial_2 succeeds with zero cooldown!
      prewarmGlobalTaskRows([
        { taskId: 'tsk_serial_2', title: 'Serial 2', status: 'rework', round: 1, updatedAt: 1900, liveSummary: 'Serial queued task 2' },
      ], 'en-US');
      await vi.advanceTimersByTimeAsync(10);
      expect(pending.map((p) => p.taskId)).toEqual(['tsk_serial_1', 'tsk_serial_2']);
      pending[1]!.resolve({ summary: 'AI serial 2', summarized: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers queued TaskPairStatusPanel row B after collapse/hide cancels it, and preserves queue across identical-content allRows re-renders', async () => {
    const pending: Array<{ taskId: string; resolve: (v: { summary: string; summarized: boolean }) => void }> = [];
    const summarizeTaskSummary = vi.fn((args: { taskId: string }) => (
      new Promise<{ summary: string; summarized: boolean }>((resolve) => {
        pending.push({ taskId: args.taskId, resolve });
      })
    ));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });
    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, {
      detail: { unlocked: true, active: true },
    }));

    const buildRow = (taskId: string, liveSummary: string, updatedAt: number) => ({
      taskId,
      title: `Task ${taskId}`,
      status: 'working',
      updatedAt,
      pair: {
        status: 'working',
        flags: [],
        round: 1,
        blocking: ['P0'],
        startedAt: 1000,
        updatedAt,
        liveSummary,
      },
    });

    const rowA = buildRow('tsk_panel_a', 'Row A live work', 2500);
    const rowB = buildRow('tsk_panel_b', 'Row B queued work', 2400);
    (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = {
      serverId: 'srv-1',
      tasks: [rowA, rowB],
    };

    const view = render(<TaskPairStatusPanel events={[]} serverId="srv-1" visible />);
    fireEvent.click(screen.getByRole('button', { name: /Expand task status/i }));

    await waitFor(() => {
      expect(pending.map((p) => p.taskId)).toEqual(['tsk_panel_a']);
    });

    // 1. Collapse panel while A is in-flight and B is queued -> resolve A -> B must NOT start while collapsed!
    fireEvent.click(screen.getByRole('button', { name: /Collapse task status/i }));
    await act(async () => {
      pending[0]!.resolve({ summary: 'AI:Row A', summarized: true });
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(pending.map((p) => p.taskId)).toEqual(['tsk_panel_a']);

    // 2. Re-expand with NO new snapshot/row changes -> B recovers and summarizes cleanly!
    fireEvent.click(screen.getByRole('button', { name: /Expand task status/i }));
    await waitFor(() => {
      expect(pending.map((p) => p.taskId)).toEqual(['tsk_panel_a', 'tsk_panel_b']);
    });
    await act(async () => {
      pending[1]!.resolve({ summary: 'AI:Row B', summarized: true });
    });
    await waitFor(() => {
      expect(screen.getByText('AI:Row A')).toBeTruthy();
      expect(screen.getByText('AI:Row B')).toBeTruthy();
    });

    // 3. Hide document while C holds serial slot and D is queued -> resolve C -> D waits until visible return!
    const rowC = buildRow('tsk_panel_c', 'Row C active', 3500);
    const rowD = buildRow('tsk_panel_d', 'Row D queued', 3400);
    act(() => {
      window.dispatchEvent(new CustomEvent('supervision:task-pairs', {
        detail: { serverId: 'srv-1', tasks: [rowA, rowB, rowC, rowD] },
      }));
    });
    await waitFor(() => {
      expect(pending.map((p) => p.taskId)).toEqual(['tsk_panel_a', 'tsk_panel_b', 'tsk_panel_c']);
    });

    const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      pending[2]!.resolve({ summary: 'AI:Row C', summarized: true });
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(pending.map((p) => p.taskId)).toEqual(['tsk_panel_a', 'tsk_panel_b', 'tsk_panel_c']);

    try {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => {
        expect(pending.map((p) => p.taskId)).toEqual(['tsk_panel_a', 'tsk_panel_b', 'tsk_panel_c', 'tsk_panel_d']);
      });

      // 4. Add active rows E (occupies next slot) and F (queued) -> refresh with identical-content new array/object references while E holds slot and F is queued!
      const rowE = buildRow('tsk_panel_e', 'Row E equal slot', 4500);
      const rowF = buildRow('tsk_panel_f', 'Row F equal queued', 4400);
      await act(async () => {
        pending[3]!.resolve({ summary: 'AI:Row D', summarized: true });
      });
      await waitFor(() => {
        expect(screen.getByText('AI:Row D')).toBeTruthy();
      });
      act(() => {
        window.dispatchEvent(new CustomEvent('supervision:task-pairs', {
          detail: { serverId: 'srv-1', tasks: [rowA, rowB, rowC, rowD, rowE, rowF] },
        }));
      });
      await waitFor(() => {
        expect(pending.map((p) => p.taskId)).toEqual(['tsk_panel_a', 'tsk_panel_b', 'tsk_panel_c', 'tsk_panel_d', 'tsk_panel_e']);
      });

      // Dispatch equal-content new array/object instances while E occupies serial slot and F is waiting in queue
      act(() => {
        window.dispatchEvent(new CustomEvent('supervision:task-pairs', {
          detail: {
            serverId: 'srv-1',
            tasks: [
              { ...rowA, updatedAt: 9001, pair: { ...rowA.pair, updatedAt: 9001 } },
              { ...rowB, updatedAt: 9002, pair: { ...rowB.pair, updatedAt: 9002 } },
              { ...rowC, updatedAt: 9003, pair: { ...rowC.pair, updatedAt: 9003 } },
              { ...rowD, updatedAt: 9004, pair: { ...rowD.pair, updatedAt: 9004 } },
              { ...rowE, updatedAt: 9005, pair: { ...rowE.pair, updatedAt: 9005 } },
              { ...rowF, updatedAt: 9006, pair: { ...rowF.pair, updatedAt: 9006 } },
            ],
          },
        }));
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(pending.map((p) => p.taskId)).toEqual(['tsk_panel_a', 'tsk_panel_b', 'tsk_panel_c', 'tsk_panel_d', 'tsk_panel_e']);

      await act(async () => {
        pending[4]!.resolve({ summary: 'AI:Row E', summarized: true });
      });
      await waitFor(() => {
        expect(pending.map((p) => p.taskId)).toEqual(['tsk_panel_a', 'tsk_panel_b', 'tsk_panel_c', 'tsk_panel_d', 'tsk_panel_e', 'tsk_panel_f']);
      });
      await act(async () => {
        pending[5]!.resolve({ summary: 'AI:Row F', summarized: true });
      });
      await waitFor(() => {
        expect(screen.getByText('AI:Row D')).toBeTruthy();
        expect(screen.getByText('AI:Row E')).toBeTruthy();
        expect(screen.getByText('AI:Row F')).toBeTruthy();
      });
    } finally {
      if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
      else Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      view.unmount();
    }
  });
});
