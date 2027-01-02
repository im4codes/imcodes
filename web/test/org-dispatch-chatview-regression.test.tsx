/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/preact';
import {
  buildAgentDelegationReplyInstruction,
  buildAgentDelegationSenderLine,
} from '@shared/agent-delegation.js';
import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } from '@shared/chat-message-origin.js';
import type { OrgUnitRecord } from '@shared/org-units.js';
import type { TimelineEvent } from '../src/ws-client.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown> | string) => {
      if (typeof params === 'string') return params;
      if (params && Object.keys(params).length > 0) return `${key}:${JSON.stringify(params)}`;
      return key;
    },
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

vi.mock('../src/components/FileBrowser.js', () => ({ FileBrowser: () => null }));
vi.mock('../src/components/FloatingPanel.js', () => ({
  FloatingPanel: ({ children }: { children?: preact.ComponentChildren }) => <div>{children}</div>,
}));
vi.mock('../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({ value: true, rawValue: true, loaded: true, loading: false, stale: false, error: null, setValue: vi.fn() }),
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
    id: 'ou_remote_same',
    userId: 'u1',
    parentId: 'ou_hq',
    kind: 'department',
    name: 'Remote Same-Name Dept',
    description: null,
    headServerId: 'srv-2',
    headSessionKey: 'deck_worker_same',
    sortOrder: 3,
    createdAt: 1,
    updatedAt: 1,
  },
];

vi.mock('../src/stores/org-units-store.js', () => ({
  useOrgUnitsSnapshot: () => ({ units: mockUnits, loading: false, loaded: true, error: null }),
}));

vi.mock('../src/stores/org-dispatches-store.js', () => ({
  useOrgDispatches: () => ({ dispatches: [], loading: false, loaded: true, error: null }),
}));

import { ChatView } from '../src/components/ChatView.js';
import { __resetOpcHubStoreForTests } from '../src/stores/opc-hub-store.js';

function makeUserEvent(id: string, text: string, ts: number, origin: string = CHAT_MESSAGE_ORIGINS.AGENT): TimelineEvent {
  return {
    eventId: id,
    sessionId: 'deck_hq_brain',
    ts,
    seq: ts,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type: 'user.message',
    payload: {
      text,
      [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: origin,
    },
  } as unknown as TimelineEvent;
}

describe('ChatView direct department reply regression', () => {
  beforeEach(() => {
    __resetOpcHubStoreForTests();
    if (!globalThis.ResizeObserver) {
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: class {
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      });
    }
    if (!globalThis.IntersectionObserver) {
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: class {
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      });
    }
  });

  afterEach(() => {
    cleanup();
    __resetOpcHubStoreForTests();
  });

  it('renders OrgDepartmentReplyCard only for same-server upward replies, preserves trailing reply card, and keeps non-upward/cross-server/self/plain messages untouched', () => {
    const upwardWithReply = [
      buildAgentDelegationSenderLine('deck_eng_brain', 'Eng'),
      '',
      'Rollout completed safely.',
      '',
      buildAgentDelegationReplyInstruction('deck_eng_brain'),
    ].join('\n');

    const emptyProseWithReply = [
      buildAgentDelegationSenderLine('deck_eng_brain', 'Eng'),
      '',
      buildAgentDelegationReplyInstruction('deck_eng_brain'),
    ].join('\n');

    const crossServerSameName = [
      buildAgentDelegationSenderLine('deck_worker_same', 'Worker'),
      '',
      'Same-name sender from local srv-1.',
    ].join('\n');

    const plainText = 'Regular human message to Chairman Office.';

    const hqView = render(
      <ChatView
        serverId="srv-1"
        sessionId="deck_hq_brain"
        loading={false}
        events={[
          makeUserEvent('e-upward', upwardWithReply, 1000),
          makeUserEvent('e-empty', emptyProseWithReply, 2000),
          makeUserEvent('e-cross', crossServerSameName, 3000),
          makeUserEvent('e-plain', plainText, 4000, CHAT_MESSAGE_ORIGINS.USER),
        ]}
      />,
    );

    const upwardBubble = hqView.container.querySelector('[data-event-id="e-upward"]')!;
    expect(upwardBubble.querySelector('[data-testid="org-department-reply-card"]')).not.toBeNull();
    expect(upwardBubble.querySelector('[data-testid="org-department-reply-sender"]')?.textContent).toBe('Engineering Dept');
    expect(upwardBubble.querySelector('[data-testid="org-department-reply-body"]')?.textContent).toContain('Rollout completed safely.');
    // Trailing reply instruction card MUST still be rendered alongside the reply card.
    expect(upwardBubble.querySelector('.delegation-protocol-card--reply')).not.toBeNull();

    const emptyBubble = hqView.container.querySelector('[data-event-id="e-empty"]')!;
    expect(emptyBubble.querySelector('[data-testid="org-department-reply-card"]')).toBeNull();
    expect(emptyBubble.textContent).not.toContain('<imcodes-agent-delegation-sender-v1>');
    expect(emptyBubble.querySelector('.delegation-protocol-card--reply')).not.toBeNull();

    const crossBubble = hqView.container.querySelector('[data-event-id="e-cross"]')!;
    expect(crossBubble.querySelector('[data-testid="org-department-reply-card"]')).toBeNull();
    expect(crossBubble.textContent).toContain('Same-name sender from local srv-1.');
    expect(crossBubble.textContent).not.toContain('Remote Same-Name Dept');

    const plainBubble = hqView.container.querySelector('[data-event-id="e-plain"]')!;
    expect(plainBubble.querySelector('[data-testid="org-department-reply-card"]')).toBeNull();
    expect(plainBubble.querySelector('[data-testid="org-dispatch-report-card"]')).toBeNull();
    expect(plainBubble.textContent).toContain('Regular human message to Chairman Office.');
    hqView.unmount();

    // Non-upward (downward HQ -> eng), lateral sibling (fin -> eng), and self-echo (eng -> eng) on deck_eng_brain.
    const downward = `${buildAgentDelegationSenderLine('deck_hq_brain', 'HQ')}\n\nPlease check prod.`;
    const sibling = `${buildAgentDelegationSenderLine('deck_fin_brain', 'Fin')}\n\nPeer question.`;
    const selfEcho = `${buildAgentDelegationSenderLine('deck_eng_brain', 'Eng')}\n\nSelf note.`;

    const engView = render(
      <ChatView
        serverId="srv-1"
        sessionId="deck_eng_brain"
        loading={false}
        events={[
          makeUserEvent('e-down', downward, 5000),
          makeUserEvent('e-sib', sibling, 6000),
          makeUserEvent('e-self', selfEcho, 7000),
        ]}
      />,
    );
    expect(engView.container.querySelector('[data-event-id="e-down"] [data-testid="org-department-reply-card"]')).toBeNull();
    expect(engView.container.querySelector('[data-event-id="e-sib"] [data-testid="org-department-reply-card"]')).toBeNull();
    expect(engView.container.querySelector('[data-event-id="e-self"] [data-testid="org-department-reply-card"]')).toBeNull();
    expect(engView.container.querySelector('[data-event-id="e-down"]')?.textContent).toContain('Please check prod.');
    expect(engView.container.querySelector('[data-event-id="e-sib"]')?.textContent).toContain('Peer question.');
    expect(engView.container.querySelector('[data-event-id="e-self"]')?.textContent).toContain('Self note.');
  });
});
