/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/preact';
import {
  PRIMARY_SURFACES,
  buildAllOnlineWorkPlanSessions,
  findMissingOnlineWorkPlanServerIds,
  resolvePrimarySurfaceOverlaySelector,
  resolvePrimarySurfacePinchTarget,
  resolvePrimarySurfaceSwipeDirection,
  resolvePrimarySurfaceSwipeTarget,
  type PrimarySurface,
} from '../src/primary-surface-navigation.js';
import { hasDomBlockingOverlay } from '../src/keyboard-shortcuts.js';
import { canHandleMobileNavigationGesture } from '../src/mobile-navigation-gestures.js';
import {
  hasPinchBlockingOverlay,
  useTaskModePinchGesture,
} from '../src/task-mode-pinch-gesture.js';
import {
  canReserveTaskModeSwipeStart,
  hasHorizontallyScrollableAncestor,
  useTaskModeSwipeGesture,
  type SwipeGestureProgress,
} from '../src/task-mode-swipe-gesture.js';
import enLocale from '../src/i18n/locales/en.json';
import zhCNLocale from '../src/i18n/locales/zh-CN.json';
import zhTWLocale from '../src/i18n/locales/zh-TW.json';
import esLocale from '../src/i18n/locales/es.json';
import ruLocale from '../src/i18n/locales/ru.json';
import jaLocale from '../src/i18n/locales/ja.json';
import koLocale from '../src/i18n/locales/ko.json';

interface TouchPointInit {
  identifier?: number;
  clientX: number;
  clientY: number;
  target?: EventTarget | null;
}

function makeTouchList(points: TouchPointInit[]): TouchList {
  const list = points.map((p, idx) => ({
    identifier: p.identifier ?? idx,
    clientX: p.clientX,
    clientY: p.clientY,
    target: p.target ?? document.body,
  })) as unknown as Touch[];
  const touchList = list as unknown as TouchList & Record<number, Touch>;
  Object.defineProperty(touchList, 'item', {
    value: (i: number) => list[i] ?? null,
    configurable: true,
  });
  return touchList;
}

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  touches: TouchPointInit[],
  changedTouches: TouchPointInit[] = touches,
): TouchEvent {
  const evt = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  Object.defineProperty(evt, 'touches', { value: makeTouchList(touches), configurable: true });
  Object.defineProperty(evt, 'targetTouches', { value: makeTouchList(touches), configurable: true });
  Object.defineProperty(evt, 'changedTouches', { value: makeTouchList(changedTouches), configurable: true });
  target.dispatchEvent(evt);
  return evt;
}

