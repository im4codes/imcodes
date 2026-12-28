/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPABILITY_ERROR,
  CAPABILITY_FINDING_SEVERITY,
  CAPABILITY_KIND,
  CAPABILITY_SCOPE,
  type CapabilityOperation,
} from '@shared/capability-management.js';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const capabilityApi = vi.hoisted(() => ({
  list: vi.fn(),
  getOperation: vi.fn(),
  decide: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('../../src/api/capabilities.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/api/capabilities.js')>();
  return {
    ...original,
    listCapabilities: (...args: unknown[]) => capabilityApi.list(...args),
    getCapabilityOperation: (...args: unknown[]) => capabilityApi.getOperation(...args),
    decideCapabilityOperation: (...args: unknown[]) => capabilityApi.decide(...args),
    cancelCapabilityOperation: (...args: unknown[]) => capabilityApi.cancel(...args),
  };
});

import {
  getCapabilityOperationSnapshot,
  resetCapabilityOperationStoreForTests,
  setCapabilityOperationSnapshot,
} from '../../src/capability-operation-store.js';
import { CapabilityRequestError } from '../../src/api/capabilities.js';
import { CapabilityOperationCard } from '../../src/components/CapabilityOperationCard.js';
import { CapabilityOperationNotice } from '../../src/components/CapabilityOperationNotice.js';

const LAST_OP_PREFIX = 'imcodes_capability_last_operation_v2:';
const DISMISSED_PREFIX = 'imcodes_capability_dismissed_operations_v1:';

const queued: CapabilityOperation = {
  id: 'op-ai-1',
  kind: CAPABILITY_KIND.SKILL,
  state: 'queued',
  revision: 1,
  displayName: 'AI installed helper',
  scope: CAPABILITY_SCOPE.ACCOUNT,
  findings: [],
  providers: ['codex'],
  machines: ['server-1'],
  hasScripts: false,
  hasExecutables: false,
  createdAt: 1,
  updatedAt: 1,
};

const awaitingConfirmation: CapabilityOperation = {
  ...queued,
  state: 'awaiting_confirmation',
  revision: 2,
  artifactDigest: 'artifact',
  auditDigest: 'audit',
  findings: [{
    code: 'review',
    severity: CAPABILITY_FINDING_SEVERITY.LOW,
    message: 'Reviewed',
    source: 'auditor',
    blocking: false,
  }],
};

describe('CapabilityOperationNotice', () => {
  beforeEach(() => {
    resetCapabilityOperationStoreForTests();
    localStorage.clear();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    for (const mock of Object.values(capabilityApi)) mock.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('discovers an AI-created operation globally, polls it, and installs from the card', async () => {
    vi.useFakeTimers();
    capabilityApi.list.mockResolvedValue({ items: [], operations: [queued] });
    capabilityApi.getOperation.mockResolvedValue(awaitingConfirmation);
    let resolveDecision!: (value: CapabilityOperation) => void;
    capabilityApi.decide.mockReturnValue(new Promise((resolve) => { resolveDecision = resolve; }));

    render(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(capabilityApi.list).toHaveBeenCalledWith('server-1');
    expect(screen.getByText('AI installed helper')).toBeDefined();

    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(capabilityApi.getOperation).toHaveBeenCalledWith('op-ai-1', 'server-1');
    expect(screen.getByRole('button', { name: 'capabilities.installConfirm' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'capabilities.installConfirm' }));
    await act(async () => { await Promise.resolve(); });
    expect(capabilityApi.decide).toHaveBeenCalledWith(awaitingConfirmation, 'install', 'server-1');
    expect(screen.getByText('capabilities.state.installing')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull();
    resolveDecision({ ...awaitingConfirmation, state: 'installing', revision: 3 });
    await act(async () => { await Promise.resolve(); });
  });

  it('cancels a discovered AI-created operation through the authoritative endpoint', async () => {
    capabilityApi.list.mockResolvedValue({ items: [], operations: [queued] });
    capabilityApi.cancel.mockResolvedValue({ ...queued, state: 'cancelled', revision: 2, terminal: true });
    render(<CapabilityOperationNotice serverId="server-1" />);
    await waitFor(() => expect(screen.getByText('AI installed helper')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(capabilityApi.cancel).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'op-ai-1', revision: 1, state: 'queued' }),
      'server-1',
    ));
  });

  it('reconciles a cancellation conflict to the server-installed state without showing cancelled', async () => {
    capabilityApi.list.mockResolvedValue({ items: [], operations: [queued] });
    capabilityApi.cancel.mockRejectedValue(new CapabilityRequestError({ status: 409, reason: CAPABILITY_ERROR.CONFLICT }));
    capabilityApi.getOperation.mockResolvedValue({ ...queued, state: 'installed', revision: 3 });
    render(<CapabilityOperationNotice serverId="server-1" />);
    await waitFor(() => expect(screen.getByText('AI installed helper')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(await screen.findByText('capabilities.state.installed')).toBeDefined();
    expect(screen.queryByText('capabilities.state.cancelled')).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull();
  });

  it('keeps the highest authoritative revision when an older operation response is replayed', () => {
    setCapabilityOperationSnapshot('server-1', { ...queued, state: 'installed', revision: 5, updatedAt: 5 });
    setCapabilityOperationSnapshot('server-1', { ...queued, state: 'cancelled', revision: 4, updatedAt: 6 });
    expect(getCapabilityOperationSnapshot('server-1')).toMatchObject({ state: 'installed', revision: 5 });
  });

  it.each([
    { state: 'cancelled' as const, terminal: true },
    { state: 'installed' as const, terminal: true },
    { state: 'failed' as const, terminal: true },
    { state: 'rejected' as unknown as CapabilityOperation['state'], terminal: true },
    { state: 'expired' as unknown as CapabilityOperation['state'], terminal: true },
    { state: 'blocked' as unknown as CapabilityOperation['state'], terminal: true },
  ])('does not auto-pop historical terminal operation ($state) from listCapabilities or localStorage on cold start', async ({ state, terminal }) => {
    const historical: CapabilityOperation = { ...queued, id: `hist-${state}`, state, revision: 3, terminal };
    localStorage.setItem(`${LAST_OP_PREFIX}server-1`, historical.id);
    capabilityApi.list.mockResolvedValue({ items: [], operations: [historical] });
    capabilityApi.getOperation.mockResolvedValue(historical);

    const { container } = render(<CapabilityOperationNotice serverId="server-1" />);
    await waitFor(() => expect(capabilityApi.list).toHaveBeenCalledWith('server-1'));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByText('AI installed helper')).toBeNull();
    expect(container.querySelector('.capability-global-operation')).toBeNull();
    expect(localStorage.getItem(`${LAST_OP_PREFIX}server-1`)).toBeNull();
  });

  it('clears stale terminal savedId from localStorage when listCapabilities is empty', async () => {
    const historical: CapabilityOperation = { ...queued, id: 'stale-cancelled', state: 'cancelled', revision: 4, terminal: true };
    localStorage.setItem(`${LAST_OP_PREFIX}server-1`, historical.id);
    capabilityApi.list.mockResolvedValue({ items: [], operations: [] });
    capabilityApi.getOperation.mockResolvedValue(historical);

    render(<CapabilityOperationNotice serverId="server-1" />);
    await waitFor(() => expect(capabilityApi.getOperation).toHaveBeenCalledWith('stale-cancelled', 'server-1'));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('AI installed helper')).toBeNull();
    expect(localStorage.getItem(`${LAST_OP_PREFIX}server-1`)).toBeNull();
  });

  it('shows header close and footer close on active->cancelled transition, clears error, and never resurrects across polls or reload', async () => {
    vi.useFakeTimers();
    const cancelled: CapabilityOperation = { ...queued, state: 'cancelled', revision: 2, terminal: true };
    capabilityApi.list.mockResolvedValue({ items: [], operations: [queued] });
    capabilityApi.cancel.mockResolvedValue(cancelled);

    const view = render(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('AI installed helper')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('capabilities.state.cancelled')).toBeDefined();
    expect(localStorage.getItem(`${LAST_OP_PREFIX}server-1`)).toBeNull();

    const closeButtons = screen.getAllByRole('button', { name: 'common.close' });
    expect(closeButtons).toHaveLength(2); // header × and footer close
    for (const btn of closeButtons) {
      expect(btn.getAttribute('type')).toBe('button');
    }

    // Dismiss via footer close button
    fireEvent.click(closeButtons[1]!);
    expect(screen.queryByText('AI installed helper')).toBeNull();

    // Multiple 4s discovery polls returning the cancelled op must NOT resurrect it
    capabilityApi.list.mockResolvedValue({ items: [], operations: [cancelled] });
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(screen.queryByText('AI installed helper')).toBeNull();

    // Simulated reload (unmount + remount) must NOT resurrect it
    view.unmount();
    render(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByText('AI installed helper')).toBeNull();
  });

  it('dismisses terminal 409 conflict card via header ×, clearing the confirmation error alert', async () => {
    const installed: CapabilityOperation = { ...queued, state: 'installed', revision: 3, terminal: true };
    capabilityApi.list.mockResolvedValue({ items: [], operations: [queued] });
    capabilityApi.cancel.mockRejectedValue(new CapabilityRequestError({ status: 409, reason: CAPABILITY_ERROR.CONFLICT }));
    capabilityApi.getOperation.mockResolvedValue(installed);

    render(<CapabilityOperationNotice serverId="server-1" />);
    await waitFor(() => expect(screen.getByText('AI installed helper')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(await screen.findByText('capabilities.state.installed')).toBeDefined();
    expect(screen.getByText('capabilities.confirmationError')).toBeDefined();

    // Dismiss via header × button
    const headerClose = document.querySelector('.capability-operation-close') as HTMLButtonElement;
    expect(headerClose).toBeTruthy();
    fireEvent.click(headerClose);
    expect(screen.queryByText('AI installed helper')).toBeNull();
    expect(screen.queryByText('capabilities.confirmationError')).toBeNull();
  });

  it('dismisses on Escape inside the card but ignores global window Escape', async () => {
    capabilityApi.list.mockResolvedValue({ items: [], operations: [queued] });
    const { container } = render(<CapabilityOperationNotice serverId="server-1" />);
    await waitFor(() => expect(screen.getByText('AI installed helper')).toBeDefined());

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByText('AI installed helper')).toBeDefined();

    const card = container.querySelector('.capability-operation-card')!;
    fireEvent.keyDown(card, { key: 'Escape' });
    expect(screen.queryByText('AI installed helper')).toBeNull();
  });

  it('hides dismissed non-terminal operation at the same revision and re-shows when revision advances', async () => {
    vi.useFakeTimers();
    capabilityApi.list.mockResolvedValue({ items: [], operations: [queued] });
    capabilityApi.getOperation.mockResolvedValue(queued);

    render(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('AI installed helper')).toBeDefined();

    fireEvent.click(document.querySelector('.capability-operation-close') as HTMLButtonElement);
    expect(screen.queryByText('AI installed helper')).toBeNull();

    // Same revision (1) stays hidden after polling
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.queryByText('AI installed helper')).toBeNull();

    // Higher revision (2, awaiting_confirmation) automatically re-appears!
    capabilityApi.getOperation.mockResolvedValue(awaitingConfirmation);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.getByText('AI installed helper')).toBeDefined();
    expect(screen.getByRole('button', { name: 'capabilities.installConfirm' })).toBeDefined();
  });

  it('isolates dismissed state and active observations per serverId', async () => {
    capabilityApi.list.mockImplementation(async (sid: string) => ({
      items: [],
      operations: sid === 'server-1'
        ? [queued]
        : [queued],
    }));

    const view = render(<CapabilityOperationNotice serverId="server-1" />);
    await waitFor(() => expect(screen.getByText('AI installed helper')).toBeDefined());
    fireEvent.click(document.querySelector('.capability-operation-close') as HTMLButtonElement);
    expect(screen.queryByText('AI installed helper')).toBeNull();

    // Switching to server-2 must still show server-2's op-ai-1
    view.rerender(<CapabilityOperationNotice serverId="server-2" />);
    await waitFor(() => expect(screen.getByText('AI installed helper')).toBeDefined());

    // Switching back to server-1 stays dismissed
    view.rerender(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByText('AI installed helper')).toBeNull();

    // Active observation on server-1 must not cause historical terminal same-id op on server-3 to pop up
    const cancelled: CapabilityOperation = { ...queued, state: 'cancelled', revision: 2, terminal: true };
    capabilityApi.list.mockResolvedValue({ items: [], operations: [cancelled] });
    view.rerender(<CapabilityOperationNotice serverId="server-3" />);
    await waitFor(() => expect(capabilityApi.list).toHaveBeenCalledWith('server-3'));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByText('AI installed helper')).toBeNull();
  });

  it('does not render an empty footer when terminal card has no actions', () => {
    const cancelled: CapabilityOperation = { ...queued, state: 'cancelled', revision: 2, terminal: true };
    const { container } = render(<CapabilityOperationCard operation={cancelled} />);
    expect(container.querySelector('footer.capability-operation-actions')).toBeNull();
  });

  it('degrades gracefully on corrupted or throwing localStorage and caps dismissed records at 50', async () => {
    localStorage.setItem(`${DISMISSED_PREFIX}server-1`, '{not-valid-json');
    capabilityApi.list.mockResolvedValue({ items: [], operations: [queued] });
    const view = render(<CapabilityOperationNotice serverId="server-1" />);
    await waitFor(() => expect(screen.getByText('AI installed helper')).toBeDefined());
    fireEvent.click(document.querySelector('.capability-operation-close') as HTMLButtonElement);
    expect(screen.queryByText('AI installed helper')).toBeNull();
    view.unmount();

    // Seed 50 prior dismissed IDs, dismiss one more -> total capped at 50
    const seed: Record<string, number> = {};
    for (let i = 1; i <= 50; i++) seed[`old-${i}`] = 1;
    localStorage.setItem(`${DISMISSED_PREFIX}server-cap`, JSON.stringify(seed));
    const capOp: CapabilityOperation = { ...queued, id: 'newest-51', revision: 1 };
    capabilityApi.list.mockResolvedValue({ items: [], operations: [capOp] });
    const viewCap = render(<CapabilityOperationNotice serverId="server-cap" />);
    await waitFor(() => expect(screen.getByText('AI installed helper')).toBeDefined());
    fireEvent.click(document.querySelector('.capability-operation-close') as HTMLButtonElement);
    const saved = JSON.parse(localStorage.getItem(`${DISMISSED_PREFIX}server-cap`) || '{}') as Record<string, number>;
    expect(Object.keys(saved)).toHaveLength(50);
    expect(saved['old-1']).toBeUndefined();
    expect(saved['newest-51']).toBe(1);
    viewCap.unmount();

    // Throwing localStorage must not crash
    const origGet = Storage.prototype.getItem;
    const origSet = Storage.prototype.setItem;
    Storage.prototype.getItem = () => { throw new Error('storage disabled'); };
    Storage.prototype.setItem = () => { throw new Error('quota exceeded'); };
    try {
      render(<CapabilityOperationNotice serverId="server-throw" />);
      await waitFor(() => expect(screen.getByText('AI installed helper')).toBeDefined());
      fireEvent.click(document.querySelector('.capability-operation-close') as HTMLButtonElement);
      expect(screen.queryByText('AI installed helper')).toBeNull();
    } finally {
      Storage.prototype.getItem = origGet;
      Storage.prototype.setItem = origSet;
    }
  });

  it('keeps an undismissed session-local terminal card visible when polling returns a newer historical terminal op', async () => {
    vi.useFakeTimers();
    const opA: CapabilityOperation = { ...queued, id: 'op-a', displayName: 'Op A cancelled', updatedAt: 10 };
    const opACancelled: CapabilityOperation = { ...opA, state: 'cancelled', revision: 2, terminal: true, updatedAt: 20 };
    const opBHistorical: CapabilityOperation = {
      ...queued,
      id: 'op-b-hist',
      displayName: 'Op B historical',
      state: 'cancelled',
      revision: 3,
      terminal: true,
      updatedAt: 99,
    };

    capabilityApi.list.mockResolvedValue({ items: [], operations: [opA] });
    capabilityApi.cancel.mockResolvedValue(opACancelled);
    render(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('Op A cancelled')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('Op A cancelled')).toBeDefined();
    expect(screen.getByText('capabilities.state.cancelled')).toBeDefined();

    // Next 4s discovery poll returns newer historical opB alongside opA; opA MUST stay visible!
    capabilityApi.list.mockResolvedValue({ items: [], operations: [opBHistorical, opACancelled] });
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(screen.getByText('Op A cancelled')).toBeDefined();
    expect(screen.queryByText('Op B historical')).toBeNull();

    // Closing opA dismisses it cleanly and opB historical never pops up
    fireEvent.click(document.querySelector('.capability-operation-close') as HTMLButtonElement);
    expect(screen.queryByText('Op A cancelled')).toBeNull();
    expect(screen.queryByText('Op B historical')).toBeNull();
  });

  it('reveals another active confirmation immediately when dismissing a newer queued op and keeps polling the hidden op', async () => {
    vi.useFakeTimers();
    const newerQueued: CapabilityOperation = {
      ...queued,
      id: 'op-queued-newer',
      displayName: 'Newer queued op',
      revision: 1,
      updatedAt: 20,
    };
    const otherConfirm: CapabilityOperation = {
      ...awaitingConfirmation,
      id: 'op-confirm-older',
      displayName: 'Older awaiting confirmation',
      revision: 2,
      updatedAt: 10,
    };
    capabilityApi.list.mockResolvedValue({ items: [], operations: [newerQueued, otherConfirm] });
    capabilityApi.getOperation.mockImplementation(async (id: string) => (
      id === newerQueued.id ? newerQueued : otherConfirm
    ));

    render(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('Newer queued op')).toBeDefined();

    // Dismissing newer queued rev 1 MUST immediately surface the independent confirmation op!
    fireEvent.click(document.querySelector('.capability-operation-close') as HTMLButtonElement);
    expect(screen.queryByText('Newer queued op')).toBeNull();
    expect(screen.getByText('Older awaiting confirmation')).toBeDefined();
    expect(screen.getByRole('button', { name: 'capabilities.installConfirm' })).toBeDefined();

    // Polling MUST still check both active ops so when the hidden op advances to rev 2 it re-appears!
    const newerAdvanced: CapabilityOperation = {
      ...newerQueued,
      state: 'awaiting_confirmation',
      revision: 2,
      artifactDigest: 'artifact-2',
      auditDigest: 'audit-2',
    };
    capabilityApi.getOperation.mockImplementation(async (id: string) => (
      id === newerQueued.id ? newerAdvanced : otherConfirm
    ));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(capabilityApi.getOperation).toHaveBeenCalledWith(newerQueued.id, 'server-1');
    expect(capabilityApi.getOperation).toHaveBeenCalledWith(otherConfirm.id, 'server-1');
    expect(screen.getByText('Newer queued op')).toBeDefined();
  });

  it('does not resurrect a historical terminal card when a stale lower-revision active response arrives later', async () => {
    vi.useFakeTimers();
    const histCancelled: CapabilityOperation = {
      ...queued,
      id: 'op-stale-race',
      displayName: 'Stale race op',
      state: 'cancelled',
      revision: 2,
      terminal: true,
      updatedAt: 20,
    };
    const staleQueued: CapabilityOperation = {
      ...queued,
      id: 'op-stale-race',
      displayName: 'Stale race op',
      state: 'queued',
      revision: 1,
      terminal: false,
      updatedAt: 10,
    };

    // Cold start returns historical cancelled rev 2 -> hidden.
    capabilityApi.list.mockResolvedValue({ items: [], operations: [histCancelled] });
    capabilityApi.getOperation.mockResolvedValue(staleQueued);
    localStorage.setItem(`${LAST_OP_PREFIX}server-1`, histCancelled.id);
    render(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByText('Stale race op')).toBeNull();
    expect(localStorage.getItem(`${LAST_OP_PREFIX}server-1`)).toBeNull();

    // Delayed 4s discovery poll returns stale queued rev 1 (also test savedId race).
    localStorage.setItem(`${LAST_OP_PREFIX}server-1`, histCancelled.id);
    capabilityApi.list.mockResolvedValue({ items: [], operations: [staleQueued] });
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });

    // Store keeps cancelled rev 2, and controller MUST NOT mark it active, persist it, or pop it up!
    expect(getCapabilityOperationSnapshot('server-1')).toMatchObject({ state: 'cancelled', revision: 2 });
    expect(screen.queryByText('Stale race op')).toBeNull();
    expect(localStorage.getItem(`${LAST_OP_PREFIX}server-1`)).toBeNull();
  });

  it('retains an undismissed session-local terminal card even after 12 newer historical terminal ops roll it out of the list', async () => {
    vi.useFakeTimers();
    const opA: CapabilityOperation = { ...queued, id: 'op-a-evicted', displayName: 'Op A kept open', updatedAt: 1 };
    const opACancelled: CapabilityOperation = { ...opA, state: 'cancelled', revision: 2, terminal: true, updatedAt: 2 };
    const twelveNewerHistorical: CapabilityOperation[] = Array.from({ length: 12 }, (_, idx) => ({
      ...queued,
      id: `op-hist-${idx + 1}`,
      displayName: `Historical ${idx + 1}`,
      state: 'cancelled' as const,
      revision: 3,
      terminal: true,
      updatedAt: 100 + idx,
    }));

    capabilityApi.list.mockResolvedValue({ items: [], operations: [opA] });
    capabilityApi.cancel.mockResolvedValue(opACancelled);
    render(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('Op A kept open')).toBeDefined();

    // Next 4s discovery returns 12 newer historical terminals that omit opA completely.
    capabilityApi.list.mockResolvedValue({ items: [], operations: twelveNewerHistorical });
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(screen.getByText('Op A kept open')).toBeDefined();
    expect(screen.queryByText('Historical 12')).toBeNull();

    // Explicit dismiss closes opA cleanly and subsequent polls stay empty.
    fireEvent.click(document.querySelector('.capability-operation-close') as HTMLButtonElement);
    expect(screen.queryByText('Op A kept open')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(screen.queryByText('Op A kept open')).toBeNull();
  });

  it('scopes installing, busy, and confirmation errors to the originating operationId when another awaiting_confirmation op takes over', async () => {
    vi.useFakeTimers();
    const opA: CapabilityOperation = {
      ...awaitingConfirmation,
      id: 'op-install-a',
      displayName: 'Install Op A',
      revision: 2,
      updatedAt: 20,
    };
    const opB: CapabilityOperation = {
      ...awaitingConfirmation,
      id: 'op-confirm-b',
      displayName: 'Confirm Op B',
      revision: 2,
      updatedAt: 10,
    };
    const opBNewer: CapabilityOperation = {
      ...opB,
      revision: 3,
      updatedAt: 30,
    };
    let rejectInstallA!: (err: unknown) => void;
    capabilityApi.list.mockResolvedValue({ items: [], operations: [opA, opB] });
    capabilityApi.decide.mockReturnValue(new Promise((_, reject) => { rejectInstallA = reject; }));
    capabilityApi.getOperation.mockImplementation(async (id: string) => (id === opA.id ? opA : opBNewer));

    render(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('Install Op A')).toBeDefined();

    // Start installing Op A (stays in-flight).
    fireEvent.click(screen.getByRole('button', { name: 'capabilities.installConfirm' }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('capabilities.state.installing')).toBeDefined();

    // Parallel 2s poll advances Op B to a newer updatedAt -> Op B becomes displayed!
    // Op B MUST display its own awaiting_confirmation state with an enabled Install button.
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.getByText('Confirm Op B')).toBeDefined();
    expect(screen.getByText('capabilities.state.awaiting_confirmation')).toBeDefined();
    expect(screen.queryByText('capabilities.state.installing')).toBeNull();
    const opBInstallBtn = screen.getByRole('button', { name: 'capabilities.installConfirm' }) as HTMLButtonElement;
    expect(opBInstallBtn.disabled).toBe(false);

    // Even when Op A's install fails, the error alert must NOT bleed onto Op B!
    rejectInstallA(new Error('network error'));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('Confirm Op B')).toBeDefined();
    expect(screen.queryByText('capabilities.confirmationError')).toBeNull();

    // Dismissing Op B reveals Op A along with Op A's own confirmationError!
    fireEvent.click(document.querySelector('.capability-operation-close') as HTMLButtonElement);
    expect(screen.getByText('Install Op A')).toBeDefined();
    expect(screen.getByText('capabilities.confirmationError')).toBeDefined();
  });

  it('never downgrades a retained evicted terminal card when a delayed initial list response arrives with lower revision', async () => {
    vi.useFakeTimers();
    const opAQueued: CapabilityOperation = {
      ...queued,
      id: 'op-evict-stale',
      displayName: 'Op A stale test',
      state: 'queued',
      revision: 1,
      terminal: false,
      updatedAt: 1,
    };
    const opACancelled: CapabilityOperation = {
      ...opAQueued,
      state: 'cancelled',
      revision: 2,
      terminal: true,
      updatedAt: 2,
    };
    const twelveNewerHistorical: CapabilityOperation[] = Array.from({ length: 12 }, (_, idx) => ({
      ...queued,
      id: `op-hist-late-${idx + 1}`,
      displayName: `Late Historical ${idx + 1}`,
      state: 'cancelled' as const,
      revision: 3,
      terminal: true,
      updatedAt: 200 + idx,
    }));

    // Seed opA rev 1 into store so user can cancel it while the first list request stays in flight!
    setCapabilityOperationSnapshot('server-1', opAQueued);
    let resolveDelayedList!: (value: { items: unknown[]; operations: CapabilityOperation[] }) => void;
    let listCall = 0;
    capabilityApi.list.mockImplementation(() => {
      listCall += 1;
      if (listCall === 1) {
        return new Promise((resolve) => { resolveDelayedList = resolve; });
      }
      return Promise.resolve({ items: [], operations: twelveNewerHistorical });
    });
    capabilityApi.cancel.mockResolvedValue(opACancelled);

    render(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('Op A stale test')).toBeDefined();

    // Step 2: Cancel A -> cancelled rev 2.
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('capabilities.state.cancelled')).toBeDefined();
    expect(localStorage.getItem(`${LAST_OP_PREFIX}server-1`)).toBeNull();

    // Step 3: 4s discovery returns 12 newer historical terminals omitting A -> A stays via retained cache!
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(screen.getByText('Op A stale test')).toBeDefined();
    expect(screen.getByText('capabilities.state.cancelled')).toBeDefined();

    // Step 4: Delayed first list request finally resolves with stale queued rev 1!
    resolveDelayedList({ items: [], operations: [opAQueued] });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Delayed stale list MUST be dropped (store keeps newer list, never regresses A to queued rev 1),
    // while UI keeps displaying retained cancelled rev 2 and localStorage pointer stays empty!
    expect(getCapabilityOperationSnapshot('server-1')).toMatchObject({ id: 'op-hist-late-12', state: 'cancelled', revision: 3 });
    expect(screen.getByText('Op A stale test')).toBeDefined();
    expect(screen.getByText('capabilities.state.cancelled')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull();
    expect(localStorage.getItem(`${LAST_OP_PREFIX}server-1`)).toBeNull();
  });

  it('drops a delayed initial list response after newer discovery polls evicted an unobserved historical terminal op', async () => {
    vi.useFakeTimers();
    const staleQueued: CapabilityOperation = {
      ...queued,
      id: 'op-hist-evicted-race',
      displayName: 'Unobserved historical op',
      state: 'queued',
      revision: 1,
      terminal: false,
      updatedAt: 1,
    };
    const histCancelled: CapabilityOperation = {
      ...staleQueued,
      state: 'cancelled',
      revision: 2,
      terminal: true,
      updatedAt: 2,
    };
    const twelveNewerHistorical: CapabilityOperation[] = Array.from({ length: 12 }, (_, idx) => ({
      ...queued,
      id: `op-newer-hist-${idx + 1}`,
      displayName: `Newer Historical ${idx + 1}`,
      state: 'cancelled' as const,
      revision: 3,
      terminal: true,
      updatedAt: 300 + idx,
    }));

    let resolveInitialList!: (value: { items: unknown[]; operations: CapabilityOperation[] }) => void;
    let callIdx = 0;
    capabilityApi.list.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise((resolve) => { resolveInitialList = resolve; });
      }
      if (callIdx === 2) {
        return Promise.resolve({ items: [], operations: [histCancelled] });
      }
      return Promise.resolve({ items: [], operations: twelveNewerHistorical });
    });
    capabilityApi.getOperation.mockResolvedValue(histCancelled);

    render(<CapabilityOperationNotice serverId="server-1" />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('Unobserved historical op')).toBeNull();

    // 4s poll (#2): returns historical cancelled rev 2 -> hidden.
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(screen.queryByText('Unobserved historical op')).toBeNull();

    // 8s poll (#3): returns 12 newer historical terminals omitting histCancelled -> evicted from store.
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(screen.queryByText('Unobserved historical op')).toBeNull();

    // Delayed initial list (#1) finally resolves with stale queued rev 1 -> MUST be dropped!
    resolveInitialList({ items: [], operations: [staleQueued] });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByText('Unobserved historical op')).toBeNull();
    expect(localStorage.getItem(`${LAST_OP_PREFIX}server-1`)).toBeNull();

    // Even after another 2s status poll window, the stale op MUST NOT pop up as historical cancelled!
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.queryByText('Unobserved historical op')).toBeNull();
    expect(capabilityApi.getOperation).not.toHaveBeenCalledWith(staleQueued.id, 'server-1');
  });
});
