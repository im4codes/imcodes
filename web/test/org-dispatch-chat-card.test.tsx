/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import type { OrgDispatchRecord } from '@shared/org-dispatches.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import { OrgDispatchChatCard } from '../src/components/opc/OrgDispatchChatCard.js';

function makeDispatch(overrides: Partial<OrgDispatchRecord> = {}): OrgDispatchRecord {
  return {
    id: 'row-1',
    userId: 'u1',
    dispatchId: 'raw_internal_dispatch_id_999',
    fromUnitId: 'u_hq',
    targetUnitId: 'u_sales',
    targetUnitName: 'Sales Dept',
    fromServerId: 'srv-1',
    fromSessionKey: 'deck_hq_brain',
    targetServerId: 'srv-1',
    targetSessionKey: 'deck_sales_brain',
    title: 'Send partner proposal',
    summary: 'Include timeline and pricing',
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

describe('OrgDispatchChatCard', () => {
  afterEach(() => {
    cleanup();
  });

  it('derives badges cleanly, fires jump callback, and never exposes raw dispatch/session IDs', () => {
    const onJump = vi.fn();
    const { getByTestId, rerender } = render(
      <OrgDispatchChatCard
        dispatch={makeDispatch()}
        liveRuntime={{ sessionBusy: true }}
        onJumpToDepartment={onJump}
      />,
    );

    const card = getByTestId('org-dispatch-chat-card');
    expect(card.getAttribute('data-badge')).toBe('in_progress');
    expect(card.textContent).toContain('Sales Dept');
    expect(card.textContent).toContain('Send partner proposal');
    expect(card.textContent).not.toContain('raw_internal_dispatch_id_999');
    expect(card.textContent).not.toContain('deck_sales_brain');
    expect(card.textContent).not.toContain('deck_hq_brain');

    fireEvent.click(getByTestId('org-dispatch-jump-btn'));
    expect(onJump).toHaveBeenCalledTimes(1);

    rerender(
      <OrgDispatchChatCard
        dispatch={makeDispatch({ needsDecision: true })}
      />,
    );
    expect(getByTestId('org-dispatch-chat-card').getAttribute('data-badge')).toBe('needs_decision');

    rerender(
      <OrgDispatchChatCard
        dispatch={makeDispatch({ status: 'completed', resultSummary: 'Sent and confirmed' })}
      />,
    );
    expect(getByTestId('org-dispatch-chat-card').getAttribute('data-badge')).toBe('completed');
    expect(getByTestId('org-dispatch-chat-card').textContent).toContain('Sent and confirmed');
  });
});