describe('primary-surface-navigation', () => {
  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('resolves all 6 circular swipe transitions and directions deterministically', () => {
    expect(resolvePrimarySurfaceSwipeTarget('workspace', 1)).toBe('task_mode');
    expect(resolvePrimarySurfaceSwipeTarget('workspace', -1)).toBe('work_reports');
    expect(resolvePrimarySurfaceSwipeTarget('task_mode', -1)).toBe('workspace');
    expect(resolvePrimarySurfaceSwipeTarget('task_mode', 1)).toBe('work_reports');
    expect(resolvePrimarySurfaceSwipeTarget('work_reports', 1)).toBe('workspace');
    expect(resolvePrimarySurfaceSwipeTarget('work_reports', -1)).toBe('task_mode');

    expect(resolvePrimarySurfaceSwipeDirection('workspace', 'task_mode')).toBe('enter');
    expect(resolvePrimarySurfaceSwipeDirection('workspace', 'work_reports')).toBe('enter');
    expect(resolvePrimarySurfaceSwipeDirection('task_mode', 'workspace')).toBe('exit');
    expect(resolvePrimarySurfaceSwipeDirection('work_reports', 'workspace')).toBe('exit');
    expect(resolvePrimarySurfaceSwipeDirection('task_mode', 'work_reports')).toBe('switch');
    expect(resolvePrimarySurfaceSwipeDirection('work_reports', 'task_mode')).toBe('switch');

    expect(resolvePrimarySurfacePinchTarget('workspace')).toBe('task_mode');
    expect(resolvePrimarySurfacePinchTarget('task_mode')).toBe('workspace');
    expect(resolvePrimarySurfacePinchTarget('work_reports')).toBe('workspace');

    expect(resolvePrimarySurfaceOverlaySelector('workspace')).toBeNull();
    expect(resolvePrimarySurfaceOverlaySelector('task_mode')).toBe('.global-task-mode-overlay');
    expect(resolvePrimarySurfaceOverlaySelector('work_reports')).toBe('.work-reports-overlay');
  });

  it('aggregates non-incognito sessions across all online servers with deterministic order and dedup', () => {
    const result = buildAllOnlineWorkPlanSessions({
      selectedServerId: 'srv_a',
      selectedServerName: 'Alpha (Current)',
      activeSessions: [
        { name: 'deck_app_brain', label: 'Alpha Brain', project: 'app', projectDir: '/srv/app' },
        { name: 'deck_secret_incog', label: 'Incognito', project: 'secret', projectDir: '/secret', incognito: true },
      ],
      servers: [
        { id: 'srv_c', name: 'Gamma', online: true },
        { id: 'srv_off', name: 'Offline Node', online: false },
        { id: 'srv_a', name: 'Alpha', online: false },
        { id: 'srv_b', name: 'Beta', remark: 'Beta Lab', online: true },
      ],
      serverOrder: ['srv_b', 'srv_c'],
      brains: [
        // Duplicate of selected active session — must keep active session's projectDir.
        { serverId: 'srv_a', serverName: 'Alpha', serverOnline: true, sessionName: 'deck_app_brain', projectName: 'app', label: 'Duplicate Brain' },
        // Offline non-selected server — must be excluded.
        { serverId: 'srv_off', serverName: 'Offline Node', serverOnline: false, sessionName: 'deck_off_brain', projectName: 'off', label: 'Off' },
        // Incognito brain — must be excluded.
        { serverId: 'srv_b', serverName: 'Beta', serverOnline: true, sessionName: 'deck_b_incog', projectName: 'inc', label: 'Inc', incognito: true },
        // Valid online brain on srv_b (will get projectDir enriched from fetchedSessionsByServer).
        { serverId: 'srv_b', serverName: 'Beta', serverOnline: true, sessionName: 'deck_b_brain', projectName: 'beta', label: 'Beta Brain' },
      ],
      fetchedSessionsByServer: {
        srv_b: [
          { name: 'deck_b_brain', project_name: 'beta', project_dir: '/beta/repo', label: 'Beta Brain' },
          { name: 'deck_b_w1', project_name: 'beta', project_dir: '/beta/w1', label: 'Beta Worker' },
        ],
        srv_c: [
          { name: 'deck_c_brain', project_name: 'gamma', project_dir: '/gamma/repo', label: 'Gamma Brain' },
          { name: 'deck_c_incog', project_name: 'gamma', incognito: true },
        ],
      },
    });

    expect(result).toEqual([
      {
        serverId: 'srv_a',
        serverName: 'Alpha (Current)',
        sessionName: 'deck_app_brain',
        sessionLabel: 'Alpha Brain',
        projectName: 'app',
        projectDir: '/srv/app',
      },
      {
        serverId: 'srv_b',
        serverName: 'Beta Lab',
        sessionName: 'deck_b_brain',
        sessionLabel: 'Beta Brain',
        projectName: 'beta',
        projectDir: '/beta/repo',
      },
      {
        serverId: 'srv_b',
        serverName: 'Beta Lab',
        sessionName: 'deck_b_w1',
        sessionLabel: 'Beta Worker',
        projectName: 'beta',
        projectDir: '/beta/w1',
      },
      {
        serverId: 'srv_c',
        serverName: 'Gamma',
        sessionName: 'deck_c_brain',
        sessionLabel: 'Gamma Brain',
        projectName: 'gamma',
        projectDir: '/gamma/repo',
      },
    ]);

    expect(findMissingOnlineWorkPlanServerIds({
      selectedServerId: 'srv_a',
      servers: [
        { id: 'srv_a', name: 'Alpha', online: true },
        { id: 'srv_b', name: 'Beta', online: true },
        { id: 'srv_c', name: 'Gamma', online: true },
        { id: 'srv_d', name: 'Delta', online: true },
        { id: 'srv_off', name: 'Offline', online: false },
      ],
      serverOrder: ['srv_d', 'srv_c'],
      brains: [
        { serverId: 'srv_b', serverOnline: true },
      ],
      fetchedSessionsByServer: {
        srv_c: [],
      },
    })).toEqual(['srv_d']);

    expect(buildAllOnlineWorkPlanSessions({
      selectedServerId: null,
      activeSessions: [],
      servers: [],
      brains: [],
    })).toEqual([]);
  });

  it('ignores closed aria-hidden/hidden drawers in hasDomBlockingOverlay while blocking open drawers and modals', () => {
    const overlay = document.createElement('div');
    overlay.className = 'work-reports-overlay';
    const content = document.createElement('div');
    content.className = 'wr-content';
    overlay.appendChild(content);

    // Closed WorkReportDetailDrawer DOM (matches WorkReportDetailDrawer.tsx:606-615)
    const closedReportBackdrop = document.createElement('div');
    closedReportBackdrop.className = 'work-report-drawer-backdrop';
    closedReportBackdrop.setAttribute('aria-hidden', 'true');
    const closedReportAside = document.createElement('aside');
    closedReportAside.className = 'work-report-drawer-panel';
    closedReportAside.setAttribute('role', 'dialog');
    closedReportAside.setAttribute('aria-modal', 'true');
    closedReportBackdrop.appendChild(closedReportAside);
    overlay.appendChild(closedReportBackdrop);

    // Closed WorkPlanDetailDrawer DOM (matches WorkPlanDetailDrawer.tsx:851-860)
    const closedPlanBackdrop = document.createElement('div');
    closedPlanBackdrop.className = 'work-report-drawer-backdrop';
    closedPlanBackdrop.setAttribute('aria-hidden', 'true');
    const closedPlanAside = document.createElement('aside');
    closedPlanAside.className = 'work-report-drawer-panel';
    closedPlanAside.setAttribute('role', 'dialog');
    closedPlanAside.setAttribute('aria-modal', 'true');
    closedPlanBackdrop.appendChild(closedPlanAside);
    overlay.appendChild(closedPlanBackdrop);

    // Closed modal inside [hidden]
    const hiddenModal = document.createElement('div');
    hiddenModal.setAttribute('hidden', '');
    const hiddenDialog = document.createElement('div');
    hiddenDialog.setAttribute('role', 'dialog');
    hiddenDialog.setAttribute('aria-modal', 'true');
    hiddenModal.appendChild(hiddenDialog);
    overlay.appendChild(hiddenModal);

    document.body.appendChild(overlay);

    expect(hasDomBlockingOverlay(document)).toBe(false);
    expect(hasPinchBlockingOverlay(document)).toBe(false);
    expect(canReserveTaskModeSwipeStart(
      content,
      [{ identifier: 1, clientX: 200, clientY: 200, target: content }],
      { enabled: true, inTaskMode: true, activeSurface: 'work_reports', document, viewportWidth: 390 },
    )).toBe(true);
    // Mobile tab/server navigation must still be blocked inside .work-reports-overlay
    expect(canHandleMobileNavigationGesture(content, { isMobile: true, document })).toBe(false);

    // Opening WorkReportDetailDrawer must block swipes & pinches
    closedReportBackdrop.classList.add('is-open');
    closedReportBackdrop.setAttribute('aria-hidden', 'false');
    expect(hasDomBlockingOverlay(document)).toBe(true);
    expect(hasPinchBlockingOverlay(document)).toBe(true);
    expect(canReserveTaskModeSwipeStart(
      content,
      [{ identifier: 1, clientX: 200, clientY: 200, target: content }],
      { enabled: true, inTaskMode: true, activeSurface: 'work_reports', document, viewportWidth: 390 },
    )).toBe(false);
    expect(canHandleMobileNavigationGesture(closedReportBackdrop, { isMobile: true, document })).toBe(false);

    // Closing drawer restores swipes; opening .work-plan-modal-backdrop.is-open blocks again
    closedReportBackdrop.classList.remove('is-open');
    closedReportBackdrop.setAttribute('aria-hidden', 'true');
    expect(hasPinchBlockingOverlay(document)).toBe(false);

    const planModal = document.createElement('div');
    planModal.className = 'work-plan-modal-backdrop is-open';
    document.body.appendChild(planModal);
    expect(hasPinchBlockingOverlay(document)).toBe(true);
    expect(canReserveTaskModeSwipeStart(
      content,
      [{ identifier: 1, clientX: 200, clientY: 200, target: content }],
      { enabled: true, inTaskMode: true, activeSurface: 'work_reports', document, viewportWidth: 390 },
    )).toBe(false);
    expect(canHandleMobileNavigationGesture(planModal, { isMobile: true, document })).toBe(false);
  });

  it('drives all 6 circular swipes, yields to horizontal scrollers, and pinches work_reports -> workspace', () => {
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    let surface: PrimarySurface = PRIMARY_SURFACES.WORKSPACE;
    const switches: PrimarySurface[] = [];
    const progressEvents: Array<SwipeGestureProgress | null> = [];

    function Harness({ currentSurface }: { currentSurface: PrimarySurface }) {
      useTaskModeSwipeGesture({
        enabled: true,
        activeSurface: currentSurface,
        onSwitchSurface: (target) => {
          switches.push(target);
          surface = target;
        },
        onSwipeProgress: (state) => {
          progressEvents.push(state);
        },
      });
      useTaskModePinchGesture({
        enabled: true,
        activeSurface: currentSurface,
        onSwitchSurface: (target) => {
          switches.push(target);
          surface = target;
        },
      });

      if (currentSurface === 'workspace') {
        return h('div', { class: 'workspace-pane', 'data-testid': 'ws' });
      }
      if (currentSurface === 'task_mode') {
        return h('div', { class: 'global-task-mode-overlay', 'data-testid': 'tm' }, [
          h('div', { class: 'tm-body', 'data-testid': 'tm-body' }),
        ]);
      }
      return h('div', { class: 'work-reports-overlay', 'data-testid': 'wr' }, [
        h('div', { class: 'wr-body', 'data-testid': 'wr-body' }),
        h('div', { class: 'wr-hscroll', 'data-testid': 'wr-hscroll', style: { overflowX: 'auto' } }, [
          h('div', { class: 'wr-hscroll-child', 'data-testid': 'wr-hscroll-child' }),
        ]),
        // Closed drawer must NOT block swipes or pinches
        h('div', { class: 'work-report-drawer-backdrop', 'aria-hidden': 'true' }, [
          h('aside', { class: 'work-report-drawer-panel', role: 'dialog', 'aria-modal': 'true' }),
        ]),
      ]);
    }

    const view = render(h(Harness, { currentSurface: surface }));

    // 1. workspace left edge -> task_mode
    act(() => {
      const el = view.getByTestId('ws');
      dispatchTouch(el, 'touchstart', [{ identifier: 1, clientX: 20, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchmove', [{ identifier: 1, clientX: 160, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchend', []);
    });
    expect(switches.at(-1)).toBe('task_mode');
    expect(progressEvents.at(-1)).toEqual({
      active: false,
      direction: 'enter',
      swipeSign: 1,
      fromSurface: 'workspace',
      targetSurface: 'task_mode',
      progress: 1,
      armed: true,
      triggered: true,
    });

    // 2. task_mode swipe right -> work_reports
    view.rerender(h(Harness, { currentSurface: surface }));
    act(() => {
      const el = view.getByTestId('tm-body');
      dispatchTouch(el, 'touchstart', [{ identifier: 2, clientX: 120, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchmove', [{ identifier: 2, clientX: 260, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchend', []);
    });
    expect(switches.at(-1)).toBe('work_reports');
    expect(progressEvents.at(-1)).toMatchObject({ direction: 'switch', swipeSign: 1, fromSurface: 'task_mode', targetSurface: 'work_reports', triggered: true });

    // Horizontal scroller inside work_reports yields instead of hijacking swipe
    view.rerender(h(Harness, { currentSurface: surface }));
    const hScroll = view.getByTestId('wr-hscroll');
    const hScrollChild = view.getByTestId('wr-hscroll-child');
    const wrOverlay = view.getByTestId('wr');
    Object.defineProperty(hScroll, 'clientWidth', { value: 200, configurable: true });
    Object.defineProperty(hScroll, 'scrollWidth', { value: 500, configurable: true });
    expect(hasHorizontallyScrollableAncestor(hScrollChild, wrOverlay)).toBe(true);
    const countBefore = switches.length;
    act(() => {
      dispatchTouch(hScrollChild, 'touchstart', [{ identifier: 3, clientX: 260, clientY: 300, target: hScrollChild }]);
      dispatchTouch(hScrollChild, 'touchmove', [{ identifier: 3, clientX: 80, clientY: 300, target: hScrollChild }]);
      dispatchTouch(hScrollChild, 'touchend', []);
    });
    expect(switches.length).toBe(countBefore);

    // 3. work_reports swipe right -> workspace
    act(() => {
      const el = view.getByTestId('wr-body');
      dispatchTouch(el, 'touchstart', [{ identifier: 4, clientX: 100, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchmove', [{ identifier: 4, clientX: 240, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchend', []);
    });
    expect(switches.at(-1)).toBe('workspace');
    expect(progressEvents.at(-1)).toMatchObject({ direction: 'exit', swipeSign: 1, fromSurface: 'work_reports', targetSurface: 'workspace', triggered: true });

    // 4. workspace right edge -> work_reports
    view.rerender(h(Harness, { currentSurface: surface }));
    act(() => {
      const el = view.getByTestId('ws');
      dispatchTouch(el, 'touchstart', [{ identifier: 5, clientX: 375, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchmove', [{ identifier: 5, clientX: 230, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchend', []);
    });
    expect(switches.at(-1)).toBe('work_reports');
    expect(progressEvents.at(-1)).toMatchObject({ direction: 'enter', swipeSign: -1, fromSurface: 'workspace', targetSurface: 'work_reports', triggered: true });

    // 5. work_reports swipe left -> task_mode
    view.rerender(h(Harness, { currentSurface: surface }));
    act(() => {
      const el = view.getByTestId('wr-body');
      dispatchTouch(el, 'touchstart', [{ identifier: 6, clientX: 280, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchmove', [{ identifier: 6, clientX: 120, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchend', []);
    });
    expect(switches.at(-1)).toBe('task_mode');
    expect(progressEvents.at(-1)).toMatchObject({ direction: 'switch', swipeSign: -1, fromSurface: 'work_reports', targetSurface: 'task_mode', triggered: true });

    // 6. task_mode swipe left -> workspace
    view.rerender(h(Harness, { currentSurface: surface }));
    act(() => {
      const el = view.getByTestId('tm-body');
      dispatchTouch(el, 'touchstart', [{ identifier: 7, clientX: 280, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchmove', [{ identifier: 7, clientX: 120, clientY: 300, target: el }]);
      dispatchTouch(el, 'touchend', []);
    });
    expect(switches.at(-1)).toBe('workspace');
    expect(progressEvents.at(-1)).toMatchObject({ direction: 'exit', swipeSign: -1, fromSurface: 'task_mode', targetSurface: 'workspace', triggered: true });

    // Two-finger pinch inside work_reports returns to workspace (even with closed aria-hidden drawer mounted)
    surface = 'work_reports';
    view.rerender(h(Harness, { currentSurface: surface }));
    act(() => {
      const el = view.getByTestId('wr-body');
      dispatchTouch(el, 'touchstart', [
        { identifier: 10, clientX: 60, clientY: 300, target: el },
        { identifier: 11, clientX: 320, clientY: 300, target: el },
      ]);
      dispatchTouch(el, 'touchmove', [
        { identifier: 10, clientX: 150, clientY: 300, target: el },
        { identifier: 11, clientX: 230, clientY: 300, target: el },
      ]);
      dispatchTouch(el, 'touchend', []);
    });
    expect(switches.at(-1)).toBe('workspace');
  });

  it('provides all 6 target-surface taskMode swipe labels across all 7 locales', () => {
    const requiredKeys = [
      'swipe_to_task_mode_keep',
      'swipe_to_task_mode_release',
      'swipe_to_work_reports_keep',
      'swipe_to_work_reports_release',
      'swipe_to_workspace_keep',
      'swipe_to_workspace_release',
    ] as const;
    const locales = {
      en: enLocale,
      'zh-CN': zhCNLocale,
      'zh-TW': zhTWLocale,
      es: esLocale,
      ru: ruLocale,
      ja: jaLocale,
      ko: koLocale,
    };
    for (const [name, locale] of Object.entries(locales)) {
      const taskMode = (locale as { taskMode?: Record<string, string> }).taskMode ?? {};
      for (const key of requiredKeys) {
        expect(typeof taskMode[key], `${name}.taskMode.${key}`).toBe('string');
        expect(taskMode[key]!.trim().length, `${name}.taskMode.${key} non-empty`).toBeGreaterThan(0);
      }
    }
  });
});
