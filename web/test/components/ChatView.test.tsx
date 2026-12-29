/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { act, render, waitFor, cleanup, fireEvent, screen } from '@testing-library/preact';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatView,
  __buildViewItemsForTests,
  __buildViewItemsTailForTests,
  __clearChatLocalImagePreviewCacheForTests,
  formatChatDateTime,
} from '../../src/components/ChatView.js';
import { DAEMON_USER_NOTICE_CODE } from '../../../shared/daemon-user-notices.js';
import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } from '../../../shared/chat-message-origin.js';
import {
  SESSION_CONTROL_TIMELINE_REASON_USER_CANCEL,
  SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT,
  SESSION_CONTROL_TIMELINE_STATE_COMPACTING,
  SESSION_CONTROL_TIMELINE_STATE_STOPPING,
} from '../../../shared/session-control-commands.js';
import {
  __resetSessionRepoContextStoreForTests,
  ingestSessionRepoContext,
} from '../../src/session-repo-context-store.js';
import {
  CHAT_INITIAL_RENDER_ITEM_LIMIT,
  PREVIEW_EVENT_TAIL_LIMIT,
  PREVIEW_RENDER_ITEM_LIMIT,
} from '../../src/chat-render-limits.js';
import {
  PEER_AUDIT_REWORK_AUTOMATION_KIND,
  SUPERVISION_AUDIT_DELEGATION_AUTOMATION_KIND,
  SUPERVISION_AUDIT_HEARTBEAT_AUTOMATION_KIND,
  SUPERVISION_AUDIT_MARKER_CORRECTION_AUTOMATION_KIND,
  SUPERVISION_AUDIT_TARGET_RECOVERY_AUTOMATION_KIND,
  SUPERVISION_AUTO_AUDIT_MODE_CONTROL_AUTOMATION_KIND,
  SUPERVISION_AUTOMATION_KIND_PREFIX,
  SUPERVISION_CONTINUE_AUTOMATION_KIND,
  SUPERVISION_EXECUTION_STATUS_MARKERS,
  SUPERVISION_IMPLEMENTATION_HEARTBEAT_AUTOMATION_KIND,
  SUPERVISION_POST_AUDIT_FINALIZATION_AUTOMATION_KIND,
  SUPERVISION_USER_PROMPT_LABEL_KEYS,
  SUPERVISION_WAITING_HEARTBEAT_AUTOMATION_KIND,
} from '../../../shared/supervision-config.js';
import { TASK_PAIR_HEARTBEAT_AUTOMATION_KIND, TASK_PAIR_TIMELINE_EVENT } from '../../../shared/task-pair.js';
import {
  DELEGATION_CLAIM_METADATA_FIELD,
  type DelegationClaimProjection,
} from '../../../shared/delegation-claim.js';
import { SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT } from '../../../shared/supervision-assignment-start.js';
import {
  SDK_SUBAGENT_DETAIL_KIND,
  SDK_SUBAGENT_PROVIDER_KINDS,
  SDK_SUBAGENT_PROVIDERS,
  SDK_SUBAGENT_SCHEMA_VERSION,
  SDK_SUBAGENT_STATUS,
  SDK_SUBAGENT_TASK_TYPES,
} from '@shared/sdk-subagent-status.js';
import { markTimelineHistoryReset, markTimelineTailUpdate } from '../../src/timeline/timeline-history-meta.js';
import { PRE_ASK_FLUSH_REORDER_WINDOW_MS } from '../../src/find-pending-question.js';
import type { TimelineEvent } from '../../src/ws-client.js';
import { APP_THEME_MODE, APP_THEME_STORAGE_KEY } from '../../../shared/theme.js';

const chatMarkdownRenderSpy = vi.hoisted(() => vi.fn());
const showToolCallsPref = vi.hoisted(() => ({
  value: true as boolean | null,
}));

type ViewportListener = () => void;
const visualViewportListeners = new Map<string, Set<ViewportListener>>();
const visualViewportMock = {
  height: 800,
  addEventListener: vi.fn((type: string, listener: ViewportListener) => {
    if (!visualViewportListeners.has(type)) visualViewportListeners.set(type, new Set());
    visualViewportListeners.get(type)!.add(listener);
  }),
  removeEventListener: vi.fn((type: string, listener: ViewportListener) => {
    visualViewportListeners.get(type)?.delete(listener);
  }),
};

function emitVisualViewport(type: string) {
  for (const listener of visualViewportListeners.get(type) ?? []) listener();
}

function findTextNode(root: Node, needle: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    if (node.textContent?.includes(needle)) return node as Text;
    node = walker.nextNode();
  }
  throw new Error(`Text node not found: ${needle}`);
}

function selectText(node: Text, start: number, end: number) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  document.dispatchEvent(new Event('selectionchange'));
}

function installRenderedLineMeasurement(initialLines: number) {
  let renderedLines = initialLines;
  const callbacks = new Set<ResizeObserverCallback>();
  const originalResizeObserver = globalThis.ResizeObserver;
  const scrollHeightSpy = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function () {
    return this.classList.contains('chat-user-message-fold-content') ? renderedLines * 20 : 0;
  });
  const originalGetComputedStyle = window.getComputedStyle.bind(window);
  const computedStyleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudoElement) => {
    const style = originalGetComputedStyle(element, pseudoElement);
    if (!element.classList.contains('chat-user-message-fold-content')) return style;
    return new Proxy(style, {
      get(target, property, receiver) {
        if (property === 'lineHeight') return '20px';
        if (property === 'fontSize') return '14px';
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  });
  class ControlledResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      callbacks.add(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    writable: true,
    value: ControlledResizeObserver,
  });
  return {
    setRenderedLines(lines: number) {
      renderedLines = lines;
      act(() => {
        for (const callback of callbacks) callback([], {} as ResizeObserver);
      });
    },
    restore() {
      scrollHeightSpy.mockRestore();
      computedStyleSpy.mockRestore();
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: originalResizeObserver,
      });
    },
  };
}

describe('formatChatDateTime', () => {
  const now = new Date(2026, 6, 11, 18, 0, 0).getTime();

  it('shows seconds without a date for messages from today', () => {
    const ts = new Date(2026, 6, 11, 17, 50, 9).getTime();
    expect(formatChatDateTime(ts, now)).toBe(new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }));
  });

  it('adds the date for messages outside today', () => {
    const ts = new Date(2026, 6, 10, 17, 50, 9).getTime();
    expect(formatChatDateTime(ts, now)).toBe(new Date(ts).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }));
  });

  it('formats dates with the active i18n locale instead of the system locale', () => {
    const ts = new Date(2026, 6, 10, 17, 50, 9).getTime();
    const formatted = formatChatDateTime(ts, now, 'zh-CN');
    expect(formatted).toBe(new Date(ts).toLocaleString('zh-CN', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }));
    expect(formatted).not.toMatch(/\bJul\b/i);
  });
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const translations: Record<string, string> = {
        'session.state_idle': 'Agent idle — waiting for input',
        'session.state_running': 'Agent working...',
        'session.state_started': 'Session started',
        'session.state_starting': 'Session starting...',
        'session.state_stopped': 'Session stopped',
        'session.state_stop_requested': 'Stop requested',
        'session.state_stopping': 'Stopping...',
        'session.state_compacting': 'Compacting context...',
        'session.state_error_detail': 'Error: {{error}}',
        'share.actorLabel': '{{name}} · {{role}}',
        'share.role.viewer': 'Viewer',
        'share.role.participant': 'Participant',
        'share.role.serverMember': 'Server member',
        'share.role.serverManager': 'Server manager',
        'share.role.system': 'System',
        'chat.execution_status.waiting': 'Waiting',
        'chat.execution_status.needs_input': 'Needs input',
        'chat.supervision_prompt.supervision_heartbeat': 'Supervision heartbeat',
        'chat.supervision_prompt.audit_heartbeat': 'Audit heartbeat',
        'chat.supervision_prompt.implementation_heartbeat': 'Implementation heartbeat',
        'chat.supervision_prompt.pair_heartbeat': 'Pair heartbeat',
        'chat.supervision_prompt.continue': 'Supervision continuation',
        'chat.supervision_prompt.post_audit_finalization': 'Post-audit finalization',
        'chat.supervision_prompt.audit_delegation': 'Audit delegation',
        'chat.supervision_prompt.audit_target_recovery': 'Audit target recovery',
        'chat.supervision_prompt.audit_marker_correction': 'Audit marker correction',
        'chat.supervision_prompt.peer_audit_rework': 'Peer audit rework',
        'chat.supervision_prompt.auto_audit_mode_control': 'Auto-audit mode update',
        'chat.supervision_prompt.generic': 'Supervision automation',
        'chat.supervision_prompt.show_details': 'Show supervision prompt details',
        'chat.supervision_prompt.hide_details': 'Hide supervision prompt details',
        'chat.supervision_status_run.heartbeats_one': '{{count}} heartbeat',
        'chat.supervision_status_run.heartbeats_other': '{{count}} heartbeats',
        'chat.supervision_status_run.waiting_one': '{{count}} waiting marker',
        'chat.supervision_status_run.waiting_other': '{{count}} waiting markers',
        'chat.supervision_status_run.expand': 'Show repeated supervision status',
        'chat.supervision_status_run.collapse': 'Hide repeated supervision status',
        'chat.supervision_status_run.summary': '{{heartbeats}} · {{waiting}} · {{timeRange}}',
        'chat.daemon_notice.supervision_human_input_blocker': '⚠️ Localized human-input blocker warning.',
        'chat.theme_switch_to_dark': 'Switch to dark mode',
        'chat.theme_switch_to_light': 'Switch to light mode',
      };
      const pluralKey = typeof options?.count === 'number'
        ? `${key}_${options.count === 1 ? 'one' : 'other'}`
        : key;
      const template = translations[pluralKey] ?? translations[key] ?? key;
      return template.replace(/\{\{(\w+)\}\}/g, (_, name) => String(options?.[name] ?? ''));
    },
  }),
}));

describe('assistant execution status chips', () => {
  const assistant = (
    text: string,
    payload: Record<string, unknown> = {},
    eventId = 'assistant-status',
  ) => ({
    eventId,
    type: 'assistant.text',
    ts: 1_700_000_000_001,
    payload: { text, ...payload },
  }) as any;

  it('renders a trusted structured daemon warning through i18n instead of its English fallback', () => {
    const event = {
      ...assistant('⚠️ Automation returned control because the executing session reported a human-input blocker.', {
        streaming: false,
        automation: true,
        automationKind: 'supervision-warning',
        noticeCode: DAEMON_USER_NOTICE_CODE.SUPERVISION_HUMAN_INPUT_BLOCKER,
        noticeParams: {},
      }),
      source: 'daemon',
      confidence: 'high',
    };
    const { container } = render(
      <ChatView events={[event]} loading={false} sessionId="deck_main_brain" />,
    );
    expect(container.textContent).toContain('Localized human-input blocker warning');
    expect(container.textContent).not.toContain('Automation returned control because');
  });

  it('keeps legacy and unknown notice text as the readable fallback', () => {
    const legacy = assistant('Legacy daemon warning', { streaming: false }, 'legacy-warning');
    const unknown = {
      ...assistant('Future daemon warning', {
        streaming: false,
        noticeCode: 'future_notice_code',
        noticeParams: {},
      }, 'future-warning'),
      source: 'daemon',
      confidence: 'high',
    };
    const { container } = render(
      <ChatView events={[legacy, unknown]} loading={false} sessionId="deck_main_brain" />,
    );
    expect(container.textContent).toContain('Legacy daemon warning');
    expect(container.textContent).toContain('Future daemon warning');
  });

  it('does not let an agent-authored payload spoof a trusted daemon notice', () => {
    const event = {
      ...assistant('Agent-authored text remains intact', {
        streaming: false,
        noticeCode: DAEMON_USER_NOTICE_CODE.SUPERVISION_HUMAN_INPUT_BLOCKER,
        noticeParams: {},
      }),
      source: 'provider',
      confidence: 'high',
    };
    const { container } = render(
      <ChatView events={[event]} loading={false} sessionId="deck_main_brain" />,
    );
    expect(container.textContent).toContain('Agent-authored text remains intact');
    expect(container.textContent).not.toContain('Localized human-input blocker warning');
  });

  it.each([
    [SUPERVISION_EXECUTION_STATUS_MARKERS.WAITING, 'Waiting', 'waiting', '⏳'],
    [SUPERVISION_EXECUTION_STATUS_MARKERS.NEEDS_INPUT, 'Needs input', 'needs-input', '⏸️'],
  ])('renders a completed %s marker as an accessible chip while hiding the marker', (marker, label, stateClass, glyph) => {
    const { container } = render(
      <ChatView
        events={[assistant(`Visible answer\n${marker}`, { streaming: false })]}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    const chip = container.querySelector(`.chat-execution-status-chip.${stateClass}`);
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toBe(`${glyph}${label}`);
    expect(chip?.getAttribute('aria-label')).toBe(label);
    expect(chip?.getAttribute('title')).toBe(label);
    expect(container.textContent).toContain('Visible answer');
    expect(container.textContent).not.toContain(marker);
  });

  it('uses the shared authored-line parser so quoted, inline and fenced examples stay visible without chips', () => {
    const waiting = SUPERVISION_EXECUTION_STATUS_MARKERS.WAITING;
    const needsInput = SUPERVISION_EXECUTION_STATUS_MARKERS.NEEDS_INPUT;
    const examples = [
      `> ${waiting}`,
      `inline ${needsInput}`,
      ['```md', waiting, '```'].join('\n'),
    ];
    const { container } = render(
      <ChatView
        events={examples.map((text, index) => assistant(text, { streaming: false }, `example-${index}`))}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.querySelector('.chat-execution-status-chip')).toBeNull();
    for (const marker of [waiting, needsInput]) expect(container.textContent).toContain(marker);
  });

  it('does not show a chip for an in-progress streaming marker and shows it after the stable event completes', () => {
    const marker = SUPERVISION_EXECUTION_STATUS_MARKERS.WAITING;
    const initial = render(
      <ChatView
        events={[assistant(`Partial\n${marker}`, { streaming: true })]}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );
    expect(initial.container.querySelector('.chat-execution-status-chip')).toBeNull();

    initial.rerender(
      <ChatView
        events={[assistant(`Complete\n${marker}`, { streaming: false })]}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );
    expect(initial.container.querySelector('.chat-execution-status-chip.waiting')).not.toBeNull();
  });

  it('renders a marker-only completed message as only the status chip without an empty rich-text bubble', () => {
    const marker = SUPERVISION_EXECUTION_STATUS_MARKERS.NEEDS_INPUT;
    const { container } = render(
      <ChatView
        events={[assistant(marker, { streaming: false })]}
        loading={false}
        sessionId="deck_sub_worker"
      />,
    );

    expect(container.querySelector('.chat-execution-status-chip.needs-input')).not.toBeNull();
    expect(container.querySelector('.chat-rich-text')).toBeNull();
    expect(container.querySelector('.chat-assistant-status-only')).not.toBeNull();
    expect(container.querySelector('.chat-assistant-status-only .chat-bubble-time')).toBeNull();
    expect(container.textContent).not.toContain(marker);
  });
});

describe('supervision automation prompt labels', () => {
  const prompt = '[Contract: supervision_waiting_heartbeat_v1] {"contractRefs":["supervision_messaging_v1"]}';
  const userMessage = (
    automationKind: string | undefined,
    automation = true,
    eventId = 'automation-prompt',
  ) => ({
    eventId,
    type: 'user.message',
    ts: 1_700_000_000_002,
    payload: { text: prompt, automation, ...(automationKind ? { automationKind } : {}) },
  }) as any;
  const expectedLabelByKey: Record<string, string> = {
    'chat.supervision_prompt.supervision_heartbeat': 'Supervision heartbeat',
    'chat.supervision_prompt.audit_heartbeat': 'Audit heartbeat',
    'chat.supervision_prompt.implementation_heartbeat': 'Implementation heartbeat',
    'chat.supervision_prompt.pair_heartbeat': 'Pair heartbeat',
    'chat.supervision_prompt.continue': 'Supervision continuation',
    'chat.supervision_prompt.post_audit_finalization': 'Post-audit finalization',
    'chat.supervision_prompt.audit_delegation': 'Audit delegation',
    'chat.supervision_prompt.audit_target_recovery': 'Audit target recovery',
    'chat.supervision_prompt.audit_marker_correction': 'Audit marker correction',
    'chat.supervision_prompt.peer_audit_rework': 'Peer audit rework',
    'chat.supervision_prompt.auto_audit_mode_control': 'Auto-audit mode update',
  };
  const knownPromptCases = [
    [SUPERVISION_WAITING_HEARTBEAT_AUTOMATION_KIND, 'chat.supervision_prompt.supervision_heartbeat'],
    [SUPERVISION_AUDIT_HEARTBEAT_AUTOMATION_KIND, 'chat.supervision_prompt.audit_heartbeat'],
    [SUPERVISION_IMPLEMENTATION_HEARTBEAT_AUTOMATION_KIND, 'chat.supervision_prompt.implementation_heartbeat'],
    [TASK_PAIR_HEARTBEAT_AUTOMATION_KIND, 'chat.supervision_prompt.pair_heartbeat'],
    [SUPERVISION_CONTINUE_AUTOMATION_KIND, 'chat.supervision_prompt.continue'],
    [SUPERVISION_POST_AUDIT_FINALIZATION_AUTOMATION_KIND, 'chat.supervision_prompt.post_audit_finalization'],
    [SUPERVISION_AUDIT_DELEGATION_AUTOMATION_KIND, 'chat.supervision_prompt.audit_delegation'],
    [SUPERVISION_AUDIT_TARGET_RECOVERY_AUTOMATION_KIND, 'chat.supervision_prompt.audit_target_recovery'],
    [SUPERVISION_AUDIT_MARKER_CORRECTION_AUTOMATION_KIND, 'chat.supervision_prompt.audit_marker_correction'],
    [PEER_AUDIT_REWORK_AUTOMATION_KIND, 'chat.supervision_prompt.peer_audit_rework'],
    [SUPERVISION_AUTO_AUDIT_MODE_CONTROL_AUTOMATION_KIND, 'chat.supervision_prompt.auto_audit_mode_control'],
  ] as const;

  it.each(knownPromptCases)(
    'renders known kind %s as its one-line label without exposing prompt JSON while collapsed',
    (automationKind, labelKey) => {
      expect(SUPERVISION_USER_PROMPT_LABEL_KEYS[automationKind]).toBe(labelKey);
      const { container } = render(
        <ChatView
          events={[userMessage(automationKind, true, `known-${automationKind}`)]}
          loading={false}
          sessionId={automationKind.includes('audit') ? 'deck_sub_auditor' : 'deck_main_brain'}
        />,
      );

      const disclosure = container.querySelector('.chat-supervision-prompt-toggle');
      const heartbeat = [
        SUPERVISION_WAITING_HEARTBEAT_AUTOMATION_KIND,
        SUPERVISION_AUDIT_HEARTBEAT_AUTOMATION_KIND,
        SUPERVISION_IMPLEMENTATION_HEARTBEAT_AUTOMATION_KIND,
        TASK_PAIR_HEARTBEAT_AUTOMATION_KIND,
      ].includes(automationKind as never);
      expect(disclosure?.textContent).toBe(`${heartbeat ? '❤️' : ''}${expectedLabelByKey[labelKey]}`);
      expect(container.querySelector('.chat-supervision-prompt')?.classList.contains('is-heartbeat')).toBe(heartbeat);
      expect(disclosure?.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('.chat-supervision-prompt-details')).toBeNull();
      expect(container.textContent).not.toContain('contractRefs');
      expect(container.querySelector('.chat-user-message-fold')).toBeNull();
    },
  );

  it('uses a generic label for unknown supervision kinds but leaves other automation and ordinary messages unchanged', () => {
    const { container } = render(
      <ChatView
        events={[
          userMessage(`${SUPERVISION_AUTOMATION_KIND_PREFIX}future-kind`, true, 'future-supervision'),
          userMessage('other-automation', true, 'other-automation'),
          userMessage(SUPERVISION_WAITING_HEARTBEAT_AUTOMATION_KIND, false, 'non-automation-known-kind'),
          userMessage(undefined, false, 'ordinary-user'),
        ]}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.querySelector('.chat-supervision-prompt-toggle')?.textContent).toBe('Supervision automation');
    expect(container.querySelectorAll('.chat-user-message-fold')).toHaveLength(3);
    expect(container.textContent?.match(/contractRefs/g)).toHaveLength(3);
  });

  it('reveals the complete original prompt on demand inside a bounded debug panel', () => {
    const firstKind = SUPERVISION_WAITING_HEARTBEAT_AUTOMATION_KIND;
    const { container } = render(
      <ChatView
        events={[userMessage(firstKind)]}
        loading={false}
        sessionId="deck_sub_worker"
      />,
    );
    const disclosure = container.querySelector('.chat-supervision-prompt-toggle') as HTMLButtonElement;
    fireEvent.click(disclosure);

    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.chat-supervision-prompt-details')?.textContent).toBe(prompt);
    expect(disclosure.getAttribute('title')).toBe('Hide supervision prompt details');
  });
});

describe('repeated supervision heartbeat and WAITING presentation', () => {
  const heartbeat = (eventId: string, ts: number) => ({
    eventId,
    type: 'user.message',
    ts,
    payload: {
      text: '[heartbeat contract]',
      automation: true,
      automationKind: SUPERVISION_WAITING_HEARTBEAT_AUTOMATION_KIND,
    },
  }) as any;
  const marker = (eventId: string, ts: number, value = SUPERVISION_EXECUTION_STATUS_MARKERS.WAITING) => ({
    eventId,
    type: 'assistant.text',
    ts,
    payload: { text: value, streaming: false },
  }) as any;
  const content = (eventId: string, ts: number, text = 'Real assistant content') => ({
    eventId,
    type: 'assistant.text',
    ts,
    payload: { text, streaming: false },
  }) as any;

  it('folds only consecutive heartbeat/marker-only WAITING rows and expands to the unchanged original chips', () => {
    const events = [
      heartbeat('h1', 1_700_000_000_001),
      marker('w1', 1_700_000_000_002),
      heartbeat('h2', 1_700_000_000_003),
      content('answer', 1_700_000_000_004),
      marker('needs-input', 1_700_000_000_005, SUPERVISION_EXECUTION_STATUS_MARKERS.NEEDS_INPUT),
      heartbeat('h3', 1_700_000_000_006),
      marker('w2', 1_700_000_000_007),
    ];
    const { container } = render(
      <ChatView events={events} loading={false} sessionId="deck_main_brain" />,
    );

    const summaries = container.querySelectorAll('.chat-supervision-status-run-toggle');
    expect(summaries).toHaveLength(2);
    expect(summaries[0]?.getAttribute('aria-expanded')).toBe('false');
    expect(summaries[0]?.textContent).toContain('2 heartbeats');
    expect(summaries[0]?.textContent).toContain('1 waiting marker');
    expect(container.textContent).toContain('Real assistant content');
    expect(container.querySelector('.chat-execution-status-chip.needs-input')).not.toBeNull();
    expect(container.querySelectorAll('.chat-supervision-prompt-toggle')).toHaveLength(0);
    expect(container.querySelectorAll('.chat-execution-status-chip.waiting')).toHaveLength(0);

    (summaries[0] as HTMLButtonElement).focus();
    fireEvent.click(summaries[0]);
    expect(summaries[0]?.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(summaries[0]);
    expect(container.querySelectorAll('.chat-supervision-prompt-toggle')).toHaveLength(2);
    expect(container.querySelectorAll('.chat-execution-status-chip.waiting')).toHaveLength(1);
  });

  it('forms and extends one run on live append without touching a singleton', () => {
    const first = heartbeat('live-h1', 1_700_000_001_001);
    const view = render(
      <ChatView events={[first]} loading={false} sessionId="deck_main_brain" />,
    );
    expect(view.container.querySelector('.chat-supervision-status-run-toggle')).toBeNull();
    expect(view.container.querySelector('.chat-supervision-prompt-toggle')).not.toBeNull();

    view.rerender(
      <ChatView
        events={[first, marker('live-w1', 1_700_000_001_002)]}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );
    const firstSummary = view.container.querySelector('.chat-supervision-status-run-toggle') as HTMLButtonElement;
    expect(firstSummary).not.toBeNull();
    fireEvent.click(firstSummary);
    expect(firstSummary.getAttribute('aria-expanded')).toBe('true');

    view.rerender(
      <ChatView
        events={[first, marker('live-w1', 1_700_000_001_002), heartbeat('live-h2', 1_700_000_001_003)]}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );
    const summary = view.container.querySelector('.chat-supervision-status-run-toggle');
    expect(summary).toBe(firstSummary);
    expect(summary?.getAttribute('aria-expanded')).toBe('true');
    expect(summary?.textContent).toContain('2 heartbeats');
    expect(summary?.textContent).toContain('1 waiting marker');
  });

  it('keeps a 3000-event restored run as one bounded view item with the full count', () => {
    const events = Array.from({ length: 3_000 }, (_, index) => (
      index % 2 === 0
        ? heartbeat(`bulk-h-${index}`, 1_700_001_000_000 + index)
        : marker(`bulk-w-${index}`, 1_700_001_000_000 + index)
    ));

    const allItems = __buildViewItemsForTests(events, true);
    expect(allItems).toHaveLength(1);
    expect(allItems[0]).toMatchObject({
      type: 'supervision-status-run',
      heartbeatCount: 1_500,
      waitingCount: 1_500,
    });
    expect((allItems[0] as any).statusItems).toHaveLength(3_000);

    const tail = __buildViewItemsTailForTests(events, true, 100);
    expect(tail.windowStartIndex).toBe(0);
    expect(tail.items).toHaveLength(1);
    expect(tail.items[0]).toMatchObject({ heartbeatCount: 1_500, waitingCount: 1_500 });
  });
});

vi.mock('../../src/components/ChatMarkdown.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/components/ChatMarkdown.js')>('../../src/components/ChatMarkdown.js');
  return {
    ChatMarkdown: (props: Parameters<typeof actual.ChatMarkdown>[0]) => {
      chatMarkdownRenderSpy(props.text);
      if (props.onCloudDocClick || props.onRemoteDesktopClick || props.onRemoteDesktopQuote || props.text.includes('[RemoteDesktop:') || props.text.includes('$$(')) {
        return <actual.ChatMarkdown {...props} />;
      }
      const { text, onUrlClick } = props;
      const url = text.match(/https?:\/\/\S+/)?.[0];
      if (url) {
        return (
          <a
            class="chat-external-link"
            href={url}
            onClick={(e) => {
              e.preventDefault();
              onUrlClick?.(url);
            }}
          >
            {url}
          </a>
        );
      }
      return <div>{text}</div>;
    },
  };
});

