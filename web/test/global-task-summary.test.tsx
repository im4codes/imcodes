/** @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanGlobalTaskCardSummary } from '../../shared/global-task-mode.js';
import en from '../src/i18n/locales/en.json';
import { brainKey, clearGlobalTaskModeSessionState, globalTaskModeStore } from '../src/global-task-mode-store.js';
import { resetNativeProTaskSummaryCacheForTesting } from '../src/pro-extension.js';

vi.mock('../src/components/VoiceOverlay.js', () => ({
  VoiceOverlay: () => null,
}));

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

describe('cleanGlobalTaskCardSummary', () => {
  it('strips git SHAs, worktree paths, internal IDs, and mechanical audit prefixes while keeping substance', () => {
    expect(cleanGlobalTaskCardSummary(
      '第二轮 HEAD 7552e94b1b4f473876fca4979d901a99ee9dad76 干净，修复代码并发问题并补齐测试',
    )).toBe('修复代码并发问题并补齐测试');

    expect(cleanGlobalTaskCardSummary(
      '第一轮审计 1009cbd43601f145a402b1e14c2fbf72eb6f2a6a。3项验收均已通过。',
    )).toBe('3项验收均已通过。');

    expect(cleanGlobalTaskCardSummary(
      'Round 2 PASS at exact HEAD 3fce83704ae05a6a26c7b50433027be4ee9563f4, base 027545daaccff847157b23b9e51f7ae34330045c. Working tree clean; 8 suites passed.',
    )).toBe('8 suites passed.');

    expect(cleanGlobalTaskCardSummary(
      'Updated [macos_local_disclosure.mm](file:///home/k/.imcodes/worktrees/imcodes/pair_tsk_135448140f/repo/native/macos_local_disclosure.mm) on [RemoteDesktop: mini-2 | id=2519154400] for tsk_135448140f',
    )).toBe('Updated macos_local_disclosure.mm on mini-2 for');

    expect(cleanGlobalTaskCardSummary('Running unit tests')).toBe('Running unit tests');
    expect(cleanGlobalTaskCardSummary('Blocked on external SSH node')).toBe('Blocked on external SSH node');
    expect(cleanGlobalTaskCardSummary('RAW_TRUNCATED_NOTICE_SHOULD_NOT_DUPLICATE')).toBe('RAW_TRUNCATED_NOTICE_SHOULD_NOT_DUPLICATE');
    expect(cleanGlobalTaskCardSummary('Clean up stale locks after restart')).toBe('Clean up stale locks after restart');
    expect(cleanGlobalTaskCardSummary('HEAD a1b2c3d4e5f6 Working tree clean')).toBe('HEAD a1b2c3d4e5f6 Working tree clean');
    expect(cleanGlobalTaskCardSummary('   ')).toBe('');
  });
});

describe('GlobalTaskModeView smart summaries', () => {
  beforeEach(() => {
    clearGlobalTaskModeSessionState();
    resetNativeProTaskSummaryCacheForTesting();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    clearGlobalTaskModeSessionState();
    resetNativeProTaskSummaryCacheForTesting();
    vi.unstubAllGlobals();
  });

  it('renders Layer 1 cleaned summaries synchronously on non-Pro hosts while preserving raw title tooltips', async () => {
    const rawAudit = 'Round 2 PASS at exact HEAD 3fce83704ae05a6a26c7b50433027be4ee9563f4. Working tree clean; Parallelized macOS notarization.';
    const rawLive = '第一轮审计 1009cbd43601f145a402b1e14c2fbf72eb6f2a6a，Blocked on remote runner';
    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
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
          taskId: 'tsk_audit_clean',
          title: 'Clean audit card',
          status: 'passed',
          flags: [],
          round: 2,
          checklist: { total: 2, implemented: 2, audited: 2 },
          lastAudit: {
            verb: 'PASS',
            round: 2,
            counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 0,
            findingsCount: 0,
            summary: rawAudit,
          },
          createdAt: 100,
          updatedAt: 200,
          isTerminal: false,
          needsAttention: false,
        },
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'Main',
          taskId: 'tsk_live_clean',
          title: 'Clean live card',
          status: 'blocked',
          flags: ['blocked'],
          round: 1,
          checklist: { total: 0, implemented: 0, audited: 0 },
          liveSummary: rawLive,
          createdAt: 100,
          updatedAt: 150,
          isTerminal: false,
          needsAttention: true,
        },
      ],
    });

    render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);

    const strip = await screen.findByTestId('task-mode-audit-strip-tsk_audit_clean');
    const stripSummaryEl = strip.querySelector('.global-task-audit-strip-summary');
    expect(stripSummaryEl?.textContent).toBe('Parallelized macOS notarization.');
    expect(stripSummaryEl?.getAttribute('title')).toBe(rawAudit);

    const liveEl = document.querySelector('[data-testid="task-mode-card-tsk_live_clean"] .global-task-live-summary');
    expect(liveEl?.textContent).toBe('Blocked on remote runner');
    expect(liveEl?.getAttribute('title')).toBe(rawLive);
  });

  it('asynchronously upgrades visible cards via cached Pro summary without duplicate calls on re-render', async () => {
    const rawAudit = 'Round 1 HEAD 7552e94b1b4f473876fca4979d901a99ee9dad76 Working tree clean; Fixed Windows ACL check.';
    const rawLive = 'HEAD a1b2c3d4e5f67890 检查环境后继续执行';
    let resolveAudit: ((v: { summary?: string; summarized?: boolean }) => void) | null = null;
    const summarizeTaskSummary = vi.fn(async ({ taskId }: { taskId: string }) => {
      if (taskId === 'tsk_pro_audit') {
        return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
          resolveAudit = resolve;
        });
      }
      return { summary: '正在检查环境后继续', summarized: true };
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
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
          taskId: 'tsk_pro_audit',
          title: 'Pro audit summary',
          status: 'passed',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 1, audited: 1 },
          lastAudit: {
            verb: 'PASS',
            round: 1,
            counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 0,
            findingsCount: 0,
            summary: rawAudit,
          },
          createdAt: 100,
          updatedAt: 300,
          isTerminal: false,
          needsAttention: false,
        },
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'Main',
          taskId: 'tsk_pro_live',
          title: 'Pro live summary',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: rawLive,
          createdAt: 100,
          updatedAt: 250,
          isTerminal: false,
          needsAttention: false,
        },
      ],
    });

    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);

    // Layer 1 cleaned fallback renders immediately before async Pro summary settles
    const strip = await screen.findByTestId('task-mode-audit-strip-tsk_pro_audit');
    expect(strip.querySelector('.global-task-audit-strip-summary')?.textContent).toBe('Fixed Windows ACL check.');

    await waitFor(() => expect(resolveAudit).not.toBeNull());
    resolveAudit!({ summary: 'Windows ACL check passed cleanly', summarized: true });

    await waitFor(() => {
      expect(strip.querySelector('.global-task-audit-strip-summary')?.textContent).toBe('Windows ACL check passed cleanly');
      expect(
        document.querySelector('[data-testid="task-mode-card-tsk_pro_live"] .global-task-live-summary')?.textContent,
      ).toBe('正在检查环境后继续');
    });
    expect(strip.querySelector('.global-task-audit-strip-summary')?.getAttribute('title')).toBe(rawAudit);
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(2);

    // Re-rendering with unchanged cards uses cached Pro summary and does not call plugin again
    view.rerender(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);
    await waitFor(() => {
      expect(strip.querySelector('.global-task-audit-strip-summary')?.textContent).toBe('Windows ACL check passed cleanly');
    });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(2);
  });

  it('prunes historical fingerprints across rounds and never re-requests unchanged displayed cards after global LRU eviction', async () => {
    const summarizeTaskSummary = vi.fn(async ({ taskId, rawText }: { taskId: string; rawText: string }) => ({
      summary: `AI:${taskId}:${rawText}`,
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { getCachedNativeProTaskSummary, summarizeTaskSummaryViaNativePro } = await import('../src/pro-extension.js');
    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');

    const baseSteady = {
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_cd_brain',
      brainLabel: 'Main',
      taskId: 'tsk_steady',
      title: 'Steady task',
      status: 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary: 'Steady progress note',
      createdAt: 100,
      updatedAt: 200,
      isTerminal: false,
      needsAttention: false,
    };
    const makeChurn = (round: number) => ({
      ...baseSteady,
      taskId: 'tsk_churn',
      title: 'Churn task',
      round,
      liveSummary: `Churn iteration ${round}`,
      updatedAt: 200 + round,
    });

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [baseSteady, makeChurn(1)],
    });

    render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="task-mode-card-tsk_steady"] .global-task-live-summary')?.textContent,
      ).toBe('AI:tsk_steady:Steady progress note');
    });
    const steadyCallsAfterMount = summarizeTaskSummary.mock.calls.filter(([arg]) => arg.taskId === 'tsk_steady').length;
    expect(steadyCallsAfterMount).toBe(1);

    // Evict tsk_steady from the global 128-entry LRU cache using unrelated summaries
    for (let i = 0; i < 135; i += 1) {
      await summarizeTaskSummaryViaNativePro({ taskId: `tsk_other_${i}`, title: 'Other', rawText: `Other text ${i}` });
    }
    expect(getCachedNativeProTaskSummary({
      taskId: 'tsk_steady',
      title: 'Steady task',
      rawText: 'Steady progress note',
      status: 'working',
      round: 1,
      locale: 'en-US',
    })).toBeNull();

    // Update tsk_churn across rounds while tsk_steady stays unchanged: tsk_steady keeps its AI summary and is NOT re-requested!
    for (let r = 2; r <= 5; r += 1) {
      globalTaskModeStore.setState({ tasks: [baseSteady, makeChurn(r)] });
      await waitFor(() => {
        expect(
          document.querySelector('[data-testid="task-mode-card-tsk_churn"] .global-task-live-summary')?.textContent,
        ).toBe(`AI:tsk_churn:Churn iteration ${r}`);
      });
    }
    expect(
      document.querySelector('[data-testid="task-mode-card-tsk_steady"] .global-task-live-summary')?.textContent,
    ).toBe('AI:tsk_steady:Steady progress note');
    expect(summarizeTaskSummary.mock.calls.filter(([arg]) => arg.taskId === 'tsk_steady').length).toBe(1);

    // Clearing displayed tasks drops component-held summaries cleanly
    globalTaskModeStore.setState({ tasks: [] });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="task-mode-card-tsk_steady"]')).toBeNull();
    });
  });

  it('recovers after transient failure once the 30s bridge cooldown expires while throttling retries inside cooldown', async () => {
    vi.useFakeTimers();
    let recoverCallCount = 0;
    const summarizeTaskSummary = vi.fn(async ({ taskId }: { taskId: string }) => {
      if (taskId === 'tsk_recover') {
        recoverCallCount += 1;
        if (recoverCallCount === 1) {
          return { summary: '', summarized: false };
        }
        return { summary: 'Recovered AI summary', summarized: true };
      }
      return { summary: `AI:${taskId}`, summarized: true };
    });
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');

    const recoverTask = {
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_cd_brain',
      brainLabel: 'Main',
      taskId: 'tsk_recover',
      title: 'Recovering card',
      status: 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary: 'Transient failure text',
      createdAt: 100,
      updatedAt: 200,
      isTerminal: false,
      needsAttention: false,
    };
    const makeOther = (round: number) => ({
      ...recoverTask,
      taskId: 'tsk_other_ticker',
      title: 'Other ticker',
      round,
      liveSummary: `Other update ${round}`,
      updatedAt: 200 + round,
    });

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [recoverTask, makeOther(1)],
    });

    render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);
    await vi.advanceTimersByTimeAsync(50);

    expect(recoverCallCount).toBe(1);
    expect(
      document.querySelector('[data-testid="task-mode-card-tsk_recover"] .global-task-live-summary')?.textContent,
    ).toBe('Transient failure text');

    // Inside 30s cooldown: snapshot updates must NOT trigger a duplicate native call for tsk_recover
    await vi.advanceTimersByTimeAsync(10_000);
    globalTaskModeStore.setState({ tasks: [recoverTask, makeOther(2)] });
    await vi.advanceTimersByTimeAsync(50);
    expect(recoverCallCount).toBe(1);

    // Past 30s cooldown: same unchanged tsk_recover fingerprint recovers and upgrades cleanly!
    await vi.advanceTimersByTimeAsync(20_001);
    globalTaskModeStore.setState({ tasks: [recoverTask, makeOther(3)] });
    await vi.advanceTimersByTimeAsync(50);

    expect(recoverCallCount).toBe(2);
    expect(
      document.querySelector('[data-testid="task-mode-card-tsk_recover"] .global-task-live-summary')?.textContent,
    ).toBe('Recovered AI summary');

    // Once upgraded/settled, subsequent snapshot updates do NOT re-call tsk_recover
    globalTaskModeStore.setState({ tasks: [recoverTask, makeOther(4)] });
    await vi.advanceTimersByTimeAsync(50);
    expect(recoverCallCount).toBe(2);
  });

  it('summarizes latestBrainEvent.text via Pro and renders the live overview banner ONLY when Pro is unlocked and active tasks exist', async () => {
    const rawBrainText = 'HEAD abc123def456 Working tree clean — Fixed CSS layout and ready for push after verification.';
    const summarizeTaskSummary = vi.fn(async ({ rawText }: { rawText: string }) => ({
      summary: rawText.includes('Fixed CSS') ? 'CSS layout fixed; ready to verify' : `AI:${rawText}`,
      summarized: true,
    }));
    const summarizeLiveOverview = vi.fn(async ({ items }: { items: Array<{ label: string }> }) => ({
      summary: `Live overview: ${items.map((i) => i.label).join(', ')}`,
      summarized: true,
    }));

    // 1. Non-Pro unlocked=false: zero AI calls and no live overview banner
    const getProStatus = vi.fn(async () => ({ unlocked: false, verified: true, isTrialEligible: false }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { getProStatus, summarizeTaskSummary, summarizeLiveOverview } },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      latestBrainTexts: {
        [brainKey('srv-1', 'deck_cd_brain')]: {
          serverId: 'srv-1',
          sessionName: 'deck_cd_brain',
          eventId: 'evt-brain-1',
          ts: 500,
          text: rawBrainText,
        },
      },
      tasks: [
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'Main',
          taskId: 'tsk_brain_pro',
          title: 'Brain AI Task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          createdAt: 100,
          updatedAt: 500,
          isTerminal: false,
          needsAttention: false,
        },
      ],
    });

    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);
    const brainPreview = await screen.findByTestId('task-mode-brain-preview-tsk_brain_pro');
    expect(brainPreview.querySelector('.global-task-brain-preview-text')?.getAttribute('title')).toBe(rawBrainText);
    await waitFor(() => expect(getProStatus).toHaveBeenCalled());
    expect(summarizeTaskSummary).not.toHaveBeenCalled();
    expect(summarizeLiveOverview).not.toHaveBeenCalled();
    expect(screen.queryByTestId('task-mode-live-overview')).toBeNull();

    // 2. Unlock Pro via entitlement event -> triggers both latestBrainEvent AI summary & live overview banner
    await act(async () => {
      window.dispatchEvent(new CustomEvent('imcodes:pro-entitlement-changed', { detail: { unlocked: true, active: true } }));
    });

    await waitFor(() => {
      expect(screen.getByTestId('task-mode-live-overview').textContent).toContain('Live overview: Brain AI Task');
      expect(brainPreview.querySelector('.global-task-brain-preview-text')?.textContent).toBe('CSS layout fixed; ready to verify');
    });
    // Raw text remains in title attribute for hover / TTS
    expect(brainPreview.querySelector('.global-task-brain-preview-text')?.getAttribute('title')).toBe(rawBrainText);

    // 3. When no active tasks exist (e.g. only terminal tasks), hide the live overview banner
    globalTaskModeStore.setState({
      tasks: [
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'Main',
          taskId: 'tsk_brain_done',
          title: 'Finished Task',
          status: 'done',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 1, audited: 1 },
          createdAt: 100,
          updatedAt: 600,
          isTerminal: true,
          needsAttention: false,
        },
      ],
    });
    view.rerender(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);
    await waitFor(() => {
      expect(screen.queryByTestId('task-mode-live-overview')).toBeNull();
    });
  });

  it('ignores stale deferred getProStatus(true) after a newer unlocked=false entitlement event', async () => {
    let resolveFirstRead: ((v: { unlocked: boolean; verified: boolean; isTrialEligible: boolean }) => void) | null = null;
    const getProStatus = vi.fn(() => new Promise<{ unlocked: boolean; verified: boolean; isTrialEligible: boolean }>((resolve) => {
      resolveFirstRead = resolve;
    }));
    const summarizeTaskSummary = vi.fn(async () => ({ summary: 'Stale AI', summarized: true }));
    const summarizeLiveOverview = vi.fn(async () => ({ summary: 'Stale overview', summarized: true }));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { getProStatus, summarizeTaskSummary, summarizeLiveOverview } },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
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
          taskId: 'tsk_race_1',
          title: 'Race Task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Plain cleaned status',
          createdAt: 100,
          updatedAt: 500,
          isTerminal: false,
          needsAttention: false,
        },
      ],
    });

    render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);
    await waitFor(() => expect(resolveFirstRead).not.toBeNull());

    // Newer explicit revocation event supersedes in-flight getProStatus()
    await act(async () => {
      window.dispatchEvent(new CustomEvent('imcodes:pro-entitlement-changed', { detail: { unlocked: false, active: false } }));
    });

    // Old getProStatus finally resolves true -> MUST be ignored!
    await act(async () => {
      resolveFirstRead!({ unlocked: true, verified: true, isTrialEligible: false });
    });

    await waitFor(() => {
      expect(document.querySelector('[data-testid="task-mode-card-tsk_race_1"] .global-task-live-summary')?.textContent).toBe('Plain cleaned status');
    });
    expect(summarizeTaskSummary).not.toHaveBeenCalled();
    expect(summarizeLiveOverview).not.toHaveBeenCalled();
    expect(screen.queryByTestId('task-mode-live-overview')).toBeNull();
  });
});
