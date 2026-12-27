import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyPcAppTaskBucket as SHARED_CLASSIFY_BUCKET,
  extractCleanMessagePreviewText as SHARED_EXTRACT_CLEAN,
  PC_APP_ACTIVE_TASK_STAGES as SHARED_STAGES,
  PC_APP_STATUS_ACTIVE_TASKS_MAX as SHARED_TASKS_MAX,
  PC_APP_STATUS_LABEL_MAX_CHARS as SHARED_LABEL_MAX,
  PC_APP_STATUS_SERVER_NAME_MAX_CHARS as SHARED_SERVER_MAX,
  PC_APP_STATUS_TITLE_MAX_CHARS as SHARED_TITLE_MAX,
  truncateUnicodeSafe,
} from '../../../shared/pc-voice-global.js';
import type { MenuItemOptionsLike } from '../src/menu.js';
import { createPcAppGlobalVoice } from '../src/global-voice.js';
import {
  buildMacosTrayPillsCanvasScript,
  createPcAppMacosMenuBarTicker,
  type MacosTrayLike,
} from '../src/macos-menu-bar-ticker.js';
import {
  clampWinStatusPillPosition,
  classifyPcAppTaskBucket,
  defaultWinStatusPillPosition,
  extractCleanMessagePreviewText,
  formatPcAppStatusSnapshot,
  graphemeDisplayWidth,
  measureDisplayWidth,
  normalizePcAppActiveTasks,
  normalizePcAppTaskCounts,
  PC_APP_ACTIVE_TASK_STAGES,
  PC_APP_STATUS_ACTIVE_TASKS_MAX,
  PC_APP_STATUS_LABEL_MAX_CHARS,
  PC_APP_STATUS_SERVER_NAME_MAX_CHARS,
  PC_APP_STATUS_TITLE_MAX_CHARS,
  PcAppStatusTickerStore,
  resolveNonOverlappingWinPillPosition,
  sanitizeTickerText,
  sliceByDisplayColumns,
  TickerScroller,
  type PcAppActiveTaskSummary,
} from '../src/status-ticker-core.js';
import {
  buildWinStatusPillDataUri,
  createPcAppWinStatusPill,
  WIN_STATUS_PILL_ACTION_ORIGIN,
  WIN_STATUS_PILL_HEIGHT,
  WIN_STATUS_PILL_WIDTH,
  type CreateWinStatusPillWindowOptions,
  type WinStatusPillWindowLike,
} from '../src/win-status-pill.js';
import {
  buildStatusPopoverDataUri,
  buildStatusPopoverPayload,
  computeStatusPopoverBounds,
  computeStatusPopoverHeight,
  createPcAppStatusPopover,
  STATUS_POPOVER_ACTION_ORIGIN,
  STATUS_POPOVER_MAX_HEIGHT,
  STATUS_POPOVER_WIDTH,
  type CreateStatusPopoverWindowOptions,
  type StatusPopoverWindowLike,
} from '../src/status-popover.js';
import { PC_APP_LOCALES, tPcApp } from '../src/i18n.js';

function makeTask(over: Partial<PcAppActiveTaskSummary> = {}): PcAppActiveTaskSummary {
  return {
    serverId: 'srv-1',
    serverName: 'k1-srv',
    brainLabel: 'Ag2',
    title: 'Fix CI regression',
    status: 'working',
    stage: 'working',
    round: 1,
    reworkCount: 0,
    checklistImplemented: 3,
    checklistAudited: 0,
    checklistTotal: 4,
    needsAttention: false,
    priority: 5,
    updatedAt: 1_000,
    ...over,
  };
}

