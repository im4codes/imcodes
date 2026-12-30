/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import {
  QUICK_COLLAB_ADD_APPROVAL_API_PATH,
  QUICK_COLLAB_ADD_APPROVAL_ERRORS,
  QUICK_COLLAB_ADD_APPROVAL_STATUS,
  QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
  hasRenderableQuickCollabAddApprovalPayload,
  shouldAcceptQuickCollabAddApprovalSnapshot,
  type QuickCollabAddApprovalRecord,
} from '@shared/quick-collab-approvals.js';
import { ApiError } from '../src/api.js';

const mockRelayApiFetch = vi.fn();

vi.mock('../src/multi-relay.js', () => ({
  relayApiFetch: (...args: unknown[]) => mockRelayApiFetch(...args),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key;
      return `${key}:${JSON.stringify(opts)}`;
    },
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import {
  approveQuickCollabAddApproval,
  listQuickCollabAddApprovals,
  rejectQuickCollabAddApproval,
} from '../src/api/quick-collab-approvals.js';
import { QuickCollabAddApprovalCard } from '../src/components/QuickCollabAddApprovalCard.js';
import {
  __resetQuickCollabAddApprovalStoreForTests,
  getQuickCollabAddApprovalUpdate,
  setQuickCollabAddApprovalUpdate,
} from '../src/stores/quick-collab-add-approval-store.js';

function makeApproval(
  overrides?: Partial<QuickCollabAddApprovalRecord>,
): QuickCollabAddApprovalRecord {
  const now = Date.now();
  return {
    id: 'qcaa_test_1',
    hostServerId: 'srv_host_1',
    hostServerName: 'Host Server',
    hostSessionKey: 'deck_proj_brain',
    hostLabel: 'Brain',
    targetServerId: 'srv_peer_2',
    targetServerName: 'GPU Node',
    targetSessionKey: 'deck_other_worker',
    targetKind: 'main',
    targetProjectName: 'imcodes',
    targetLabel: 'Peer Brain',
    customAlias: 'peer-gpu',
    reason: 'Need GPU diagnostics across servers.',
    status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING,
    version: 1,
    createdAt: now - 1000,
    updatedAt: now - 1000,
    expiresAt: now + 30 * 60 * 1000,
    decidedAt: null,
    decidedBy: null,
    ...overrides,
  };
}

describe('quick-collab-approvals API client', () => {
  beforeEach(() => {
    mockRelayApiFetch.mockReset();
  });

  it('passes ?serverId= on list, approve, and reject requests', async () => {
    mockRelayApiFetch
      .mockResolvedValueOnce({ approvals: [makeApproval()] })
      .mockResolvedValueOnce({ approval: makeApproval({ status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED, version: 2 }) })
      .mockResolvedValueOnce({ approval: makeApproval({ status: QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED, version: 2 }) });

    const list = await listQuickCollabAddApprovals('srv_host_1', 'deck_proj_brain', {
      serverId: 'srv_host_1',
      relayOrigin: 'https://relay.example.com',
    });
    expect(list).toHaveLength(1);
    expect(mockRelayApiFetch).toHaveBeenNthCalledWith(
      1,
      'https://relay.example.com',
      `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}?hostServerId=srv_host_1&hostSessionKey=deck_proj_brain&serverId=srv_host_1`,
    );

    await approveQuickCollabAddApproval('qcaa_test_1', {
      serverId: 'srv_host_1',
      relayOrigin: 'https://relay.example.com',
    });
    expect(mockRelayApiFetch).toHaveBeenNthCalledWith(
      2,
      'https://relay.example.com',
      `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/qcaa_test_1/approve?serverId=srv_host_1`,
      { method: 'POST', body: JSON.stringify({}) },
    );

    await rejectQuickCollabAddApproval('qcaa_test_1', { serverId: 'srv_host_1', relayOrigin: null });
    expect(mockRelayApiFetch).toHaveBeenNthCalledWith(
      3,
      null,
      `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/qcaa_test_1/reject?serverId=srv_host_1`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  });
});

describe('QuickCollabAddApprovalCard', () => {
  beforeEach(() => {
    mockRelayApiFetch.mockReset();
    __resetQuickCollabAddApprovalStoreForTests();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders pending target details (server, project, session, kind, alias, reason) and approves cleanly', async () => {
    const initial = makeApproval({ targetKind: 'sub', version: 1 });
    const approved = makeApproval({
      targetKind: 'sub',
      status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED,
      version: 2,
      updatedAt: initial.updatedAt + 5000,
      decidedAt: initial.updatedAt + 5000,
      decidedBy: 'u_owner',
    });
    mockRelayApiFetch.mockResolvedValueOnce({ approval: approved });

    const { getByText, queryByText } = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={initial}
        serverId="srv_host_1"
      />,
    );

    expect(getByText('GPU Node')).toBeTruthy();
    expect(getByText('srv_peer_2')).toBeTruthy();
    expect(getByText('imcodes')).toBeTruthy();
    expect(getByText('Peer Brain')).toBeTruthy();
    expect(getByText('deck_other_worker')).toBeTruthy();
    expect(getByText('quick_collab_approval.kind_sub')).toBeTruthy();
    expect(getByText('peer-gpu')).toBeTruthy();
    expect(getByText('Need GPU diagnostics across servers.')).toBeTruthy();
    expect(getByText('quick_collab_approval.status_pending')).toBeTruthy();

    fireEvent.click(getByText('quick_collab_approval.approve_button'));

    await waitFor(() => {
      expect(mockRelayApiFetch).toHaveBeenCalledWith(
        null,
        `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/qcaa_test_1/approve?serverId=srv_host_1`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      expect(getByText('quick_collab_approval.status_approved')).toBeTruthy();
      expect(getByText('quick_collab_approval.terminal_approved')).toBeTruthy();
      expect(queryByText('quick_collab_approval.approve_button')).toBeNull();
      expect(queryByText('quick_collab_approval.reject_button')).toBeNull();
    });
  });

  it('prevents duplicate submissions on double click and shows processing state', async () => {
    let resolveReject!: (res: { approval: QuickCollabAddApprovalRecord }) => void;
    mockRelayApiFetch.mockReturnValueOnce(new Promise((res) => { resolveReject = res; }));

    const initial = makeApproval({ version: 1 });
    const { getByText } = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={initial}
        serverId="srv_host_1"
      />,
    );

    const rejectBtn = getByText('quick_collab_approval.reject_button') as HTMLButtonElement;
    const approveBtn = getByText('quick_collab_approval.approve_button') as HTMLButtonElement;
    fireEvent.click(rejectBtn);
    fireEvent.click(rejectBtn);
    fireEvent.click(approveBtn);

    expect(mockRelayApiFetch).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(getByText('quick_collab_approval.rejecting')).toBeTruthy();
      expect(approveBtn.disabled).toBe(true);
      expect(rejectBtn.disabled).toBe(true);
    });

    resolveReject({
      approval: makeApproval({
        status: QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED,
        version: 2,
        updatedAt: initial.updatedAt + 5000,
      }),
    });

    await waitFor(() => {
      expect(getByText('quick_collab_approval.status_rejected')).toBeTruthy();
      expect(getByText('quick_collab_approval.terminal_rejected')).toBeTruthy();
    });
  });

  it('shows error alert and permits retry on transient failure', async () => {
    const initial = makeApproval({ version: 1 });
    const approved = makeApproval({
      status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED,
      version: 2,
      updatedAt: initial.updatedAt + 5000,
    });
    mockRelayApiFetch
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({ approval: approved });

    const { getByRole, getByText, queryByRole } = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={initial}
        serverId="srv_host_1"
      />,
    );

    fireEvent.click(getByText('quick_collab_approval.approve_button'));
    await waitFor(() => {
      expect(getByRole('alert').textContent).toContain('Network down');
    });

    fireEvent.click(getByText('quick_collab_approval.approve_button'));
    await waitFor(() => {
      expect(getByText('quick_collab_approval.status_approved')).toBeTruthy();
      expect(queryByRole('alert')).toBeNull();
    });
  });

  it('handles 410 EXPIRED and 409 ALREADY_DECIDED errors gracefully', async () => {
    const initial = makeApproval({ version: 1 });
    mockRelayApiFetch.mockRejectedValueOnce(
      new ApiError(410, JSON.stringify({ error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.EXPIRED })),
    );

    const view1 = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={initial}
        serverId="srv_host_1"
      />,
    );
    fireEvent.click(view1.getByText('quick_collab_approval.approve_button'));
    await waitFor(() => {
      expect(view1.getByRole('alert').textContent).toContain('quick_collab_approval.error_expired');
      expect(view1.getByText('quick_collab_approval.status_expired')).toBeTruthy();
      expect(view1.queryByText('quick_collab_approval.approve_button')).toBeNull();
    });
    cleanup();
    __resetQuickCollabAddApprovalStoreForTests();

    const approvedV2 = makeApproval({
      status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED,
      version: 2,
      updatedAt: initial.updatedAt + 5000,
    });
    mockRelayApiFetch
      .mockRejectedValueOnce(
        new ApiError(409, JSON.stringify({ error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.ALREADY_DECIDED })),
      )
      .mockResolvedValueOnce({ approvals: [approvedV2] });

    const view2 = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={initial}
        serverId="srv_host_1"
      />,
    );
    fireEvent.click(view2.getByText('quick_collab_approval.reject_button'));
    await waitFor(() => {
      expect(view2.getByRole('alert').textContent).toContain('quick_collab_approval.error_already_decided');
      expect(view2.getByText('quick_collab_approval.status_approved')).toBeTruthy();
      expect(view2.queryByText('quick_collab_approval.reject_button')).toBeNull();
    });
  });

  it('updates live via WS/store and drops stale pending snapshots from HTTP, WS, store, and initialApproval', async () => {
    let listener: ((msg: unknown) => void) | null = null;
    const ws = {
      onMessage: (handler: (msg: unknown) => void) => {
        listener = handler;
        return () => { listener = null; };
      },
    };
    let resolveDelayedApprove!: (res: { approval: QuickCollabAddApprovalRecord }) => void;
    mockRelayApiFetch.mockReturnValueOnce(new Promise((res) => { resolveDelayedApprove = res; }));

    const initial = makeApproval({ version: 1, reason: 'Initial reason' });
    const { getByText, queryByText, rerender } = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={initial}
        serverId="srv_host_1"
        ws={ws}
      />,
    );

    // Trigger an approve call whose delayed response carries a stale pending v1 snapshot.
    fireEvent.click(getByText('quick_collab_approval.approve_button'));

    const rejectedV3 = makeApproval({
      status: QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED,
      version: 3,
      updatedAt: initial.updatedAt + 8000,
      reason: 'Rejected in another tab',
    });
    listener?.({ type: QUICK_COLLAB_ADD_APPROVAL_WS_MSG, approval: rejectedV3 });

    await waitFor(() => {
      expect(getByText('quick_collab_approval.status_rejected')).toBeTruthy();
      expect(getByText('Rejected in another tab')).toBeTruthy();
    });

    // Late HTTP response with stale pending v2 must NOT roll back rejected v3.
    resolveDelayedApprove({
      approval: makeApproval({
        status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING,
        version: 2,
        reason: 'Stale pending v2',
      }),
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(queryByText('Stale pending v2')).toBeNull();
    expect(getByText('quick_collab_approval.status_rejected')).toBeTruthy();

    // Stale WS frame must also be dropped.
    listener?.({
      type: QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
      approval: makeApproval({
        status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING,
        version: 2,
        reason: 'Stale ws pending',
      }),
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(queryByText('Stale ws pending')).toBeNull();

    // Stale initialApproval prop downgrade must also be dropped.
    rerender(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={makeApproval({ version: 1, reason: 'Prop downgrade' })}
        serverId="srv_host_1"
        ws={ws}
      />,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(queryByText('Prop downgrade')).toBeNull();

    // Store enforces monotonic guard as well.
    setQuickCollabAddApprovalUpdate(
      makeApproval({ status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING, version: 2 }),
      { serverId: 'srv_host_1', relayOrigin: null },
    );
    expect(
      getQuickCollabAddApprovalUpdate('qcaa_test_1', { serverId: 'srv_host_1', relayOrigin: null })?.status,
    ).toBe(QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED);

    // Same-version terminal beats pending.
    expect(
      shouldAcceptQuickCollabAddApprovalSnapshot(
        makeApproval({ version: 1, status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING }),
        makeApproval({ version: 1, status: QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED }),
      ),
    ).toBe(true);
    expect(
      shouldAcceptQuickCollabAddApprovalSnapshot(
        makeApproval({ version: 1, status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED }),
        makeApproval({ version: 1, status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING }),
      ),
    ).toBe(false);
  });

  it('isolates approval store snapshots by serverId, relayOrigin, and accountUserId', () => {
    const recA = makeApproval({ status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED, version: 2 });
    const recB = makeApproval({ status: QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED, version: 2 });
    setQuickCollabAddApprovalUpdate(recA, { serverId: 'srv_host_1', accountUserId: 'u_a' });
    setQuickCollabAddApprovalUpdate(recB, { serverId: 'srv_host_1', accountUserId: 'u_b' });

    expect(
      getQuickCollabAddApprovalUpdate('qcaa_test_1', { serverId: 'srv_host_1', accountUserId: 'u_a' })?.status,
    ).toBe(QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED);
    expect(
      getQuickCollabAddApprovalUpdate('qcaa_test_1', { serverId: 'srv_host_1', accountUserId: 'u_b' })?.status,
    ).toBe(QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED);
    expect(
      getQuickCollabAddApprovalUpdate('qcaa_test_1', { serverId: 'srv_other', accountUserId: 'u_a' }),
    ).toBeNull();
  });

  it('renders expired state with no action buttons for both expired status and past expiresAt', () => {
    const expiredCard = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:expired"
        initialApproval={makeApproval({
          id: 'qcaa_exp_1',
          status: QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED,
        })}
        serverId="srv_host_1"
      />,
    );
    expect(expiredCard.getByText('quick_collab_approval.status_expired')).toBeTruthy();
    expect(expiredCard.getByText('quick_collab_approval.terminal_expired')).toBeTruthy();
    expect(expiredCard.queryByText('quick_collab_approval.approve_button')).toBeNull();
    expect(expiredCard.queryByText('quick_collab_approval.reject_button')).toBeNull();
    cleanup();

    const clockExpired = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:clock_expired"
        initialApproval={makeApproval({
          id: 'qcaa_exp_2',
          status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING,
          expiresAt: Date.now() - 1000,
        })}
        serverId="srv_host_1"
      />,
    );
    expect(clockExpired.getByText('quick_collab_approval.status_expired')).toBeTruthy();
    expect(clockExpired.queryByText('quick_collab_approval.approve_button')).toBeNull();
    expect(clockExpired.queryByText('quick_collab_approval.reject_button')).toBeNull();
  });

  it('validates renderable approval payloads and keeps i18n keys identical across all 7 locales', () => {
    expect(hasRenderableQuickCollabAddApprovalPayload({ approval: makeApproval() })).toBe(true);
    expect(hasRenderableQuickCollabAddApprovalPayload({ approval: null })).toBe(false);
    expect(hasRenderableQuickCollabAddApprovalPayload({})).toBe(false);

    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const readKeys = (locale: string) => {
      const json = JSON.parse(
        readFileSync(resolve(import.meta.dirname, `../src/i18n/locales/${locale}.json`), 'utf8'),
      ) as { quick_collab_approval?: Record<string, string> };
      expect(json.quick_collab_approval, `${locale} missing quick_collab_approval`).toBeTruthy();
      return Object.keys(json.quick_collab_approval!).sort();
    };
    const expected = readKeys('en');
    for (const locale of locales.slice(1)) {
      expect(readKeys(locale), `${locale} key mismatch`).toEqual(expected);
    }
  });

  it('imports approval stylesheets cleanly and scopes every light theme selector', () => {
    const stylesCss = readFileSync(resolve(import.meta.dirname, '../src/styles.css'), 'utf8');
    const stylesLightCss = readFileSync(resolve(import.meta.dirname, '../src/styles-light.css'), 'utf8');
    const approvalLightCss = readFileSync(
      resolve(import.meta.dirname, '../src/styles/light/18-quick-collab-approval.css'),
      'utf8',
    );
    expect(stylesCss).toContain('@import "./styles/27-quick-collab-approval.css";');
    expect(stylesLightCss).toContain('@import "./styles/light/18-quick-collab-approval.css";');
    expect(stylesCss.indexOf('./styles/27-quick-collab-approval.css')).toBeLessThan(
      stylesCss.indexOf('./styles/15-node-terminal-mobile-part1.css'),
    );

    const stripped = approvalLightCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectorMatches = [...stripped.matchAll(/([^{}]+)\{/g)];
    expect(selectorMatches.length).toBeGreaterThan(10);
    for (const match of selectorMatches) {
      for (const branch of match[1].split(',')) {
        const trimmed = branch.trim();
        if (!trimmed) continue;
        expect(trimmed, `Unscoped light selector: ${trimmed}`).toMatch(/^html\[data-theme="light"\]\s+/);
      }
    }
  });
});
