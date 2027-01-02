/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import type { OrgDispatchRecord } from '@shared/org-dispatches.js';
import type { OrgUnitRecord } from '@shared/org-units.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (key === 'opcHub.dispatchStrip.extraCount') return `+${params?.count}`;
      return key;
    },
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

const mockUnits: OrgUnitRecord[] = [
  {
    id: 'ou_hq',
    userId: 'u1',
    parentId: null,
    kind: 'group',
    name: 'Chairman Office',
    description: null,
    headServerId: 'srv-1',
    headSessionKey: 'deck_hq_brain',
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'ou_ops',
    userId: 'u1',
    parentId: 'ou_hq',
    kind: 'department',
    name: 'Ops Dept',
    description: null,
    headServerId: 'srv-1',
    headSessionKey: 'deck_ops_brain',
    sortOrder: 1,
    createdAt: 1,
    updatedAt: 1,
  },
];

let mockDispatches: OrgDispatchRecord[] = [];

vi.mock('../src/stores/org-units-store.js', () => ({
  useOrgUnitsSnapshot: () => ({ units: mockUnits, loading: false, loaded: true, error: null }),
}));

vi.mock('../src/stores/org-dispatches-store.js', () => ({
  useOrgDispatches: () => ({ dispatches: mockDispatches, loading: false, loaded: true, error: null }),
}));

import { OrgDispatchChatStrip } from '../src/components/opc/OrgDispatchChatStrip.js';
import { stripDispatchPreviewMarkdown } from '../src/components/opc/OrgDispatchChatCard.js';
import { __resetOpcHubStoreForTests, registerOpcAppBridge } from '../src/stores/opc-hub-store.js';
import {
  __resetOpcSessionRuntimeStoreForTests,
  publishOpcSessionRuntimes,
  resolveOpcSessionLiveRuntime,
} from '../src/stores/opc-session-runtime-store.js';

