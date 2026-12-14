import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PC_APP_ACTIVE_TASK_STAGES as SHARED_STAGES,
  PC_APP_STATUS_ACTIVE_TASKS_MAX as SHARED_TASKS_MAX,
  PC_APP_STATUS_LABEL_MAX_CHARS as SHARED_LABEL_MAX,
  PC_APP_STATUS_SERVER_NAME_MAX_CHARS as SHARED_SERVER_MAX,
  PC_APP_STATUS_TITLE_MAX_CHARS as SHARED_TITLE_MAX,
} from '../../../shared/pc-voice-global.js';
import type { MenuItemOptionsLike } from '../src/menu.js';
import {
  createPcAppMacosMenuBarTicker,
  type MacosTrayLike,
} from '../src/macos-menu-bar-ticker.js';
import {
  clampWinStatusPillPosition,
  defaultWinStatusPillPosition,
  formatPcAppStatusSnapshot,
  measureDisplayWidth,
  normalizePcAppActiveTasks,
  PC_APP_ACTIVE_TASK_STAGES,
  PC_APP_STATUS_ACTIVE_TASKS_MAX,
  PC_APP_STATUS_LABEL_MAX_CHARS,
  PC_APP_STATUS_SERVER_NAME_MAX_CHARS,
  PC_APP_STATUS_TITLE_MAX_CHARS,
  PcAppStatusTickerStore,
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

  it('matches shared/pc-voice-global.ts status ticker constants', () => {
    expect(PC_APP_ACTIVE_TASK_STAGES).toEqual(SHARED_STAGES);
    expect(PC_APP_STATUS_ACTIVE_TASKS_MAX).toBe(SHARED_TASKS_MAX);
    expect(PC_APP_STATUS_TITLE_MAX_CHARS).toBe(SHARED_TITLE_MAX);
    expect(PC_APP_STATUS_LABEL_MAX_CHARS).toBe(SHARED_LABEL_MAX);
    expect(PC_APP_STATUS_SERVER_NAME_MAX_CHARS).toBe(SHARED_SERVER_MAX);
  });

  it('normalizes activeTasks safely, filters terminal rows, strips raw tsk_ IDs, and caps at 20 sorted by priority', () => {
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
    expect(normalized).toHaveLength(20);
    expect(normalized[0]?.stage).toBe('blocked');
    expect(normalized[1]?.stage).toBe('rework');
    expect(normalized.some((t) => t.title.includes('tsk_'))).toBe(false);
    expect(normalized.every((t) => !t.title.includes('\n'))).toBe(true);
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

  it('drives macOS Tray scrolling, dropdown menu, mode switching, toggle persistence, and clean timer disposal', () => {
    vi.useFakeTimers();
    const titles: string[] = [];
    const tooltips: string[] = [];
    const builtTemplates: MenuItemOptionsLike[][] = [];
    const createdTrays: Array<MacosTrayLike & { destroyed: boolean }> = [];
    const focusSpy = vi.fn();
    const toggleSpy = vi.fn();

    const store = new PcAppStatusTickerStore(tempDir);
    const ticker = createPcAppMacosMenuBarTicker({
      platform: 'darwin',
      store,
      iconPath: path.join(tempDir, 'missing-icon.png'),
      getLocale: () => 'zh-CN',
      maxCols: 24,
      intervalMs: 200,
      createTray: () => {
        const fake: MacosTrayLike & { destroyed: boolean } = {
          destroyed: false,
          setTitle: (title) => { titles.push(title); },
          setToolTip: (tip) => { tooltips.push(tip); },
          setContextMenu: () => {},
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
    expect(titles[titles.length - 1]).toBe('IM.codes · 待命');

    // Push 2 cross-machine tasks exceeding 24 cols -> menu updates and timer scrolls without splitting chars
    ticker.setSnapshot({
      target: {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        sessionName: 'deck_a_brain',
        label: 'Ag2',
        isSub: false,
        state: 'idle',
        recentMessages: [{ role: 'assistant', text: 'Fallback msg' }],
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
          status: 'rework',
          stage: 'rework',
          round: 2,
          checklistImplemented: 2,
          checklistTotal: 3,
        }),
      ],
    });
    const latestMenu = builtTemplates[builtTemplates.length - 1]!;
    expect(latestMenu[0]?.label).toContain('活跃任务 (2)');
    expect(latestMenu[1]?.label).toContain('[k1-srv/Ag2] 修复CI回归任务');
    expect(latestMenu[1]?.label).toContain('执行中 (3/4)');
    latestMenu[1]?.click?.();
    expect(focusSpy).toHaveBeenCalledTimes(1);

    const beforeScrollLen = titles.length;
    vi.advanceTimersByTime(2_000);
    expect(titles.length).toBeGreaterThan(beforeScrollLen);

    // Tasks finish (0 active) -> immediately switches to recent message mode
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
    });
    expect(tooltips[tooltips.length - 1]).toContain('Done!');

    // Toggle off via dropdown menu -> destroys Tray & persists disabled
    const toggleItem = builtTemplates[builtTemplates.length - 1]!.find((m) => m.id === 'tray:toggle-ticker');
    toggleItem?.click?.();
    expect(ticker.isEnabled()).toBe(false);
    expect(createdTrays[0]?.destroyed).toBe(true);
    expect(store.load()?.enabled).toBe(false);
    expect(toggleSpy).toHaveBeenCalledWith(false);

    // Toggle back on -> creates new Tray and renders current snapshot immediately, then scrolls 'Done!' into view
    const titleStartIdx = titles.length;
    ticker.setEnabled(true);
    expect(createdTrays).toHaveLength(2);
    expect(tooltips[tooltips.length - 1]).toContain('Done!');
    vi.advanceTimersByTime(3_000);
    expect(titles.slice(titleStartIdx).join('\n')).toContain('Done!');

    ticker.dispose();
    expect(createdTrays[1]?.destroyed).toBe(true);
    const titleCountAtDispose = titles.length;
    vi.advanceTimersByTime(2_000);
    expect(titles.length).toBe(titleCountAtDispose);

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

  it('renders XSS-safe Windows status pill HTML and manages focus-free window, drag clamping, click-focus, and close toggle', async () => {
    const htmlDataUri = buildWinStatusPillDataUri(path.join(tempDir, 'missing.png'));
    const html = decodeURIComponent(htmlDataUri.replace('data:text/html;charset=utf-8,', ''));
    expect(html).toContain('textContent');
    expect(html).not.toContain('innerHTML');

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

    // Updating tasks pushes sanitized JSON payload without recreating window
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
    });
    expect(createdWindows).toHaveLength(1);
    const lastScript = win.scripts[win.scripts.length - 1]!;
    expect(lastScript).toContain('<script>alert(1)</script>'); // passed as JSON string arg to textContent setter
    expect(lastScript).toContain('"dot":"passed"');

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
});