vi.mock('../../src/components/FileBrowser.js', () => ({
  FileBrowser: () => null,
}));

vi.mock('../../src/components/FloatingPanel.js', () => ({
  FloatingPanel: ({ children }: { children?: preact.ComponentChildren }) => <div>{children}</div>,
}));

// Force the show-tool-calls preference to "developer view" for ChatView's
// timeline tests. Production default for an undecided pref is also developer
// view, with a chooser prompt still visible; these tests assert tool-row
// markup without the extra prompt unless they explicitly change this value.
// Other usePref features (parse, save, etc.) aren't exercised here, so a
// minimal stub is enough.
vi.mock('../../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({
    value: showToolCallsPref.value,
    rawValue: showToolCallsPref.value,
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    save: async () => undefined,
    set: () => undefined,
    reload: async () => true,
  }),
}));

describe('ChatView', () => {
  it('canonicalizes hidden chat paths before dispatching preview reads', () => {
    const onPreviewFile = vi.fn();
    const ws = { onMessage: vi.fn(() => () => undefined) };
    const { container } = render(
      <ChatView
        events={[{
          eventId: 'hidden-preview',
          type: 'user.message',
          ts: Date.now(),
          payload: {
            text: 'Open ./.hidden/../.config/settings.json',
            [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT,
          },
        }] as any}
        loading={false}
        sessionId="deck_main_brain"
        ws={ws as any}
        workdir="/home/ai/project/"
        onPreviewFile={onPreviewFile}
      />,
    );
    fireEvent.click(container.querySelector('.chat-path-link') as HTMLElement);
    expect(onPreviewFile).toHaveBeenCalledWith(expect.objectContaining({
      path: '/home/ai/project/.config/settings.json',
    }));
  });

  const originalVisualViewport = window.visualViewport;
  const clipboardWriteText = vi.fn().mockResolvedValue(undefined);

  (window as Window & { visualViewport?: typeof visualViewportMock }).visualViewport = visualViewportMock as any;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWriteText },
  });

  afterEach(() => {
    cleanup();
    chatMarkdownRenderSpy.mockClear();
    showToolCallsPref.value = true;
    clipboardWriteText.mockClear();
    visualViewportMock.height = 800;
    visualViewportListeners.clear();
    __clearChatLocalImagePreviewCacheForTests();
    __resetSessionRepoContextStoreForTests();
  });

  afterAll(() => {
    (window as Window & { visualViewport?: typeof visualViewportMock }).visualViewport = originalVisualViewport as any;
  });

  it('renders only the recent tail of very large cached timelines on first mount', () => {
    const events = Array.from({ length: CHAT_INITIAL_RENDER_ITEM_LIMIT + 10 }, (_, index) => ({
      eventId: `user-${index}`,
      type: 'user.message',
      ts: 1_700_000_000_000 + index,
      payload: { text: `message-${index}` },
    }));

    render(
      <ChatView
        events={events as any}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_large_brain"
      />,
    );

    expect(screen.queryByText('message-0')).toBeNull();
    expect(screen.getByText('message-10')).toBeTruthy();
    expect(screen.getByText(`message-${CHAT_INITIAL_RENDER_ITEM_LIMIT + 9}`)).toBeTruthy();

    fireEvent.click(screen.getByText('chat.load_older'));

    expect(screen.getByText('message-0')).toBeTruthy();
  });

  it('keeps cached messages on screen while a background refresh is still loading', () => {
    const events = [
      { eventId: 'u1', type: 'user.message', ts: 1_700_000_000_000, payload: { text: 'cached-question' } },
      { eventId: 'a1', type: 'assistant.text', ts: 1_700_000_000_001, payload: { text: 'cached-answer' } },
    ];

    render(
      <ChatView
        events={events as any}
        loading
        hasOlderHistory={false}
        sessionId="deck_cached_refresh_brain"
      />,
    );

    // `loading` means "a refresh is in flight", NOT "there is nothing to show".
    // History restored from the local cache must paint immediately. The list
    // used to be gated behind `!loading`, so a pane whose events were already
    // in state was blanked and replaced by the spinner until the network
    // answered — the reported "open a chat and it's empty for a while".
    expect(screen.getByText('cached-question')).toBeTruthy();
    expect(screen.getByText('cached-answer')).toBeTruthy();
    expect(screen.queryByText('chat.loading')).toBeNull();
  });

  it('keeps the bottom visible when a foreground cache replay replaces a long virtualized tail', async () => {
    const makeEvents = (count: number) => Array.from({ length: count }, (_, index) => ({
      eventId: `resume-${index}`,
      type: 'user.message',
      ts: 1_700_000_000_000 + index,
      payload: { text: `resume-message-${index}` },
    }));
    const { container, rerender } = render(
      <ChatView events={makeEvents(40) as any} loading={false} sessionId="deck_resume_bottom" />,
    );
    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    let scrollTopValue = 0;
    let scrollHeightValue = 2_880;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => { scrollTopValue = value; },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 320 });
    await waitFor(() => expect(scrollTopValue).toBe(2_880));

    const originalVisibility = document.visibilityState;
    try {
      // A fast foreground replay can temporarily publish a shorter cache tail
      // while the old scrollTop is still retained by WebKit. Exercise the
      // actual hide/show path that captures and restores the logical anchor.
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      scrollHeightValue = 1_800;
      rerender(<ChatView events={makeEvents(25) as any} loading={false} sessionId="deck_resume_bottom" />);
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => expect(scrollTopValue).toBe(1_800));
      expect(screen.getByText('resume-message-24')).toBeTruthy();
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: originalVisibility });
    }
  });

  it('preserves a reader anchor while a foreground history delta arrives', async () => {
    const makeEvents = (suffix: string) => Array.from({ length: 40 }, (_, index) => ({
      eventId: `anchor-${index}`,
      type: 'user.message',
      ts: 1_700_000_000_000 + index,
      payload: { text: `anchor-${suffix}-${index}` },
    }));
    const { container, rerender } = render(
      <ChatView events={makeEvents('before') as any} loading={false} sessionId="deck_resume_reader" />,
    );
    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    let scrollTopValue = 0;
    let scrollHeightValue = 2_880;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => { scrollTopValue = value; },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 320 });
    await waitFor(() => expect(scrollTopValue).toBe(2_880));
    scrollTopValue = 900;
    fireEvent.wheel(scrollEl, { deltaY: -20 });
    fireEvent.scroll(scrollEl);
    const originalVisibility = document.visibilityState;
    try {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      scrollHeightValue = 3_000;
      rerender(<ChatView events={makeEvents('after') as any} loading={false} sessionId="deck_resume_reader" />);
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => expect(screen.getByText('anchor-after-6')).toBeTruthy());
      expect(scrollTopValue).toBe(900);
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: originalVisibility });
    }
  });

  it('defers ChatView resumeGeneration rerender until after foreground paint and cancels if re-hidden', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const prevRaf = window.requestAnimationFrame;
    const prevCancelRaf = window.cancelAnimationFrame;
    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const makeEvents = (count: number) => Array.from({ length: count }, (_, index) => ({
      eventId: `defer-${index}`,
      type: 'user.message',
      ts: 1_700_000_000_000 + index,
      payload: { text: `defer-msg-${index}` },
    }));

    const { container } = render(
      <ChatView events={makeEvents(30) as any} loading={false} sessionId="deck_resume_defer" />,
    );
    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    let scrollTopValue = 0;
    let scrollHeightValue = 2_000;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => { scrollTopValue = value; },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 320 });
    await waitFor(() => expect(scrollTopValue).toBe(2_000));

    try {
      vi.useFakeTimers();
      window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      }) as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = vi.fn();

      // Hide -> shrink content -> return visible: scrollTop must NOT mutate synchronously on visibilitychange before first paint
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));

      scrollHeightValue = 1_200;
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(scrollTopValue).toBe(2_000);

      // Re-hide before paint fires -> pending resume is cancelled cleanly
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(200);
      expect(scrollTopValue).toBe(2_000);

      // Return visible again (after coalesce window) and allow fallback paint completion -> scroll reconciles
      await vi.advanceTimersByTimeAsync(2_000);
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(scrollTopValue).toBe(2_000);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(80);
      });
      expect(scrollTopValue).toBe(1_200);
    } finally {
      vi.useRealTimers();
      window.requestAnimationFrame = prevRaf;
      window.cancelAnimationFrame = prevCancelRaf;
      if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility);
      else delete (document as { visibilityState?: string }).visibilityState;
    }
  });

  it('does not swallow final resume within coalesce window when earlier visible was cancelled before paint, and restores latest hidden snapshot once', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const prevRaf = window.requestAnimationFrame;
    const prevCancelRaf = window.cancelAnimationFrame;
    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const makeEvents = (count: number) => Array.from({ length: count }, (_, index) => ({
      eventId: `rapid-${index}`,
      type: 'user.message',
      ts: 1_700_000_000_000 + index,
      payload: { text: `rapid-msg-${index}` },
    }));

    const { container } = render(
      <ChatView events={makeEvents(30) as any} loading={false} sessionId="deck_resume_rapid" />,
    );
    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    let scrollTopValue = 0;
    const scrollHeightValue = 2_000;
    let scrollTopWriteCount = 0;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => {
        scrollTopValue = value;
        scrollTopWriteCount += 1;
      },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 320 });
    await waitFor(() => expect(scrollTopValue).toBe(2_000));

    try {
      vi.useFakeTimers();
      window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      }) as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = vi.fn();

      // Start scrolled away from bottom (450) and let user-scroll intent grace expire cleanly
      scrollTopValue = 450;
      fireEvent.wheel(scrollEl, { deltaY: -20 });
      fireEvent.scroll(scrollEl);
      await vi.advanceTimersByTimeAsync(2_000);

      // 1. First hidden (450) -> visible -> cancelled before paint
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));

      // 2. Before first paint, scroll position updates to 650 and hides again (20ms later)
      await vi.advanceTimersByTimeAsync(20);
      scrollTopValue = 650;
      fireEvent.scroll(scrollEl);
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));

      // 3. Within 500ms coalesce window, return visible (plus duplicate pageshow) after scrollTop drifted to 0
      await vi.advanceTimersByTimeAsync(30);
      scrollTopValue = 0;
      scrollTopWriteCount = 0;
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      const pageShow = new Event('pageshow') as PageTransitionEvent;
      Object.defineProperty(pageShow, 'persisted', { value: true });
      window.dispatchEvent(pageShow);
      expect(scrollTopWriteCount).toBe(0);

      // Final visible paint commits ONCE using the last hidden snapshot (650, not swallowed and not old 450)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(80);
      });
      expect(scrollTopValue).toBe(650);
      expect(scrollTopWriteCount).toBe(1);
    } finally {
      vi.useRealTimers();
      window.requestAnimationFrame = prevRaf;
      window.cancelAnimationFrame = prevCancelRaf;
      if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility);
      else delete (document as { visibilityState?: string }).visibilityState;
    }
  });

  it('shows the loading placeholder only when nothing is cached yet', () => {
    render(
      <ChatView
        events={[] as any}
        loading
        hasOlderHistory={false}
        sessionId="deck_cold_open_brain"
      />,
    );

    // The spinner still has a job: a genuinely cold pane. And it must not be
    // mistaken for "no messages" — that placeholder is a different claim.
    expect(screen.getByText('chat.loading')).toBeTruthy();
    expect(screen.queryByText('chat.no_events')).toBeNull();
  });

  it('reveals locally cached older messages at the top while preserving the reading position', async () => {
    const events = Array.from({ length: CHAT_INITIAL_RENDER_ITEM_LIMIT + 10 }, (_, index) => ({
      eventId: `user-${index}`,
      type: 'user.message',
      ts: 1_700_000_000_000 + index,
      payload: { text: `message-${index}` },
    }));

    const { container } = render(
      <ChatView
        events={events as any}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_large_anchor_brain"
      />,
    );
    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    let scrollTopValue = 0;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => { scrollTopValue = value; },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', {
      configurable: true,
      get: () => (container.textContent?.includes('message-0') ? 1800 : 1200),
    });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 200 });

    await waitFor(() => {
      expect(scrollTopValue).toBe(1200);
    });

    scrollTopValue = 0;
    fireEvent.wheel(scrollEl, { deltaY: -20 });
    fireEvent.scroll(scrollEl);

    expect(screen.getByText('chat.loading_older')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText('message-0')).toBeTruthy();
    });
    // Mounting the older items grows scrollHeight 1200 → 1800 ABOVE the
    // viewport. The anchor must re-add that 600px delta so the message the user
    // was reading stays under their eyes. Leaving scrollTop at 0 (the previous
    // behaviour) silently teleported the viewport a whole reveal-chunk back into
    // older history — reported on mobile as "scrolled to the end and it jumps up
    // a section". The revealed content is still reachable by scrolling up.
    expect(scrollTopValue).toBe(600);
  });

  it('does not move the viewport when a near-top scroll auto-reveals older items', async () => {
    // Mobile repro: the auto-trigger fires at scrollTop < 100, so the user is
    // near — but not at — the top. Without anchoring, the reveal jumped them up
    // by the whole added height AND left them inside the < 100 trigger zone, so
    // the next cooldown tick jumped again. Anchoring must both hold the position
    // and carry them out of the trigger zone.
    const events = Array.from({ length: CHAT_INITIAL_RENDER_ITEM_LIMIT + 10 }, (_, index) => ({
      eventId: `user-${index}`,
      type: 'user.message',
      ts: 1_700_000_000_000 + index,
      payload: { text: `message-${index}` },
    }));

    const { container } = render(
      <ChatView
        events={events as any}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_reveal_no_jump_brain"
      />,
    );
    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    let scrollTopValue = 0;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => { scrollTopValue = value; },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', {
      configurable: true,
      get: () => (container.textContent?.includes('message-0') ? 5000 : 1200),
    });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 200 });

    await waitFor(() => {
      expect(scrollTopValue).toBe(1200);
    });

    scrollTopValue = 50; // near the top, inside the auto-reveal trigger zone
    fireEvent.wheel(scrollEl, { deltaY: -20 });
    fireEvent.scroll(scrollEl);

    await waitFor(() => {
      expect(screen.getByText('message-0')).toBeTruthy();
    });
    // 50 + (5000 - 1200) = 3850: same content under the viewport, and safely
    // out of the < 100 re-trigger zone so the reveal cannot loop.
    expect(scrollTopValue).toBe(3850);
    expect(scrollTopValue).toBeGreaterThanOrEqual(100);
  });

  it('collapses sent user messages longer than ten hard lines by default', () => {
    const longText = Array.from({ length: 11 }, (_, index) => `sent-line-${index + 1}`).join('\n');

    const { container } = render(
      <ChatView
        events={[{
          eventId: 'evt-user-long',
          type: 'user.message',
          ts: 1_700_000_000_000,
          payload: { text: longText },
        }] as any}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_long_user_message"
      />,
    );

    const fold = container.querySelector('.chat-user-message-fold');
    const content = container.querySelector('.chat-user-message-fold-content');
    expect(fold?.classList.contains('is-folded')).toBe(true);
    expect(content?.classList.contains('is-folded')).toBe(true);
    expect(content?.textContent).toContain('sent-line-11');
    expect(screen.getByRole('button', { name: 'chat.user_message_expand' }).getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'chat.user_message_expand' }));

    expect(fold?.classList.contains('is-folded')).toBe(false);
    expect(content?.classList.contains('is-folded')).toBe(false);
    expect(screen.getByRole('button', { name: 'chat.user_message_collapse' }).getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'chat.user_message_collapse' }));
    expect(content?.classList.contains('is-folded')).toBe(true);
    expect(content?.textContent).toContain('sent-line-11');
  });

  it('folds a long soft-wrapped paragraph from rendered overflow rather than newline count', () => {
    const layout = installRenderedLineMeasurement(12);
    const paragraph = 'A single paragraph with enough words to soft-wrap across more than ten visual lines. '.repeat(20);
    try {
      const { container } = render(
        <ChatView
          events={[{
            eventId: 'evt-user-soft-wrap',
            type: 'user.message',
            ts: 1_700_000_000_000,
            payload: { text: paragraph },
          }] as any}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_soft_wrapped_user_message"
        />,
      );

      expect(container.querySelector('.chat-user-message-fold')?.classList.contains('is-foldable')).toBe(true);
      expect(container.querySelector('.chat-user-message-fold-content')?.classList.contains('is-folded')).toBe(true);
      expect(screen.getByRole('button', { name: 'chat.user_message_expand' })).toBeTruthy();
    } finally {
      layout.restore();
    }
  });

  it('keeps unmeasured content capped before layout without dropping its text', () => {
    const paragraph = 'Content remains capped until the browser can report its rendered height. '.repeat(20);
    const { container } = render(
      <ChatView
        events={[{
          eventId: 'evt-user-awaiting-layout',
          type: 'user.message',
          ts: 1_700_000_000_000,
          payload: { text: paragraph },
        }] as any}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_awaiting_layout_user_message"
      />,
    );
    const content = container.querySelector('.chat-user-message-fold-content');
    expect(content?.classList.contains('is-measuring')).toBe(true);
    expect(content?.textContent).toBe(paragraph);
    expect(screen.queryByRole('button', { name: 'chat.user_message_expand' })).toBeNull();
  });

  it('does not expose a fold toggle for content that renders to ten lines', () => {
    const layout = installRenderedLineMeasurement(10);
    const tenLineText = 'A paragraph measured at exactly ten rendered lines.';

    try {
      const { container } = render(
        <ChatView
          events={[{
            eventId: 'evt-user-ten-lines',
            type: 'user.message',
            ts: 1_700_000_000_000,
            payload: { text: tenLineText },
          }] as any}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_ten_line_user_message"
        />,
      );

      expect(container.querySelector('.chat-user-message-fold')?.classList.contains('is-foldable')).toBe(false);
      expect(screen.queryByRole('button', { name: 'chat.user_message_expand' })).toBeNull();
    } finally {
      layout.restore();
    }
  });

  it('re-measures width changes without losing the user\'s expanded intent', () => {
    const layout = installRenderedLineMeasurement(12);
    const paragraph = 'Soft wrapping must track the rendered width without losing expansion state. '.repeat(20);
    try {
      const { container } = render(
        <ChatView
          events={[{
            eventId: 'evt-user-responsive-wrap',
            type: 'user.message',
            ts: 1_700_000_000_000,
            payload: { text: paragraph },
          }] as any}
          loading={false}
          hasOlderHistory={false}
          sessionId="deck_responsive_user_message"
        />,
      );
      const content = container.querySelector('.chat-user-message-fold-content');
      fireEvent.click(screen.getByRole('button', { name: 'chat.user_message_expand' }));
      expect(content?.classList.contains('is-folded')).toBe(false);

      layout.setRenderedLines(8);
      expect(screen.queryByRole('button', { name: 'chat.user_message_collapse' })).toBeNull();
      expect(content?.classList.contains('is-folded')).toBe(false);

      layout.setRenderedLines(12);
      const collapse = screen.getByRole('button', { name: 'chat.user_message_collapse' });
      expect(collapse.getAttribute('aria-expanded')).toBe('true');
      expect(content?.classList.contains('is-folded')).toBe(false);
      expect(content?.textContent).toContain('Soft wrapping');
    } finally {
      layout.restore();
    }
  });

  it('parses escaped newlines for timeline display while preserving code examples', () => {
    const rawText = 'Task: inspect\\n\\nContext:\\n- one\\nsource: `"a\\nb"`';
    const { container } = render(
      <ChatView
        events={[{
          eventId: 'ordinary-user-message',
          type: 'user.message',
          ts: 1_700_000_000_000,
          payload: { text: rawText },
        }] as any}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_timeline_display_newline"
      />,
    );

    expect(container.querySelector('.chat-user-message-fold-content')?.textContent)
      .toBe('Task: inspect\n\nContext:\n- one\nsource: `"a\\nb"`');
  });

  it('keeps the original timeline payload when retrying a failed message', () => {
    const onResendFailed = vi.fn();
    const rawText = String.raw`Task: inspect\nContext: retry`;
    render(
      <ChatView
        events={[{
          eventId: 'failed-user-message',
          type: 'user.message',
          ts: 1_700_000_000_000,
          payload: {
            text: rawText,
            commandId: 'failed-command',
            failed: true,
          },
        }] as any}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_timeline_retry_raw"
        onResendFailed={onResendFailed}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'chat.retrySend' }));

    expect(onResendFailed).toHaveBeenCalledWith('failed-command', rawText);
  });

  it('parses escaped newlines before rendering assistant timeline markdown', () => {
    render(
      <ChatView
        events={[{
          eventId: 'assistant-display-newline',
          type: 'assistant.text',
          ts: 1_700_000_000_000,
          payload: { text: 'First\\nSecond with `code\\nvalue`' },
        }] as any}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_assistant_display_newline"
      />,
    );

    expect(chatMarkdownRenderSpy).toHaveBeenCalledWith('First\nSecond with `code\\nvalue`');
  });

  it('suppresses the "no events" placeholder while bootstrap history is still loading (SubSessionWindow flash fix)', () => {
    // Regression test for "本地历史还是没有瞬间加载" / 暂无消息 flash:
    // SubSessionWindow forces `loading={false}` so its ChatView doesn't
    // flicker on minimize/restore. Combined with an empty cache, this
    // used to surface the "no events" placeholder while the
    // 历史 → 本地缓存 → daemon overlay was still spinning. The placeholder
    // must defer to the overlay during the bootstrap phase.
    const { container, rerender } = render(
      <ChatView
        events={[] as any}
        loading={false}
        sessionId="deck_sub_bootstrap"
        historyStatus={{
          phase: 'bootstrap',
          steps: {
            cache: 'running',
            textTail: 'skipped',
            daemon: 'pending',
            http: 'pending',
            older: 'skipped',
          },
        }}
      />,
    );

    // Overlay must be visible, placeholder must be hidden.
    expect(container.querySelector('.chat-history-overlay')).not.toBeNull();
    expect(screen.queryByText('chat.no_events')).toBeNull();

    // Once bootstrap finishes AND events are still empty, the placeholder
    // returns (so users on a truly-empty session don't sit looking at a
    // blank pane after the overlay disappears).
    rerender(
      <ChatView
        events={[] as any}
        loading={false}
        sessionId="deck_sub_bootstrap"
        historyStatus={{
          phase: 'idle',
          steps: {
            cache: 'done',
            textTail: 'skipped',
            daemon: 'done',
            http: 'done',
            older: 'skipped',
          },
        }}
      />,
    );

    expect(screen.getByText('chat.no_events')).toBeTruthy();
  });

  it('preview mode caps rendered items to PREVIEW_RENDER_ITEM_LIMIT (sub-session thumbnails)', () => {
    // Regression test for "本地消息都没有立即显示. 空白半天 + sub-session 按钮无反应"
    // (slow refresh + unresponsive buttons on mobile). Without the cap, every
    // SubSessionCard would rebuild viewItems over PREVIEW_EVENT_TAIL_LIMIT + N
    // events on mount, freezing the main thread when many sub-sessions exist.
    const totalEvents = PREVIEW_EVENT_TAIL_LIMIT + 100; // well above both caps
    const events = Array.from({ length: totalEvents }, (_, index) => ({
      eventId: `user-${index}`,
      type: 'user.message',
      ts: 1_700_000_000_000 + index,
      payload: { text: `preview-msg-${index}` },
    }));

    render(
      <ChatView
        events={events as any}
        loading={false}
        hasOlderHistory={false}
        sessionId="deck_preview_brain"
        preview
      />,
    );

    // Last message must be visible — preview cards are tail-anchored.
    expect(screen.getByText(`preview-msg-${totalEvents - 1}`)).toBeTruthy();
    // Earliest tail entry within the preview render limit must be visible.
    expect(
      screen.getByText(`preview-msg-${totalEvents - PREVIEW_RENDER_ITEM_LIMIT}`),
    ).toBeTruthy();
    // Anything older than the render limit must NOT be rendered — that's the
    // savings that keeps the main thread free.
    expect(
      screen.queryByText(`preview-msg-${totalEvents - PREVIEW_RENDER_ITEM_LIMIT - 1}`),
    ).toBeNull();
    expect(screen.queryByText('preview-msg-0')).toBeNull();
    // Preview mode never shows the "Load older" affordance.
    expect(screen.queryByText('chat.load_older')).toBeNull();
  });

  it('renders plain-text HTML path action only outside preview mode', () => {
    const onPreviewFile = vi.fn();
    const wsListeners = new Set<(msg: any) => void>();
    const ws = {
      fsReadFile: vi.fn(() => 'read-html-preview'),
      onMessage: vi.fn((handler: (msg: any) => void) => {
        wsListeners.add(handler);
        return () => wsListeners.delete(handler);
      }),
    };
    const events = [{
      eventId: 'user-html-path',
      type: 'user.message',
      ts: Date.now(),
      payload: {
        text: 'Open ./dist/index.HTML',
        [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT,
      },
    }];

    const { container, rerender } = render(
      <ChatView
        events={events as any}
        loading={false}
        sessionId="deck_main_brain"
        ws={ws as any}
        workdir="/repo"
        onPreviewFile={onPreviewFile}
      />,
    );

    const htmlButton = container.querySelector('.chat-html-preview-btn') as HTMLButtonElement | null;
    expect(htmlButton).not.toBeNull();
    fireEvent.click(htmlButton!);
    expect(ws.fsReadFile).toHaveBeenCalledWith('./dist/index.HTML', 'deck_main_brain', { chatFileReference: true });
    expect(onPreviewFile).not.toHaveBeenCalled();
    expect(container.querySelector('.html-fullscreen-preview')).toBeNull();
    expect(document.body.querySelector('.html-fullscreen-preview')).not.toBeNull();

    act(() => {
      for (const listener of wsListeners) {
        listener({
          type: 'fs.read_response',
          requestId: 'read-html-preview',
          path: '/repo/./dist/index.HTML',
          status: 'ok',
          content: '<!doctype html><title>Preview</title><main>Hello</main>',
        });
      }
    });
    expect(document.body.querySelector('.html-safe-preview-frame')).not.toBeNull();

    fireEvent.click(document.body.querySelector('.html-fullscreen-preview-close') as HTMLButtonElement);
    expect(document.body.querySelector('.html-fullscreen-preview')).toBeNull();

    fireEvent.click(htmlButton!);
    act(() => {
      for (const listener of wsListeners) {
        listener({
          type: 'fs.read_response',
          requestId: 'read-html-preview',
          path: '/repo/./dist/index.HTML',
          status: 'ok',
          content: '<!doctype html><title>Preview again</title>',
        });
      }
    });
    expect(document.body.querySelector('.html-safe-preview-frame')).not.toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.body.querySelector('.html-fullscreen-preview')).toBeNull();

    rerender(
      <ChatView
        events={events as any}
        loading={false}
        sessionId="deck_preview_brain"
        preview
        ws={{} as any}
        workdir="/repo"
        onPreviewFile={onPreviewFile}
      />,
    );
    expect(container.querySelector('.chat-html-preview-btn')).toBeNull();
  });

  it('keeps ChatView mounted when HTML preview dispatch fails because the websocket is disconnected', () => {
    const ws = {
      fsReadFile: vi.fn(() => {
        throw new Error('WebSocket not connected');
      }),
      onMessage: vi.fn(() => () => undefined),
    };
    const events = [{
      eventId: 'user-html-path-offline',
      type: 'user.message',
      ts: Date.now(),
      payload: {
        text: 'Open ./dist/offline.HTML',
        [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT,
      },
    }];

    const { container } = render(
      <ChatView
        events={events as any}
        loading={false}
        sessionId="deck_main_brain"
        ws={ws as any}
        workdir="/repo"
      />,
    );

    const htmlButton = container.querySelector('.chat-html-preview-btn') as HTMLButtonElement | null;
    expect(htmlButton).not.toBeNull();
    expect(() => fireEvent.click(htmlButton!)).not.toThrow();
    expect(ws.fsReadFile).toHaveBeenCalledWith('./dist/offline.HTML', 'deck_main_brain', { chatFileReference: true });
    expect(container.textContent).toContain('Open ./dist/offline.HTML');
    expect(document.body.querySelector('.html-fullscreen-preview')).not.toBeNull();
    expect(document.body.textContent).toContain('upload.daemon_offline');
  });

  it('opens HTML previews in a new window by default', () => {
    vi.useFakeTimers();
    const createDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const createObjectURL = vi.fn(() => 'blob:html-preview');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    const opened = { opener: window } as unknown as Window;
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(opened);

    try {
      const wsListeners = new Set<(msg: any) => void>();
      const ws = {
        fsReadFile: vi.fn(() => 'read-html-preview'),
        onMessage: vi.fn((handler: (msg: any) => void) => {
          wsListeners.add(handler);
          return () => wsListeners.delete(handler);
        }),
      };
      const events = [{
        eventId: 'user-html-path',
        type: 'user.message',
        ts: Date.now(),
        payload: {
          text: 'Open ./dist/index.html',
          [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT,
        },
      }];

      const { container } = render(
        <ChatView
          events={events as any}
          loading={false}
          sessionId="deck_main_brain"
          ws={ws as any}
          workdir="/repo"
        />,
      );

      fireEvent.click(container.querySelector('.chat-html-preview-btn') as HTMLButtonElement);
      act(() => {
        for (const listener of wsListeners) {
          listener({
            type: 'fs.read_response',
            requestId: 'read-html-preview',
            path: '/repo/./dist/index.html',
            status: 'ok',
            content: '<!doctype html><title>Preview</title><main>Hello</main>',
          });
        }
      });

      expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
      expect(openSpy).toHaveBeenCalledWith('blob:html-preview', '_blank');
      expect(opened.opener).toBeNull();
      expect(document.body.querySelector('.html-fullscreen-preview')).toBeNull();

      vi.runOnlyPendingTimers();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:html-preview');
    } finally {
      openSpy.mockRestore();
      if (createDescriptor) Object.defineProperty(URL, 'createObjectURL', createDescriptor);
      else Reflect.deleteProperty(URL, 'createObjectURL');
      if (revokeDescriptor) Object.defineProperty(URL, 'revokeObjectURL', revokeDescriptor);
      else Reflect.deleteProperty(URL, 'revokeObjectURL');
      vi.useRealTimers();
    }
  });

  it('loads inline local image previews from resolved chat file paths', async () => {
    const wsListeners = new Set<(msg: any) => void>();
    const ws = {
      fsReadFile: vi.fn(() => 'read-image-preview'),
      onMessage: vi.fn((handler: (msg: any) => void) => {
        wsListeners.add(handler);
        return () => wsListeners.delete(handler);
      }),
    };
    const events = [{
      eventId: 'user-image-path',
      type: 'user.message',
      ts: Date.now(),
      payload: {
        text: 'See ./screenshots/result.png',
        [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT,
      },
    }];

    const { container, unmount } = render(
      <ChatView
        events={events as any}
        loading={false}
        sessionId="deck_image_preview"
        ws={ws as any}
        workdir="/repo"
      />,
    );

    await waitFor(() => {
      expect(ws.fsReadFile).toHaveBeenCalledWith('./screenshots/result.png', 'deck_image_preview', { chatFileReference: true });
    });

    act(() => {
      for (const listener of wsListeners) {
        listener({
          type: 'fs.read_response',
          requestId: 'read-image-preview',
          path: '/repo/./screenshots/result.png',
          status: 'ok',
          encoding: 'base64',
          mimeType: 'image/png',
          content: 'aW1n',
        });
      }
    });

    await waitFor(() => {
      expect(container.querySelector('.chat-local-image-preview-img')).not.toBeNull();
    });
    const image = container.querySelector('.chat-local-image-preview-img') as HTMLImageElement;
    expect(image.src).toBe('data:image/png;base64,aW1n');

    unmount();

    const second = render(
      <ChatView
        events={events as any}
        loading={false}
        sessionId="deck_image_preview"
        ws={ws as any}
        workdir="/repo"
      />,
    );

    await waitFor(() => {
      expect(second.container.querySelector('.chat-local-image-preview-img')).not.toBeNull();
    });
    expect(ws.fsReadFile).toHaveBeenCalledTimes(1);
  });

  it('always hides thinking events from the timeline regardless of preference', () => {
    // Thinking events (both live and finished) are unconditionally hidden —
    // the agent's running state and memory-context card already give enough
    // signal that work is happening, and the "Thought for Xs" summary was
    // pure noise. See ChatView's `assistant.thinking` case (returns null).
    for (const prefValue of [null, true, false] as const) {
      showToolCallsPref.value = prefValue;

      const { container, unmount } = render(
        <ChatView
          events={[
            {
              eventId: 'thinking-1',
              type: 'assistant.thinking',
              ts: Date.now() - 1000,
              payload: { text: 'checking files' },
            },
          ] as any}
          loading={false}
          sessionId="test"
        />,
      );

      expect(container.querySelector('.chat-thinking')).toBeNull();
      expect(container.textContent ?? '').not.toContain('checking files');
      expect(container.textContent ?? '').not.toContain('chat.thinking_running');
      expect(container.textContent ?? '').not.toContain('chat.thinking_done');
      unmount();
    }
  });

  it('renders the repo branch summary beside the font settings control', () => {
    const onViewRepo = vi.fn();
    ingestSessionRepoContext({
      sessionId: 'deck_test_brain',
      projectDir: '/repo/project',
      context: {
        status: 'ok',
        info: { currentBranch: 'feature/a' },
        repoGeneration: 1,
      },
    });

    const { container } = render(
      <ChatView
        events={[] as any}
        loading={false}
        sessionId="deck_test_brain"
        workdir="/repo/project"
        onViewRepo={onViewRepo}
      />,
    );

    const titlebar = container.querySelector('.chat-titlebar') as HTMLDivElement | null;
    const fontButton = screen.getByRole('button', { name: 'Aa' });
    const branchHost = container.querySelector('.session-repo-branch-summary-chat-titlebar') as HTMLSpanElement | null;
    const branchButton = screen.getByText('feature/a').closest('button') as HTMLButtonElement | null;
    const titlebarChildren = Array.from(titlebar?.children ?? []);

    expect(titlebar).toBeTruthy();
    expect(branchHost?.textContent).toContain('feature/a');
    expect(titlebar?.contains(branchHost as Element)).toBe(true);
    expect(titlebarChildren.indexOf(fontButton.parentElement as Element)).toBeLessThan(titlebarChildren.indexOf(branchHost as Element));

    fireEvent.click(branchButton!);
    expect(onViewRepo).toHaveBeenCalledTimes(1);
  });

  it('renders an icon-only theme toggle immediately to the right of Aa, defaults new users to light, preserves stored dark/system, and toggles locally', () => {
    window.localStorage.removeItem(APP_THEME_STORAGE_KEY);
    delete document.documentElement.dataset.theme;
    ingestSessionRepoContext({
      sessionId: 'deck_test_brain',
      projectDir: '/repo/project',
      context: {
        status: 'ok',
        info: { currentBranch: 'feature/a' },
        repoGeneration: 1,
      },
    });

    const firstRender = render(
      <ChatView
        events={[] as any}
        loading={false}
        sessionId="deck_test_brain"
        workdir="/repo/project"
      />,
    );
    try {
      const titlebar = firstRender.container.querySelector('.chat-titlebar') as HTMLDivElement;
      const fontButton = screen.getByRole('button', { name: 'Aa' });
      const toggleBtn = screen.getByTestId('chat-theme-toggle-btn') as HTMLButtonElement;
      const branchHost = firstRender.container.querySelector('.session-repo-branch-summary-chat-titlebar') as HTMLSpanElement;
      const titlebarChildren = Array.from(titlebar.children);

      expect(fontButton.parentElement?.nextElementSibling).toBe(toggleBtn);
      expect(titlebarChildren.indexOf(toggleBtn)).toBeLessThan(titlebarChildren.indexOf(branchHost));
      expect(toggleBtn.textContent).toBe('');
      expect(toggleBtn.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(toggleBtn.getAttribute('aria-label')).toBe('Switch to dark mode');
      expect(toggleBtn.getAttribute('title')).toBe('Switch to dark mode');
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');

      fireEvent.click(toggleBtn);
      expect(window.localStorage.getItem(APP_THEME_STORAGE_KEY)).toBe(APP_THEME_MODE.DARK);
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(toggleBtn.getAttribute('aria-label')).toBe('Switch to light mode');
      expect(toggleBtn.getAttribute('title')).toBe('Switch to light mode');
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');

      fireEvent.click(toggleBtn);
      expect(window.localStorage.getItem(APP_THEME_STORAGE_KEY)).toBe(APP_THEME_MODE.LIGHT);
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
    } finally {
      firstRender.unmount();
    }

    // Existing dark-mode user keeps dark mode and can toggle back to light
    window.localStorage.setItem(APP_THEME_STORAGE_KEY, APP_THEME_MODE.DARK);
    const darkRender = render(
      <ChatView events={[] as any} loading={false} sessionId="deck_test_brain" />,
    );
    try {
      const toggleBtn = screen.getByTestId('chat-theme-toggle-btn') as HTMLButtonElement;
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(toggleBtn);
      expect(window.localStorage.getItem(APP_THEME_STORAGE_KEY)).toBe(APP_THEME_MODE.LIGHT);
      expect(document.documentElement.dataset.theme).toBe('light');
    } finally {
      darkRender.unmount();
    }

    // Existing system-mode user switches to opposite explicit theme based on resolved OS theme
    const prevMatchMedia = window.matchMedia;
    let sysRender: ReturnType<typeof render> | null = null;
    try {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: (query: string) => ({
          matches: query === '(prefers-color-scheme: light)',
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
        }),
      });
      window.localStorage.setItem(APP_THEME_STORAGE_KEY, APP_THEME_MODE.SYSTEM);
      sysRender = render(
        <ChatView events={[] as any} loading={false} sessionId="deck_test_brain" />,
      );
      const toggleBtn = screen.getByTestId('chat-theme-toggle-btn') as HTMLButtonElement;
      expect(document.documentElement.dataset.theme).toBe('light');
      fireEvent.click(toggleBtn);
      expect(window.localStorage.getItem(APP_THEME_STORAGE_KEY)).toBe(APP_THEME_MODE.DARK);
      expect(document.documentElement.dataset.theme).toBe('dark');
    } finally {
      sysRender?.unmount();
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: prevMatchMedia,
      });
      window.localStorage.removeItem(APP_THEME_STORAGE_KEY);
    }
  });

  it('threads serverId into ChatView repo branch summary and isolates identical session/project across servers', () => {
    ingestSessionRepoContext({
      sessionId: 'deck_test_brain',
      projectDir: '/repo/project',
      serverId: 'srv-1',
      context: {
        status: 'ok',
        info: { currentBranch: 'feature/srv-1' },
        repoGeneration: 1,
      },
    });
    ingestSessionRepoContext({
      sessionId: 'deck_test_brain',
      projectDir: '/repo/project',
      serverId: 'srv-2',
      context: {
        status: 'ok',
        info: { currentBranch: 'feature/srv-2' },
        repoGeneration: 1,
      },
    });

    const { container, rerender } = render(
      <ChatView
        events={[] as any}
        loading={false}
        sessionId="deck_test_brain"
        workdir="/repo/project"
        serverId="srv-1"
      />,
    );
    expect(container.querySelector('.session-repo-branch-summary-chat-titlebar')?.textContent).toContain('feature/srv-1');

    rerender(
      <ChatView
        events={[] as any}
        loading={false}
        sessionId="deck_test_brain"
        workdir="/repo/project"
        serverId="srv-2"
      />,
    );
    expect(container.querySelector('.session-repo-branch-summary-chat-titlebar')?.textContent).toContain('feature/srv-2');
    expect(container.querySelector('.session-repo-branch-summary-chat-titlebar')?.textContent).not.toContain('feature/srv-1');
  });

  it('keeps preview mode pinned to the bottom during streaming updates with the same timestamp', async () => {
    const initialEvents = [
      {
        eventId: 'evt-1',
        type: 'assistant.text',
        ts: 1000,
        payload: { text: 'hello' },
      },
    ] as any;

    const { container, rerender } = render(
      <ChatView
        events={initialEvents}
        loading={false}
        sessionId="deck_sub_preview"
        preview
      />,
    );

    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, writable: true, value: 0 });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 200 });

    await waitFor(() => {
      expect(scrollEl.scrollTop).toBe(1200);
    });

    scrollEl.scrollTop = 25;
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1600 });

    rerender(
      <ChatView
        events={[
          {
            eventId: 'evt-1',
            type: 'assistant.text',
            ts: 1000,
            payload: { text: 'hello world' },
          },
        ] as any}
        loading={false}
        sessionId="deck_sub_preview"
        preview
      />,
    );

    await waitFor(() => {
      expect(scrollEl.scrollTop).toBe(1600);
    });
  });

  it('shows a small refreshing spinner while history gap-fill is in progress', () => {
    const { container } = render(
      <ChatView
        events={[] as any}
        loading={false}
        refreshing
        sessionId="deck_sub_preview"
      />,
    );

    expect(container.querySelector('.chat-refreshing-spinner')).not.toBeNull();
    expect(container.querySelector('.chat-history-overlay')).not.toBeNull();
  });

  it('shows a top loading indicator while fetching older messages', () => {
    const { container } = render(
      <ChatView
        events={[{
          eventId: 'evt-1',
          type: 'assistant.text',
          ts: 1000,
          payload: { text: 'hello world' },
        }] as any}
        loading={false}
        loadingOlder
        hasOlderHistory
        onLoadOlder={vi.fn()}
        sessionId="deck_loading_older_brain"
      />,
    );

    expect(screen.getByRole('status').textContent).toContain('chat.loading_older');
    expect(container.querySelector('.chat-load-older-status .chat-refreshing-spinner')).not.toBeNull();
    expect(screen.queryByText('chat.load_older')).toBeNull();
  });

  it('shows the earlier-messages-loading marker between the cached block and the stitched newest block, and drops it when the hole closes', () => {
    const events = [
      { eventId: 'old-1', type: 'assistant.text', ts: 1000, payload: { text: 'cached older message' } },
      { eventId: 'old-2', type: 'user.message', ts: 1100, payload: { text: 'cached older question' } },
      { eventId: 'new-1', type: 'assistant.text', ts: 900_000, payload: { text: 'stitched newest message' } },
    ] as any;
    const { container, rerender } = render(
      <ChatView events={events} loading={false} historyGap={{ lowerTs: 1100, upperTs: 900_000 }} sessionId="deck_gap_marker_brain" />,
    );

    const marker = container.querySelector('[data-testid="chat-history-gap-marker"]');
    expect(marker).not.toBeNull();
    expect(marker!.textContent).toContain('chat.history_gap_loading');
    // It is a row of the list itself: after the cached rows, before the newest one.
    const rows = [...container.querySelectorAll('.chat-virtual-item, [data-testid="chat-history-gap-marker"], .chat-event, .chat-assistant-block')];
    const text = container.textContent ?? '';
    expect(text.indexOf('cached older question')).toBeLessThan(text.indexOf('chat.history_gap_loading'));
    expect(text.indexOf('chat.history_gap_loading')).toBeLessThan(text.indexOf('stitched newest message'));
    expect(rows.length).toBeGreaterThan(0);
    // Reader-anchor capture only looks at event rows: the marker must not be one.
    expect(marker!.getAttribute('data-event-id')).toBeNull();

    rerender(<ChatView events={events} loading={false} historyGap={null} sessionId="deck_gap_marker_brain" />);
    expect(container.querySelector('[data-testid="chat-history-gap-marker"]')).toBeNull();
  });

  it('shows the marker as a top row when the hole lies above everything rendered, and only one marker at a time', () => {
    const events = [
      { eventId: 'new-1', type: 'assistant.text', ts: 900_000, payload: { text: 'stitched newest message A' } },
      { eventId: 'new-2', type: 'assistant.text', ts: 901_000, payload: { text: 'stitched newest message B' } },
    ] as any;
    const { container } = render(
      <ChatView events={events} loading={false} historyGap={{ lowerTs: 1100, upperTs: 900_000 }} sessionId="deck_gap_marker_top_brain" />,
    );
    expect(container.querySelectorAll('[data-testid="chat-history-gap-marker"]')).toHaveLength(1);
    expect(container.querySelector('.chat-virtual-item [data-testid="chat-history-gap-marker"]')).toBeNull();
  });

  it('renders history fetch progress as a bottom overlay instead of footer layout content', () => {
    const { container } = render(
      <ChatView
        events={[] as any}
        loading={false}
        historyStatus={{
          phase: 'bootstrap',
          steps: {
            cache: 'done',
            textTail: 'running',
            daemon: 'pending',
            http: 'pending',
            older: 'skipped',
          },
        }}
        sessionId="deck_sub_preview"
      />,
    );

    expect(container.querySelector('.chat-history-overlay')).not.toBeNull();
    expect(container.querySelector('.chat-history-step.running')).not.toBeNull();
    expect(container.querySelector('.chat-history-step.pending')).not.toBeNull();
    expect(container.querySelector('.session-history-progress')).toBeNull();
  });

  it('does not move the main chat viewport on same-timestamp streamed updates after the user scrolls away from bottom', async () => {
    // Regression test for the user-reported bug: "为了自动更新不得不牺牲滚屏体验"
    //
    // Before the sticky-bottom fix, ChatView's `useLayoutEffect` on `viewItems`
    // unconditionally called `scrollToBottom()` on every event-shape change,
    // forcibly snapping the viewport to bottom even when the user had scrolled
    // up to read earlier history. This test pins the corrected contract: when
    // the user has actively scrolled away (scroll event dispatched, distance
    // beyond `disengageThreshold`), in-place streaming updates with the same
    // timestamp must NOT move `scrollTop`.
    const initialEvents = [
      {
        eventId: 'evt-1',
        type: 'assistant.text',
        ts: 1000,
        payload: { text: 'hello' },
      },
    ] as any;

    const { container, rerender } = render(
      <ChatView
        events={initialEvents}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, writable: true, value: 0 });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 200 });

    await waitFor(() => {
      expect(scrollEl.scrollTop).toBe(1200);
    });

    // Simulate user scrolling away from bottom: move scrollTop AND dispatch
    // a real scroll event so handleScroll fires and disengages auto-follow.
    // (The programmatic-scroll guard's 200ms watchdog has already expired
    // by the time waitFor resolves above, so this dispatch is honoured as
    // a real user scroll.)
    // Wait past both the 200ms programmatic-scroll watchdog AND the 1200ms
    // suppressLoadOlder window (which the transientTopJump handler keys on).
    await new Promise((resolve) => setTimeout(resolve, 1300));
    // Jump scrollTop with unchanged geometry (`1200`, `distance = 300 > 180` and
    // `scrollTop = 700 > 100`) so handleScroll cleanly disengages auto-follow
    // without triggering the transientTopJump or passive-layout-growth paths.
    scrollEl.scrollTop = 700;
    fireEvent.scroll(scrollEl);

    rerender(
      <ChatView
        events={[
          {
            eventId: 'evt-1',
            type: 'assistant.text',
            ts: 1000,
            payload: { text: 'hello world' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    // Give the layout effect a tick to (potentially) fire and confirm it
    // does NOT yank the viewport to bottom.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(scrollEl.scrollTop).toBe(700);
  });

  it('continues following streamed updates in main chat when the user remains near the bottom', async () => {
    // Negative companion to the test above: prevent the gating fix from
    // over-correcting and breaking the legitimate sticky-bottom case.
    const initialEvents = [
      {
        eventId: 'evt-1',
        type: 'assistant.text',
        ts: 1000,
        payload: { text: 'hello' },
      },
    ] as any;

    const { container, rerender } = render(
      <ChatView
        events={initialEvents}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, writable: true, value: 0 });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 200 });

    await waitFor(() => {
      expect(scrollEl.scrollTop).toBe(1200);
    });

    // Remain near bottom — distance from bottom = 30px, well within
    // reengageThreshold = max(60, 0.10 * 200) = 60.
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1800 });
    // No scroll event dispatched — user has not moved.
    rerender(
      <ChatView
        events={[
          {
            eventId: 'evt-1',
            type: 'assistant.text',
            ts: 1000,
            payload: { text: 'hello world streamed' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    await waitFor(() => {
      expect(scrollEl.scrollTop).toBe(1800);
    });
  });

  it('does not force bottom scroll for non-rendered status updates', async () => {
    vi.useFakeTimers();
    try {
      const initialEvents = [
        {
          eventId: 'evt-1',
          type: 'assistant.text',
          ts: 1000,
          payload: { text: 'hello' },
        },
      ] as any;

      const { container, rerender } = render(
        <ChatView
          events={initialEvents}
          loading={false}
          sessionId="deck_main_brain"
        />,
      );

      const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
      Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, writable: true, value: 0 });
      Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1200 });
      Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 200 });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });
      expect(scrollEl.scrollTop).toBe(1200);

      Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1800 });
      rerender(
        <ChatView
          events={[
            ...initialEvents,
            {
              eventId: 'usage-1',
              type: 'usage.update',
              ts: 2000,
              payload: { inputTokens: 10, outputTokens: 20 },
            },
          ] as any}
          loading={false}
          sessionId="deck_main_brain"
        />,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(scrollEl.scrollTop).toBe(1200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not move the main chat viewport when a newer-timestamp message arrives while follow is paused', async () => {
    // Pins the fallback `lastVisibleTs` effect path. If only the layout
    // effect were gated, the timestamp-driven effect could still snap.
    const initialEvents = [
      {
        eventId: 'evt-1',
        type: 'assistant.text',
        ts: 1000,
        payload: { text: 'first' },
      },
    ] as any;

    const { container, rerender } = render(
      <ChatView
        events={initialEvents}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, writable: true, value: 0 });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 200 });

    await waitFor(() => {
      expect(scrollEl.scrollTop).toBe(1200);
    });

    // Wait past the 200ms watchdog and 1200ms suppressLoadOlder window.
    await new Promise((resolve) => setTimeout(resolve, 1300));
    // Move scrollTop upward on unchanged geometry (distance=300 > 180, scrollTop=700 > 100).
    scrollEl.scrollTop = 700;
    fireEvent.scroll(scrollEl);

    rerender(
      <ChatView
        events={[
          { eventId: 'evt-1', type: 'assistant.text', ts: 1000, payload: { text: 'first' } },
          { eventId: 'evt-2', type: 'assistant.text', ts: 2000, payload: { text: 'second (newer ts)' } },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    // Wait for the rAF inside the lastVisibleTs effect to fire.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(scrollEl.scrollTop).toBe(700);
  });

  it('does not auto-resume after idle time while the user remains scrolled away', async () => {
    // Pins the removal of the 60-s SCROLL_IDLE_RESUME_MS interval.
    // Pre-fix, after 60 s of inactivity ChatView would snap to bottom.
    // Post-fix the user controls the scroll position.
    vi.useFakeTimers();
    try {
      const initialEvents = [
        { eventId: 'evt-1', type: 'assistant.text', ts: 1000, payload: { text: 'hi' } },
      ] as any;

      const { container } = render(
        <ChatView events={initialEvents} loading={false} sessionId="deck_main_brain" />,
      );

      const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
      Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, writable: true, value: 0 });
      Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1200 });
      Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 200 });

      // Pause follow. Advance past both the 200 ms programmatic-scroll
      // watchdog and the 1200 ms suppressLoadOlder window before simulating
      // a real user scroll-up.
      vi.advanceTimersByTime(1300);
      // Use scrollTop=700 on unchanged geometry (distance=300 > 180, above 100 px floor).
      scrollEl.scrollTop = 700;
      fireEvent.scroll(scrollEl);

      // Advance past the old 60 s threshold + the old 10 s polling interval.
      vi.advanceTimersByTime(75_000);

      expect(scrollEl.scrollTop).toBe(700);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a new-message count on the floating jump button while follow is paused', async () => {
    const initialEvents = [
      { eventId: 'evt-1', type: 'assistant.text', ts: 1000, payload: { text: 'one' } },
    ] as any;

    const { container, rerender } = render(
      <ChatView events={initialEvents} loading={false} sessionId="deck_main_brain" />,
    );

    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, writable: true, value: 0 });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 200 });

    await waitFor(() => {
      expect(scrollEl.scrollTop).toBe(1200);
    });

    await new Promise((resolve) => setTimeout(resolve, 1300));
    scrollEl.scrollTop = 700;
    fireEvent.scroll(scrollEl);

    rerender(
      <ChatView
        events={[
          { eventId: 'evt-1', type: 'assistant.text', ts: 1000, payload: { text: 'one' } },
          { eventId: 'evt-2', type: 'assistant.text', ts: 2000, payload: { text: 'two' } },
          { eventId: 'evt-3', type: 'assistant.text', ts: 3000, payload: { text: 'three' } },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    await waitFor(() => {
      const btn = container.querySelector('.chat-scroll-btn') as HTMLButtonElement;
      expect(btn).toBeTruthy();
      expect(btn.textContent ?? '').toBe('↓ 2');
      expect(btn.getAttribute('aria-label')).toBe('Jump to bottom (2 new)');
    });
  });

  it('counts one new message for many streamed updates of the same event while follow is paused', async () => {
    const initialEvents = [
      { eventId: 'evt-1', type: 'assistant.text', ts: 1000, payload: { text: 'one' } },
    ] as any;

    const { container, rerender } = render(
      <ChatView events={initialEvents} loading={false} sessionId="deck_main_brain" />,
    );

    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, writable: true, value: 0 });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 200 });

    await waitFor(() => {
      expect(scrollEl.scrollTop).toBe(1200);
    });

    await new Promise((resolve) => setTimeout(resolve, 1300));
    scrollEl.scrollTop = 700;
    fireEvent.scroll(scrollEl);

    await waitFor(() => {
      expect(container.querySelector('.chat-scroll-btn')?.textContent ?? '').toBe('↓');
    });

    rerender(
      <ChatView
        events={[
          { eventId: 'evt-1', type: 'assistant.text', ts: 1000, payload: { text: 'one' } },
          { eventId: 'evt-2', type: 'assistant.text', ts: 2000, payload: { text: 'two', streaming: true } },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container.querySelector('.chat-scroll-btn')?.textContent ?? '').toBe('↓');

    rerender(
      <ChatView
        events={[
          { eventId: 'evt-1', type: 'assistant.text', ts: 1000, payload: { text: 'one' } },
          { eventId: 'evt-2', type: 'assistant.text', ts: 2000, payload: { text: 'two chunks', streaming: true } },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container.querySelector('.chat-scroll-btn')?.textContent ?? '').toBe('↓');

    rerender(
      <ChatView
        events={[
          { eventId: 'evt-1', type: 'assistant.text', ts: 1000, payload: { text: 'one' } },
          { eventId: 'evt-2', type: 'assistant.text', ts: 2000, payload: { text: 'two final' } },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    await waitFor(() => {
      const btn = container.querySelector('.chat-scroll-btn') as HTMLButtonElement;
      expect(btn.textContent ?? '').toBe('↓ 1');
      expect(btn.getAttribute('aria-label')).toBe('Jump to bottom (1 new)');
    });
  });

  it('does not render queued session.state events in the chat timeline', async () => {
    const { queryByText } = render(
      <ChatView
        events={[
          {
            eventId: 'queued-state',
            type: 'session.state',
            sessionId: 'deck_q',
            ts: 1000,
            epoch: 1,
            seq: 1,
            source: 'daemon',
            confidence: 'high',
            payload: {
              state: 'queued',
              pendingMessageEntries: [{ clientMessageId: 'cmd-q', text: 'queued text' }],
            },
          },
          {
            eventId: 'assistant-after',
            type: 'assistant.text',
            sessionId: 'deck_q',
            ts: 1001,
            epoch: 1,
            seq: 2,
            source: 'daemon',
            confidence: 'high',
            payload: { text: 'visible assistant text' },
          },
        ] as any}
        loading={false}
        sessionId="deck_q"
      />,
    );

    await waitFor(() => {
      expect(queryByText('visible assistant text')).toBeDefined();
    });
    expect(queryByText('queued')).toBeNull();
  });


  it('renders memory context as a collapsible timeline card linked to the current message', async () => {
    const { container, getByText } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user',
            type: 'user.message',
            ts: 1000,
            payload: { text: 'Fix reconnect issues' },
          },
          {
            eventId: 'evt-memory',
            type: 'memory.context',
            ts: 1001,
            payload: {
              relatedToEventId: 'evt-user',
              query: 'Fix reconnect issues',
              injectedText: '[Related past work]\n- [codedeck] Fix websocket reconnect loop',
              items: [
                {
                  id: 'mem-1',
                  projectId: 'codedeck',
                  summary: 'Fix websocket reconnect loop',
                  relevanceScore: 0.812,
                  hitCount: 4,
                  lastUsedAt: 1710000000000,
                },
              ],
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.querySelectorAll('.chat-event.chat-user')).toHaveLength(1);
    expect(container.querySelectorAll('.chat-memory-context')).toHaveLength(1);
    expect(container.querySelector('.chat-linked-event-group')).not.toBeNull();
    expect(getByText('chat.memory_context_title')).toBeTruthy();
    expect(container.textContent).not.toContain('Fix websocket reconnect loop');

    fireEvent.click(getByText('chat.memory_context_title'));

    await waitFor(() => {
      expect(container.textContent).toContain('Fix websocket reconnect loop');
      expect(container.textContent).toContain('codedeck');
      expect(container.textContent).toContain('chat.memory_context_score');
      expect(container.textContent).toContain('sharedContext.management.memoryRecalls');
      expect(container.textContent).toContain('sharedContext.management.memoryLastRecalled');
      expect(container.textContent).toContain('chat.memory_context_collapse_bottom');
    });

    fireEvent.click(getByText('chat.memory_context_collapse_bottom'));
    await waitFor(() => {
      expect(container.textContent).not.toContain('Fix websocket reconnect loop');
    });
  });

  it('shows startup injection reason for startup memory.context events', async () => {
    const { container, getByText } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-memory-startup',
            type: 'memory.context',
            ts: 1001,
            payload: {
              reason: 'startup',
              injectedText: '[Related past work]\n- [codedeck] Fix websocket reconnect loop',
              preferenceItems: [
                { id: 'pref-1', text: 'Use pnpm for project commands' },
              ],
              items: [
                {
                  id: 'mem-1',
                  projectId: 'codedeck',
                  summary: 'Fix websocket reconnect loop',
                  projectionClass: 'durable_memory_candidate',
                },
                {
                  id: 'mem-2',
                  projectId: 'codedeck',
                  summary: 'Recent MCP startup injection work',
                  projectionClass: 'recent_summary',
                },
              ],
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.querySelector('.chat-linked-event-group')).toBeNull();
    // Startup-reason memory-context cards now use a distinct title so users
    // can tell a pre-loaded history preamble from a per-prompt recall at a
    // glance. The collapsed header therefore shows
    // chat.memory_context_startup_title, not the plain recall title.
    fireEvent.click(getByText('chat.memory_context_startup_title'));

    await waitFor(() => {
      expect(container.textContent).toContain('chat.memory_context_startup_reason');
      expect(container.textContent).toContain('chat.memory_context_section_preferences');
      expect(container.textContent).toContain('Use pnpm for project commands');
      expect(container.textContent).toContain('chat.memory_context_section_durable');
      expect(container.textContent).toContain('Fix websocket reconnect loop');
      expect(container.textContent).toContain('chat.memory_context_section_recent');
      expect(container.textContent).toContain('Recent MCP startup injection work');
    });
  });

  it('labels supplemental summaries in the existing expandable related-history card', async () => {
    const { container, getByText } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user-summary-sync',
            type: 'user.message',
            ts: 1000,
            payload: { text: 'Continue the sibling work' },
          },
          {
            eventId: 'evt-summary-sync',
            type: 'memory.context',
            ts: 1001,
            payload: {
              relatedToEventId: 'evt-user-summary-sync',
              reason: 'message',
              items: [
                {
                  id: 'summary-from-sibling',
                  projectId: 'codedeck',
                  summary: 'Sibling session completed the transport retry fix',
                  projectionClass: 'recent_summary',
                },
              ],
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.querySelectorAll('.chat-memory-context')).toHaveLength(1);
    expect(container.textContent).not.toContain('Sibling session completed the transport retry fix');
    fireEvent.click(getByText('chat.memory_context_supplemental_title'));

    await waitFor(() => {
      expect(container.textContent).toContain('chat.memory_context_section_recent');
      expect(container.textContent).toContain('Sibling session completed the transport retry fix');
    });
  });

  it('renders status-only memory context hints collapsed by default — only the one-line reason is visible', async () => {
    const { container, getByText } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user',
            type: 'user.message',
            ts: 1000,
            payload: { text: 'Continue' },
          },
          {
            eventId: 'evt-memory-status',
            type: 'memory.context',
            ts: 1001,
            payload: {
              relatedToEventId: 'evt-user',
              query: 'Continue',
              status: 'deduped_recently',
              matchedCount: 2,
              dedupedCount: 2,
              items: [],
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    const statusCard = container.querySelector('.chat-memory-context-status');
    expect(statusCard).not.toBeNull();
    // Headline reason is visible without user interaction.
    expect(container.textContent).toContain('chat.memory_context_status_deduped_recently');
    // Detail is hidden until the user expands the card.
    expect(container.textContent).not.toContain('chat.memory_context_status_deduped_recently_detail');
    // The query line is redundant with the preceding user.message bubble —
    // it must not re-appear in the status card regardless of expand state.
    expect(container.textContent).not.toContain('chat.memory_context_query');

    // Expanding the card reveals the detail line.
    fireEvent.click(getByText('chat.memory_context_status_deduped_recently'));
    await waitFor(() => {
      expect(container.textContent).toContain('chat.memory_context_status_deduped_recently_detail');
    });
    // Query stays hidden even after expanding — it was always redundant.
    expect(container.textContent).not.toContain('chat.memory_context_query');
  });

  it('renders status-only cards with no detail as a flat one-liner (no toggle)', () => {
    // Not every status has a detail translation — for those the card must
    // degrade to a flat row with no caret / no click handler.
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-memory-no-detail',
            type: 'memory.context',
            ts: 1001,
            payload: {
              query: 'x',
              status: 'no_matches',
              matchedCount: 0,
              items: [],
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );
    const card = container.querySelector('.chat-memory-context-status');
    expect(card).not.toBeNull();
    expect(container.querySelector('.chat-memory-context-status-toggle')).toBeNull();
    expect(container.querySelector('.chat-memory-context-status-row')).not.toBeNull();
  });

  it('renders Auto progress notes as a separate assistant block instead of merging them into the model reply', async () => {
    const events = [
      {
        eventId: 'evt-assistant',
        type: 'assistant.text',
        ts: 1000,
        payload: { text: 'Implemented the feature.', streaming: false },
      },
      {
        eventId: 'evt-auto',
        type: 'assistant.text',
        ts: 1001,
        payload: {
          text: 'Auto: checking whether the task is complete...',
          streaming: false,
          automation: true,
          automationKind: 'supervision-status',
        },
      },
    ] as any;

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(chatMarkdownRenderSpy).toHaveBeenCalledTimes(2);
    expect(chatMarkdownRenderSpy.mock.calls[0]?.[0]).toBe('Implemented the feature.');
    expect(chatMarkdownRenderSpy.mock.calls[1]?.[0]).toBe('Auto: checking whether the task is complete...');
    expect(container.querySelectorAll('.chat-assistant')).toHaveLength(2);
    expect(container.querySelectorAll('.chat-assistant-automation')).toHaveLength(1);
  });

  it('keeps only the latest Auto note when supervision reuses the same event id', async () => {
    const events = [
      {
        eventId: 'supervision-note:deck_main_brain',
        type: 'assistant.text',
        ts: 1001,
        payload: {
          text: 'Auto: checking whether the task is complete...',
          streaming: false,
          automation: true,
          automationKind: 'supervision-status',
        },
      },
      {
        eventId: 'supervision-note:deck_main_brain',
        type: 'assistant.text',
        ts: 1002,
        payload: {
          text: 'Auto: task looks complete.',
          streaming: false,
          automation: true,
          automationKind: 'supervision-complete',
        },
      },
    ] as any;

    const { container } = render(
      <ChatView
        events={events}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(chatMarkdownRenderSpy).toHaveBeenCalledTimes(1);
    expect(chatMarkdownRenderSpy.mock.calls[0]?.[0]).toBe('Auto: task looks complete.');
    expect(container.textContent).toContain('Auto: task looks complete.');
    expect(container.textContent).not.toContain('Auto: checking whether the task is complete...');
    expect(container.querySelectorAll('.chat-assistant-automation')).toHaveLength(1);
  });

  it('renders transport-origin memory.context cards the same as process recall cards', async () => {
    const { container, getByText } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user-transport',
            type: 'user.message',
            ts: 1000,
            payload: { text: 'Recall the transport fix' },
          },
          {
            eventId: 'evt-memory-transport',
            type: 'memory.context',
            ts: 1001,
            payload: {
              relatedToEventId: 'evt-user-transport',
              reason: 'message',
              runtimeFamily: 'transport',
              injectionSurface: 'normalized-payload',
              authoritySource: 'processed_local',
              sourceKind: 'local_processed',
              query: 'Recall the transport fix',
              injectedText: '[Related past work]\n- [repo-1] Fixed transport recall visibility',
              items: [
                {
                  id: 'mem-transport-1',
                  ref: 'proj:transportrefa',
                  projectId: 'repo-1',
                  summary: 'Fixed transport recall visibility',
                  relevanceScore: 0.91,
                  hitCount: 2,
                  lastUsedAt: 1710000000000,
                },
              ],
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_transport_brain"
      />,
    );

    expect(container.querySelector('.chat-linked-event-group')).not.toBeNull();
    fireEvent.click(getByText('chat.memory_context_title'));

    await waitFor(() => {
      expect(container.textContent).toContain('Fixed transport recall visibility');
      expect(container.textContent).toContain('proj:transportrefa');
      expect(container.querySelector('.chat-memory-context-ref')?.textContent).toBe('proj:transportrefa');
      expect(container.querySelector('.chat-memory-context')?.getAttribute('data-related-to')).toBe('evt-user-transport');
    });
  });

  it('renders transport memory.context events with linked evidence', async () => {
    const { container, getByText } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user-transport',
            type: 'user.message',
            ts: 1000,
            payload: { text: 'Recall transport memory' },
          },
          {
            eventId: 'evt-memory-transport',
            type: 'memory.context',
            ts: 1001,
            payload: {
              reason: 'message',
              runtimeFamily: 'transport',
              injectionSurface: 'normalized-payload',
              relatedToEventId: 'evt-user-transport',
              query: 'Recall transport memory',
              injectedText: '[Related past work]\n- [codedeck] Transport recall parity reached',
              items: [
                {
                  id: 'mem-transport-1',
                  projectId: 'codedeck',
                  summary: 'Transport recall parity reached',
                  relevanceScore: 0.9,
                  hitCount: 2,
                },
              ],
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.querySelector('.chat-memory-context')).not.toBeNull();
    fireEvent.click(getByText('chat.memory_context_title'));

    await waitFor(() => {
      expect(container.textContent).toContain('Transport recall parity reached');
      expect(container.textContent).toContain('codedeck');
      expect(container.textContent).toContain('chat.memory_context_query');
    });
  });

  it('does not rerender an unchanged assistant block when the parent chat rerenders', async () => {
    const { rerender } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-1',
            type: 'assistant.text',
            ts: 1000,
            payload: { text: 'stable block' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(chatMarkdownRenderSpy.mock.calls.filter(([text]) => text === 'stable block')).toHaveLength(1);

    rerender(
      <ChatView
        events={[
          {
            eventId: 'evt-1',
            type: 'assistant.text',
            ts: 1000,
            payload: { text: 'stable block' },
          },
          {
            eventId: 'evt-2',
            type: 'user.message',
            ts: 1001,
            payload: { text: 'new user message' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(chatMarkdownRenderSpy.mock.calls.filter(([text]) => text === 'stable block')).toHaveLength(1);
  });

  it('does not render running or idle session states as chat rows', () => {
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-running',
            type: 'session.state',
            ts: 1000,
            payload: { state: 'running' },
          },
          {
            eventId: 'evt-idle',
            type: 'session.state',
            ts: 1001,
            payload: { state: 'idle' },
          },
          {
            eventId: 'evt-msg',
            type: 'assistant.text',
            ts: 1002,
            payload: { text: 'real message' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.textContent).not.toContain('Agent working...');
    expect(container.textContent).not.toContain('Agent idle');
    expect(container.textContent).toContain('real message');
  });

  it('still renders non-live session state entries such as stopped', () => {
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-stopped',
            type: 'session.state',
            ts: 1000,
            payload: { state: 'stopped' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.textContent).toContain('Session stopped');
  });

  it('renders session error state with the concrete backend error message', () => {
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-error',
            type: 'session.state',
            ts: 1000,
            payload: { state: 'error', error: 'Codex compact cancelled' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.textContent).toContain('Error: Codex compact cancelled');
  });

  it('renders idle transport cancel details as visible Stop confirmation', () => {
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-cancelled-idle',
            type: 'session.state',
            ts: 1000,
            payload: { state: 'idle', error: 'Turn cancelled by user stop' },
          },
          {
            eventId: 'evt-normal-idle',
            type: 'session.state',
            ts: 1001,
            payload: { state: 'idle' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.textContent).toContain('Error: Turn cancelled by user stop');
    expect(container.textContent).not.toContain('Agent idle');
  });

  it('renders transport Stop cancel feedback as a visible system row', () => {
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-stop-requested',
            type: 'session.state',
            ts: 1000,
            payload: {
              state: SESSION_CONTROL_TIMELINE_STATE_STOPPING,
              reason: SESSION_CONTROL_TIMELINE_REASON_USER_CANCEL,
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.textContent).toContain('Stop requested');
  });

  it('renders transport Compact feedback as a visible system block', () => {
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-compact-requested',
            type: 'session.state',
            ts: 1000,
            payload: {
              state: SESSION_CONTROL_TIMELINE_STATE_COMPACTING,
              reason: SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT,
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.textContent).toContain('Compacting context...');
  });

  it('opens external URLs in the themed confirmation dialog', () => {
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user-link',
            type: 'assistant.text',
            ts: 1000,
            payload: { text: 'https://example.com/release-notes' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    const link = container.querySelector('.chat-external-link') as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    fireEvent.click(link!);

    const dialog = container.querySelector('.external-link-dialog') as HTMLElement | null;
    expect(dialog).not.toBeNull();
    expect(container.querySelector('.dialog-box')).toBeNull();
    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(container.querySelector('.external-link-url')?.textContent).toBe('https://example.com/release-notes');
  });

  it('copies the complete external URL using only an icon without opening or closing the dialog', async () => {
    const url = 'https://example.com/%E6%96%87%E4%BB%B6.zip?X-Amz-Signature=' + 'abc123'.repeat(80) + '&key=a%2Bb#download';
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      const { container } = render(<ChatView events={[{
        eventId: 'copy-external-url', type: 'assistant.text', ts: 1000, payload: { text: url },
      }] as any} loading={false} sessionId="deck_main_brain" />);
      fireEvent.click(container.querySelector('.chat-external-link')!);
      const button = container.querySelector('.external-link-copy') as HTMLButtonElement;
      expect(button).toBeTruthy();
      expect(button.getAttribute('aria-label')).toBe('common.copy');
      expect(button.textContent).toBe('');
      expect(button.querySelector('svg')).toBeTruthy();
      fireEvent.click(button);
      await waitFor(() => expect(button.getAttribute('aria-label')).toBe('common.copied'));
      expect(clipboardWriteText).toHaveBeenCalledWith(url);
      expect(open).not.toHaveBeenCalled();
      expect(container.querySelector('.external-link-dialog')).toBeTruthy();
      expect(container.querySelector('.external-link-warning')).toBeTruthy();
      const cancel = [...container.querySelectorAll('.external-link-btn')].find(el => el.textContent === 'chat.external_link_cancel')!;
      fireEvent.click(cancel);
      expect(container.querySelector('.external-link-dialog')).toBeNull();
      fireEvent.click(container.querySelector('.chat-external-link')!);
      expect(container.querySelector('.external-link-copy')?.getAttribute('aria-label')).toBe('common.copy');
    } finally { open.mockRestore(); }
  });

  it('does not claim a failed clipboard write succeeded or navigate away', async () => {
    const originalExecCommand = document.execCommand;
    const fallback = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: fallback });
    clipboardWriteText.mockRejectedValueOnce(new Error('clipboard denied'));
    try {
      const { container } = render(<ChatView events={[{
        eventId: 'failed-external-copy', type: 'assistant.text', ts: 1000, payload: { text: 'https://example.com/retry' },
      }] as any} loading={false} sessionId="deck_main_brain" />);
      fireEvent.click(container.querySelector('.chat-external-link')!);
      const button = container.querySelector('.external-link-copy') as HTMLButtonElement;
      fireEvent.click(button);
      await waitFor(() => expect(fallback).toHaveBeenCalledWith('copy'));
      expect(button.getAttribute('aria-label')).toBe('common.copy');
      expect(container.querySelector('.external-link-dialog')).toBeTruthy();
      fireEvent.click(button);
      await waitFor(() => expect(button.getAttribute('aria-label')).toBe('common.copied'));
    } finally {
      Object.defineProperty(document, 'execCommand', { configurable: true, value: originalExecCommand });
    }
  });

  it('restores mobile keyboard scroll position from bottom offset instead of snapping to top', async () => {
    const initialEvents = [
      {
        eventId: 'evt-1',
        type: 'assistant.text',
        ts: 1000,
        payload: { text: 'hello' },
      },
    ] as any;

    const { container } = render(
      <ChatView
        events={initialEvents}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    let scrollTopValue = 0;
    let scrollHeightValue = 1200;
    let clientHeightValue = 200;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => { scrollTopValue = value; },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeightValue,
    });
    Object.defineProperty(scrollEl, 'clientHeight', {
      configurable: true,
      get: () => clientHeightValue,
    });

    await waitFor(() => {
      expect(scrollTopValue).toBe(1200);
    });

    scrollTopValue = 600;
    scrollEl.dispatchEvent(new Event('scroll'));
    document.dispatchEvent(new FocusEvent('focusin'));

    scrollTopValue = 0;
    scrollHeightValue = 1600;
    visualViewportMock.height = 620;
    emitVisualViewport('resize');

    // Restore from savedVisibleBottom (600 + 200 = 800) so tail streaming growth
    // (+400px scrollHeight) does not jump the reader downward while still recovering
    // from an iOS scrollTop=0 reset.
    await waitFor(() => {
      expect(scrollTopValue).toBe(600);
    });
  });

  it('keeps the chat pinned to bottom when the mobile keyboard closes', async () => {
    const initialEvents = [
      {
        eventId: 'evt-1',
        type: 'assistant.text',
        ts: 1000,
        payload: { text: 'hello' },
      },
    ] as any;

    const { container } = render(
      <ChatView
        events={initialEvents}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    let scrollTopValue = 0;
    let scrollHeightValue = 1200;
    let clientHeightValue = 200;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => { scrollTopValue = value; },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeightValue,
    });
    Object.defineProperty(scrollEl, 'clientHeight', {
      configurable: true,
      get: () => clientHeightValue,
    });

    await waitFor(() => {
      expect(scrollTopValue).toBe(1200);
    });

    document.dispatchEvent(new FocusEvent('focusin'));

    scrollTopValue = 0;
    scrollHeightValue = 1600;
    visualViewportMock.height = 900;
    emitVisualViewport('resize');

    await waitFor(() => {
      expect(scrollTopValue).toBe(1600);
    });
  });

  it('ignores transient top jumps while auto-follow is active instead of loading older history', async () => {
    const onLoadOlder = vi.fn();
    const initialEvents = [
      {
        eventId: 'evt-1',
        type: 'assistant.text',
        ts: 1000,
        payload: { text: 'hello' },
      },
    ] as any;

    const { container } = render(
      <ChatView
        events={initialEvents}
        loading={false}
        sessionId="deck_main_brain"
        onLoadOlder={onLoadOlder}
      />,
    );

    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    let scrollTopValue = 0;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => { scrollTopValue = value; },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 200 });

    await waitFor(() => {
      expect(scrollTopValue).toBe(1200);
    });

    scrollTopValue = 0;
    fireEvent.scroll(scrollEl);

    await waitFor(() => {
      expect(scrollTopValue).toBe(1200);
    });
    expect(onLoadOlder).not.toHaveBeenCalled();
  });

  it('shows tool input args from result detail when tool.call has no input (transport SDK)', async () => {
    // Transport SDK: tool.call arrives at content_block_start with NO input,
    // tool.result arrives at content_block_stop with input in detail.input.
    const events = [
      {
        eventId: 'tc-1',
        type: 'tool.call',
        ts: 1000,
        payload: { tool: 'Read' },
      },
      {
        eventId: 'tr-1',
        type: 'tool.result',
        ts: 1001,
        payload: {
          output: 'file contents...',
          detail: {
            kind: 'tool_use_complete',
            summary: 'Read',
            input: { file_path: '/home/user/project/src/index.ts' },
          },
        },
      },
    ] as any;

    const { container } = render(
      <ChatView events={events} loading={false} sessionId="test" />,
    );

    const toolEl = container.querySelector('.chat-tool');
    expect(toolEl).not.toBeNull();
    const text = toolEl!.textContent ?? '';
    // Must contain the file path from result detail, not just "Read ✓"
    expect(text).toContain('/home/user/project/src/index.ts');
    expect(text).toContain('✓');
  });

  it('shows tool input inline when tool.call already has input (tmux agent)', async () => {
    const events = [
      {
        eventId: 'tc-2',
        type: 'tool.call',
        ts: 2000,
        payload: { tool: 'Bash', input: 'npm test' },
      },
      {
        eventId: 'tr-2',
        type: 'tool.result',
        ts: 2001,
        payload: { output: 'all tests passed' },
      },
    ] as any;

    const { container } = render(
      <ChatView events={events} loading={false} sessionId="test" />,
    );

    const toolEl = container.querySelector('.chat-tool');
    const text = toolEl!.textContent ?? '';
    expect(text).toContain('npm test');
    expect(text).toContain('✓');
  });

  it('shows Agent tool prompt from result detail.input', async () => {
    const events = [
      {
        eventId: 'tc-3',
        type: 'tool.call',
        ts: 3000,
        payload: { tool: 'Agent' },
      },
      {
        eventId: 'tr-3',
        type: 'tool.result',
        ts: 3001,
        payload: {
          detail: {
            kind: 'tool_use_complete',
            input: { prompt: 'Find the bug in auth module', description: 'Auth bug search' },
          },
        },
      },
    ] as any;

    const { container } = render(
      <ChatView events={events} loading={false} sessionId="test" />,
    );

    const toolEl = container.querySelector('.chat-tool');
    const text = toolEl!.textContent ?? '';
    // Must show the prompt, not just "Agent ✓"
    expect(text).toContain('Find the bug in auth module');
  });

  it('copies a chat message without the trailing timestamp from the context menu', async () => {
    const hadTouchStart = 'ontouchstart' in window;
    const originalTouchStart = (window as Window & { ontouchstart?: unknown }).ontouchstart;
    if (hadTouchStart) delete (window as Window & { ontouchstart?: unknown }).ontouchstart;
    try {
      const { container, getByText } = render(
        <ChatView
          events={[
            {
              eventId: 'evt-user-copy',
              type: 'user.message',
              ts: new Date('2026-04-17T12:34:00Z').getTime(),
              payload: { text: 'Fix reconnect logic' },
            },
          ] as any}
          loading={false}
          sessionId="deck_main_brain"
        />,
      );

      const chatEvent = container.querySelector('.chat-event.chat-user') as HTMLElement;
      fireEvent.contextMenu(chatEvent, { clientX: 40, clientY: 40 });
      fireEvent.click(getByText('common.copy'));

      await waitFor(() => {
        expect(clipboardWriteText).toHaveBeenCalledWith('Fix reconnect logic');
      });
    } finally {
      if (hadTouchStart) (window as Window & { ontouchstart?: unknown }).ontouchstart = originalTouchStart;
    }
  });

  it.each([
    {
      name: 'hoisted image with prose',
      type: 'user.message',
      payload: { text: '#1:(/repo/screen.png) Review this screenshot.' },
      expectedParts: ['#1:(/repo/screen.png)', 'Review this screenshot.'],
    },
    {
      name: 'image-only message',
      type: 'user.message',
      payload: { text: '#3:(/repo/only.png)' },
      expectedParts: ['#3:(/repo/only.png)'],
    },
    {
      name: 'attachment badges',
      type: 'user.message',
      payload: {
        text: '#9:(/repo/a report.pdf) @/repo/data.txt\nRead these results.',
        attachments: [{ id: 'att-1', daemonPath: '/repo/a report.pdf' }, { id: 'att-2', daemonPath: '/repo/data.txt' }],
      },
      expectedParts: ['#9:(/repo/a report.pdf)', '@/repo/data.txt', 'Read these results.'],
    },
    {
      name: 'assistant local and external media',
      type: 'assistant.text',
      payload: {
        text: 'See [**Report**](/repo/report.pdf), ![Local screenshot](/repo/preview.png), and ![Remote screenshot](https://example.test/screen.png).',
      },
      expectedParts: ['Report', '/repo/report.pdf', 'Local screenshot (/repo/preview.png)', 'Remote screenshot (https://example.test/screen.png)'],
    },
  ])('copies and quotes $name through the context menu and native Copy', async ({ type, payload, expectedParts }) => {
    const previousTouchStart = Object.getOwnPropertyDescriptor(window, 'ontouchstart');
    Reflect.deleteProperty(window, 'ontouchstart');
    const onQuote = vi.fn();
    const selection = window.getSelection()!;
    try {
      const view = render(
        <ChatView
          events={[{ eventId: 'copy-event', type, ts: 1000, payload }] as any}
          loading={false}
          sessionId="deck_main_brain"
          serverId="srv-copy"
          ws={{ fsReadFile: vi.fn() } as any}
          onQuote={onQuote}
          onCloudDocClick={vi.fn()}
        />,
      );
      const event = view.container.querySelector('[data-event-id="copy-event"]')!;
      fireEvent.contextMenu(event);
      fireEvent.click(view.getByText('common.copy'));
      const copied = clipboardWriteText.mock.lastCall?.[0];
      for (const part of expectedParts) expect(copied).toContain(part);
      expect(copied).not.toMatch(/📎|⬇|👁|data:image/);
      fireEvent.click(view.getByText('common.quote'));
      expect(onQuote).toHaveBeenCalledWith(copied);

      const range = document.createRange();
      range.selectNodeContents(event);
      selection.removeAllRanges();
      selection.addRange(range);
      act(() => document.dispatchEvent(new Event('selectionchange')));
      fireEvent.click(view.getByText('common.copy'));
      expect(clipboardWriteText).toHaveBeenLastCalledWith(copied);

      const setData = vi.fn();
      const copy = new Event('copy', { bubbles: true, cancelable: true });
      Object.defineProperty(copy, 'clipboardData', { value: { setData } });
      expect(fireEvent(document.body, copy)).toBe(false);
      expect(setData).toHaveBeenCalledWith('text/plain', copied);

      for (const tag of ['input', 'textarea', 'div']) {
        const input = document.createElement(tag);
        if (tag === 'div') input.setAttribute('contenteditable', 'true');
        event.appendChild(input);
        setData.mockClear();
        expect(fireEvent.copy(input, { clipboardData: { setData } })).toBe(true);
        expect(setData).not.toHaveBeenCalled();
        input.remove();
      }

      fireEvent.click(view.getByText('common.quote'));
      expect(onQuote).toHaveBeenCalledTimes(2);
      expect(onQuote).toHaveBeenLastCalledWith(copied);
    } finally {
      selection.removeAllRanges();
      if (previousTouchStart) Object.defineProperty(window, 'ontouchstart', previousTouchStart);
    }
  });

  it('copies a hoisted image path from the mobile double-tap zoom dialog', () => {
    const previousTouchStart = Object.getOwnPropertyDescriptor(window, 'ontouchstart');
    Object.defineProperty(window, 'ontouchstart', { configurable: true, value: null });
    try {
      const app = render(
        <ChatView
          events={[{ eventId: 'copy-zoom', type: 'user.message', ts: 1000, payload: { text: '#7:(/repo/zoom.png)' } }] as any}
          loading={false}
          sessionId="deck_main_brain"
          ws={{ fsReadFile: vi.fn() } as any}
        />,
      );
      const bubble = app.container.querySelector('[data-event-id="copy-zoom"]')!;
      expect(bubble.querySelector('.chat-local-image-preview-caption')).toBeTruthy();
      fireEvent.click(bubble);
      fireEvent.click(bubble);
      expect(document.querySelector('.zoom-text-content')?.textContent).toBe('#7:(/repo/zoom.png)');
      fireEvent.click(screen.getByText('chat.zoom_copy_all'));
      expect(clipboardWriteText).toHaveBeenCalledWith('#7:(/repo/zoom.png)');
    } finally {
      if (previousTouchStart) Object.defineProperty(window, 'ontouchstart', previousTouchStart);
      else Reflect.deleteProperty(window, 'ontouchstart');
    }
  });

  it('shows date and time with seconds in the pinned last-sent banner', async () => {
    const originalIntersectionObserver = globalThis.IntersectionObserver;
    let observerCallback: IntersectionObserverCallback | null = null;
    class IntersectionObserverMock {
      root: Element | Document | null = null;
      rootMargin = '';
      thresholds = [];
      constructor(callback: IntersectionObserverCallback) {
        observerCallback = callback;
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
      takeRecords = vi.fn(() => []);
    }
    globalThis.IntersectionObserver = IntersectionObserverMock as unknown as typeof IntersectionObserver;

    try {
      const ts = new Date('2026-04-17T12:34:00Z').getTime();
      const { container } = render(
        <ChatView
          events={[
            {
              eventId: 'evt-pinned-user',
              type: 'user.message',
              ts,
              payload: {
                text: 'Pull latest code',
                sharedActor: {
                  actorDisplayName: 'Ada Shared',
                  effectiveActorRole: 'participant',
                },
              },
            },
            {
              eventId: 'evt-assistant',
              type: 'assistant.text',
              ts: ts + 1,
              payload: { text: 'Done', streaming: false },
            },
          ] as any}
          loading={false}
          sessionId="deck_main_brain"
        />,
      );

      const target = container.querySelector('[data-event-id="evt-pinned-user"]') as Element;
      await act(async () => {
        observerCallback?.([
          {
            target,
            isIntersecting: false,
            rootBounds: { top: 100 } as DOMRectReadOnly,
            boundingClientRect: { bottom: 50 } as DOMRectReadOnly,
          } as IntersectionObserverEntry,
        ], {} as IntersectionObserver);
      });

      expect(container.querySelector('.chat-pinned-last-sent-label')?.textContent).toBe('chat.pinned_last_sent_label');
      expect(container.querySelector('.chat-pinned-last-sent-actor')?.textContent).toBe('Ada Shared · Participant');
      const timeText = container.querySelector('.chat-pinned-last-sent-time')?.textContent ?? '';
      expect(timeText).toBe(new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
      expect(container.querySelector('.chat-pinned-last-sent-text')?.textContent).toBe('Pull latest code');
    } finally {
      globalThis.IntersectionObserver = originalIntersectionObserver;
    }
  });

  it('renders shared actor labels for share-originated user messages', () => {
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-shared-user',
            type: 'user.message',
            ts: Date.now(),
            payload: {
              text: 'Shared prompt',
              sharedActor: {
                actorDisplayName: 'Ada Shared',
                effectiveActorRole: 'participant',
              },
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    expect(container.querySelector('.chat-shared-actor-label')?.textContent).toBe('Ada Shared · Participant');
    expect(screen.getByText('Shared prompt')).toBeTruthy();
  });

  it('renders member and system actor roles for user-originated timeline actions', () => {
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-member-user',
            type: 'user.message',
            ts: Date.now(),
            payload: {
              text: 'Manager prompt',
              sharedActor: {
                actorDisplayName: 'Mina Manager',
                effectiveActorRole: 'server-manager',
              },
            },
          },
          {
            eventId: 'evt-system-user',
            type: 'user.message',
            ts: Date.now() + 1,
            payload: {
              text: 'System replay',
              sharedActor: {
                actorDisplayName: 'System',
                effectiveActorRole: 'system',
              },
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
      />,
    );

    const labels = [...container.querySelectorAll('.chat-shared-actor-label')].map((node) => node.textContent);
    expect(labels).toContain('Mina Manager · Server manager');
    expect(labels).toContain('System · System');
  });

  it('shows the selected-text Copy and Quote popup in narrow desktop windows', async () => {
    const originalMatchMedia = window.matchMedia;
    const matchMedia = vi.fn((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: matchMedia,
    });

    const onQuote = vi.fn();
    try {
      const { container } = render(
        <ChatView
          events={[
            {
              eventId: 'evt-selectable-desktop',
              type: 'assistant.text',
              ts: new Date('2026-04-17T12:34:00Z').getTime(),
              payload: { text: 'Alpha beta gamma' },
            },
          ] as any}
          loading={false}
          sessionId="deck_main_brain"
          onQuote={onQuote}
        />,
      );

      const chatEvent = container.querySelector('.chat-event.chat-assistant') as HTMLElement;
      const textNode = findTextNode(chatEvent, 'Alpha beta gamma');
      await act(async () => {
        await Promise.resolve();
      });
      act(() => {
        selectText(textNode, 6, 10);
      });

      await waitFor(() => {
        expect(screen.getByText('common.copy')).toBeTruthy();
        expect(screen.getByText('common.quote')).toBeTruthy();
      });

      fireEvent.click(screen.getByText('common.quote'));
      expect(onQuote).toHaveBeenCalledWith('beta');
      expect(matchMedia).toHaveBeenCalledWith('(pointer: coarse)');
      expect(matchMedia.mock.calls.some(([query]) => String(query).includes('max-width'))).toBe(false);
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it('copies the last tool event without the trailing timestamp from the context menu', async () => {
    const hadTouchStart = 'ontouchstart' in window;
    const originalTouchStart = (window as Window & { ontouchstart?: unknown }).ontouchstart;
    if (hadTouchStart) delete (window as Window & { ontouchstart?: unknown }).ontouchstart;
    try {
      const { container, getByText } = render(
        <ChatView
          events={[
            {
              eventId: 'evt-tool-copy-call',
              type: 'tool.call',
              ts: new Date('2026-04-17T12:34:00Z').getTime(),
              payload: { tool: 'Read', input: { file_path: 'README.md' } },
            },
            {
              eventId: 'evt-tool-copy-result',
              type: 'tool.result',
              ts: new Date('2026-04-17T12:35:00Z').getTime(),
              payload: { output: { path: '/tmp/README.md' } },
            },
          ] as any}
          loading={false}
          sessionId="deck_main_brain"
        />,
      );

      const toolEvents = container.querySelectorAll('.chat-event.chat-tool');
      const lastToolEvent = toolEvents[toolEvents.length - 1] as HTMLElement;
      fireEvent.contextMenu(lastToolEvent, { clientX: 40, clientY: 40 });
      fireEvent.click(getByText('common.copy'));

      await waitFor(() => {
        expect(clipboardWriteText).toHaveBeenCalledWith('/tmp/README.md');
      });
    } finally {
      if (hadTouchStart) (window as Window & { ontouchstart?: unknown }).ontouchstart = originalTouchStart;
    }
  });

  it('renders CloudDoc quote chips in user messages and pairs CloudDoc filenames/IDs in assistant replies without triggering local file preview', () => {
    const onCloudDocClick = vi.fn();
    const onPreviewFile = vi.fn();
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user-clouddoc',
            type: 'user.message',
            ts: new Date('2026-04-17T12:34:00Z').getTime(),
            payload: { text: '[CloudDoc: 无标题表格.xlsx | id=cdoc_503c1c6e391e458b9e56] 帮我填一下' },
          },
          {
            eventId: 'evt-assistant-clouddoc',
            type: 'assistant.text',
            ts: new Date('2026-04-17T12:35:00Z').getTime(),
            payload: {
              text: '已改名为 `芝加哥机房配件箱设备清单.xlsx`（`id=cdoc_503c1c6e391e458b9e56`，版本 `v2`）。另附本地文件 `/tmp/local.xlsx`。',
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
        serverId="srv-1"
        ws={{ fsReadFile: vi.fn() } as any}
        onPreviewFile={onPreviewFile}
        onCloudDocClick={onCloudDocClick}
      />,
    );

    const chip = container.querySelector('.chat-user .chat-cloud-doc-chip') as HTMLElement | null;
    expect(chip).toBeTruthy();
    expect(chip?.textContent).toContain('无标题表格.xlsx');
    expect(container.querySelector('.chat-user .chat-dl-btn')).toBeNull();

    const cloudLinks = Array.from(container.querySelectorAll('.chat-assistant .chat-cloud-doc-link'));
    expect(cloudLinks.map((el) => el.textContent)).toEqual([
      '芝加哥机房配件箱设备清单.xlsx',
      'id=cdoc_503c1c6e391e458b9e56',
    ]);

    // Only /tmp/local.xlsx should keep the local path action & download icon
    const assistantDlBtns = Array.from(container.querySelectorAll('.chat-assistant .chat-dl-btn'));
    expect(assistantDlBtns).toHaveLength(1);
    const localLink = container.querySelector('.chat-assistant .chat-path-link') as HTMLElement | null;
    expect(localLink?.textContent).toBe('/tmp/local.xlsx');

    fireEvent.click(chip!);
    fireEvent.click(cloudLinks[0]!);
    fireEvent.click(cloudLinks[1]!);
    expect(onCloudDocClick).toHaveBeenCalledTimes(3);
    expect(onCloudDocClick).toHaveBeenNthCalledWith(1, 'cdoc_503c1c6e391e458b9e56');
    expect(onCloudDocClick).toHaveBeenNthCalledWith(2, 'cdoc_503c1c6e391e458b9e56');
    expect(onCloudDocClick).toHaveBeenNthCalledWith(3, 'cdoc_503c1c6e391e458b9e56');
    expect(onPreviewFile).not.toHaveBeenCalled();

    fireEvent.click(localLink!);
    expect(onPreviewFile).toHaveBeenCalledTimes(1);
    expect(onPreviewFile.mock.calls[0]?.[0]).toMatchObject({ path: '/tmp/local.xlsx' });
  });

  it('renders [RemoteDesktop: ...] chips in user and assistant messages and invokes onRemoteDesktopClick', () => {
    const onRemoteDesktopClick = vi.fn();
    const onPreviewFile = vi.fn();
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user-rd',
            type: 'user.message',
            ts: new Date('2026-04-17T12:34:00Z').getTime(),
            payload: { text: '[RemoteDesktop: Alpha Node | id=6000000001] 帮我检查桌面' },
          },
          {
            eventId: 'evt-assistant-rd',
            type: 'assistant.text',
            ts: new Date('2026-04-17T12:35:00Z').getTime(),
            payload: { text: '已打开 [RemoteDesktop: Beta Host | id=srv_beta_01] 并检查完成。' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
        serverId="srv-1"
        ws={{ fsReadFile: vi.fn() } as any}
        onPreviewFile={onPreviewFile}
        onRemoteDesktopClick={onRemoteDesktopClick}
      />,
    );

    const userChip = container.querySelector('.chat-user .chat-remote-desktop-chip') as HTMLElement | null;
    const assistantChip = container.querySelector('.chat-assistant .chat-remote-desktop-chip') as HTMLElement | null;
    expect(userChip).toBeTruthy();
    expect(assistantChip).toBeTruthy();
    expect(userChip?.textContent).toContain('Alpha Node');
    expect(assistantChip?.textContent).toContain('Beta Host');

    fireEvent.click(userChip!);
    fireEvent.click(assistantChip!);
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(1, '6000000001');
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(2, 'srv_beta_01');
    expect(onPreviewFile).not.toHaveBeenCalled();
  });

  it('wires RemoteDesktop Copy/Quick-Quote buttons in ChatView and strips action buttons on right-click/clipboard copy', () => {
    const onRemoteDesktopClick = vi.fn();
    const onQuote = vi.fn();
    const { container, rerender } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user-rd-q',
            type: 'user.message',
            ts: new Date('2026-04-17T12:34:00Z').getTime(),
            payload: { text: '[RemoteDesktop: Alpha Node | id=6000000001] 帮我检查 ./demo.html' },
          },
          {
            eventId: 'evt-assistant-rd-q',
            type: 'assistant.text',
            ts: new Date('2026-04-17T12:35:00Z').getTime(),
            payload: { text: '已连接 [RemoteDesktop: Beta Host | id=srv_beta_01] 并生成 ./demo.html' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
        serverId="srv-1"
        ws={{ fsReadFile: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        onPreviewFile={vi.fn()}
        onRemoteDesktopClick={onRemoteDesktopClick}
        onQuote={onQuote}
      />,
    );

    const userQuoteBtn = container.querySelector('.chat-user [data-testid="chat-remote-desktop-quote-btn"]') as HTMLElement | null;
    const assistantQuoteBtn = container.querySelector('.chat-assistant [data-testid="chat-remote-desktop-quote-btn"]') as HTMLElement | null;
    expect(userQuoteBtn).toBeTruthy();
    expect(assistantQuoteBtn).toBeTruthy();

    fireEvent.click(userQuoteBtn!);
    expect(onQuote).toHaveBeenCalledWith('^^(6000000001)-(Alpha Node)');
    expect(onRemoteDesktopClick).not.toHaveBeenCalled();

    // Verify ClipboardEvent copy over the assistant message preserves citation + path while excluding download/preview/copy/quote glyphs
    const assistantEvent = container.querySelector('.chat-assistant') as HTMLElement;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(assistantEvent);
    selection.removeAllRanges();
    selection.addRange(range);
    const setData = vi.fn();
    const copy = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(copy, 'clipboardData', { value: { setData } });
    try {
      expect(fireEvent(document.body, copy)).toBe(false);
      expect(setData).toHaveBeenCalledWith('text/plain', '已连接 ^^(srv_beta_01)-(Beta Host) 并生成 ./demo.html');
    } finally {
      selection.removeAllRanges();
    }

    // Selection covering only an ignored action button must still intercept copy and write '' rather than falling back to native button text
    const quoteOnlyBtn = container.querySelector('.chat-assistant [data-testid="chat-remote-desktop-quote-btn"]') as HTMLElement;
    const chromeRange = document.createRange();
    chromeRange.selectNodeContents(quoteOnlyBtn);
    selection.removeAllRanges();
    selection.addRange(chromeRange);
    const chromeSetData = vi.fn();
    const chromeCopy = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(chromeCopy, 'clipboardData', { value: { setData: chromeSetData } });
    try {
      expect(fireEvent(document.body, chromeCopy)).toBe(false);
      expect(chromeSetData).toHaveBeenCalledWith('text/plain', '');
    } finally {
      selection.removeAllRanges();
    }

    // Preview mode must hide quick quote buttons even if onQuote is provided
    rerender(
      <ChatView
        events={[
          {
            eventId: 'evt-assistant-rd-q',
            type: 'assistant.text',
            ts: new Date('2026-04-17T12:35:00Z').getTime(),
            payload: { text: '已连接 [RemoteDesktop: Beta Host | id=srv_beta_01]' },
          },
        ] as any}
        loading={false}
        preview
        sessionId="deck_main_brain"
        serverId="srv-1"
        ws={{ fsReadFile: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        onRemoteDesktopClick={onRemoteDesktopClick}
        onQuote={onQuote}
      />,
    );
    expect(container.querySelector('[data-testid="chat-remote-desktop-quote-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-remote-desktop-copy-btn"]')).toBeTruthy();
  });

  it('renders ^^(<id>)-(<name>), ^^(<id>), and balanced-paren ^^(<id>)-(<name>) in ChatView user and assistant messages as clickable chips', () => {
    const onRemoteDesktopClick = vi.fn();
    const onQuote = vi.fn();
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user-composer-ref',
            type: 'user.message',
            ts: new Date('2026-04-17T12:36:00Z').getTime(),
            payload: { text: '^^(9535523706)-(211) 与 ^^(6000000002) 请看下 ^^(bad id)' },
          },
          {
            eventId: 'evt-assistant-composer-ref',
            type: 'assistant.text',
            ts: new Date('2026-04-17T12:37:00Z').getTime(),
            payload: { text: '已连上 ^^(5338050480)-(Host (win)) 与 `^^(9535523706)-(211)`。' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
        serverId="srv-1"
        ws={{ fsReadFile: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        onRemoteDesktopClick={onRemoteDesktopClick}
        onQuote={onQuote}
      />,
    );

    const chips = Array.from(container.querySelectorAll('.chat-remote-desktop-chip')) as HTMLElement[];
    expect(chips.map((el) => el.textContent?.trim())).toEqual([
      '211',
      '6000000002',
      'Host (win)',
      '211',
    ]);
    expect(container.querySelector('.chat-user')?.textContent).toContain('^^(bad id)');

    fireEvent.click(chips[0]!);
    fireEvent.click(chips[1]!);
    fireEvent.click(chips[2]!);
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(1, '9535523706');
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(2, '6000000002');
    expect(onRemoteDesktopClick).toHaveBeenNthCalledWith(3, '5338050480');

    const quoteBtns = Array.from(container.querySelectorAll('[data-testid="chat-remote-desktop-quote-btn"]')) as HTMLElement[];
    fireEvent.click(quoteBtns[1]!);
    fireEvent.click(quoteBtns[2]!);
    expect(onQuote).toHaveBeenNthCalledWith(1, '^^(6000000002)');
    expect(onQuote).toHaveBeenNthCalledWith(2, '^^(5338050480)-(Host (win))');
  });

  it('round-trips Markdown-punctuated and unmatched-paren display names in ChatView user and assistant messages as single chips', () => {
    const onRemoteDesktopClick = vi.fn();
    const onQuote = vi.fn();
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user-punct',
            type: 'user.message',
            ts: new Date('2026-04-17T12:38:00Z').getTime(),
            payload: { text: '^^(9535523706)-(Host *prod*) and ^^(6000000003)-(Host \uFF08west)' },
          },
          {
            eventId: 'evt-assistant-punct',
            type: 'assistant.text',
            ts: new Date('2026-04-17T12:39:00Z').getTime(),
            payload: { text: 'Connected ^^(9535523706)-(Host *prod*) and **bold**' },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
        serverId="srv-1"
        ws={{ fsReadFile: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        onRemoteDesktopClick={onRemoteDesktopClick}
        onQuote={onQuote}
      />,
    );

    const chips = Array.from(container.querySelectorAll('.chat-remote-desktop-chip')) as HTMLElement[];
    expect(chips.map((el) => el.textContent?.trim())).toEqual([
      'Host *prod*',
      'Host \uFF08west',
      'Host *prod*',
    ]);
    expect(Array.from(container.querySelectorAll('strong')).map((el) => el.textContent)).toEqual(['bold']);
    expect(container.querySelectorAll('em')).toHaveLength(0);

    const quoteBtns = Array.from(container.querySelectorAll('[data-testid="chat-remote-desktop-quote-btn"]')) as HTMLElement[];
    fireEvent.click(quoteBtns[0]!);
    fireEvent.click(quoteBtns[1]!);
    expect(onQuote).toHaveBeenNthCalledWith(1, '^^(9535523706)-(Host *prod*)');
    expect(onQuote).toHaveBeenNthCalledWith(2, '^^(6000000003)-(Host \uFF08west)');
  });

  it('parses $$(<name>) and $$(<name>@<source>) skill markers into .chat-skill-chip badges in user, quote, and tool messages without false path links', () => {
    const onPathClick = vi.fn();
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'evt-user-skill',
            type: 'user.message',
            ts: new Date('2026-04-17T12:40:00Z').getTime(),
            payload: {
              text: '> Quoted $$(quoted-skill@team/quoted)\n\n$$(remote-host-tools@skill://user_default/remote-host-tools) $$(docx) check #1:(/tmp/local.ts)',
            },
          },
          {
            eventId: 'evt-assistant-skill',
            type: 'assistant.text',
            ts: new Date('2026-04-17T12:41:00Z').getTime(),
            payload: {
              text: 'Using $$(remote-host-tools@skill://user_default/remote-host-tools) and $$(docs@team/guide.md) on ./local.ts',
            },
          },
          {
            eventId: 'evt-tool-skill',
            type: 'tool.call',
            ts: new Date('2026-04-17T12:42:00Z').getTime(),
            payload: {
              tool: 'Read',
              input: '$$(remote-host-tools@skill://user_default/remote-host-tools)',
            },
          },
        ] as any}
        loading={false}
        sessionId="deck_main_brain"
        serverId="srv-1"
        ws={{ fsReadFile: vi.fn(), onMessage: vi.fn(() => () => {}) } as any}
        onPathClick={onPathClick}
      />,
    );

    const userChips = Array.from(container.querySelectorAll('.chat-user .chat-skill-chip')) as HTMLElement[];
    expect(userChips).toHaveLength(2);
    expect(userChips.map((el) => el.textContent?.trim())).toEqual(['remote-host-tools', 'docx']);
    expect(userChips[0]?.getAttribute('data-skill-name')).toBe('remote-host-tools');
    expect(userChips[0]?.getAttribute('data-skill-source')).toBe('skill://user_default/remote-host-tools');
    expect(userChips[0]?.getAttribute('data-copy-text')).toBe('$$(remote-host-tools@skill://user_default/remote-host-tools)');
    expect(userChips[0]?.getAttribute('title')).toContain('remote-host-tools (skill://user_default/remote-host-tools)');
    expect(userChips[1]?.getAttribute('data-skill-source')).toBeNull();
    expect(userChips[1]?.getAttribute('data-copy-text')).toBe('$$(docx)');

    // Expanding leading quote renders its embedded skill marker as .chat-skill-chip too
    const quoteToggle = container.querySelector('.chat-user-quote-toggle') as HTMLElement;
    fireEvent.click(quoteToggle);
    const quoteChip = container.querySelector('.chat-user-quote-block .chat-skill-chip') as HTMLElement | null;
    expect(quoteChip?.textContent?.trim()).toBe('quoted-skill');
    expect(quoteChip?.getAttribute('data-skill-source')).toBe('team/quoted');

    // Raw marker wrapper & skill:// path must not leak as text or local path buttons
    const userBubble = container.querySelector('.chat-user') as HTMLElement;
    expect(userBubble.textContent).not.toContain('$$(');
    expect(userBubble.textContent).not.toContain('skill://');
    const userPathLinks = Array.from(container.querySelectorAll('.chat-user .chat-path-link')).map((el) => el.textContent);
    expect(userPathLinks).toEqual(['local.ts']);

    const assistantChips = Array.from(container.querySelectorAll('.chat-assistant .chat-skill-chip')) as HTMLElement[];
    expect(assistantChips.map((el) => el.textContent?.trim())).toEqual(['remote-host-tools', 'docs']);
    const assistantPathLinks = Array.from(container.querySelectorAll('.chat-assistant .chat-path-link')).map((el) => el.textContent);
    expect(assistantPathLinks).toEqual(['./local.ts']);

    const toolChip = container.querySelector('.chat-tool .chat-skill-chip') as HTMLElement | null;
    expect(toolChip?.textContent?.trim()).toBe('remote-host-tools');

    // Clipboard copy on user bubble content restores canonical $$(...) markers via data-copy-text
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(userBubble.querySelector('.chat-bubble-content')!);
    selection.removeAllRanges();
    selection.addRange(range);
    const setData = vi.fn();
    const copy = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(copy, 'clipboardData', { value: { setData } });
    try {
      expect(fireEvent(document.body, copy)).toBe(false);
      expect(setData).toHaveBeenCalledWith(
        'text/plain',
        '$$(remote-host-tools@skill://user_default/remote-host-tools) $$(docx) check #1:(/tmp/local.ts)',
      );
    } finally {
      selection.removeAllRanges();
    }
  });

  it('hides split file panel toggle and right file browser when hideFilePanel is true', () => {
    const mockWs = {
      fsReadFile: vi.fn(),
      fsListDir: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as any;
    const findFilePanelToggle = (root: HTMLElement) =>
      Array.from(root.querySelectorAll('button.chat-panel-toggle')).find((btn) => btn.textContent?.trim() === '⊞') ?? null;

    localStorage.setItem('chatFilePanelOpen:deck_minichat_fp', '1');
    try {
      const { container: normalContainer } = render(
        <ChatView
          events={[]}
          loading={false}
          sessionId="deck_minichat_fp"
          ws={mockWs}
        />,
      );
      expect(findFilePanelToggle(normalContainer)).toBeTruthy();
      expect(normalContainer.querySelector('.chat-split')).toBeTruthy();

      const { container: hiddenContainer } = render(
        <ChatView
          events={[]}
          loading={false}
          sessionId="deck_minichat_fp"
          ws={mockWs}
          hideFilePanel
        />,
      );
      expect(findFilePanelToggle(hiddenContainer)).toBeNull();
      expect(hiddenContainer.querySelector('.chat-split')).toBeNull();
    } finally {
      localStorage.removeItem('chatFilePanelOpen:deck_minichat_fp');
    }
  });

  it('hides TaskPairStatusPanelHost when hideTaskPairPanel is true while keeping it visible by default', () => {
    const taskPairEvents = [
      {
        eventId: 'tp-1',
        sessionId: 'deck_minichat_tp',
        ts: 1000,
        seq: 1,
        type: TASK_PAIR_TIMELINE_EVENT,
        payload: {
          taskId: 'tsk_hide_panel',
          toStatus: 'working',
          title: 'Mini chat task status',
          executor: 'deck_sub_1',
          auditor: 'deck_sub_2',
          round: 0,
        },
      },
    ];

    const { container: normalContainer } = render(
      <ChatView
        events={taskPairEvents}
        loading={false}
        sessionId="deck_minichat_tp"
      />,
    );
    expect(normalContainer.querySelector('[data-testid="task-pair-status-panel"]')).toBeTruthy();

    const { container: hiddenContainer } = render(
      <ChatView
        events={taskPairEvents}
        loading={false}
        sessionId="deck_minichat_tp"
        hideTaskPairPanel
      />,
    );
    expect(hiddenContainer.querySelector('[data-testid="task-pair-status-panel"]')).toBeNull();
  });

  it('resets scroll to bottom per (serverId, sessionId) and snaps to bottom when async history hydrates after mount', async () => {
    const makeServerEvents = (serverId: string, count: number) => Array.from({ length: count }, (_, idx) => ({
      eventId: `${serverId}-evt-${idx}`,
      sessionId: 'deck_shared_brain',
      ts: 1_700_000_000_000 + idx,
      epoch: 1,
      seq: idx + 1,
      type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
      payload: { text: `${serverId} message ${idx}` },
    }));

    const { container, rerender } = render(
      <ChatView
        events={[] as any}
        loading
        hasOlderHistory={false}
        serverId="srv-1"
        sessionId="deck_shared_brain"
      />,
    );
    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    let scrollTopValue = 0;
    let scrollHeightValue = 200;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => { scrollTopValue = value; },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 320 });

    // Async history arrives after empty initial mount -> snaps cleanly to bottom.
    scrollHeightValue = 2_400;
    rerender(
      <ChatView
        events={makeServerEvents('srv-1', 12) as any}
        loading={false}
        hasOlderHistory={false}
        serverId="srv-1"
        sessionId="deck_shared_brain"
      />,
    );
    await waitFor(() => expect(scrollTopValue).toBe(2_400));

    // User manually scrolls up -> auto-scroll pauses for subsequent live messages on srv-1.
    scrollTopValue = 400;
    fireEvent.wheel(scrollEl, { deltaY: -120 });
    fireEvent.scroll(scrollEl);
    scrollHeightValue = 2_600;
    rerender(
      <ChatView
        events={makeServerEvents('srv-1', 13) as any}
        loading={false}
        hasOlderHistory={false}
        serverId="srv-1"
        sessionId="deck_shared_brain"
      />,
    );
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(scrollTopValue).toBe(400);

    // Switching serverId with identical sessionId resets auto-follow and lands at srv-2 bottom,
    // even when srv-2 history hydrates asynchronously after a loading state.
    scrollTopValue = 0;
    scrollHeightValue = 200;
    rerender(
      <ChatView
        events={[] as any}
        loading
        hasOlderHistory={false}
        serverId="srv-2"
        sessionId="deck_shared_brain"
      />,
    );
    scrollHeightValue = 3_100;
    rerender(
      <ChatView
        events={makeServerEvents('srv-2', 16) as any}
        loading={false}
        hasOlderHistory={false}
        serverId="srv-2"
        sessionId="deck_shared_brain"
      />,
    );
    await waitFor(() => expect(scrollTopValue).toBe(3_100));

    // Manual scroll-up on srv-2 still pauses auto-scroll on subsequent live messages.
    scrollTopValue = 500;
    fireEvent.wheel(scrollEl, { deltaY: -120 });
    fireEvent.scroll(scrollEl);
    scrollHeightValue = 3_300;
    rerender(
      <ChatView
        events={makeServerEvents('srv-2', 17) as any}
        loading={false}
        hasOlderHistory={false}
        serverId="srv-2"
        sessionId="deck_shared_brain"
      />,
    );
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(scrollTopValue).toBe(500);
  });

  it('settles cleanly when switching to a brand-new empty session with 0 events', async () => {
    const { container } = render(
      <ChatView
        events={[] as any}
        loading={false}
        hasOlderHistory={false}
        serverId="srv-empty"
        sessionId="deck_brand_new"
      />,
    );
    await waitFor(() => {
      expect(container.textContent).toContain('chat.no_events');
    });
  });

  it('keeps follow engaged and ignores spurious scrollTop=0 during pre-seeded mount and server switch', async () => {
    const onLoadOlder = vi.fn();
    const makeServerEvents = (serverTag: string, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        eventId: `${serverTag}-evt-${idx + 1}`,
        type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
        ts: 1000 + idx,
        epoch: 1,
        seq: idx + 1,
        sessionId: 'deck_shared_brain',
        source: 'daemon',
        confidence: 'high',
        payload: { text: `${serverTag} message ${idx + 1}`, streaming: false },
      }));

    let scrollTopValue = 0;
    let scrollHeightValue = 2_400;
    const { container, rerender } = render(
      <ChatView
        events={makeServerEvents('srv-cached-a', 15) as any}
        loading={false}
        hasOlderHistory
        onLoadOlder={onLoadOlder}
        serverId="srv-cached-a"
        sessionId="deck_shared_brain"
      />,
    );

    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => { scrollTopValue = value; },
    });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, get: () => 400 });

    // Simulate a layout/browser scroll event at scrollTop=0 before the initial pin rAF completes.
    scrollTopValue = 0;
    fireEvent.scroll(scrollEl);

    await waitFor(() => expect(scrollTopValue).toBe(2_400));
    expect(onLoadOlder).not.toHaveBeenCalled();
    expect(container.querySelector('.chat-scroll-btn')).toBeNull();

    // Switch to another server with the same session name (scrollTop resets to 0 transiently).
    scrollTopValue = 0;
    scrollHeightValue = 3_200;
    rerender(
      <ChatView
        events={makeServerEvents('srv-cached-b', 20) as any}
        loading={false}
        hasOlderHistory
        onLoadOlder={onLoadOlder}
        serverId="srv-cached-b"
        sessionId="deck_shared_brain"
      />,
    );
    fireEvent.scroll(scrollEl);

    await waitFor(() => expect(scrollTopValue).toBe(3_200));
    expect(onLoadOlder).not.toHaveBeenCalled();
    expect(container.querySelector('.chat-scroll-btn')).toBeNull();
  });

  it('pins pre-seeded initial mount synchronously before any requestAnimationFrame flushes', () => {
    const queuedFrames: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      queuedFrames.push(cb);
      return queuedFrames.length;
    });
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    let scrollTopValue = 0;
    const isChatViewEl = (el: HTMLElement) =>
      el.classList.contains('chat-view') && !el.classList.contains('chat-view-preview');
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get(this: HTMLElement) { return isChatViewEl(this) ? scrollTopValue : 0; },
      set(this: HTMLElement, v: number) { if (isChatViewEl(this)) scrollTopValue = v; },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) { return isChatViewEl(this) ? 2_400 : 0; },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) { return isChatViewEl(this) ? 400 : 0; },
    });

    try {
      const preSeeded = Array.from({ length: 15 }, (_, idx) => ({
        eventId: `preseeded-${idx + 1}`,
        type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
        ts: 1000 + idx,
        epoch: 1,
        seq: idx + 1,
        sessionId: 'deck_preseeded_sync',
        source: 'daemon',
        confidence: 'high',
        payload: { text: `message ${idx + 1}`, streaming: false },
      }));

      render(
        <ChatView
          events={preSeeded as any}
          loading={false}
          hasOlderHistory={false}
          serverId="srv-preseeded-sync"
          sessionId="deck_preseeded_sync"
        />,
      );

      // Before flushing any rAF, synchronous layout commit must already be pinned at the bottom.
      expect(scrollTopValue).toBeGreaterThanOrEqual(2_400 - 400);
      expect(queuedFrames.length).toBeGreaterThan(0);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
      for (const prop of ['scrollTop', 'scrollHeight', 'clientHeight']) {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>)[prop];
      }
    }
  });

  it('does not format bare slash prose or file paths in human user-sent messages while preserving URLs, CloudDoc, RemoteDesktop, attachments, folding, and assistant paths', () => {
    const onPreviewFile = vi.fn();
    const onCloudDocClick = vi.fn();
    const onRemoteDesktopClick = vi.fn();
    const ws = { onMessage: vi.fn(() => () => undefined) };

    const longSlashLines = Array.from({ length: 12 }, (_, idx) => `line-${idx + 1} .imcodes/project/ A/B HTTP/HTTPS`).join('\n');
    const { container } = render(
      <ChatView
        events={[
          {
            eventId: 'u-plain-slashes',
            type: 'user.message',
            ts: 1_000,
            payload: { text: '检查 .imcodes/project/ 和 HTTP/HTTPS 以及 A/B测试 还有 src/foo/bar.ts 和 /usr/local/bin' },
          },
          {
            eventId: 'u-mixed',
            type: 'user.message',
            ts: 2_000,
            payload: {
              text: '看一下 .imcodes/project/ 和 https://example.com/a/b 以及 [CloudDoc: test | id=cdoc_1] 和 [RemoteDesktop: DevBox | id=1234567890]',
            },
          },
          {
            eventId: 'u-att',
            type: 'user.message',
            ts: 3_000,
            payload: {
              text: '附件 HTTP/HTTPS 与 foo/bar',
              attachments: [{ id: 'att-1', originalName: 'log.txt', mime: 'text/plain', size: 64 }],
            },
          },
          {
            eventId: 'u-long-slashes',
            type: 'user.message',
            ts: 4_000,
            payload: { text: longSlashLines },
          },
          {
            eventId: 'a-paths',
            type: 'assistant.text',
            ts: 5_000,
            payload: { text: 'Updated `src/foo/bar.ts` and `/var/log/app.log`', streaming: false },
          },
        ] as any}
        loading={false}
        serverId="srv-1"
        sessionId="deck_main_brain"
        ws={ws as any}
        workdir="/home/ai/project/"
        onPreviewFile={onPreviewFile}
        onCloudDocClick={onCloudDocClick}
        onRemoteDesktopClick={onRemoteDesktopClick}
      />,
    );

    const userBubbles = container.querySelectorAll('.chat-user.chat-user-origin-user');
    expect(userBubbles).toHaveLength(4);

    // 1. Plain slash prose / bare paths -> zero path links or badges, verbatim text preserved
    expect(userBubbles[0].querySelectorAll('.chat-path-link')).toHaveLength(0);
    expect(userBubbles[0].querySelectorAll('.chat-path-actions-badge')).toHaveLength(0);
    expect(userBubbles[0].textContent).toContain('.imcodes/project/');
    expect(userBubbles[0].textContent).toContain('HTTP/HTTPS');
    expect(userBubbles[0].textContent).toContain('A/B测试');
    expect(userBubbles[0].textContent).toContain('src/foo/bar.ts');
    expect(userBubbles[0].textContent).toContain('/usr/local/bin');

    // 2. Mixed content -> bare path stays plain text while URL, CloudDoc, RemoteDesktop remain interactive
    expect(userBubbles[1].querySelectorAll('.chat-path-link')).toHaveLength(0);
    expect(userBubbles[1].textContent).toContain('.imcodes/project/');
    const extLink = userBubbles[1].querySelector('.chat-external-link') as HTMLAnchorElement | null;
    expect(extLink?.getAttribute('href')).toBe('https://example.com/a/b');
    fireEvent.click(extLink!);
    expect(container.querySelector('.external-link-dialog')).not.toBeNull();
    const docChip = userBubbles[1].querySelector('[data-cloud-doc-id="cdoc_1"]') as HTMLElement | null;
    expect(docChip).toBeTruthy();
    fireEvent.click(docChip!);
    expect(onCloudDocClick).toHaveBeenCalledWith('cdoc_1');
    const rdChip = userBubbles[1].querySelector('[data-remote-desktop-id="1234567890"]') as HTMLElement | null;
    expect(rdChip).toBeTruthy();
    fireEvent.click(rdChip!);
    expect(onRemoteDesktopClick).toHaveBeenCalledWith('1234567890');

    // 3. Attachments + slash text -> AttachmentDownloadButton preserved, slash text stays plain text
    expect(userBubbles[2].querySelector('.chat-user-attachments')).toBeTruthy();
    expect(userBubbles[2].querySelectorAll('.chat-path-link')).toHaveLength(0);
    expect(userBubbles[2].textContent).toContain('HTTP/HTTPS');
    expect(userBubbles[2].textContent).toContain('foo/bar');

    // 4. Long user message with slashes -> still folds/expands cleanly
    expect(userBubbles[3].querySelectorAll('.chat-path-link')).toHaveLength(0);
    const foldToggle = userBubbles[3].querySelector('.chat-user-message-fold-toggle') as HTMLButtonElement | null;
    expect(foldToggle).toBeTruthy();
    expect(foldToggle?.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(foldToggle!);
    expect(foldToggle?.getAttribute('aria-expanded')).toBe('true');

    // 5. Assistant message paths continue formatting clickable links unchanged
    const assistantLinks = Array.from(container.querySelectorAll('.chat-assistant .chat-path-link')).map((el) => el.textContent);
    expect(assistantLinks).toEqual(['src/foo/bar.ts', '/var/log/app.log']);
  });

  it('localizes tail daemon notices, resolves tail ask.question answers, and short-circuits empty tool/agent scans', () => {
    const baseEvents = Array.from({ length: 240 }, (_, idx) => ({
      eventId: `hist-${idx + 1}`,
      type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
      ts: 1_700_000_000_000 + idx * 100,
      epoch: 1,
      seq: idx + 1,
      sessionId: 'deck_windowed_ops',
      source: 'daemon',
      confidence: 'high',
      payload: idx === 0
        ? {
            text: 'Raw old notice outside window',
            streaming: false,
            automation: true,
            automationKind: 'supervision-warning',
            noticeCode: DAEMON_USER_NOTICE_CODE.SUPERVISION_HUMAN_INPUT_BLOCKER,
            noticeParams: {},
          }
        : { text: `History message ${idx + 1}`, streaming: false },
    }));

    const tailEvents = [
      ...baseEvents,
      {
        eventId: 'tail-notice',
        type: 'assistant.text',
        ts: 1_700_000_100_000,
        epoch: 1,
        seq: 241,
        sessionId: 'deck_windowed_ops',
        source: 'daemon',
        confidence: 'high',
        payload: {
          text: '⚠️ Automation returned control because the executing session reported a human-input blocker.',
          streaming: false,
          automation: true,
          automationKind: 'supervision-warning',
          noticeCode: DAEMON_USER_NOTICE_CODE.SUPERVISION_HUMAN_INPUT_BLOCKER,
          noticeParams: {},
        },
      },
      {
        eventId: 'tail-ask',
        type: 'ask.question',
        ts: 1_700_000_100_100,
        epoch: 1,
        seq: 242,
        sessionId: 'deck_windowed_ops',
        source: 'daemon',
        confidence: 'high',
        payload: {
          toolUseId: 'ask-tail-1',
          questions: [{ question: 'Pick env', options: [{ label: 'Prod' }, { label: 'Staging' }] }],
        },
      },
      {
        eventId: 'tail-ask-answer',
        type: 'user.message',
        ts: 1_700_000_100_200,
        epoch: 1,
        seq: 243,
        sessionId: 'deck_windowed_ops',
        source: 'user',
        confidence: 'high',
        payload: { text: 'Prod' },
      },
    ];

    showToolCallsPref.value = null;
    const { container, rerender } = render(
      <ChatView
        events={tailEvents as any}
        loading={false}
        sessionId="deck_windowed_ops"
        onSend={vi.fn()}
      />,
    );

    expect(container.textContent).toContain('Localized human-input blocker warning');
    expect(container.textContent).not.toContain('Raw old notice outside window');
    const askCard = container.querySelector('[data-event-id="tail-ask"].ask-question-timeline-card');
    expect(askCard).not.toBeNull();
    expect(askCard?.classList.contains('ask-question-timeline-card-answered')).toBe(true);
    expect(askCard?.getAttribute('data-ask-state')).toBe('answered');
    expect(askCard?.querySelector('.ask-question-compact-answer')?.textContent).toBe('Prod');
    expect(container.querySelector('.chat-tool-chooser')).toBeNull();
    expect(container.querySelector('.chat-sdk-agents-badge-zero')?.textContent).toBe('0');

    // Adding a tool call must NOT surface the retired first-time chooser banner,
    // keeps tool details hidden/summarized when show_tool_calls is unset (null),
    // and keeps ask_question cards visible and answered.
    const eventsWithTool = [
      ...tailEvents,
      {
        eventId: 'tail-tool',
        type: 'tool.call',
        ts: 1_700_000_100_300,
        epoch: 1,
        seq: 244,
        sessionId: 'deck_windowed_ops',
        source: 'daemon',
        confidence: 'high',
        payload: { tool: 'Read', input: { file_path: 'README.md' } },
      },
      {
        eventId: 'tail-ask-tool',
        type: 'tool.call',
        ts: 1_700_000_100_400,
        epoch: 1,
        seq: 245,
        sessionId: 'deck_windowed_ops',
        source: 'daemon',
        confidence: 'high',
        payload: {
          tool: 'ask_question',
          input: { questions: [{ question: 'Deploy now?', options: ['Yes', 'No'] }] },
        },
      },
    ] as any;
    rerender(
      <ChatView
        events={eventsWithTool}
        loading={false}
        sessionId="deck_windowed_ops"
        onSend={vi.fn()}
      />,
    );

    expect(container.querySelector('.chat-tool-chooser')).toBeNull();
    expect(container.querySelector('.chat-tool')).toBeNull();
    expect(container.querySelector('[data-event-id="tail-ask-tool"]')).not.toBeNull();
    expect(container.querySelector('.chat-sdk-agents-badge-zero')?.textContent).toBe('0');
    const askCardAfterTool = container.querySelector('[data-event-id="tail-ask"].ask-question-timeline-card');
    expect(askCardAfterTool?.classList.contains('ask-question-timeline-card-answered')).toBe(true);
    expect(askCardAfterTool?.querySelector('.ask-question-compact-answer')?.textContent).toBe('Prod');

    // Explicitly turning show_tool_calls ON shows tool detail rows; explicit OFF hides them again.
    showToolCallsPref.value = true;
    rerender(
      <ChatView
        events={eventsWithTool}
        loading={false}
        sessionId="deck_windowed_ops"
        onSend={vi.fn()}
      />,
    );
    expect(container.querySelector('.chat-tool-chooser')).toBeNull();
    expect(container.querySelector('.chat-tool')?.textContent).toContain('README.md');

    showToolCallsPref.value = false;
    rerender(
      <ChatView
        events={eventsWithTool}
        loading={false}
        sessionId="deck_windowed_ops"
        onSend={vi.fn()}
      />,
    );
    expect(container.querySelector('.chat-tool-chooser')).toBeNull();
    expect(container.querySelector('.chat-tool')).toBeNull();
    expect(container.querySelector('[data-event-id="tail-ask-tool"]')).not.toBeNull();
  });

  it('keeps prefix slot accesses at zero across 500 vs 8000 rows on verified tail streaming updates while re-deriving on unverified or structural changes', async () => {
    // Initial render reads only the bounded view window ((60 + 24) * 4 = 336 tail events);
    // guard all prefix slots before the last 350 elements identically at both 500 and 8,000 rows.
    const wrapPrefixProbe = <T,>(arr: T[], tailGuard = 350): { proxy: T[]; getPrefixReads: () => number } => {
      let prefixReads = 0;
      const cutoff = Math.max(0, arr.length - tailGuard);
      const proxy = new Proxy(arr, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) {
            const idx = Number(prop);
            if (idx < cutoff) prefixReads += 1;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return { proxy, getPrefixReads: () => prefixReads };
    };

    const makeHistory = (count: number) => markTimelineHistoryReset(
      Array.from({ length: count }, (_, idx) => ({
        eventId: `ev-${idx}`,
        type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
        ts: 1_700_000_000_000 + idx * 100,
        epoch: 1,
        seq: idx + 1,
        sessionId: 'deck_prefix_probe',
        source: 'daemon',
        confidence: 'high',
        payload: {
          text: idx === count - 1 ? 'stream start' : `msg-${idx}`,
          streaming: idx === count - 1,
        },
      })),
    );

    showToolCallsPref.value = true;
    for (const size of [500, 8_000]) {
      let current = makeHistory(size);
      const initialProbe = wrapPrefixProbe(current);
      const view = render(
        <ChatView
          events={initialProbe.proxy as any}
          loading={false}
          sessionId="deck_prefix_probe"
        />,
      );
      expect(initialProbe.getPrefixReads()).toBeGreaterThan(0);

      let totalStreamingPrefixReads = 0;
      for (let chunk = 1; chunk <= 3; chunk += 1) {
        const lastIdx = current.length - 1;
        const last = current[lastIdx]!;
        const nextArr = [...current];
        nextArr[lastIdx] = {
          ...last,
          payload: { ...last.payload, text: `${String(last.payload.text)} +c${chunk}`, streaming: true },
        };
        current = markTimelineTailUpdate(current, nextArr, lastIdx);
        const stepProbe = wrapPrefixProbe(current);
        view.rerender(
          <ChatView
            events={stepProbe.proxy as any}
            loading={false}
            sessionId="deck_prefix_probe"
          />,
        );
        totalStreamingPrefixReads += stepProbe.getPrefixReads();
      }
      expect(totalStreamingPrefixReads).toBe(0);
      expect(view.container.textContent).toContain('stream start +c1 +c2 +c3');
      view.unmount();
    }

    // With serverId + messagePinsEnabled + a loaded session deliverable attached to the
    // tail assistant reply, capsules must render AND tail streaming must keep prefix reads at 0.
    let activeTailTs = 1_700_000_000_000 + 8_000 * 100;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/deliverables')) {
        const rec = {
          id: 'del_stream_1',
          serverId: 'srv_stream',
          serverName: 'Stream Box',
          sessionName: 'deck_prefix_probe',
          projectName: 'probe',
          projectDir: '/work',
          sourceEventId: null,
          sourceEventTs: activeTailTs,
          title: 'Live Deliverable',
          summary: 'Attached to tail reply',
          tags: ['live'],
          dedupKey: null,
          source: 'mcp',
          pinned: false,
          pinnedAt: null,
          createdAt: activeTailTs,
          updatedAt: activeTailTs,
          items: [{
            id: 'item_stream_1',
            deliverableId: 'del_stream_1',
            sortOrder: 0,
            kind: 'local_file',
            name: 'output.mp4',
            note: '',
            serverId: 'srv_stream',
            serverName: 'Stream Box',
            targetPath: '/work/output.mp4',
            cloudDocId: null,
            targetUrl: null,
            mediaCategory: 'video',
            mimeType: 'video/mp4',
            sizeBytes: 4096,
            createdAt: 1_700_000_000_000,
          }],
        };
        return new Response(JSON.stringify({
          items: [rec],
          total: 1,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          counts: { total: 1, pinned: 0, currentSession: 1 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('message-pins')) {
        return new Response(JSON.stringify({ ok: true, pins: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ value: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      for (const size of [500, 8_000]) {
        let current = makeHistory(size);
        activeTailTs = current[current.length - 1]!.ts;
        const initialProbe = wrapPrefixProbe(current);
        const view = render(
          <ChatView
            events={initialProbe.proxy as any}
            loading={false}
            sessionId="deck_prefix_probe"
            serverId="srv_stream"
            messagePinsEnabled
          />,
        );
        await waitFor(() => {
          expect(view.container.querySelector('[data-testid="deliverable-capsule"]')).not.toBeNull();
        });

        let totalStreamingPrefixReads = 0;
        for (let chunk = 1; chunk <= 3; chunk += 1) {
          const lastIdx = current.length - 1;
          const last = current[lastIdx]!;
          const nextArr = [...current];
          nextArr[lastIdx] = {
            ...last,
            payload: { ...last.payload, text: `${String(last.payload.text)} +d${chunk}`, streaming: true },
          };
          current = markTimelineTailUpdate(current, nextArr, lastIdx);
          const stepProbe = wrapPrefixProbe(current);
          view.rerender(
            <ChatView
              events={stepProbe.proxy as any}
              loading={false}
              sessionId="deck_prefix_probe"
              serverId="srv_stream"
              messagePinsEnabled
            />,
          );
          totalStreamingPrefixReads += stepProbe.getPrefixReads();
        }
        expect(totalStreamingPrefixReads).toBe(0);
        expect(view.container.querySelector('[data-testid="deliverable-capsule"]')).not.toBeNull();
        view.unmount();
      }
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Unverified array with identical length and tail eventId (mutated prefix SDK + assignment status)
    // must NOT trust the prefix cache and must full-rescan so old SDK & assignment events take effect.
    const delegationProjection: DelegationClaimProjection = {
      status: 'substantiated',
      dispatches: [{
        dispatchId: 'dsp_unverified',
        taskId: 'tsk_unverified',
        assignmentId: 'asg_unverified',
        deliveries: [{
          target: 'deck_sub_worker',
          status: 'delivered',
          execution: {
            sessionName: 'deck_sub_worker',
            agentType: 'codex-sdk',
            providerFamily: 'openai',
            assignmentStatus: 'delegated',
            source: 'assignment',
          },
        }],
      }],
    };
    const baseVerified = makeHistory(500);
    baseVerified[450] = {
      ...baseVerified[450]!,
      type: 'assistant.text',
      payload: { text: 'Delegated.', metadata: { [DELEGATION_CLAIM_METADATA_FIELD]: delegationProjection } },
    };
    markTimelineHistoryReset(baseVerified);
    const { container, rerender } = render(
      <ChatView
        events={baseVerified as any}
        loading={false}
        sessionId="deck_prefix_probe"
      />,
    );
    expect(container.querySelector('.chat-sdk-agents-badge')?.textContent).toBe('0');
    expect(container.querySelector('[data-delegation-dispatch="dsp_unverified"]')?.getAttribute('data-assignment-status'))
      .toBe('delegated');

    const unverifiedMutated = [...baseVerified];
    unverifiedMutated[5] = {
      eventId: 'old-sdk-call',
      type: 'tool.call',
      ts: Date.now(),
      epoch: 1,
      seq: 6,
      sessionId: 'deck_prefix_probe',
      source: 'daemon',
      confidence: 'high',
      hidden: true,
      payload: {
        tool: 'Agent',
        detail: {
          kind: SDK_SUBAGENT_DETAIL_KIND,
          meta: {
            isSdkSubagent: true,
            schemaVersion: SDK_SUBAGENT_SCHEMA_VERSION,
            provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
            providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_TASK,
            canonicalKey: 'claude:deck_prefix_probe:task-old',
            normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
            active: true,
            terminal: false,
            taskId: 'task-old',
          },
        },
      },
    } as any;
    unverifiedMutated[6] = {
      eventId: 'old-assignment-status',
      type: SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT,
      ts: 1_700_000_046_000,
      epoch: 1,
      seq: 7,
      sessionId: 'deck_prefix_probe',
      source: 'daemon',
      confidence: 'high',
      hidden: true,
      payload: { taskId: 'tsk_unverified', assignmentId: 'asg_unverified', status: 'implementing' },
    } as any;
    // Deliberately omit markTimelineTailUpdate: same length and same tail eventId must still rescan.
    rerender(
      <ChatView
        events={unverifiedMutated as any}
        loading={false}
        sessionId="deck_prefix_probe"
      />,
    );
    expect(container.querySelector('.chat-sdk-agents-badge')?.textContent).toBe('1');
    expect(container.querySelector('[data-delegation-dispatch="dsp_unverified"]')?.getAttribute('data-assignment-status'))
      .toBe('implementing');
  });

  it('preserves out-of-window assignment status across streaming tail updates and rejects older timestamps for the same assignment', () => {
    const projection: DelegationClaimProjection = {
      status: 'substantiated',
      dispatches: [{
        dispatchId: 'dsp_out_of_window',
        taskId: 'tsk_win',
        assignmentId: 'asg_win',
        deliveries: [{
          target: 'deck_sub_alpha_worker',
          status: 'delivered',
          execution: {
            sessionName: 'deck_sub_alpha_worker',
            agentType: 'codex-sdk',
            providerFamily: 'openai',
            assignmentStatus: 'delegated',
            source: 'assignment',
          },
        }],
      }],
    };
    const filler = Array.from({ length: 240 }, (_, idx) => ({
      eventId: `win-fill-${idx}`,
      type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
      ts: 1_700_000_001_000 + idx * 10,
      epoch: 1,
      seq: idx + 10,
      sessionId: 'deck_assign_window',
      source: 'daemon',
      confidence: 'high',
      payload: { text: `filler-${idx}`, streaming: false },
    }));
    const outOfWindowStatus = {
      eventId: 'asg-status-init',
      type: SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT,
      ts: 1_700_000_010_000,
      epoch: 1,
      seq: 1,
      sessionId: 'deck_assign_window',
      source: 'daemon',
      confidence: 'high',
      hidden: true,
      payload: { taskId: 'tsk_win', assignmentId: 'asg_win', status: 'implementing' },
    };
    const dispatchCard = {
      eventId: 'dispatch-in-tail',
      type: 'assistant.text',
      ts: 1_700_000_000_000,
      epoch: 1,
      seq: 260,
      sessionId: 'deck_assign_window',
      source: 'daemon',
      confidence: 'high',
      payload: { text: 'Dispatched.', metadata: { [DELEGATION_CLAIM_METADATA_FIELD]: projection } },
    };
    const userTurnAfterDispatch = {
      eventId: 'user-after-dispatch',
      type: 'user.message',
      ts: 1_700_000_015_000,
      epoch: 1,
      seq: 261,
      sessionId: 'deck_assign_window',
      source: 'daemon',
      confidence: 'high',
      payload: { text: 'Continue with the implementation.' },
    };
    const tailStream = {
      eventId: 'tail-stream-asg',
      type: 'assistant.text',
      ts: 1_700_000_020_000,
      epoch: 1,
      seq: 262,
      sessionId: 'deck_assign_window',
      source: 'daemon',
      confidence: 'high',
      payload: { text: 'chunk 1', streaming: true },
    };

    let timeline: any[] = markTimelineHistoryReset([
      outOfWindowStatus,
      ...filler,
      dispatchCard,
      userTurnAfterDispatch,
      tailStream,
    ]);
    const { container, rerender } = render(
      <ChatView
        events={timeline}
        loading={false}
        sessionId="deck_assign_window"
      />,
    );
    expect(container.querySelector('[data-delegation-dispatch="dsp_out_of_window"]')?.getAttribute('data-assignment-status'))
      .toBe('implementing');

    // Verified streaming tail update keeps the out-of-window status intact.
    const nextStream = [...timeline];
    nextStream[nextStream.length - 1] = {
      ...tailStream,
      payload: { text: 'chunk 1 chunk 2', streaming: true },
    };
    timeline = markTimelineTailUpdate(timeline, nextStream, nextStream.length - 1);
    rerender(
      <ChatView
        events={timeline}
        loading={false}
        sessionId="deck_assign_window"
      />,
    );
    expect(container.querySelector('[data-delegation-dispatch="dsp_out_of_window"]')?.getAttribute('data-assignment-status'))
      .toBe('implementing');

    // Older-timestamp assignment event for the same assignmentId must not overwrite the newer status.
    const staleStatus = {
      eventId: 'asg-status-stale',
      type: SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT,
      ts: 1_700_000_005_000,
      epoch: 1,
      seq: 262,
      sessionId: 'deck_assign_window',
      source: 'daemon',
      confidence: 'high',
      hidden: true,
      payload: { taskId: 'tsk_win', assignmentId: 'asg_win', status: 'delegated' },
    };
    timeline = markTimelineTailUpdate(timeline, [...timeline, staleStatus], timeline.length);
    rerender(
      <ChatView
        events={timeline}
        loading={false}
        sessionId="deck_assign_window"
      />,
    );
    expect(container.querySelector('[data-delegation-dispatch="dsp_out_of_window"]')?.getAttribute('data-assignment-status'))
      .toBe('implementing');

    // Newer-timestamp assignment event updates the status cleanly.
    const newerStatus = {
      eventId: 'asg-status-newer',
      type: SUPERVISION_ASSIGNMENT_STATUS_TIMELINE_EVENT,
      ts: 1_700_000_030_000,
      epoch: 1,
      seq: 263,
      sessionId: 'deck_assign_window',
      source: 'daemon',
      confidence: 'high',
      hidden: true,
      payload: { taskId: 'tsk_win', assignmentId: 'asg_win', status: 'validated' },
    };
    timeline = markTimelineTailUpdate(timeline, [...timeline, newerStatus], timeline.length);
    rerender(
      <ChatView
        events={timeline}
        loading={false}
        sessionId="deck_assign_window"
      />,
    );
    expect(container.querySelector('[data-delegation-dispatch="dsp_out_of_window"]')?.getAttribute('data-assignment-status'))
      .toBe('validated');
  });

  it('keeps the ask card open across a CI callback and renders it unanswered after the assistant continues', () => {
    const sessionId = 'deck_ci_ask';
    const onAskAnswer = vi.fn();
    const question: TimelineEvent = {
      eventId: 'ci-ask',
      type: 'ask.question',
      ts: 1_700_000_040_000,
      epoch: 1,
      seq: 1,
      sessionId,
      source: 'daemon',
      confidence: 'high',
      payload: {
        toolUseId: 'ci-question',
        questions: [{ question: 'Deploy now?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    };
    const callback: TimelineEvent = {
      ...question,
      eventId: 'ci-callback',
      type: 'user.message',
      ts: question.ts + 100,
      seq: 2,
      payload: {
        text: 'CI failed\n[Callback ID: cb_repo_failed | source: repo]',
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      },
    };
    const continued: TimelineEvent = {
      ...question,
      eventId: 'ci-continued',
      type: 'assistant.text',
      ts: question.ts + PRE_ASK_FLUSH_REORDER_WINDOW_MS + 1,
      seq: 3,
      payload: { text: 'Continuing after the question expired.' },
    };
    const initial = markTimelineHistoryReset([question], true);
    const renderChat = (events: TimelineEvent[]) => (
      <ChatView events={events} loading={false} sessionId={sessionId} onAskAnswer={onAskAnswer} />
    );
    const { container, rerender } = render(renderChat(initial));
    const card = () => container.querySelector('.ask-question-timeline-card[data-event-id="ci-ask"]');
    expect(card()?.getAttribute('data-ask-state')).toBe('pending');

    const withCallback = markTimelineTailUpdate(initial, [...initial, callback], initial.length);
    rerender(renderChat(withCallback));
    expect(card()?.getAttribute('data-ask-state')).toBe('pending');
    expect(card()?.querySelector('.ask-question-compact-answer')).toBeNull();

    rerender(renderChat(markTimelineTailUpdate(withCallback, [...withCallback, continued], withCallback.length)));
    expect(card()?.querySelector('.ask-question-compact-badge.is-unanswered')).toBeTruthy();
    expect(card()?.querySelector('.ask-question-compact-answer')).toBeNull();
  });

  it('forwards event.eventId alongside empty toolUseId when submitting an inline ask answer from ChatView', () => {
    const onAskAnswer = vi.fn(() => true);
    const events = [
      {
        eventId: 'evt-cv-empty-1',
        type: 'ask.question',
        ts: 1_700_000_040_000,
        epoch: 1,
        seq: 1,
        sessionId: 'deck_inline_cv',
        source: 'daemon',
        confidence: 'high',
        payload: {
          toolUseId: '',
          questions: [
            {
              header: 'Env',
              question: 'Pick inline target?',
              options: [{ label: 'Staging' }, { label: 'Prod' }],
            },
          ],
        },
      },
    ];

    const { container } = render(
      <ChatView
        events={events as any}
        loading={false}
        sessionId="deck_inline_cv"
        onAskAnswer={onAskAnswer}
      />,
    );

    const firstRadio = container.querySelector('.ask-question-timeline-card input[type="radio"]') as HTMLInputElement;
    expect(firstRadio).toBeTruthy();
    fireEvent.click(firstRadio);
    const submitBtn = container.querySelector('.ask-question-timeline-card button.ask-btn-submit') as HTMLButtonElement;
    expect(submitBtn).toBeTruthy();
    fireEvent.click(submitBtn);

    expect(onAskAnswer).toHaveBeenCalledTimes(1);
    expect(onAskAnswer).toHaveBeenCalledWith('', '[Env] Staging', 'evt-cv-empty-1');
  });

  it('coalesces rapid visualViewport resize frames via requestAnimationFrame and skips synchronous focusin scrollHeight read when auto-following', async () => {
    const events = [
      { eventId: 'vv-1', type: 'user.message', ts: 1_700_000_050_000, payload: { text: 'first' } },
      { eventId: 'vv-2', type: 'assistant.text', ts: 1_700_000_050_001, payload: { text: 'second' } },
    ];
    let scrollHeightReads = 0;
    let scrollHeightValue = 900;
    const { container } = render(
      <ChatView
        events={events as any}
        loading={false}
        sessionId="deck_vv_raf"
      />,
    );
    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;
    let scrollTopValue = 400;
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value) => { scrollTopValue = value; },
    });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 300 });
    Object.defineProperty(scrollEl, 'scrollHeight', {
      configurable: true,
      get: () => {
        scrollHeightReads += 1;
        return scrollHeightValue;
      },
    });
    await waitFor(() => expect(scrollTopValue).toBe(900));

    // While auto-following bottom, focusin must not force a synchronous scrollHeight layout read.
    const readsAtBottom = scrollHeightReads;
    document.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(scrollHeightReads).toBe(readsAtBottom);

    // Switch out of auto-follow to test reader-anchor restore on coalesced visualViewport resize frames.
    scrollTopValue = 200;
    fireEvent.wheel(scrollEl, { deltaY: -20 });
    scrollEl.dispatchEvent(new Event('scroll'));
    const readsBeforeFocus = scrollHeightReads;

    document.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    const readsAfterFocus = scrollHeightReads;
    expect(readsAfterFocus).toBeGreaterThan(readsBeforeFocus);

    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
    let nextId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextId++;
      rafQueue.push({ id, cb });
      return id;
    });
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    try {
      visualViewportMock.height = 700;
      emitVisualViewport('resize');
      visualViewportMock.height = 560;
      emitVisualViewport('resize');
      visualViewportMock.height = 460;
      emitVisualViewport('resize');

      // Multiple visualViewport resize events schedule only one animation frame before measurement.
      expect(rafQueue).toHaveLength(1);
      expect(scrollHeightReads).toBe(readsAfterFocus);

      rafQueue[0].cb(16);
      expect(scrollHeightReads).toBe(readsAfterFocus + 1);
      expect(scrollTopValue).toBe(200);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it('keeps short ChatView pinned to exact bottom across focusin, multi-step visualViewport resize/scroll, async clientHeight settle, and zero-to-overflow transition', async () => {
    const initialEvents = Array.from({ length: 4 }, (_, i) => ({
      eventId: `kb-short-${i}`,
      type: i % 2 === 0 ? 'user.message' : 'assistant.text',
      ts: 1000 + i,
      payload: { text: `short message ${i}` },
    })) as any;

    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);

    const { container } = render(
      <ChatView
        events={initialEvents}
        loading={false}
        sessionId="deck_kb_short_pin"
      />,
    );
    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;

    let clientHeightValue = 600;
    let scrollHeightValue = 500; // Starts below overflow (no scrollbar yet).
    let scrollTopValue = 0;

    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, get: () => clientHeightValue });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value: number) => {
        const maxTop = Math.max(0, scrollHeightValue - clientHeightValue);
        scrollTopValue = Math.max(0, Math.min(value, maxTop));
      },
    });

    try {
      // Initial mount with no overflow: stays at 0, scroll button hidden.
      await new Promise((r) => setTimeout(r, 40));
      expect(scrollTopValue).toBe(0);
      expect(container.querySelector('.chat-scroll-btn')).toBeNull();

      // Zero-overflow -> overflow on keyboard open after tapping textarea.
      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      visualViewportMock.height = 360;
      clientHeightValue = 320; // Now scrollHeight (500) > clientHeight (320) -> maxTop = 180.
      emitVisualViewport('resize');

      await waitFor(() => {
        expect(scrollTopValue).toBe(180);
      });
      expect(container.querySelector('.chat-scroll-btn')).toBeNull();

      // Grow content cleanly while pinned, then simulate multi-step keyboard + QuickType + async --vvh shrink.
      scrollHeightValue = 1200;
      scrollTopValue = 1200 - 320; // 880, pinned at bottom for clientHeight 320 (grow back to 600 first)
      clientHeightValue = 600;
      visualViewportMock.height = 800;
      emitVisualViewport('resize');
      await waitFor(() => {
        expect(scrollTopValue).toBe(600);
      });

      // Tap textarea again, then multi-step keyboard animation + visualViewport.scroll + async --vvh settle.
      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      visualViewportMock.height = 460;
      clientHeightValue = 420; // old scrollTop 600 is now 180px above new maxTop 780
      emitVisualViewport('resize');

      await waitFor(() => {
        expect(scrollTopValue).toBe(780);
      });

      // Late QuickType bar + visualViewport.scroll + async --vvh CSS shrink 120ms later.
      (visualViewportMock as { offsetTop?: number }).offsetTop = 44;
      emitVisualViewport('scroll');
      await new Promise((r) => setTimeout(r, 120));
      clientHeightValue = 370;
      // Trigger scroll clamp / layout change as browser does during height settle.
      scrollEl.dispatchEvent(new Event('scroll'));

      await waitFor(() => {
        expect(scrollTopValue).toBe(830); // 1200 - 370
      });
      expect(container.querySelector('.chat-scroll-btn')).toBeNull();
    } finally {
      visualViewportMock.height = 800;
      delete (visualViewportMock as { offsetTop?: number }).offsetTop;
      textarea.remove();
    }
  });

  it('preserves scrolled-up reader offset across multi-step keyboard shrink and stays disengaged on upward wheel after focusin', async () => {
    const initialEvents = Array.from({ length: 6 }, (_, i) => ({
      eventId: `kb-reader-${i}`,
      type: i % 2 === 0 ? 'user.message' : 'assistant.text',
      ts: 2000 + i,
      payload: { text: `reader message ${i}` },
    })) as any;

    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);

    const { container } = render(
      <ChatView
        events={initialEvents}
        loading={false}
        sessionId="deck_kb_reader_offset"
      />,
    );
    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;

    let clientHeightValue = 600;
    let scrollHeightValue = 1400;
    let scrollTopValue = 0;

    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, get: () => clientHeightValue });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value: number) => {
        const maxTop = Math.max(0, scrollHeightValue - clientHeightValue);
        scrollTopValue = Math.max(0, Math.min(value, maxTop));
      },
    });

    try {
      await waitFor(() => {
        expect(scrollTopValue).toBe(800);
      });

      // 1. Reader scrolls up first (offset from bottom = 1400 - 300 - 600 = 500), then focuses input.
      fireEvent.wheel(scrollEl, { deltaY: -120 });
      scrollTopValue = 300;
      scrollEl.dispatchEvent(new Event('scroll'));

      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      visualViewportMock.height = 500;
      clientHeightValue = 400;
      emitVisualViewport('resize');

      await waitFor(() => {
        // Must preserve 500px bottom offset: 1400 - 400 - 500 = 500 (never jump to bottom 1000).
        expect(scrollTopValue).toBe(500);
      });

      // Async second shrink (--vvh / candidate bar) keeps the same 500px bottom offset -> 1400 - 360 - 500 = 540.
      await new Promise((r) => setTimeout(r, 80));
      clientHeightValue = 360;
      await waitFor(() => {
        expect(scrollTopValue).toBe(540);
      });

      // Keyboard closes WITHOUT any manual scrollTop assignment -> expands back to 600 and restores exact 300!
      visualViewportMock.height = 800;
      emitVisualViewport('resize');
      await new Promise((r) => setTimeout(r, 80));
      clientHeightValue = 600; // async --vvh expand settle
      await waitFor(() => {
        expect(scrollTopValue).toBe(300);
      });
      expect(container.querySelector('.chat-scroll-btn')).not.toBeNull();

      // Explicit PageUp keyboard scroll during active keyboard settle window invalidates pending snapshot restoration.
      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      visualViewportMock.height = 500;
      clientHeightValue = 400;
      emitVisualViewport('resize');
      await waitFor(() => {
        expect(scrollTopValue).toBe(500);
      });
      fireEvent.keyDown(scrollEl, { key: 'PageUp' });
      scrollTopValue = 160;
      scrollEl.dispatchEvent(new Event('scroll'));
      // Even if keyboard then closes asynchronously, pending snapshot was invalidated by PageUp -> stays at 160!
      visualViewportMock.height = 800;
      clientHeightValue = 600;
      emitVisualViewport('resize');
      await new Promise((r) => setTimeout(r, 290));
      expect(scrollTopValue).toBe(160);

      // 2. Re-engage bottom, focus input, shrink keyboard, then immediately wheel UP -> must disengage and NOT snap back.
      scrollTopValue = 800;
      scrollEl.dispatchEvent(new Event('scroll'));
      await waitFor(() => {
        expect(scrollTopValue).toBe(800);
      });

      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      visualViewportMock.height = 500;
      clientHeightValue = 420;
      emitVisualViewport('resize');

      // User scrolls up immediately during keyboard transition (even in the same millisecond!).
      fireEvent.wheel(scrollEl, { deltaY: -100 });
      scrollTopValue = 220;
      scrollEl.dispatchEvent(new Event('scroll'));

      // Wait past the 240ms settle timer + extra tick -> must stay near user's scrolled position, never snap to 980.
      await new Promise((r) => setTimeout(r, 290));
      expect(scrollTopValue).toBe(220);

      // 3. Touch upward-intent drag during active focus + keyboard shrink disengages immediately and never snaps back.
      visualViewportMock.height = 800;
      clientHeightValue = 600;
      emitVisualViewport('resize');
      scrollTopValue = 800;
      scrollEl.dispatchEvent(new Event('scroll'));
      await waitFor(() => {
        expect(scrollTopValue).toBe(800);
      });

      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      visualViewportMock.height = 480;
      clientHeightValue = 400;
      emitVisualViewport('resize');

      fireEvent.touchStart(scrollEl, { touches: [{ clientY: 200 }] });
      fireEvent.touchMove(scrollEl, { touches: [{ clientY: 260 }] }); // dragging finger down = scrolling up
      scrollTopValue = 240;
      scrollEl.dispatchEvent(new Event('scroll'));
      fireEvent.touchEnd(scrollEl, { touches: [] });

      await new Promise((r) => setTimeout(r, 290));
      expect(scrollTopValue).toBe(240);
    } finally {
      visualViewportMock.height = 800;
      textarea.remove();
    }
  });

  it('ignores offsetTop-only visualViewport.scroll jitter during active touch upward drag when keyboard is open', async () => {
    const initialEvents = Array.from({ length: 6 }, (_, i) => ({
      eventId: `kb-touch-jitter-${i}`,
      type: i % 2 === 0 ? 'user.message' : 'assistant.text',
      ts: 2500 + i,
      payload: { text: `jitter message ${i}` },
    })) as any;

    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);

    const { container } = render(
      <ChatView
        events={initialEvents}
        loading={false}
        sessionId="deck_kb_touch_jitter"
      />,
    );
    const scrollEl = container.querySelector('.chat-view') as HTMLDivElement;

    let clientHeightValue = 600;
    let scrollHeightValue = 1400;
    let scrollTopValue = 800;

    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, get: () => clientHeightValue });
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (v: number) => { scrollTopValue = v; },
    });

    try {
      await waitFor(() => {
        expect(scrollTopValue).toBe(800);
      });

      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      visualViewportMock.height = 480;
      clientHeightValue = 400;
      emitVisualViewport('resize');
      await new Promise((r) => setTimeout(r, 40));

      fireEvent.touchStart(scrollEl, { touches: [{ clientY: 200 }] });
      fireEvent.touchMove(scrollEl, { touches: [{ clientY: 270 }] });
      scrollTopValue = 260;
      scrollEl.dispatchEvent(new Event('scroll'));

      // Simulated outer WKWebView / visualViewport offsetTop jitter mid-drag at unchanged vv.height
      (visualViewportMock as { offsetTop?: number }).offsetTop = 12;
      emitVisualViewport('scroll');
      (visualViewportMock as { offsetTop?: number }).offsetTop = 36;
      emitVisualViewport('scroll');
      await new Promise((r) => setTimeout(r, 40));

      fireEvent.touchEnd(scrollEl, { touches: [] });
      await new Promise((r) => setTimeout(r, 290));

      expect(scrollTopValue).toBe(260);
    } finally {
      visualViewportMock.height = 800;
      delete (visualViewportMock as { offsetTop?: number }).offsetTop;
      textarea.remove();
    }
  });

  it('skips visualViewport/focusin listeners in preview mode and cleans up settle timers on unmount', async () => {
    const initialEvents = [
      {
        eventId: 'kb-preview-1',
        type: 'assistant.text',
        ts: 3000,
        payload: { text: 'preview item' },
      },
    ] as any;

    const addDocSpy = vi.spyOn(document, 'addEventListener');
    const remDocSpy = vi.spyOn(document, 'removeEventListener');
    try {
      const previewRender = render(
        <ChatView
          events={initialEvents}
          loading={false}
          sessionId="deck_kb_preview"
          preview={true}
        />,
      );
      expect(addDocSpy.mock.calls.some(([type]) => type === 'focusin')).toBe(false);
      previewRender.unmount();

      addDocSpy.mockClear();
      remDocSpy.mockClear();
      const normalRender = render(
        <ChatView
          events={initialEvents}
          loading={false}
          sessionId="deck_kb_unmount"
        />,
      );
      expect(addDocSpy.mock.calls.some(([type]) => type === 'focusin')).toBe(true);

      document.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      visualViewportMock.height = 480;
      emitVisualViewport('resize');
      normalRender.unmount();

      expect(remDocSpy.mock.calls.some(([type]) => type === 'focusin')).toBe(true);
      await new Promise((r) => setTimeout(r, 280));
    } finally {
      visualViewportMock.height = 800;
      addDocSpy.mockRestore();
      remDocSpy.mockRestore();
    }
  });

  it('keeps tagged image attachments rendered as ChatLocalImagePreview using cached local preview first and falling back to fsReadFile on retry', async () => {
    const { rememberAttachmentPreview, forgetAttachmentPreview } = await import('../../src/attachment-preview-cache.js');
    const daemonPath = '/Users/dev/.imcodes/uploads/1a122e1e/shot.png';
    const origCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const origRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: vi.fn(() => 'blob:local-shot') });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() });
    const fsReadFile = vi.fn().mockReturnValue('req-preview-1');
    let onMessageCb: ((msg: unknown) => void) | null = null;
    const ws = {
      fsReadFile,
      onMessage: vi.fn((cb: (msg: unknown) => void) => {
        onMessageCb = cb;
        return () => {
          if (onMessageCb === cb) onMessageCb = null;
        };
      }),
    };

    try {
      rememberAttachmentPreview(daemonPath, new File(['png'], 'shot.png', { type: 'image/png' }), {
        serverId: 'srv-img',
        sessionName: 'deck_img_test',
      });

      const { container } = render(
        <ChatView
          events={[
            {
              eventId: 'u-img-att',
              type: 'user.message',
              ts: 10_000,
              payload: {
                text: `#1:(${daemonPath}) 检查一下`,
                attachments: [
                  {
                    id: 'att-img-1',
                    originalName: 'shot.png',
                    mime: 'image/png',
                    size: 1234,
                    daemonPath,
                  },
                ],
              },
            },
          ] as any}
          loading={false}
          serverId="srv-img"
          sessionId="deck_img_test"
          ws={ws as any}
        />,
      );

      // Must NOT strip #1:(daemonPath) into a text-only .chat-user-attachments badge;
      // ChatLocalImagePreview should render immediately from the cached blob URL without fsReadFile.
      expect(container.querySelector('.chat-user-attachments')).toBeNull();
      await waitFor(() => expect(container.querySelector('.chat-local-image-preview-img')).not.toBeNull());
      const img = container.querySelector('.chat-local-image-preview-img') as HTMLImageElement;
      expect(img.getAttribute('src')).toBe('blob:local-shot');
      expect(fsReadFile).not.toHaveBeenCalled();

      // If the cached blob URL fails and user retries, it forgets the local URL and reads via fsReadFile.
      fireEvent.error(img);
      await waitFor(() => expect(container.querySelector('.chat-local-image-preview-retry-btn')).not.toBeNull());
      fireEvent.click(container.querySelector('.chat-local-image-preview-retry-btn') as HTMLButtonElement);
      await waitFor(() => expect(fsReadFile).toHaveBeenCalledTimes(1));
      onMessageCb?.({
        type: 'fs.read_response',
        requestId: 'req-preview-1',
        status: 'ok',
        encoding: 'base64',
        mimeType: 'image/png',
        content: 'AAAA',
      });
      await waitFor(() => expect(container.querySelector('.chat-local-image-preview-img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA'));
    } finally {
      forgetAttachmentPreview(daemonPath, undefined, {
        serverId: 'srv-img',
        sessionName: 'deck_img_test',
      });
      if (origCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', origCreateObjectURL);
      else delete (URL as unknown as Record<string, unknown>).createObjectURL;
      if (origRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', origRevokeObjectURL);
      else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
    }
  });

  it('renders alias chip with copy button and no quote button in read-only preview tool rows containing only ;;(alias)', () => {
    const events = [
      {
        eventId: 'preview-alias-tool-1',
        sessionId: 'deck_preview_alias',
        ts: 1,
        seq: 1,
        epoch: 1,
        source: 'daemon',
        confidence: 'authoritative',
        type: 'tool.result',
        payload: { output: ';;(prod_key)' },
      },
    ];
    const { container } = render(
      <ChatView
        events={events as any}
        loading={false}
        sessionId="deck_preview_alias"
        preview
      />,
    );
    const chip = container.querySelector('.chat-alias-ref-chip');
    expect(chip).not.toBeNull();
    expect(chip?.getAttribute('data-copy-text')).toBe(';;(prod_key)');
    expect(container.querySelector('[data-testid="chat-alias-ref-copy-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-alias-ref-quote-btn"]')).toBeNull();
  });
});
