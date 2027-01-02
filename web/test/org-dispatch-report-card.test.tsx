/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import {
  formatOrgDispatchReportMessage,
  parseOrgDispatchReportMessage,
} from '@shared/org-dispatches.js';
import type { OrgUnitRecord } from '@shared/org-units.js';
import { buildCollabInboundMessageText } from '@shared/cross-server-collab.js';
import { parseCollabInboundMessage } from '@shared/cross-server-collab-markers.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (params && Object.keys(params).length > 0) return `${key}:${JSON.stringify(params)}`;
      return key;
    },
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

let mockUnits: OrgUnitRecord[] = [];
vi.mock('../src/stores/org-units-store.js', () => ({
  useOrgUnitsSnapshot: () => ({ units: mockUnits, loading: false, loaded: true, error: null }),
}));

import { CollabMessageCard } from '../src/components/CollabMessageCard.js';
import {
  OrgDepartmentReplySlot,
  OrgDispatchReportCard,
  resolveDirectDepartmentReplyUnit,
} from '../src/components/opc/OrgDispatchReportCard.js';
import { extractOrgDispatchPreviewFromMessage } from '../src/components/opc/org-dispatch-display.js';
import { __resetOpcHubStoreForTests, registerOpcAppBridge } from '../src/stores/opc-hub-store.js';

