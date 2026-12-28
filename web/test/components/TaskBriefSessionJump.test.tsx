/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskPairStatusPanel, TaskPairStatusPanelHost } from '../../src/components/TaskPairStatusPanel.js';
import { setShareCancelActiveContextGetter } from '../../src/share-cancel-feedback.js';
import { clearGlobalTaskBriefCache } from '../../src/components/GlobalTaskBriefModal.js';
import { globalTaskModeStore, formatTaskJumpQuote } from '../../src/global-task-mode-store.js';
import {
  TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT,
  clearPendingTaskPanelCollapse,
  getPendingTaskPanelCollapse,
  isPendingTaskPanelCollapseConfirmed,
  markPendingTaskPanelCollapseConfirmed,
  nextTaskPanelCollapseNonce,
  readServerWideChoice,
  recordPendingTaskPanelCollapse,
  resetTaskPairPanelMemoryForTests,
  writeServerWideChoice,
  type PendingTaskPanelCollapseTarget,
} from '../../src/task-pair-panel-state.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, optOrValues?: string | Record<string, unknown>) => {
      if (key === 'taskPair.panel_model_separator') return ' · ';
      if (typeof optOrValues === 'string') return optOrValues;
      if (optOrValues && typeof optOrValues === 'object') {
        if (typeof optOrValues.defaultValue === 'string') {
          let text = optOrValues.defaultValue;
          for (const [k, v] of Object.entries(optOrValues)) {
            if (k !== 'defaultValue') {
              text = text.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v));
            }
          }
          return text;
        }
        return `${key}:${JSON.stringify(optOrValues)}`;
      }
      return key;
    },
    i18n: { language: 'zh', resolvedLanguage: 'zh' },
  }),
}));

vi.mock('../../src/components/ChatMarkdown.js', () => ({
  ChatMarkdown: ({ text }: { text: string }) => <div data-testid="mock-chat-markdown">{text}</div>,
}));

const originalMatchMedia = window.matchMedia;
const originalInnerWidth = window.innerWidth;
const originalInnerHeight = window.innerHeight;
const screenDescriptors = {
  width: Object.getOwnPropertyDescriptor(window.screen, 'width'),
  height: Object.getOwnPropertyDescriptor(window.screen, 'height'),
};

type Device = 'phone' | 'desktop' | 'tablet';
function setDevice(device: Device) {
  const isTablet = device === 'tablet';
  const mobile = device === 'phone' || isTablet;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: mobile, media: '', addEventListener: () => {}, removeEventListener: () => {} }),
  });
  const width = device === 'phone' ? 390 : isTablet ? 820 : 1280;
  const height = device === 'phone' ? 844 : isTablet ? 1180 : 1440;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  Object.defineProperty(window.screen, 'width', { configurable: true, value: width });
  Object.defineProperty(window.screen, 'height', { configurable: true, value: height });
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(
    device === 'phone'
      ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'
      : isTablet
        ? 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)'
        : 'Mozilla/5.0 (X11; Linux x86_64)',
  );
}

function ensureExpanded(container: HTMLElement) {
  if (!container.querySelector('.task-pair-status-rows')) {
    const toggle = container.querySelector('.task-pair-status-toggle');
    if (toggle) fireEvent.click(toggle);
  }
}