function makeDispatch(overrides: Partial<OrgDispatchRecord> = {}): OrgDispatchRecord {
  return {
    id: 'row-1',
    userId: 'u1',
    dispatchId: 'disp-1',
    fromUnitId: 'ou_hq',
    targetUnitId: 'ou_ops',
    targetUnitName: 'Ops Dept',
    fromServerId: 'srv-1',
    fromSessionKey: 'deck_hq_brain',
    targetServerId: 'srv-1',
    targetSessionKey: 'deck_ops_brain',
    title: 'Check production alerts',
    summary: '**Priority 1**: inspect `nginx` logs and report back.\n## Details\n- Item A\n- Item B',
    resultSummary: null,
    taskId: null,
    status: 'dispatched',
    deliveredAt: 2000,
    completedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe('OrgDispatchChatStrip', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetOpcHubStoreForTests();
    __resetOpcSessionRuntimeStoreForTests();
    mockDispatches = [];
  });

  afterEach(() => {
    cleanup();
    __resetOpcHubStoreForTests();
    __resetOpcSessionRuntimeStoreForTests();
  });

  it('defaults to collapsed single-line bar, uses live runtime for in_progress, expands/collapses, and jumps cleanly', () => {
    const jumpSpy = vi.fn();
    registerOpcAppBridge({
      jumpToSession: jumpSpy,
      getSessionLiveRuntime: (_serverId, sessionName) => (
        sessionName === 'deck_ops_brain'
          ? { sessionOnline: true, sessionBusy: true }
          : undefined
      ),
    });
    mockDispatches = [
      makeDispatch(),
      makeDispatch({ id: 'row-2', dispatchId: 'disp-2', title: 'Audit backups', updatedAt: 2100 }),
    ];

    const { getByTestId, queryByTestId } = render(
      <OrgDispatchChatStrip serverId="srv-1" sessionName="deck_hq_brain" />,
    );

    const strip = getByTestId('org-dispatch-chat-strip');
    expect(strip.getAttribute('data-expanded')).toBe('false');
    expect(queryByTestId('org-dispatch-strip-panel')).toBeNull();
    expect(getByTestId('org-dispatch-strip-count').textContent).toBe('+1');
    // Live runtime drives in_progress instead of being stuck on pending_verify.
    expect(getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.in_progress');
    expect(getByTestId('org-dispatch-strip-bar').textContent).not.toContain('opcHub.dispatchStatus.pending_verify');

    // Quick jump works directly from collapsed bar.
    fireEvent.click(getByTestId('org-dispatch-strip-jump'));
    expect(jumpSpy).toHaveBeenCalledWith('srv-1', 'deck_ops_brain');

    // Expanding shows compact cards with stripped markdown.
    fireEvent.click(getByTestId('org-dispatch-strip-toggle'));
    expect(strip.getAttribute('data-expanded')).toBe('true');
    const panel = getByTestId('org-dispatch-strip-panel');
    expect(panel.textContent).toContain('Priority 1: inspect nginx logs');
    expect(panel.textContent).not.toContain('**Priority 1**');
    expect(panel.textContent).not.toContain('## Details');
    expect(stripDispatchPreviewMarkdown('**Bold** `code` [link](https://example.com)')).toBe('Bold code link');
  });

  it('persists dismiss across remounts and re-surfaces when a dispatch updates or a new dispatch arrives', () => {
    registerOpcAppBridge({
      getSessionLiveRuntime: () => ({ sessionOnline: true }),
    });
    mockDispatches = [makeDispatch({ dispatchId: 'disp-x', updatedAt: 1000 })];

    const first = render(<OrgDispatchChatStrip serverId="srv-1" sessionName="deck_hq_brain" />);
    expect(first.queryByTestId('org-dispatch-chat-strip')).not.toBeNull();
    fireEvent.click(first.getByTestId('org-dispatch-strip-dismiss'));
    expect(first.queryByTestId('org-dispatch-chat-strip')).toBeNull();
    first.unmount();

    // Same revision stays dismissed after remount.
    const second = render(<OrgDispatchChatStrip serverId="srv-1" sessionName="deck_hq_brain" />);
    expect(second.queryByTestId('org-dispatch-chat-strip')).toBeNull();
    second.unmount();

    // Updated dispatch revision (e.g., needsDecision or newer updatedAt) re-surfaces automatically.
    mockDispatches = [makeDispatch({ dispatchId: 'disp-x', updatedAt: 2000, needsDecision: true })];
    const third = render(<OrgDispatchChatStrip serverId="srv-1" sessionName="deck_hq_brain" />);
    expect(third.queryByTestId('org-dispatch-chat-strip')).not.toBeNull();
    expect(third.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.needs_decision');
  });

  it('falls back to pending_verify when runtime is offline/undelivered and hides when all dispatches are terminal', () => {
    registerOpcAppBridge({});
    mockDispatches = [makeDispatch({ deliveredAt: null })];
    const { getByTestId, rerender, queryByTestId } = render(
      <OrgDispatchChatStrip serverId="srv-1" sessionName="deck_hq_brain" />,
    );
    expect(getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');

    mockDispatches = [makeDispatch({ status: 'completed' })];
    rerender(<OrgDispatchChatStrip serverId="srv-1" sessionName="deck_hq_brain" />);
    expect(queryByTestId('org-dispatch-chat-strip')).toBeNull();
  });

  it('counts and dismisses all 4+ active dispatches (not just rendered 3) and resets expanded state when emptied', () => {
    registerOpcAppBridge({});
    mockDispatches = [
      makeDispatch({ id: 'r1', dispatchId: 'd1', title: 'Task 1', updatedAt: 4000 }),
      makeDispatch({ id: 'r2', dispatchId: 'd2', title: 'Task 2', updatedAt: 3000 }),
      makeDispatch({ id: 'r3', dispatchId: 'd3', title: 'Task 3', updatedAt: 2000 }),
      makeDispatch({ id: 'r4', dispatchId: 'd4', title: 'Task 4', updatedAt: 1000 }),
    ];

    const view = render(<OrgDispatchChatStrip serverId="srv-1" sessionName="deck_hq_brain" />);
    expect(view.getByTestId('org-dispatch-strip-count').textContent).toBe('+3');

    // Dismissing all from collapsed bar must hide ALL 4 items including #4.
    fireEvent.click(view.getByTestId('org-dispatch-strip-dismiss'));
    expect(view.queryByTestId('org-dispatch-chat-strip')).toBeNull();
    view.unmount();

    // Remount stays empty (item #4 must NOT resurface).
    const remounted = render(<OrgDispatchChatStrip serverId="srv-1" sessionName="deck_hq_brain" />);
    expect(remounted.queryByTestId('org-dispatch-chat-strip')).toBeNull();
    remounted.unmount();

    // Dismissing the last single card while expanded resets expanded=false for future arrivals.
    localStorage.clear();
    mockDispatches = [makeDispatch({ id: 'r9', dispatchId: 'd9', title: 'Solo task', updatedAt: 5000 })];
    const solo = render(<OrgDispatchChatStrip serverId="srv-1" sessionName="deck_hq_brain" />);
    fireEvent.click(solo.getByTestId('org-dispatch-strip-toggle'));
    expect(solo.getByTestId('org-dispatch-chat-strip').getAttribute('data-expanded')).toBe('true');
    fireEvent.click(solo.getByTestId('org-dispatch-card-dismiss'));
    expect(solo.queryByTestId('org-dispatch-chat-strip')).toBeNull();

    // New dispatch arrives on the same mounted instance -> must start collapsed.
    mockDispatches = [makeDispatch({ id: 'r10', dispatchId: 'd10', title: 'New task', updatedAt: 6000 })];
    solo.rerender(<OrgDispatchChatStrip serverId="srv-1" sessionName="deck_hq_brain" />);
    expect(solo.getByTestId('org-dispatch-chat-strip').getAttribute('data-expanded')).toBe('false');
  });

  it('reactively updates badges on live runtime transitions with unchanged dispatch array and enforces host/server isolation', () => {
    registerOpcAppBridge({
      getSessionLiveRuntime: (sid, name) => resolveOpcSessionLiveRuntime(sid, name),
    });
    const stableDispatches = [makeDispatch({ dispatchId: 'disp-live', deliveredAt: 2000 })];
    mockDispatches = stableDispatches;

    // Initial: no runtime snapshot -> pending_verify.
    const view = render(<OrgDispatchChatStrip serverId="srv-1" sessionName="deck_hq_brain" />);
    expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');

    // Host online with missing session -> MUST NOT be inferred online.
    act(() => {
      publishOpcSessionRuntimes({
        activeServerId: 'srv-1',
        servers: [{ id: 'srv-1', status: 'online' }],
        sessions: [],
        subSessions: [],
      });
    });
    expect(resolveOpcSessionLiveRuntime('srv-1', 'deck_ops_brain')).toEqual({
      sessionOnline: false,
      sessionBusy: false,
      targetUnstarted: true,
    });
    expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');

    // Target session transitions to running -> badge updates to in_progress with SAME dispatch reference.
    act(() => {
      publishOpcSessionRuntimes({
        activeServerId: 'srv-1',
        servers: [{ id: 'srv-1', status: 'online' }],
        sessions: [{ name: 'deck_ops_brain', state: 'running' }],
        subSessions: [
          { serverId: 'srv-1', sessionName: 'deck_sub_shared', state: 'running' },
          { serverId: 'srv-2', sessionName: 'deck_sub_shared', state: 'stopped' },
        ],
      });
    });
    expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.in_progress');
    expect(resolveOpcSessionLiveRuntime('srv-1', 'deck_sub_shared')).toEqual({ sessionOnline: true, sessionBusy: true });
    expect(resolveOpcSessionLiveRuntime('srv-2', 'deck_sub_shared')).toEqual({ sessionOnline: false, sessionBusy: false });

    // Host goes offline while session still reports running -> MUST clear sessionBusy.
    act(() => {
      publishOpcSessionRuntimes({
        activeServerId: 'srv-1',
        servers: [{ id: 'srv-1', status: 'offline' }],
        sessions: [{ name: 'deck_ops_brain', state: 'running' }],
        subSessions: [],
      });
    });
    expect(resolveOpcSessionLiveRuntime('srv-1', 'deck_ops_brain')).toEqual({
      sessionOnline: false,
      sessionBusy: false,
    });
    expect(view.getByTestId('org-dispatch-strip-bar').textContent).toContain('opcHub.dispatchStatus.pending_verify');
  });
});