describe('OrgDispatchReportCard & OrgDepartmentReplyCard', () => {
  beforeEach(() => {
    __resetOpcHubStoreForTests();
    mockUnits = [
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
        id: 'ou_eng',
        userId: 'u1',
        parentId: 'ou_hq',
        kind: 'department',
        name: 'Engineering Dept',
        description: null,
        headServerId: 'srv-1',
        headSessionKey: 'deck_eng_brain',
        sortOrder: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
  });

  afterEach(() => {
    cleanup();
    __resetOpcHubStoreForTests();
  });

  it('renders upward [OrgDispatchReport] as structured card, hides protocol boilerplate until expanded, and jumps cleanly', () => {
    const jumpSpy = vi.fn();
    registerOpcAppBridge({ jumpToSession: jumpSpy });

    const raw = formatOrgDispatchReportMessage({
      dispatchId: 'od_secret_42',
      targetUnitId: 'ou_eng',
      targetUnitName: 'Engineering Dept',
      title: 'Production rollout complete',
      status: 'completed',
      needsDecision: false,
      resultSummary: 'All **3 replicas** healthy.\nNo rollback needed.',
      taskId: 'tsk_abc123',
    });
    const parsed = parseOrgDispatchReportMessage(raw);
    expect(parsed).not.toBeNull();

    const { getByTestId, queryByTestId } = render(
      <OrgDispatchReportCard
        parsed={parsed!}
        currentServerId="srv-1"
        leadingSender={{ sessionName: 'deck_eng_brain', label: 'Eng' }}
        eventId="evt-rep-1"
      />,
    );

    const card = getByTestId('org-dispatch-report-card');
    expect(card.getAttribute('data-badge')).toBe('completed');
    expect(getByTestId('org-dispatch-report-sender').textContent).toBe('Engineering Dept');
    expect(getByTestId('org-dispatch-report-sender').textContent).not.toContain('ou_eng');
    expect(getByTestId('org-dispatch-report-sender').textContent).not.toContain('deck_eng_brain');
    expect(getByTestId('org-dispatch-report-title').textContent).toBe('Production rollout complete');
    expect(getByTestId('org-dispatch-report-summary').textContent).toContain('3 replicas');
    expect(card.textContent).not.toContain('Do not re-dispatch on this report');
    expect(card.textContent).not.toContain('od_secret_42');
    expect(queryByTestId('org-dispatch-report-protocol-panel')).toBeNull();

    fireEvent.click(getByTestId('org-dispatch-report-jump-btn'));
    expect(jumpSpy).toHaveBeenCalledWith('srv-1', 'deck_eng_brain');

    fireEvent.click(getByTestId('org-dispatch-report-protocol-toggle'));
    const panel = getByTestId('org-dispatch-report-protocol-panel');
    expect(panel.textContent).toContain('od_secret_42');
    expect(panel.textContent).toContain('ou_eng');
    expect(panel.textContent).toContain('tsk_abc123');
  });

  it('renders cross-server [OrgDispatchReport] with distinct status badges, resolved department name, and full raw details', () => {
    const completedReport = formatOrgDispatchReportMessage({
      dispatchId: 'od_x_done',
      targetUnitId: 'ou_eng',
      targetUnitName: 'Engineering Dept',
      title: 'Shared title',
      status: 'completed',
      needsDecision: false,
      resultSummary: 'Same summary.',
      taskId: 'tsk_done_1',
    });
    const decisionReport = formatOrgDispatchReportMessage({
      dispatchId: 'od_x_1',
      targetUnitId: 'ou_eng',
      targetUnitName: 'Engineering Dept',
      title: 'Shared title',
      status: 'dispatched',
      needsDecision: true,
      resultSummary: 'Same summary.',
      taskId: 'tsk_dec_1',
    });
    const wrap = (body: string, msgId: string) => parseCollabInboundMessage(buildCollabInboundMessageText({
      messageId: msgId,
      correlationId: `c-${msgId}`,
      fromServerId: 'srv-2',
      fromServerName: 'Mini',
      fromSession: 'deck_eng_brain',
      fromProject: 'eng',
      body,
    } as Parameters<typeof buildCollabInboundMessageText>[0]))!;

    const doneCollab = wrap(completedReport, 'm-done');
    const decCollab = wrap(decisionReport, 'm-dec');

    const doneView = render(<CollabMessageCard message={doneCollab} eventId="evt-c-done" />);
    expect(doneView.getByTestId('org-dispatch-report-meta').getAttribute('data-badge')).toBe('completed');
    expect(doneView.getByTestId('org-dispatch-report-status').textContent).toBe('opcHub.dispatchStatus.completed');
    expect(doneView.getByTestId('org-dispatch-report-sender').textContent).toBe('Engineering Dept');
    expect(doneView.container.textContent).not.toContain('Do not re-dispatch on this report');
    expect(doneView.container.textContent).not.toContain('od_x_done');
    doneView.unmount();

    const decView = render(<CollabMessageCard message={decCollab} eventId="evt-c-dec" />);
    expect(decView.getByTestId('org-dispatch-report-meta').getAttribute('data-badge')).toBe('needs_decision');
    expect(decView.getByTestId('org-dispatch-report-status').textContent).toBe('opcHub.dispatchStatus.needs_decision');
    expect(decView.getByTestId('org-dispatch-report-sender').textContent).toBe('Engineering Dept');
    expect(decView.getByTestId('org-dispatch-report-title').textContent).toBe('Shared title');
    expect(decView.getByTestId('org-dispatch-report-summary').textContent).toContain('Same summary.');
    expect(decView.container.textContent).not.toContain('Do not re-dispatch on this report');
    expect(decView.queryByTestId('org-dispatch-report-protocol-raw')).toBeNull();

    // Expanding collab details surfaces full protocol metadata & raw report body.
    fireEvent.click(decView.getByText('collab.card.show_details'));
    const rawBlock = decView.getByTestId('org-dispatch-report-protocol-raw');
    expect(rawBlock.textContent).toContain('od_x_1');
    expect(rawBlock.textContent).toContain('From Unit: Engineering Dept (ou_eng)');
    expect(rawBlock.textContent).toContain('Status: needs_decision');
    expect(rawBlock.textContent).toContain('Task ID: tsk_dec_1');
    expect(rawBlock.textContent).toContain('Do not re-dispatch on this report');

    // Preview helper formats both raw report and cross-server wrapped report cleanly.
    const rawEnvelope = buildCollabInboundMessageText({
      messageId: 'm1',
      correlationId: 'c1',
      fromServerId: 'srv-2',
      fromServerName: 'Mini',
      fromSession: 'deck_eng_brain',
      fromProject: 'eng',
      body: decisionReport,
    } as Parameters<typeof buildCollabInboundMessageText>[0]);
    expect(extractOrgDispatchPreviewFromMessage(decisionReport)).toBe(
      'Engineering Dept: Shared title — Same summary.',
    );
    expect(extractOrgDispatchPreviewFromMessage(rawEnvelope)).toBe(
      'Engineering Dept: Shared title — Same summary.',
    );
  });

  it('strictly scopes direct department replies to same-server upward hierarchy, preserves trailing reply cards, and never leaks raw protocol on empty prose', () => {
    const jumpSpy = vi.fn();
    registerOpcAppBridge({ jumpToSession: jumpSpy });

    // Add a sibling unit and a same-name unit on another server.
    mockUnits = [
      ...mockUnits,
      {
        id: 'ou_fin',
        userId: 'u1',
        parentId: 'ou_hq',
        kind: 'department',
        name: 'Finance Dept',
        description: null,
        headServerId: 'srv-1',
        headSessionKey: 'deck_fin_brain',
        sortOrder: 2,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'ou_eng_other',
        userId: 'u1',
        parentId: 'ou_hq',
        kind: 'department',
        name: 'Remote Eng Dept',
        description: null,
        headServerId: 'srv-2',
        headSessionKey: 'deck_worker_same',
        sortOrder: 3,
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    // Child -> HQ matches.
    expect(resolveDirectDepartmentReplyUnit(mockUnits, {
      senderServerId: 'srv-1',
      senderSessionName: 'deck_eng_brain',
      currentServerId: 'srv-1',
      currentSessionName: 'deck_hq_brain',
    })?.id).toBe('ou_eng');

    // Same-name session on srv-1 must NEVER match unit registered on srv-2.
    expect(resolveDirectDepartmentReplyUnit(mockUnits, {
      senderServerId: 'srv-1',
      senderSessionName: 'deck_worker_same',
      currentServerId: 'srv-1',
      currentSessionName: 'deck_hq_brain',
    })).toBeNull();

    // Downward (HQ -> child), lateral sibling (eng -> fin), and self-echo all return null.
    expect(resolveDirectDepartmentReplyUnit(mockUnits, {
      senderServerId: 'srv-1',
      senderSessionName: 'deck_hq_brain',
      currentServerId: 'srv-1',
      currentSessionName: 'deck_eng_brain',
    })).toBeNull();
    expect(resolveDirectDepartmentReplyUnit(mockUnits, {
      senderServerId: 'srv-1',
      senderSessionName: 'deck_eng_brain',
      currentServerId: 'srv-1',
      currentSessionName: 'deck_fin_brain',
    })).toBeNull();
    expect(resolveDirectDepartmentReplyUnit(mockUnits, {
      senderServerId: 'srv-1',
      senderSessionName: 'deck_eng_brain',
      currentServerId: 'srv-1',
      currentSessionName: 'deck_eng_brain',
    })).toBeNull();

    // Registered subordinate unit -> renders department reply card AND trailingReplyCard.
    const sub = render(
      <OrgDepartmentReplySlot
        leadingSender={{ sessionName: 'deck_eng_brain', label: 'Eng' }}
        currentServerId="srv-1"
        currentSessionName="deck_hq_brain"
        proseText="Update: CI passed."
        trailingReplyCard={<div data-testid="trailing-reply">Reply instructions</div>}
        renderFallback={() => <div data-testid="fallback">plain</div>}
      />,
    );
    expect(sub.queryByTestId('org-department-reply-card')).not.toBeNull();
    expect(sub.getByTestId('org-department-reply-sender').textContent).toBe('Engineering Dept');
    expect(sub.getByTestId('org-department-reply-body').textContent).toContain('CI passed.');
    expect(sub.queryByTestId('trailing-reply')).not.toBeNull();
    fireEvent.click(sub.getByTestId('org-department-reply-jump-btn'));
    expect(jumpSpy).toHaveBeenCalledWith('srv-1', 'deck_eng_brain');
    sub.unmount();

    // Empty proseText MUST fall back cleanly rather than rendering raw protocol text.
    const emptyProse = render(
      <OrgDepartmentReplySlot
        leadingSender={{ sessionName: 'deck_eng_brain', label: 'Eng' }}
        currentServerId="srv-1"
        currentSessionName="deck_hq_brain"
        proseText="   "
        renderFallback={() => <div data-testid="fallback">safe fallback</div>}
      />,
    );
    expect(emptyProse.queryByTestId('org-department-reply-card')).toBeNull();
    expect(emptyProse.getByTestId('fallback').textContent).toBe('safe fallback');
    emptyProse.unmount();

    // Non-OPC / unknown sender -> fallback renders unchanged.
    const unknown = render(
      <OrgDepartmentReplySlot
        leadingSender={{ sessionName: 'deck_random_worker', label: 'W1' }}
        currentServerId="srv-1"
        currentSessionName="deck_hq_brain"
        proseText="Hello from worker"
        renderFallback={() => <div data-testid="fallback">plain</div>}
      />,
    );
    expect(unknown.queryByTestId('org-department-reply-card')).toBeNull();
    expect(unknown.queryByTestId('fallback')).not.toBeNull();
    unknown.unmount();

    // Self-echo -> fallback renders unchanged.
    const selfEcho = render(
      <OrgDepartmentReplySlot
        leadingSender={{ sessionName: 'deck_eng_brain', label: 'Eng' }}
        currentServerId="srv-1"
        currentSessionName="deck_eng_brain"
        proseText="Self echo"
        renderFallback={() => <div data-testid="fallback">plain</div>}
      />,
    );
    expect(selfEcho.queryByTestId('org-department-reply-card')).toBeNull();
    expect(selfEcho.queryByTestId('fallback')).not.toBeNull();
  });
});