describe('PC App status ticker core, macOS Tray ticker, and Windows status pill', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-status-ticker-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('matches shared/pc-voice-global.ts status ticker constants and helpers', () => {
    expect(PC_APP_ACTIVE_TASK_STAGES).toEqual(SHARED_STAGES);
    expect(PC_APP_STATUS_ACTIVE_TASKS_MAX).toBe(SHARED_TASKS_MAX);
    expect(PC_APP_STATUS_TITLE_MAX_CHARS).toBe(SHARED_TITLE_MAX);
    expect(PC_APP_STATUS_LABEL_MAX_CHARS).toBe(SHARED_LABEL_MAX);
    expect(PC_APP_STATUS_SERVER_NAME_MAX_CHARS).toBe(SHARED_SERVER_MAX);

    const sampleText = '#1:(/home/k1/.imcodes/uploads/a.png) 请看 [CloudDoc: 部署手册.md | id=cdoc_1] 和 [main.ts](file:///Users/k1/repo/src/main.ts) https://im.codes/docs';
    expect(extractCleanMessagePreviewText(sampleText)).toBe(SHARED_EXTRACT_CLEAN(sampleText));
    expect(classifyPcAppTaskBucket({ status: 'in_audit', needsAttention: true })).toBe(
      SHARED_CLASSIFY_BUCKET({ status: 'in_audit', needsAttention: true }),
    );
    expect(classifyPcAppTaskBucket({ status: 'awaiting_audit' })).toBe(
      SHARED_CLASSIFY_BUCKET({ status: 'awaiting_audit' }),
    );
  });

  it('normalizes activeTasks safely, filters terminal rows, strips raw tsk_ IDs, retains >200 cross-machine tasks without truncation, and sorts by priority', () => {
    const rawItems = [
      {
        serverId: 's-done',
        serverName: 'mini',
        brainLabel: 'Cx1',
        title: 'Already done',
        status: 'done',
        isTerminal: false,
      },
      {
        serverId: 's-cancel',
        serverName: 'mini',
        brainLabel: 'Cx1',
        title: 'Cancelled task',
        status: 'cancelled',
      },
      ...Array.from({ length: 22 }, (_, i) => ({
        serverId: `srv-${i}`,
        serverName: `node-${i}`,
        brainLabel: `Ag${i}`,
        title: `Task tsk_secret123 #${i}\nnext line`,
        status: i === 21 ? 'rework' : i === 20 ? 'blocked' : 'working',
        stage: i === 21 ? 'rework' : i === 20 ? 'blocked' : 'working',
        round: i === 21 ? 2 : 1,
        checklistImplemented: 2,
        checklistAudited: 1,
        checklistTotal: 5,
        updatedAt: 1_000 + i,
      })),
    ];

    const normalized = normalizePcAppActiveTasks({ activeTasks: rawItems });
    expect(normalized).toHaveLength(22);
    expect(normalized[0]?.stage).toBe('blocked');
    expect(normalized[1]?.stage).toBe('rework');
    expect(normalized.some((t) => t.title.includes('tsk_'))).toBe(false);
    expect(normalized.every((t) => !t.title.includes('\n'))).toBe(true);

    const over200 = normalizePcAppActiveTasks({
      activeTasks: Array.from({ length: 205 }, (_, i) => ({
        serverId: `s-${i % 10}`,
        serverName: `node-${i % 10}`,
        brainLabel: `B${i}`,
        title: `Job ${i}`,
        status: 'working',
        checklistImplemented: 1,
        checklistTotal: 3,
        updatedAt: i,
      })),
    });
    expect(over200).toHaveLength(205);
    const formatted205 = formatPcAppStatusSnapshot({ target: null, activeTasks: over200 }, 'en');
    expect(formatted205.badgeText).toBe('205');
    expect(formatted205.taskItems).toHaveLength(205);
    expect(formatted205.tickerText).toContain('Job 0');
  });

  it('prioritizes cross-machine active tasks and switches cleanly to fallback latest message only at 0 active tasks', () => {
    const target = {
      serverId: 'srv-1',
      serverName: 'k1-srv',
      sessionName: 'deck_proj_brain',
      label: 'Brain',
      isSub: false,
      state: 'running' as const,
      recentMessages: [
        { role: 'user' as const, text: 'Please check CI' },
        { role: 'assistant' as const, text: 'All 42 suites passed cleanly!' },
      ],
    };

    const twoTasks = formatPcAppStatusSnapshot(
      {
        target,
        activeTasks: [
          makeTask({
            serverId: 'srv-1',
            serverName: 'k1-srv',
            brainLabel: 'Ag2',
            title: '修复CI回归',
            stage: 'working',
            checklistImplemented: 3,
            checklistTotal: 4,
            priority: 5,
          }),
          makeTask({
            serverId: 'srv-2',
            serverName: 'mini',
            brainLabel: 'Cx1',
            title: '语音浮窗升级',
            status: 'in_audit',
            stage: 'in_audit',
            checklistImplemented: 5,
            checklistAudited: 4,
            checklistTotal: 5,
            priority: 4,
          }),
        ],
      },
      'zh-CN',
    );
    expect(twoTasks.mode).toBe('tasks');
    expect(twoTasks.badgeText).toBe('2');
    expect(twoTasks.tickerText).toContain('[2任务]');
    expect(twoTasks.tickerText).toContain('[k1-srv/Ag2] 修复CI回归·执行中 3/4');
    expect(twoTasks.tickerText).toContain('[mini/Cx1] 语音浮窗升级·审计中 4/5');
    expect(twoTasks.tickerText).not.toContain('All 42 suites passed');

    const zeroTasksWithMsg = formatPcAppStatusSnapshot({ target, activeTasks: [] }, 'zh-CN');
    expect(zeroTasksWithMsg.mode).toBe('message');
    expect(zeroTasksWithMsg.badgeText).toBe('');
    expect(zeroTasksWithMsg.tickerText).toContain('[k1-srv/Brain] 运行中');
    expect(zeroTasksWithMsg.tickerText).toContain('AI: All 42 suites passed cleanly!');

    const zeroTasksNoMsg = formatPcAppStatusSnapshot({ target: null, activeTasks: [] }, 'zh-CN');
    expect(zeroTasksNoMsg.mode).toBe('idle');
    expect(zeroTasksNoMsg.tickerText).toBe('IM.codes · 待命');
  });

  it('measures display columns accurately and scrolls CJK + Emoji ZWJ text without cleaving surrogate pairs', () => {
    const sample = '🚀[2任务] 修复中文👨‍👩‍👧边界测试 & <script>alert(1)</script> 完成';
    expect(measureDisplayWidth('ab中文')).toBe(6);

    const sliced = sliceByDisplayColumns(sample, 0, 12);
    expect(measureDisplayWidth(sliced)).toBeLessThanOrEqual(12);
    expect(() => encodeURIComponent(sliced)).not.toThrow();

    const scroller = new TickerScroller({ maxCols: 20, startPauseTicks: 1 });
    const shortRes = scroller.setText('IM.codes · Idle');
    expect(shortRes.overflowing).toBe(false);
    expect(scroller.tick().changed).toBe(false);

    const longRes = scroller.setText(sample);
    expect(longRes.overflowing).toBe(true);
    expect(measureDisplayWidth(longRes.frame)).toBeLessThanOrEqual(20);
    // Start pause tick 1 -> stays at 0
    expect(scroller.tick().changed).toBe(false);
    // Next ticks advance grapheme-by-grapheme cleanly without lone surrogates
    for (let i = 0; i < 30; i += 1) {
      const step = scroller.tick();
      expect(measureDisplayWidth(step.frame)).toBeLessThanOrEqual(20);
      expect(() => encodeURIComponent(step.frame)).not.toThrow();
    }
  });

  it('clamps Windows coordinates to workArea and persists state atomically while failing soft on errors', () => {
    const workArea = { x: 1920, y: 0, width: 1280, height: 720 };
    const defaultPos = defaultWinStatusPillPosition(WIN_STATUS_PILL_WIDTH, WIN_STATUS_PILL_HEIGHT, workArea);
    expect(defaultPos.y).toBe(12);
    expect(defaultPos.x).toBeGreaterThanOrEqual(workArea.x);
    expect(defaultPos.x + WIN_STATUS_PILL_WIDTH).toBeLessThanOrEqual(workArea.x + workArea.width);

    expect(clampWinStatusPillPosition(100, -50, WIN_STATUS_PILL_WIDTH, WIN_STATUS_PILL_HEIGHT, workArea)).toEqual({
      x: 1920,
      y: 0,
    });
    expect(clampWinStatusPillPosition(9999, 9999, WIN_STATUS_PILL_WIDTH, WIN_STATUS_PILL_HEIGHT, workArea)).toEqual({
      x: 1920 + 1280 - WIN_STATUS_PILL_WIDTH,
      y: 720 - WIN_STATUS_PILL_HEIGHT,
    });

    const store = new PcAppStatusTickerStore(tempDir);
    expect(store.load()).toBeNull();
    store.save({ enabled: false, winPosition: { x: 2100, y: 20 } });
    expect(store.load()).toEqual({ enabled: false, winPosition: { x: 2100, y: 20 } });

    writeFileSync(path.join(tempDir, 'status-ticker.json'), '{bad json', 'utf8');
    expect(store.load()).toBeNull();

    const readOnlyDir = path.join(tempDir, 'ro');
    const roStore = new PcAppStatusTickerStore(readOnlyDir);
    writeFileSync(path.join(tempDir, 'file-not-dir'), 'x', 'utf8');
    const badPathStore = new PcAppStatusTickerStore(path.join(tempDir, 'file-not-dir'));
    expect(() => badPathStore.save({ enabled: true })).not.toThrow();
    if (process.platform !== 'win32') {
      roStore.save({ enabled: true });
      chmodSync(readOnlyDir, 0o500);
      expect(() => roStore.save({ enabled: false })).not.toThrow();
      chmodSync(readOnlyDir, 0o700);
    }
  });

  it('drives macOS Tray 5-pill Retina PNG rendering, caching, renderSeq race protection, dropdown menu, numeric fallback, and clean disposal without timers', async () => {
    const titles: string[] = [];
    const tooltips: string[] = [];
    const images: unknown[] = [];
    const executedScripts: string[] = [];
    const builtTemplates: MenuItemOptionsLike[][] = [];
    const createdTrays: Array<MacosTrayLike & { destroyed: boolean }> = [];
    const focusSpy = vi.fn();
    const toggleSpy = vi.fn();

    let renderResolvers: Array<(val: unknown) => void> = [];
    let autoResolve = false;

    const store = new PcAppStatusTickerStore(tempDir);
    const ticker = createPcAppMacosMenuBarTicker({
      platform: 'darwin',
      store,
      iconPath: path.join(tempDir, 'missing-icon.png'),
      getLocale: () => 'zh-CN',
      executeInRenderer: async (code) => {
        executedScripts.push(code);
        if (autoResolve) {
          return `data:image/png;base64,img_${executedScripts.length}`;
        }
        return await new Promise((resolve) => {
          renderResolvers.push(resolve);
        });
      },
      nativeImageFromDataUrl: (dataUrl) => ({ kind: 'retina2x', dataUrl }),
      createTray: () => {
        const fake: MacosTrayLike & { destroyed: boolean } = {
          destroyed: false,
          setTitle: (title) => { titles.push(title); },
          setToolTip: (tip) => { tooltips.push(tip); },
          setContextMenu: () => {},
          setImage: (img) => { images.push(img); },
          isDestroyed: () => fake.destroyed,
          destroy: () => { fake.destroyed = true; },
        };
        createdTrays.push(fake);
        return fake;
      },
      buildContextMenu: (tpl) => {
        builtTemplates.push(tpl);
        return tpl;
      },
      onFocusMainWindow: focusSpy,
      onEnabledChanged: toggleSpy,
    });

    ticker.start();
    expect(createdTrays).toHaveLength(1);
    // Compact numeric fallback shown immediately before Retina PNG finishes
    expect(titles[titles.length - 1]).toBe('0 · 0 · 0 · 0 · 0');
    expect(executedScripts).toHaveLength(1);
    // CSP-safe Canvas2D Path2D script without inline SVG data URI or eval/innerHTML
    expect(executedScripts[0]).toContain('Path2D');
    expect(executedScripts[0]).not.toContain('data:image/svg+xml');
    expect(executedScripts[0]).not.toContain('innerHTML');

    // Race protection: newer snapshot arrives before first async render finishes -> stale render must be dropped
    ticker.setSnapshot({
      target: {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        sessionName: 'deck_a_brain',
        label: 'Ag2',
        isSub: false,
        state: 'idle',
        recentMessages: [
          { role: 'user', text: '#1:(/home/k1/.imcodes/uploads/a.png)' },
          { role: 'assistant', text: 'Done! 查看 [notes.md](file:///Users/k1/notes.md)' },
        ],
      },
      activeTasks: [
        makeTask({
          serverId: 'srv-1',
          serverName: 'k1-srv',
          brainLabel: 'Ag2',
          title: '修复CI回归任务',
          stage: 'working',
          checklistImplemented: 3,
          checklistTotal: 4,
        }),
        makeTask({
          serverId: 'srv-2',
          serverName: 'mini',
          brainLabel: 'Cx1',
          title: '语音浮窗联调',
          status: 'blocked',
          stage: 'blocked',
          needsAttention: true,
          round: 2,
          checklistImplemented: 2,
          checklistTotal: 3,
        }),
      ],
      taskCounts: { all: 53, attention: 1, working: 1, audit: 0, done: 51 },
    });
    expect(titles[titles.length - 1]).toBe('53 · 1 · 1 · 0 · 51');
    expect(executedScripts).toHaveLength(2);
    expect(executedScripts[1]).toContain('#fbbf24');

    // Dropdown shows active tasks AND cleaned recent messages (noise stripped)
    const latestMenu = builtTemplates[builtTemplates.length - 1]!;
    expect(latestMenu[0]?.label).toContain('活跃任务 (2)');
    expect(latestMenu[1]?.label).toContain('[k1-srv/Ag2] 修复CI回归任务');
    expect(latestMenu.some((m) => m.id?.startsWith('tray:recent:') && m.label?.includes('Done! 查看 notes.md'))).toBe(true);
    expect(latestMenu.some((m) => m.label?.includes('/home/k1'))).toBe(false);
    latestMenu[1]?.click?.();
    expect(focusSpy).toHaveBeenCalledTimes(1);

    const flushMicrotasks = async (): Promise<void> => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };

    // Resolve stale render #1 first -> ignored cleanly
    renderResolvers[0]!('data:image/png;base64,stale');
    await flushMicrotasks();
    expect(images).toHaveLength(0);

    // Resolve latest render #2 -> applied and clears numeric title
    renderResolvers[1]!('data:image/png;base64,fresh53');
    await flushMicrotasks();
    expect(images).toEqual([{ kind: 'retina2x', dataUrl: 'data:image/png;base64,fresh53' }]);
    expect(titles[titles.length - 1]).toBe('');

    // Same counts again -> cache hit, zero extra executeInRenderer calls
    const scriptsBeforeCacheHit = executedScripts.length;
    ticker.setSnapshot({
      target: {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        sessionName: 'deck_a_brain',
        label: 'Ag2',
        isSub: false,
        state: 'idle',
        recentMessages: [{ role: 'assistant', text: 'Done!' }],
      },
      activeTasks: [],
      taskCounts: { all: 53, attention: 1, working: 1, audit: 0, done: 51 },
    });
    expect(executedScripts).toHaveLength(scriptsBeforeCacheHit);
    expect(tooltips[tooltips.length - 1]).toContain('Done!');

    // Toggle off via dropdown menu -> destroys Tray & persists disabled
    const toggleItem = builtTemplates[builtTemplates.length - 1]!.find((m) => m.id === 'tray:toggle-ticker');
    toggleItem?.click?.();
    expect(ticker.isEnabled()).toBe(false);
    expect(createdTrays[0]?.destroyed).toBe(true);
    expect(store.load()?.enabled).toBe(false);
    expect(toggleSpy).toHaveBeenCalledWith(false);

    // Toggle back on (cache was cleared on disable so it re-renders cleanly)
    renderResolvers = [];
    autoResolve = true;
    ticker.setEnabled(true);
    expect(createdTrays).toHaveLength(2);
    await flushMicrotasks();
    expect(images).toHaveLength(2);

    ticker.setSnapshot({
      target: null,
      activeTasks: [],
      taskCounts: { all: 10, attention: 0, working: 2, audit: 1, done: 7 },
    });
    await flushMicrotasks();
    expect(images).toHaveLength(3);

    ticker.dispose();
    expect(createdTrays[1]?.destroyed).toBe(true);

    // Fallback when executeInRenderer returns null -> keeps compact numeric title, notifyMainWindowReady retries
    autoResolve = false;
    let shouldFailRender = true;
    const fallbackTitles: string[] = [];
    const fallbackImages: unknown[] = [];
    const fallbackTicker = createPcAppMacosMenuBarTicker({
      platform: 'darwin',
      store,
      getLocale: () => 'en',
      executeInRenderer: async () => (shouldFailRender ? null : 'data:image/png;base64,recovered'),
      nativeImageFromDataUrl: (dataUrl) => ({ dataUrl }),
      createTray: () => ({
        setTitle: (t) => fallbackTitles.push(t),
        setToolTip: () => {},
        setContextMenu: () => {},
        setImage: (img) => fallbackImages.push(img),
        isDestroyed: () => false,
        destroy: () => {},
      }),
      buildContextMenu: (tpl) => tpl,
      onFocusMainWindow: () => {},
    });
    fallbackTicker.start();
    fallbackTicker.setSnapshot({
      target: null,
      activeTasks: [],
      taskCounts: { all: 53, attention: 0, working: 2, audit: 0, done: 51 },
    });
    await flushMicrotasks();
    expect(fallbackTitles[fallbackTitles.length - 1]).toBe('53 · 0 · 2 · 0 · 51');
    expect(fallbackImages).toHaveLength(0);

    shouldFailRender = false;
    fallbackTicker.notifyMainWindowReady();
    await flushMicrotasks();
    expect(fallbackImages).toEqual([{ dataUrl: 'data:image/png;base64,recovered' }]);
    expect(fallbackTitles[fallbackTitles.length - 1]).toBe('');
    fallbackTicker.dispose();

    // Non-darwin platforms never allocate a Tray
    const winSide = createPcAppMacosMenuBarTicker({
      platform: 'win32',
      store,
      getLocale: () => 'en',
      createTray: () => { throw new Error('must not create Tray on win32'); },
      buildContextMenu: (tpl) => tpl,
      onFocusMainWindow: () => {},
    });
    winSide.start();
    winSide.dispose();
  });

  it('renders XSS-safe #2-styled 5-pill Windows status pill HTML and manages focus-free window, drag clamping, click-focus, and close toggle', async () => {
    const htmlDataUri = buildWinStatusPillDataUri(path.join(tempDir, 'missing.png'));
    const html = decodeURIComponent(htmlDataUri.replace('data:text/html;charset=utf-8,', ''));
    expect(html).toContain('textContent');
    expect(html).not.toContain('innerHTML');
    expect(html).not.toContain('stepScroll');
    expect(html).toContain('pills-group');
    expect(html).toContain('viewport.is-dense');
    expect(html).toContain('fitPillsToViewport');
    expect(html).toContain('pill-all');
    expect(html).toContain('pill-attention');
    expect(html).toContain('pill-working');
    expect(html).toContain('pill-audit');
    expect(html).toContain('pill-done');
    expect(html).toContain('#fbbf24');
    expect(html).toContain('#38bdf8');
    expect(html).toContain('#c084fc');
    expect(html).toContain('#34d399');

    let workArea = { x: 0, y: 0, width: 1280, height: 720 };
    const createdWindows: Array<{
      opts: CreateWinStatusPillWindowOptions;
      win: WinStatusPillWindowLike & {
        emitter: EventEmitter;
        wcEmitter: EventEmitter;
        scripts: string[];
        destroyed: boolean;
        showInactiveCount: number;
      };
    }> = [];
    const focusSpy = vi.fn();
    const toggleSpy = vi.fn();
    const store = new PcAppStatusTickerStore(tempDir);
    store.save({ enabled: true, winPosition: { x: 5000, y: 5000 } });

    const pill = createPcAppWinStatusPill({
      platform: 'win32',
      store,
      getLocale: () => 'en',
      getWorkArea: () => workArea,
      createWindow: (opts) => {
        const emitter = new EventEmitter();
        const wcEmitter = new EventEmitter();
        const scripts: string[] = [];
        let bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
        const fakeWin: WinStatusPillWindowLike & {
          emitter: EventEmitter;
          wcEmitter: EventEmitter;
          scripts: string[];
          destroyed: boolean;
          showInactiveCount: number;
        } = {
          emitter,
          wcEmitter,
          scripts,
          destroyed: false,
          showInactiveCount: 0,
          loadURL: () => {},
          showInactive: () => { fakeWin.showInactiveCount += 1; },
          hide: () => {},
          destroy: () => { fakeWin.destroyed = true; },
          isDestroyed: () => fakeWin.destroyed,
          on: (ev, fn) => { emitter.on(ev, fn); },
          getBounds: () => bounds,
          setBounds: (next) => { bounds = { ...next }; },
          setAlwaysOnTop: () => {},
          webContents: {
            isLoading: () => false,
            once: (ev, fn) => { wcEmitter.once(ev, fn); },
            on: (ev, fn) => { wcEmitter.on(ev, fn); },
            setWindowOpenHandler: () => {},
            executeJavaScript: async (code) => {
              scripts.push(code);
              return true;
            },
          },
        };
        createdWindows.push({ opts, win: fakeWin });
        return fakeWin;
      },
      onFocusMainWindow: focusSpy,
      onEnabledChanged: toggleSpy,
    });

    pill.start();
    expect(createdWindows).toHaveLength(1);
    const { opts, win } = createdWindows[0]!;
    expect(opts.focusable).toBe(false);
    expect(opts.alwaysOnTop).toBe(true);
    expect(opts.skipTaskbar).toBe(true);
    expect(opts.show).toBe(false);
    expect(opts.webPreferences).toEqual({ contextIsolation: true, nodeIntegration: false, sandbox: true });
    expect(win.showInactiveCount).toBe(1);
    // Out-of-bounds persisted coordinates clamped immediately on startup
    expect(opts.x).toBe(1280 - WIN_STATUS_PILL_WIDTH);
    expect(opts.y).toBe(720 - WIN_STATUS_PILL_HEIGHT);

    // Updating tasks pushes sanitized JSON payload with 5-pill counts without recreating window
    pill.setSnapshot({
      target: null,
      activeTasks: [
        makeTask({
          serverId: 'srv-1',
          serverName: 'k1-srv',
          brainLabel: 'Ag2',
          title: '<script>alert(1)</script> Fix pill',
          stage: 'passed',
          checklistImplemented: 4,
          checklistAudited: 4,
          checklistTotal: 4,
        }),
      ],
      taskCounts: { all: 53, attention: 0, working: 1, audit: 1, done: 51 },
    });
    expect(createdWindows).toHaveLength(1);
    const lastScript = win.scripts[win.scripts.length - 1]!;
    expect(lastScript).toContain('<script>alert(1)</script>'); // passed as JSON string arg to textContent/tooltip
    expect(lastScript).toContain('"counts":{"all":53,"attention":0,"working":1,"audit":1,"done":51}');

    // Click -> focus main window
    const focusNavEv = { preventDefault: vi.fn() };
    win.wcEmitter.emit('will-navigate', focusNavEv, `${WIN_STATUS_PILL_ACTION_ORIGIN}/focus`);
    expect(focusNavEv.preventDefault).toHaveBeenCalled();
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // Untrusted navigation -> blocked cleanly
    const evilNavEv = { preventDefault: vi.fn() };
    win.wcEmitter.emit('will-navigate', evilNavEv, 'https://evil.example/');
    expect(evilNavEv.preventDefault).toHaveBeenCalled();

    // Drag move-end -> clamps and persists coordinates
    const dragEv = { preventDefault: vi.fn() };
    win.wcEmitter.emit('will-navigate', dragEv, `${WIN_STATUS_PILL_ACTION_ORIGIN}/move-end?x=-20&y=40`);
    expect(win.getBounds?.()).toEqual({ x: 0, y: 40, width: WIN_STATUS_PILL_WIDTH, height: WIN_STATUS_PILL_HEIGHT });
    expect(store.load()?.winPosition).toEqual({ x: 0, y: 40 });

    // Monitor shrink / disconnect -> repositionForDisplayChange clamps bounds & persisted position
    workArea = { x: 100, y: 20, width: 800, height: 600 };
    pill.repositionForDisplayChange();
    expect(win.getBounds?.()).toEqual({ x: 100, y: 40, width: WIN_STATUS_PILL_WIDTH, height: WIN_STATUS_PILL_HEIGHT });

    // Close button -> disables pill, destroys window, persists disabled
    const closeEv = { preventDefault: vi.fn() };
    win.wcEmitter.emit('will-navigate', closeEv, `${WIN_STATUS_PILL_ACTION_ORIGIN}/close`);
    expect(pill.isEnabled()).toBe(false);
    expect(win.destroyed).toBe(true);
    expect(toggleSpy).toHaveBeenCalledWith(false);
    expect(store.load()?.enabled).toBe(false);

    // Non-win32 platforms never allocate a BrowserWindow
    const macPill = createPcAppWinStatusPill({
      platform: 'darwin',
      store,
      getLocale: () => 'en',
      getWorkArea: () => workArea,
      createWindow: () => { throw new Error('must not create pill window on darwin'); },
      onFocusMainWindow: () => {},
    });
    macPill.start();
    macPill.dispose();
  });

  it('truncates ZWJ emojis, skin tones, combining marks, flags, and keycaps on whole grapheme boundaries and measures column widths accurately', () => {
    expect(graphemeDisplayWidth('🇺🇸')).toBe(2);
    expect(graphemeDisplayWidth('1️⃣')).toBe(2);
    expect(graphemeDisplayWidth('👩‍💻')).toBe(2);

    const zwjEdge = `${'x'.repeat(76)}👩‍💻`;
    const coreSanitized = sanitizeTickerText(zwjEdge, 80);
    expect(coreSanitized).toBe(`${'x'.repeat(76)}…`);
    expect(coreSanitized.includes('\u200d')).toBe(false);
    expect(truncateUnicodeSafe(zwjEdge, 80)).toBe('x'.repeat(76));
    expect(truncateUnicodeSafe(zwjEdge, 80, '…')).toBe(`${'x'.repeat(76)}…`);

    const skinEdge = `${'a'.repeat(18)}👍🏽`;
    expect(sanitizeTickerText(skinEdge, 21)).toBe(`${'a'.repeat(18)}…`);

    const flagEdge = `${'b'.repeat(18)}🇺🇸`;
    expect(sanitizeTickerText(flagEdge, 21)).toBe(`${'b'.repeat(18)}…`);

    const keycapEdge = `${'c'.repeat(18)}1️⃣`;
    expect(sanitizeTickerText(keycapEdge, 20)).toBe(`${'c'.repeat(18)}…`);

    const combiningEdge = `${'d'.repeat(18)}e\u0301`;
    expect(sanitizeTickerText(combiningEdge, 20)).toBe(combiningEdge);
    expect(sanitizeTickerText(combiningEdge, 19)).toBe(`${'d'.repeat(18)}…`);
    expect(sanitizeTickerText(combiningEdge, 19).includes('\u0301')).toBe(false);
  });

  it('exposes >15 long-titled tasks via clickable Tray submenu without dropping task 16+/21+ or stage/progress and runs zero timers in all modes', () => {
    const builtTemplates: MenuItemOptionsLike[][] = [];
    const focusSpy = vi.fn();
    const store = new PcAppStatusTickerStore(tempDir);

    const tasks = Array.from({ length: 22 }, (_, i) =>
      makeTask({
        serverId: `srv-${i}`,
        serverName: `host-alpha-node-${i}`,
        brainLabel: `BrainLabel${i}`,
        title: `VeryLongTitleSegment_${i}_` + 'Z'.repeat(65),
        stage: 'working',
        checklistImplemented: 2,
        checklistTotal: 3,
        updatedAt: 10_000 - i,
      }),
    );

    const formatted = formatPcAppStatusSnapshot({ target: null, activeTasks: tasks }, 'zh-CN');
    expect(formatted.allowScroll).toBe(false);
    expect(formatted.tickerText).toContain('host-alpha-node-21');
    expect(formatted.taskItems).toHaveLength(22);
    expect(formatted.taskItems.every((item) => item.label.includes('执行中 (2/3)'))).toBe(true);
    expect(formatted.compactCountsText).toBe('22 · 0 · 22 · 0 · 0');

    const ticker = createPcAppMacosMenuBarTicker({
      platform: 'darwin',
      store,
      getLocale: () => 'zh-CN',
      createTray: () => ({
        setTitle: () => {},
        setToolTip: () => {},
        setContextMenu: () => {},
        isDestroyed: () => false,
        destroy: () => {},
      }),
      buildContextMenu: (tpl) => {
        builtTemplates.push(tpl);
        return tpl;
      },
      onFocusMainWindow: focusSpy,
    });

    ticker.start();
    // 22 tasks -> top 15 + clickable submenu for 16..22 preserving stage (2/3)
    ticker.setSnapshot({ target: null, activeTasks: tasks });
    const menu = builtTemplates[builtTemplates.length - 1]!;
    const overflowMenu = menu.find((m) => m.id === 'tray:tasks-overflow');
    expect(overflowMenu?.type).toBe('submenu');
    expect(overflowMenu?.submenu).toHaveLength(7);
    expect(overflowMenu?.submenu?.[6]?.label).toContain('host-alpha-node-21');
    expect(overflowMenu?.submenu?.[6]?.label).toContain('执行中 (2/3)');
    overflowMenu?.submenu?.[6]?.click?.();
    expect(focusSpy).toHaveBeenCalledTimes(1);

    ticker.dispose();
  });

  it('avoids Windows global voice overlay rect without overwriting saved pill coordinates and restores them when overlay hides', () => {
    const workArea = { x: 0, y: 0, width: 1280, height: 720 };
    const overlayRect = { x: 430, y: 632, width: 420, height: 72 };
    const avoided = resolveNonOverlappingWinPillPosition(
      { x: 460, y: 650 },
      WIN_STATUS_PILL_WIDTH,
      WIN_STATUS_PILL_HEIGHT,
      workArea,
      overlayRect,
    );
    expect(
      avoided.y + WIN_STATUS_PILL_HEIGHT <= overlayRect.y
      || avoided.y >= overlayRect.y + overlayRect.height,
    ).toBe(true);

    const store = new PcAppStatusTickerStore(tempDir);
    store.save({ enabled: true, winPosition: { x: 460, y: 650 } });

    const createdBoundsHistory: Array<{ x: number; y: number; width: number; height: number }> = [];
    const scripts: string[] = [];
    const winEmitter = new EventEmitter();
    let bounds = { x: 460, y: 650, width: WIN_STATUS_PILL_WIDTH, height: WIN_STATUS_PILL_HEIGHT };

    const pill = createPcAppWinStatusPill({
      platform: 'win32',
      store,
      getLocale: () => 'en',
      getWorkArea: () => workArea,
      createWindow: (opts) => {
        bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
        return {
          loadURL: () => {},
          showInactive: () => {},
          on: (ev, fn) => { winEmitter.on(ev, fn); },
          getBounds: () => bounds,
          setBounds: (next) => {
            bounds = { ...next };
            createdBoundsHistory.push(bounds);
            // Simulate Electron emitting synchronous 'moved' on setBounds
            winEmitter.emit('moved');
          },
          setAlwaysOnTop: () => {},
          webContents: {
            isLoading: () => false,
            once: () => {},
            on: () => {},
            setWindowOpenHandler: () => {},
            executeJavaScript: async (code) => {
              scripts.push(code);
              return true;
            },
          },
        };
      },
      onFocusMainWindow: () => {},
    });

    pill.start();
    // Voice overlay shows at bottom where user positioned the pill -> pill shifts clear without corrupting persisted coords
    pill.setAvoidRect(overlayRect);
    expect(bounds.y + WIN_STATUS_PILL_HEIGHT).toBeLessThanOrEqual(overlayRect.y);
    expect(store.load()?.winPosition).toEqual({ x: 460, y: 650 });

    // Voice overlay hides -> restores user's saved coordinates
    pill.setAvoidRect(null);
    expect(bounds).toEqual({ x: 460, y: 650, width: WIN_STATUS_PILL_WIDTH, height: WIN_STATUS_PILL_HEIGHT });

    // Static 5-pill counts update cleanly on every snapshot without marquee scrolling
    const idlePayload = scripts[scripts.length - 1]!;
    expect(idlePayload).toContain('"counts":{"all":0,"attention":0,"working":0,"audit":0,"done":0}');
    pill.setSnapshot({ target: null, activeTasks: [makeTask({ checklistImplemented: 1, checklistTotal: 4 })] });
    expect(scripts[scripts.length - 1]).toContain('"counts":{"all":1,"attention":0,"working":1,"audit":0,"done":0}');
    pill.setSnapshot({
      target: null,
      activeTasks: [makeTask({ checklistImplemented: 2, checklistTotal: 4 })],
      taskCounts: { all: 53, attention: 0, working: 2, audit: 0, done: 51 },
    });
    expect(scripts[scripts.length - 1]).toContain('"counts":{"all":53,"attention":0,"working":2,"audit":0,"done":51}');

    pill.dispose();
  });

  it('triggers Windows status pill avoidance on first voice overlay show, keeps avoidance on same-size updates, and restores saved position on hide & re-show', async () => {
    const workArea = { x: 0, y: 0, width: 1280, height: 720 };
    const store = new PcAppStatusTickerStore(tempDir);
    store.save({ enabled: true, winPosition: { x: 466, y: 630 } });

    let pillBounds = { x: 466, y: 630, width: WIN_STATUS_PILL_WIDTH, height: WIN_STATUS_PILL_HEIGHT };
    const overlayBoundsLog: Array<{ x: number; y: number; width: number; height: number }> = [];
    let overlayBounds = { x: 0, y: 0, width: 0, height: 0 };
    let voiceEventHandler: ((ev: { type: 'loading' | 'ready' | 'start' | 'end' } | { type: 'result'; text: string; isFinal: boolean }) => void) | undefined;

    const pill = createPcAppWinStatusPill({
      platform: 'win32',
      store,
      getLocale: () => 'en',
      getWorkArea: () => workArea,
      createWindow: (opts) => {
        pillBounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
        return {
          loadURL: () => {},
          showInactive: () => {},
          on: () => {},
          getBounds: () => pillBounds,
          setBounds: (next) => { pillBounds = { ...next }; },
          setAlwaysOnTop: () => {},
          webContents: {
            isLoading: () => false,
            once: () => {},
            on: () => {},
            setWindowOpenHandler: () => {},
            executeJavaScript: async () => true,
          },
        };
      },
      onFocusMainWindow: () => {},
    });
    pill.start();

    const voiceCtrl = createPcAppGlobalVoice({
      platform: 'win32',
      userDataDir: tempDir,
      getLocale: () => 'en',
      getMainWindow: () => ({
        isVisible: () => true,
        isMinimized: () => false,
        isFocused: () => true,
        focus: () => {},
        show: () => {},
        restore: () => {},
      }),
      getSpeechHelperPath: () => null,
      voice: {
        startListening: async (opts) => {
          voiceEventHandler = opts?.onEvent as typeof voiceEventHandler;
          return { ok: true, target: 'speech' };
        },
        stopListening: async () => {},
      },
      getOverlayWorkArea: () => workArea,
      createOverlayWindow: (opts) => {
        overlayBounds = { x: opts.x ?? 0, y: opts.y ?? 0, width: opts.width, height: opts.height };
        overlayBoundsLog.push({ ...overlayBounds });
        return {
          loadURL: () => {},
          showInactive: () => {},
          hide: () => {},
          destroy: () => {},
          setBounds: (next) => { overlayBounds = { ...next }; },
          setAlwaysOnTop: () => {},
          setIgnoreMouseEvents: () => {},
          webContents: {
            isLoading: () => false,
            once: () => {},
            setWindowOpenHandler: () => {},
            executeJavaScript: async () => true,
          },
        };
      },
      onWinOverlayBoundsChanged: (rect) => pill.setAvoidRect(rect),
    });

    // 1. First show triggers avoidance immediately BEFORE any resize
    await voiceCtrl.toggleDictation();
    expect(overlayBoundsLog).toHaveLength(1);
    const firstOverlay = overlayBoundsLog[0]!;
    expect(
      pillBounds.y + WIN_STATUS_PILL_HEIGHT <= firstOverlay.y
      || pillBounds.y >= firstOverlay.y + firstOverlay.height
      || pillBounds.x + WIN_STATUS_PILL_WIDTH <= firstOverlay.x
      || pillBounds.x >= firstOverlay.x + firstOverlay.width,
    ).toBe(true);

    // 2. Same-size interim updates keep non-overlapping position cleanly
    voiceEventHandler?.({ type: 'ready' });
    voiceEventHandler?.({ type: 'result', text: 'hi', isFinal: false });
    expect(pillBounds.y + WIN_STATUS_PILL_HEIGHT <= overlayBounds.y).toBe(true);

    // 3. End/hide restores saved coordinates
    voiceEventHandler?.({ type: 'end' });
    expect(pillBounds).toEqual({ x: 466, y: 630, width: WIN_STATUS_PILL_WIDTH, height: WIN_STATUS_PILL_HEIGHT });

    // 4. Second show (reusing hidden overlay window) triggers avoidance again on first frame
    await voiceCtrl.toggleDictation();
    expect(pillBounds.y + WIN_STATUS_PILL_HEIGHT <= overlayBounds.y).toBe(true);

    await voiceCtrl.dispose();
    pill.dispose();
  });

  it('paginates >200 cross-machine tasks cleanly in macOS Tray submenu and preserves exact counts until falling back to idle/message', () => {
    const builtTemplates: MenuItemOptionsLike[][] = [];
    const focusSpy = vi.fn();
    const store = new PcAppStatusTickerStore(tempDir);
    const ticker = createPcAppMacosMenuBarTicker({
      platform: 'darwin',
      store,
      getLocale: () => 'en',
      createTray: () => ({
        setTitle: () => {},
        setToolTip: () => {},
        setContextMenu: () => {},
        isDestroyed: () => false,
        destroy: () => {},
      }),
      buildContextMenu: (tpl) => {
        builtTemplates.push(tpl);
        return tpl;
      },
      onFocusMainWindow: focusSpy,
    });

    ticker.start();
    const tasks205 = Array.from({ length: 205 }, (_, i) =>
      makeTask({
        serverId: `srv-${i % 10}`,
        serverName: `srv-${i % 10}`,
        brainLabel: `B${i}`,
        title: `CrossJob #${i}`,
        stage: 'working',
        checklistImplemented: 1,
        checklistTotal: 2,
        updatedAt: 10_000 - i,
      }),
    );
    ticker.setSnapshot({ target: null, activeTasks: tasks205 });

    const menu = builtTemplates[builtTemplates.length - 1]!;
    expect(menu[0]?.label).toContain('205');
    const overflow = menu.find((m) => m.id === 'tray:tasks-overflow');
    expect(overflow?.type).toBe('submenu');
    const flattenClickableTasks = (items: MenuItemOptionsLike[]): MenuItemOptionsLike[] =>
      items.flatMap((it) => {
        if (it.id?.startsWith('tray:task:')) return [it];
        if (it.submenu) return flattenClickableTasks(it.submenu);
        return [];
      });
    const allClickable = flattenClickableTasks(menu);
    expect(allClickable).toHaveLength(205);
    allClickable[204]?.click?.();
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // Dropping back to 0 active tasks falls back cleanly
    ticker.setSnapshot({ target: null, activeTasks: [] });
    const idleMenu = builtTemplates[builtTemplates.length - 1]!;
    expect(idleMenu.some((m) => m.id === 'tray:empty')).toBe(true);
    ticker.dispose();
  });

  it('normalizes explicit taskCounts with backward-compatible fallback for older payloads and cleans preview paths/links/entities', () => {
    expect(normalizePcAppTaskCounts({
      taskCounts: { all: 53, attention: 0, working: 2, audit: 0, done: 51 },
      activeTasks: [],
    })).toEqual({ all: 53, attention: 0, working: 2, audit: 0, done: 51 });

    // Older Web payload omitting taskCounts falls back to classifying activeTasks cleanly
    expect(normalizePcAppTaskCounts({
      activeTasks: [
        makeTask({ stage: 'blocked', needsAttention: true }),
        makeTask({ stage: 'working', status: 'working' }),
        makeTask({ stage: 'in_audit', status: 'in_audit' }),
        makeTask({ stage: 'passed', status: 'passed' }),
      ],
    })).toEqual({ all: 4, attention: 1, working: 1, audit: 2, done: 0 });

    expect(extractCleanMessagePreviewText('#1:(/home/k1/.imcodes/uploads/shot (1).png)')).toBe('');
    expect(extractCleanMessagePreviewText('[/Users/k1/a.ts](file:///Users/k1/a.ts)')).toBe('');
    expect(extractCleanMessagePreviewText('查看 [CloudDoc: 部署手册.md | id=cdoc_123] 和 [RemoteDesktop: mini | id=node_9] 中的 /tmp/build.log 与 C:\\Users\\k1\\test.txt')).toBe(
      '查看 部署手册.md 和 mini 中的 与',
    );
    expect(extractCleanMessagePreviewText('> ### **已修复** `web/src/styles.css` 与 `apps/pc-app/src/main.ts` 问题，请查收 https://im.codes/run/1')).toBe(
      '已修复 与 问题，请查收',
    );

    const formattedClean = formatPcAppStatusSnapshot({
      target: {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        sessionName: 'deck_a_brain',
        label: 'Brain',
        isSub: false,
        state: 'idle',
        recentMessages: [
          { role: 'user', text: '旧的干净消息' },
          { role: 'user', text: '#1:(/home/k1/.imcodes/uploads/only.png)' },
          { role: 'assistant', text: '`/Users/k1/only/path.ts`' },
          { role: 'assistant', text: '完成 [report.md](file:///tmp/report.md) 汇总' },
        ],
      },
      activeTasks: [],
    }, 'en');
    expect(formattedClean.recentItems).toEqual([
      { role: 'user', text: '旧的干净消息' },
      { role: 'assistant', text: '完成 report.md 汇总' },
    ]);

    const canvasScript = buildMacosTrayPillsCanvasScript({ all: 53, attention: 0, working: 2, audit: 0, done: 51 });
    expect(canvasScript).toContain('"all":53');
    expect(canvasScript).toContain('#94a3b8');

    // Auditor P0-5 cleaner parity & legacy payload menu formatting counterexamples
    const cleanerCases: Array<[string, string]> = [
      ['~/secret', ''],
      ['/data/somefile', ''],
      ['C:\\Program Files\\My App\\app.exe', ''],
      ['请看：/home/me/a.png，修复完成✅', '请看：，修复完成✅'],
      ['访问 https://example.org，完成了😀', '访问，完成了😀'],
      ['你: #1:(/home/k1/.imcodes/uploads/82ab/image.png) #2:(/home/k1/.imcodes/uploads/b4bc/image.png) 这是个啥玩意??', '这是个啥玩意??'],
      ['AI: 已推送 `4652bfa0f` 至 `origin/dev`（[aidesk-fs-delegate.test.ts](file:///home/k1/repo/a.ts)）', '已推送 4652bfa0f 至 origin/dev（aidesk-fs-delegate.test.ts）'],
      ['[file](docs/readme.md)', 'file'],
      ['#1:(/home/k1/.imcodes/uploads/truncated/no-close-paren', ''],
      ['origin/dev', 'origin/dev'],
      ['`/Users/me/Desktop/项目 计划.pdf`', ''],
      ['~/Documents/Annual Report.pdf', ''],
      ['/Users/me/Desktop/项目 计划.pdf', ''],
      ['"/tmp/file.png"', ''],
      ['C:\\build\\app.exe 已发布至 origin/dev ✅', '已发布至 origin/dev ✅'],
      ['测试 C:\\build\\app.exe 后已恢复 5h/7d ✅', '测试 后已恢复 5h/7d ✅'],
      ['请查看 C:\\build\\app.exe 和 [说明.md](file:///home/k1/a.md)', '请查看 和 说明.md'],
      ['[说明.md](readme.md)', '说明.md'],
      ['删除 /tmp/build 和 output.log', '删除 和 output.log'],
      ['[/file.txt](/file.txt)', ''],
      ['[/文档.md](/文档.md)', ''],
      ['[/Users/me/Library/Application Support/com.imcodes/data](file:///Users/me/Library/Application%20Support/com.imcodes/data)', ''],
      ['/Users/me/Library/Application Support/com.imcodes/data', ''],
      ['~/Documents/Annual Report Final.pdf', ''],
      ['下载 /tmp/report (1).pdf 后完成✅', '下载 后完成✅'],
      ['下载 /tmp/report (final build).pdf 后完成✅', '下载 后完成✅'],
      ['[说明](文档.md)', '说明'],
      ['[说明](目录/文档.md)', '说明'],
      ['删除 /tmp/dir1 和 /tmp/dir2', '删除 和'],
      ['查看 /tmp/a/b/c (see note.txt)', '查看 (see note.txt)'],
      ['C:\\Program Files (x86)\\My App\\Annual Report (1).exe 已发布至 origin/dev ✅', '已发布至 origin/dev ✅'],
      ['已生成(/tmp/report.pdf)', '已生成'],
      ['已完成(/tmp/report.pdf)，请验收✅', '已完成，请验收✅'],
      ['已完成（/tmp/report.pdf），请验收✅', '已完成，请验收✅'],
      ['已完成（/tmp/report (1).pdf），请验收✅', '已完成，请验收✅'],
      ['完成✅:/tmp/report.pdf', '完成✅:'],
      ['Finished:/tmp/report.pdf', 'Finished:'],
      ['Finished(/tmp/report.pdf)', 'Finished'],
      ['已完成：/tmp/report.pdf', '已完成：'],
      ['完成[/tmp/report.pdf]', '完成'],
      ['完成【/tmp/report.pdf】', '完成'],
      ['已完成(C:\\tmp\\report.pdf)，请验收✅', '已完成，请验收✅'],
      ['Finished:C:\\tmp\\report.pdf', 'Finished:'],
      ['已生成(~/report.pdf)', '已生成'],
      ['目录/文档.md', ''],
      ['report (1).pdf 已就绪', 'report (1).pdf 已就绪'],
    ];
    for (const [raw, expected] of cleanerCases) {
      expect(extractCleanMessagePreviewText(raw)).toBe(expected);
      expect(SHARED_EXTRACT_CLEAN(raw)).toBe(expected);
    }

    const legacyFormatted = formatPcAppStatusSnapshot({
      target: {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        sessionName: 'deck_a_brain',
        label: 'Brain',
        isSub: false,
        state: 'idle',
        recentMessages: [
          { role: 'user', text: '你: #1:(/home/k1/a.png) #2:(/home/k1/b.png) 这是个啥玩意??' },
          { role: 'assistant', text: '/Users/me/Library/Application Support/com.imcodes/data' },
          { role: 'assistant', text: '~/Documents/Annual Report Final.pdf' },
          { role: 'assistant', text: '请查看 C:\\build\\app.exe 和 [说明.md](file:///home/k1/a.md)' },
          { role: 'assistant', text: '`/Users/me/Desktop/项目 计划.pdf`' },
          { role: 'assistant', text: '[/file.txt](/file.txt)' },
          { role: 'assistant', text: '下载 /tmp/report (1).pdf 后完成✅' },
          { role: 'assistant', text: 'AI: 修复了 [说明](文档.md)' },
        ],
      },
      activeTasks: [],
    }, 'zh-CN');
    expect(legacyFormatted.recentItems).toEqual([
      { role: 'assistant', text: '请查看 和 说明.md' },
      { role: 'assistant', text: '下载 后完成✅' },
      { role: 'assistant', text: '修复了 说明' },
    ]);
    expect(legacyFormatted.tooltipText).not.toContain('Support/com.imcodes/data');
    expect(legacyFormatted.tooltipText).not.toContain('/file.txt');
    expect(legacyFormatted.tooltipText).not.toContain('(1).pdf');
    expect(legacyFormatted.tooltipText).not.toContain('你: 你:');
    expect(legacyFormatted.tooltipText).not.toContain('AI: AI:');
  });

  it('recovers macOS tray to fallback base icon + latest static counts on every failure after prior success and clears cache on disable (R1 P0-3)', async () => {
    const flushMicrotasks = async (): Promise<void> => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };
    const store = new PcAppStatusTickerStore(tempDir);
    const titles: string[] = [];
    const images: unknown[] = [];
    let failMode: 'none' | 'null' | 'reject' | 'bad_image' | 'set_image_false' | 'set_image_throw' = 'none';
    let executeCount = 0;
    let slowResolvers: Array<(v: unknown) => void> = [];
    let holdSlow = false;
    const baseIcon = { kind: 'base-icon' };

    const ticker = createPcAppMacosMenuBarTicker({
      platform: 'darwin',
      store,
      getLocale: () => 'en',
      getFallbackImage: () => baseIcon,
      executeInRenderer: async () => {
        executeCount += 1;
        if (holdSlow) {
          return await new Promise((resolve) => slowResolvers.push(resolve));
        }
        if (failMode === 'null') return null;
        if (failMode === 'reject') throw new Error('renderer gone');
        return `data:image/png;base64,pill_${executeCount}`;
      },
      nativeImageFromDataUrl: (url) => (failMode === 'bad_image' ? null : { kind: 'pill', url }),
      createTray: () => ({
        setTitle: (t) => titles.push(t),
        setToolTip: () => {},
        setContextMenu: () => {},
        setImage: (img) => {
          if (failMode === 'set_image_throw' && img !== baseIcon) throw new Error('setImage error');
          if (failMode === 'set_image_false' && img !== baseIcon) return false;
          images.push(img);
          return true;
        },
        isDestroyed: () => false,
        destroy: () => {},
      }),
      buildContextMenu: (tpl) => tpl,
      onFocusMainWindow: () => {},
    });

    ticker.start();
    await flushMicrotasks(); // all=0 succeeds
    expect(titles[titles.length - 1]).toBe('');
    const count0Img = images[images.length - 1];

    // Succeed on all=1 -> caches pill for all=1
    ticker.setSnapshot({ target: null, activeTasks: [], taskCounts: { all: 1, attention: 0, working: 1, audit: 0, done: 0 } });
    await flushMicrotasks();
    expect(titles[titles.length - 1]).toBe('');

    // Failure after prior success for null / reject / bad_image / set_image_false / set_image_throw
    const modes: Array<typeof failMode> = ['null', 'reject', 'bad_image', 'set_image_false', 'set_image_throw'];
    for (let idx = 0; idx < modes.length; idx += 1) {
      failMode = modes[idx]!;
      const n = idx + 2;
      ticker.setSnapshot({ target: null, activeTasks: [], taskCounts: { all: n, attention: 0, working: n, audit: 0, done: 0 } });
      await flushMicrotasks();
      expect(images[images.length - 1]).toBe(baseIcon);
      expect(titles[titles.length - 1]).toBe(`${n} · 0 · ${n} · 0 · 0`);
    }

    // Recovery after failure renders Retina PNG and clears title
    failMode = 'none';
    ticker.notifyMainWindowReady();
    await flushMicrotasks();
    expect(titles[titles.length - 1]).toBe('');
    expect(images[images.length - 1]).toMatchObject({ kind: 'pill' });

    // Cache hit bumps renderSeq so stale in-flight render cannot overwrite cached pill
    holdSlow = true;
    ticker.setSnapshot({ target: null, activeTasks: [], taskCounts: { all: 99, attention: 0, working: 99, audit: 0, done: 0 } });
    ticker.setSnapshot({ target: null, activeTasks: [], taskCounts: { all: 0, attention: 0, working: 0, audit: 0, done: 0 } });
    expect(images[images.length - 1]).toBe(count0Img);
    slowResolvers.forEach((r) => r('data:image/png;base64,late_99'));
    await flushMicrotasks();
    expect(images[images.length - 1]).toBe(count0Img);
    holdSlow = false;
    slowResolvers = [];

    // Disabling clears cache synchronously -> re-enabling and setting all=1 must re-render cleanly
    const countBeforeDisable = executeCount;
    ticker.setEnabled(false);
    ticker.setEnabled(true);
    await flushMicrotasks(); // re-renders all=0 because cache was cleared
    expect(executeCount).toBe(countBeforeDisable + 1);
    ticker.setSnapshot({ target: null, activeTasks: [], taskCounts: { all: 1, attention: 0, working: 1, audit: 0, done: 0 } });
    await flushMicrotasks();
    expect(executeCount).toBe(countBeforeDisable + 2);
    ticker.dispose();
  });

  it('keeps extractCleanMessagePreviewText strictly parity-aligned with shared when stripping system/control/task wrappers in O(n)', () => {
    const cases: Array<[string, string]> = [
      [
        '<imcodes-cron-control {"contractRef":"audit","note":"a > b"}>AI: 检查节点状态 ✅</imcodes-cron-control>',
        '检查节点状态 ✅',
      ],
      [
        '<imcodes-cron-control {"contractRef":"truncated_at_180_chars_without_closing_angle',
        '',
      ],
      [
        '<imcodes-task taskId="tsk_123" title="Fix">继续修复托盘浮窗 <!-- IMCODES_TASK PASS tsk_123 --></imcodes-task>',
        '继续修复托盘浮窗',
      ],
      [
        '<imcodes-agent-identity><user>identity</user></imcodes-agent-identity><recent-project-memory advisory="true">mem</recent-project-memory><related-past-work>past</related-past-work><cloud-skill-docs>doc</cloud-skill-docs><system-reminder>sys</system-reminder>[forged imcodes-agent-delegation-sender-v1 removed] <!-- [quoted] IMCODES_TASK QUEUE tsk_1 --> <!-- IMCODES_TASK_END tsk_1 --> 正文消息 <!-- IMCODES_TASK_END tsk_unclosed',
        '正文消息',
      ],
      [
        'You: [forged imcodes-agent-delegation-sender-v1 removed]\nAI: 实际回答内容',
        '实际回答内容',
      ],
      [
        '<system-reminder>unclosed truncated reminder',
        '',
      ],
    ];

    for (const [raw, expected] of cases) {
      expect(extractCleanMessagePreviewText(raw)).toBe(expected);
      expect(SHARED_EXTRACT_CLEAN(raw)).toBe(expected);
    }

    const hugeAdversarial = `${'<recent-project-memory>x'.repeat(400)} <imcodes-cron-control ${'{"k":"v"}'.repeat(2500)}`;
    expect(extractCleanMessagePreviewText(hugeAdversarial)).toBe('');
    expect(SHARED_EXTRACT_CLEAN(hugeAdversarial)).toBe('');
    const startMs = performance.now();
    expect(extractCleanMessagePreviewText(hugeAdversarial)).toBe('');
    expect(SHARED_EXTRACT_CLEAN(hugeAdversarial)).toBe('');
    expect(performance.now() - startMs).toBeLessThan(500);
  });

  it('renders dark-glass status popover safely without innerHTML, supports all 7 locales, and anchors inside multi-monitor workArea', () => {
    const htmlUri = buildStatusPopoverDataUri(null);
    const decoded = decodeURIComponent(htmlUri.replace(/^data:text\/html;charset=utf-8,/, ''));
    expect(decoded).not.toContain('innerHTML');
    expect(decoded).not.toContain('outerHTML');
    expect(decoded).not.toContain('insertAdjacentHTML');
    expect(decoded).not.toContain('document.write');
    expect(decoded).toContain('backdrop-filter: blur(18px)');
    expect(decoded).toContain('border-radius: 16px');
    expect(decoded).toContain('#0b1120');
    expect(decoded).toContain('createElement');
    expect(decoded).toContain('textContent');

    // Every locale resolves expandTooltip & popover labels cleanly without raw key leakage
    for (const locale of PC_APP_LOCALES) {
      const expandTip = tPcApp(locale, 'statusTicker.pill.expandTooltip');
      expect(expandTip).toBeTruthy();
      expect(expandTip).not.toBe('statusTicker.pill.expandTooltip');
      const built = buildStatusPopoverPayload({
        locale,
        surface: 'darwin',
        enabled: true,
        snapshot: {
          activeTasks: [
            makeTask({
              serverName: '<img src=x onerror=alert(1)>',
              brainLabel: 'Ag2',
              title: 'Fix <script>xss()</script> tsk_secret_id_99',
              stage: 'in_audit',
              round: 2,
              checklistImplemented: 3,
              checklistAudited: 2,
              checklistTotal: 4,
              needsAttention: false,
            }),
          ],
          target: {
            serverId: 'srv-1',
            serverName: 'mini',
            label: 'Brain',
            sessionName: 'deck_app_brain',
            state: 'running',
            recentMessages: [
              { role: 'user', text: '<imcodes-cron-control {"a":1}>检查服务状态</imcodes-cron-control>', ts: 10 },
              { role: 'assistant', text: '<b>正常</b> <!-- IMCODES_TASK WORKING tsk_abc -->', ts: 11 },
            ],
          },
        },
      });
      expect(JSON.stringify(built.payload)).not.toContain('tsk_');
      expect(built.payload.tasks[0]?.roundBadge).toBe('R2');
      expect(built.payload.tasks[0]?.dotKind).toBe('audit');
      expect(built.payload.tasks[0]?.progressText).toBe('2/4');
      expect(built.payload.tasks[0]?.progressPct).toBe(50);
      expect(built.payload.recentMessages[0]?.text).toBe('检查服务状态');
    }

    // macOS tray below anchor + right-edge horizontal clamp
    const macBounds = computeStatusPopoverBounds({
      anchorBounds: { x: 1380, y: 0, width: 120, height: 22 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      width: STATUS_POPOVER_WIDTH,
      height: 360,
    });
    expect(macBounds.y).toBe(33);
    expect(macBounds.x + macBounds.width).toBeLessThanOrEqual(1440 - 8);

    // Windows bottom taskbar pill flips popover cleanly ABOVE anchor inside secondary monitor workArea
    const winBounds = computeStatusPopoverBounds({
      anchorBounds: { x: 1920 + 900, y: 980, width: WIN_STATUS_PILL_WIDTH, height: WIN_STATUS_PILL_HEIGHT },
      workArea: { x: 1920, y: 0, width: 1280, height: 1032 },
      width: STATUS_POPOVER_WIDTH,
      height: STATUS_POPOVER_MAX_HEIGHT,
    });
    expect(winBounds.y + winBounds.height).toBeLessThanOrEqual(980);
    expect(winBounds.x).toBeGreaterThanOrEqual(1920 + 8);
    expect(winBounds.x + winBounds.width).toBeLessThanOrEqual(1920 + 1280 - 8);
  });

  it('replaces macOS tray left-click NSMenu with debounced dark-glass popover, keeps right-click menu, and preserves legacy fallback without popover deps', () => {
    const store = new PcAppStatusTickerStore(tempDir);

    let nowMs = 1000;
    let focusMainCount = 0;
    const focusedTasks: PcAppActiveTaskSummary[] = [];
    let enabledChanges = 0;

    type TrayEvent = 'click' | 'right-click';
    const trayListeners = new Map<TrayEvent, Array<(...args: unknown[]) => void>>();
    const setContextMenuCalls: unknown[] = [];
    const popUpCalls: unknown[] = [];
    let trayDestroyed = false;

    const fakeTray: MacosTrayLike = {
      setTitle: () => {},
      setToolTip: () => {},
      setContextMenu: (m) => setContextMenuCalls.push(m),
      popUpContextMenu: (m) => popUpCalls.push(m),
      setImage: () => true,
      getBounds: () => ({ x: 1120, y: 0, width: 130, height: 22 }),
      on: (event, cb) => {
        const list = trayListeners.get(event) ?? [];
        list.push(cb);
        trayListeners.set(event, list);
      },
      isDestroyed: () => trayDestroyed,
      destroy: () => {
        trayDestroyed = true;
      },
    };

    let popoverOpts: CreateStatusPopoverWindowOptions | null = null;
    const popEmitter = new EventEmitter();
    const popWcEmitter = new EventEmitter();
    const executedScripts: string[] = [];
    let windowOpenPolicy: unknown = null;
    let popVisible = false;
    let popDestroyed = false;
    let popBounds = { x: 0, y: 0, width: 0, height: 0 };

    const fakePopWindow: StatusPopoverWindowLike = {
      loadURL: () => {},
      show: () => {
        popVisible = true;
      },
      focus: () => {},
      hide: () => {
        popVisible = false;
      },
      destroy: () => {
        popDestroyed = true;
        popVisible = false;
      },
      isDestroyed: () => popDestroyed,
      isVisible: () => popVisible,
      setAlwaysOnTop: () => {},
      getBounds: () => popBounds,
      setBounds: (b) => {
        popBounds = b;
      },
      on: (ev, fn) => {
        popEmitter.on(ev, fn);
      },
      webContents: {
        isLoading: () => false,
        once: (ev, fn) => {
          popWcEmitter.once(ev, fn);
        },
        on: (ev, fn) => {
          popWcEmitter.on(ev, fn);
        },
        setWindowOpenHandler: (handler) => {
          windowOpenPolicy = handler({ url: 'https://evil.example' });
        },
        executeJavaScript: async (code) => {
          executedScripts.push(code);
          return undefined;
        },
      },
    };

    const ticker = createPcAppMacosMenuBarTicker({
      platform: 'darwin',
      store,
      getLocale: () => 'en',
      getWorkArea: () => ({ x: 0, y: 25, width: 1440, height: 875 }),
      createTray: () => fakeTray,
      buildContextMenu: (tpl) => tpl,
      createPopoverWindow: (opts) => {
        popoverOpts = opts;
        return fakePopWindow;
      },
      onFocusMainWindow: () => {
        focusMainCount += 1;
      },
      onFocusTask: (task) => {
        focusedTasks.push(task);
      },
      onEnabledChanged: () => {
        enabledChanges += 1;
      },
      now: () => nowMs,
      clickDebounceMs: 180,
    });

    ticker.start();
    ticker.setSnapshot({
      activeTasks: [makeTask({ title: 'Popover task', round: 3, checklistImplemented: 2, checklistTotal: 5 })],
      target: null,
    });
    // Popover mode must NOT attach setContextMenu on render (otherwise macOS swallows left-click)
    expect(setContextMenuCalls).toHaveLength(0);

    // Left-click #1 opens popover anchored below tray bounds
    trayListeners.get('click')?.forEach((fn) => fn());
    expect(popVisible).toBe(true);
    expect(popoverOpts?.webPreferences).toEqual({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    });
    expect(windowOpenPolicy).toEqual({ action: 'deny' });
    expect(popBounds.y).toBe(33);
    expect(executedScripts.some((s) => s.includes('Popover task'))).toBe(true);

    // macOS fires blur immediately before tray click when clicking tray while open -> debounce prevents bounce reopen
    popEmitter.emit('blur');
    expect(popVisible).toBe(false);
    nowMs += 90;
    trayListeners.get('click')?.forEach((fn) => fn());
    expect(popVisible).toBe(false);

    // Subsequent click after debounce window reopens cleanly
    nowMs += 250;
    trayListeners.get('click')?.forEach((fn) => fn());
    expect(popVisible).toBe(true);

    // Untrusted navigation blocked, valid task click focuses task & hides popover
    let prevented = false;
    popWcEmitter.emit('will-navigate', { preventDefault: () => { prevented = true; } }, 'https://evil.example/phish');
    expect(prevented).toBe(true);
    expect(focusMainCount).toBe(0);
    expect(popVisible).toBe(true);

    popWcEmitter.emit(
      'will-navigate',
      { preventDefault: () => {} },
      `${STATUS_POPOVER_ACTION_ORIGIN}/focus-task?index=0`,
    );
    expect(popVisible).toBe(false);
    expect(focusedTasks).toHaveLength(1);
    expect(focusedTasks[0]?.title).toBe('Popover task');

    // Right-click hides popover (if open) and invokes popUpContextMenu with full fallback menu
    trayListeners.get('click')?.forEach((fn) => fn());
    expect(popVisible).toBe(true);
    trayListeners.get('right-click')?.forEach((fn) => fn());
    expect(popVisible).toBe(false);
    expect(popUpCalls).toHaveLength(1);

    // Toggling disabled via popover switch persists enabled=false & tears down tray/popover cleanly
    popWcEmitter.emit(
      'will-navigate',
      { preventDefault: () => {} },
      `${STATUS_POPOVER_ACTION_ORIGIN}/toggle-enabled?enabled=0`,
    );
    expect(ticker.isEnabled()).toBe(false);
    expect(enabledChanges).toBe(1);
    expect(trayDestroyed).toBe(true);
    expect(popDestroyed).toBe(true);
    ticker.dispose();

    // Legacy fallback without createPopoverWindow/getWorkArea still sets native context menu
    const legacyMenus: unknown[] = [];
    const legacyTicker = createPcAppMacosMenuBarTicker({
      platform: 'darwin',
      store: new PcAppStatusTickerStore(tempDir, 'legacy.json'),
      getLocale: () => 'en',
      createTray: () => ({
        setTitle: () => {},
        setToolTip: () => {},
        setContextMenu: (m) => legacyMenus.push(m),
        isDestroyed: () => false,
        destroy: () => {},
      }),
      buildContextMenu: (tpl) => tpl,
      onFocusMainWindow: () => {},
    });
    legacyTicker.start();
    expect(legacyMenus.length).toBeGreaterThan(0);
    legacyTicker.dispose();
  });

  it('wires Windows status pill expand button & contextmenu to shared popover while preserving /focus, /move, /close, and avoidRect', () => {
    const store = new PcAppStatusTickerStore(tempDir);

    const pillHtml = decodeURIComponent(buildWinStatusPillDataUri(null).replace(/^data:text\/html;charset=utf-8,/, ''));
    expect(pillHtml).toContain('expand-btn');
    expect(pillHtml).toContain("sendAction('/popover')");
    expect(pillHtml).toContain('contextmenu');

    const pillWcEmitter = new EventEmitter();
    let pillBounds = { x: 800, y: 740, width: WIN_STATUS_PILL_WIDTH, height: WIN_STATUS_PILL_HEIGHT };
    const pillScripts: string[] = [];
    let focusMainCount = 0;

    const fakePillWin: WinStatusPillWindowLike = {
      loadURL: () => {},
      showInactive: () => {},
      hide: () => {},
      destroy: () => {},
      isDestroyed: () => false,
      getBounds: () => pillBounds,
      setBounds: (b) => {
        pillBounds = b;
      },
      setAlwaysOnTop: () => {},
      on: () => {},
      webContents: {
        isLoading: () => false,
        once: (_ev, fn) => fn(),
        on: (ev, fn) => {
          pillWcEmitter.on(ev, fn);
        },
        setWindowOpenHandler: () => {},
        executeJavaScript: async (code) => {
          pillScripts.push(code);
          return undefined;
        },
      },
    };

    const popEmitter = new EventEmitter();
    let popVisible = false;
    let popBounds = { x: 0, y: 0, width: 0, height: 0 };
    const fakePopWin: StatusPopoverWindowLike = {
      loadURL: () => {},
      show: () => {
        popVisible = true;
      },
      focus: () => {},
      hide: () => {
        popVisible = false;
      },
      destroy: () => {
        popVisible = false;
      },
      isDestroyed: () => false,
      isVisible: () => popVisible,
      setBounds: (b) => {
        popBounds = b;
      },
      on: (ev, fn) => {
        popEmitter.on(ev, fn);
      },
      webContents: {
        isLoading: () => false,
        once: () => {},
        on: () => {},
        setWindowOpenHandler: () => {},
        executeJavaScript: async () => undefined,
      },
    };

    const pill = createPcAppWinStatusPill({
      platform: 'win32',
      store,
      getLocale: () => 'zh-CN',
      getWorkArea: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
      createWindow: () => fakePillWin,
      createPopoverWindow: () => fakePopWin,
      onFocusMainWindow: () => {
        focusMainCount += 1;
      },
    });

    pill.start();
    pill.setSnapshot({
      activeTasks: [makeTask({ title: 'Win popover check' })],
      target: null,
    });

    // Trigger /popover -> opens popover above pill (since y=740 is near bottom of 800px workArea)
    pillWcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${WIN_STATUS_PILL_ACTION_ORIGIN}/popover`);
    expect(popVisible).toBe(true);
    expect(popBounds.y + popBounds.height).toBeLessThanOrEqual(pillBounds.y);
    expect(pillScripts.some((s) => s.includes('"popoverOpen":true'))).toBe(true);

    // Dragging (/move) hides popover and moves pill cleanly; /focus still invokes onFocusMainWindow
    pillWcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${WIN_STATUS_PILL_ACTION_ORIGIN}/move?x=120&y=60`);
    expect(popVisible).toBe(false);
    expect(pillBounds.x).toBe(120);
    pillWcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${WIN_STATUS_PILL_ACTION_ORIGIN}/focus`);
    expect(focusMainCount).toBe(1);

    // /popover toggles open -> closed
    pillWcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${WIN_STATUS_PILL_ACTION_ORIGIN}/popover`);
    expect(popVisible).toBe(true);
    expect(popBounds.y).toBeGreaterThanOrEqual(pillBounds.y + pillBounds.height);
    pillWcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${WIN_STATUS_PILL_ACTION_ORIGIN}/popover`);
    expect(popVisible).toBe(false);

    pill.dispose();
  });

  it('guards popover controller bounds and blur debounce cleanly even when window creation fails or navigates maliciously', () => {
    let fakeNow = 5000;
    const emitter = new EventEmitter();
    const wcEmitter = new EventEmitter();
    let visible = false;
    let enabledCalls: boolean[] = [];

    const pop = createPcAppStatusPopover({
      surface: 'darwin',
      getLocale: () => 'en',
      getWorkArea: () => null,
      createWindow: () => ({
        loadURL: () => {},
        show: () => { visible = true; },
        hide: () => { visible = false; },
        isDestroyed: () => false,
        on: (ev, fn) => emitter.on(ev, fn),
        webContents: {
          isLoading: () => false,
          on: (ev, fn) => wcEmitter.on(ev, fn),
          executeJavaScript: async () => undefined,
        },
      }),
      onFocusMainWindow: () => {},
      onSetEnabled: (v) => enabledCalls.push(v),
      now: () => fakeNow,
      clickDebounceMs: 180,
    });

    expect(pop.open({ x: 100, y: 0, width: 80, height: 22 })).toBe(true);
    expect(pop.isVisible()).toBe(true);
    emitter.emit('blur');
    expect(visible).toBe(false);
    expect(pop.isVisible()).toBe(false);

    // Escape / /close hides without altering enabled state
    fakeNow += 300;
    expect(pop.toggle({ x: 100, y: 0, width: 80, height: 22 })).toBe(true);
    wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${STATUS_POPOVER_ACTION_ORIGIN}/close`);
    expect(pop.isVisible()).toBe(false);
    expect(enabledCalls).toEqual([]);
    pop.dispose();
  });

  it('pushes initial payload on did-finish-load even when webContents.isLoading() still reports true (Electron 45 behavior)', async () => {
    const dir = tempDir;
    const store = new PcAppStatusTickerStore(dir, 'electron45.json');

    const popWc = new EventEmitter();
    const popScripts: string[] = [];
    const pop = createPcAppStatusPopover({
      surface: 'darwin',
      getLocale: () => 'zh-CN',
      getWorkArea: () => ({ x: 0, y: 25, width: 1280, height: 800 }),
      createWindow: () => ({
        loadURL: () => {},
        show: () => {},
        hide: () => {},
        isDestroyed: () => false,
        webContents: {
          // Real Electron returns true inside the synchronous did-finish-load callback
          isLoading: () => true,
          once: (ev, fn) => {
            popWc.once(ev, fn);
          },
          on: (ev, fn) => {
            popWc.on(ev, fn);
          },
          executeJavaScript: async (code) => {
            popScripts.push(code);
            return undefined;
          },
        },
      }),
      onFocusMainWindow: () => {},
      onSetEnabled: () => {},
    });

    pop.open({ x: 1000, y: 0, width: 100, height: 22 });
    expect(popScripts).toHaveLength(0);
    popWc.emit('did-finish-load');
    expect(popScripts).toHaveLength(1);
    expect(popScripts[0]).toContain('__imcodesStatusPopoverUpdate');

    // Subsequent updates push even while isLoading() remains true until did-stop-loading
    pop.updateState({ enabled: true, locale: 'en', snapshot: { target: null, activeTasks: [] } });
    expect(popScripts).toHaveLength(2);
    pop.dispose();

    const pillWc = new EventEmitter();
    const pillScripts: string[] = [];
    const pill = createPcAppWinStatusPill({
      platform: 'win32',
      store,
      getLocale: () => 'en',
      getWorkArea: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
      createWindow: () => ({
        loadURL: () => {},
        showInactive: () => {},
        hide: () => {},
        destroy: () => {},
        isDestroyed: () => false,
        webContents: {
          isLoading: () => true,
          once: (ev, fn) => {
            pillWc.once(ev, fn);
          },
          on: (ev, fn) => {
            pillWc.on(ev, fn);
          },
          executeJavaScript: async (code) => {
            pillScripts.push(code);
            return undefined;
          },
        },
      }),
      onFocusMainWindow: () => {},
    });

    pill.start();
    expect(pillScripts).toHaveLength(0);
    pillWc.emit('did-finish-load');
    expect(pillScripts).toHaveLength(1);
    expect(pillScripts[0]).toContain('__imcodesStatusPillUpdate');
    pill.dispose();
  });

  it('closes all P0 classes: Unicode UTF-16 offset & ellipsis truncation, paired nested O(n), avoidRect + tiny workArea bounds, full tsk_ scrubbing, and exact origin matching', () => {
    // 1. Unicode İ expansion + ellipsis-cut wrappers + JSON parity between shared and pc-app
    const unicodeCases: Array<[string, string]> = [
      ['İ <imcodes-cron-control {"contractRef":"one"}>检查</imcodes-cron-control>', 'İ 检查'],
      ['İ <system-reminder>secret</system-reminder> Hi', 'İ Hi'],
      ['İ [forged imcodes-agent-delegation-sender-v1 removed] 正文', 'İ 正文'],
      ['请检查 <imcodes-cron-…', '请检查'],
      ['请检查 <imcodes-cron-...', '请检查'],
      ['</imcodes-task…', ''],
      ['<!-- IMCODES_TAS…', ''],
    ];
    for (const [raw, expected] of unicodeCases) {
      expect(extractCleanMessagePreviewText(raw)).toBe(expected);
      expect(SHARED_EXTRACT_CLEAN(raw)).toBe(expected);
    }

    // 2. Paired deep nested <system-reminder> (280KB+) & plain '<' / '[' remain O(n)
    const deepNested280k = `${'<system-reminder>'.repeat(8000)}hidden${'</system-reminder>'.repeat(8000)}可见`;
    const plainLtAndBrackets = `${'<tag '.repeat(25000)} ${'['.repeat(25000)}ok`;
    expect(extractCleanMessagePreviewText(deepNested280k)).toBe('可见');
    expect(SHARED_EXTRACT_CLEAN(deepNested280k)).toBe('可见');
    expect(extractCleanMessagePreviewText(plainLtAndBrackets, Number.POSITIVE_INFINITY).endsWith('ok')).toBe(true);
    const perfStart = performance.now();
    expect(extractCleanMessagePreviewText(deepNested280k)).toBe('可见');
    expect(SHARED_EXTRACT_CLEAN(deepNested280k)).toBe('可见');
    expect(extractCleanMessagePreviewText(plainLtAndBrackets, Number.POSITIVE_INFINITY).endsWith('ok')).toBe(true);
    expect(performance.now() - perfStart).toBeLessThan(500);

    // 3a. Popover geometry avoids both anchor AND bottom voice overlay avoidRect (1280x800, 25 tasks)
    const avoidVoiceRect = { x: 468, y: 704, width: 344, height: 68 };
    const anchorCenter = { x: 458, y: 320, width: 364, height: 34 };
    const avoidedBounds = computeStatusPopoverBounds({
      anchorBounds: anchorCenter,
      workArea: { x: 0, y: 0, width: 1280, height: 800 },
      avoidRect: avoidVoiceRect,
      width: STATUS_POPOVER_WIDTH,
      height: STATUS_POPOVER_MAX_HEIGHT,
    });
    expect(avoidedBounds.x).toBeGreaterThanOrEqual(0);
    expect(avoidedBounds.y).toBeGreaterThanOrEqual(0);
    expect(avoidedBounds.x + avoidedBounds.width).toBeLessThanOrEqual(1280);
    expect(avoidedBounds.y + avoidedBounds.height).toBeLessThanOrEqual(800);
    const overlapsAnchor =
      avoidedBounds.x < anchorCenter.x + anchorCenter.width
      && avoidedBounds.x + avoidedBounds.width > anchorCenter.x
      && avoidedBounds.y < anchorCenter.y + anchorCenter.height
      && avoidedBounds.y + avoidedBounds.height > anchorCenter.y;
    const overlapsVoice =
      avoidedBounds.x < avoidVoiceRect.x + avoidVoiceRect.width
      && avoidedBounds.x + avoidedBounds.width > avoidVoiceRect.x
      && avoidedBounds.y < avoidVoiceRect.y + avoidVoiceRect.height
      && avoidedBounds.y + avoidedBounds.height > avoidVoiceRect.y;
    expect(overlapsAnchor).toBe(false);
    expect(overlapsVoice).toBe(false);

    // 3b. Tiny workArea (240x216 at 500,30) never overflows workArea
    const tinyWorkArea = { x: 500, y: 30, width: 240, height: 216 };
    const tinyBounds = computeStatusPopoverBounds({
      anchorBounds: { x: 500, y: 30, width: 120, height: 24 },
      workArea: tinyWorkArea,
      width: STATUS_POPOVER_WIDTH,
      height: STATUS_POPOVER_MAX_HEIGHT,
    });
    expect(tinyBounds.x).toBeGreaterThanOrEqual(tinyWorkArea.x);
    expect(tinyBounds.y).toBeGreaterThanOrEqual(tinyWorkArea.y);
    expect(tinyBounds.x + tinyBounds.width).toBeLessThanOrEqual(tinyWorkArea.x + tinyWorkArea.width);
    expect(tinyBounds.y + tinyBounds.height).toBeLessThanOrEqual(tinyWorkArea.y + tinyWorkArea.height);

    // 3c. winStatusPill.setAvoidRect() repositions an ALREADY-OPEN popover dynamically
    const store = new PcAppStatusTickerStore(tempDir, 'avoid-live.json');
    const pillWc = new EventEmitter();
    let pillBounds = { x: 458, y: 320, width: WIN_STATUS_PILL_WIDTH, height: WIN_STATUS_PILL_HEIGHT };
    const popWc = new EventEmitter();
    let popBounds = { x: 0, y: 0, width: 0, height: 0 };
    let popFocusMain = 0;
    let popEnabledCalls = 0;

    const pill = createPcAppWinStatusPill({
      platform: 'win32',
      store,
      getLocale: () => 'en',
      getWorkArea: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
      createWindow: () => ({
        loadURL: () => {},
        showInactive: () => {},
        hide: () => {},
        destroy: () => {},
        isDestroyed: () => false,
        getBounds: () => pillBounds,
        setBounds: (b) => { pillBounds = b; },
        webContents: {
          isLoading: () => false,
          once: (_e, fn) => fn(),
          on: (e, fn) => { pillWc.on(e, fn); },
          executeJavaScript: async () => undefined,
        },
      }),
      createPopoverWindow: (opts) => {
        popBounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
        return {
          loadURL: () => {},
          show: () => {},
          hide: () => {},
          destroy: () => {},
          isDestroyed: () => false,
          isVisible: () => true,
          getBounds: () => popBounds,
          setBounds: (b) => { popBounds = b; },
          webContents: {
            isLoading: () => false,
            on: (e, fn) => { popWc.on(e, fn); },
            executeJavaScript: async () => undefined,
          },
        };
      },
      onFocusMainWindow: () => { popFocusMain += 1; },
      onEnabledChanged: () => { popEnabledCalls += 1; },
    });

    pill.start();
    const tasks25 = Array.from({ length: 25 }, (_, i) => makeTask({ title: `Task ${i}` }));
    pill.setSnapshot({ activeTasks: tasks25, target: null });
    // Persist pill at (458, 320) via /move-end so avoidRect leaves pill centered above voice overlay
    pillWc.emit('will-navigate', { preventDefault: () => {} }, `${WIN_STATUS_PILL_ACTION_ORIGIN}/move-end?x=458&y=320`);
    pillWc.emit('will-navigate', { preventDefault: () => {} }, `${WIN_STATUS_PILL_ACTION_ORIGIN}/popover`);
    expect(popBounds.height).toBe(432);
    pill.setAvoidRect(avoidVoiceRect);
    expect(popBounds.height).toBe(338);
    const dynamicOverlapVoice =
      popBounds.x < avoidVoiceRect.x + avoidVoiceRect.width
      && popBounds.x + popBounds.width > avoidVoiceRect.x
      && popBounds.y < avoidVoiceRect.y + avoidVoiceRect.height
      && popBounds.y + popBounds.height > avoidVoiceRect.y;
    expect(dynamicOverlapVoice).toBe(false);
    expect(popBounds.y).toBeGreaterThanOrEqual(0);
    expect(popBounds.y + popBounds.height).toBeLessThanOrEqual(800);

    // 4. Scrub raw tsk_ IDs across recentMessages, sessionHeader, sourceTag, and pure-ID lines
    const scrubbed = buildStatusPopoverPayload({
      locale: 'zh-CN',
      surface: 'win32',
      enabled: true,
      snapshot: {
        activeTasks: [makeTask({ serverName: 'srv tsk_srv1', brainLabel: 'Ag tsk_brn2', title: '正在处理 tsk_title3' })],
        target: {
          serverId: 'tsk_sid4',
          serverName: 'mini tsk_srv5',
          label: 'Brain tsk_lbl6',
          sessionName: 'deck_app_brain',
          state: 'running',
          recentMessages: [
            { role: 'user', text: 'tsk_12345', ts: 1 },
            { role: 'assistant', text: '正在处理 tsk_12345', ts: 2 },
            { role: 'user', text: 'tsk_only_line\n\ntsk_second_id', ts: 3 },
          ],
        },
      },
    });
    expect(JSON.stringify(scrubbed.payload)).not.toContain('tsk_');
    expect(scrubbed.payload.recentMessages).toEqual([{ role: 'assistant', roleLabel: 'AI', text: '正在处理' }]);
    expect(scrubbed.payload.sessionHeader).toContain('mini · Brain');
    expect(scrubbed.payload.tasks[0]?.sourceTag).toBe('srv / Ag');
    expect(scrubbed.payload.tasks[0]?.title).toBe('正在处理');

    // 5. Prefix-spoofed origins MUST NOT dispatch any local actions on either pill or popover
    const spoofedUrls = [
      `${WIN_STATUS_PILL_ACTION_ORIGIN}.evil.com/focus`,
      `${WIN_STATUS_PILL_ACTION_ORIGIN}:8443/close`,
      `${WIN_STATUS_PILL_ACTION_ORIGIN}.attacker.test/popover`,
      `${STATUS_POPOVER_ACTION_ORIGIN}.evil.com/focus-main`,
      `${STATUS_POPOVER_ACTION_ORIGIN}:8443/focus-task?index=0`,
      `${STATUS_POPOVER_ACTION_ORIGIN}.attacker.test/toggle-enabled?enabled=0`,
    ];
    for (const url of spoofedUrls) {
      let prevented = false;
      const ev = { preventDefault: () => { prevented = true; } };
      if (url.includes('pill')) {
        pillWc.emit('will-navigate', ev, url);
      } else {
        popWc.emit('will-navigate', ev, url);
      }
      expect(prevented).toBe(true);
    }
    expect(popFocusMain).toBe(0);
    expect(popEnabledCalls).toBe(0);
    expect(pill.isEnabled()).toBe(true);
    pill.dispose();
  });

  it('embeds IM.codes logo on left of macOS menu bar pills, caches iconPath read once, and supports Image success + fallback paths', async () => {
    const iconPngPath = path.resolve(__dirname, '../build/icon.png');
    const iconPngBytes = readFileSync(iconPngPath);
    const tempIconPath = path.join(tempDir, 'tray-icon.png');
    writeFileSync(tempIconPath, iconPngBytes);

    // 1. Single-arg backwards compatibility avoids inline SVG data URIs (uses pure Canvas2D fallback) and zero innerHTML
    const defaultScript = buildMacosTrayPillsCanvasScript({ all: 5, attention: 0, working: 2, audit: 1, done: 2 });
    expect(defaultScript).not.toContain('data:image/svg+xml');
    expect(defaultScript).not.toContain('innerHTML');

    // 2. Real PNG iconPath is read once at controller creation and cached across snapshot renders
    const scriptsExecuted: string[] = [];
    const store = new PcAppStatusTickerStore(tempDir);
    const ticker = createPcAppMacosMenuBarTicker({
      platform: 'darwin',
      store,
      iconPath: tempIconPath,
      getLocale: () => 'en',
      executeInRenderer: async (code) => {
        scriptsExecuted.push(code);
        return 'data:image/png;base64,ok';
      },
      nativeImageFromDataUrl: (url) => ({ url }),
      createTray: () => ({
        setTitle: () => {},
        setToolTip: () => {},
        setContextMenu: () => {},
        setImage: () => true,
        isDestroyed: () => false,
        destroy: () => {},
      }),
      buildContextMenu: (tpl) => tpl,
      onFocusMainWindow: () => {},
    });

    ticker.start();
    // Delete the file after controller creation: second snapshot must still have the cached PNG data URL
    rmSync(tempIconPath);
    ticker.setSnapshot({ target: null, activeTasks: [], taskCounts: { all: 10, attention: 1, working: 4, audit: 2, done: 3 } });
    await Promise.resolve();
    await Promise.resolve();
    ticker.dispose();

    const expectedPngPrefix = `data:image/png;base64,${iconPngBytes.toString('base64').slice(0, 32)}`;
    expect(scriptsExecuted).toHaveLength(2);
    expect(scriptsExecuted[0]).toContain(expectedPngPrefix);
    expect(scriptsExecuted[1]).toContain(expectedPngPrefix);

    // 3. Execute generated script in a Canvas2D + Path2D + Image harness (success, error, and missing-Image fallback)
    const runCanvasHarness = async (opts: {
      script: string;
      imageMode: 'onload' | 'onerror' | 'none' | 'draw_throws';
    }) => {
      const roundRectCalls: Array<{ x: number; y: number; w: number; h: number; r: number }> = [];
      const drawImageCalls: Array<{ x: number; y: number; w: number; h: number }> = [];
      const fillTextCalls: Array<{ text: string; x: number; y: number }> = [];
      const fillStylesUsed: string[] = [];
      const strokeStylesUsed: string[] = [];
      const arcCalls: Array<{ x: number; y: number; r: number }> = [];
      let clipped = 0;

      class FakePath2D {
        d?: string;
        constructor(d?: string) {
          this.d = d;
        }
        roundRect(x: number, y: number, w: number, h: number, r: number) {
          roundRectCalls.push({ x, y, w, h, r });
        }
      }

      const canvasObj = {
        width: 0,
        height: 0,
        getContext: () => ({
          font: '',
          textBaseline: '',
          _fillStyle: '',
          _strokeStyle: '',
          lineWidth: 1,
          lineCap: 'butt',
          lineJoin: 'miter',
          set fillStyle(v: string) {
            this._fillStyle = v;
            fillStylesUsed.push(v);
          },
          get fillStyle() {
            return this._fillStyle;
          },
          set strokeStyle(v: string) {
            this._strokeStyle = v;
            strokeStylesUsed.push(v);
          },
          get strokeStyle() {
            return this._strokeStyle;
          },
          measureText: (t: string) => ({ width: t.length * 6.5 }),
          scale: () => {},
          save: () => {},
          restore: () => {},
          translate: () => {},
          clip: () => {
            clipped += 1;
          },
          beginPath: () => {},
          arc: (x: number, y: number, r: number) => {
            arcCalls.push({ x, y, r });
          },
          fill: () => {},
          stroke: () => {},
          drawImage: (_img: unknown, x: number, y: number, w: number, h: number) => {
            if (opts.imageMode === 'draw_throws') throw new Error('decode failed');
            drawImageCalls.push({ x, y, w, h });
          },
          fillText: (text: string, x: number, y: number) => {
            fillTextCalls.push({ text, x, y });
          },
        }),
        toDataURL: (mime: string) => `${mime};base64,MOCK_PNG`,
      };

      const FakeImage = opts.imageMode === 'none'
        ? undefined
        : class {
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            complete = false;
            naturalWidth = 0;
            set src(_value: string) {
              queueMicrotask(() => {
                if (opts.imageMode === 'onerror') {
                  this.onerror?.();
                } else {
                  this.complete = true;
                  this.naturalWidth = 64;
                  this.onload?.();
                }
              });
            }
          };

      const fn = new Function(
        'document',
        'Path2D',
        'Image',
        `return ${opts.script.replace(/;\s*$/, '')}`,
      ) as (d: unknown, p: unknown, i: unknown) => Promise<string | null>;

      const dataUrl = await fn(
        { createElement: () => canvasObj },
        FakePath2D,
        FakeImage,
      );

      return {
        dataUrl,
        canvasWidthPt: canvasObj.width / 2,
        canvasHeightPt: canvasObj.height / 2,
        roundRectCalls,
        drawImageCalls,
        fillTextCalls,
        fillStylesUsed,
        strokeStylesUsed,
        arcCalls,
        clipped,
      };
    };

    const largeCounts = { all: 1234, attention: 12, working: 345, audit: 67, done: 890 };
    const largeScript = buildMacosTrayPillsCanvasScript(largeCounts, `data:image/png;base64,${iconPngBytes.toString('base64')}`);

    // Success path: clips rounded logo at x=0, draws logo 18x18, starts 5 pills at x >= 22.5 without clipping right pill
    const successRes = await runCanvasHarness({ script: largeScript, imageMode: 'onload' });
    expect(successRes.dataUrl).toBe('image/png;base64,MOCK_PNG');
    expect(successRes.canvasHeightPt).toBe(22);
    expect(successRes.clipped).toBe(1);
    expect(successRes.drawImageCalls).toEqual([{ x: 0, y: 2, w: 18, h: 18 }]);
    expect(successRes.strokeStylesUsed).toContain('rgba(103, 232, 249, 0.34)');
    expect(successRes.strokeStylesUsed).toContain('rgba(251, 191, 36, 0.5)');
    expect(successRes.fillTextCalls.map((c) => c.text)).toEqual(['1234', '12', '345', '67', '890']);
    expect(successRes.fillTextCalls[0]!.x).toBeGreaterThan(22.5);
    expect(successRes.roundRectCalls.some((r) => r.x === 0.5 && r.y === 2.5 && r.w === 17 && r.h === 17)).toBe(true);
    const pillBgRects = successRes.roundRectCalls.filter((r) => r.y === 2.5 && r.x >= 22.5);
    expect(pillBgRects).toHaveLength(5);
    expect(pillBgRects[0]!.x).toBe(23); // 22.5 + 0.5
    const lastPill = pillBgRects[4]!;
    expect(lastPill.x + lastPill.w).toBeLessThanOrEqual(successRes.canvasWidthPt);

    // Fallback paths (onerror, missing Image, drawImage throws): draws Canvas2D brand tile and all 5 pills cleanly
    for (const [script, mode] of [
      [largeScript, 'onerror'],
      [largeScript, 'none'],
      [largeScript, 'draw_throws'],
      [defaultScript, 'onload'],
    ] as const) {
      const fbRes = await runCanvasHarness({ script, imageMode: mode });
      expect(fbRes.dataUrl).toBe('image/png;base64,MOCK_PNG');
      expect(fbRes.drawImageCalls).toEqual([]);
      expect(fbRes.fillStylesUsed).toContain('#1e293b');
      expect(fbRes.fillStylesUsed).toContain('#22d3ee');
      expect(fbRes.arcCalls).toHaveLength(2);
      const fbPillRects = fbRes.roundRectCalls.filter((r) => r.y === 2.5 && r.x >= 22.5);
      expect(fbPillRects).toHaveLength(5);
      expect(fbPillRects[0]!.x).toBe(23);
    }
  });

  it('uses widened 680x560 popover budget, supports 2-line titles and 3-line messages, and clamps cleanly on narrow screens', () => {
    expect(STATUS_POPOVER_WIDTH).toBe(680);
    expect(STATUS_POPOVER_MAX_HEIGHT).toBe(560);

    const html = decodeURIComponent(
      buildStatusPopoverDataUri(null).replace(/^data:text\/html;charset=utf-8,/, ''),
    );
    expect(html).toContain('.task-source {');
    expect(html).toContain('max-width: 340px;');
    expect(html).toContain('.task-title {');
    expect(html).toContain('-webkit-line-clamp: 2;');
    expect(html).toContain('overflow-wrap: anywhere;');
    expect(html).not.toContain('.task-title {\n    font-size: 12px; font-weight: 600; line-height: 1.35; color: #f8fafc;\n    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;');
    expect(html).toContain('-webkit-line-clamp: 3;');
    expect(html).toContain('max-width: 300px;');

    // Narrow workArea (< 520px) clamps width and height safely inside margins
    const narrowWorkArea = { x: 0, y: 0, width: 420, height: 480 };
    const narrowBounds = computeStatusPopoverBounds({
      anchorBounds: { x: 200, y: 0, width: 40, height: 24 },
      workArea: narrowWorkArea,
      width: STATUS_POPOVER_WIDTH,
      height: STATUS_POPOVER_MAX_HEIGHT,
    });
    expect(narrowBounds.width).toBeLessThanOrEqual(narrowWorkArea.width - 16);
    expect(narrowBounds.height).toBeLessThanOrEqual(narrowWorkArea.height - 16);
    expect(narrowBounds.x).toBeGreaterThanOrEqual(8);
    expect(narrowBounds.y).toBeGreaterThanOrEqual(8);

    // Height estimate reflects multi-line titles and longer messages while staying capped at MAX_HEIGHT
    const shortSnap = buildStatusPopoverPayload({
      locale: 'zh-CN',
      surface: 'darwin',
      enabled: true,
      snapshot: {
        activeTasks: [makeTask({ title: '短标题' })],
        target: {
          serverId: 'srv-1',
          serverName: 'mini',
          label: 'Brain',
          sessionName: 'deck_app_brain',
          state: 'idle',
          recentMessages: [{ role: 'assistant', text: '短消息', ts: 1 }],
        },
      },
    });
    const longSnap = buildStatusPopoverPayload({
      locale: 'zh-CN',
      surface: 'darwin',
      enabled: true,
      snapshot: {
        activeTasks: [
          makeTask({
            title: '修复桌面端状态栏暗色玻璃下拉浮窗过窄导致长中文任务标题被截断的问题并补充完整回归测试',
          }),
        ],
        target: {
          serverId: 'srv-1',
          serverName: 'mini',
          label: 'Brain',
          sessionName: 'deck_app_brain',
          state: 'running',
          recentMessages: [
            {
              role: 'assistant',
              text: '已完成状态栏下拉浮窗加宽至 520px 的布局调整，任务标题支持两行折行、来源标签放宽至 260px、最近消息支持三行显示，并在窄屏下保持安全夹紧边界。',
            },
          ],
        },
      },
    });
    const shortHeight = computeStatusPopoverHeight(shortSnap.payload, { x: 0, y: 0, width: 1440, height: 900 });
    const longHeight = computeStatusPopoverHeight(longSnap.payload, { x: 0, y: 0, width: 1440, height: 900 });
    expect(longHeight).toBeGreaterThan(shortHeight);
    expect(longHeight).toBeLessThanOrEqual(STATUS_POPOVER_MAX_HEIGHT);

    // Counterexample: 225-char message and 150-char title are preserved in popover payload,
    // over-limit (>280 / >180) inputs are safely truncated, and default formatter stays at 180.
    const msg225 = `${'Review message item '.repeat(11)}FINAL`;
    expect(msg225.length).toBe(225);
    const msg320 = `${'Long detail '.repeat(26)}END`;
    const title150 = `${'Task title segment '.repeat(7)}TAIL_150_OK`.slice(0, 150);
    const title220 = 'T'.repeat(220);
    const budgetSnapshot = {
      activeTasks: [
        makeTask({ title: title150 }),
        makeTask({ serverId: 'srv-2', title: title220 }),
      ],
      target: {
        serverId: 'srv-1',
        serverName: 'mini',
        label: 'Brain',
        sessionName: 'deck_app_brain',
        state: 'running' as const,
        recentMessages: [
          { role: 'assistant' as const, text: msg225 },
          { role: 'user' as const, text: msg320 },
        ],
      },
    };
    const budgetPopover = buildStatusPopoverPayload({
      locale: 'en',
      surface: 'darwin',
      enabled: true,
      snapshot: budgetSnapshot,
    });
    expect(budgetPopover.payload.tasks[0]?.title).toBe(title150);
    expect(budgetPopover.payload.tasks[1]?.title.length).toBeLessThanOrEqual(180);
    expect(budgetPopover.payload.tasks[1]?.title.endsWith('…')).toBe(true);
    expect(budgetPopover.payload.recentMessages[0]?.text).toBe(msg225);
    expect(budgetPopover.payload.recentMessages[0]?.text.endsWith('FINAL')).toBe(true);
    expect(budgetPopover.payload.recentMessages[1]?.text.length).toBeLessThanOrEqual(280);
    expect(budgetPopover.payload.recentMessages[1]?.text.endsWith('…')).toBe(true);

    const defaultFormatted = formatPcAppStatusSnapshot(budgetSnapshot, 'en');
    expect(defaultFormatted.recentItems[0]?.text.length).toBeLessThanOrEqual(180);
    expect(defaultFormatted.recentItems[0]?.text.endsWith('…')).toBe(true);
  });

  it('widens status popover to 680px with narrow workArea clamping and rejects sub-session targets from status formatting and popover', () => {
    expect(STATUS_POPOVER_WIDTH).toBe(680);

    const wideBounds = computeStatusPopoverBounds({
      anchorBounds: { x: 600, y: 0, width: 140, height: 22 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      height: 360,
    });
    expect(wideBounds.width).toBe(680);

    const narrowBounds = computeStatusPopoverBounds({
      anchorBounds: { x: 300, y: 0, width: 120, height: 22 },
      workArea: { x: 0, y: 25, width: 500, height: 800 },
      height: 360,
    });
    expect(narrowBounds.width).toBe(484);
    expect(narrowBounds.x).toBeGreaterThanOrEqual(8);
    expect(narrowBounds.x + narrowBounds.width).toBeLessThanOrEqual(500 - 8);

    const htmlUri = buildStatusPopoverDataUri(null);
    const decoded = decodeURIComponent(htmlUri.replace(/^data:text\/html;charset=utf-8,/, ''));
    expect(decoded).toContain('max-width: 340px');
    expect(decoded).toContain('max-width: 300px');

    const subTargetSnapshot = {
      activeTasks: [],
      target: {
        serverId: 'srv-1',
        serverName: 'mini',
        sessionName: 'worker_plain_name',
        label: 'Ag3',
        isSub: true,
        state: 'running' as const,
        recentMessages: [{ role: 'assistant' as const, text: 'Secret sub-session log', ts: 99 }],
      },
    };
    const formattedSub = formatPcAppStatusSnapshot(subTargetSnapshot, 'en');
    expect(formattedSub.mode).toBe('idle');
    expect(formattedSub.recentItems).toEqual([]);
    expect(formattedSub.tickerText).not.toContain('Ag3');
    expect(formattedSub.tickerText).not.toContain('Secret sub-session log');

    const popoverSub = buildStatusPopoverPayload({
      locale: 'zh-CN',
      surface: 'darwin',
      enabled: true,
      snapshot: subTargetSnapshot,
    });
    expect(popoverSub.payload.hasSession).toBe(false);
    expect(popoverSub.payload.recentMessages).toEqual([]);

    const mainNameWithSubPrefixSnapshot = {
      activeTasks: [],
      target: {
        serverId: 'srv-1',
        serverName: 'mini',
        sessionName: 'deck_sub_legacy',
        label: 'Ag3',
        isSub: false,
        state: 'running' as const,
        recentMessages: [{ role: 'assistant' as const, text: 'Must be suppressed', ts: 100 }],
      },
    };
    expect(formatPcAppStatusSnapshot(mainNameWithSubPrefixSnapshot, 'en').recentItems).toEqual([]);
  });

  it('disables fullscreen across platforms, uses panel + visibleOnFullScreen on macOS, waits for leave-full-screen before restoring bounds/focus, and handles cancel/close/dispose', () => {
    const createMockWindow = (asyncFullscreenExit = false) => {
      const emitter = new EventEmitter();
      const wcEmitter = new EventEmitter();
      const calls: Array<{ method: string; args: unknown[] }> = [];
      let fullScreen = false;
      let destroyed = false;
      let bounds = { x: 0, y: 0, width: 0, height: 0 };
      const win: StatusPopoverWindowLike = {
        loadURL: () => {},
        show: () => calls.push({ method: 'show', args: [] }),
        focus: () => calls.push({ method: 'focus', args: [] }),
        hide: () => calls.push({ method: 'hide', args: [] }),
        destroy: () => {
          destroyed = true;
          calls.push({ method: 'destroy', args: [] });
        },
        isDestroyed: () => destroyed,
        getBounds: () => bounds,
        setBounds: (next) => {
          bounds = next;
          calls.push({ method: 'setBounds', args: [next] });
        },
        setAlwaysOnTop: (flag, level) => calls.push({ method: 'setAlwaysOnTop', args: [flag, level] }),
        setFullScreenable: (flag) => calls.push({ method: 'setFullScreenable', args: [flag] }),
        setVisibleOnAllWorkspaces: (v, opts) => calls.push({ method: 'setVisibleOnAllWorkspaces', args: [v, opts] }),
        isFullScreen: () => fullScreen,
        setFullScreen: (flag) => {
          if (!asyncFullscreenExit || flag) {
            fullScreen = flag;
          }
          calls.push({ method: 'setFullScreen', args: [flag] });
        },
        on: (ev, fn) => {
          emitter.on(ev, fn);
        },
        webContents: {
          isLoading: () => false,
          once: (ev, fn) => { wcEmitter.once(ev, fn); },
          on: (ev, fn) => { wcEmitter.on(ev, fn); },
          executeJavaScript: async () => undefined,
        },
      };
      return {
        win,
        emitter,
        wcEmitter,
        calls,
        setFullScreenState: (v: boolean) => { fullScreen = v; },
        setDestroyed: (v: boolean) => { destroyed = v; },
        completeLeaveFullScreen: () => {
          fullScreen = false;
          emitter.emit('leave-full-screen');
        },
        getBounds: () => bounds,
        setBoundsRaw: (b: { x: number; y: number; width: number; height: number }) => { bounds = b; },
      };
    };

    // 1. macOS (darwin) popover uses panel window + fullscreen disabled + visibleOnFullScreen
    let darwinOpts: CreateStatusPopoverWindowOptions | null = null;
    const darwinWin = createMockWindow(true);
    const darwinAnchor = { x: 800, y: 0, width: 120, height: 22 };
    const updatedAnchor = { x: 1100, y: 0, width: 120, height: 22 };
    let focusMainCalls = 0;
    const darwinPopover = createPcAppStatusPopover({
      surface: 'darwin',
      iconPath: null,
      getLocale: () => 'en',
      getWorkArea: () => ({ x: 0, y: 25, width: 1440, height: 875 }),
      createWindow: (opts) => {
        darwinOpts = opts;
        return darwinWin.win;
      },
      onFocusMainWindow: () => { focusMainCalls += 1; },
      onSetEnabled: () => {},
    });

    expect(darwinPopover.open(darwinAnchor)).toBe(true);
    expect(darwinOpts).toMatchObject({
      type: 'panel',
      fullscreen: false,
      fullscreenable: false,
      alwaysOnTop: true,
      resizable: false,
    });
    expect(darwinOpts!.width).toBe(STATUS_POPOVER_WIDTH);
    expect(darwinOpts!.height).toBeLessThanOrEqual(STATUS_POPOVER_MAX_HEIGHT);
    expect(darwinWin.getBounds().width).toBe(STATUS_POPOVER_WIDTH);
    expect(darwinWin.getBounds().height).toBeLessThanOrEqual(STATUS_POPOVER_MAX_HEIGHT);

    expect(darwinWin.calls.some((c) => c.method === 'setFullScreenable' && c.args[0] === false)).toBe(true);
    expect(darwinWin.calls.some((c) => (
      c.method === 'setVisibleOnAllWorkspaces'
      && c.args[0] === true
      && (c.args[1] as Record<string, unknown>)?.visibleOnFullScreen === true
      && (c.args[1] as Record<string, unknown>)?.skipTransformProcessType === true
    ))).toBe(true);
    expect(darwinWin.calls.some((c) => c.method === 'setAlwaysOnTop' && c.args[0] === true && c.args[1] === 'pop-up-menu')).toBe(true);

    // Clicking outside hides on blur cleanly
    darwinWin.emitter.emit('blur');
    expect(darwinPopover.isVisible()).toBe(false);

    // Async macOS open() when window is currently fullscreen: requests setFullScreen(false) and DEFERS setBounds/show/focus until leave-full-screen
    darwinWin.setFullScreenState(true);
    darwinWin.setBoundsRaw({ x: 0, y: 0, width: 1440, height: 900 });
    darwinWin.calls.length = 0;
    expect(darwinPopover.open(darwinAnchor)).toBe(true);
    expect(darwinWin.calls.some((c) => c.method === 'setFullScreen' && c.args[0] === false)).toBe(true);
    expect(darwinWin.calls.some((c) => c.method === 'setBounds')).toBe(false);
    expect(darwinWin.calls.some((c) => c.method === 'show')).toBe(false);
    expect(darwinWin.calls.some((c) => c.method === 'focus')).toBe(false);
    expect(darwinPopover.isVisible()).toBe(false);

    // Anchor updates while animation is still leaving fullscreen -> leave-full-screen uses latest anchor bounds, then shows/focuses
    darwinPopover.reposition(updatedAnchor);
    darwinWin.completeLeaveFullScreen();
    expect(darwinWin.calls.some((c) => c.method === 'setBounds')).toBe(true);
    expect(darwinWin.calls.some((c) => c.method === 'show')).toBe(true);
    expect(darwinWin.calls.some((c) => c.method === 'focus')).toBe(true);
    expect(darwinPopover.isVisible()).toBe(true);
    expect(darwinWin.getBounds().width).toBe(STATUS_POPOVER_WIDTH);
    expect(darwinWin.getBounds().height).toBeLessThanOrEqual(STATUS_POPOVER_MAX_HEIGHT);
    expect(darwinWin.getBounds().x).toBeGreaterThan(700);

    // Async enter-full-screen while visible: ignores transient blur during transition, waits for leave-full-screen, then restores compact bounds and re-shows
    darwinWin.setFullScreenState(true);
    darwinWin.setBoundsRaw({ x: 0, y: 0, width: 1440, height: 900 });
    darwinWin.calls.length = 0;
    darwinWin.emitter.emit('enter-full-screen');
    expect(darwinWin.calls.some((c) => c.method === 'setFullScreen' && c.args[0] === false)).toBe(true);
    expect(darwinWin.calls.some((c) => c.method === 'setBounds')).toBe(false);
    expect(darwinWin.calls.some((c) => c.method === 'show')).toBe(false);
    expect(darwinPopover.isVisible()).toBe(false);
    darwinWin.emitter.emit('blur');
    darwinWin.completeLeaveFullScreen();
    expect(darwinWin.calls.some((c) => c.method === 'setBounds')).toBe(true);
    expect(darwinWin.calls.some((c) => c.method === 'show')).toBe(true);
    expect(darwinWin.calls.some((c) => c.method === 'focus')).toBe(true);
    expect(darwinPopover.isVisible()).toBe(true);
    expect(darwinWin.getBounds().width).toBe(STATUS_POPOVER_WIDTH);
    expect(darwinWin.getBounds().height).toBeLessThanOrEqual(STATUS_POPOVER_MAX_HEIGHT);

    // Clicking /focus-main still focuses main window and closes popover
    darwinWin.wcEmitter.emit('will-navigate', { preventDefault: () => {} }, `${STATUS_POPOVER_ACTION_ORIGIN}/focus-main`);
    expect(focusMainCalls).toBe(1);
    expect(darwinPopover.isVisible()).toBe(false);

    // Cancelling via hide() while awaiting leave-full-screen restores compact bounds on completion WITHOUT showing/focusing
    darwinWin.setFullScreenState(true);
    darwinWin.setBoundsRaw({ x: 0, y: 0, width: 1440, height: 900 });
    darwinWin.calls.length = 0;
    darwinPopover.open(darwinAnchor);
    darwinPopover.hide();
    darwinWin.completeLeaveFullScreen();
    expect(darwinWin.calls.some((c) => c.method === 'setBounds')).toBe(true);
    expect(darwinWin.calls.some((c) => c.method === 'show')).toBe(false);
    expect(darwinWin.calls.some((c) => c.method === 'focus')).toBe(false);
    expect(darwinWin.calls.some((c) => c.method === 'hide')).toBe(true);
    expect(darwinPopover.isVisible()).toBe(false);

    // Clicking or disposing while awaiting leave-full-screen drops delayed leave-full-screen cleanly
    darwinWin.setFullScreenState(true);
    darwinWin.calls.length = 0;
    darwinPopover.open(darwinAnchor);
    darwinWin.emitter.emit('closed');
    darwinWin.calls.length = 0;
    darwinWin.completeLeaveFullScreen();
    expect(darwinWin.calls).toHaveLength(0);
    expect(darwinPopover.isVisible()).toBe(false);

    // Early isFullScreen() === false desync on darwin: setFullScreen(false) flips query to false BEFORE leave-full-screen fires
    const desyncWin = createMockWindow(false);
    const desyncPopover = createPcAppStatusPopover({
      surface: 'darwin',
      iconPath: null,
      getLocale: () => 'en',
      getWorkArea: () => ({ x: 0, y: 25, width: 1440, height: 875 }),
      createWindow: () => desyncWin.win,
      onFocusMainWindow: () => {},
      onSetEnabled: () => {},
    });
    expect(desyncPopover.open(darwinAnchor)).toBe(true);
    // Unsolicited leave-full-screen while already open and NOT exiting fullscreen must NOT hide the popover
    desyncWin.calls.length = 0;
    desyncWin.emitter.emit('leave-full-screen');
    expect(desyncPopover.isVisible()).toBe(true);
    expect(desyncWin.calls.some((c) => c.method === 'hide')).toBe(false);
    desyncWin.emitter.emit('blur');

    // Now simulate isFullScreen() flipping to false immediately on setFullScreen(false) while leave-full-screen arrives late
    desyncWin.setFullScreenState(true);
    desyncWin.setBoundsRaw({ x: 0, y: 0, width: 1440, height: 900 });
    desyncWin.calls.length = 0;
    expect(desyncPopover.open(darwinAnchor)).toBe(true);
    expect(desyncWin.win.isFullScreen?.()).toBe(false);
    // Repeated open(updatedAnchor) while leave-full-screen is still pending must keep waiting without duplicate setFullScreen(false)
    expect(desyncPopover.open(updatedAnchor)).toBe(true);
    expect(desyncWin.calls.filter((c) => c.method === 'setFullScreen')).toHaveLength(1);
    expect(desyncWin.calls.some((c) => c.method === 'setBounds')).toBe(false);
    expect(desyncWin.calls.some((c) => c.method === 'show')).toBe(false);
    expect(desyncWin.calls.some((c) => c.method === 'focus')).toBe(false);
    expect(desyncPopover.isVisible()).toBe(false);
    // Delayed leave-full-screen arrives -> presents cleanly at latest anchor and does NOT hide afterward
    desyncWin.calls.length = 0;
    desyncWin.completeLeaveFullScreen();
    expect(desyncWin.calls.some((c) => c.method === 'setBounds')).toBe(true);
    expect(desyncWin.calls.some((c) => c.method === 'show')).toBe(true);
    expect(desyncWin.calls.some((c) => c.method === 'focus')).toBe(true);
    expect(desyncWin.calls.some((c) => c.method === 'hide')).toBe(false);
    expect(desyncPopover.isVisible()).toBe(true);
    expect(desyncWin.getBounds().width).toBe(STATUS_POPOVER_WIDTH);
    expect(desyncWin.getBounds().x).toBeGreaterThan(700);

    // Same desync on enter-full-screen while visible: query flips false immediately, late leave-full-screen still restores bounds & shows cleanly
    desyncWin.setFullScreenState(true);
    desyncWin.setBoundsRaw({ x: 0, y: 0, width: 1440, height: 900 });
    desyncWin.calls.length = 0;
    desyncWin.emitter.emit('enter-full-screen');
    expect(desyncWin.win.isFullScreen?.()).toBe(false);
    expect(desyncWin.calls.some((c) => c.method === 'show')).toBe(false);
    expect(desyncPopover.isVisible()).toBe(false);
    desyncWin.completeLeaveFullScreen();
    expect(desyncWin.calls.some((c) => c.method === 'show')).toBe(true);
    expect(desyncWin.calls.some((c) => c.method === 'hide')).toBe(false);
    expect(desyncPopover.isVisible()).toBe(true);

    const disposeWin = createMockWindow(true);
    const disposePopover = createPcAppStatusPopover({
      surface: 'darwin',
      iconPath: null,
      getLocale: () => 'en',
      getWorkArea: () => ({ x: 0, y: 25, width: 1440, height: 875 }),
      createWindow: () => disposeWin.win,
      onFocusMainWindow: () => {},
      onSetEnabled: () => {},
    });
    disposeWin.setFullScreenState(true);
    disposePopover.open(darwinAnchor);
    disposePopover.dispose();
    disposeWin.calls.length = 0;
    disposeWin.completeLeaveFullScreen();
    expect(disposeWin.calls).toHaveLength(0);

    // 2. Windows (win32) disables fullscreen/fullscreenable without macOS type: 'panel' or setVisibleOnAllWorkspaces
    let winOpts: CreateStatusPopoverWindowOptions | null = null;
    const winWin = createMockWindow(false);
    const winPopover = createPcAppStatusPopover({
      surface: 'win32',
      iconPath: null,
      getLocale: () => 'en',
      getWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1040 }),
      createWindow: (opts) => {
        winOpts = opts;
        return winWin.win;
      },
      onFocusMainWindow: () => {},
      onSetEnabled: () => {},
    });

    expect(winPopover.open({ x: 1400, y: 980, width: 180, height: 34 })).toBe(true);
    expect(winOpts).toMatchObject({
      fullscreen: false,
      fullscreenable: false,
      alwaysOnTop: true,
    });
    expect(winOpts!.type).toBeUndefined();
    expect(winWin.calls.some((c) => c.method === 'setFullScreenable' && c.args[0] === false)).toBe(true);
    expect(winWin.calls.some((c) => c.method === 'setVisibleOnAllWorkspaces')).toBe(false);
    expect(winWin.calls.some((c) => c.method === 'setAlwaysOnTop' && c.args[0] === true && c.args[1] === 'pop-up-menu')).toBe(true);

    // Windows synchronous fullscreen exit still presents immediately without waiting for leave-full-screen
    winWin.emitter.emit('blur');
    winWin.setFullScreenState(true);
    winWin.calls.length = 0;
    expect(winPopover.open({ x: 1400, y: 980, width: 180, height: 34 })).toBe(true);
    expect(winWin.calls.some((c) => c.method === 'setFullScreen' && c.args[0] === false)).toBe(true);
    expect(winWin.calls.some((c) => c.method === 'show')).toBe(true);
    expect(winPopover.isVisible()).toBe(true);
  });

  it('preserves relayOrigin in active tasks and isolates status message modeKey by relayOrigin', () => {
    const tasks = normalizePcAppActiveTasks({
      activeTasks: [
        makeTask({ relayOrigin: 'https://relay-a.example', serverId: 'srv-1', title: 'Task A' }),
        makeTask({ relayOrigin: 'https://relay-b.example', serverId: 'srv-1', title: 'Task B' }),
      ],
    });
    expect(tasks.map((t) => t.relayOrigin)).toEqual(['https://relay-a.example', 'https://relay-b.example']);

    const snapA = formatPcAppStatusSnapshot(
      {
        target: {
          relayOrigin: 'https://relay-a.example',
          serverId: 'srv-1',
          serverName: 'Srv',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'running',
          recentMessages: [{ role: 'assistant', text: 'Reply from A' }],
        },
        activeTasks: [],
      },
      'en',
    );
    const snapB = formatPcAppStatusSnapshot(
      {
        target: {
          relayOrigin: 'https://relay-b.example',
          serverId: 'srv-1',
          serverName: 'Srv',
          sessionName: 'deck_proj_brain',
          label: 'Brain',
          isSub: false,
          state: 'running',
          recentMessages: [{ role: 'assistant', text: 'Reply from B' }],
        },
        activeTasks: [],
      },
      'en',
    );
    expect(snapA.mode).toBe('message');
    expect(snapB.mode).toBe('message');
    expect(snapA.modeKey).not.toBe(snapB.modeKey);
    expect(snapA.modeKey).toContain('https://relay-a.example');
    expect(snapB.modeKey).toContain('https://relay-b.example');
  });
});
