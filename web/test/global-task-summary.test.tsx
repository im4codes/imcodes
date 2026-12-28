/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanGlobalTaskCardSummary } from '../../shared/global-task-mode.js';
import en from '../src/i18n/locales/en.json';
import { brainKey, clearGlobalTaskModeSessionState, globalTaskModeStore } from '../src/global-task-mode-store.js';
import { resetNativeProTaskSummaryCacheForTesting, summarizeTaskSummaryViaNativePro } from '../src/pro-extension.js';
import { readStylesheetWithImports } from './helpers/read-css.js';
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
    sessionStorage.clear();
    clearGlobalTaskModeSessionState();
    resetNativeProTaskSummaryCacheForTesting();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    sessionStorage.clear();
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

  it('caps Pro auto-summarization to MAX_NATIVE_PRO_ACTIVE_ITEMS (8) in unstyled DOM while keeping off-screen cards at Layer 1', async () => {
    const { MAX_NATIVE_PRO_ACTIVE_ITEMS } = await import('../src/pro-extension.js');
    const summarizeTaskSummary = vi.fn(async ({ taskId }: { taskId: string }) => ({
      summary: `AI summary ${taskId}`,
      summarized: true,
    }));
    const summarizeLiveOverview = vi.fn(async ({ items }: { items: Array<{ taskId?: string }> }) => ({
      summary: `Overview ${items.length}`,
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    const tasks = Array.from({ length: 12 }, (_, idx) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_cd_brain',
      brainLabel: 'Main',
      taskId: `tsk_cap_${idx}`,
      title: `Task ${idx}`,
      status: idx < 8 ? 'working' : 'done',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: idx < 8 ? 0 : 1, audited: idx < 8 ? 0 : 1 },
      liveSummary: idx < 8 ? `HEAD abc123def456 Working tree clean; Step detail ${idx}` : undefined,
      lastAudit: idx >= 8 ? {
        verb: 'PASS' as const,
        round: 1,
        counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
        blocking: ['P0'],
        blockingCount: 0,
        findingsCount: 0,
        summary: `Round 1 HEAD abc123def456 Working tree clean; Done detail ${idx}`,
      } : undefined,
      createdAt: 100 + idx,
      updatedAt: 1000 - idx,
      isTerminal: idx >= 8,
      needsAttention: false,
    }));

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks,
    });

    render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);

    await waitFor(() => {
      expect(summarizeTaskSummary).toHaveBeenCalledTimes(MAX_NATIVE_PRO_ACTIVE_ITEMS);
      for (let i = 0; i < MAX_NATIVE_PRO_ACTIVE_ITEMS; i += 1) {
        expect(
          document.querySelector(`[data-testid="task-mode-card-tsk_cap_${i}"] .global-task-live-summary`)?.textContent,
        ).toBe(`AI summary tsk_cap_${i}`);
      }
      expect(summarizeLiveOverview.mock.calls.length).toBeGreaterThanOrEqual(1);
    });
    const summarizedIds = summarizeTaskSummary.mock.calls.map(([arg]) => (arg as { taskId: string }).taskId);
    expect(summarizedIds).toEqual(Array.from({ length: MAX_NATIVE_PRO_ACTIVE_ITEMS }, (_, i) => `tsk_cap_${i}`));

    for (let i = MAX_NATIVE_PRO_ACTIVE_ITEMS; i < 12; i += 1) {
      const strip = document.querySelector(`[data-testid="task-mode-audit-strip-tsk_cap_${i}"] .global-task-audit-strip-summary`);
      expect(strip?.textContent).toBe(`Done detail ${i}`);
      expect(strip?.getAttribute('title')).toBe(`Round 1 HEAD abc123def456 Working tree clean; Done detail ${i}`);
    }
    expect((summarizeLiveOverview.mock.calls.at(-1)?.[0] as { items: unknown[] }).items).toHaveLength(MAX_NATIVE_PRO_ACTIVE_ITEMS);
  });

  it('auto-summarizes ONLY viewport-visible cards via IntersectionObserver and updates cleanly on scroll and filter switch', async () => {
    const summarizeTaskSummary = vi.fn(async ({ taskId }: { taskId: string }) => ({
      summary: `AI viewport ${taskId}`,
      summarized: true,
    }));
    const summarizeLiveOverview = vi.fn(async ({ items }: { items: Array<{ taskId?: string }> }) => ({
      summary: `Visible overview: ${items.map((i) => i.taskId).join(',')}`,
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    type ObserverRecord = {
      callback: IntersectionObserverCallback;
      options?: IntersectionObserverInit;
      targets: Element[];
    };
    const observers: ObserverRecord[] = [];
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root: Element | Document | null;
      readonly rootMargin: string;
      readonly thresholds: ReadonlyArray<number>;
      private readonly rec: ObserverRecord;
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.root = options?.root ?? null;
        this.rootMargin = options?.rootMargin ?? '0px';
        this.thresholds = Array.isArray(options?.threshold) ? options.threshold : [options?.threshold ?? 0];
        this.rec = { callback, options, targets: [] };
        observers.push(this.rec);
      }
      observe = vi.fn((el: Element) => {
        this.rec.targets.push(el);
      });
      unobserve = vi.fn();
      disconnect = vi.fn();
      takeRecords = vi.fn(() => []);
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);

    let activeFilterOffset = 0;
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('global-task-mode-body')) {
        return { top: 0, bottom: 320, height: 320, left: 0, right: 360, width: 360, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      const key = this.getAttribute('data-task-summary-key');
      if (key) {
        const idxMatch = /tsk_vp_(\d+)$/.exec(key);
        const rawIdx = idxMatch ? Number(idxMatch[1]) : 0;
        const visualIdx = Math.max(0, rawIdx - activeFilterOffset);
        const top = visualIdx * 110;
        return { top, bottom: top + 96, height: 96, left: 0, right: 360, width: 360, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

    try {
      const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
      const tasks = Array.from({ length: 10 }, (_, idx) => ({
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_cd_brain',
        brainLabel: 'Main',
        taskId: `tsk_vp_${idx}`,
        title: `Viewport task ${idx}`,
        status: idx < 6 ? 'working' : 'done',
        flags: [] as string[],
        round: 1,
        checklist: { total: 1, implemented: idx < 6 ? 0 : 1, audited: idx < 6 ? 0 : 1 },
        liveSummary: idx < 6 ? `HEAD 111122223333 Working tree clean; Active text ${idx}` : undefined,
        lastAudit: idx >= 6 ? {
          verb: 'PASS' as const,
          round: 1,
          counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
          blocking: ['P0'],
          blockingCount: 0,
          findingsCount: 0,
          summary: `Round 1 HEAD 111122223333 Working tree clean; Done text ${idx}`,
        } : undefined,
        createdAt: 100 + idx,
        updatedAt: 1000 - idx,
        isTerminal: idx >= 6,
        needsAttention: false,
      }));

      globalTaskModeStore.setState({
        loading: false,
        connected: true,
        connecting: false,
        servers: [{ id: 'srv-1', name: 'M3', online: true }],
        brains: [],
        tasks,
      });

      render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);

      // Viewport [0..320] fits cards 0 (0..96), 1 (110..206), 2 (220..316); cards 3..9 are off-screen
      await waitFor(() => {
        expect(summarizeTaskSummary).toHaveBeenCalledTimes(3);
      });
      expect(summarizeTaskSummary.mock.calls.map(([arg]) => (arg as { taskId: string }).taskId)).toEqual([
        'tsk_vp_0',
        'tsk_vp_1',
        'tsk_vp_2',
      ]);
      expect(observers.length).toBeGreaterThanOrEqual(1);
      const activeObs = observers[observers.length - 1]!;
      expect(activeObs.options?.threshold).toBe(0.01);
      expect(activeObs.options?.rootMargin).toBe('0px');

      // Off-screen cards keep cleaned Layer-1 fallback synchronously and never call native AI
      for (let i = 3; i < 6; i += 1) {
        expect(
          document.querySelector(`[data-testid="task-mode-card-tsk_vp_${i}"] .global-task-live-summary`)?.textContent,
        ).toBe(`Active text ${i}`);
      }
      for (let i = 6; i < 10; i += 1) {
        expect(
          document.querySelector(`[data-testid="task-mode-audit-strip-tsk_vp_${i}"] .global-task-audit-strip-summary`)?.textContent,
        ).toBe(`Done text ${i}`);
      }
      await waitFor(() => {
        expect(screen.getByTestId('task-mode-live-overview').textContent).toBe(
          'Visible overview: tsk_vp_0,tsk_vp_1,tsk_vp_2',
        );
        expect(
          document.querySelector('[data-testid="task-mode-card-tsk_vp_2"] .global-task-live-summary')?.textContent,
        ).toBe('AI viewport tsk_vp_2');
      });

      // Simulate scrolling card 3 into view and card 0 out of view via IntersectionObserver
      const card0El = document.querySelector('[data-testid="task-mode-card-tsk_vp_0"]')!;
      const card3El = document.querySelector('[data-testid="task-mode-card-tsk_vp_3"]')!;
      await act(async () => {
        activeObs.callback(
          [
            { target: card0El, isIntersecting: false, intersectionRatio: 0 } as unknown as IntersectionObserverEntry,
            { target: card3El, isIntersecting: true, intersectionRatio: 0.8 } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });

      await waitFor(() => {
        expect(
          document.querySelector('[data-testid="task-mode-card-tsk_vp_3"] .global-task-live-summary')?.textContent,
        ).toBe('AI viewport tsk_vp_3');
      });
      expect(summarizeTaskSummary).toHaveBeenCalledTimes(4);
      expect((summarizeTaskSummary.mock.calls[3]?.[0] as { taskId: string }).taskId).toBe('tsk_vp_3');

      // Switch filter to 'done': only first-screen finished cards (6, 7, 8) get summarized; card 9 stays off-screen
      activeFilterOffset = 6;
      const doneBtn = document.querySelector('[data-testid="task-mode-filter-done"]') as HTMLButtonElement;
      await act(async () => {
        doneBtn.click();
      });

      await waitFor(() => {
        expect(
          document.querySelector('[data-testid="task-mode-audit-strip-tsk_vp_6"] .global-task-audit-strip-summary')?.textContent,
        ).toBe('AI viewport tsk_vp_6');
        expect(
          document.querySelector('[data-testid="task-mode-audit-strip-tsk_vp_8"] .global-task-audit-strip-summary')?.textContent,
        ).toBe('AI viewport tsk_vp_8');
      });
      expect(summarizeTaskSummary.mock.calls.some(([arg]) => (arg as { taskId: string }).taskId === 'tsk_vp_9')).toBe(false);
      expect(
        document.querySelector('[data-testid="task-mode-audit-strip-tsk_vp_9"] .global-task-audit-strip-summary')?.textContent,
      ).toBe('Done text 9');
    } finally {
      rectSpy.mockRestore();
    }
  });

  it('prevents Brain cross-talk across shared tasks and runs visible card summaries strictly sequentially before liveOverview', async () => {
    const genericBrainText = 'HEAD abc123def456 Working tree clean — Deployed iPhone 16 Pro build and awaiting user tap test.';
    const callOrder: string[] = [];
    const activeInFlightCards = new Set<string>();
    let maxConcurrentCards = 0;
    const pendingTaskResolvers = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const summarizeTaskSummary = vi.fn(async (args: {
      taskId: string;
      title: string;
      rawText: string;
      status?: string;
      round?: number;
      locale?: string;
    }) => {
      callOrder.push(`card:${args.taskId}`);
      if (args.taskId.startsWith('brain:')) {
        return { summary: 'Cleanup merged to dev cleanly', summarized: true };
      }
      activeInFlightCards.add(args.taskId);
      maxConcurrentCards = Math.max(maxConcurrentCards, activeInFlightCards.size);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        pendingTaskResolvers.set(args.taskId, (v) => {
          activeInFlightCards.delete(args.taskId);
          resolve(v);
        });
      });
    });
    const receivedOverviewItems: Array<Array<{ taskId?: string; detail?: string; rawText?: string }>> = [];
    const summarizeLiveOverview = vi.fn(async ({ items }: { items: Array<{ taskId?: string; detail?: string; rawText?: string }> }) => {
      callOrder.push('liveOverview');
      receivedOverviewItems.push(items);
      return { summary: `Overview ready (${items.length} active)`, summarized: true };
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    const sharedTitles = [
      'Fix mobile sidebar flash',
      'Cleanup old edge process',
      'iOS voice capture fix',
    ];
    const sharedTasks = sharedTitles.map((title, idx) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_cd_brain',
      brainLabel: 'Main',
      taskId: `tsk_shared_${idx + 1}`,
      title,
      status: 'working',
      flags: [] as string[],
      round: idx + 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary: `Task ${idx + 1} live progress`,
      createdAt: 100 + idx,
      updatedAt: 500 - idx,
      isTerminal: false,
      needsAttention: false,
    }));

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
          eventId: 'evt-shared-1',
          ts: 500,
          text: genericBrainText,
        },
      },
      tasks: sharedTasks,
    });

    render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);

    // 1. Generic shared Brain reply must NOT appear on any of the 3 unrelated active cards,
    //    and ONLY card #1 (tsk_shared_1) starts first — card #2/#3 and liveOverview MUST NOT run concurrently!
    await waitFor(() => {
      expect(pendingTaskResolvers.has('tsk_shared_1')).toBe(true);
    });
    expect(pendingTaskResolvers.has('tsk_shared_2')).toBe(false);
    expect(pendingTaskResolvers.has('tsk_shared_3')).toBe(false);
    expect(summarizeLiveOverview).not.toHaveBeenCalled();
    expect(summarizeTaskSummary.mock.calls.some(([arg]) => (arg as { taskId: string }).taskId.startsWith('brain:'))).toBe(false);
    for (const n of [1, 2, 3]) {
      expect(document.querySelector(`[data-testid="task-mode-brain-preview-tsk_shared_${n}"]`)).toBeNull();
    }

    // 2. Completing card #1 updates card #1 UI immediately, starts ONLY card #2, and incrementally triggers liveOverview #1!
    await act(async () => {
      pendingTaskResolvers.get('tsk_shared_1')!({ summary: 'AI task 1', summarized: true });
    });
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="task-mode-card-tsk_shared_1"] .global-task-live-summary')?.textContent,
      ).toBe('AI task 1');
      expect(pendingTaskResolvers.has('tsk_shared_2')).toBe(true);
      expect(summarizeLiveOverview).toHaveBeenCalledTimes(1);
    });
    expect(pendingTaskResolvers.has('tsk_shared_3')).toBe(false);

    // 3. Completing card #2 updates card #2 UI and starts card #3 while incrementally refreshing liveOverview
    await act(async () => {
      pendingTaskResolvers.get('tsk_shared_2')!({ summary: 'AI task 2', summarized: true });
    });
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="task-mode-card-tsk_shared_2"] .global-task-live-summary')?.textContent,
      ).toBe('AI task 2');
      expect(pendingTaskResolvers.has('tsk_shared_3')).toBe(true);
    });

    // 4. Completing card #3 settles the final incremental liveOverview with all 3 summarized card texts
    await act(async () => {
      pendingTaskResolvers.get('tsk_shared_3')!({ summary: 'AI task 3', summarized: true });
    });
    await waitFor(() => {
      expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Overview ready (3 active)');
      expect(receivedOverviewItems.at(-1)?.map((i) => i.rawText)).toEqual([
        'AI task 1',
        'AI task 2',
        'AI task 3',
      ]);
    });

    expect(maxConcurrentCards).toBe(1);
    expect(callOrder.filter((entry) => entry.startsWith('card:'))).toEqual([
      'card:tsk_shared_1',
      'card:tsk_shared_2',
      'card:tsk_shared_3',
    ]);
    expect(callOrder[0]).toBe('card:tsk_shared_1');
    expect(receivedOverviewItems.at(-1)?.map((i) => ({ id: i.taskId, detail: i.detail, rawText: i.rawText }))).toEqual([
      { id: 'tsk_shared_1', detail: 'Task 1 live progress', rawText: 'AI task 1' },
      { id: 'tsk_shared_2', detail: 'Task 2 live progress', rawText: 'AI task 2' },
      { id: 'tsk_shared_3', detail: 'Task 3 live progress', rawText: 'AI task 3' },
    ]);

    // 5. Targeted Brain update matching task #2 attributes ONLY to card #2 (no cross-talk to #1 or #3)
    await act(async () => {
      globalTaskModeStore.setState({
        latestBrainTexts: {
          [brainKey('srv-1', 'deck_cd_brain')]: {
            serverId: 'srv-1',
            sessionName: 'deck_cd_brain',
            eventId: 'evt-targeted-2',
            ts: 600,
            text: '「Cleanup old edge process」merged to dev cleanly.',
          },
        },
      });
    });

    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="task-mode-brain-preview-tsk_shared_2"] .global-task-brain-preview-text')?.textContent,
      ).toBe('Cleanup merged to dev cleanly');
    });
    expect(document.querySelector('[data-testid="task-mode-brain-preview-tsk_shared_1"]')).toBeNull();
    expect(document.querySelector('[data-testid="task-mode-brain-preview-tsk_shared_3"]')).toBeNull();
  });

  it('never fires off-screen cards across async empty-to-loaded snapshot, cancels stale queued cards on fast scroll without cooldown, keeps banner outside body, and normalizes active task wire states', async () => {
    const { VALID_LIVE_ACTIVITY_STAGES } = await import('../../shared/live-activity.js');
    const pendingByTask = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const summarizeTaskSummary = vi.fn(async ({ taskId }: { taskId: string }) => {
      if (taskId.startsWith('tsk_scroll_')) {
        return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
          pendingByTask.set(taskId, resolve);
        });
      }
      return { summary: `AI:${taskId}`, summarized: true };
    });

    // Strict wire-contract mock matching native ProLiveActivityItem.parseArray (`running` | `waiting` + valid stage enum)
    const receivedOverviewItems: Array<Array<{ taskId?: string; state: string; stage?: string; isAbnormal?: boolean }>> = [];
    const summarizeLiveOverview = vi.fn(async ({ items }: { items: Array<{ taskId?: string; state: string; stage?: string; isAbnormal?: boolean }> }) => {
      const parsed = items.filter((item) => (
        (item.state === 'running' || item.state === 'waiting')
        && (!item.stage || VALID_LIVE_ACTIVITY_STAGES.has(item.stage as never))
      ));
      receivedOverviewItems.push(parsed);
      if (parsed.length === 0) {
        return { summary: '', summarized: false };
      }
      return { summary: `Wire valid (${parsed.length} items)`, summarized: true };
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    type Obs = { callback: IntersectionObserverCallback; disconnected: boolean };
    const observers: Obs[] = [];
    class MockIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '0px';
      readonly thresholds = [0.01];
      private readonly rec: Obs;
      constructor(cb: IntersectionObserverCallback) {
        this.rec = { callback: cb, disconnected: false };
        observers.push(this.rec);
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn(() => {
        this.rec.disconnected = true;
      });
      takeRecords = vi.fn(() => []);
    }
    vi.stubGlobal('IntersectionObserver', MockIO);

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('global-task-mode-body')) {
        return { top: 0, bottom: 320, height: 320, left: 0, right: 360, width: 360, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      const key = this.getAttribute('data-task-summary-key');
      if (key) {
        const m = /(\d+)$/.exec(key);
        const idx = m ? Number(m[1]) : 0;
        const top = idx * 110;
        return { top, bottom: top + 96, height: 96, left: 0, right: 360, width: 360, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

    try {
      const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
      // 1. Start completely empty -> mounts in unmeasured state, zero calls
      globalTaskModeStore.setState({
        loading: false,
        connected: true,
        connecting: false,
        servers: [{ id: 'srv-1', name: 'M3', online: true }],
        brains: [],
        tasks: [],
      });

      const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(summarizeTaskSummary).not.toHaveBeenCalled();

      // 2. Async snapshot arrives with 8 active tasks covering all TaskPair states (only 0..2 intersect 320px viewport)
      const statuses = ['working', 'rework', 'in_audit', 'awaiting_audit', 'blocked', 'needs_input', 'paused', 'working'];
      const asyncTasks = statuses.map((status, idx) => ({
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: `deck_brain_${idx}`,
        brainLabel: `B${idx}`,
        taskId: `tsk_scroll_${idx}`,
        title: `Async task ${idx}`,
        status,
        flags: status === 'blocked' ? ['blocked'] : status === 'needs_input' ? ['needs_input'] : [],
        round: 1,
        checklist: { total: 1, implemented: 0, audited: 0 },
        liveSummary: `Live ${idx}`,
        createdAt: 100 + idx,
        updatedAt: 900 - idx,
        isTerminal: false,
        needsAttention: status === 'blocked' || status === 'needs_input',
      }));

      await act(async () => {
        globalTaskModeStore.setState({ tasks: asyncTasks });
      });

      // Only first card (tsk_scroll_0) starts first under strict sequential ordering — cards 1..2 and overview have NOT started yet!
      await waitFor(() => {
        expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);
      });
      expect(summarizeTaskSummary.mock.calls.map(([a]) => (a as { taskId: string }).taskId)).toEqual([
        'tsk_scroll_0',
      ]);
      expect(summarizeLiveOverview).not.toHaveBeenCalled();

      // Overview slot MUST be mounted OUTSIDE .global-task-mode-body so banner height never shifts card geometry!
      const bodyEl = document.querySelector('.global-task-mode-body')!;
      const slotEl = screen.getByTestId('task-mode-live-overview-slot');
      expect(bodyEl.contains(slotEl)).toBe(false);

      // 3. Fast scroll BEFORE tsk_scroll_0 settles: move viewport to 3..7 (cancelling unstarted 1 & 2 cleanly!)
      const activeObserver = observers[observers.length - 1]!;
      const cardEl = (idx: number) => document.querySelector(`[data-testid="task-mode-card-tsk_scroll_${idx}"]`)!;
      await act(async () => {
        activeObserver.callback(
          [
            { target: cardEl(0), isIntersecting: false } as unknown as IntersectionObserverEntry,
            { target: cardEl(1), isIntersecting: false } as unknown as IntersectionObserverEntry,
            { target: cardEl(2), isIntersecting: false } as unknown as IntersectionObserverEntry,
            { target: cardEl(3), isIntersecting: true } as unknown as IntersectionObserverEntry,
            { target: cardEl(4), isIntersecting: true } as unknown as IntersectionObserverEntry,
            { target: cardEl(5), isIntersecting: true } as unknown as IntersectionObserverEntry,
            { target: cardEl(6), isIntersecting: true } as unknown as IntersectionObserverEntry,
            { target: cardEl(7), isIntersecting: true } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });

      // Release tsk_scroll_0: tsk_scroll_1 & tsk_scroll_2 MUST NEVER invoke summarizeTaskSummary because viewport moved to [3..7]!
      pendingByTask.get('tsk_scroll_0')!({ summary: 'AI 0', summarized: true });
      await waitFor(() => {
        expect(pendingByTask.has('tsk_scroll_3')).toBe(true);
      });
      expect(summarizeTaskSummary.mock.calls.some(([a]) => (a as { taskId: string }).taskId === 'tsk_scroll_1')).toBe(false);
      expect(summarizeTaskSummary.mock.calls.some(([a]) => (a as { taskId: string }).taskId === 'tsk_scroll_2')).toBe(false);
      expect(summarizeLiveOverview).not.toHaveBeenCalled();

      // Finish 3..7 strictly sequentially (one-by-one); liveOverview fires incrementally after 3 and updates with final normalized wire states after 7!
      for (const idx of [3, 4, 5, 6]) {
        await waitFor(() => expect(pendingByTask.has(`tsk_scroll_${idx}`)).toBe(true));
        expect(pendingByTask.has(`tsk_scroll_${idx + 1}`)).toBe(false);
        pendingByTask.get(`tsk_scroll_${idx}`)!({ summary: `AI ${idx}`, summarized: true });
      }
      await waitFor(() => expect(pendingByTask.has('tsk_scroll_7')).toBe(true));
      pendingByTask.get('tsk_scroll_7')!({ summary: 'AI 7', summarized: true });
      expect(summarizeTaskSummary.mock.calls.some(([a]) => (a as { taskId: string }).taskId === 'tsk_scroll_2')).toBe(false);

      await waitFor(() => {
        expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Wire valid (5 items)');
        expect(receivedOverviewItems.at(-1)?.map((i) => i.rawText)).toEqual(['AI 3', 'AI 4', 'AI 5', 'Paused', 'AI 7']);
      });
      const secondOverview = receivedOverviewItems[receivedOverviewItems.length - 1]!;
      // Internal blocked/needs_input task pairs stay running in Live Overview wire states (never count as user waiting).
      expect(secondOverview.map((i) => ({ id: i.taskId, state: i.state, stage: i.stage, detail: i.detail, rawText: i.rawText }))).toEqual([
        { id: 'tsk_scroll_3', state: 'running', stage: 'auditing', detail: 'Live 3', rawText: 'AI 3' },
        { id: 'tsk_scroll_4', state: 'running', stage: 'working', detail: 'Live 4', rawText: 'AI 4' },
        { id: 'tsk_scroll_5', state: 'running', stage: 'working', detail: 'Live 5', rawText: 'AI 5' },
        { id: 'tsk_scroll_6', state: 'waiting', stage: 'queued', detail: 'Paused', rawText: 'Paused' },
        { id: 'tsk_scroll_7', state: 'running', stage: 'working', detail: 'Live 7', rawText: 'AI 7' },
      ]);

      // 4. Scroll tsk_scroll_2 BACK into view -> no cooldown blocked it, so it summarizes immediately!
      await act(async () => {
        activeObserver.callback(
          [
            { target: cardEl(2), isIntersecting: true } as unknown as IntersectionObserverEntry,
            { target: cardEl(7), isIntersecting: false } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });
      await waitFor(() => expect(pendingByTask.has('tsk_scroll_2')).toBe(true));
      pendingByTask.get('tsk_scroll_2')!({ summary: 'AI 2 recovered', summarized: true });
      await waitFor(() => {
        expect(
          document.querySelector('[data-testid="task-mode-card-tsk_scroll_2"] .global-task-live-summary')?.textContent,
        ).toBe('AI 2 recovered');
      });

      // Switching away cleanly disconnects observers without stale writes
      view.unmount();
      expect(observers.every((o) => o.disconnected)).toBe(true);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it('aborts queued cards and queued overview on same-tick IO scroll before passive cleanup, and re-measures on delayed Pro unlock slot mount', async () => {
    const pendingByTask = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const summarizeTaskSummary = vi.fn(async ({ taskId }: { taskId: string }) => new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
      pendingByTask.set(taskId, resolve);
    }));
    const pendingOverviews: Array<{
      items: Array<{ taskId?: string; state: string; stage?: string }>;
      resolve: (v: { summary?: string; summarized?: boolean }) => void;
    }> = [];
    const summarizeLiveOverview = vi.fn(async ({ items }: { items: Array<{ taskId?: string; state: string; stage?: string }> }) => (
      new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        pendingOverviews.push({ items, resolve });
      })
    ));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: false, verified: true, isTrialEligible: true })),
        },
      },
    });

    type Obs = { callback: IntersectionObserverCallback; disconnected: boolean };
    const observers: Obs[] = [];
    class MockIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '0px';
      readonly thresholds = [0.01];
      private readonly rec: Obs;
      constructor(cb: IntersectionObserverCallback) {
        this.rec = { callback: cb, disconnected: false };
        observers.push(this.rec);
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn(() => {
        this.rec.disconnected = true;
      });
      takeRecords = vi.fn(() => []);
    }
    vi.stubGlobal('IntersectionObserver', MockIO);

    let mode: 'same-tick' | 'pro-slot' = 'same-tick';
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (mode === 'same-tick') {
        if (this.classList.contains('global-task-mode-body')) {
          return { top: 0, bottom: 320, height: 320, left: 0, right: 360, width: 360, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
        }
        const key = this.getAttribute('data-task-summary-key');
        if (key) {
          const m = /(\d+)$/.exec(key);
          const idx = m ? Number(m[1]) : 0;
          const top = idx * 110;
          return { top, bottom: top + 96, height: 96, left: 0, right: 360, width: 360, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
        }
        return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }

      // 'pro-slot': delayed Pro unlock mounts 58px overview slot above body, pushing edge card 2 from 300 -> 358 (>320)!
      const slotMounted = Boolean(document.querySelector('[data-testid="task-mode-live-overview-slot"]'));
      const shift = slotMounted ? 58 : 0;
      if (this.classList.contains('global-task-mode-body')) {
        return { top: shift, bottom: 320, height: 320 - shift, left: 0, right: 360, width: 360, x: 0, y: shift, toJSON: () => ({}) } as DOMRect;
      }
      const key = this.getAttribute('data-task-summary-key');
      if (key) {
        const m = /(\d+)$/.exec(key);
        const idx = m ? Number(m[1]) : 0;
        const baseTop = idx === 2 ? 300 : idx * 110;
        const top = baseTop + shift;
        return { top, bottom: top + 96, height: 96, left: 0, right: 360, width: 360, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

    try {
      const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
      const syncTasks = Array.from({ length: 6 }, (_, idx) => ({
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: `deck_sync_${idx}`,
        brainLabel: `S${idx}`,
        taskId: `tsk_sync_${idx}`,
        title: `Sync task ${idx}`,
        status: 'working',
        flags: [] as string[],
        round: 1,
        checklist: { total: 1, implemented: 0, audited: 0 },
        liveSummary: `Sync live ${idx}`,
        createdAt: 100 + idx,
        updatedAt: 900 - idx,
        isTerminal: false,
        needsAttention: false,
      }));
      globalTaskModeStore.setState({
        loading: false,
        connected: true,
        connecting: false,
        servers: [{ id: 'srv-1', name: 'M3', online: true }],
        brains: [],
        tasks: syncTasks,
      });

      const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
      await waitFor(() => {
        expect(pendingByTask.has('tsk_sync_0')).toBe(true);
      });
      expect(pendingByTask.has('tsk_sync_1')).toBe(false);
      expect(pendingOverviews).toHaveLength(0);

      // Same-tick multiple IO scrolls across subsets [1,2,3] -> [2,3,4] -> [3,4,5] while tsk_sync_0 is STILL unsettled.
      // Strict 1-slot serial pool keeps tsk_sync_1 and tsk_sync_2 queued without calling native summarizeTaskSummary!
      const obs1 = observers[observers.length - 1]!;
      const syncEl = (idx: number) => document.querySelector(`[data-testid="task-mode-card-tsk_sync_${idx}"]`)!;
      await act(async () => {
        obs1.callback(
          [
            { target: syncEl(0), isIntersecting: false } as unknown as IntersectionObserverEntry,
            { target: syncEl(3), isIntersecting: true } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });
      expect(pendingByTask.has('tsk_sync_1')).toBe(false);
      await act(async () => {
        obs1.callback(
          [
            { target: syncEl(1), isIntersecting: false } as unknown as IntersectionObserverEntry,
            { target: syncEl(4), isIntersecting: true } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });
      expect(pendingByTask.has('tsk_sync_2')).toBe(false);

      // Now trigger IO callback to [3, 4, 5] WITHOUT act() flush and resolve tsk_sync_0 in the SAME tick!
      obs1.callback(
        [
          { target: syncEl(2), isIntersecting: false } as unknown as IntersectionObserverEntry,
          { target: syncEl(5), isIntersecting: true } as unknown as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver,
      );
      pendingByTask.get('tsk_sync_0')!({ summary: 'AI 0', summarized: true });

      await waitFor(() => {
        expect(pendingByTask.has('tsk_sync_3')).toBe(true);
      });
      pendingByTask.get('tsk_sync_3')!({ summary: 'AI 3', summarized: true });
      await waitFor(() => expect(pendingByTask.has('tsk_sync_4')).toBe(true));
      pendingByTask.get('tsk_sync_4')!({ summary: 'AI 4', summarized: true });
      await waitFor(() => expect(pendingByTask.has('tsk_sync_5')).toBe(true));
      pendingByTask.get('tsk_sync_5')!({ summary: 'AI 5', summarized: true });

      // Stale skipped/cancelled tsk_sync_1 and tsk_sync_2 MUST NEVER have invoked summarizeTaskSummary!
      expect(summarizeTaskSummary.mock.calls.map(([a]) => (a as { taskId: string }).taskId)).not.toContain('tsk_sync_1');
      expect(summarizeTaskSummary.mock.calls.map(([a]) => (a as { taskId: string }).taskId)).not.toContain('tsk_sync_2');
      // Overview banner runs AFTER card 3..5 finish and settles on latest subset [3, 4, 5]
      await waitFor(() => expect(pendingOverviews).toHaveLength(1));
      const latestOv = pendingOverviews[0]!;
      expect(latestOv.items.map((i) => i.taskId)).toEqual(['tsk_sync_3', 'tsk_sync_4', 'tsk_sync_5']);
      await act(async () => {
        latestOv.resolve({ summary: 'Latest 3-5', summarized: true });
      });
      await waitFor(() => {
        expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Latest 3-5');
      });
      // Drain any dirty-coalesced follow-up overview triggered by AI 4 & AI 5 before Part B
      if (pendingOverviews.length > 1) {
        await act(async () => {
          pendingOverviews[pendingOverviews.length - 1]!.resolve({ summary: 'Latest 3-5 final', summarized: true });
        });
      }

      // Part B: delayed Pro unlock mounts overview slot, pushing edge card tsk_slot_2 out of viewport BEFORE IO callback
      mode = 'pro-slot';
      summarizeTaskSummary.mockClear();
      pendingByTask.clear();
      pendingOverviews.length = 0;

      const slotTasks = [0, 1, 2].map((idx) => ({
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: `deck_slot_${idx}`,
        brainLabel: `L${idx}`,
        taskId: `tsk_slot_${idx}`,
        title: `Slot task ${idx}`,
        status: 'working',
        flags: [] as string[],
        round: 1,
        checklist: { total: 1, implemented: 0, audited: 0 },
        liveSummary: `Slot live ${idx}`,
        createdAt: 100 + idx,
        updatedAt: 900 - idx,
        isTerminal: false,
        needsAttention: false,
      }));

      await act(async () => {
        globalTaskModeStore.setState({ tasks: slotTasks });
        view.rerender(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked={false} />);
      });
      expect(summarizeTaskSummary).not.toHaveBeenCalled();

      // Delayed Pro unlock -> mounts 58px overview slot -> must re-measure BEFORE firing summaries -> only tsk_slot_0 then tsk_slot_1 run!
      await act(async () => {
        view.rerender(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
      });
      await waitFor(() => {
        expect(pendingByTask.has('tsk_slot_0')).toBe(true);
      });
      expect(pendingByTask.has('tsk_slot_1')).toBe(false);
      expect(pendingOverviews).toHaveLength(0);

      pendingByTask.get('tsk_slot_0')!({ summary: 'Slot AI 0', summarized: true });
      await waitFor(() => {
        expect(pendingByTask.has('tsk_slot_1')).toBe(true);
        expect(pendingOverviews).toHaveLength(1);
      });
      pendingByTask.get('tsk_slot_1')!({ summary: 'Slot AI 1', summarized: true });
      await act(async () => {
        pendingOverviews[0]!.resolve({ summary: 'Slot overview', summarized: true });
      });

      await waitFor(() => expect(pendingOverviews.length).toBeGreaterThanOrEqual(1));
      expect(summarizeTaskSummary.mock.calls.map(([a]) => (a as { taskId: string }).taskId)).toEqual([
        'tsk_slot_0',
        'tsk_slot_1',
      ]);
      expect(pendingOverviews[0]!.items.map((i) => i.taskId)).toEqual(['tsk_slot_0', 'tsk_slot_1']);

      // Disconnected old observer callback must NOT overwrite current measurement or launch tsk_slot_2
      const slotEl2 = document.querySelector('[data-testid="task-mode-card-tsk_slot_2"]')!;
      obs1.callback([{ target: slotEl2, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
      await Promise.resolve();
      expect(summarizeTaskSummary.mock.calls.some(([a]) => (a as { taskId: string }).taskId === 'tsk_slot_2')).toBe(false);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it('shows icon-only Crown AI badges solely on genuinely AI-summarized surfaces and manages Task Mode Pro guide lifecycle', async () => {
    const openPaywall = vi.fn(async () => ({ unlocked: false }));
    const openSettings = vi.fn(async () => ({ opened: true }));
    const summarizeTaskSummary = vi.fn(async ({ rawText }: { rawText: string }) => {
      if (rawText.includes('Audit raw')) return { summary: 'Concise AI audit verdict', summarized: true };
      if (rawText.includes('Brain raw')) return { summary: 'Concise AI brain update', summarized: true };
      return { summarized: false };
    });
    const summarizeLiveOverview = vi.fn(async () => ({ summary: 'Concise live overview summary', summarized: true }));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          openPaywall,
          openSettings,
          summarizeTaskSummary,
          summarizeLiveOverview,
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
      latestBrainTexts: {
        [brainKey('srv-1', 'deck_cd_brain')]: {
          serverId: 'srv-1',
          sessionName: 'deck_cd_brain',
          text: 'Brain raw update text',
          eventId: 'evt-1',
          updatedAt: 500,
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
          taskId: 'tsk_crown_1',
          title: 'Crown task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Suppressed live note',
          lastAudit: {
            verb: 'REWORK',
            round: 1,
            counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 1,
            findingsCount: 1,
            summary: 'Audit raw finding details',
          },
          createdAt: 100,
          updatedAt: 900,
          isTerminal: false,
          needsAttention: true,
        },
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_crown_2_brain',
          brainLabel: 'Fallback',
          taskId: 'tsk_crown_2',
          title: 'Deterministic live task',
          status: 'blocked',
          flags: ['blocked'],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Fallback deterministic live note',
          createdAt: 100,
          updatedAt: 850,
          isTerminal: false,
          needsAttention: true,
        },
      ],
    });

    // 1. Locked Pro on native plugin -> non-blocking guide + header button, NO fake AI Crown badges
    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked={false} />);
    const headerProBtn = await screen.findByTestId('task-mode-pro-btn');
    expect(headerProBtn.className).toContain('is-pro-locked');
    expect(headerProBtn.querySelector('.pro-crown-glyph')).not.toBeNull();
    const guide = screen.getByTestId('task-mode-pro-guide');
    expect(guide).toBeTruthy();

    fireEvent.click(headerProBtn);
    await waitFor(() => expect(openPaywall).toHaveBeenCalledWith({ reason: 'task_mode_header' }));

    fireEvent.click(screen.getByTestId('task-mode-pro-guide-cta'));
    await waitFor(() => expect(openPaywall).toHaveBeenCalledWith({ reason: 'task_mode_overview' }));

    expect(screen.queryByTestId('task-mode-audit-ai-badge-tsk_crown_1')).toBeNull();
    expect(screen.queryByTestId('task-mode-live-ai-badge-tsk_crown_1')).toBeNull();
    expect(screen.queryByTestId('task-mode-live-ai-badge-tsk_crown_2')).toBeNull();
    expect(screen.queryByTestId('task-mode-brain-ai-badge-tsk_crown_1')).toBeNull();
    expect(screen.queryByTestId('task-mode-overview-ai-badge')).toBeNull();

    // Dismissing guide hides it cleanly
    fireEvent.click(screen.getByTestId('task-mode-pro-guide-dismiss'));
    expect(screen.queryByTestId('task-mode-pro-guide')).toBeNull();

    // 2. Unlock Pro -> AI audit, AI brain preview, AI overview show icon-only Crown badge; non-AI liveSummary shows NO Crown badge
    view.rerender(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
    await waitFor(() => {
      expect(screen.getByTestId('task-mode-audit-ai-badge-tsk_crown_1')).toBeTruthy();
      expect(screen.getByTestId('task-mode-brain-ai-badge-tsk_crown_1')).toBeTruthy();
      expect(screen.getByTestId('task-mode-overview-ai-badge')).toBeTruthy();
    });
    expect(screen.queryByTestId('task-mode-live-ai-badge-tsk_crown_1')).toBeNull();
    expect(screen.queryByTestId('task-mode-live-ai-badge-tsk_crown_2')).toBeNull();

    for (const id of [
      'task-mode-audit-ai-badge-tsk_crown_1',
      'task-mode-brain-ai-badge-tsk_crown_1',
      'task-mode-overview-ai-badge',
    ]) {
      const badge = screen.getByTestId(id);
      expect(badge.textContent).toBe('');
      expect(badge.querySelector('.pro-crown-glyph')).not.toBeNull();
    }
    const overviewEl = screen.getByTestId('task-mode-live-overview');
    expect(overviewEl.textContent).toBe('Concise live overview summary');
    expect(overviewEl.textContent).not.toContain('[');
    expect(overviewEl.textContent).not.toContain(']');
    expect(overviewEl.textContent).not.toContain('AI');
    expect(screen.getByTestId('task-mode-pro-btn').className).toContain('is-pro-unlocked');

    fireEvent.click(screen.getByTestId('task-mode-pro-btn'));
    await waitFor(() => expect(openSettings).toHaveBeenCalledTimes(1));

    // 3. Plain non-native browser -> header Pro upsell and teaser guide stay hidden
    vi.unstubAllGlobals();
    sessionStorage.clear();
    view.rerender(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked={false} />);
    expect(screen.queryByTestId('task-mode-pro-btn')).toBeNull();
    expect(screen.queryByTestId('task-mode-pro-guide')).toBeNull();
  });

  it('keeps existing live overview visible in place while refreshing, ignores superseded responses, and clears immediately on revoke or 0 active tasks', async () => {
    const overviewCalls: Array<{
      items: Array<{ taskId?: string; detail?: string }>;
      maxSummaryCharacters?: number;
      resolve: (v: { summary?: string; summarized?: boolean }) => void;
    }> = [];
    const summarizeTaskSummary = vi.fn(async ({ rawText }: { rawText: string }) => ({ summary: rawText, summarized: true }));
    const summarizeLiveOverview = vi.fn((args: { items: Array<{ taskId?: string; detail?: string }>; maxSummaryCharacters?: number }) => (
      new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        overviewCalls.push({ items: args.items, maxSummaryCharacters: args.maxSummaryCharacters, resolve });
      })
    ));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    const makeTask = (id: string, liveSummary: string, isTerminal = false) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_cd_brain',
      brainLabel: 'Main',
      taskId: id,
      title: `Task ${id}`,
      status: isTerminal ? 'done' : 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary,
      createdAt: 100,
      updatedAt: 500,
      isTerminal,
      needsAttention: false,
    });

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [makeTask('tsk_ov_1', 'Initial active work')],
    });

    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
    await waitFor(() => expect(overviewCalls).toHaveLength(1));
    expect(overviewCalls[0]!.maxSummaryCharacters).toBe(280);

    await act(async () => {
      overviewCalls[0]!.resolve({
        summary: 'Line 1: initial overview\nLine 2: active details\nLine 3: extra context',
        summarized: true,
      });
    });

    const banner1 = await screen.findByTestId('task-mode-live-overview');
    expect(banner1.textContent).toContain('Line 3: extra context');
    expect(banner1.getAttribute('data-refreshing')).toBeNull();

    // Update task below -> liveOverviewKey changes -> triggers call #2, MUST NOT blank existing banner while pending
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [makeTask('tsk_ov_1', 'Updated progress step 2')],
      });
    });
    await waitFor(() => expect(overviewCalls).toHaveLength(2));
    const bannerWhileRefreshing = screen.getByTestId('task-mode-live-overview');
    expect(bannerWhileRefreshing.textContent).toContain('Line 1: initial overview');
    expect(bannerWhileRefreshing.getAttribute('data-refreshing')).toBe('true');

    // Supersede call #2 before it settles with step 3: strict 1-slot serial pool blocks step 3 natively while #2 is unsettled
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [makeTask('tsk_ov_1', 'Updated progress step 3')],
      });
    });
    expect(overviewCalls).toHaveLength(2);

    // Late resolution of superseded call #2 must NOT overwrite initial banner or clear refreshing state
    await act(async () => {
      overviewCalls[1]!.resolve({ summary: 'Superseded step 2 overview', summarized: true });
    });
    expect(screen.getByTestId('task-mode-live-overview').textContent).toContain('Line 1: initial overview');
    expect(screen.getByTestId('task-mode-live-overview').getAttribute('data-refreshing')).toBe('true');

    // Only after #2 settles does step 3 launch call #3, swap cleanly in place, and clear data-refreshing
    await waitFor(() => expect(overviewCalls).toHaveLength(3));
    await act(async () => {
      overviewCalls[2]!.resolve({ summary: 'Step 3 multi-line overview\nLine 2\nLine 3\nLine 4', summarized: true });
    });
    await waitFor(() => {
      const updated = screen.getByTestId('task-mode-live-overview');
      expect(updated.textContent).toContain('Step 3 multi-line overview');
      expect(updated.getAttribute('data-refreshing')).toBeNull();
    });

    // Filtering/muting to 0 active tasks (only done tasks) clears overview immediately
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [makeTask('tsk_ov_1', 'All done', true)],
      });
    });
    expect(screen.queryByTestId('task-mode-live-overview')).toBeNull();

    // Restore active task -> cached or fresh overview -> revoke Pro -> disappears immediately without leaking
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [makeTask('tsk_ov_1', 'Updated progress step 3', false)],
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('task-mode-live-overview').textContent).toContain('Step 3 multi-line overview');
    });
    await act(async () => {
      view.rerender(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked={false} />);
    });
    expect(screen.queryByTestId('task-mode-live-overview')).toBeNull();
  });

  it('prevents self-induced banner height oscillation (8 vs 7 cards & zero-visible collapse) while updating on genuine task/scroll changes', async () => {
    const overviewCallSizes: number[] = [];
    const summarizeTaskSummary = vi.fn(async ({ rawText }: { rawText: string }) => ({ summary: rawText, summarized: true }));
    const summarizeLiveOverview = vi.fn(async ({ items }: { items: Array<{ taskId?: string; detail?: string }> }) => {
      overviewCallSizes.push(items.length);
      if (items[0]?.detail?.includes('phase-2')) {
        return { summary: 'Brief overview', summarized: true };
      }
      if (items.length >= 8) {
        return {
          summary: Array.from({ length: 12 }, (_, idx) => `L${idx + 1}: item`).join('\n'),
          summarized: true,
        };
      }
      return { summary: 'Brief overview', summarized: true };
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    type ObsRec = { callback: IntersectionObserverCallback; disconnected: boolean };
    const observers: ObsRec[] = [];
    class GeoIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '0px';
      readonly thresholds = [0.01];
      private readonly rec: ObsRec;
      constructor(cb: IntersectionObserverCallback) {
        this.rec = { callback: cb, disconnected: false };
        observers.push(this.rec);
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn(() => { this.rec.disconnected = true; });
      takeRecords = vi.fn(() => []);
    }
    vi.stubGlobal('IntersectionObserver', GeoIO);

    let scrollOffset = 0;
    const getSlotHeight = () => {
      const banner = document.querySelector('[data-testid="task-mode-live-overview"]');
      if (!banner) return 0;
      const lines = (banner.textContent ?? '').split('\n').length;
      return lines > 3 ? 180 : 36;
    };

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const slotHeight = getSlotHeight();
      if (this.getAttribute('data-testid') === 'task-mode-live-overview-slot') {
        return { top: 117, bottom: 117 + slotHeight, height: slotHeight, left: 0, right: 390, width: 390, x: 0, y: 117, toJSON: () => ({}) } as DOMRect;
      }
      if (this.classList.contains('global-task-mode-body')) {
        const bodyTop = 117 + slotHeight;
        return { top: bodyTop, bottom: 844, height: Math.max(0, 844 - bodyTop), left: 0, right: 390, width: 390, x: 0, y: bodyTop, toJSON: () => ({}) } as DOMRect;
      }
      const key = this.getAttribute('data-task-summary-key');
      if (key) {
        const m = /(\d+)$/.exec(key);
        const idx = m ? Number(m[1]) : 0;
        const bodyTop = 117 + slotHeight;
        const top = bodyTop + idx * 80 - scrollOffset;
        return { top, bottom: top + 72, height: 72, left: 0, right: 390, width: 390, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      }
      return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

    try {
      const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
      const makeTasks = (detailPrefix: string) => Array.from({ length: 10 }, (_, idx) => ({
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: `deck_osc_${idx}`,
        brainLabel: `O${idx}`,
        taskId: `tsk_osc_${idx}`,
        title: `Osc task ${idx}`,
        status: 'working',
        flags: [] as string[],
        round: 1,
        checklist: { total: 1, implemented: 0, audited: 0 },
        liveSummary: `${detailPrefix} ${idx}`,
        createdAt: 100 + idx,
        updatedAt: 900 - idx,
        isTerminal: false,
        needsAttention: false,
      }));

      globalTaskModeStore.setState({
        loading: false,
        connected: true,
        connecting: false,
        servers: [{ id: 'srv-1', name: 'M3', online: true }],
        brains: [],
        tasks: makeTasks('phase-1'),
      });

      render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
      await waitFor(() => {
        expect(screen.getByTestId('task-mode-live-overview').textContent).toContain('L12: item');
      });
      // Initial 8 visible cards (bodyTop=117, 117 + 7*80 = 677 < 844, 117 + 8*80 = 757 < 844? Wait: idx=0..7 => 8 cards, idx=8 at 757..829, idx=9 at 837..909 -> capped at MAX_NATIVE_PRO_ACTIVE_ITEMS=8)
      expect(overviewCallSizes).toEqual([8]);

      // Simulate browser IO firing after banner expanded to 180px (bodyTop=297 -> idx 7 at 297+560=857 > 844 leaves viewport!)
      const activeObs = observers[observers.length - 1]!;
      const card7 = document.querySelector('[data-testid="task-mode-card-tsk_osc_7"]')!;
      await act(async () => {
        activeObs.callback(
          [{ target: card7, isIntersecting: false } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });

      // Must NOT flip to 7-card 'Brief overview' or trigger any extra summarizeLiveOverview call!
      expect(screen.getByTestId('task-mode-live-overview').textContent).toContain('L12: item');
      expect(overviewCallSizes).toEqual([8]);

      // A genuine task content update below must resample actual DOM currently visible cards (7, since card 7 is outside bodyRect under 180px banner)
      // and handle the resulting reverse shrink (180 -> 36px) without bouncing back to 8!
      await act(async () => {
        globalTaskModeStore.setState({ tasks: makeTasks('phase-2') });
      });
      await waitFor(() => {
        expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Brief overview');
      });
      expect(overviewCallSizes).toEqual([8, 7]);

      // Reverse IO callback pulling card 7 back into view due to banner shrinking 180 -> 36px must also not re-trigger
      const latestObs = observers[observers.length - 1]!;
      await act(async () => {
        latestObs.callback(
          [{ target: card7, isIntersecting: true } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Brief overview');
      expect(overviewCallSizes).toEqual([8, 7]);

      // Zero-visible clear via genuine user scroll down past all cards must stay cleared when collapse IO runs
      const bodyEl = document.querySelector('.global-task-mode-body') as HTMLDivElement;
      scrollOffset = 2000;
      bodyEl.scrollTop = 2000;
      await act(async () => {
        fireEvent.scroll(bodyEl);
        latestObs.callback(
          Array.from({ length: 10 }, (_, idx) => ({
            target: document.querySelector(`[data-testid="task-mode-card-tsk_osc_${idx}"]`)!,
            isIntersecting: false,
          })) as unknown as IntersectionObserverEntry[],
          {} as IntersectionObserver,
        );
      });
      await waitFor(() => {
        expect(screen.queryByTestId('task-mode-live-overview')).toBeNull();
      });

      // Collapse (36 -> 0px) bringing a card into IO must NOT re-trigger overview without real scroll/external trigger
      await act(async () => {
        latestObs.callback(
          [{ target: card7, isIntersecting: true } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect(screen.queryByTestId('task-mode-live-overview')).toBeNull();
      expect(overviewCallSizes).toEqual([8, 7]);

      // Genuine user scroll back up updates overview cleanly (body is at 0px -> 8 cards fit at scroll=0)
      scrollOffset = 0;
      bodyEl.scrollTop = 0;
      await act(async () => {
        fireEvent.scroll(bodyEl);
      });
      await waitFor(() => {
        expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Brief overview');
      });
      expect(overviewCallSizes).toEqual([8, 7, 8]);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it('rejects a same-ID superseded overview response that resolves after commit C before passive effects flush', async () => {
    const resolvers: Array<{ detail: string; resolve: (v: { summary?: string; summarized?: boolean }) => void }> = [];
    const summarizeTaskSummary = vi.fn(async ({ rawText }: { rawText: string }) => ({ summary: rawText, summarized: true }));
    const summarizeLiveOverview = vi.fn((args: { items: Array<{ detail?: string }> }) => (
      new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        resolvers.push({ detail: args.items[0]?.detail ?? '', resolve });
      })
    ));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    const makeRow = (liveSummary: string) => [{
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_race',
      brainLabel: 'Main',
      taskId: 'tsk_race_1',
      title: 'Race task',
      status: 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary,
      createdAt: 100,
      updatedAt: 500,
      isTerminal: false,
      needsAttention: false,
    }];

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: makeRow('State A'),
    });

    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
    await waitFor(() => expect(resolvers).toHaveLength(1));
    await act(async () => {
      resolvers[0]!.resolve({ summary: 'Summary A', summarized: true });
    });
    expect((await screen.findByTestId('task-mode-live-overview')).textContent).toBe('Summary A');

    // Trigger B (same task ID, different liveSummary) and wait until B is in flight
    await act(async () => {
      globalTaskModeStore.setState({ tasks: makeRow('State B') });
    });
    await waitFor(() => expect(resolvers).toHaveLength(2));
    expect(resolvers[1]!.detail).toBe('State B');

    // Commit C synchronously AND resolve B in a microtask before passive useEffect of C runs!
    await act(async () => {
      globalTaskModeStore.setState({ tasks: makeRow('State C') });
      resolvers[1]!.resolve({ summary: 'Summary B (stale)', summarized: true });
      await Promise.resolve();
      expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Summary A');
    });

    // Summary B must NEVER have replaced Summary A; wait for C to launch and settle
    expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Summary A');
    await waitFor(() => expect(resolvers).toHaveLength(3));
    expect(resolvers[2]!.detail).toBe('State C');
    await act(async () => {
      resolvers[2]!.resolve({ summary: 'Summary C', summarized: true });
    });
    await waitFor(() => {
      expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Summary C');
    });
    view.unmount();
  });

  it('uses latestBrain fallback in liveOverviewItems only when a Brain has a single active overview task', async () => {
    const capturedCalls: Array<Array<{ taskId?: string; state: string; stage?: string; isAbnormal?: boolean; rawText?: string }>> = [];
    const summarizeTaskSummary = vi.fn(async ({ rawText }: { rawText: string }) => ({ summary: rawText, summarized: true }));
    const summarizeLiveOverview = vi.fn(async ({ items }: {
      items: Array<{ taskId?: string; state: string; stage?: string; isAbnormal?: boolean; rawText?: string }>;
    }) => {
      capturedCalls.push(items);
      return { summary: `Overview (${items.length})`, summarized: true };
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    const sharedBrainReply = '「加载页 IM.codes Logo 在 Pro 解锁时添加皇冠」已完成待合入';

    // 1. Multi-task Brain (2 active tasks sharing srv-1:deck_cd_brain) must NOT inject latestBrain into either task's rawText
    //    and awaiting_brain_decision stays running/working on Live Activity/Overview so it never triggers user waiting alerts.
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
          eventId: 'evt-multi-1',
          ts: 500,
          text: sharedBrainReply,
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
          taskId: 'tsk_multi_a',
          title: 'Task A with live summary',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Editing mobile sidebar styles',
          createdAt: 100,
          updatedAt: 500,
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
          taskId: 'tsk_multi_b',
          title: 'Task B awaiting merge',
          status: 'awaiting_brain_decision',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 1, audited: 1 },
          createdAt: 100,
          updatedAt: 400,
          isTerminal: false,
          needsAttention: true,
        },
      ],
    });

    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
    await waitFor(() => expect(capturedCalls).toHaveLength(1));

    const multiItems = capturedCalls[0]!;
    expect(multiItems.find((item) => item.taskId === 'tsk_multi_a')).toMatchObject({
      state: 'running',
      stage: 'working',
      isAbnormal: false,
      rawText: 'Editing mobile sidebar styles',
    });
    expect(multiItems.find((item) => item.taskId === 'tsk_multi_b')).toMatchObject({
      state: 'running',
      stage: 'working',
      isAbnormal: false,
      rawText: '',
    });

    // 2. When a finished sibling task remains in the shared Brain group, an unmatched Brain reply
    //    (e.g. discussing finished task A without repeating its exact title) MUST NOT jump onto active task B!
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'Main',
            taskId: 'tsk_multi_a',
            title: 'Task A with live summary',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 1 },
            createdAt: 100,
            updatedAt: 550,
            isTerminal: true,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'Main',
            taskId: 'tsk_multi_b',
            title: 'Task B awaiting merge',
            status: 'awaiting_brain_decision',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 1 },
            createdAt: 100,
            updatedAt: 400,
            isTerminal: false,
            needsAttention: true,
          },
        ],
      });
    });

    await waitFor(() => expect(capturedCalls).toHaveLength(2));
    expect(document.querySelector('[data-testid="task-mode-brain-preview-tsk_multi_b"]')).toBeNull();
    expect(summarizeTaskSummary.mock.calls.some(([arg]) => (arg as { taskId: string }).taskId.startsWith('brain:'))).toBe(false);
    expect(capturedCalls[1]!).toHaveLength(1);
    expect(capturedCalls[1]![0]).toMatchObject({
      taskId: 'tsk_multi_b',
      state: 'running',
      stage: 'working',
      isAbnormal: false,
      rawText: '',
    });

    // 3. Truly exclusive Brain (only 1 task total on srv-1:deck_cd_brain) retains latestBrain fallback
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'Main',
            taskId: 'tsk_single_only',
            title: 'Single active task',
            status: 'awaiting_brain_decision',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 1 },
            createdAt: 100,
            updatedAt: 600,
            isTerminal: false,
            needsAttention: true,
          },
        ],
      });
    });

    await waitFor(() => expect(capturedCalls).toHaveLength(3));
    expect(capturedCalls[2]![0]).toMatchObject({
      taskId: 'tsk_single_only',
      state: 'running',
      stage: 'working',
      isAbnormal: false,
      rawText: sharedBrainReply,
    });
    view.unmount();
  });

  it('blocks new native card or overview calls while an unsettled card hangs across filter switch, unmount/remount, or 8s UI timeout while keeping cache immediate', async () => {
    vi.useFakeTimers();
    const nativeCardPending = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const cardInvokeOrder: string[] = [];
    const overviewInvokeOrder: string[] = [];

    const summarizeTaskSummary = vi.fn(({ taskId }: { taskId: string }) => {
      cardInvokeOrder.push(taskId);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        nativeCardPending.set(taskId, resolve);
      });
    });
    const summarizeLiveOverview = vi.fn(async ({ items }: { items: Array<{ taskId?: string }> }) => {
      overviewInvokeOrder.push(items.map((i) => i.taskId ?? '').join(','));
      return { summary: `Overview (${items.map((i) => i.taskId).join(',')})`, summarized: true };
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { summarizeTaskSummaryViaNativePro } = await import('../src/pro-extension.js');
    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');

    // Pre-seed one cached card entry so we also verify cached reads stay synchronous while another native call hangs
    const preSeedPromise = summarizeTaskSummaryViaNativePro({
      taskId: 'tsk_cached_fast',
      title: 'Title tsk_cached_fast',
      rawText: 'Pre-cached fast snippet',
      status: 'blocked',
      round: 1,
      locale: 'en-US',
    });
    expect(nativeCardPending.has('tsk_cached_fast')).toBe(true);
    nativeCardPending.get('tsk_cached_fast')!({ summary: 'AI Cached Fast', summarized: true });
    await preSeedPromise;
    cardInvokeOrder.length = 0;
    nativeCardPending.clear();

    const makeTask = (taskId: string, status: string, updatedAt: number, liveSummary: string) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_${taskId}`,
      brainLabel: 'Main',
      taskId,
      title: `Title ${taskId}`,
      status,
      flags: status === 'blocked' ? ['blocked'] : [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary,
      createdAt: 100,
      updatedAt,
      isTerminal: false,
      needsAttention: status === 'blocked',
    });

    const allTasks = [
      makeTask('tsk_hang_a', 'working', 900, 'Slow hanging task A'),
      makeTask('tsk_cached_fast', 'blocked', 800, 'Pre-cached fast snippet'),
      makeTask('tsk_blk_b', 'blocked', 700, 'Blocked task B'),
    ];

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: allTasks,
    });

    // 1. Mount -> tsk_hang_a starts natively and hangs in card lane; tsk_cached_fast renders AI cache immediately,
    //    and liveOverview runs unstarved on independent liveOverviewScope!
    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
    await vi.advanceTimersByTimeAsync(10);
    expect(cardInvokeOrder).toEqual(['tsk_hang_a']);
    expect(
      document.querySelector('[data-testid="task-mode-card-tsk_cached_fast"] .global-task-live-summary')?.textContent,
    ).toBe('AI Cached Fast');
    expect(overviewInvokeOrder).toEqual(['tsk_hang_a,tsk_cached_fast,tsk_blk_b']);

    // 2. Advance past 8s UI timeout while tsk_hang_a is STILL unsettled natively:
    //    UI keeps Layer-1 fallback, and tsk_blk_b MUST NOT start natively behind hung tsk_hang_a!
    await vi.advanceTimersByTimeAsync(8_050);
    expect(cardInvokeOrder).toEqual(['tsk_hang_a']);

    // 3. Switch filter to 'attention' (shows [tsk_cached_fast, tsk_blk_b]) and unmount/remount while tsk_hang_a STILL hangs:
    //    tsk_blk_b queues behind tsk_hang_a without starting concurrently!
    fireEvent.click(document.querySelector('[data-testid="task-mode-filter-attention"]') as HTMLButtonElement);
    await vi.advanceTimersByTimeAsync(10);
    expect(cardInvokeOrder).toEqual(['tsk_hang_a']);

    view.unmount();
    const view2 = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
    fireEvent.click(document.querySelector('[data-testid="task-mode-filter-attention"]') as HTMLButtonElement);
    await vi.advanceTimersByTimeAsync(10);
    // Cached card still renders immediately on remount while tsk_hang_a holds the single card slot
    expect(
      document.querySelector('[data-testid="task-mode-card-tsk_cached_fast"] .global-task-live-summary')?.textContent,
    ).toBe('AI Cached Fast');
    expect(cardInvokeOrder).toEqual(['tsk_hang_a']);

    // 4. Now old tsk_hang_a finally settles natively -> latest visible queue (tsk_blk_b -> incremental overview) executes!
    nativeCardPending.get('tsk_hang_a')!({ summary: 'Late unused A', summarized: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(cardInvokeOrder).toEqual(['tsk_hang_a', 'tsk_blk_b']);

    nativeCardPending.get('tsk_blk_b')!({ summary: 'AI Blocked B', summarized: true });
    await vi.advanceTimersByTimeAsync(10);

    expect(
      document.querySelector('[data-testid="task-mode-card-tsk_blk_b"] .global-task-live-summary')?.textContent,
    ).toBe('AI Blocked B');
    expect(overviewInvokeOrder.at(-1)).toBe('tsk_cached_fast,tsk_blk_b');
    expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Overview (tsk_cached_fast,tsk_blk_b)');

    view2.unmount();
  });

  it('incrementally runs liveOverview as soon as 1st active card settles, runs card+overview in <=2 parallel lanes, and keeps terminal cards idle-only', async () => {
    const callOrder: string[] = [];
    const pendingCardResolvers = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const pendingOverviews: Array<(v: { summary?: string; summarized?: boolean }) => void> = [];

    const summarizeTaskSummary = vi.fn(({ taskId }: { taskId: string }) => {
      callOrder.push(`card:${taskId}`);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        pendingCardResolvers.set(taskId, resolve);
      });
    });
    const summarizeLiveOverview = vi.fn(() => {
      callOrder.push('liveOverview');
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        pendingOverviews.push(resolve);
      });
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    const makeActive = (taskId: string, updatedAt: number) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_${taskId}`,
      brainLabel: 'Main',
      taskId,
      title: `Active ${taskId}`,
      status: 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary: `Live progress ${taskId}`,
      createdAt: 100,
      updatedAt,
      isTerminal: false,
      needsAttention: false,
    });
    const makeTerminal = (taskId: string, status: 'done' | 'cancelled', updatedAt: number) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_${taskId}`,
      brainLabel: 'Main',
      taskId,
      title: `Terminal ${taskId}`,
      status,
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 1, audited: 1 },
      lastAudit: {
        verb: 'PASS' as const,
        round: 1,
        counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
        blocking: ['P0'],
        blockingCount: 0,
        findingsCount: 0,
        summary: `Terminal summary ${taskId}`,
      },
      createdAt: 100,
      updatedAt,
      isTerminal: true,
      needsAttention: false,
    });

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [
        makeActive('tsk_act_1', 900),
        makeActive('tsk_act_2', 800),
        makeTerminal('tsk_done_1', 'done', 700),
        makeTerminal('tsk_cancel_2', 'cancelled', 600),
      ],
    });

    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);

    // 1. Active card #1 runs first; liveOverview and terminal cards have NOT started yet
    await waitFor(() => expect(pendingCardResolvers.has('tsk_act_1')).toBe(true));
    expect(pendingCardResolvers.has('tsk_act_2')).toBe(false);
    expect(pendingCardResolvers.has('tsk_done_1')).toBe(false);
    expect(summarizeLiveOverview).not.toHaveBeenCalled();

    // 2. Completing card #1 immediately triggers BOTH card #2 AND incremental liveOverview #1 in parallel (<= 2 lanes), BEFORE terminal cards!
    await act(async () => {
      pendingCardResolvers.get('tsk_act_1')!({ summary: 'AI Active 1', summarized: true });
    });
    await waitFor(() => {
      expect(pendingCardResolvers.has('tsk_act_2')).toBe(true);
      expect(pendingOverviews).toHaveLength(1);
    });
    expect(pendingCardResolvers.has('tsk_done_1')).toBe(false);

    // 3. Completing card #2 while liveOverview #1 is still in flight keeps single-flight on overview (still length 1) and does NOT start terminal cards
    await act(async () => {
      pendingCardResolvers.get('tsk_act_2')!({ summary: 'AI Active 2', summarized: true });
    });
    expect(pendingOverviews).toHaveLength(1);
    expect(pendingCardResolvers.has('tsk_done_1')).toBe(false);

    // 4. Resolving liveOverview #1 immediately displays it and dirty-coalesces liveOverview #2 (terminal cards still blocked)
    await act(async () => {
      pendingOverviews[0]!({ summary: 'Incremental Overview 1', summarized: true });
    });
    await waitFor(() => {
      expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Incremental Overview 1');
      expect(pendingOverviews).toHaveLength(2);
    });
    expect(pendingCardResolvers.has('tsk_done_1')).toBe(false);

    // 5. Resolving liveOverview #2 updates banner smoothly, and ONLY now does idle Stage 3 start terminal cards
    await act(async () => {
      pendingOverviews[1]!({ summary: 'Active Overview Ready', summarized: true });
    });
    await waitFor(() => {
      expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Active Overview Ready');
      expect(pendingCardResolvers.has('tsk_done_1')).toBe(true);
    });
    expect(pendingCardResolvers.has('tsk_cancel_2')).toBe(false);

    await act(async () => {
      pendingCardResolvers.get('tsk_done_1')!({ summary: 'AI Done 1', summarized: true });
    });
    await waitFor(() => expect(pendingCardResolvers.has('tsk_cancel_2')).toBe(true));

    await act(async () => {
      pendingCardResolvers.get('tsk_cancel_2')!({ summary: 'AI Cancel 2', summarized: true });
    });
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="task-mode-audit-strip-tsk_cancel_2"] .global-task-audit-strip-summary')?.textContent,
      ).toBe('AI Cancel 2');
    });

    expect(callOrder.filter((c) => c.startsWith('card:'))).toEqual([
      'card:tsk_act_1',
      'card:tsk_act_2',
      'card:tsk_done_1',
      'card:tsk_cancel_2',
    ]);
    expect(callOrder.filter((c) => c === 'liveOverview')).toHaveLength(2);
    expect(callOrder.indexOf('liveOverview')).toBeGreaterThan(callOrder.indexOf('card:tsk_act_1'));
    expect(callOrder.lastIndexOf('liveOverview')).toBeLessThan(callOrder.indexOf('card:tsk_done_1'));
    view.unmount();
  });

  it('summarizes terminal tasks directly when idle with zero active tasks', async () => {
    const callOrder: string[] = [];
    const summarizeTaskSummary = vi.fn(async ({ taskId }: { taskId: string }) => {
      callOrder.push(taskId);
      return { summary: `AI Idle ${taskId}`, summarized: true };
    });
    const summarizeLiveOverview = vi.fn(async () => ({ summary: 'Should not run', summarized: true }));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    const makeTerminal = (taskId: string, status: 'done' | 'cancelled', updatedAt: number) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_${taskId}`,
      brainLabel: 'Main',
      taskId,
      title: `Terminal ${taskId}`,
      status,
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 1, audited: 1 },
      lastAudit: {
        verb: 'PASS' as const,
        round: 1,
        counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
        blocking: ['P0'],
        blockingCount: 0,
        findingsCount: 0,
        summary: `Terminal summary ${taskId}`,
      },
      createdAt: 100,
      updatedAt,
      isTerminal: true,
      needsAttention: false,
    });

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [
        makeTerminal('tsk_idle_done', 'done', 900),
        makeTerminal('tsk_idle_cancel', 'cancelled', 800),
      ],
    });

    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="task-mode-audit-strip-tsk_idle_done"] .global-task-audit-strip-summary')?.textContent,
      ).toBe('AI Idle tsk_idle_done');
      expect(
        document.querySelector('[data-testid="task-mode-audit-strip-tsk_idle_cancel"] .global-task-audit-strip-summary')?.textContent,
      ).toBe('AI Idle tsk_idle_cancel');
    });
    expect(callOrder).toEqual(['tsk_idle_done', 'tsk_idle_cancel']);
    expect(summarizeLiveOverview).not.toHaveBeenCalled();
    view.unmount();
  });

  it('preempts Stage 3 terminal summaries immediately when an active task updates, processes active + liveOverview first, and resumes remaining terminal tasks without cooldown', async () => {
    const callOrder: string[] = [];
    const cardQueueByTask = new Map<string, Array<(v: { summary?: string; summarized?: boolean }) => void>>();
    const overviewQueue: Array<(v: { summary?: string; summarized?: boolean }) => void> = [];

    const summarizeTaskSummary = vi.fn(({ taskId, rawText }: { taskId: string; rawText: string }) => {
      callOrder.push(`card:${taskId}:${rawText}`);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        const list = cardQueueByTask.get(taskId) ?? [];
        list.push(resolve);
        cardQueueByTask.set(taskId, list);
      });
    });
    const summarizeLiveOverview = vi.fn(({ items }: { items: Array<{ detail?: string }> }) => {
      callOrder.push(`overview:${items[0]?.detail ?? ''}`);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        overviewQueue.push(resolve);
      });
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    const makeActive = (liveSummary: string) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_live',
      brainLabel: 'Main',
      taskId: 'tsk_live',
      title: 'Live Task',
      status: 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary,
      createdAt: 100,
      updatedAt: 900,
      isTerminal: false,
      needsAttention: false,
    });
    const makeDone = (taskId: string, updatedAt: number) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_${taskId}`,
      brainLabel: 'Main',
      taskId,
      title: `Done ${taskId}`,
      status: 'done',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 1, audited: 1 },
      lastAudit: {
        verb: 'PASS' as const,
        round: 1,
        counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
        blocking: ['P0'],
        blockingCount: 0,
        findingsCount: 0,
        summary: `Summary ${taskId}`,
      },
      createdAt: 100,
      updatedAt,
      isTerminal: true,
      needsAttention: false,
    });

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [makeActive('Step 1'), makeDone('tsk_t1', 700), makeDone('tsk_t2', 600)],
    });

    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);

    // Stage 1 -> Stage 2 initial
    await waitFor(() => expect(cardQueueByTask.get('tsk_live')).toHaveLength(1));
    await act(async () => {
      cardQueueByTask.get('tsk_live')![0]!({ summary: 'AI Step 1', summarized: true });
    });
    await waitFor(() => expect(overviewQueue).toHaveLength(1));
    await act(async () => {
      overviewQueue[0]!({ summary: 'Overview Step 1', summarized: true });
    });

    // Stage 3 begins tsk_t1 (still pending in native)
    await waitFor(() => expect(cardQueueByTask.get('tsk_t1')).toHaveLength(1));
    expect(cardQueueByTask.has('tsk_t2')).toBe(false);

    // Preemption: active task updates to Step 2 while tsk_t1 is STILL pending (unresolved in native)!
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [makeActive('Step 2'), makeDone('tsk_t1', 700), makeDone('tsk_t2', 600)],
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // BEFORE tsk_t1 settles: subsequent Stage 3 items (tsk_t2) are already blocked/cancelled, AND 1-slot mutual exclusion is preserved (no concurrent tsk_live Step 2 overlap).
    expect(cardQueueByTask.has('tsk_t2')).toBe(false);
    expect(cardQueueByTask.get('tsk_live')).toHaveLength(1);
    expect(callOrder).toEqual([
      'card:tsk_live:Step 1',
      'overview:Step 1',
      'card:tsk_t1:Summary tsk_t1',
    ]);

    // Once the single in-flight tsk_t1 settles with non-summarized while aborted -> MUST NOT start tsk_t2 and MUST NOT trigger cooldown on tsk_t1;
    // instead updated active Step 2 takes the freed slot immediately!
    await act(async () => {
      cardQueueByTask.get('tsk_t1')![0]!({ summarized: false });
    });
    await waitFor(() => expect(cardQueueByTask.get('tsk_live')).toHaveLength(2));
    expect(cardQueueByTask.has('tsk_t2')).toBe(false);

    await act(async () => {
      cardQueueByTask.get('tsk_live')![1]!({ summary: 'AI Step 2', summarized: true });
    });
    await waitFor(() => expect(overviewQueue).toHaveLength(2));
    await act(async () => {
      overviewQueue[1]!({ summary: 'Overview Step 2', summarized: true });
    });

    // Once idle again, BOTH tsk_t1 (retried cleanly with no cooldown) and tsk_t2 complete!
    await waitFor(() => expect(cardQueueByTask.get('tsk_t1')).toHaveLength(2));
    await act(async () => {
      cardQueueByTask.get('tsk_t1')![1]!({ summary: 'AI Done t1', summarized: true });
    });
    await waitFor(() => expect(cardQueueByTask.get('tsk_t2')).toHaveLength(1));
    await act(async () => {
      cardQueueByTask.get('tsk_t2')![0]!({ summary: 'AI Done t2', summarized: true });
    });

    await waitFor(() => {
      expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Overview Step 2');
      expect(
        document.querySelector('[data-testid="task-mode-audit-strip-tsk_t1"] .global-task-audit-strip-summary')?.textContent,
      ).toBe('AI Done t1');
      expect(
        document.querySelector('[data-testid="task-mode-audit-strip-tsk_t2"] .global-task-audit-strip-summary')?.textContent,
      ).toBe('AI Done t2');
    });

    expect(callOrder).toEqual([
      'card:tsk_live:Step 1',
      'overview:Step 1',
      'card:tsk_t1:Summary tsk_t1',
      'card:tsk_live:Step 2',
      'overview:Step 2',
      'card:tsk_t1:Summary tsk_t1',
      'card:tsk_t2:Summary tsk_t2',
    ]);
    view.unmount();
  });

  it('automatically resumes updated active card, liveOverview, and remaining terminal cards without extra updates when in-flight low call settles after >8s', async () => {
    vi.useFakeTimers();
    const callOrder: string[] = [];
    const cardQueueByTask = new Map<string, Array<(v: { summary?: string; summarized?: boolean }) => void>>();
    const overviewQueue: Array<(v: { summary?: string; summarized?: boolean }) => void> = [];

    const summarizeTaskSummary = vi.fn(({ taskId, rawText }: { taskId: string; rawText: string }) => {
      callOrder.push(`card:${taskId}:${rawText}`);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        const list = cardQueueByTask.get(taskId) ?? [];
        list.push(resolve);
        cardQueueByTask.set(taskId, list);
      });
    });
    const summarizeLiveOverview = vi.fn(({ items }: { items: Array<{ detail?: string }> }) => {
      callOrder.push(`overview:${items[0]?.detail ?? ''}`);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        overviewQueue.push(resolve);
      });
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    const makeActive = (liveSummary: string) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_live',
      brainLabel: 'Main',
      taskId: 'tsk_live',
      title: 'Live Task',
      status: 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary,
      createdAt: 100,
      updatedAt: 900,
      isTerminal: false,
      needsAttention: false,
    });
    const makeDone = (taskId: string, updatedAt: number) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_${taskId}`,
      brainLabel: 'Main',
      taskId,
      title: `Done ${taskId}`,
      status: 'done',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 1, audited: 1 },
      lastAudit: {
        verb: 'PASS' as const,
        round: 1,
        counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
        blocking: ['P0'],
        blockingCount: 0,
        findingsCount: 0,
        summary: `Summary ${taskId}`,
      },
      createdAt: 100,
      updatedAt,
      isTerminal: true,
      needsAttention: false,
    });

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [makeActive('Step 1'), makeDone('tsk_t1', 700), makeDone('tsk_t2', 600)],
    });

    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
    await vi.advanceTimersByTimeAsync(10);
    expect(cardQueueByTask.get('tsk_live')).toHaveLength(1);

    cardQueueByTask.get('tsk_live')![0]!({ summary: 'AI Step 1', summarized: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(overviewQueue).toHaveLength(1);

    overviewQueue[0]!({ summary: 'Overview Step 1', summarized: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(cardQueueByTask.get('tsk_t1')).toHaveLength(1);

    // Trigger active update once while tsk_t1 is in flight, with NO further updates afterwards.
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [makeActive('Step 2'), makeDone('tsk_t1', 700), makeDone('tsk_t2', 600)],
      });
    });

    // Advance past 8s UI/wait timeout while tsk_t1 STILL holds the native slot (total 10s > 8s):
    // single-slot mutual exclusion stays intact, tsk_t2 is blocked, and Step 2 remains queued.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cardQueueByTask.has('tsk_t2')).toBe(false);
    expect(cardQueueByTask.get('tsk_live')).toHaveLength(1);

    // When slow tsk_t1 finally settles after >8s with zero extra updates, Step 2 -> Live Overview -> tsk_t1 retry -> tsk_t2 execute in order!
    cardQueueByTask.get('tsk_t1')![0]!({ summarized: false });
    await vi.advanceTimersByTimeAsync(10);
    expect(cardQueueByTask.get('tsk_live')).toHaveLength(2);
    expect(cardQueueByTask.has('tsk_t2')).toBe(false);

    cardQueueByTask.get('tsk_live')![1]!({ summary: 'AI Step 2', summarized: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(overviewQueue).toHaveLength(2);

    overviewQueue[1]!({ summary: 'Overview Step 2', summarized: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Overview Step 2');
    expect(cardQueueByTask.get('tsk_t1')).toHaveLength(2);

    cardQueueByTask.get('tsk_t1')![1]!({ summary: 'AI Done t1', summarized: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(cardQueueByTask.get('tsk_t2')).toHaveLength(1);

    cardQueueByTask.get('tsk_t2')![0]!({ summary: 'AI Done t2', summarized: true });
    await vi.advanceTimersByTimeAsync(10);

    expect(
      document.querySelector('[data-testid="task-mode-audit-strip-tsk_t1"] .global-task-audit-strip-summary')?.textContent,
    ).toBe('AI Done t1');
    expect(
      document.querySelector('[data-testid="task-mode-audit-strip-tsk_t2"] .global-task-audit-strip-summary')?.textContent,
    ).toBe('AI Done t2');
    expect(callOrder).toEqual([
      'card:tsk_live:Step 1',
      'overview:Step 1',
      'card:tsk_t1:Summary tsk_t1',
      'card:tsk_live:Step 2',
      'overview:Step 2',
      'card:tsk_t1:Summary tsk_t1',
      'card:tsk_t2:Summary tsk_t2',
    ]);
    view.unmount();
  });

  it('passes stage=queued with upstream dependency detail to liveOverviewItems while summarizing active working cards with Crown badge', async () => {
    const overviewCalls: Array<Array<{
      taskId?: string;
      state: string;
      stage?: string;
      isAbnormal?: boolean;
      detail?: string;
      rawText?: string;
    }>> = [];
    const summarizeTaskSummary = vi.fn(async ({ taskId, rawText }: { taskId: string; rawText: string }) => ({
      summary: `AI:${taskId}:${rawText}`,
      summarized: true,
    }));
    const summarizeLiveOverview = vi.fn(async ({ items }: {
      items: Array<{ taskId?: string; state: string; stage?: string; isAbnormal?: boolean; detail?: string; rawText?: string }>;
    }) => {
      overviewCalls.push(items);
      return { summary: '1 working, 1 waiting on dependency', summarized: true };
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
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
      latestBrainTexts: {
        [brainKey('srv-1', 'deck_cd_brain')]: {
          serverId: 'srv-1',
          sessionName: 'deck_cd_brain',
          eventId: 'evt-brain-shared',
          ts: 900,
          text: 'Brain compiling on m3',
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
          taskId: 'tsk_working_live',
          title: 'Upstream auth fix',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 2, implemented: 1, audited: 0 },
          liveSummary: 'Updating fleet snapshot extractor',
          createdAt: 100,
          updatedAt: 900,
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
          taskId: 'tsk_dep_queued',
          title: 'Downstream deploy',
          status: 'queued',
          flags: [],
          round: 0,
          checklist: { total: 0, implemented: 0, audited: 0 },
          scheduling: {
            dependsOn: ['tsk_working_live'],
            dependencyTitles: { tsk_working_live: 'Upstream auth fix' },
          },
          createdAt: 200,
          updatedAt: 850,
          isTerminal: false,
          needsAttention: false,
        },
      ],
    });

    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
    await waitFor(() => expect(overviewCalls).toHaveLength(1));

    // Active working card displays Crown AI summary from liveSummary
    const workingCard = screen.getByTestId('task-mode-card-tsk_working_live');
    expect(workingCard.querySelector('[data-testid="task-mode-live-ai-badge-tsk_working_live"]')).not.toBeNull();
    expect(workingCard.textContent).toContain('AI:tsk_working_live:Updating fleet snapshot extractor');

    // Queued dependency card does NOT fabricate an active liveSummary strip
    const queuedCard = screen.getByTestId('task-mode-card-tsk_dep_queued');
    expect(queuedCard.querySelector('.global-task-live-summary')).toBeNull();

    // Live overview receives accurate stage='queued' + readable dependency detail
    expect(overviewCalls[0]).toEqual([
      expect.objectContaining({
        taskId: 'tsk_working_live',
        state: 'running',
        stage: 'working',
        isAbnormal: false,
        detail: 'Updating fleet snapshot extractor',
        rawText: 'AI:tsk_working_live:Updating fleet snapshot extractor',
      }),
      expect.objectContaining({
        taskId: 'tsk_dep_queued',
        state: 'waiting',
        stage: 'queued',
        isAbnormal: false,
        detail: 'Waiting for: Upstream auth fix',
        rawText: 'Waiting for: Upstream auth fix',
      }),
    ]);

    view.unmount();
  });

  it('keeps pause and dependency reasons in final liveOverview even when paused/queued tasks carry stale liveSummary or card AI summaries, and shows round-2 in_audit progress', async () => {
    const overviewCalls: Array<Array<{
      taskId?: string;
      state: string;
      stage?: string;
      isAbnormal?: boolean;
      detail?: string;
      rawText?: string;
    }>> = [];

    const summarizeTaskSummary = vi.fn(async ({ taskId, rawText }: { taskId: string; rawText: string }) => ({
      summary: `AI:${taskId}:${rawText}`,
      summarized: true,
    }));
    const summarizeLiveOverview = vi.fn(async ({ items }: {
      items: Array<{ taskId?: string; state: string; stage?: string; isAbnormal?: boolean; detail?: string; rawText?: string }>;
    }) => {
      overviewCalls.push(items);
      return { summary: 'Overview ok', summarized: true };
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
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
      latestBrainTexts: {},
      tasks: [
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'Main',
          taskId: 'tsk_reaudit_r2',
          title: 'Re-audit after rework',
          status: 'in_audit',
          flags: [],
          round: 2,
          checklist: { total: 2, implemented: 2, audited: 0 },
          liveSummary: 'Auditing round 2 repair delta',
          lastAudit: {
            verb: 'REWORK',
            round: 1,
            blocking: ['P0'],
            counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
            summary: 'Round 1 blocking issue',
          },
          createdAt: 100,
          updatedAt: 950,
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
          taskId: 'tsk_paused_stale',
          title: 'Paused compile job',
          status: 'paused',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Previous run compiling native binary',
          scheduling: { manual: true, note: 'Waiting on GPU maintenance window' },
          createdAt: 200,
          updatedAt: 900,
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
          taskId: 'tsk_queued_stale',
          title: 'Queued downstream',
          status: 'queued',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Stale historical step text',
          lastAudit: {
            verb: 'REWORK',
            round: 1,
            blocking: ['P0'],
            counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
            summary: 'Stale audit summary',
          },
          scheduling: {
            dependsOn: ['tsk_reaudit_r2'],
            dependencyTitles: { tsk_reaudit_r2: 'Re-audit after rework' },
          },
          createdAt: 300,
          updatedAt: 850,
          isTerminal: false,
          needsAttention: false,
        },
      ],
    });

    const view = render(<GlobalTaskModeView onExit={() => {}} onJumpToSession={() => {}} proUnlocked />);
    await waitFor(() => expect(overviewCalls.length).toBeGreaterThanOrEqual(1));

    // Round 2 in_audit card displays its round-2 liveSummary AI summary cleanly alongside round-1 audit strip.
    const r2Card = screen.getByTestId('task-mode-card-tsk_reaudit_r2');
    expect(r2Card.textContent).toContain('AI:tsk_reaudit_r2:Auditing round 2 repair delta');

    const latestOverview = overviewCalls[overviewCalls.length - 1]!;
    expect(latestOverview).toEqual([
      expect.objectContaining({
        taskId: 'tsk_reaudit_r2',
        stage: 'auditing',
        detail: 'Auditing round 2 repair delta',
        rawText: 'AI:tsk_reaudit_r2:Auditing round 2 repair delta',
      }),
      expect.objectContaining({
        taskId: 'tsk_paused_stale',
        state: 'waiting',
        stage: 'queued',
        detail: 'Paused · Waiting on GPU maintenance window',
        rawText: 'Paused · Waiting on GPU maintenance window',
      }),
      expect.objectContaining({
        taskId: 'tsk_queued_stale',
        state: 'waiting',
        stage: 'queued',
        detail: 'Waiting for: Re-audit after rework',
        rawText: 'Waiting for: Re-audit after rework',
      }),
    ]);

    view.unmount();
  });

  it('does not single-line clamp global-task or session-tree smart summaries in styles.css', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const css = readStylesheetWithImports(resolve(process.cwd().endsWith('/web') ? process.cwd() : resolve(process.cwd(), 'web'), 'src/styles.css'));

    expect(css).toMatch(/\.global-task-live-summary\s*\{[^}]*display:\s*block;[^}]*overflow:\s*visible;/s);
    expect(css).not.toMatch(/\.global-task-live-summary\s*\{[^}]*-webkit-line-clamp:\s*1;/s);

    expect(css).toMatch(/\.global-task-audit-strip-summary\s*\{[^}]*display:\s*block;[^}]*overflow:\s*visible;/s);
    expect(css).not.toMatch(/\.global-task-audit-strip-summary\s*\{[^}]*-webkit-line-clamp:\s*1;/s);

    expect(css).toMatch(/\.session-tree-summary-text\s*\{[^}]*-webkit-line-clamp:\s*2;[^}]*white-space:\s*normal;/s);
    expect(css).not.toMatch(/\.session-tree-summary-text\s*\{[^}]*white-space:\s*nowrap;/s);
  });

  it('never stacks liveSummary and brain preview on the same card and skips redundant 3B calls for suppressed slots', async () => {
    const summarizeTaskSummary = vi.fn(async () => ({
      summary: 'Concise AI summary',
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
    const { GlobalTaskModeView } = await import('../src/components/GlobalTaskModeView.js');
    const now = Date.now();
    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      latestBrainTexts: {
        'srv-1\u0000deck_reg_brain': {
          serverId: 'srv-1',
          serverName: 'M3',
          sessionName: 'deck_reg_brain',
          eventId: 'evt-reg',
          ts: now,
          text: 'Brain latest progress for regular task',
        },
        'srv-1\u0000deck_blk_brain': {
          serverId: 'srv-1',
          serverName: 'M3',
          sessionName: 'deck_blk_brain',
          eventId: 'evt-blk',
          ts: now - 10,
          text: 'Older brain message before block',
        },
      },
      tasks: [
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_reg_brain',
          brainLabel: 'Regular',
          taskId: 'tsk_reg_both',
          title: 'Regular task with audit, live, and brain',
          status: 'in_audit',
          flags: [],
          round: 4,
          checklist: { total: 2, implemented: 2, audited: 1 },
          liveSummary: 'Executor live progress for regular task',
          lastAudit: {
            verb: 'REWORK',
            round: 3,
            counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 1,
            findingsCount: 1,
            summary: 'Fix P0 regression in round 3',
          },
          createdAt: now - 10_000,
          updatedAt: now,
          isTerminal: false,
          needsAttention: false,
        },
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_blk_brain',
          brainLabel: 'Blocked',
          taskId: 'tsk_blk_both',
          title: 'Blocked task prioritizes liveSummary over brain preview',
          status: 'working',
          flags: ['blocked'],
          round: 2,
          checklist: { total: 2, implemented: 1, audited: 0 },
          liveSummary: 'Blocked waiting for SSH key on build host',
          createdAt: now - 10_000,
          updatedAt: now - 10,
          isTerminal: false,
          needsAttention: true,
        },
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_dup_brain',
          brainLabel: 'Dup',
          taskId: 'tsk_dup_audit',
          title: 'Task where liveSummary matches audit summary',
          status: 'working',
          flags: [],
          round: 2,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Concise AI summary',
          lastAudit: {
            verb: 'REWORK',
            round: 1,
            counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 1,
            findingsCount: 1,
            summary: 'Needs retry on empty queue',
          },
          createdAt: now - 10_000,
          updatedAt: now - 20,
          isTerminal: false,
          needsAttention: false,
        },
      ],
    });

    render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);

    await waitFor(() => {
      expect(summarizeTaskSummary).toHaveBeenCalled();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // 1. Regular task: audit strip + brain preview (with speak button), NO liveSummary stacked
    const regCard = screen.getByTestId('task-mode-card-tsk_reg_both');
    expect(regCard.querySelector('.global-task-audit-strip')).not.toBeNull();
    expect(regCard.querySelector('.global-task-brain-preview')).not.toBeNull();
    expect(regCard.querySelector('[data-testid="task-mode-speak-tsk_reg_both"]')).not.toBeNull();
    expect(regCard.querySelector('.global-task-live-summary')).toBeNull();

    // 2. Blocked task: liveSummary shown, NO brain preview stacked
    const blkCard = screen.getByTestId('task-mode-card-tsk_blk_both');
    expect(blkCard.querySelector('.global-task-live-summary')).not.toBeNull();
    expect(blkCard.querySelector('.global-task-brain-preview')).toBeNull();

    // 3. Task whose liveSummary equals rendered auditDisplay.text: liveSummary suppressed
    const dupCard = screen.getByTestId('task-mode-card-tsk_dup_audit');
    expect(dupCard.querySelector('.global-task-audit-strip')).not.toBeNull();
    await waitFor(() => {
      expect(dupCard.querySelector('.global-task-live-summary')).toBeNull();
    });

    // 4. Suppressed slots must NOT trigger 3B calls
    const rawTextsCalled = summarizeTaskSummary.mock.calls.map(([args]) => (args as { rawText: string }).rawText);
    expect(rawTextsCalled).not.toContain('Executor live progress for regular task');
    expect(rawTextsCalled).not.toContain('Older brain message before block');
  });

  it('recovers skipped card summaries and live overview when returning visible with no new task push', async () => {
    const summarizeTaskSummary = vi.fn(async (args: { taskId: string }) => ({
      summary: `AI:${args.taskId}`,
      summarized: true,
    }));
    const summarizeLiveOverview = vi.fn(async () => ({
      summary: 'Recovered foreground overview',
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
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
          brainSession: 'deck_vis_rec',
          brainLabel: 'Main',
          taskId: 'tsk_vis_rec',
          title: 'Visibility Recovery Card',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Waiting on visibility return without extra push',
          createdAt: 100,
          updatedAt: 500,
          isTerminal: false,
          needsAttention: false,
        },
      ],
    });

    const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    try {
      render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);
      await new Promise((r) => setTimeout(r, 50));
      expect(summarizeTaskSummary).not.toHaveBeenCalled();
      expect(summarizeLiveOverview).not.toHaveBeenCalled();

      // Switch back visible WITHOUT mutating globalTaskModeStore -> card summary and overview recover cleanly!
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => {
        expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);
        expect(summarizeLiveOverview).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Recovered foreground overview');
        expect(screen.getByText('AI:tsk_vis_rec')).toBeTruthy();
      });
    } finally {
      if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
      else Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    }
  });

  it('stops mutual pump recursion when card cache is populated and overview is uncached while hidden, then generates overview once on visible return', async () => {
    const summarizeTaskSummary = vi.fn(async (args: { taskId: string }) => ({
      summary: `AI-cached:${args.taskId}`,
      summarized: true,
    }));
    const summarizeLiveOverview = vi.fn(async () => ({
      summary: 'Overview built from cached card',
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const prewarmRes = await summarizeTaskSummaryViaNativePro({
      taskId: 'tsk_card_cached_only',
      title: 'Card Cached Task',
      rawText: 'Card summary already cached before mount',
      status: 'working',
      round: 1,
      locale: 'en-US',
    });
    expect(prewarmRes).toEqual({ summary: 'AI-cached:tsk_card_cached_only', summarized: true });
    summarizeTaskSummary.mockClear();
    summarizeLiveOverview.mockClear();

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
          brainSession: 'deck_vis_rec',
          brainLabel: 'Main',
          taskId: 'tsk_card_cached_only',
          title: 'Card Cached Task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Card summary already cached before mount',
          createdAt: 100,
          updatedAt: 500,
          isTerminal: false,
          needsAttention: false,
        },
      ],
    });

    const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    try {
      render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);
      await new Promise((r) => setTimeout(r, 50));
      expect(summarizeTaskSummary).not.toHaveBeenCalled();
      expect(summarizeLiveOverview).not.toHaveBeenCalled();

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => {
        expect(summarizeLiveOverview).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Overview built from cached card');
      });
      expect(summarizeTaskSummary).not.toHaveBeenCalled();
      expect(screen.getByText('AI-cached:tsk_card_cached_only')).toBeTruthy();
    } finally {
      if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
      else Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    }
  });
});
