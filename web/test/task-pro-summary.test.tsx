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
} from '../src/pro-extension.js';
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
});