describe('Task Brief Modal Open Session jump and panel collapse', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    resetTaskPairPanelMemoryForTests();
    clearGlobalTaskBriefCache();
    globalTaskModeStore.setState({ tasks: [], servers: [], brains: [], latestBrainTexts: {} });
    delete (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot;
    setDevice('desktop');
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    resetTaskPairPanelMemoryForTests();
    clearGlobalTaskBriefCache();
    globalTaskModeStore.setState({ tasks: [], servers: [], brains: [], latestBrainTexts: {} });
    delete (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot;
    globalThis.fetch = originalFetch;
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
    for (const key of ['width', 'height'] as const) {
      const descriptor = screenDescriptors[key];
      if (descriptor) Object.defineProperty(window.screen, key, descriptor);
      else delete (window.screen as unknown as Record<string, unknown>)[key];
    }
    vi.restoreAllMocks();
  });

  it('clicking "Open session" in GlobalTaskBriefModal passes taskContext and dispatches collapse event', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/server/srv-1/task-pairs/tsk_jump_1/brief')) {
        return new Response(JSON.stringify({
          ok: true,
          taskId: 'tsk_jump_1',
          brief: '- [x][ ] 1. Do something',
          briefRevision: 'rev-1',
          checklist: { total: 1, implemented: 1, audited: 0 },
          lastAudit: {
            verb: 'REWORK',
            round: 1,
            counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 1,
            findingsCount: 1,
            summary: 'Need rework.',
          },
          updatedAt: 5000,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = {
      serverId: 'srv-1',
      tasks: [
        {
          taskId: 'tsk_jump_1',
          title: 'Jump test task',
          updatedAt: 5000,
          pair: {
            status: 'rework',
            round: 1,
            brain: 'deck_proj_brain',
            executor: 'deck_sub_exec',
            auditor: 'deck_sub_aud',
            lastAudit: {
              verb: 'REWORK',
              round: 1,
              counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
              blocking: ['P0'],
              blockingCount: 1,
              findingsCount: 1,
              summary: 'Need rework.',
            },
          },
        },
      ],
    };

    const navigateSpy = vi.fn();
    const collapseSpy = vi.fn();
    const onNavigate = (e: Event) => navigateSpy((e as CustomEvent).detail);
    const onCollapse = (e: Event) => collapseSpy((e as CustomEvent).type);
    window.addEventListener('deck:navigate', onNavigate);
    window.addEventListener(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT, onCollapse);

    try {
      const view = render(<TaskPairStatusPanel events={[]} serverId="srv-1" />);
      ensureExpanded(view.container);

      // Open audit modal
      fireEvent.click(screen.getByTestId('task-pair-panel-audit-strip-tsk_jump_1'));
      await screen.findByTestId('global-task-brief-hud');

      // Click "Open session"
      const openBtn = screen.getByTestId('global-task-brief-open-session');
      fireEvent.click(openBtn);

      // Verify modal closed
      expect(screen.queryByTestId('global-task-brief-hud')).toBeNull();

      // Verify deck:collapse-task-panel-overlay dispatched
      expect(collapseSpy).toHaveBeenCalledWith(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT);

      // Verify deck:navigate called with full taskContext
      expect(navigateSpy).toHaveBeenCalledWith({
        serverId: 'srv-1',
        session: 'deck_proj_brain',
        preferWorkspaceAggregate: true,
        taskContext: {
          taskId: 'tsk_jump_1',
          title: 'Jump test task',
          status: 'rework',
        },
        taskPanelCollapseNonce: expect.any(Number),
      });
    } finally {
      window.removeEventListener('deck:navigate', onNavigate);
      window.removeEventListener(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT, onCollapse);
    }
  });

  it('TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT collapses mobile fullscreen panel and leaves desktop docked panel open', () => {
    // 1. Desktop docked panel: must NOT collapse
    setDevice('desktop');
    const desktopEvents = [
      {
        eventId: 'e-desktop',
        type: 'task_pair.event',
        ts: Date.now(),
        payload: { taskId: 't-desktop', title: 'Desktop task', toStatus: 'working', executor: 'deck_sub_exec' },
      },
    ] as never[];
    const desktopView = render(<TaskPairStatusPanel events={desktopEvents} serverId="srv-desktop" />);
    ensureExpanded(desktopView.container);
    const desktopPanel = desktopView.container.querySelector('.task-pair-status-panel') as HTMLElement;
    expect(desktopPanel.classList.contains('is-collapsed')).toBe(false);

    // Dispatch collapse event
    act(() => {
      window.dispatchEvent(new CustomEvent(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT));
    });
    // On desktop docked, panel stays OPEN (undisturbed)
    expect(desktopPanel.classList.contains('is-collapsed')).toBe(false);

    cleanup();

    // 2. Mobile fullscreen panel: MUST collapse
    setDevice('phone');
    const host = document.createElement('div');
    host.className = 'chat-main';
    const titlebar = document.createElement('div');
    titlebar.className = 'chat-titlebar';
    host.appendChild(titlebar);
    document.body.appendChild(host);
    const anchorRef = { current: titlebar };
    const mountTarget = document.createElement('div');
    host.appendChild(mountTarget);

    const liveEvents = [
      {
        eventId: 'e-1',
        type: 'task_pair.event',
        ts: Date.now(),
        payload: { taskId: 't-mobile', title: 'Mobile task', toStatus: 'working', executor: 'deck_sub_m' },
      },
    ] as never[];

    try {
      render(
        <TaskPairStatusPanelHost
          events={liveEvents}
          serverId="srv-mobile"
          mobileAnchorRef={anchorRef}
        />,
        { container: mountTarget },
      );
      const mobilePanel = titlebar.querySelector('[data-testid="task-pair-status-panel"]') as HTMLElement;
      expect(mobilePanel.classList.contains('is-collapsed')).toBe(true);

      // Expand to fullscreen
      fireEvent.click(titlebar.querySelector('.task-pair-status-compact') as HTMLElement);
      expect(mobilePanel.classList.contains('is-fullscreen')).toBe(true);
      expect(mobilePanel.classList.contains('is-collapsed')).toBe(false);

      // Dispatch collapse event
      act(() => {
        window.dispatchEvent(new CustomEvent(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT));
      });

      // Mobile fullscreen panel collapsed!
      expect(mobilePanel.classList.contains('is-collapsed')).toBe(true);
      expect(mobilePanel.classList.contains('is-fullscreen')).toBe(false);
    } finally {
      host.remove();
    }
  });

  it('target mobile server with saved expanded panel collapses upon delayed mount after cross-server task jump', async () => {
    setDevice('phone');
    const host = document.createElement('div');
    host.className = 'chat-main';
    const titlebar = document.createElement('div');
    titlebar.className = 'chat-titlebar';
    host.appendChild(titlebar);
    document.body.appendChild(host);
    const anchorRef = { current: titlebar };
    const mountTarget = document.createElement('div');
    host.appendChild(mountTarget);

    // 1. Target server 'srv-2' has saved expanded preference (collapsed: false)
    writeServerWideChoice({ serverId: 'srv-2', mobile: true, collapsed: false });
    expect(readServerWideChoice({ serverId: 'srv-2', mobile: true })).toBe(false);

    // 2. Navigation from another server records pending collapse for srv-2:deck_gamma_brain
    recordPendingTaskPanelCollapse({ serverId: 'srv-2', sessionName: 'deck_gamma_brain' });

    try {
      // 3. Target session panel mounts with NO events initially (delayed snapshot / delayed activity)
      render(
        <TaskPairStatusPanelHost
          events={[]}
          serverId="srv-2"
          sessionName="deck_gamma_brain"
          mobileAnchorRef={anchorRef}
        />,
        { container: mountTarget },
      );

      // Panel is not active yet (waiting for snapshot)
      expect(titlebar.querySelector('[data-testid="task-pair-status-panel"]')).toBeNull();

      // 4. Delayed snapshot arrives for srv-2
      const snapshotDetail = {
        serverId: 'srv-2',
        tasks: [
          {
            taskId: 'tsk_srv2_task',
            title: 'Srv2 Task',
            updatedAt: 5000,
            pair: {
              status: 'working',
              round: 1,
              brain: 'deck_gamma_brain',
              executor: 'deck_sub_exec',
              auditor: 'deck_sub_aud',
            },
          },
        ],
      };
      act(() => {
        window.dispatchEvent(new CustomEvent('supervision:task-pairs', { detail: snapshotDetail }));
      });

      // Panel is now mounted!
      const mobilePanel = titlebar.querySelector('[data-testid="task-pair-status-panel"]') as HTMLElement;
      expect(mobilePanel).toBeTruthy();

      // Crucial assertion: despite srv-2 having saved expanded (false), the pending collapse intent was preserved
      // across the delayed mount and consumed immediately on first render:
      expect(mobilePanel.classList.contains('is-collapsed')).toBe(true);
      expect(mobilePanel.classList.contains('is-fullscreen')).toBe(false);

      // Storage is updated to collapsed (true)
      expect(readServerWideChoice({ serverId: 'srv-2', mobile: true })).toBe(true);
    } finally {
      host.remove();
    }
  });

  it('desktop docked panel remains open upon arrival even when pending collapse target matches', () => {
    setDevice('desktop');
    writeServerWideChoice({ serverId: 'srv-desk', mobile: false, collapsed: false });
    expect(readServerWideChoice({ serverId: 'srv-desk', mobile: false })).toBe(false);
    recordPendingTaskPanelCollapse({ serverId: 'srv-desk', sessionName: 'deck_desk_brain' });

    const desktopEvents = [
      {
        eventId: 'e-desk',
        type: 'task_pair.event',
        ts: Date.now(),
        payload: { taskId: 't-desk', title: 'Desk task', toStatus: 'working', executor: 'deck_sub_exec' },
      },
    ] as never[];

    const desktopView = render(
      <TaskPairStatusPanel
        events={desktopEvents}
        serverId="srv-desk"
        sessionName="deck_desk_brain"
      />,
    );
    const desktopPanel = desktopView.container.querySelector('.task-pair-status-panel') as HTMLElement;
    expect(desktopPanel).toBeTruthy();
    // Desktop docked is NOT covering, so it remains open (is-collapsed is false)
    expect(desktopPanel.classList.contains('is-collapsed')).toBe(false);
  });

  it('single click expands mobile panel after jump from an already-open panel (no swallowed click)', () => {
    setDevice('phone');
    const host = document.createElement('div');
    host.className = 'chat-main';
    const titlebar = document.createElement('div');
    titlebar.className = 'chat-titlebar';
    host.appendChild(titlebar);
    document.body.appendChild(host);
    const anchorRef = { current: titlebar };
    const mountTarget = document.createElement('div');
    host.appendChild(mountTarget);

    const liveEvents = [
      {
        eventId: 'e-1',
        type: 'task_pair.event',
        ts: Date.now(),
        payload: { taskId: 't-mobile', title: 'Mobile task', toStatus: 'working', executor: 'deck_sub_m' },
      },
    ] as never[];

    try {
      render(
        <TaskPairStatusPanelHost
          events={liveEvents}
          serverId="srv-mobile"
          sessionName="deck_main"
          mobileAnchorRef={anchorRef}
        />,
        { container: mountTarget },
      );
      const mobilePanel = titlebar.querySelector('[data-testid="task-pair-status-panel"]') as HTMLElement;
      expect(mobilePanel).toBeTruthy();

      // Initially expand to fullscreen
      const toggle = titlebar.querySelector('.task-pair-status-compact') as HTMLElement;
      fireEvent.click(toggle);
      expect(mobilePanel.classList.contains('is-fullscreen')).toBe(true);
      expect(mobilePanel.classList.contains('is-collapsed')).toBe(false);

      // Now navigation happens in the same session with a collapse intent nonce
      const collapseNonce = 12345;
      recordPendingTaskPanelCollapse({ serverId: 'srv-mobile', sessionName: 'deck_main', nonce: collapseNonce });
      act(() => {
        window.dispatchEvent(new CustomEvent(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT, { detail: { nonce: collapseNonce } }));
      });

      // Panel is collapsed
      expect(mobilePanel.classList.contains('is-collapsed')).toBe(true);
      expect(mobilePanel.classList.contains('is-fullscreen')).toBe(false);

      // Crucial assertion: exactly ONE click on the toggle must expand the panel immediately!
      fireEvent.click(titlebar.querySelector('.task-pair-status-compact') as HTMLElement);
      expect(mobilePanel.classList.contains('is-fullscreen')).toBe(true);
      expect(mobilePanel.classList.contains('is-collapsed')).toBe(false);
    } finally {
      host.remove();
    }
  });

  it('single click expands mobile panel after jump from an already-collapsed panel (no swallowed click)', () => {
    setDevice('phone');
    const host = document.createElement('div');
    host.className = 'chat-main';
    const titlebar = document.createElement('div');
    titlebar.className = 'chat-titlebar';
    host.appendChild(titlebar);
    document.body.appendChild(host);
    const anchorRef = { current: titlebar };
    const mountTarget = document.createElement('div');
    host.appendChild(mountTarget);

    // Initial state: panel is already collapsed
    writeServerWideChoice({ serverId: 'srv-mobile-col', mobile: true, collapsed: true });

    const liveEvents = [
      {
        eventId: 'e-1',
        type: 'task_pair.event',
        ts: Date.now(),
        payload: { taskId: 't-mobile-col', title: 'Mobile task col', toStatus: 'working', executor: 'deck_sub_m' },
      },
    ] as never[];

    try {
      render(
        <TaskPairStatusPanelHost
          events={liveEvents}
          serverId="srv-mobile-col"
          sessionName="deck_main"
          mobileAnchorRef={anchorRef}
        />,
        { container: mountTarget },
      );
      const mobilePanel = titlebar.querySelector('[data-testid="task-pair-status-panel"]') as HTMLElement;
      expect(mobilePanel.classList.contains('is-collapsed')).toBe(true);

      // Now navigation happens to this already-collapsed session
      const collapseNonce = 54321;
      recordPendingTaskPanelCollapse({ serverId: 'srv-mobile-col', sessionName: 'deck_main', nonce: collapseNonce });
      act(() => {
        window.dispatchEvent(new CustomEvent(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT, { detail: { nonce: collapseNonce } }));
      });

      // Panel remains collapsed
      expect(mobilePanel.classList.contains('is-collapsed')).toBe(true);

      // Crucial assertion: a single click on the toggle MUST expand it on first try (not swallowed by unconsumed intent!)
      fireEvent.click(titlebar.querySelector('.task-pair-status-compact') as HTMLElement);
      expect(mobilePanel.classList.contains('is-fullscreen')).toBe(true);
      expect(mobilePanel.classList.contains('is-collapsed')).toBe(false);
    } finally {
      host.remove();
    }
  });

  it('wide mobile tablet (820px) main session panel with saved expanded state remains expanded upon delayed mount and does not overwrite storage', async () => {
    setDevice('tablet');
    const host = document.createElement('div');
    host.className = 'chat-main';
    const titlebar = document.createElement('div');
    titlebar.className = 'chat-titlebar';
    host.appendChild(titlebar);
    document.body.appendChild(host);
    const anchorRef = { current: titlebar };
    const mountTarget = document.createElement('div');
    host.appendChild(mountTarget);

    // 1. Target server 'srv-tablet' has saved expanded preference (collapsed: false)
    writeServerWideChoice({ serverId: 'srv-tablet', mobile: true, collapsed: false });
    expect(readServerWideChoice({ serverId: 'srv-tablet', mobile: true })).toBe(false);

    // 2. Navigation records pending collapse for srv-tablet:deck_gamma_brain
    const collapseNonce = 99887;
    recordPendingTaskPanelCollapse({ serverId: 'srv-tablet', sessionName: 'deck_gamma_brain', nonce: collapseNonce });

    try {
      // 3. Mount host waiting for delayed snapshot
      render(
        <TaskPairStatusPanelHost
          events={[]}
          serverId="srv-tablet"
          sessionName="deck_gamma_brain"
          mobileAnchorRef={anchorRef}
        />,
        { container: mountTarget },
      );

      // Panel is not active yet
      expect(host.querySelector('[data-testid="task-pair-status-panel"]')).toBeNull();

      // 4. Delayed snapshot arrives
      const snapshotDetail = {
        serverId: 'srv-tablet',
        tasks: [
          {
            taskId: 'tsk_tablet_task',
            title: 'Tablet Task',
            updatedAt: 6000,
            pair: {
              status: 'working',
              round: 1,
              brain: 'deck_gamma_brain',
              executor: 'deck_sub_exec',
              auditor: 'deck_sub_aud',
            },
          },
        ],
      };
      act(() => {
        window.dispatchEvent(new CustomEvent('supervision:task-pairs', { detail: snapshotDetail }));
      });

      // Panel is now mounted!
      const panel = host.querySelector('[data-testid="task-pair-status-panel"]') as HTMLElement;
      expect(panel).toBeTruthy();

      // Crucial assertion: On 820px tablet main session, panel docks side-by-side and is NOT covering!
      // It must remain expanded (is-collapsed is false, is-fullscreen is false, is-overlay is false), NOT forced collapsed!
      expect(panel.classList.contains('is-collapsed')).toBe(false);
      expect(panel.classList.contains('is-fullscreen')).toBe(false);
      expect(panel.classList.contains('is-overlay')).toBe(false);

      // Crucial assertion: localStorage remains expanded (false), NOT overwritten to true!
      expect(readServerWideChoice({ serverId: 'srv-tablet', mobile: true })).toBe(false);
    } finally {
      host.remove();
    }
  });

  it('multi-panel sequential mounting where non-target mounts first does not consume intent, target consumes and collapses', async () => {
    setDevice('phone');
    // Ensure both servers start with expanded preference
    writeServerWideChoice({ serverId: 'srv-other', mobile: true, collapsed: false });
    writeServerWideChoice({ serverId: 'srv-target', mobile: true, collapsed: false });

    // Non-target host and anchor
    const hostOther = document.createElement('div');
    hostOther.className = 'chat-main';
    const titlebarOther = document.createElement('div');
    titlebarOther.className = 'chat-titlebar';
    hostOther.appendChild(titlebarOther);
    document.body.appendChild(hostOther);
    const anchorRefOther = { current: titlebarOther };
    const mountTargetOther = document.createElement('div');
    hostOther.appendChild(mountTargetOther);

    // Target host and anchor
    const hostTarget = document.createElement('div');
    hostTarget.className = 'chat-main';
    const titlebarTarget = document.createElement('div');
    titlebarTarget.className = 'chat-titlebar';
    hostTarget.appendChild(titlebarTarget);
    document.body.appendChild(hostTarget);
    const anchorRefTarget = { current: titlebarTarget };
    const mountTargetTarget = document.createElement('div');
    hostTarget.appendChild(mountTargetTarget);

    const otherEvents = [
      {
        eventId: 'e-other',
        type: 'task_pair.event',
        ts: Date.now(),
        payload: { taskId: 't-other', title: 'Other task', toStatus: 'working', executor: 'deck_sub_other' },
      },
    ] as never[];
    const targetEvents = [
      {
        eventId: 'e-target',
        type: 'task_pair.event',
        ts: Date.now(),
        payload: { taskId: 't-target', title: 'Target task', toStatus: 'working', executor: 'deck_sub_target' },
      },
    ] as never[];

    const collapseNonce = nextTaskPanelCollapseNonce();
    recordPendingTaskPanelCollapse({ serverId: 'srv-target', sessionName: 'deck_target', nonce: collapseNonce });

    let nonTargetConsumedNonce: number | undefined;
    let targetConsumedNonce: number | undefined;

    try {
      // 1. Mount non-target panel first
      render(
        <TaskPairStatusPanelHost
          events={otherEvents}
          serverId="srv-other"
          sessionName="deck_other"
          mobileAnchorRef={anchorRefOther}
          onPendingCollapseConsumed={(n) => { nonTargetConsumedNonce = n; }}
        />,
        { container: mountTargetOther },
      );

      // Trigger collapse overlay broadcast (as happens during navigation)
      act(() => {
        window.dispatchEvent(new CustomEvent(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT));
      });

      // Crucial assertion: non-target listener MUST NOT consume the target collapse intent
      expect(nonTargetConsumedNonce).toBeUndefined();
      expect(isPendingTaskPanelCollapseConfirmed(collapseNonce)).toBe(false);
      expect(getPendingTaskPanelCollapse()?.nonce).toBe(collapseNonce);

      // 2. Mount target panel second
      render(
        <TaskPairStatusPanelHost
          events={targetEvents}
          serverId="srv-target"
          sessionName="deck_target"
          mobileAnchorRef={anchorRefTarget}
          onPendingCollapseConsumed={(n) => { targetConsumedNonce = n; }}
        />,
        { container: mountTargetTarget },
      );

      const targetPanel = titlebarTarget.querySelector('[data-testid="task-pair-status-panel"]') as HTMLElement;
      expect(targetPanel).toBeTruthy();

      // Crucial assertion: target panel consumes intent and is collapsed
      expect(targetPanel.classList.contains('is-collapsed')).toBe(true);
      expect(targetPanel.classList.contains('is-fullscreen')).toBe(false);
      expect(targetConsumedNonce).toBe(collapseNonce);
      expect(isPendingTaskPanelCollapseConfirmed(collapseNonce)).toBe(true);
      expect(getPendingTaskPanelCollapse()).toBeNull();
    } finally {
      hostOther.remove();
      hostTarget.remove();
    }
  });

  it('target consumes intent, user expands, switch away and return: panel remains expanded and does not re-collapse', async () => {
    setDevice('phone');
    const host = document.createElement('div');
    host.className = 'chat-main';
    const titlebar = document.createElement('div');
    titlebar.className = 'chat-titlebar';
    host.appendChild(titlebar);
    document.body.appendChild(host);
    const anchorRef = { current: titlebar };
    const mountTarget = document.createElement('div');
    host.appendChild(mountTarget);

    const liveEvents = [
      {
        eventId: 'e-1',
        type: 'task_pair.event',
        ts: Date.now(),
        payload: { taskId: 't-remount', title: 'Remount task', toStatus: 'working', executor: 'deck_sub_exec' },
      },
    ] as never[];

    // 1. Record pending collapse intent for target session
    const collapseNonce = nextTaskPanelCollapseNonce();
    recordPendingTaskPanelCollapse({ serverId: 'srv-remount', sessionName: 'deck_target', nonce: collapseNonce });

    let activeSession = 'deck_target';
    let pendingCollapseOverlayState: PendingTaskPanelCollapseTarget | null = {
      serverId: 'srv-remount',
      sessionName: 'deck_target',
      nonce: collapseNonce,
    };

    const onConsumed = (nonce?: number) => {
      markPendingTaskPanelCollapseConfirmed(nonce);
      clearPendingTaskPanelCollapse(nonce);
      if (nonce === undefined || pendingCollapseOverlayState?.nonce === nonce) {
        pendingCollapseOverlayState = null;
      }
    };

    try {
      // 2. Mount target panel with collapse intent
      const { rerender } = render(
        <TaskPairStatusPanelHost
          events={liveEvents}
          serverId="srv-remount"
          sessionName={activeSession}
          mobileAnchorRef={anchorRef}
          pendingCollapseOverlay={pendingCollapseOverlayState}
          onPendingCollapseConsumed={onConsumed}
        />,
        { container: mountTarget },
      );

      const panel = titlebar.querySelector('[data-testid="task-pair-status-panel"]') as HTMLElement;
      expect(panel).toBeTruthy();

      // 3. Target panel consumed intent and collapsed
      expect(panel.classList.contains('is-collapsed')).toBe(true);
      expect(panel.classList.contains('is-fullscreen')).toBe(false);
      expect(isPendingTaskPanelCollapseConfirmed(collapseNonce)).toBe(true);
      expect(pendingCollapseOverlayState).toBeNull();

      // 4. User clicks toggle to expand panel to fullscreen
      fireEvent.click(titlebar.querySelector('.task-pair-status-compact') as HTMLElement);
      expect(panel.classList.contains('is-fullscreen')).toBe(true);
      expect(panel.classList.contains('is-collapsed')).toBe(false);

      // 5. User switches away to another session ('deck_other')
      activeSession = 'deck_other';
      clearPendingTaskPanelCollapse();
      rerender(
        <TaskPairStatusPanelHost
          events={[]}
          serverId="srv-remount"
          sessionName={activeSession}
          mobileAnchorRef={anchorRef}
          pendingCollapseOverlay={pendingCollapseOverlayState}
          onPendingCollapseConsumed={onConsumed}
        />,
      );

      // 6. User switches back to target session ('deck_target')
      activeSession = 'deck_target';
      rerender(
        <TaskPairStatusPanelHost
          events={liveEvents}
          serverId="srv-remount"
          sessionName={activeSession}
          mobileAnchorRef={anchorRef}
          pendingCollapseOverlay={pendingCollapseOverlayState}
          onPendingCollapseConsumed={onConsumed}
        />,
      );

      // 7. Crucial assertion: Target panel remains expanded as user left it, NOT re-collapsed by the old nonce!
      const panelAfterReturn = titlebar.querySelector('[data-testid="task-pair-status-panel"]') as HTMLElement;
      expect(panelAfterReturn.classList.contains('is-fullscreen')).toBe(true);
      expect(panelAfterReturn.classList.contains('is-collapsed')).toBe(false);
    } finally {
      host.remove();
    }
  });

  it('formatTaskJumpQuote generates consistent task quote prefix', () => {
    const quoteZh = formatTaskJumpQuote('修复登录重试问题', 'zh');
    expect(quoteZh).toBe('[关于任务「修复登录重试问题」]');

    const quoteEn = formatTaskJumpQuote('Fix login retry issue', 'en');
    expect(quoteEn).toBe('[Regarding task "Fix login retry issue"]');
  });

  it('snapshots owning target scope at render time instead of reading mutated global active context on click', () => {
    let activeCtx: { serverId: string; externalRelayOrigin: string | null; accountUserId: string | null } = {
      serverId: 'srv-1',
      externalRelayOrigin: null,
      accountUserId: 'user-a',
    };
    const unregister = setShareCancelActiveContextGetter(() => activeCtx);
    const navEvents: CustomEvent[] = [];
    const onNavigate = (e: Event) => navEvents.push(e as CustomEvent);
    window.addEventListener('deck:navigate', onNavigate);
    try {
      const { container } = render(
        <TaskPairStatusPanel
          serverId="srv-1"
          events={[{
            eventId: 'ev-pair-snapshot',
            sessionId: 'deck_brain',
            ts: 1000,
            seq: 1,
            epoch: 1,
            type: 'task_pair.event',
            payload: {
              taskId: 'tsk_snapshot',
              title: 'Snapshot scope test',
              toStatus: 'working',
              executor: 'deck_sub_exec',
              auditor: 'deck_sub_audit',
              startedAt: 1000,
              updatedAt: 1000,
            },
          }] as never[]}
        />,
      );
      ensureExpanded(container);
      // Simulate switching global active context to colliding external relay on same serverId
      activeCtx = {
        serverId: 'srv-1',
        externalRelayOrigin: 'https://relay-b.example',
        accountUserId: null,
      };
      const sessionBtn = container.querySelector('.task-pair-status-session[data-session-name="deck_sub_exec"]') as HTMLButtonElement;
      expect(sessionBtn).toBeTruthy();
      fireEvent.click(sessionBtn);
      expect(navEvents).toHaveLength(1);
      expect(navEvents[0]!.detail).toMatchObject({
        serverId: 'srv-1',
        session: 'deck_sub_exec',
        externalRelayOrigin: null,
        accountUserId: 'user-a',
      });
    } finally {
      window.removeEventListener('deck:navigate', onNavigate);
      unregister();
    }
  });
});
