/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import {
  QUICK_COLLAB_ERRORS,
  QUICK_COLLAB_TARGET_KINDS,
} from '@shared/quick-collab-agents.js';
import {
  QUICK_COLLAB_ADD_APPROVAL_API_PATH,
  QUICK_COLLAB_ADD_APPROVAL_ERRORS,
  QUICK_COLLAB_ADD_APPROVAL_STATUS,
  QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
  hasRenderableQuickCollabAddApprovalPayload,
  shouldAcceptQuickCollabAddApprovalSnapshot,
  type QuickCollabAddApprovalRecord,
} from '@shared/quick-collab-approvals.js';
import {
  ApiError,
  configureExpectedUserId,
  resolveScopedAccountUserId,
  setCompanionServerOwners,
  setSelectedServerAccountScope,
} from '../src/api.js';

const mockRelayApiFetch = vi.fn();

vi.mock('../src/multi-relay.js', () => ({
  relayApiFetch: (...args: unknown[]) => mockRelayApiFetch(...args),
  normalizeRelayOrigin: (raw: string | null | undefined) => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) return null;
    try {
      return new URL(trimmed).origin.toLowerCase();
    } catch {
      return trimmed.replace(/\/+$/, '').toLowerCase();
    }
  },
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
    targetKind: QUICK_COLLAB_TARGET_KINDS.MAIN,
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
    configureExpectedUserId('u_primary');
    setCompanionServerOwners([['srv_host_1', 'u_companion']]);
    setSelectedServerAccountScope({ serverId: 'srv_host_1', accountUserId: 'u_companion' });
  });

  afterEach(() => {
    configureExpectedUserId(null);
    setCompanionServerOwners([]);
    setSelectedServerAccountScope(null);
  });

  it('passes ?serverId= and accountUserId on list, approve, and reject requests so companion resolution works', async () => {
    mockRelayApiFetch
      .mockResolvedValueOnce({ approvals: [makeApproval()] })
      .mockResolvedValueOnce({ approval: makeApproval({ status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED, version: 2 }) })
      .mockResolvedValueOnce({ approval: makeApproval({ status: QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED, version: 2 }) });

    const list = await listQuickCollabAddApprovals('srv_host_1', 'deck_proj_brain', {
      serverId: 'srv_host_1',
      relayOrigin: 'https://relay.example.com',
      accountUserId: 'u_companion',
    });
    expect(list).toHaveLength(1);
    const listCall = mockRelayApiFetch.mock.calls[0]!;
    expect(listCall[0]).toBe('https://relay.example.com');
    expect(listCall[1]).toBe(
      `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}?hostServerId=srv_host_1&hostSessionKey=deck_proj_brain&serverId=srv_host_1`,
    );
    expect(listCall[2]).toEqual({ accountUserId: 'u_companion' });
    expect(resolveScopedAccountUserId(listCall[1] as string, (listCall[2] as { accountUserId?: string | null }).accountUserId)).toBe('u_companion');
    // Baseline contrast: without explicit accountUserId, flat query-string routes resolve to primary (null).
    expect(resolveScopedAccountUserId(listCall[1] as string)).toBeNull();

    await approveQuickCollabAddApproval('qcaa_test_1', {
      serverId: 'srv_host_1',
      relayOrigin: 'https://relay.example.com',
      accountUserId: 'u_companion',
    });
    const approveCall = mockRelayApiFetch.mock.calls[1]!;
    expect(approveCall[0]).toBe('https://relay.example.com');
    expect(approveCall[1]).toBe(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/qcaa_test_1/approve?serverId=srv_host_1`);
    expect(approveCall[2]).toEqual({
      method: 'POST',
      body: JSON.stringify({}),
      accountUserId: 'u_companion',
    });
    expect(resolveScopedAccountUserId(approveCall[1] as string, (approveCall[2] as { accountUserId?: string | null }).accountUserId)).toBe('u_companion');

    await rejectQuickCollabAddApproval('qcaa_test_1', {
      serverId: 'srv_host_1',
      relayOrigin: null,
      accountUserId: 'u_companion',
    });
    const rejectCall = mockRelayApiFetch.mock.calls[2]!;
    expect(rejectCall[0]).toBeNull();
    expect(rejectCall[1]).toBe(`${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/qcaa_test_1/reject?serverId=srv_host_1`);
    expect(rejectCall[2]).toEqual({
      method: 'POST',
      body: JSON.stringify({}),
      accountUserId: 'u_companion',
    });
    expect(resolveScopedAccountUserId(rejectCall[1] as string, (rejectCall[2] as { accountUserId?: string | null }).accountUserId)).toBe('u_companion');
  });
});

describe('QuickCollabAddApprovalCard', () => {
  beforeEach(() => {
    mockRelayApiFetch.mockReset();
    __resetQuickCollabAddApprovalStoreForTests();
    configureExpectedUserId('u_primary');
    setCompanionServerOwners([['srv_host_1', 'u_companion']]);
    setSelectedServerAccountScope({ serverId: 'srv_host_1', accountUserId: 'u_companion' });
  });

  afterEach(() => {
    cleanup();
    configureExpectedUserId(null);
    setCompanionServerOwners([]);
    setSelectedServerAccountScope(null);
  });

  it('renders pending target details (server, project, session, kind, alias, reason) and approves with scoped accountUserId', async () => {
    const initial = makeApproval({ targetKind: QUICK_COLLAB_TARGET_KINDS.SUB, version: 1 });
    const approved = makeApproval({
      targetKind: QUICK_COLLAB_TARGET_KINDS.SUB,
      status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED,
      version: 2,
      updatedAt: initial.updatedAt + 5000,
      decidedAt: initial.updatedAt + 5000,
      decidedBy: 'u_companion',
    });
    mockRelayApiFetch.mockResolvedValueOnce({ approval: approved });

    const { getByText, queryByText } = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={initial}
        serverId="srv_host_1"
        accountUserId="u_companion"
      />,
    );

    expect(getByText('GPU Node')).toBeTruthy();
    expect(queryByText('srv_peer_2')).toBeNull();
    expect(getByText('imcodes')).toBeTruthy();
    expect(getByText('Peer Brain')).toBeTruthy();
    expect(queryByText('deck_other_worker')).toBeNull();
    expect(getByText('quick_collab_approval.kind_sub')).toBeTruthy();
    expect(getByText('peer-gpu')).toBeTruthy();
    expect(getByText('Need GPU diagnostics across servers.')).toBeTruthy();
    expect(getByText('quick_collab_approval.status_pending')).toBeTruthy();

    fireEvent.click(getByText('quick_collab_approval.approve_button'));

    await waitFor(() => {
      expect(mockRelayApiFetch).toHaveBeenCalledWith(
        null,
        `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/qcaa_test_1/approve?serverId=srv_host_1`,
        {
          method: 'POST',
          body: JSON.stringify({}),
          accountUserId: 'u_companion',
        },
      );
      expect(getByText('quick_collab_approval.status_approved')).toBeTruthy();
      expect(getByText('quick_collab_approval.terminal_approved')).toBeTruthy();
      expect(queryByText('quick_collab_approval.approve_button')).toBeNull();
      expect(queryByText('quick_collab_approval.reject_button')).toBeNull();
    });
  });

  it('omits the server row when targetServerName is null or equals targetServerId and hides raw sub keys', () => {
    const first = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:null_srv"
        initialApproval={makeApproval({
          id: 'qcaa_null_srv',
          targetServerId: 'srv_opaque_9',
          targetServerName: null,
          targetSessionKey: 'deck_sub_raw999',
          targetKind: QUICK_COLLAB_TARGET_KINDS.SUB,
          targetLabel: '',
          targetProjectName: 'u8463_u4e8b_u957f_u529e_u516c_u5ba4',
          customAlias: null,
        })}
        serverId="srv_host_1"
      />,
    );
    expect(first.queryByText('srv_opaque_9')).toBeNull();
    expect(first.queryByText('quick_collab_approval.field_server')).toBeNull();
    expect(first.queryByText('deck_sub_raw999')).toBeNull();
    expect(first.getByText('董事长办公室')).toBeTruthy();
    expect(first.getAllByText('quick_collab_approval.kind_sub').length).toBeGreaterThanOrEqual(1);
    cleanup();

    const second = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:same_srv"
        initialApproval={makeApproval({
          id: 'qcaa_same_srv',
          targetServerId: 'srv_opaque_9',
          targetServerName: 'srv_opaque_9',
          targetSessionKey: 'deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
          targetKind: QUICK_COLLAB_TARGET_KINDS.MAIN,
          targetLabel: 'srv_opaque_9:deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
          targetProjectName: null,
          customAlias: null,
        })}
        serverId="srv_host_1"
      />,
    );
    expect(second.queryByText('srv_opaque_9')).toBeNull();
    expect(second.queryByText('quick_collab_approval.field_server')).toBeNull();
    expect(second.getByText('董事长办公室')).toBeTruthy();
  });

  it('derives external relay origin and companion account from ws when props are omitted', async () => {
    let listener: ((msg: unknown) => void) | null = null;
    const ws = {
      onMessage: (handler: (msg: unknown) => void) => {
        listener = handler;
        return () => { listener = null; };
      },
      getExternalRelayOrigin: () => 'https://ext-relay.example.com/',
      getExplicitAccountUserId: () => 'u_companion',
    };
    const initial = makeApproval({ version: 1 });
    mockRelayApiFetch.mockResolvedValueOnce({
      approval: makeApproval({ status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED, version: 2, updatedAt: initial.updatedAt + 2000 }),
    });

    const { getByText } = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={initial}
        serverId="srv_host_1"
        ws={ws}
      />,
    );

    const rejectedV2 = makeApproval({
      status: QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED,
      version: 2,
      updatedAt: initial.updatedAt + 3000,
    });
    listener?.({ type: QUICK_COLLAB_ADD_APPROVAL_WS_MSG, approval: rejectedV2 });

    await waitFor(() => {
      expect(getByText('quick_collab_approval.status_rejected')).toBeTruthy();
      expect(
        getQuickCollabAddApprovalUpdate('qcaa_test_1', {
          serverId: 'srv_host_1',
          relayOrigin: 'https://ext-relay.example.com',
          accountUserId: 'u_companion',
        })?.status,
      ).toBe(QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED);
      expect(
        getQuickCollabAddApprovalUpdate('qcaa_test_1', {
          serverId: 'srv_host_1',
          relayOrigin: null,
          accountUserId: 'u_primary',
        }),
      ).toBeNull();
    });

    // Re-mount fresh approval and verify HTTP call uses the derived external relay origin & companion account.
    cleanup();
    const fresh = makeApproval({ id: 'qcaa_test_2', version: 1 });
    const view2 = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_2"
        initialApproval={fresh}
        serverId="srv_host_1"
        ws={ws}
      />,
    );
    fireEvent.click(view2.getByText('quick_collab_approval.approve_button'));
    await waitFor(() => {
      expect(mockRelayApiFetch).toHaveBeenCalledWith(
        'https://ext-relay.example.com',
        `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/qcaa_test_2/approve?serverId=srv_host_1`,
        {
          method: 'POST',
          body: JSON.stringify({}),
          accountUserId: 'u_companion',
        },
      );
    });
  });

  it('resets local state and drops stale HTTP responses after switching account scope', async () => {
    let resolveAccountAResponse!: (res: { approval: QuickCollabAddApprovalRecord }) => void;
    mockRelayApiFetch.mockReturnValueOnce(new Promise((res) => { resolveAccountAResponse = res; }));

    const approvalA = makeApproval({ version: 1, reason: 'Account A reason' });
    const approvalB = makeApproval({ version: 1, reason: 'Account B reason' });

    const { getByText, queryByText, rerender } = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={approvalA}
        serverId="srv_host_1"
        accountUserId="u_a"
      />,
    );

    fireEvent.click(getByText('quick_collab_approval.approve_button'));
    expect(mockRelayApiFetch).toHaveBeenCalledTimes(1);

    rerender(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={approvalB}
        serverId="srv_host_1"
        accountUserId="u_b"
      />,
    );

    await waitFor(() => {
      expect(getByText('Account B reason')).toBeTruthy();
      expect((getByText('quick_collab_approval.approve_button') as HTMLButtonElement).disabled).toBe(false);
    });

    // Account A's late HTTP response arrives after switching to Account B: MUST NOT mutate B's UI or store.
    resolveAccountAResponse({
      approval: makeApproval({
        status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED,
        version: 2,
        updatedAt: approvalA.updatedAt + 5000,
        reason: 'Account A stale approved',
      }),
    });
    await new Promise((r) => setTimeout(r, 15));

    expect(queryByText('Account A stale approved')).toBeNull();
    expect(getByText('quick_collab_approval.status_pending')).toBeTruthy();
    expect(
      getQuickCollabAddApprovalUpdate('qcaa_test_1', {
        serverId: 'srv_host_1',
        accountUserId: 'u_b',
      }),
    ).toBeNull();
    expect(
      getQuickCollabAddApprovalUpdate('qcaa_test_1', {
        serverId: 'srv_host_1',
        accountUserId: 'u_a',
      }),
    ).toBeNull();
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

  it('localizes unknown/network errors, limit exceeded, and 403 HUMAN_AUTH_REQUIRED without leaking raw text, and clears on retry', async () => {
    const initial = makeApproval({ version: 1 });
    const approved = makeApproval({
      status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED,
      version: 2,
      updatedAt: initial.updatedAt + 5000,
    });
    mockRelayApiFetch
      .mockRejectedValueOnce(new Error('Network down'))
      .mockRejectedValueOnce(
        new ApiError(400, JSON.stringify({ error: QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED })),
      )
      .mockRejectedValueOnce(
        new ApiError(403, JSON.stringify({ error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.HUMAN_AUTH_REQUIRED })),
      )
      .mockRejectedValueOnce(
        new ApiError(403, JSON.stringify({ error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.FORBIDDEN })),
      )
      .mockResolvedValueOnce({ approval: approved });

    const { getByRole, getByText, queryByRole } = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={initial}
        serverId="srv_host_1"
      />,
    );

    // 1. Network error -> localized action_failed (never raw "Network down").
    fireEvent.click(getByText('quick_collab_approval.approve_button'));
    await waitFor(() => {
      expect(getByRole('alert').textContent).toBe('quick_collab_approval.action_failed');
    });

    // 2. Roster limit exceeded (400 + quick_collab_limit_exceeded) -> localized error_limit_exceeded.
    fireEvent.click(getByText('quick_collab_approval.approve_button'));
    await waitFor(() => {
      expect(getByRole('alert').textContent).toBe('quick_collab_approval.error_limit_exceeded');
    });

    // 3. 403 + HUMAN_AUTH_REQUIRED must NOT be swallowed by generic 403 forbidden.
    fireEvent.click(getByText('quick_collab_approval.approve_button'));
    await waitFor(() => {
      expect(getByRole('alert').textContent).toBe('quick_collab_approval.error_human_auth_required');
    });

    // 4. 403 + FORBIDDEN -> localized error_forbidden.
    fireEvent.click(getByText('quick_collab_approval.approve_button'));
    await waitFor(() => {
      expect(getByRole('alert').textContent).toBe('quick_collab_approval.error_forbidden');
    });

    // 5. Retry succeeds -> clears alert and transitions to approved.
    fireEvent.click(getByText('quick_collab_approval.approve_button'));
    await waitFor(() => {
      expect(getByText('quick_collab_approval.status_approved')).toBeTruthy();
      expect(queryByRole('alert')).toBeNull();
    });
  });

  it('handles 410 EXPIRED and 409 ALREADY_DECIDED errors with scoped reconciliation', async () => {
    const initial = makeApproval({ version: 1 });
    mockRelayApiFetch.mockRejectedValueOnce(
      new ApiError(410, JSON.stringify({ error: QUICK_COLLAB_ADD_APPROVAL_ERRORS.EXPIRED })),
    );

    const view1 = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={initial}
        serverId="srv_host_1"
        accountUserId="u_companion"
      />,
    );
    fireEvent.click(view1.getByText('quick_collab_approval.approve_button'));
    await waitFor(() => {
      expect(view1.getByRole('alert').textContent).toBe('quick_collab_approval.error_expired');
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
        accountUserId="u_companion"
      />,
    );
    fireEvent.click(view2.getByText('quick_collab_approval.reject_button'));
    await waitFor(() => {
      expect(view2.getByRole('alert').textContent).toBe('quick_collab_approval.error_already_decided');
      expect(view2.getByText('quick_collab_approval.status_approved')).toBeTruthy();
      expect(view2.queryByText('quick_collab_approval.reject_button')).toBeNull();
      expect(mockRelayApiFetch).toHaveBeenNthCalledWith(
        3,
        null,
        `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}?hostServerId=srv_host_1&hostSessionKey=deck_proj_brain&serverId=srv_host_1`,
        { accountUserId: 'u_companion' },
      );
    });
  });

  it('disables actions and ignores WS writes when accountReady is false', async () => {
    let listener: ((msg: unknown) => void) | null = null;
    const ws = {
      onMessage: (handler: (msg: unknown) => void) => {
        listener = handler;
        return () => { listener = null; };
      },
    };
    const { getByText } = render(
      <QuickCollabAddApprovalCard
        eventId="qcaa:qcaa_test_1"
        initialApproval={makeApproval({ version: 1 })}
        serverId="srv_host_1"
        accountReady={false}
        ws={ws}
      />,
    );
    const approveBtn = getByText('quick_collab_approval.approve_button') as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);
    fireEvent.click(approveBtn);
    expect(mockRelayApiFetch).not.toHaveBeenCalled();
    listener?.({
      type: QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
      approval: makeApproval({ status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED, version: 2 }),
    });
    expect(getQuickCollabAddApprovalUpdate('qcaa_test_1', { serverId: 'srv_host_1' })).toBeNull();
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

    setQuickCollabAddApprovalUpdate(
      makeApproval({ status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING, version: 2 }),
      { serverId: 'srv_host_1', relayOrigin: null },
    );
    expect(
      getQuickCollabAddApprovalUpdate('qcaa_test_1', { serverId: 'srv_host_1', relayOrigin: null })?.status,
    ).toBe(QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED);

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

  it('wires resolved relay origin and account scope cleanly through ChatView WS handler and card render', () => {
    const chatView = readFileSync(resolve(import.meta.dirname, '../src/components/ChatView.tsx'), 'utf8');
    expect(chatView).toContain('if (!resolvedAccountReady) return;\n        const approval = (msg as unknown as Partial<QuickCollabAddApprovalUpdatedFrame>).approval;');
    expect(chatView).toContain('relayOrigin: resolvedExternalRelayOrigin,\n            accountUserId: resolvedAccountUserId ?? null,');
    expect(chatView).toContain('accountUserId={accountUserId}\n          accountReady={accountReady}');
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
