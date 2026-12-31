/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_TICKET_PATH,
  GLOBAL_TASK_WS_PATH,
  type GlobalTaskServerFrame,
} from '@shared/global-task-mode.js';
import { configure as configureApi, configureApiKey, clearApiKey } from '../../src/api.js';
import {
  clearGlobalTaskModeSessionState,
  globalTaskModeStore,
  GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY,
  GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY,
} from '../../src/global-task-mode-store.js';
import { resetNativeProTaskSummaryCacheForTesting } from '../../src/pro-extension.js';
import en from '../../src/i18n/locales/en.json';
import es from '../../src/i18n/locales/es.json';
import ja from '../../src/i18n/locales/ja.json';
import ko from '../../src/i18n/locales/ko.json';
import ru from '../../src/i18n/locales/ru.json';
import zhCN from '../../src/i18n/locales/zh-CN.json';
import zhTW from '../../src/i18n/locales/zh-TW.json';
import { readStylesheetWithImports } from '../helpers/read-css.js';

function extractMediaBlockContaining(css: string, mediaQuery: string, selectorHint: string): string {
  let searchFrom = 0;
  while (searchFrom < css.length) {
    const start = css.indexOf(mediaQuery, searchFrom);
    if (start === -1) break;
    const openBrace = css.indexOf('{', start);
    if (openBrace === -1) break;
    let depth = 0;
    let end = openBrace;
    for (; end < css.length; end += 1) {
      if (css[end] === '{') depth += 1;
      else if (css[end] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const block = css.slice(start, end + 1);
    if (block.includes(selectorHint)) return block;
    searchFrom = end + 1;
  }
  throw new Error(`Could not find ${mediaQuery} block containing ${selectorHint}`);
}
const voiceOverlayMock = vi.hoisted(() => ({
  renders: [] as Array<{ open: boolean; autoStartListening?: boolean; sessionLabel?: string; initialText?: string }>,
  lastOnSend: null as ((text: string) => 'accepted' | 'pending' | 'rejected') | null,
  lastOnClose: null as (() => void) | null,
}));

const i18nMock = vi.hoisted(() => ({
  language: 'en-US',
}));

vi.mock('../../src/components/VoiceOverlay.js', () => ({
  VoiceOverlay: (props: {
    open: boolean;
    autoStartListening?: boolean;
    sessionLabel?: string;
    initialText?: string;
    onSend: (text: string) => 'accepted' | 'pending' | 'rejected';
    onClose: () => void;
  }) => {
    voiceOverlayMock.renders.push({
      open: props.open,
      autoStartListening: props.autoStartListening,
      sessionLabel: props.sessionLabel,
      initialText: props.initialText,
    });
    voiceOverlayMock.lastOnSend = props.onSend;
    voiceOverlayMock.lastOnClose = props.onClose;
    if (!props.open) return null;
    return (
      <div
        data-testid="mock-voice-overlay"
        data-auto-start={String(Boolean(props.autoStartListening))}
        data-session-label={props.sessionLabel ?? ''}
        data-initial-text={props.initialText ?? ''}
      >
        <button
          type="button"
          data-testid="mock-voice-send-btn"
          onClick={() => {
            const res = props.onSend('Voice command payload');
            if (res === 'accepted') props.onClose();
          }}
        >
          Send Voice
        </button>
      </div>
    );
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: string | Record<string, unknown>) => {
      const lookup = (obj: Record<string, unknown>, path: string): string | undefined => {
        let cur: unknown = obj;
        for (const part of path.split('.')) {
          if (!cur || typeof cur !== 'object') return undefined;
          cur = (cur as Record<string, unknown>)[part];
        }
        return typeof cur === 'string' ? cur : undefined;
      };
      const dict = i18nMock.language.startsWith('zh') ? (zhCN as unknown as Record<string, unknown>) : (en as unknown as Record<string, unknown>);
      let text = lookup(dict, key) ?? (typeof opts === 'string' ? opts : undefined) ?? (typeof opts === 'object' && opts && typeof opts.defaultValue === 'string' ? opts.defaultValue : key);
      if (opts && typeof opts === 'object') {
        for (const [k, v] of Object.entries(opts)) {
          text = text.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v));
        }
      }
      return text;
    },
    i18n: {
      get language() { return i18nMock.language; },
      get resolvedLanguage() { return i18nMock.language; },
    },
  }),
}));

// Preact binds lowercase pointer events only when `onpointer*` properties exist on HTMLElement.prototype.
const pointerPropNames = ['onpointerdown', 'onpointermove', 'onpointerup', 'onpointercancel'] as const;
const originalPointerDescriptors = Object.fromEntries(
  pointerPropNames.map((name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)]),
) as Record<(typeof pointerPropNames)[number], PropertyDescriptor | undefined>;
for (const name of pointerPropNames) {
  Object.defineProperty(HTMLElement.prototype, name, {
    configurable: true,
    writable: true,
    value: null,
  });
}

function dispatchPointer(
  target: EventTarget,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: MouseEventInit & { pointerId?: number; pointerType?: string } = {},
) {
  const evt = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }) as MouseEvent & {
    pointerId: number;
    pointerType: string;
  };
  Object.defineProperty(evt, 'pointerId', { configurable: true, value: init.pointerId ?? 1 });
  Object.defineProperty(evt, 'pointerType', { configurable: true, value: init.pointerType ?? 'touch' });
  fireEvent(target, evt);
}

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  private listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.emit('close', { code: 1000 });
  }

  simulateOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.emit('open', {});
  }

  simulateMessage(frame: GlobalTaskServerFrame): void {
    this.emit('message', { data: JSON.stringify(frame) });
  }

  private emit(type: string, ev: unknown): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }
}

class MockUtterance {
  text: string;
  lang = '';
  rate = 1;
  onend: (() => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

describe('GlobalTaskModeView', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  let spokenUtterances: MockUtterance[];
  let cancelSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
    MockWebSocket.instances = [];
    voiceOverlayMock.renders = [];
    voiceOverlayMock.lastOnSend = null;
    voiceOverlayMock.lastOnClose = null;
    i18nMock.language = 'en-US';
    spokenUtterances = [];
    cancelSpy = vi.fn();

    configureApi('http://localhost:3000');
    configureApiKey('test-key');

    fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(GLOBAL_TASK_TICKET_PATH)) {
        return new Response(JSON.stringify({ ticket: 'gt-ticket' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/session/send')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/task-pairs/') && url.endsWith('/close')) {
        return new Response(JSON.stringify({ ok: true, taskId: 'tsk-1', status: 'cancelled', updatedAt: Date.now(), endedAt: Date.now() }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance);
    vi.stubGlobal('speechSynthesis', {
      speak: vi.fn((u: MockUtterance) => {
        spokenUtterances.push(u);
      }),
      cancel: cancelSpy,
    });
  });

  afterEach(async () => {
    cleanup();
    clearGlobalTaskModeSessionState();
    const tts = await import('../../src/tts.js');
    await tts.__resetTtsForTests();
    clearApiKey();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.clear();
  });

  afterAll(() => {
    for (const name of pointerPropNames) {
      const orig = originalPointerDescriptors[name];
      if (orig) {
        Object.defineProperty(HTMLElement.prototype, name, orig);
      } else {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
      }
    }
  });

  async function mountWithSnapshot() {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const onExit = vi.fn();
    const onJumpToSession = vi.fn();
    render(<GlobalTaskModeView onExit={onExit} onJumpToSession={onJumpToSession} />);
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    expect(ws.url).toContain(GLOBAL_TASK_WS_PATH);

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: 10_000,
        servers: [
          { id: 'srv-1', name: 'M3-Mac', online: true },
          { id: 'srv-2', name: 'Linux-GPU', online: true },
        ],
        brains: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            sessionName: 'deck_imcodes_brain',
            projectName: 'imcodes',
            label: 'IM Brain',
            state: 'idle',
            agentType: 'claude-code',
          },
          {
            serverId: 'srv-2',
            serverName: 'Linux-GPU',
            serverOnline: true,
            sessionName: 'deck_gpu_brain',
            projectName: 'trainer',
            label: 'GPU Brain',
            state: 'running',
            agentType: 'codex-sdk',
          },
        ],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 'tsk_pair_1',
            title: 'Build Global View',
            status: 'in_audit',
            flags: [],
            round: 2,
            checklist: { total: 5, implemented: 4, audited: 2 },
            executorLabel: 'Worker 1',
            auditorLabel: 'Auditor 1',
            liveSummary: 'Running unit tests',
            createdAt: 100,
            updatedAt: 500,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-2',
            serverName: 'Linux-GPU',
            serverOnline: true,
            projectName: 'trainer',
            brainSession: 'deck_gpu_brain',
            brainLabel: 'GPU Brain',
            taskId: 'tsk_no_checklist',
            title: 'Check GPU cluster',
            status: 'awaiting_brain_decision',
            flags: ['needs_input'],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: 90,
            updatedAt: 400,
            isTerminal: false,
            needsAttention: true,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 'tsk_done_1',
            title: 'Ship WS backend',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 3, implemented: 3, audited: 3 },
            createdAt: Date.now() - 120_000,
            updatedAt: Date.now() - 60_000,
            isTerminal: true,
            needsAttention: false,
          },
        ],
      });
    });

    return { ws, onExit, onJumpToSession };
  }

  it('renders both implementation and audit progress simultaneously, hides 0/0 bars, supports filtering & server muting, and collapses finished tasks', async () => {
    const { ws, onJumpToSession } = await mountWithSnapshot();

    // Both Impl & Audit progress are rendered simultaneously on Pair cards
    expect(screen.getByTestId('task-mode-impl-progress-tsk_pair_1').textContent).toContain('Impl 4/5');
    expect(screen.getByTestId('task-mode-audit-progress-tsk_pair_1').textContent).toContain('Audit 2/5');
    expect(screen.queryByTestId('task-mode-progress-tsk_no_checklist')).toBeNull();

    // Expand card details & jump to original session with task context
    fireEvent.click(screen.getByTestId('task-mode-card-tsk_pair_1'));
    expect(screen.getByTestId('task-mode-details-tsk_pair_1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('task-mode-jump-tsk_pair_1'));
    expect(onJumpToSession).toHaveBeenCalledWith('srv-1', 'deck_imcodes_brain', {
      taskId: 'tsk_pair_1',
      title: 'Build Global View',
      status: 'in_audit',
    });

    // Context menu Open session also passes task context
    fireEvent.contextMenu(screen.getByTestId('task-mode-card-tsk_pair_1'), { clientX: 80, clientY: 90 });
    fireEvent.click(screen.getByTestId('task-mode-ctx-open-tsk_pair_1'));
    expect(onJumpToSession).toHaveBeenLastCalledWith('srv-1', 'deck_imcodes_brain', {
      taskId: 'tsk_pair_1',
      title: 'Build Global View',
      status: 'in_audit',
    });

    // Status filter: Attention shows only tsk_no_checklist
    fireEvent.click(screen.getByTestId('task-mode-filter-attention'));
    expect(screen.getByTestId('task-mode-card-tsk_no_checklist')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-card-tsk_pair_1')).toBeNull();

    fireEvent.click(screen.getByTestId('task-mode-filter-all'));
    expect(screen.getByTestId('task-mode-card-tsk_pair_1')).toBeTruthy();

    // Collapsible recent finished
    expect(screen.getByTestId('task-mode-card-tsk_done_1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('task-mode-finished-toggle'));
    expect(screen.queryByTestId('task-mode-card-tsk_done_1')).toBeNull();
    fireEvent.click(screen.getByTestId('task-mode-finished-toggle'));
    expect(screen.getByTestId('task-mode-card-tsk_done_1')).toBeTruthy();

    // Mute srv-2 from Server Filter dropdown -> removes card & sends set_filter to WS
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-2'));
    await waitFor(() => expect(screen.queryByTestId('task-mode-card-tsk_no_checklist')).toBeNull());
    expect(ws.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: GLOBAL_TASK_MODE_MSG.SET_FILTER,
      mutedServerIds: ['srv-2'],
    });
  });

  it('supports pinning Brains, quick dispatch modal, tap reply composer with task title, and long-press VoiceOverlay reuse without scroll misfires', async () => {
    await mountWithSnapshot();

    // Unpinned snapshot sessions do NOT appear in quickbar by default; quickbar stays compact with + button
    expect(screen.getByTestId('task-mode-quickbar')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-quickbar-list')).toBeNull();
    expect(screen.queryByTestId('task-mode-brain-pill-srv-1-deck_imcodes_brain')).toBeNull();

    // Open + Add / Dispatch modal: manually lists unpinned servers/brains and lets user pin IM Brain into quickbar
    fireEvent.click(screen.getByTestId('task-mode-add-brain-btn'));
    const pinToggle = screen.getByTestId('task-mode-add-pin-toggle');
    fireEvent.click(pinToggle);
    const pinBtn = screen.getByTestId('task-mode-brain-pin-srv-1-deck_imcodes_brain');
    expect(pinBtn.getAttribute('aria-pressed')).toBe('true');

    // + Add / Dispatch modal sends raw instruction (no task title prefix)
    fireEvent.input(screen.getByTestId('task-mode-add-input'), { target: { value: 'Start audit cleanup' } });
    fireEvent.click(screen.getByTestId('task-mode-add-submit-btn'));

    await waitFor(() => {
      const sendCall = fetchSpy.mock.calls.find((c) => String(c[0]).includes('/api/server/srv-1/session/send'));
      expect(sendCall).toBeDefined();
      const body = JSON.parse(String((sendCall![1] as RequestInit).body));
      expect(body.sessionName).toBe('deck_imcodes_brain');
      expect(body.text).toBe('Start audit cleanup');
      expect(body.deliveryMode).toBe('append');
      expect(screen.queryByTestId('task-mode-add-modal')).toBeNull();
    });

    // Tap card Reply button -> opens compact composer and sends with task title prefix
    fireEvent.click(screen.getByTestId('task-mode-reply-tsk_pair_1'));
    const composer = screen.getByTestId('task-mode-composer');
    expect(composer.textContent).toContain('Build Global View');
    fireEvent.input(screen.getByTestId('task-mode-composer-input'), { target: { value: 'Check failing spec' } });
    fireEvent.click(screen.getByTestId('task-mode-composer-send-btn'));

    await waitFor(() => {
      const sendCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/api/server/srv-1/session/send'));
      const lastBody = JSON.parse(String((sendCalls.at(-1)![1] as RequestInit).body));
      expect(lastBody.text).toBe('[Regarding task "Build Global View"]\nCheck failing spec');
      expect(lastBody.deliveryMode).toBe('append');
      expect(screen.queryByTestId('task-mode-composer')).toBeNull();
    });

    // Mobile scroll (>12px movement) during press cancels long press and tap
    const replyBtn = screen.getByTestId('task-mode-reply-tsk_pair_1');
    dispatchPointer(replyBtn, 'pointerdown', { clientX: 100, clientY: 100, pointerId: 2 });
    dispatchPointer(replyBtn, 'pointermove', { clientX: 100, clientY: 124, pointerId: 2 });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    dispatchPointer(replyBtn, 'pointerup', { clientX: 100, clientY: 124, pointerId: 2 });
    fireEvent.click(replyBtn);
    expect(screen.queryByTestId('mock-voice-overlay')).toBeNull();
    expect(screen.queryByTestId('task-mode-composer')).toBeNull();

    // True long press (>=260ms, no movement) opens reused VoiceOverlay with autoStartListening & sends task-prefixed message
    dispatchPointer(replyBtn, 'pointerdown', { clientX: 100, clientY: 100, pointerId: 3 });
    await act(async () => {
      vi.advanceTimersByTime(280);
    });
    const voiceEl = screen.getByTestId('mock-voice-overlay');
    expect(voiceEl.getAttribute('data-auto-start')).toBe('true');
    expect(voiceEl.getAttribute('data-session-label')).toContain('M3-Mac');
    expect(voiceEl.getAttribute('data-session-label')).toContain('Build Global View');
    fireEvent.click(screen.getByTestId('mock-voice-send-btn'));
    await waitFor(() => {
      const sendCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/api/server/srv-1/session/send'));
      const lastBody = JSON.parse(String((sendCalls.at(-1)![1] as RequestInit).body));
      expect(lastBody.text).toBe('[Regarding task "Build Global View"]\nVoice command payload');
    });

    // Quick-dispatch Brain pill tap -> raw instruction without task prefix; voice switch keeps draft
    const brainPill = screen.getByTestId('task-mode-brain-pill-srv-1-deck_imcodes_brain');
    fireEvent.click(brainPill);
    fireEvent.input(screen.getByTestId('task-mode-composer-input'), { target: { value: 'Draft text' } });
    fireEvent.click(screen.getByTestId('task-mode-composer-voice-btn'));
    const switchedVoice = screen.getByTestId('mock-voice-overlay');
    expect(switchedVoice.getAttribute('data-initial-text')).toBe('Draft text');
    fireEvent.click(screen.getByTestId('mock-voice-send-btn'));
    await waitFor(() => {
      const sendCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/api/server/srv-1/session/send'));
      const lastBody = JSON.parse(String((sendCalls.at(-1)![1] as RequestInit).body));
      expect(lastBody.text).toBe('Voice command payload');
    });
  });

  it('triggers medium haptic once on task card long-press and skips scroll move-cancel or early release', async () => {
    const vibrate = vi.fn(() => true);
    const originalVibrateDesc = Object.getOwnPropertyDescriptor(navigator, 'vibrate');
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });

    try {
      await mountWithSnapshot();
      const replyBtn = screen.getByTestId('task-mode-reply-tsk_pair_1');

      // Early release before 260ms: no haptic
      dispatchPointer(replyBtn, 'pointerdown', { clientX: 100, clientY: 100, pointerId: 10 });
      await act(async () => { vi.advanceTimersByTime(120); });
      dispatchPointer(replyBtn, 'pointerup', { clientX: 100, clientY: 100, pointerId: 10 });
      await act(async () => { vi.advanceTimersByTime(200); });
      expect(vibrate).not.toHaveBeenCalled();

      // Scroll movement (>12px) cancels long-press: no haptic
      dispatchPointer(replyBtn, 'pointerdown', { clientX: 100, clientY: 100, pointerId: 11 });
      dispatchPointer(replyBtn, 'pointermove', { clientX: 100, clientY: 124, pointerId: 11 });
      await act(async () => { vi.advanceTimersByTime(300); });
      dispatchPointer(replyBtn, 'pointerup', { clientX: 100, clientY: 124, pointerId: 11 });
      expect(vibrate).not.toHaveBeenCalled();

      // Valid long-press >= 260ms -> medium (20ms) once; pointerup does not repeat
      dispatchPointer(replyBtn, 'pointerdown', { clientX: 100, clientY: 100, pointerId: 12 });
      await act(async () => { vi.advanceTimersByTime(280); });
      expect(screen.getByTestId('mock-voice-overlay')).toBeTruthy();
      expect(vibrate).toHaveBeenCalledTimes(1);
      expect(vibrate).toHaveBeenCalledWith(20);
      dispatchPointer(replyBtn, 'pointerup', { clientX: 100, clientY: 100, pointerId: 12 });
      expect(vibrate).toHaveBeenCalledTimes(1);
    } finally {
      if (originalVibrateDesc) Object.defineProperty(navigator, 'vibrate', originalVibrateDesc);
      else delete (navigator as unknown as Record<string, unknown>).vibrate;
    }
  });

  it('auto-reads new Brain text & status transitions in order, deduplicates, ignores muted servers & historical snapshots, and stops task-mode TTS on exit without clearing global preference', async () => {
    const { setTtsAutoReadEnabled, getTtsAutoReadEnabled } = await import('../../src/tts.js');
    setTtsAutoReadEnabled(true);

    const { ws } = await mountWithSnapshot();

    // Initial snapshot must NEVER trigger TTS playback
    expect(spokenUtterances).toHaveLength(0);

    // Open & verify reused TtsQuickSettingsPopover
    fireEvent.click(screen.getByTestId('task-mode-tts-settings-btn'));
    expect(screen.getByTestId('chat-tts-settings-popover')).toBeTruthy();

    // Mute srv-2 first
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-2'));

    // New Brain text from unmuted srv-1 -> rendered + queued TTS with server prefix; duplicate eventId ignored
    const liveTs = Date.now();
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_imcodes_brain',
          projectName: 'imcodes',
          eventId: 'evt-brain-1',
          text: 'Build Global View: All unit tests passed.',
          ts: liveTs,
        },
      });
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_imcodes_brain',
          projectName: 'imcodes',
          eventId: 'evt-brain-1',
          text: 'Build Global View: All unit tests passed.',
          ts: liveTs,
        },
      });
      // Muted server Brain text must not speak
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-2',
          serverName: 'Linux-GPU',
          sessionName: 'deck_gpu_brain',
          projectName: 'trainer',
          eventId: 'evt-muted-1',
          text: 'Should stay silent.',
          ts: liveTs + 100,
        },
      });
    });

    expect(screen.getByTestId('task-mode-brain-preview-tsk_pair_1').textContent).toContain('All unit tests passed.');
    expect(spokenUtterances).toHaveLength(1);
    expect(spokenUtterances[0]!.text).toContain('M3-Mac');
    expect(spokenUtterances[0]!.text).toContain('All unit tests passed.');

    // Finish first utterance, verify live UPSERT status announcement speaks
    await act(async () => {
      spokenUtterances[0]!.onend?.();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_imcodes_brain',
          brainLabel: 'IM Brain',
          taskId: 'tsk_pair_1',
          title: 'Build Global View',
          status: 'passed',
          flags: [],
          round: 2,
          checklist: { total: 5, implemented: 5, audited: 5 },
          createdAt: 100,
          updatedAt: liveTs + 200,
          isTerminal: false,
          needsAttention: false,
        },
      });
    });

    expect(spokenUtterances).toHaveLength(2);
    expect(spokenUtterances[1]!.text).toContain('Build Global View');

    // Voice capture suppression blocks new Brain auto-read playback without retry spin loops; releasing restores auto-read.
    const { setTtsVoiceCaptureActive } = await import('../../src/tts.js');
    await act(async () => { spokenUtterances[1]!.onend?.(); });
    setTtsVoiceCaptureActive(true);
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_imcodes_brain',
          projectName: 'imcodes',
          eventId: 'evt-brain-suppressed',
          text: 'Must stay silent during dictation.',
          ts: liveTs + 300,
        },
      });
    });
    expect(spokenUtterances).toHaveLength(2);
    setTtsVoiceCaptureActive(false);
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_imcodes_brain',
          projectName: 'imcodes',
          eventId: 'evt-brain-resumed',
          text: 'Build Global View: Resumed after voice stop.',
          ts: liveTs + 400,
        },
      });
    });
    expect(spokenUtterances).toHaveLength(3);
    expect(spokenUtterances[2]!.text).toContain('Resumed after voice stop.');

    // Manual speak button stops/reads on click
    fireEvent.click(screen.getByTestId('task-mode-speak-tsk_pair_1'));
    expect(spokenUtterances.length).toBeGreaterThanOrEqual(4);

    // Unmount leaves global ttsAutoRead enabled while stopping active task-mode playback
    cancelSpy.mockClear();
    cleanup();
    expect(cancelSpy).toHaveBeenCalled();
    expect(getTtsAutoReadEnabled()).toBe(true);
  });

  it('keeps taskMode i18n keys aligned across all 7 locales with no English fallback on titles', () => {
    const locales = { en, es, ja, ko, ru, 'zh-CN': zhCN, 'zh-TW': zhTW } as const;
    const expectedKeys = Object.keys(en.taskMode).sort();
    for (const [locale, messages] of Object.entries(locales)) {
      const keys = Object.keys(messages.taskMode).sort();
      expect(keys, locale).toEqual(expectedKeys);
      for (const k of expectedKeys) {
        expect((messages.taskMode as Record<string, string>)[k]?.trim().length, `${locale}.${k}`).toBeGreaterThan(0);
      }
      if (locale !== 'en') {
        expect(messages.taskMode.title, locale).not.toBe(en.taskMode.title);
      }
    }
  });

  it('lists only devices and device groups, including 28 devices and repeated conversations on one device', async () => {
    const servers = Array.from({ length: 28 }, (_, idx) => ({
      id: `srv-${idx + 1}`,
      name: idx === 0 ? '1d5c5b1f8ce8-very-long-server-name' : `Node-${idx + 1}`,
      online: idx % 2 === 0,
      ...(idx < 2 ? { groupId: 'grp-ops', groupName: 'Operations' } : {}),
    }));

    const { ws } = await mountWithSnapshot();

    const publishSnapshot = (ts: number) => act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts,
        servers,
        brains: [
          ...Array.from({ length: 16 }, (_, index) => ({
            serverId: servers[0]!.id,
            serverName: servers[0]!.name,
            serverOnline: true,
            sessionName: `deck_ops_${index}`,
            projectName: 'operations',
            label: 'Operations Task',
            state: 'idle',
            agentType: 'claude-code',
          })),
          {
            serverId: servers[0]!.id,
            serverName: servers[0]!.name,
            serverOnline: true,
            sessionName: 'deck_sub_ops_worker',
            projectName: 'operations',
            label: 'Operations Worker',
            state: 'idle',
            agentType: 'claude-code',
          },
          {
            serverId: servers[27]!.id,
            serverName: servers[27]!.name,
            serverOnline: true,
            sessionName: 'deck_other_brain',
            projectName: 'other',
            label: 'Other conversation',
            state: 'idle',
            agentType: 'claude-code',
          },
        ],
        tasks: [],
        mutedServerIds: [],
      });
    });
    await publishSnapshot(11_000);

    const filterBtn = screen.getByTestId('task-mode-server-filter-btn');
    expect(filterBtn.textContent).toContain('28/28');
    fireEvent.click(filterBtn);

    const menu = screen.getByTestId('task-mode-server-filter-menu');
    const list = screen.getByTestId('task-mode-server-filter-list');
    const scroll = menu.querySelector('.global-task-filter-scroll');
    expect(list.parentElement).toBe(scroll);
    expect(list.querySelectorAll('input[type="checkbox"]')).toHaveLength(28);
    const groups = screen.getByTestId('task-mode-group-filter-list');
    expect(scroll?.contains(groups)).toBe(true);
    expect(groups.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    expect(menu.querySelectorAll('input[type="checkbox"]')).toHaveLength(29);
    expect(screen.queryByTestId('task-mode-project-filter-list')).toBeNull();
    expect(screen.queryByTestId(/^task-mode-project-toggle-/)).toBeNull();
    expect(list.querySelector('.global-task-server-filter-name')?.getAttribute('title'))
      .toBe('1d5c5b1f8ce8-very-long-server-name (Operations)');

    const expand = screen.getByTestId('task-mode-server-expand-srv-1');
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(expand);
    expect(expand.getAttribute('aria-expanded')).toBe('true');
    const conversations = screen.getByTestId('task-mode-server-projects-srv-1');
    expect(conversations.parentElement).toBe(list);
    expect(conversations.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(16);
    expect(conversations.querySelectorAll('.global-task-server-filter-session-name')).toHaveLength(16);
    expect(conversations.textContent).toContain('(deck_ops_0)');
    expect(conversations.textContent).toContain('(deck_ops_15)');
    expect(conversations.textContent).not.toContain('Operations Worker');
    expect(screen.queryByTestId('task-mode-server-projects-srv-28')).toBeNull();
    expect(screen.queryByTestId('task-mode-project-toggle-srv-28-deck_other_brain')).toBeNull();

    fireEvent.click(expand);
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('task-mode-server-projects-srv-1')).toBeNull();

    // Clicking inside scrollable list does NOT trigger click-outside close
    fireEvent.pointerDown(list);
    expect(screen.queryByTestId('task-mode-server-filter-menu')).not.toBeNull();

    // Toggling the last server updates the active count and keeps the menu open.
    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-28'));
    expect(filterBtn.textContent).toContain('27/28');
    expect(screen.queryByTestId('task-mode-server-expand-srv-28')).toBeNull();
    expect(ws.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: GLOBAL_TASK_MODE_MSG.SET_FILTER,
      mutedServerIds: ['srv-28'],
    });
    expect(screen.queryByTestId('task-mode-server-filter-menu')).not.toBeNull();

    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-28'));
    await publishSnapshot(11_001);
    const lastServerExpand = screen.getByTestId('task-mode-server-expand-srv-28');
    expect(lastServerExpand.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(lastServerExpand);
    expect((screen.getByTestId('task-mode-project-toggle-srv-28-deck_other_brain') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(lastServerExpand);

    // Reopening starts with the conversation drawers collapsed again.
    fireEvent.click(expand);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('task-mode-server-filter-menu')).toBeNull();
    fireEvent.click(filterBtn);
    expect(screen.getByTestId('task-mode-server-expand-srv-1').getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('task-mode-server-projects-srv-1')).toBeNull();
    fireEvent.click(filterBtn);

    // Empty server list renders empty placeholder without list grid collapse
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: 12_000,
        servers: [],
        brains: [],
        tasks: [],
        mutedServerIds: [],
      });
    });
    fireEvent.click(filterBtn);
    expect(screen.getByTestId('task-mode-server-filter-menu').textContent).toContain('No servers');
    expect(screen.queryByTestId('task-mode-server-filter-list')).toBeNull();
    expect(screen.queryByTestId('task-mode-group-filter-list')).toBeNull();
  });

  it('reads saved conversation filters in the server drawer and saves an explicit recheck', async () => {
    const projectKey = 'srv-1\u0000deck_imcodes_brain';
    globalTaskModeStore.setMutedServerIds(['srv-2']);
    globalTaskModeStore.setMutedProjectKeys([projectKey]);
    expect(localStorage.getItem(GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY)).toBe(JSON.stringify([projectKey]));

    const { ws } = await mountWithSnapshot();
    expect(globalTaskModeStore.getState().mutedProjectKeys).toEqual([projectKey]);
    expect(screen.queryByTestId('task-mode-card-tsk_pair_1')).toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_no_checklist')).toBeNull();

    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    expect(screen.queryByTestId('task-mode-server-expand-srv-2')).toBeNull();
    fireEvent.click(screen.getByTestId('task-mode-server-expand-srv-1'));
    const checkbox = screen.getByTestId('task-mode-project-toggle-srv-1-deck_imcodes_brain') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(globalTaskModeStore.getState().mutedProjectKeys).toEqual([]);
    expect(localStorage.getItem(GLOBAL_TASK_MUTED_PROJECTS_STORAGE_KEY)).toBe('[]');
    expect(globalTaskModeStore.getState().mutedServerIds).toEqual(['srv-2']);
    expect(ws.sent.map((raw) => JSON.parse(raw))
      .filter((frame) => frame.type === GLOBAL_TASK_MODE_MSG.SET_FILTER).at(-1)).toEqual({
      type: GLOBAL_TASK_MODE_MSG.SET_FILTER,
      mutedServerIds: ['srv-2'],
      mutedProjectKeys: [],
    });
  });

  it('prevents body horizontal scroll, packs mobile topbar into 2 rows with dot-only sync indicator, and renders compact 2-row quick-dispatch grid with + button', async () => {
    const brains = Array.from({ length: 6 }, (_, idx) => ({
      serverId: `srv-${idx + 1}`,
      serverName: idx === 0 ? 'very-long-production-cluster-host-01' : `Server-${idx + 1}`,
      serverOnline: idx % 2 === 0,
      sessionName: `deck_brain_${idx + 1}`,
      label: `Brain-${idx + 1}`,
      projectName: `proj-${idx + 1}`,
      state: 'idle',
      agentType: 'claude-code',
    }));

    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
        pinnedSessionNames={new Set(brains.map((b) => b.sessionName))}
      />,
    );
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: 15_000,
        servers: brains.map((b) => ({ id: b.serverId, name: b.serverName, online: b.serverOnline })),
        brains,
        tasks: [],
        mutedServerIds: [],
      });
    });

    // Topbar sync badge exposes title & aria-label for dot-only mobile mode and separate label span
    const syncBadge = screen.getByTestId('task-mode-sync-badge');
    expect(syncBadge.getAttribute('aria-label')).toBeTruthy();
    expect(syncBadge.getAttribute('title')).toBeTruthy();
    expect(syncBadge.querySelector('.global-task-mode-sync-label')).not.toBeNull();

    // Quick-dispatch compact + button + 2-row pill grid with title/ellipsis
    const addBtn = screen.getByTestId('task-mode-add-brain-btn');
    expect(addBtn.textContent).toBe('+');
    expect(addBtn.getAttribute('aria-label')).toBeTruthy();
    const quickList = screen.getByTestId('task-mode-quickbar-list');
    expect(quickList.querySelectorAll('.global-task-brain-pill')).toHaveLength(6);
    const firstPillText = quickList.querySelector('.global-task-brain-pill-text');
    expect(firstPillText?.getAttribute('title')).toContain('very-long-production-cluster-host-01');

    // Pin button inside grid pill still stops propagation without opening composer
    fireEvent.click(screen.getByTestId('task-mode-brain-pin-srv-1-deck_brain_1'));
    expect(screen.queryByTestId('task-mode-composer')).toBeNull();
    expect(screen.getByTestId('task-mode-brain-pin-srv-1-deck_brain_1').getAttribute('aria-pressed')).toBe('true');

    // Verify CSS contracts for horizontal overflow prevention, 2-row mobile topbar, and 2-row quickbar grid
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const css = readStylesheetWithImports(resolve(process.cwd().endsWith('/web') ? process.cwd() : resolve(process.cwd(), 'web'), 'src/styles.css'));
    expect(css).toMatch(/\.global-task-mode-body\s*\{[^}]*overflow-x:\s*hidden;[^}]*overscroll-behavior-x:\s*none;/s);
    expect(css).toMatch(/\.global-task-card-title\s*\{[^}]*overflow-wrap:\s*anywhere;/s);
    expect(css).toMatch(/\.global-task-quickbar-list\s*\{[^}]*max-height:\s*58px;[^}]*overflow-y:\s*auto;[^}]*overflow-x:\s*hidden;/s);
    expect(css).toMatch(/\.global-task-brain-pill-text\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
    const mobileBlock = extractMediaBlockContaining(css, '@media (max-width: 720px)', '.global-task-mode-');
    expect(mobileBlock).toMatch(/\.global-task-mode-topbar-left\s*\{\s*display:\s*contents;/);
    expect(mobileBlock).toMatch(/\.global-task-mode-sync-label\s*\{\s*display:\s*none;/);
    expect(mobileBlock).toMatch(/\.global-task-mode-topbar-right\s*\{[^}]*flex-wrap:\s*nowrap;/s);
    expect(mobileBlock).toMatch(/\.global-task-quickbar-list\s*\{\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/);
  });

  it('orders quick-dispatch pills, server filter list, and add-modal server select by workspace pinned server + pinned session priorities', async () => {
    // Explicit all-servers filter so both pinned and unpinned servers participate in priority sorting.
    localStorage.setItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY, '[]');
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
        pinnedServerIds={new Set(['srv-pin'])}
        pinnedSessionNames={new Set(['sess_pin'])}
        serverOrder={['srv-pin', 'srv-plain-2', 'srv-plain-1']}
        tabOrder={['sess_pin', 'sess_plain']}
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: 20_000,
        servers: [
          { id: 'srv-plain-1', name: 'Plain-1', online: true },
          { id: 'srv-plain-2', name: 'Plain-2', online: true },
          { id: 'srv-pin', name: 'Pinned-Srv', online: false },
        ],
        brains: [
          {
            serverId: 'srv-plain-1',
            serverName: 'Plain-1',
            serverOnline: true,
            sessionName: 'sess_plain',
            projectName: 'p3',
            label: 'Tier3-Plain',
            state: 'idle',
            agentType: 'claude-code',
          },
          {
            serverId: 'srv-pin',
            serverName: 'Pinned-Srv',
            serverOnline: false,
            sessionName: 'sess_plain_on_pin',
            projectName: 'p2',
            label: 'Tier2-PinSrvOnly',
            state: 'idle',
            agentType: 'claude-code',
          },
          {
            serverId: 'srv-plain-2',
            serverName: 'Plain-2',
            serverOnline: true,
            sessionName: 'sess_pin',
            projectName: 'p1',
            label: 'Tier1-PinSessOnly',
            state: 'idle',
            agentType: 'claude-code',
          },
          {
            serverId: 'srv-pin',
            serverName: 'Pinned-Srv',
            serverOnline: false,
            sessionName: 'sess_pin',
            projectName: 'p0',
            label: 'Tier0-BothPinned',
            state: 'idle',
            agentType: 'claude-code',
          },
        ],
        tasks: [],
        mutedServerIds: [],
      });
    });

    const pills = Array.from(
      screen.getByTestId('task-mode-quickbar-list').querySelectorAll('.global-task-brain-pill'),
    ).map((el) => el.getAttribute('data-testid'));
    expect(pills).toEqual([
      'task-mode-brain-pill-srv-pin-sess_pin',
      'task-mode-brain-pill-srv-plain-2-sess_pin',
    ]);
    expect(screen.queryByTestId('task-mode-brain-pill-srv-pin-sess_plain_on_pin')).toBeNull();
    expect(screen.queryByTestId('task-mode-brain-pill-srv-plain-1-sess_plain')).toBeNull();

    // Server filter menu puts pinned server first, followed by unpinned servers in serverOrder
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    const filterOrder = Array.from(
      screen.getByTestId('task-mode-server-filter-list').querySelectorAll('input[type="checkbox"]'),
    ).map((el) => el.getAttribute('data-testid'));
    expect(filterOrder).toEqual([
      'task-mode-server-toggle-srv-pin',
      'task-mode-server-toggle-srv-plain-2',
      'task-mode-server-toggle-srv-plain-1',
    ]);

    // Add-modal server select also lists pinned server first and selects it by default, while allowing manual selection of unpinned servers/sessions
    fireEvent.click(screen.getByTestId('task-mode-add-brain-btn'));
    const selectEl = screen.getByTestId('task-mode-add-server-select') as HTMLSelectElement;
    expect(Array.from(selectEl.options).map((o) => o.value)).toEqual([
      'srv-pin',
      'srv-plain-2',
      'srv-plain-1',
    ]);
    expect(selectEl.value).toBe('srv-pin');
    const brainSelectEl = screen.getByTestId('task-mode-add-brain-select') as HTMLSelectElement;
    expect(Array.from(brainSelectEl.options).map((o) => o.value)).toEqual(['sess_plain_on_pin', 'sess_pin']);
    await act(async () => {
      selectEl.value = 'srv-plain-1';
      selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      const updatedBrainSelect = screen.getByTestId('task-mode-add-brain-select') as HTMLSelectElement;
      expect(Array.from(updatedBrainSelect.options).map((o) => o.value)).toEqual(['sess_plain']);
    });
  });

  it('suppresses TTS for stale tasks, pre-mount backfill, out-of-order frames, unmuted server reveals, and stale brain_text while keeping UI updates, manual speak, clock skew tolerance, and live announcements working', async () => {
    const { setTtsAutoReadEnabled } = await import('../../src/tts.js');
    const {
      GLOBAL_TASK_TTS_CLOCK_SKEW_MS,
      GLOBAL_TASK_TTS_MAX_AGE_MS,
      shouldAutoSpeakBrainText,
      shouldAutoSpeakTaskUpdate,
    } = await import('../../src/components/GlobalTaskModeView.js');
    setTtsAutoReadEnabled(true);

    const mountAt = Date.now();
    const { ws } = await mountWithSnapshot();
    expect(spokenUtterances).toHaveLength(0);

    // Pure boundary checks: 30s clock skew + future-skewed timestamps allowed; >2m or pre-mount rejected
    expect(shouldAutoSpeakBrainText({
      eventTs: mountAt - 20_000,
      now: mountAt,
      mountAt,
    })).toBe(true);
    expect(shouldAutoSpeakBrainText({
      eventTs: mountAt + 5_000,
      now: mountAt,
      mountAt,
    })).toBe(true);
    expect(shouldAutoSpeakBrainText({
      eventTs: mountAt - GLOBAL_TASK_TTS_CLOCK_SKEW_MS - 1_000,
      now: mountAt,
      mountAt,
    })).toBe(false);
    expect(shouldAutoSpeakBrainText({
      eventTs: mountAt - GLOBAL_TASK_TTS_MAX_AGE_MS - 1_000,
      now: mountAt,
      mountAt,
    })).toBe(false);

    expect(shouldAutoSpeakTaskUpdate({
      row: {
        serverId: 'srv-1',
        serverName: 'M3-Mac',
        serverOnline: true,
        projectName: 'imcodes',
        brainSession: 'deck_imcodes_brain',
        brainLabel: 'IM Brain',
        taskId: 'tsk_skew',
        title: 'Clock skew live task',
        status: 'working',
        flags: [],
        round: 1,
        checklist: { total: 0, implemented: 0, audited: 0 },
        createdAt: mountAt - 10_000,
        updatedAt: mountAt - 10_000,
        isTerminal: false,
        needsAttention: false,
      },
      prev: undefined,
      now: mountAt,
      mountAt,
    })).toBe(true);

    // Counterexample 1: !prev historical UPSERT (2 hours old) -> NO TTS, but card still renders in UI
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_imcodes_brain',
          brainLabel: 'IM Brain',
          taskId: 'tsk_old_hist',
          title: 'Old historical done task',
          status: 'done',
          flags: [],
          round: 1,
          checklist: { total: 2, implemented: 2, audited: 2 },
          createdAt: twoHoursAgo - 60_000,
          updatedAt: twoHoursAgo,
          isTerminal: true,
          needsAttention: false,
        },
      });
    });
    expect(screen.getByTestId('task-mode-card-tsk_old_hist')).toBeTruthy();
    expect(spokenUtterances).toHaveLength(0);

    // Counterexample 2: existing task transitioning status with stale updatedAt (10 minutes ago) -> NO TTS
    const tenMinAgo = Date.now() - 10 * 60 * 1000;
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_imcodes_brain',
          brainLabel: 'IM Brain',
          taskId: 'tsk_pair_1',
          title: 'Build Global View',
          status: 'done',
          flags: [],
          round: 2,
          checklist: { total: 5, implemented: 5, audited: 5 },
          createdAt: 100,
          updatedAt: tenMinAgo,
          isTerminal: true,
          needsAttention: false,
        },
      });
    });
    expect(spokenUtterances).toHaveLength(0);

    // Out-of-order stale frame whose updatedAt < prev.updatedAt MUST NOT speak even if within 2m
    const nowLive = Date.now();
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_imcodes_brain',
          brainLabel: 'IM Brain',
          taskId: 'tsk_live_monotonic',
          title: 'Live monotonic task',
          status: 'passed',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 1, audited: 1 },
          createdAt: nowLive,
          updatedAt: nowLive,
          isTerminal: false,
          needsAttention: false,
        },
      });
    });
    expect(spokenUtterances).toHaveLength(1);
    await act(async () => {
      spokenUtterances[0]!.onend?.();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_imcodes_brain',
          brainLabel: 'IM Brain',
          taskId: 'tsk_live_monotonic',
          title: 'Live monotonic task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          createdAt: nowLive - 5_000,
          updatedAt: nowLive - 5_000,
          isTerminal: false,
          needsAttention: false,
        },
      });
    });
    expect(spokenUtterances).toHaveLength(1);

    // Counterexample 3: mute srv-2 then unmute srv-2 -> revealed tasks (even with snapshot or fresh updatedAt) DO NOT speak
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-2'));
    await waitFor(() => expect(screen.queryByTestId('task-mode-card-tsk_no_checklist')).toBeNull());
    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-2'));
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: Date.now(),
        servers: [
          { id: 'srv-1', name: 'M3-Mac', online: true },
          { id: 'srv-2', name: 'Linux-GPU', online: true },
        ],
        brains: [],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 'tsk_old_hist',
            title: 'Old historical done task',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 2, audited: 2 },
            createdAt: twoHoursAgo - 60_000,
            updatedAt: twoHoursAgo,
            isTerminal: true,
            needsAttention: false,
          },
          {
            serverId: 'srv-2',
            serverName: 'Linux-GPU',
            serverOnline: true,
            projectName: 'trainer',
            brainSession: 'deck_gpu_brain',
            brainLabel: 'GPU Brain',
            taskId: 'tsk_no_checklist',
            title: 'Check GPU cluster',
            status: 'awaiting_brain_decision',
            flags: ['needs_input'],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: nowLive,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: true,
          },
        ],
      });
    });
    expect(screen.getByTestId('task-mode-card-tsk_no_checklist')).toBeTruthy();
    expect(spokenUtterances).toHaveLength(1);

    // Counterexample 4: stale BRAIN_TEXT (10 minutes ago) & pre-mount backfill (45s before mount) -> NO auto TTS,
    // while manual speak button still reads the card aloud regardless of age.
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_imcodes_brain',
          projectName: 'imcodes',
          eventId: 'evt-brain-old',
          text: 'Historical reply from 10 minutes ago.',
          ts: tenMinAgo,
        },
      });
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_imcodes_brain',
          projectName: 'imcodes',
          eventId: 'evt-brain-premount',
          text: 'Pre-mount reply.',
          ts: mountAt - GLOBAL_TASK_TTS_CLOCK_SKEW_MS - 15_000,
        },
      });
    });
    expect(spokenUtterances).toHaveLength(1);
    fireEvent.click(screen.getByTestId('task-mode-speak-tsk_old_hist'));
    expect(spokenUtterances).toHaveLength(2);

    // Positive case: fresh live BRAIN_TEXT + fresh live transition both speak
    const freshNow = Date.now();
    await act(async () => {
      spokenUtterances[1]!.onend?.();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_imcodes_brain',
          projectName: 'imcodes',
          eventId: 'evt-brain-live',
          text: 'Fresh live reply.',
          ts: freshNow,
        },
      });
    });
    expect(spokenUtterances).toHaveLength(3);
    expect(spokenUtterances[2]!.text).toContain('Fresh live reply.');
  });

  it('renders status filter pills and server filter button as icon + count only with localized title/aria-label and clean edge counts', async () => {
    const { ws } = await mountWithSnapshot();

    // Verify 0/0 server boundary and zero task counts first
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: 12_000,
        servers: [],
        brains: [],
        tasks: [],
        mutedServerIds: [],
      });
    });

    const serverBtnEmpty = screen.getByTestId('task-mode-server-filter-btn');
    expect(serverBtnEmpty.querySelector('svg')).not.toBeNull();
    expect(serverBtnEmpty.textContent?.trim()).toBe('0/0');
    expect(serverBtnEmpty.getAttribute('title')).toBeTruthy();
    expect(serverBtnEmpty.getAttribute('aria-label')).toBe(serverBtnEmpty.getAttribute('title'));

    // Emit snapshot with tasks across all statuses + 24 servers (12 muted -> 12/24)
    const servers = Array.from({ length: 24 }, (_, idx) => ({
      id: `srv-${idx + 1}`,
      name: `Node-${idx + 1}`,
      online: true,
    }));
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: 13_000,
        servers,
        brains: [],
        tasks: [
          { serverId: 'srv-1', serverName: 'Node-1', serverOnline: true, projectName: 'p', brainSession: 'b1', brainLabel: 'B1', taskId: 't-att', title: 'Needs Decision', status: 'awaiting_brain_decision', flags: [], round: 1, checklist: { total: 1, implemented: 0, audited: 0 }, createdAt: 1, updatedAt: 100, isTerminal: false, needsAttention: true },
          { serverId: 'srv-1', serverName: 'Node-1', serverOnline: true, projectName: 'p', brainSession: 'b1', brainLabel: 'B1', taskId: 't-work', title: 'Active Work', status: 'working', flags: [], round: 1, checklist: { total: 1, implemented: 0, audited: 0 }, createdAt: 2, updatedAt: 200, isTerminal: false, needsAttention: false },
          { serverId: 'srv-1', serverName: 'Node-1', serverOnline: true, projectName: 'p', brainSession: 'b1', brainLabel: 'B1', taskId: 't-audit', title: 'In Audit', status: 'in_audit', flags: [], round: 1, checklist: { total: 1, implemented: 1, audited: 0 }, createdAt: 3, updatedAt: 300, isTerminal: false, needsAttention: false },
          { serverId: 'srv-1', serverName: 'Node-1', serverOnline: true, projectName: 'p', brainSession: 'b1', brainLabel: 'B1', taskId: 't-done', title: 'Finished', status: 'done', flags: [], round: 1, checklist: { total: 1, implemented: 1, audited: 1 }, createdAt: Date.now() - 120_000, updatedAt: Date.now() - 60_000, isTerminal: true, needsAttention: false },
        ],
      });
    });

    const expectedChips: Array<{ id: string; count: string; label: string }> = [
      { id: 'all', count: '4', label: 'All' },
      { id: 'attention', count: '1', label: 'Attention' },
      { id: 'working', count: '1', label: 'Working' },
      { id: 'audit', count: '1', label: 'Audit' },
      { id: 'done', count: '1', label: 'Done' },
    ];
    for (const chip of expectedChips) {
      const btn = screen.getByTestId(`task-mode-filter-${chip.id}`);
      expect(btn.querySelector('svg')).not.toBeNull();
      expect(btn.textContent?.trim()).toBe(chip.count);
      expect(btn.getAttribute('title')).toContain(`(${chip.count})`);
      expect(btn.getAttribute('aria-label')).toBe(btn.getAttribute('title'));
      expect(btn.getAttribute('data-filter')).toBe(chip.id);
    }

    const serverBtn = screen.getByTestId('task-mode-server-filter-btn');
    expect(serverBtn.querySelector('svg')).not.toBeNull();
    expect(serverBtn.textContent?.trim()).toBe('24/24');
    expect(serverBtn.getAttribute('title')).toBeTruthy();
    expect(serverBtn.getAttribute('aria-label')).toBe(serverBtn.getAttribute('title'));

    // Clicking icon-only filter & server filter buttons still works identically
    fireEvent.click(screen.getByTestId('task-mode-filter-audit'));
    expect(screen.getByTestId('task-mode-filter-audit').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('task-mode-card-t-audit')).not.toBeNull();
    expect(screen.queryByTestId('task-mode-card-t-work')).toBeNull();

    fireEvent.click(serverBtn);
    expect(serverBtn.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('task-mode-server-filter-menu')).toBeTruthy();

    for (let i = 13; i <= 24; i += 1) {
      fireEvent.click(screen.getByTestId(`task-mode-server-toggle-srv-${i}`));
    }
    expect(serverBtn.textContent?.trim()).toBe('12/24');
  });

  it('defaults server filter to workspace-pinned servers, syncs SET_FILTER without spurious TTS, falls back when none match, and preserves explicit user toggles', async () => {
    const { setTtsAutoReadEnabled } = await import('../../src/tts.js');
    setTtsAutoReadEnabled(true);

    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const pinnedSet = new Set(['srv-pin']);
    const { rerender } = render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
        pinnedServerIds={pinnedSet}
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    const nowLive = Date.now();

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: nowLive,
        servers: [
          { id: 'srv-pin', name: 'Pinned-Srv', online: true },
          { id: 'srv-unpin', name: 'Unpinned-Srv', online: true },
        ],
        brains: [
          {
            serverId: 'srv-pin',
            serverName: 'Pinned-Srv',
            serverOnline: true,
            sessionName: 'brain_pin',
            projectName: 'p1',
            label: 'PinnedBrain',
            state: 'idle',
            agentType: 'claude-code',
          },
          {
            serverId: 'srv-unpin',
            serverName: 'Unpinned-Srv',
            serverOnline: true,
            sessionName: 'brain_unpin',
            projectName: 'p2',
            label: 'UnpinnedBrain',
            state: 'idle',
            agentType: 'claude-code',
          },
        ],
        tasks: [
          {
            serverId: 'srv-pin',
            serverName: 'Pinned-Srv',
            serverOnline: true,
            projectName: 'p1',
            brainSession: 'brain_pin',
            brainLabel: 'PinnedBrain',
            taskId: 'tsk_pin_1',
            title: 'Pinned task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowLive - 1000,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-unpin',
            serverName: 'Unpinned-Srv',
            serverOnline: true,
            projectName: 'p2',
            brainSession: 'brain_unpin',
            brainLabel: 'UnpinnedBrain',
            taskId: 'tsk_unpin_1',
            title: 'Unpinned task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowLive - 1000,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: false,
          },
        ],
      });
    });

    // Only pinned server is checked and visible; SET_FILTER synced over WS; no localStorage write; no spurious TTS
    expect(screen.queryByTestId('task-mode-card-tsk_pin_1')).not.toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_unpin_1')).toBeNull();
    expect(localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY)).toBeNull();
    expect(spokenUtterances).toHaveLength(0);
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { type: GLOBAL_TASK_MODE_MSG.SET_FILTER, mutedServerIds: [] },
      { type: GLOBAL_TASK_MODE_MSG.SET_FILTER, mutedServerIds: ['srv-unpin'] },
    ]);

    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    expect((screen.getByTestId('task-mode-server-toggle-srv-pin') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('task-mode-server-toggle-srv-unpin') as HTMLInputElement).checked).toBe(false);

    // Idempotent re-render does not send duplicate SET_FILTER or trigger TTS
    rerender(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
        pinnedServerIds={pinnedSet}
      />,
    );
    expect(ws.sent).toHaveLength(2);
    expect(spokenUtterances).toHaveLength(0);

    // Explicit toggle persists '[]' and prevents pinned default from overwriting on later snapshots
    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-unpin'));
    expect(localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY)).toBe('[]');
    expect((screen.getByTestId('task-mode-server-toggle-srv-unpin') as HTMLInputElement).checked).toBe(true);

    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: nowLive + 1000,
        servers: [
          { id: 'srv-pin', name: 'Pinned-Srv', online: true },
          { id: 'srv-unpin', name: 'Unpinned-Srv', online: true },
        ],
        brains: [],
        tasks: [],
      });
    });
    expect((screen.getByTestId('task-mode-server-toggle-srv-unpin') as HTMLInputElement).checked).toBe(true);
    expect(localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY)).toBe('[]');
  });

  it('falls back to checking all servers when pinnedServerIds matches no available server', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
        pinnedServerIds={new Set(['srv-not-in-list'])}
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: Date.now(),
        servers: [
          { id: 'srv-1', name: 'Srv-1', online: true },
          { id: 'srv-2', name: 'Srv-2', online: true },
        ],
        brains: [],
        tasks: [],
      });
    });

    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    expect((screen.getByTestId('task-mode-server-toggle-srv-1') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('task-mode-server-toggle-srv-2') as HTMLInputElement).checked).toBe(true);
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { type: GLOBAL_TASK_MODE_MSG.SET_FILTER, mutedServerIds: [] },
    ]);
  });

  it('shows shared participant device & session tasks by default alongside pinned own servers while muting unpinned own & org_oversight servers, and allows explicit mute toggle', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
        pinnedServerIds={new Set(['srv-own-pin'])}
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    const nowLive = Date.now();

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: nowLive,
        servers: [
          { id: 'srv-own-pin', name: 'Own Pinned', online: true },
          { id: 'srv-own-unpin', name: 'Own Unpinned', online: true },
          { id: 'srv-org', name: 'Org Oversight', online: true, accessScope: 'org_oversight', shareRole: 'viewer' },
          { id: 'srv-part', name: 'Partner Device', online: true, accessScope: 'server_share', shareRole: 'participant' },
          {
            id: 'srv-sess-part',
            name: 'Partner Project Host',
            online: true,
            scope: 'sessions',
            accessScope: 'session_share',
            shareRole: 'participant',
            allowedBrainSessions: ['deck_part_proj'],
            sessionRoles: { deck_part_proj: 'participant' },
          },
        ],
        brains: [
          {
            serverId: 'srv-own-pin',
            serverName: 'Own Pinned',
            serverOnline: true,
            sessionName: 'deck_own',
            projectName: 'own',
            label: 'OwnBrain',
            state: 'idle',
            agentType: 'claude-code',
          },
          {
            serverId: 'srv-part',
            serverName: 'Partner Device',
            serverOnline: true,
            sessionName: 'deck_partner_main',
            projectName: 'partner',
            label: 'PartnerBrain',
            state: 'idle',
            agentType: 'codex',
            accessScope: 'server_share',
            shareRole: 'participant',
          },
          {
            serverId: 'srv-sess-part',
            serverName: 'Partner Project Host',
            serverOnline: true,
            sessionName: 'deck_part_proj',
            projectName: 'part-proj',
            label: 'SharedProjBrain',
            state: 'idle',
            agentType: 'codex',
            accessScope: 'session_share',
            shareRole: 'participant',
          },
        ],
        tasks: [
          {
            serverId: 'srv-own-pin',
            serverName: 'Own Pinned',
            serverOnline: true,
            projectName: 'own',
            brainSession: 'deck_own',
            brainLabel: 'OwnBrain',
            taskId: 'tsk_own_pin',
            title: 'Own pinned task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowLive - 1000,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-own-unpin',
            serverName: 'Own Unpinned',
            serverOnline: true,
            projectName: 'own-unpin',
            brainSession: 'deck_own_unpin',
            brainLabel: 'OwnUnpinnedBrain',
            taskId: 'tsk_own_unpin',
            title: 'Own unpinned task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowLive - 1000,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-org',
            serverName: 'Org Oversight',
            serverOnline: true,
            projectName: 'org',
            brainSession: 'deck_org',
            brainLabel: 'OrgBrain',
            taskId: 'tsk_org_hidden',
            title: 'Org oversight task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowLive - 1000,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
          },
          {
            serverId: 'srv-part',
            serverName: 'Partner Device',
            serverOnline: true,
            projectName: 'partner',
            brainSession: 'deck_partner_main',
            brainLabel: 'PartnerBrain',
            taskId: 'tsk_part_device',
            title: 'Partner device task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 1, audited: 0 },
            createdAt: nowLive - 1000,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'server_share',
            shareRole: 'participant',
          },
          {
            serverId: 'srv-sess-part',
            serverName: 'Partner Project Host',
            serverOnline: true,
            projectName: 'part-proj',
            brainSession: 'deck_part_proj',
            brainLabel: 'SharedProjBrain',
            taskId: 'tsk_part_sess',
            title: 'Partner session task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowLive - 1000,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'session_share',
            shareRole: 'participant',
          },
        ],
      });
    });

    // Shared participant device, session, and org_oversight tasks MUST be visible immediately alongside pinned own server;
    // unpinned own servers remain muted by default.
    expect(screen.queryByTestId('task-mode-card-tsk_own_pin')).not.toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_part_device')).not.toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_part_sess')).not.toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_own_unpin')).toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_org_hidden')).not.toBeNull();
    expect(localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY)).toBeNull();
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { type: GLOBAL_TASK_MODE_MSG.SET_FILTER, mutedServerIds: [] },
      { type: GLOBAL_TASK_MODE_MSG.SET_FILTER, mutedServerIds: ['srv-own-unpin'] },
    ]);

    // Live UPSERT on shared participant server stays visible (not dropped by auto-mute)
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-part',
          serverName: 'Partner Device',
          serverOnline: true,
          projectName: 'partner',
          brainSession: 'deck_partner_main',
          brainLabel: 'PartnerBrain',
          taskId: 'tsk_part_live',
          title: 'Partner live upsert task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          createdAt: nowLive + 500,
          updatedAt: nowLive + 500,
          isTerminal: false,
          needsAttention: false,
          accessScope: 'server_share',
          shareRole: 'participant',
        },
      });
    });
    expect(screen.queryByTestId('task-mode-card-tsk_part_live')).not.toBeNull();

    // Server filter shows shared participant servers checked by default, and manual mute hides + persists
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    expect((screen.getByTestId('task-mode-server-toggle-srv-part') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('task-mode-server-toggle-srv-sess-part') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('task-mode-server-toggle-srv-own-unpin') as HTMLInputElement).checked).toBe(false);

    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-part'));
    expect(screen.queryByTestId('task-mode-card-tsk_part_device')).toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_part_live')).toBeNull();
    expect(JSON.parse(localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY)!)).toEqual([
      'srv-own-unpin',
      'srv-part',
    ]);
  });

  it('shows full org_oversight overlaid with participant or viewer session shares by default while muting pure org_oversight and keeping sibling projects read-only (P0-1)', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
        pinnedServerIds={new Set(['srv-own-pin'])}
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    const nowLive = Date.now();

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: nowLive,
        servers: [
          { id: 'srv-own-pin', name: 'Own Pinned', online: true },
          { id: 'srv-org-pure', name: 'Pure Org Oversight', online: true, scope: 'full', accessScope: 'org_oversight', shareRole: 'viewer' },
          {
            id: 'srv-org-mixed-part',
            name: 'Mixed Org + Part',
            online: true,
            scope: 'full',
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            hasDirectShare: true,
            sessionRoles: { deck_shared_part: 'participant' },
          },
          {
            id: 'srv-org-mixed-view',
            name: 'Mixed Org + Viewer',
            online: true,
            scope: 'full',
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            hasDirectShare: true,
          },
        ],
        brains: [
          {
            serverId: 'srv-own-pin',
            serverName: 'Own Pinned',
            serverOnline: true,
            sessionName: 'deck_own',
            projectName: 'own',
            label: 'OwnBrain',
            state: 'idle',
            agentType: 'claude-code',
          },
          {
            serverId: 'srv-org-mixed-part',
            serverName: 'Mixed Org + Part',
            serverOnline: true,
            sessionName: 'deck_shared_part',
            projectName: 'shared-part',
            label: 'SharedPartBrain',
            state: 'idle',
            agentType: 'codex',
            accessScope: 'org_oversight',
            shareRole: 'participant',
          },
          {
            serverId: 'srv-org-mixed-part',
            serverName: 'Mixed Org + Part',
            serverOnline: true,
            sessionName: 'deck_sibling_view',
            projectName: 'sibling-view',
            label: 'SiblingViewerBrain',
            state: 'idle',
            agentType: 'codex',
            accessScope: 'org_oversight',
            shareRole: 'viewer',
          },
          {
            serverId: 'srv-org-mixed-view',
            serverName: 'Mixed Org + Viewer',
            serverOnline: true,
            sessionName: 'deck_shared_view',
            projectName: 'shared-view',
            label: 'SharedViewerBrain',
            state: 'idle',
            agentType: 'codex',
            accessScope: 'org_oversight',
            shareRole: 'viewer',
          },
        ],
        tasks: [
          {
            serverId: 'srv-org-pure',
            serverName: 'Pure Org Oversight',
            serverOnline: true,
            projectName: 'org-pure',
            brainSession: 'deck_org_pure',
            brainLabel: 'PureOrgBrain',
            taskId: 'tsk_org_pure',
            title: 'Pure org hidden task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowLive - 1000,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
          },
          {
            serverId: 'srv-org-mixed-part',
            serverName: 'Mixed Org + Part',
            serverOnline: true,
            projectName: 'shared-part',
            brainSession: 'deck_shared_part',
            brainLabel: 'SharedPartBrain',
            taskId: 'tsk_mixed_part',
            title: 'Mixed org participant task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowLive - 1000,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'org_oversight',
            shareRole: 'participant',
          },
          {
            serverId: 'srv-org-mixed-part',
            serverName: 'Mixed Org + Part',
            serverOnline: true,
            projectName: 'sibling-view',
            brainSession: 'deck_sibling_view',
            brainLabel: 'SiblingViewerBrain',
            taskId: 'tsk_mixed_sibling',
            title: 'Mixed org sibling viewer task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowLive - 1000,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
          },
          {
            serverId: 'srv-org-mixed-view',
            serverName: 'Mixed Org + Viewer',
            serverOnline: true,
            projectName: 'shared-view',
            brainSession: 'deck_shared_view',
            brainLabel: 'SharedViewerBrain',
            taskId: 'tsk_mixed_view',
            title: 'Mixed org equal viewer task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowLive - 1000,
            updatedAt: nowLive,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
          },
        ],
      });
    });

    // Pure org_oversight AND mixed org+session_share (participant and equal-level viewer) are all shown by default.
    expect(screen.queryByTestId('task-mode-card-tsk_org_pure')).not.toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_mixed_part')).not.toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_mixed_sibling')).not.toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_mixed_view')).not.toBeNull();
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { type: GLOBAL_TASK_MODE_MSG.SET_FILTER, mutedServerIds: [] },
    ]);

    // Sibling project on the mixed server MUST remain read-only viewer (no Reply action), while shared project allows Reply
    expect(screen.queryByTestId('task-mode-reply-tsk_mixed_part')).not.toBeNull();
    expect(screen.queryByTestId('task-mode-reply-tsk_mixed_sibling')).toBeNull();
    expect(screen.queryByTestId('task-mode-viewer-tsk_mixed_sibling')).not.toBeNull();
    expect(screen.queryByTestId('task-mode-reply-tsk_mixed_view')).toBeNull();
    expect(screen.queryByTestId('task-mode-viewer-tsk_mixed_view')).not.toBeNull();

    // Explicit mute toggle still hides the mixed server and persists to localStorage
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    expect((screen.getByTestId('task-mode-server-toggle-srv-org-mixed-part') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('task-mode-server-toggle-srv-org-mixed-view') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('task-mode-server-toggle-srv-org-pure') as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-org-mixed-part'));
    expect(screen.queryByTestId('task-mode-card-tsk_mixed_part')).toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_mixed_sibling')).toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_mixed_view')).not.toBeNull();
    expect(JSON.parse(localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY)!)).toEqual([
      'srv-org-mixed-part',
    ]);
  });

  it('clamps verbose card text with full hover titles when collapsed and expands cleanly on click', async () => {
    const longTitle = 'A very long task title that should clamp to one line when collapsed and expand on click';
    const longSummary = 'Very verbose live summary detailing multiple steps that must stay one line until expanded';
    const longBrainText = 'Detailed Brain update message that should clamp to 1 line collapsed and expand to 6 lines';

    const { ws } = await mountWithSnapshot();
    const now = Date.now();

    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [{ id: 'srv-1', name: 'extremely-long-server-hostname-01', online: true }],
        brains: [],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'extremely-long-server-hostname-01',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_very_long_brain_session_name',
            brainLabel: 'Extremely Long Brain Label Name',
            taskId: 'tsk_compact_1',
            title: longTitle,
            status: 'working',
            flags: [],
            round: 2,
            checklist: { total: 4, implemented: 2, audited: 1 },
            liveSummary: longSummary,
            createdAt: now - 5_000,
            updatedAt: now,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'extremely-long-server-hostname-01',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_no_check_brain',
            brainLabel: 'Extremely Long Brain Label Name',
            taskId: 'tsk_no_check',
            title: 'No checklist task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            liveSummary: longSummary,
            createdAt: now - 5_000,
            updatedAt: now,
            isTerminal: false,
            needsAttention: false,
          },
        ],
        mutedServerIds: [],
      });
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'extremely-long-server-hostname-01',
          sessionName: 'deck_very_long_brain_session_name',
          projectName: 'imcodes',
          eventId: 'evt-compact-1',
          text: longBrainText,
          ts: now,
        },
      });
    });

    const card = screen.getByTestId('task-mode-card-tsk_compact_1');
    const noCheckCard = screen.getByTestId('task-mode-card-tsk_no_check');
    expect(card.className).not.toContain('is-expanded');
    expect(card.querySelector('.global-task-card-title')?.getAttribute('title')).toBe(longTitle);
    expect(card.querySelector('.global-task-live-summary')).toBeNull();
    expect(card.querySelector('.global-task-brain-preview-text')?.getAttribute('title')).toBe(longBrainText);
    expect(noCheckCard.querySelector('.global-task-live-summary')?.getAttribute('title')).toBe(longSummary);
    expect(card.querySelector('.global-task-server-tag')?.getAttribute('title')).toBe('extremely-long-server-hostname-01');
    expect(card.querySelector('.global-task-brain-tag')?.getAttribute('title')).toBe('Extremely Long Brain Label Name');

    // Progress bar renders when total > 0 and stays hidden when checklist.total === 0
    expect(screen.queryByTestId('task-mode-progress-tsk_compact_1')).not.toBeNull();
    expect(screen.queryByTestId('task-mode-progress-tsk_no_check')).toBeNull();

    // Clicking the card toggles is-expanded and reveals detail metadata
    fireEvent.click(card);
    expect(card.className).toContain('is-expanded');
    expect(screen.queryByTestId('task-mode-details-tsk_compact_1')).not.toBeNull();

    // Verify CSS compactness, 1-line collapsed clamping, expansion unclamping, and mobile containment
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const css = readStylesheetWithImports(resolve(process.cwd().endsWith('/web') ? process.cwd() : resolve(process.cwd(), 'web'), 'src/styles.css'));
    expect(css).toMatch(/\.global-task-mode-grid\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(310px,\s*1fr\)\);[^}]*gap:\s*6px;/s);
    expect(css).toMatch(/\.global-task-card-meta\s*\{[^}]*flex-wrap:\s*nowrap;[^}]*overflow:\s*hidden;/s);
    expect(css).toMatch(/\.global-task-card-title\s*\{[^}]*-webkit-line-clamp:\s*1;[^}]*overflow:\s*hidden;/s);
    expect(css).toMatch(/\.global-task-card\.is-expanded\s+\.global-task-card-title\s*\{[^}]*-webkit-line-clamp:\s*unset;[^}]*display:\s*block;/s);
    expect(css).toMatch(/\.global-task-live-summary\s*\{[^}]*display:\s*block;[^}]*overflow:\s*visible;/s);
    expect(css).not.toMatch(/\.global-task-live-summary\s*\{[^}]*-webkit-line-clamp:\s*1;/s);
    expect(css).toMatch(/\.global-task-card\.is-expanded\s+\.global-task-live-summary\s*\{[^}]*-webkit-line-clamp:\s*unset;[^}]*display:\s*block;/s);
    expect(css).toMatch(/\.global-task-brain-preview-text\s*\{[^}]*-webkit-line-clamp:\s*1;[^}]*overflow:\s*hidden;/s);
    expect(css).toMatch(/\.global-task-card\.is-expanded\s+\.global-task-brain-preview-text\s*\{[^}]*-webkit-line-clamp:\s*6;/s);
    expect(css).toMatch(/\.global-task-progress-wrap\s*\{[^}]*flex-direction:\s*row;[^}]*align-items:\s*center;/s);
    const mobileBlock = extractMediaBlockContaining(css, '@media (max-width: 720px)', '.global-task-mode-');
    expect(mobileBlock).toMatch(/\.global-task-mode-grid\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);/s);
    expect(css).not.toMatch(/\.global-task-card-actions\b/);
    expect(css).toMatch(/\.global-task-reply-btn\s*\{[^}]*margin-left:\s*auto;[^}]*flex:\s*0\s+0\s+auto;/s);
    expect(css).toMatch(/\.global-task-server-tag\s*\{[^}]*flex:\s*0\s+1\s+auto;[^}]*min-width:\s*0;/s);
    expect(css).toMatch(/\.global-task-brain-tag\s*\{[^}]*flex:\s*0\s+1\s+auto;[^}]*min-width:\s*0;/s);
  });

  it('renders inline icon-only reply button inside meta header without separate actions column on active and terminal cards', async () => {
    await mountWithSnapshot();

    expect(document.querySelector('.global-task-card-actions')).toBeNull();

    const activeCard = screen.getByTestId('task-mode-card-tsk_pair_1');
    const activeReplyBtn = screen.getByTestId('task-mode-reply-tsk_pair_1');
    const activeBriefBtn = screen.getByTestId('task-mode-brief-btn-tsk_pair_1');
    expect(activeReplyBtn.closest('.global-task-card-meta')).not.toBeNull();
    expect(activeBriefBtn.closest('.global-task-card-meta')).toBe(activeReplyBtn.closest('.global-task-card-meta'));
    expect(activeReplyBtn.parentElement?.className).toContain('global-task-card-quick-actions');
    expect(activeReplyBtn.querySelectorAll('svg').length).toBe(2);
    expect(activeReplyBtn.textContent?.trim()).toBe('');
    expect(activeReplyBtn.getAttribute('aria-label')).toBe('Reply');
    expect(activeReplyBtn.getAttribute('title')).toBe('Tap to type, hold for voice');

    fireEvent.click(activeReplyBtn);
    expect(activeCard.className).not.toContain('is-expanded');
    expect(screen.getByTestId('task-mode-composer').textContent).toContain('Build Global View');
    fireEvent.click(screen.getByTestId('task-mode-composer-backdrop'));

    const doneCard = screen.getByTestId('task-mode-card-tsk_done_1');
    const doneReplyBtn = screen.getByTestId('task-mode-reply-tsk_done_1');
    const doneBriefBtn = screen.getByTestId('task-mode-brief-btn-tsk_done_1');
    expect(doneReplyBtn.closest('.global-task-card-meta')).not.toBeNull();
    expect(doneBriefBtn.closest('.global-task-card-meta')).toBe(doneReplyBtn.closest('.global-task-card-meta'));
    expect(doneReplyBtn.parentElement?.className).toContain('global-task-card-quick-actions');
    expect(doneReplyBtn.querySelectorAll('svg').length).toBe(2);
    expect(doneReplyBtn.textContent?.trim()).toBe('');
    expect(doneReplyBtn.getAttribute('aria-label')).toBe('Follow up');
    expect(doneReplyBtn.getAttribute('title')).toBe('Tap to type, hold for voice');

    fireEvent.click(doneReplyBtn);
    expect(doneCard.className).not.toContain('is-expanded');
    expect(screen.getByTestId('task-mode-composer').textContent).toContain('Ship WS backend');
    fireEvent.click(screen.getByTestId('task-mode-composer-backdrop'));

    dispatchPointer(doneReplyBtn, 'pointerdown', { clientX: 100, clientY: 100, pointerId: 9 });
    await act(async () => {
      vi.advanceTimersByTime(280);
    });
    expect(doneCard.className).not.toContain('is-expanded');
    expect(screen.getByTestId('mock-voice-overlay').getAttribute('data-session-label')).toContain('Ship WS backend');
  });

  it('displays compact start time and live/final execution duration on cards and tightens mobile layout CSS', async () => {
    const baseNow = Date.now();
    const { ws } = await mountWithSnapshot();

    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: baseNow,
        servers: [{ id: 'srv-1', name: 'Alpha Box', online: true }],
        brains: [],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'Alpha Box',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'Main',
            taskId: 'tsk_live_timed',
            title: 'Active timed task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 4, implemented: 2, audited: 1 },
            startedAt: baseNow - 65_000,
            createdAt: baseNow - 120_000,
            updatedAt: baseNow - 5_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'Alpha Box',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'Main',
            taskId: 'tsk_queued_no_start',
            title: 'Queued task without startedAt',
            status: 'queued',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: baseNow - 30_000,
            updatedAt: baseNow - 30_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'Alpha Box',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'Main',
            taskId: 'tsk_done_frozen',
            title: 'Terminal task with fixed duration',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            startedAt: baseNow - 90_000,
            endedAt: baseNow - 20_000,
            createdAt: baseNow - 100_000,
            updatedAt: baseNow - 15_000,
            isTerminal: true,
            needsAttention: false,
          },
        ],
      });
    });

    const liveTiming = screen.getByTestId('task-mode-timing-tsk_live_timed');
    expect(liveTiming.closest('.global-task-progress-wrap')).not.toBeNull();
    expect(liveTiming.textContent).toContain('1m 5s');
    expect(liveTiming.textContent).not.toContain('NaN');

    const queuedTiming = screen.getByTestId('task-mode-timing-tsk_queued_no_start');
    expect(queuedTiming.closest('.global-task-timing-row')).not.toBeNull();
    expect(queuedTiming.textContent).toContain('30s');
    expect(queuedTiming.textContent).not.toContain('NaN');

    const doneTiming = screen.getByTestId('task-mode-timing-tsk_done_frozen');
    expect(doneTiming.textContent).toContain('1m 10s');

    // Advance 5 seconds: active & queued tick forward, terminal stays frozen at 1m 10s
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(screen.getByTestId('task-mode-timing-tsk_live_timed').textContent).toContain('1m 10s');
    expect(screen.getByTestId('task-mode-timing-tsk_queued_no_start').textContent).toContain('35s');
    expect(screen.getByTestId('task-mode-timing-tsk_done_frozen').textContent).toContain('1m 10s');

    // Verify mobile <=720px compact spacing rules in styles.css
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const css = readStylesheetWithImports(resolve(process.cwd().endsWith('/web') ? process.cwd() : resolve(process.cwd(), 'web'), 'src/styles.css'));
    const mobileBlock = extractMediaBlockContaining(css, '@media (max-width: 720px)', '.global-task-mode-');
    expect(mobileBlock).toMatch(/\.global-task-mode-body\s*\{[^}]*padding:\s*8px;[^}]*gap:\s*6px;/s);
    expect(mobileBlock).toMatch(/\.global-task-quickbar\s*\{[^}]*padding:\s*6px 8px;[^}]*gap:\s*5px;/s);
    expect(mobileBlock).toMatch(/\.global-task-card-surface\s*\{[^}]*padding:\s*5px 7px;[^}]*gap:\s*2\.5px;/s);
    expect(mobileBlock).toMatch(/\.global-task-card\.is-terminal \.global-task-card-surface\s*\{[^}]*padding:\s*4px 7px;/s);
    expect(mobileBlock).toMatch(/\.global-task-card-title\s*\{[^}]*font-size:\s*11\.5px;/s);
    expect(mobileBlock).toMatch(/\.global-task-card-timing\s*\{[^}]*font-size:\s*9\.5px;/s);
    expect(mobileBlock).toMatch(/\.global-task-progress-track\s*\{[^}]*min-width:\s*20px;/s);
  });

  it('plays Task Mode announcements in true chronological execution order across BRAIN_TEXT and UI-prioritized task transitions', async () => {
    const { setTtsAutoReadEnabled } = await import('../../src/tts.js');
    const { compareTaskModeTtsItems, enqueueChronologicalTtsItems } = await import('../../src/components/GlobalTaskModeView.js');
    setTtsAutoReadEnabled(true);

    // Pure queue ordering check: chronological eventTs ASC, then arrivalSeq ASC
    const sorted: Array<{ text: string; messageId: string; lang: string; eventTs: number; arrivalSeq: number }> = [];
    enqueueChronologicalTtsItems(sorted, [
      { text: 'Second', messageId: 'm2', lang: 'en', eventTs: 200, arrivalSeq: 1 },
      { text: 'FirstB', messageId: 'm1b', lang: 'en', eventTs: 100, arrivalSeq: 3 },
      { text: 'FirstA', messageId: 'm1a', lang: 'en', eventTs: 100, arrivalSeq: 2 },
    ]);
    expect(sorted.map((x) => x.messageId)).toEqual(['m1a', 'm1b', 'm2']);
    expect(compareTaskModeTtsItems(sorted[0]!, sorted[1]!)).toBeLessThan(0);

    const { ws } = await mountWithSnapshot();
    expect(spokenUtterances).toHaveLength(0);

    const baseTs = Date.now();
    // Send newer high-priority attention task + newer brain text BEFORE older transitions in the same turn
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_imcodes_brain',
          projectName: 'imcodes',
          eventId: 'evt-order-3',
          text: 'Third brain update',
          ts: baseTs + 300,
        },
      });
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_imcodes_brain',
          brainLabel: 'IM Brain',
          taskId: 'tsk_later_urgent',
          title: 'Urgent Later Task',
          status: 'awaiting_brain_decision',
          flags: ['blocked'],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          createdAt: baseTs + 150,
          updatedAt: baseTs + 200,
          isTerminal: false,
          needsAttention: true,
        },
      });
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_imcodes_brain',
          brainLabel: 'IM Brain',
          taskId: 'tsk_earlier_done',
          title: 'Earlier Done Task',
          status: 'done',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 1, audited: 1 },
          createdAt: baseTs + 50,
          updatedAt: baseTs + 100,
          isTerminal: true,
          needsAttention: false,
        },
      });
    });

    // Earliest item (baseTs + 100) must speak first, even though Urgent Later Task sorts first in UI cards
    expect(spokenUtterances).toHaveLength(1);
    expect(spokenUtterances[0]!.text).toContain('Earlier Done Task');

    await act(async () => {
      spokenUtterances[0]!.onend?.();
    });
    expect(spokenUtterances).toHaveLength(2);
    expect(spokenUtterances[1]!.text).toContain('Urgent Later Task');

    await act(async () => {
      spokenUtterances[1]!.onend?.();
    });
    expect(spokenUtterances).toHaveLength(3);
    expect(spokenUtterances[2]!.text).toContain('Third brain update');
  });

  it('queues bursts of more than 6 announcements without dropping earlier items and clears pending buffer on unmount', async () => {
    const { setTtsAutoReadEnabled, getTtsAutoReadEnabled } = await import('../../src/tts.js');
    setTtsAutoReadEnabled(true);

    const { ws } = await mountWithSnapshot();
    const baseTs = Date.now();

    // Burst 10 announcements out of reverse order (10 down to 1) -> all 10 must speak in chronological order 1..10
    await act(async () => {
      for (let i = 10; i >= 1; i--) {
        ws.simulateMessage({
          type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
          event: {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            sessionName: 'deck_imcodes_brain',
            projectName: 'imcodes',
            eventId: `evt-burst-${i}`,
            text: `Burst announcement ${i}`,
            ts: baseTs + i * 100,
          },
        });
      }
    });

    expect(spokenUtterances).toHaveLength(1);
    expect(spokenUtterances[0]!.text).toContain('Burst announcement 1');

    // Play items 2..10 sequentially without losing any item > 6
    for (let i = 1; i < 10; i++) {
      await act(async () => {
        spokenUtterances[i - 1]!.onend?.();
      });
      expect(spokenUtterances).toHaveLength(i + 1);
      expect(spokenUtterances[i]!.text).toContain(`Burst announcement ${i + 1}`);
    }

    // Queue another burst, finish current, then unmount -> unplayed buffered items stop & do not leak post-unmount
    await act(async () => {
      spokenUtterances[9]!.onend?.();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_imcodes_brain',
          projectName: 'imcodes',
          eventId: 'evt-after-1',
          text: 'Before unmount 1',
          ts: baseTs + 2000,
        },
      });
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_imcodes_brain',
          projectName: 'imcodes',
          eventId: 'evt-after-2',
          text: 'Should not leak after unmount 2',
          ts: baseTs + 2100,
        },
      });
    });
    expect(spokenUtterances).toHaveLength(11);
    cleanup();
    expect(getTtsAutoReadEnabled()).toBe(true);
    expect(spokenUtterances).toHaveLength(11);
  });

  it('recovers missed live transitions chronologically on post-seed reconnect snapshot without speaking unchanged or pre-mount history', async () => {
    const { setTtsAutoReadEnabled } = await import('../../src/tts.js');
    setTtsAutoReadEnabled(true);

    const { ws } = await mountWithSnapshot();
    expect(spokenUtterances).toHaveLength(0);

    const liveTs = Date.now();
    // Simulate WS drop + reconnect SNAPSHOT containing:
    // 1. Existing tsk_pair_1 transitioned working -> passed (newer timestamp: liveTs + 200)
    // 2. Newly appeared live task tsk_reconnect_new (earlier timestamp: liveTs + 100)
    // 3. Pre-mount historical task tsk_premount_hist (old timestamp) -> must NOT speak
    // 4. Unchanged existing task tsk_done_1 -> must NOT speak
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: liveTs + 300,
        servers: [
          { id: 'srv-1', name: 'M3-Mac', online: true },
          { id: 'srv-2', name: 'Linux-GPU', online: true },
        ],
        brains: [],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 'tsk_pair_1',
            title: 'Build Global View',
            status: 'passed',
            flags: [],
            round: 2,
            checklist: { total: 5, implemented: 5, audited: 5 },
            createdAt: 100,
            updatedAt: liveTs + 200,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 'tsk_reconnect_new',
            title: 'Reconnect New Task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 0, audited: 0 },
            createdAt: liveTs + 50,
            updatedAt: liveTs + 100,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 'tsk_premount_hist',
            title: 'Pre-mount Historical Task',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 1 },
            createdAt: 10,
            updatedAt: liveTs - 5 * 60 * 1000,
            isTerminal: true,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 'tsk_done_1',
            title: 'Ship WS backend',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 3, implemented: 3, audited: 3 },
            createdAt: 50,
            updatedAt: 200,
            isTerminal: true,
            needsAttention: false,
          },
        ],
      });
    });

    // tsk_reconnect_new (liveTs + 100) speaks BEFORE tsk_pair_1 passed (liveTs + 200); historical & unchanged stay silent
    expect(spokenUtterances).toHaveLength(1);
    expect(spokenUtterances[0]!.text).toContain('Reconnect New Task');

    await act(async () => {
      spokenUtterances[0]!.onend?.();
    });
    expect(spokenUtterances).toHaveLength(2);
    expect(spokenUtterances[1]!.text).toContain('Build Global View');

    await act(async () => {
      spokenUtterances[1]!.onend?.();
    });
    expect(spokenUtterances).toHaveLength(2);
  });

  it('displays readable session names everywhere instead of internal session IDs and keeps routing by internal sessionName', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const onExit = vi.fn();
    const onJumpToSession = vi.fn();
    render(
      <GlobalTaskModeView
        onExit={onExit}
        onJumpToSession={onJumpToSession}
        pinnedSessionNames={new Set(['deck_cd_brain', 'deck_chan_brain'])}
      />,
    );
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    const now = Date.now();

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [{ id: 'srv-1', name: 'M3-Mac', online: true }],
        brains: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            sessionName: 'deck_cd_brain',
            projectName: 'cd',
            label: 'deck_cd_brain',
            state: 'idle',
            agentType: 'claude-code-sdk',
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            sessionName: 'deck_chan_brain',
            projectName: 'chat-proj',
            label: 'discord:1476187408042033309#general',
            state: 'idle',
            agentType: 'codex-sdk',
          },
        ],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'cd',
            brainSession: 'deck_cd_brain',
            brainLabel: 'deck_cd_brain',
            taskId: 'tsk_display_1',
            title: 'Check Display Names',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            executorLabel: 'deck_sub_pair_auto_exec1',
            auditor: 'deck_sub_pair_auto_6ac6fe82aa0aecfc',
            auditorLabel: 'deck_sub_pair_auto_6ac6fe82aa0aecfc',
            createdAt: now - 10_000,
            updatedAt: now - 1_000,
            isTerminal: false,
            needsAttention: false,
          },
        ],
      });
    });

    // Quick Dispatch pills show readable project/formatted channel labels, never internal session IDs
    const cdPill = screen.getByTestId('task-mode-brain-pill-srv-1-deck_cd_brain');
    expect(cdPill.textContent).toContain('M3-Mac · cd');
    expect(cdPill.textContent).not.toContain('deck_cd_brain');
    const chanPill = screen.getByTestId('task-mode-brain-pill-srv-1-deck_chan_brain');
    expect(chanPill.textContent).toContain('M3-Mac · discord#general');

    // Card header Brain tag shows readable name 'cd'
    const card = screen.getByTestId('task-mode-card-tsk_display_1');
    const brainTag = card.querySelector('.global-task-brain-tag');
    expect(brainTag?.textContent).toBe('cd');
    expect(brainTag?.getAttribute('title')).toBe('cd');

    // Expanded details never leak internal deck_sub_* IDs, and jump still uses internal sessionName
    fireEvent.click(card);
    const details = screen.getByTestId('task-mode-details-tsk_display_1');
    expect(details.textContent).not.toContain('deck_sub_');
    expect(details.textContent).toContain('Executor: Unassigned');
    expect(details.textContent).toContain('Auditor: Auditor');
    fireEvent.click(screen.getByTestId('task-mode-jump-tsk_display_1'));
    expect(onJumpToSession).toHaveBeenCalledWith('srv-1', 'deck_cd_brain', {
      taskId: 'tsk_display_1',
      title: 'Check Display Names',
      status: 'working',
    });

    // Reply composer header and VoiceOverlay show readable Brain label
    fireEvent.click(screen.getByTestId('task-mode-reply-tsk_display_1'));
    expect(screen.getByTestId('task-mode-composer').textContent).toContain('M3-Mac · cd');
    expect(screen.getByTestId('task-mode-composer').textContent).not.toContain('deck_cd_brain');
    fireEvent.click(screen.getByTestId('task-mode-composer-voice-btn'));
    expect(screen.getByTestId('mock-voice-overlay').getAttribute('data-session-label')).toContain('M3-Mac · cd');
    await act(async () => {
      voiceOverlayMock.lastOnClose?.();
    });

    // + Add / Dispatch dropdown avoids 'cd (cd)' duplication and formats custom label with project
    fireEvent.click(screen.getByTestId('task-mode-add-brain-btn'));
    const select = screen.getByTestId('task-mode-add-brain-select') as HTMLSelectElement;
    const optionTexts = Array.from(select.options).map((o) => o.textContent);
    expect(optionTexts).toContain('cd');
    expect(optionTexts).not.toContain('cd (cd)');
    expect(optionTexts).toContain('discord#general (chat-proj)');
  });

  it('never leaks raw internal IDs when stale localStorage and legacy task rows have no projectName or live session', async () => {
    const {
      GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY,
      GLOBAL_TASK_RECENT_BRAINS_STORAGE_KEY,
      clearGlobalTaskModeSessionState,
      globalTaskModeStore,
    } = await import('../../src/global-task-mode-store.js');
    clearGlobalTaskModeSessionState();
    const stalePinned = [
      { serverId: 'srv-1', sessionName: 'deck_cd_brain', label: 'deck_cd_brain' },
      { serverId: 'srv-1', sessionName: 'deck_sub_pair_auto_6ac6fe82aa0aecfc', label: 'deck_sub_pair_auto_6ac6fe82aa0aecfc' },
    ];
    const staleRecent = [
      { serverId: 'srv-1', sessionName: 'bootmainxowfy6', label: 'bootmainxowfy6', lastUsedAt: Date.now() },
    ];
    localStorage.setItem(GLOBAL_TASK_PINNED_BRAINS_STORAGE_KEY, JSON.stringify(stalePinned));
    localStorage.setItem(GLOBAL_TASK_RECENT_BRAINS_STORAGE_KEY, JSON.stringify(staleRecent));
    (globalTaskModeStore as unknown as { setState: (patch: Record<string, unknown>) => void }).setState({
      pinnedBrains: stalePinned,
      recentBrains: staleRecent,
    });

    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const onJumpToSession = vi.fn();
    render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={onJumpToSession}
        pinnedSessionNames={new Set(['bootmainxowfy6'])}
      />,
    );
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    const now = Date.now();

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [{ id: 'srv-1', name: 'M3-Mac', online: true }],
        brains: [],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: '',
            brainSession: 'bootmainxowfy6',
            brainLabel: 'bootmainxowfy6',
            taskId: 'tsk_legacy_noproj',
            title: 'Legacy No Project',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: now - 10_000,
            updatedAt: now - 500,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: '',
            brainSession: 'deck_legacy_brain',
            brainLabel: 'Legacy Readable',
            taskId: 'tsk_legacy_readable',
            title: 'Legacy With Label',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: now - 10_000,
            updatedAt: now - 200,
            isTerminal: false,
            needsAttention: false,
          },
        ],
      });
    });

    // Quick dispatch pills never show deck_* or bootmain* IDs
    const pillCd = screen.getByTestId('task-mode-brain-pill-srv-1-deck_cd_brain');
    const pillSub = screen.getByTestId('task-mode-brain-pill-srv-1-deck_sub_pair_auto_6ac6fe82aa0aecfc');
    const pillBoot = screen.getByTestId('task-mode-brain-pill-srv-1-bootmainxowfy6');
    expect(pillCd.textContent).toContain('Brain');
    expect(pillSub.textContent).toContain('Worker');
    expect(pillBoot.textContent).toContain('Brain');
    for (const el of [pillCd, pillSub, pillBoot]) {
      expect(el.textContent).not.toMatch(/deck_|bootmain/);
    }

    // Legacy task with no projectName & internal brainLabel renders generic fallback; readable brainLabel keeps precedence
    const legacyNoProjCard = screen.getByTestId('task-mode-card-tsk_legacy_noproj');
    const legacyNoProjTag = legacyNoProjCard.querySelector('.global-task-brain-tag');
    expect(legacyNoProjTag?.textContent).toBe('Brain');
    expect(legacyNoProjTag?.textContent).not.toContain('bootmain');

    const legacyReadableCard = screen.getByTestId('task-mode-card-tsk_legacy_readable');
    expect(legacyReadableCard.querySelector('.global-task-brain-tag')?.textContent).toBe('Legacy Readable');

    // Reply composer, VoiceOverlay, and onJumpToSession preserve routing key while displaying fallback
    fireEvent.click(screen.getByTestId('task-mode-reply-tsk_legacy_noproj'));
    expect(screen.getByTestId('task-mode-composer').textContent).toContain('M3-Mac · Brain');
    expect(screen.getByTestId('task-mode-composer').textContent).not.toContain('bootmain');
    fireEvent.click(screen.getByTestId('task-mode-composer-voice-btn'));
    const voiceLabel = screen.getByTestId('mock-voice-overlay').getAttribute('data-session-label') ?? '';
    expect(voiceLabel).toContain('Brain');
    expect(voiceLabel).not.toContain('bootmain');
    await act(async () => {
      voiceOverlayMock.lastOnClose?.();
    });

    fireEvent.click(legacyNoProjCard);
    fireEvent.click(screen.getByTestId('task-mode-jump-tsk_legacy_noproj'));
    expect(onJumpToSession).toHaveBeenCalledWith('srv-1', 'bootmainxowfy6', {
      taskId: 'tsk_legacy_noproj',
      title: 'Legacy No Project',
      status: 'working',
    });
  });

  it('provides an Open session button in the Quick Composer footer alongside Mic and Send for reply, dispatch, and add-dispatch modals', async () => {
    const { onJumpToSession } = await mountWithSnapshot();

    // 1. Reply composer mode: Open session button lives in the footer alongside Mic and Send
    fireEvent.click(screen.getByTestId('task-mode-reply-tsk_pair_1'));
    const replyDialog = screen.getByTestId('task-mode-composer');
    const replyEnterBtn = screen.getByTestId('task-mode-composer-enter-session');
    const replyFooter = replyDialog.querySelector('.global-task-composer-footer')!;
    expect(replyFooter.contains(replyEnterBtn)).toBe(true);
    expect(replyFooter.contains(screen.getByTestId('task-mode-composer-voice-btn'))).toBe(true);
    expect(replyFooter.contains(screen.getByTestId('task-mode-composer-send-btn'))).toBe(true);
    fireEvent.click(replyEnterBtn);
    expect(screen.queryByTestId('task-mode-composer')).toBeNull();
    expect(onJumpToSession).toHaveBeenNthCalledWith(1, 'srv-1', 'deck_imcodes_brain', {
      taskId: 'tsk_pair_1',
      title: 'Build Global View',
      status: 'in_audit',
    });

    // 2. + Add / Dispatch modal: Open session button lives in the footer for selected server+Brain
    fireEvent.click(screen.getByTestId('task-mode-add-brain-btn'));
    const addModal = screen.getByTestId('task-mode-add-modal');
    const addEnterBtn = screen.getByTestId('task-mode-add-enter-session') as HTMLButtonElement;
    const addFooter = addModal.querySelector('.global-task-composer-footer')!;
    expect(addFooter.contains(addEnterBtn)).toBe(true);
    expect(addFooter.contains(screen.getByTestId('task-mode-add-voice-btn'))).toBe(true);
    expect(addFooter.contains(screen.getByTestId('task-mode-add-submit-btn'))).toBe(true);
    expect(addEnterBtn.disabled).toBe(false);

    const srvSelect = screen.getByTestId('task-mode-add-server-select') as HTMLSelectElement;
    await waitFor(() => expect(srvSelect.value).toBe('srv-1'));
    await act(async () => {
      srvSelect.value = 'srv-2';
      srvSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect((screen.getByTestId('task-mode-add-brain-select') as HTMLSelectElement).value).toBe('deck_gpu_brain'));
    fireEvent.click(screen.getByTestId('task-mode-add-pin-toggle'));

    // Clicking Open session from + Add / Dispatch closes modal and jumps to srv-2/deck_gpu_brain
    fireEvent.click(addEnterBtn);
    expect(screen.queryByTestId('task-mode-add-modal')).toBeNull();
    expect(onJumpToSession).toHaveBeenNthCalledWith(2, 'srv-2', 'deck_gpu_brain');

    // 3. Pinned Brain pill -> Quick Dispatch composer mode: footer button closes modal and jumps to session
    fireEvent.click(screen.getByTestId('task-mode-brain-pill-srv-2-deck_gpu_brain'));
    const dispatchDialog = screen.getByTestId('task-mode-composer');
    const dispatchEnterBtn = screen.getByTestId('task-mode-composer-enter-session');
    expect(dispatchDialog.querySelector('.global-task-composer-footer')!.contains(dispatchEnterBtn)).toBe(true);
    fireEvent.click(dispatchEnterBtn);
    expect(screen.queryByTestId('task-mode-composer')).toBeNull();
    expect(onJumpToSession).toHaveBeenNthCalledWith(3, 'srv-2', 'deck_gpu_brain');
  });

  it('disables the Open session button in Add / Dispatch modal when the selected server has no Brain', async () => {
    const { ws } = await mountWithSnapshot();
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: 20_000,
        servers: [
          { id: 'srv-empty', name: 'empty-host', online: true },
        ],
        brains: [],
        tasks: [],
      });
    });
    fireEvent.click(screen.getByTestId('task-mode-add-brain-btn'));
    const addEnterBtn = screen.getByTestId('task-mode-add-enter-session') as HTMLButtonElement;
    expect(addEnterBtn.disabled).toBe(true);
  });

  it('supports horizontal swipe-left with confirmation to cancel an active task while ignoring vertical scroll and partial swipes', async () => {
    const closeCalls: Array<{ url: string; body: unknown }> = [];
    fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(GLOBAL_TASK_TICKET_PATH)) {
        return new Response(JSON.stringify({ ticket: 'gt-ticket' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/task-pairs/') && url.endsWith('/close')) {
        closeCalls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
        return new Response(JSON.stringify({
          ok: true,
          taskId: 'tsk_pair_1',
          status: 'cancelled',
          updatedAt: Date.now(),
          endedAt: Date.now(),
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await mountWithSnapshot();
    const card = screen.getByTestId('task-mode-card-tsk_pair_1');
    expect(card.getAttribute('data-task-card-swipeable')).toBe('true');

    // Right-edge touches inside .global-task-mode-overlay yield to Task Mode exit instead of dragging card cancel
    const overlayHost = card.parentElement!;
    overlayHost.classList.add('global-task-mode-overlay');
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true, writable: true });
    try {
      fireEvent.touchStart(card, { touches: [{ clientX: 360, clientY: 200 }] });
      fireEvent.touchMove(card, { touches: [{ clientX: 250, clientY: 202 }] });
      fireEvent.touchEnd(card);
      expect(screen.queryByTestId('task-mode-swipe-cancel-tsk_pair_1')).toBeNull();
      expect(screen.queryByTestId('task-pair-close-confirm-dialog')).toBeNull();
    } finally {
      overlayHost.classList.remove('global-task-mode-overlay');
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true });
    }

    // 1. Vertical scroll gesture (dy > dx) must never trigger swipe cancel or modal
    fireEvent.touchStart(card, { touches: [{ clientX: 200, clientY: 200 }] });
    fireEvent.touchMove(card, { touches: [{ clientX: 185, clientY: 110 }] });
    fireEvent.touchEnd(card);
    expect(screen.queryByTestId('task-mode-swipe-cancel-tsk_pair_1')).toBeNull();
    expect(screen.queryByTestId('task-pair-close-confirm-dialog')).toBeNull();
    expect(closeCalls).toHaveLength(0);

    // 2. Tiny horizontal nudge (<40px) snaps back cleanly without revealing or confirming
    fireEvent.touchStart(card, { touches: [{ clientX: 200, clientY: 200 }] });
    fireEvent.touchMove(card, { touches: [{ clientX: 175, clientY: 202 }] });
    fireEvent.touchEnd(card);
    expect(screen.queryByTestId('task-mode-swipe-cancel-tsk_pair_1')).toBeNull();
    expect(screen.queryByTestId('task-pair-close-confirm-dialog')).toBeNull();

    // 3. Moderate swipe (55px) reveals Cancel button without auto-cancelling
    fireEvent.touchStart(card, { touches: [{ clientX: 200, clientY: 200 }] });
    fireEvent.touchMove(card, { touches: [{ clientX: 145, clientY: 202 }] });
    fireEvent.touchEnd(card);
    const swipeBtn = screen.getByTestId('task-mode-swipe-cancel-tsk_pair_1');
    expect(closeCalls).toHaveLength(0);

    // Tapping revealed button opens confirmation dialog; Keep dismisses without API call
    fireEvent.click(swipeBtn);
    expect(screen.getByTestId('task-pair-close-confirm-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('task-pair-close-keep-btn'));
    expect(screen.queryByTestId('task-pair-close-confirm-dialog')).toBeNull();
    expect(closeCalls).toHaveLength(0);

    // 4. Full swipe left (>=88px) opens confirmation dialog; Confirm cancels the task
    fireEvent.touchStart(card, { touches: [{ clientX: 220, clientY: 200 }] });
    fireEvent.touchMove(card, { touches: [{ clientX: 120, clientY: 202 }] });
    fireEvent.touchEnd(card);
    expect(screen.getByTestId('task-pair-close-confirm-dialog')).toBeTruthy();
    expect(closeCalls).toHaveLength(0);

    fireEvent.click(screen.getByTestId('task-pair-close-confirm-btn'));
    await waitFor(() => expect(closeCalls).toHaveLength(1));
    expect(closeCalls[0]).toEqual({
      url: 'http://localhost:3000/api/server/srv-1/task-pairs/tsk_pair_1/close',
      body: { action: 'cancel' },
    });
    await waitFor(() => {
      expect(screen.queryByTestId('task-pair-close-confirm-dialog')).toBeNull();
      expect(screen.getByTestId('task-mode-card-tsk_pair_1').className).toContain('is-terminal');
    });
  });

  it('supports desktop right-click context menu on Task Mode cards with confirmation, terminal guard, and error display', async () => {
    const closeCalls: Array<{ url: string; body: unknown }> = [];
    let shouldFailOffline = true;
    fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(GLOBAL_TASK_TICKET_PATH)) {
        return new Response(JSON.stringify({ ticket: 'gt-ticket' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/task-pairs/') && url.endsWith('/close')) {
        closeCalls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
        if (shouldFailOffline) {
          return new Response(JSON.stringify({ ok: false, error: 'daemon_offline' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          ok: true,
          taskId: 'tsk_pair_1',
          status: 'cancelled',
          updatedAt: Date.now(),
          endedAt: Date.now(),
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await mountWithSnapshot();

    // Terminal card right-click offers Open session / Follow up, NOT Cancel task
    fireEvent.contextMenu(screen.getByTestId('task-mode-card-tsk_done_1'), { clientX: 120, clientY: 140 });
    expect(screen.getByTestId('task-pair-context-menu')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-ctx-cancel-tsk_done_1')).toBeNull();
    expect(screen.getByTestId('task-mode-ctx-open-tsk_done_1')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('task-pair-context-menu')).toBeNull();

    // Active card right-click opens Cancel task -> Confirm -> offline error stays in dialog -> retry succeeds
    fireEvent.contextMenu(screen.getByTestId('task-mode-card-tsk_pair_1'), { clientX: 140, clientY: 160 });
    fireEvent.click(screen.getByTestId('task-mode-ctx-cancel-tsk_pair_1'));
    expect(screen.getByTestId('task-pair-close-confirm-dialog')).toBeTruthy();

    fireEvent.click(screen.getByTestId('task-pair-close-confirm-btn'));
    await waitFor(() => expect(screen.getByTestId('task-pair-close-confirm-error').textContent).toContain('Daemon is offline'));
    expect(closeCalls).toHaveLength(1);

    shouldFailOffline = false;
    fireEvent.click(screen.getByTestId('task-pair-close-confirm-btn'));
    await waitFor(() => expect(screen.queryByTestId('task-pair-close-confirm-dialog')).toBeNull());
    expect(closeCalls).toHaveLength(2);
    expect(screen.getByTestId('task-mode-card-tsk_pair_1').className).toContain('is-terminal');
  });

  it('computes and renders compact 24h done count and average duration inline in the finished header row without affecting active section', async () => {
    const { computeTaskMode24hStats, GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const nowMs = 1_795_000_000_000;
    const hourMs = 60 * 60 * 1000;

    // 1. Pure helper edge cases: done only, 24h window, fallbacks, invalid/reversed timestamps
    expect(computeTaskMode24hStats([], nowMs)).toEqual({ completedCount: 0, avgDurationMs: null });
    const pureStats = computeTaskMode24hStats([
      {
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'p1',
        brainSession: 'b1',
        brainLabel: 'B1',
        taskId: 'd-1',
        title: 'Done with startedAt/endedAt',
        status: 'done',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 1, audited: 1 },
        createdAt: nowMs - 3 * hourMs,
        startedAt: nowMs - 2 * hourMs,
        endedAt: nowMs - 2 * hourMs + 60_000,
        updatedAt: nowMs - 2 * hourMs + 60_000,
        isTerminal: true,
        needsAttention: false,
      },
      {
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'p1',
        brainSession: 'b1',
        brainLabel: 'B1',
        taskId: 'd-2',
        title: 'Done fallback createdAt/updatedAt',
        status: 'done',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 1, audited: 1 },
        createdAt: nowMs - hourMs,
        updatedAt: nowMs - hourMs + 120_000,
        isTerminal: true,
        needsAttention: false,
      },
      {
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'p1',
        brainSession: 'b1',
        brainLabel: 'B1',
        taskId: 'd-reversed',
        title: 'Done reversed ts excluded from avg only',
        status: 'done',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 1, audited: 1 },
        createdAt: nowMs - 30_000,
        startedAt: nowMs - 10_000,
        endedAt: nowMs - 20_000,
        updatedAt: nowMs - 20_000,
        isTerminal: true,
        needsAttention: false,
      },
      {
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'p1',
        brainSession: 'b1',
        brainLabel: 'B1',
        taskId: 'c-1',
        title: 'Cancelled ignored',
        status: 'cancelled',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 0, audited: 0 },
        createdAt: nowMs - 90_000,
        startedAt: nowMs - 80_000,
        endedAt: nowMs - 10_000,
        updatedAt: nowMs - 10_000,
        isTerminal: true,
        needsAttention: false,
      },
      {
        serverId: 'srv-1',
        serverName: 'M3',
        serverOnline: true,
        projectName: 'p1',
        brainSession: 'b1',
        brainLabel: 'B1',
        taskId: 'd-old',
        title: 'Done >24h old ignored',
        status: 'done',
        flags: [],
        round: 1,
        checklist: { total: 1, implemented: 1, audited: 1 },
        createdAt: nowMs - 30 * hourMs,
        startedAt: nowMs - 30 * hourMs,
        endedAt: nowMs - 25 * hourMs,
        updatedAt: nowMs - 25 * hourMs,
        isTerminal: true,
        needsAttention: false,
      },
    ], nowMs);
    expect(pureStats).toEqual({ completedCount: 3, avgDurationMs: 90_000 });

    // 2. Component rendering inline inside finished section (even while collapsed)
    vi.setSystemTime(nowMs);
    render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} />);
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: nowMs,
        servers: [
          { id: 'srv-1', name: 'M3-Mac', online: true },
          { id: 'srv-2', name: 'Linux-GPU', online: true },
        ],
        brains: [],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 't-active',
            title: 'Active task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 1, audited: 0 },
            createdAt: nowMs - 10_000,
            updatedAt: nowMs - 5_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 't-done-1',
            title: 'Done 60s',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 2, audited: 2 },
            createdAt: nowMs - 70_000,
            startedAt: nowMs - 65_000,
            endedAt: nowMs - 5_000,
            updatedAt: nowMs - 5_000,
            isTerminal: true,
            needsAttention: false,
          },
          {
            serverId: 'srv-2',
            serverName: 'Linux-GPU',
            serverOnline: true,
            projectName: 'trainer',
            brainSession: 'deck_gpu_brain',
            brainLabel: 'GPU Brain',
            taskId: 't-done-2',
            title: 'Done 120s',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 2, audited: 2 },
            createdAt: nowMs - 130_000,
            updatedAt: nowMs - 10_000,
            isTerminal: true,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 't-cancelled',
            title: 'Cancelled task',
            status: 'cancelled',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowMs - 60_000,
            startedAt: nowMs - 50_000,
            endedAt: nowMs - 10_000,
            updatedAt: nowMs - 10_000,
            isTerminal: true,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 't-old-done',
            title: 'Old done >24h',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 1 },
            createdAt: nowMs - 30 * hourMs,
            startedAt: nowMs - 30 * hourMs,
            endedAt: nowMs - 26 * hourMs,
            updatedAt: nowMs - 26 * hourMs,
            isTerminal: true,
            needsAttention: false,
          },
        ],
      });
    });

    const activeSection = screen.getByTestId('task-mode-active-section');
    const finishedSection = screen.getByTestId('task-mode-finished-section');
    const toggleBtn = screen.getByTestId('task-mode-finished-toggle');
    const statsEl = screen.getByTestId('task-mode-24h-stats');
    expect(finishedSection.contains(statsEl)).toBe(true);
    expect(activeSection.contains(statsEl)).toBe(false);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    // Fallback client calculation across 4 windows:
    // h24: t-done-1 (60s) + t-done-2 (120s) -> 2, avg 1m 30s (1m30s)
    // h48/w1/m1: + t-old-done (4h) -> 3, avg (60 + 120 + 14400)/3 = 4860s = 1h21m
    expect(screen.getByTestId('task-mode-stat-h24').textContent).toBe('24h 2·1m30s');
    expect(screen.getByTestId('task-mode-stat-h48').textContent).toBe('· 48h 3·1h21m');
    expect(screen.getByTestId('task-mode-stat-w1').textContent).toBe('· 1w 3·1h21m');
    expect(screen.getByTestId('task-mode-stat-m1').textContent).toBe('· 1m 3·1h21m');

    // Remains visible inline in the header row when finished section is collapsed
    fireEvent.click(toggleBtn);
    expect(screen.getByTestId('task-mode-finished-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('task-mode-stat-h24').textContent).toBe('24h 2·1m30s');

    // Server-provided snapshot.stats overrides client 48h fallback for accurate 1w/1m metrics
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: nowMs,
        servers: [{ id: 'srv-1', name: 'M3-Mac', online: true }],
        brains: [],
        stats: {
          h24: { completedCount: 5, avgDurationMs: 240_000 },
          h48: { completedCount: 12, avgDurationMs: 360_000 },
          w1: { completedCount: 30, avgDurationMs: 480_000 },
          m1: { completedCount: 90, avgDurationMs: 540_000 },
        },
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 't-done-1',
            title: 'Recent done',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 1 },
            createdAt: nowMs - 60_000,
            updatedAt: nowMs - 10_000,
            isTerminal: true,
            needsAttention: false,
          },
        ],
      });
    });
    expect(screen.getByTestId('task-mode-stat-h24').textContent).toBe('24h 5·4m');
    expect(screen.getByTestId('task-mode-stat-h48').textContent).toBe('· 48h 12·6m');
    expect(screen.getByTestId('task-mode-stat-w1').textContent).toBe('· 1w 30·8m');
    expect(screen.getByTestId('task-mode-stat-m1').textContent).toBe('· 1m 90·9m');

    // Showing only cancelled-or-old leaves compact 0 counts without NaN/avg
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: nowMs,
        servers: [{ id: 'srv-1', name: 'M3-Mac', online: true }],
        brains: [],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 't-cancelled-only',
            title: 'Cancelled only',
            status: 'cancelled',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: nowMs - 60_000,
            updatedAt: nowMs - 10_000,
            isTerminal: true,
            needsAttention: false,
          },
        ],
      });
    });
    expect(screen.getByTestId('task-mode-stat-h24').textContent).toBe('24h 0');
    expect(screen.getByTestId('task-mode-stat-h48').textContent).toBe('· 48h 0');
    expect(screen.getByTestId('task-mode-stat-w1').textContent).toBe('· 1w 0');
    expect(screen.getByTestId('task-mode-stat-m1').textContent).toBe('· 1m 0');
  });

  it('renders compact last-2-segment executor and auditor models inline in card meta with full hover titles and none/missing guards', async () => {
    const { formatTaskCardModels, GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');

    expect(formatTaskCardModels('claude-opus-4-6-high', 'gpt-6.2-sol', 'deck_sub_aud')).toEqual({
      label: 'opus-4.6 / 6.2-sol',
      title: 'claude-opus-4-6-high / gpt-6.2-sol',
    });
    expect(formatTaskCardModels('sonnet', 'o3', 'deck_sub_aud')).toEqual({
      label: 'sonnet / o3',
      title: 'sonnet / o3',
    });
    expect(formatTaskCardModels('gpt-5.4-mini', 'none', 'none')).toEqual({
      label: '5.4-mini',
      title: 'gpt-5.4-mini',
    });
    expect(formatTaskCardModels('gpt-5.4-mini', '__none__', '__none__')).toEqual({
      label: '5.4-mini',
      title: 'gpt-5.4-mini',
    });
    expect(formatTaskCardModels(undefined, '__none__', '__none__')).toBeNull();
    expect(formatTaskCardModels(undefined, undefined, undefined)).toBeNull();

    const nowMs = Date.now();
    render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} />);
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: nowMs,
        servers: [{ id: 'srv-1', name: 'M3-Mac', online: true }],
        brains: [],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 't-both-models',
            title: 'Pair with both models',
            status: 'working',
            flags: [],
            round: 2,
            checklist: { total: 2, implemented: 1, audited: 0 },
            executorModel: 'claude-opus-4-6-high',
            auditorModel: 'gpt-6.2-sol',
            auditor: 'deck_sub_aud',
            createdAt: nowMs - 10_000,
            updatedAt: nowMs - 1_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 't-short-models',
            title: 'Pair with short models',
            status: 'in_audit',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 0 },
            executorModel: 'sonnet',
            auditorModel: 'o3',
            auditor: 'deck_sub_aud',
            createdAt: nowMs - 20_000,
            updatedAt: nowMs - 2_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 't-no-auditor',
            title: 'No auditor task',
            status: 'working',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            executorModel: 'gpt-5.4-mini',
            auditorModel: '__none__',
            auditor: '__none__',
            createdAt: nowMs - 30_000,
            updatedAt: nowMs - 3_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_imcodes_brain',
            brainLabel: 'IM Brain',
            taskId: 't-no-models',
            title: 'Legacy task without models',
            status: 'queued',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: nowMs - 40_000,
            updatedAt: nowMs - 4_000,
            isTerminal: false,
            needsAttention: false,
          },
        ],
      });
    });

    const bothEl = screen.getByTestId('task-mode-models-t-both-models');
    expect(bothEl.textContent).toBe('opus-4.6 / 6.2-sol');
    expect(bothEl.getAttribute('title')).toBe('claude-opus-4-6-high / gpt-6.2-sol');
    expect(screen.getByTestId('task-mode-card-t-both-models').querySelector('.global-task-card-meta')?.contains(bothEl)).toBe(true);

    const shortEl = screen.getByTestId('task-mode-models-t-short-models');
    expect(shortEl.textContent).toBe('sonnet / o3');
    expect(shortEl.getAttribute('title')).toBe('sonnet / o3');

    const noAudEl = screen.getByTestId('task-mode-models-t-no-auditor');
    expect(noAudEl.textContent).toBe('5.4-mini');
    expect(noAudEl.getAttribute('title')).toBe('gpt-5.4-mini');

    expect(screen.queryByTestId('task-mode-models-t-no-models')).toBeNull();
  });

  it('toggles TTS quick settings popover cleanly above Task Mode and switches cleanly with server filter dropdown', async () => {
    await mountWithSnapshot();

    const ttsBtn = screen.getByTestId('task-mode-tts-settings-btn');
    const filterBtn = screen.getByTestId('task-mode-server-filter-btn');

    // Opening TTS settings portals popover into document.body
    fireEvent.click(ttsBtn);
    const popover = screen.getByTestId('chat-tts-settings-popover');
    expect(popover).toBeTruthy();
    expect(document.body.contains(popover)).toBe(true);
    expect(ttsBtn.getAttribute('aria-expanded')).toBe('true');

    // Clicking server filter opens menu and closes TTS settings popover via outside pointerdown
    fireEvent.pointerDown(filterBtn, { bubbles: true });
    fireEvent.click(filterBtn);
    expect(screen.getByTestId('task-mode-server-filter-menu')).toBeTruthy();
    expect(screen.queryByTestId('chat-tts-settings-popover')).toBeNull();
    expect(filterBtn.getAttribute('aria-expanded')).toBe('true');

    // Clicking TTS settings while server menu is open closes server menu and opens popover
    fireEvent.pointerDown(ttsBtn, { bubbles: true });
    fireEvent.click(ttsBtn);
    expect(screen.getByTestId('chat-tts-settings-popover')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-server-filter-menu')).toBeNull();

    // Clicking TTS settings again closes popover cleanly
    fireEvent.pointerDown(ttsBtn, { bubbles: true });
    fireEvent.click(ttsBtn);
    expect(screen.queryByTestId('chat-tts-settings-popover')).toBeNull();
    expect(ttsBtn.getAttribute('aria-expanded')).toBe('false');
  });

  it('enlarges desktop active cards via @media (min-width: 721px), exposes running-only metadata without duplication on expand, and keeps mobile <= 720px unchanged', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const onJumpToSession = vi.fn();
    render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={onJumpToSession} />);
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    const now = Date.now();

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [{ id: 'srv-1', name: 'M3-Ultra-Workstation', online: true }],
        brains: [],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Ultra-Workstation',
            serverOnline: true,
            projectName: 'imcodes-core',
            brainSession: 'deck_cd_brain',
            brainLabel: 'MainBrain',
            taskId: 'tsk_run_dense',
            title: 'Unwrapped very long desktop active task title that must remain completely readable without truncation',
            status: 'working',
            flags: ['blocked'],
            round: 2,
            checklist: { total: 4, implemented: 2, audited: 1 },
            executor: 'deck_sub_exec',
            executorLabel: 'CxExec',
            auditor: 'deck_sub_aud',
            auditorLabel: 'SolAud',
            executorModel: 'gpt-6.2-codex',
            auditorModel: 'gpt-6.2-sol',
            createdAt: now - 120_000,
            updatedAt: now - 15_000,
            isTerminal: false,
            needsAttention: true,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Ultra-Workstation',
            serverOnline: true,
            projectName: 'imcodes-core',
            brainSession: 'deck_cd_brain',
            brainLabel: 'MainBrain',
            taskId: 'tsk_term_compact',
            title: 'Finished task remains compact',
            status: 'done',
            flags: ['needs_input'],
            round: 1,
            checklist: { total: 2, implemented: 2, audited: 2 },
            executorLabel: 'CxExec',
            auditorLabel: 'SolAud',
            createdAt: now - 300_000,
            updatedAt: now - 60_000,
            isTerminal: true,
            needsAttention: false,
          },
        ],
      });
    });

    const activeSection = screen.getByTestId('task-mode-active-section');
    const activeGrid = activeSection.querySelector('.global-task-mode-grid');
    expect(activeGrid?.className).toContain('is-active-grid');

    // Recent finished section renders expanded by default with finished grid class and no running meta strip on terminal cards
    const finishedSection = screen.getByTestId('task-mode-finished-section');
    const finishedGrid = finishedSection.querySelector('.global-task-mode-grid');
    expect(finishedGrid?.className).toContain('is-finished-grid');
    expect(screen.queryByTestId('task-mode-running-meta-tsk_term_compact')).toBeNull();

    // Active running card surfaces executor, auditor, project (!= brainLabel), relative time, inline action buttons, and flag chips before expand
    const runningMeta = screen.getByTestId('task-mode-running-meta-tsk_run_dense');
    expect(runningMeta.textContent).toContain('Executor: CxExec');
    expect(runningMeta.textContent).toContain('Auditor: SolAud');
    expect(runningMeta.textContent).toContain('Project: imcodes-core');
    expect(runningMeta.textContent).toContain('Blocked');
    expect(runningMeta.textContent).toMatch(/\d{1,2}:\d{2}/);
    expect(screen.queryByTestId('task-mode-details-tsk_run_dense')).toBeNull();

    const runningBar = runningMeta.querySelector('.global-task-desktop-running-bar');
    expect(runningBar).not.toBeNull();
    expect(runningBar?.querySelector('.global-task-desktop-running-row')).not.toBeNull();
    const runningBriefBtn = screen.getByTestId('task-mode-running-brief-tsk_run_dense');
    const runningJumpBtn = screen.getByTestId('task-mode-running-jump-tsk_run_dense');
    expect(runningBriefBtn.closest('.global-task-desktop-running-actions')?.parentElement).toBe(runningBar);
    expect(runningJumpBtn.closest('.global-task-desktop-running-actions')?.parentElement).toBe(runningBar);
    expect(runningBriefBtn.className).toContain('is-compact');
    expect(runningJumpBtn.className).toContain('is-compact');
    expect(screen.queryByTestId('task-mode-running-brief-tsk_term_compact')).toBeNull();
    expect(screen.queryByTestId('task-mode-running-jump-tsk_term_compact')).toBeNull();

    // Clicking desktop inline buttons opens brief modal or jumps to session without expanding the card
    fireEvent.click(runningBriefBtn);
    expect(screen.getByTestId('global-task-brief-hud')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-details-tsk_run_dense')).toBeNull();
    fireEvent.click(screen.getByTestId('global-task-brief-hud-close'));
    expect(screen.queryByTestId('global-task-brief-hud')).toBeNull();

    fireEvent.click(runningJumpBtn);
    expect(onJumpToSession).toHaveBeenCalledWith('srv-1', 'deck_cd_brain', {
      taskId: 'tsk_run_dense',
      title: 'Unwrapped very long desktop active task title that must remain completely readable without truncation',
      status: 'working',
    });
    expect(screen.queryByTestId('task-mode-details-tsk_run_dense')).toBeNull();

    // Clicking active card expands full details and hides running-meta strip so rows/actions/flags are never duplicated
    fireEvent.click(screen.getByTestId('task-mode-card-tsk_run_dense'));
    expect(screen.queryByTestId('task-mode-running-meta-tsk_run_dense')).toBeNull();
    expect(screen.queryByTestId('task-mode-running-brief-tsk_run_dense')).toBeNull();
    expect(screen.queryByTestId('task-mode-running-jump-tsk_run_dense')).toBeNull();
    const details = screen.getByTestId('task-mode-details-tsk_run_dense');
    expect(details.textContent).toContain('Executor: CxExec');
    expect(details.textContent).toContain('Auditor: SolAud');
    expect(screen.getByTestId('task-mode-detail-brief-tsk_run_dense')).toBeTruthy();
    expect(screen.getByTestId('task-mode-jump-tsk_run_dense')).toBeTruthy();

    // CSS contract: desktop overrides strictly scoped to @media (min-width: 721px), mobile @media (max-width: 720px) unchanged
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const css = readStylesheetWithImports(resolve(process.cwd().endsWith('/web') ? process.cwd() : resolve(process.cwd(), 'web'), 'src/styles.css'));
    expect(css).toMatch(/\.global-task-desktop-running-meta\s*\{\s*display:\s*none;\s*\}/s);
    const desktopBlock = extractMediaBlockContaining(css, '@media (min-width: 721px)', '.global-task-mode-');
    expect(desktopBlock).toMatch(/\.global-task-mode-grid\.is-active-grid\s*\{[^}]*minmax\(min\(460px,\s*100%\),\s*1fr\)/s);
    expect(desktopBlock).toMatch(/\.global-task-mode-grid\.is-finished-grid\s*\{[^}]*minmax\(min\(380px,\s*100%\),\s*1fr\)/s);
    expect(desktopBlock).toMatch(/\.global-task-card-meta\s*\{[^}]*flex-wrap:\s*wrap;[^}]*overflow:\s*visible;/s);
    expect(desktopBlock).toMatch(/\.global-task-card:not\(\.is-terminal\)\s+\.global-task-card-title\s*\{[^}]*-webkit-line-clamp:\s*unset;[^}]*overflow:\s*visible;/s);
    expect(desktopBlock).toMatch(/\.global-task-card:not\(\.is-terminal\)\s+\.global-task-live-summary\s*\{[^}]*-webkit-line-clamp:\s*3;/s);
    expect(desktopBlock).toMatch(/\.global-task-card:not\(\.is-terminal\)\s+\.global-task-brain-preview-text\s*\{[^}]*-webkit-line-clamp:\s*3;/s);
    expect(desktopBlock).toMatch(/\.global-task-desktop-running-meta\s*\{[^}]*display:\s*flex;/s);
    expect(desktopBlock).toMatch(/\.global-task-desktop-running-bar\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*space-between;/s);
    expect(desktopBlock).toMatch(/\.global-task-desktop-running-actions\s*\{[^}]*display:\s*inline-flex;/s);
    expect(desktopBlock).toMatch(/\.global-task-card\s+\.global-task-brief-detail-btn\.is-compact,\s*\.global-task-card\s+\.global-task-jump-btn\.is-compact\s*\{[^}]*white-space:\s*nowrap;/s);
  });

  it('displays waiting_dependencies and paused status badges along with resolved upstream dependency titles and notes', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const now = Date.now();
    render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [{ id: 'srv-1', name: 'M3-Mac', online: true }],
        brains: [{
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          sessionName: 'deck_cd_brain',
          projectName: 'imcodes',
          label: 'CodeDeck',
          state: 'running',
          agentType: 'claude-code',
        }],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_up_live',
            title: 'Live Upstream Feature',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 1, audited: 0 },
            createdAt: now - 120_000,
            updatedAt: now - 10_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_waiting_dep',
            title: 'Dependent Release Task',
            status: 'queued',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            scheduling: {
              dependsOn: ['tsk_up_live', 'tsk_up_archived'],
              dependencyTitles: {
                tsk_up_live: 'Stale Upstream Placeholder',
                tsk_up_archived: 'Archived Upstream Migration',
              },
              note: 'Runs after upstream merge',
            },
            createdAt: now - 110_000,
            updatedAt: now - 8_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_manual_pause',
            title: 'Manually Paused Task',
            status: 'paused',
            flags: [],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            scheduling: {
              manual: true,
              note: 'Awaiting maintenance slot',
            },
            createdAt: now - 100_000,
            updatedAt: now - 5_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_plain_queued',
            title: 'Plain Queued Task',
            status: 'queued',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 90_000,
            updatedAt: now - 4_000,
            isTerminal: false,
            needsAttention: false,
          },
        ],
      });
    });

    const waitingCard = screen.getByTestId('task-mode-card-tsk_waiting_dep');
    expect(waitingCard.querySelector('.global-task-status-badge')?.textContent).toBe('Waiting for dependencies');
    expect(waitingCard.querySelector('.global-task-status-badge')?.className).toContain('is-queued');
    const depMeta = screen.getByTestId('task-mode-scheduling-tsk_waiting_dep');
    // Prefers live upstream task title from state.tasks and falls back to dependencyTitles for archived upstream
    expect(depMeta.textContent).toContain('Waiting for: Live Upstream Feature, Archived Upstream Migration');
    expect(depMeta.textContent).toContain('Runs after upstream merge');

    const pausedCard = screen.getByTestId('task-mode-card-tsk_manual_pause');
    expect(pausedCard.querySelector('.global-task-status-badge')?.textContent).toBe('Paused');
    expect(screen.getByTestId('task-mode-scheduling-tsk_manual_pause').textContent).toContain('Awaiting maintenance slot');

    const plainQueuedCard = screen.getByTestId('task-mode-card-tsk_plain_queued');
    expect(plainQueuedCard.querySelector('.global-task-status-badge')?.textContent).toBe('Queued');
    expect(screen.queryByTestId('task-mode-scheduling-tsk_plain_queued')).toBeNull();
    expect(screen.queryByTestId('task-mode-scheduling-tsk_up_live')).toBeNull();

    // When dependency task is resumed into working, waiting metadata is removed cleanly
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'CodeDeck',
          taskId: 'tsk_waiting_dep',
          title: 'Dependent Release Task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 0, implemented: 0, audited: 0 },
          createdAt: now - 110_000,
          updatedAt: now,
          isTerminal: false,
          needsAttention: false,
        },
      });
    });
    const resumedCard = screen.getByTestId('task-mode-card-tsk_waiting_dep');
    expect(resumedCard.querySelector('.global-task-status-badge')?.textContent).toBe('Working');
    expect(screen.queryByTestId('task-mode-scheduling-tsk_waiting_dep')).toBeNull();
  });

  it('shows pause/dependency state on non-queued working/in_audit cards and marks completed dependencies step-by-step without treating passed/cancelled as done', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const now = Date.now();
    render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [
          { id: 'srv-1', name: 'M3-Mac', online: true },
          { id: 'srv-2', name: 'Linux-GPU', online: true },
        ],
        brains: [{
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          sessionName: 'deck_cd_brain',
          projectName: 'imcodes',
          label: 'CodeDeck',
          state: 'running',
          agentType: 'claude-code',
        }],
        tasks: [
          {
            serverId: 'srv-2',
            serverName: 'Linux-GPU',
            serverOnline: true,
            projectName: 'other',
            brainSession: 'deck_gpu_brain',
            brainLabel: 'GPU Brain',
            // Same taskId on another server is done, must NOT affect srv-1 dependency status
            taskId: 'tsk_dep_a',
            title: 'Other server done task',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 150_000,
            updatedAt: now - 20_000,
            isTerminal: true,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_dep_a',
            title: 'Upstream Auth Fix',
            status: 'passed',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 1 },
            createdAt: now - 140_000,
            updatedAt: now - 10_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_dep_b',
            title: 'Upstream DB Migration',
            status: 'cancelled',
            flags: [],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 130_000,
            updatedAt: now - 9_000,
            isTerminal: true,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_working_paused_card',
            title: 'Working pair manually paused',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            scheduling: {
              manual: true,
              note: 'Pause active work cleanly',
            },
            createdAt: now - 120_000,
            updatedAt: now - 8_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_two_deps_child',
            title: 'Downstream Integration Task',
            status: 'in_audit',
            flags: [],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            scheduling: {
              dependsOn: ['tsk_dep_a', 'tsk_dep_b'],
              dependencyTitles: {
                tsk_dep_a: 'Fallback A',
                tsk_dep_b: 'Fallback B',
              },
            },
            createdAt: now - 110_000,
            updatedAt: now - 7_000,
            isTerminal: false,
            needsAttention: false,
          },
        ],
      });
    });

    // `working` pair with manual pause displays Paused badge (and queued tone) + note
    const workingPausedCard = screen.getByTestId('task-mode-card-tsk_working_paused_card');
    expect(workingPausedCard.querySelector('.global-task-status-badge')?.textContent).toBe('Paused');
    expect(workingPausedCard.querySelector('.global-task-status-badge')?.className).toContain('is-queued');
    expect(screen.getByTestId('task-mode-scheduling-tsk_working_paused_card').textContent).toContain('Pause active work cleanly');

    // `in_audit` pair with two non-done dependencies (`passed` and `cancelled`) still waits for BOTH
    const childCard = screen.getByTestId('task-mode-card-tsk_two_deps_child');
    expect(childCard.querySelector('.global-task-status-badge')?.textContent).toBe('Waiting for dependencies');
    expect(screen.getByTestId('task-mode-scheduling-deps-tsk_two_deps_child').textContent).toBe('Waiting for: Upstream Auth Fix, Upstream DB Migration');
    expect(screen.queryByTestId('task-mode-scheduling-done-tsk_two_deps_child')).toBeNull();

    // First dependency transitions to `done` while second remains `in_audit` -> distinguishes Done vs Waiting
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'CodeDeck',
          taskId: 'tsk_dep_a',
          title: 'Upstream Auth Fix',
          status: 'done',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 1, audited: 1 },
          createdAt: now - 140_000,
          updatedAt: now - 2_000,
          isTerminal: true,
          needsAttention: false,
        },
      });
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'CodeDeck',
          taskId: 'tsk_dep_b',
          title: 'Upstream DB Migration',
          status: 'in_audit',
          flags: [],
          round: 1,
          checklist: { total: 0, implemented: 0, audited: 0 },
          createdAt: now - 130_000,
          updatedAt: now - 2_000,
          isTerminal: false,
          needsAttention: false,
        },
      });
    });

    expect(screen.getByTestId('task-mode-scheduling-deps-tsk_two_deps_child').textContent).toBe('Waiting for: Upstream DB Migration');
    expect(screen.getByTestId('task-mode-scheduling-done-tsk_two_deps_child').textContent).toBe('✓ Upstream Auth Fix (Done)');

    // Second dependency also transitions to `done` while downstream task resumes with cleared scheduling
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'CodeDeck',
          taskId: 'tsk_dep_b',
          title: 'Upstream DB Migration',
          status: 'done',
          flags: [],
          round: 1,
          checklist: { total: 0, implemented: 0, audited: 0 },
          createdAt: now - 130_000,
          updatedAt: now - 1_000,
          isTerminal: true,
          needsAttention: false,
        },
      });
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'CodeDeck',
          taskId: 'tsk_working_paused_card',
          title: 'Working pair manually paused',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 0, implemented: 0, audited: 0 },
          createdAt: now - 120_000,
          updatedAt: now,
          isTerminal: false,
          needsAttention: false,
        },
      });
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'CodeDeck',
          taskId: 'tsk_two_deps_child',
          title: 'Downstream Integration Task',
          status: 'in_audit',
          flags: [],
          round: 1,
          checklist: { total: 0, implemented: 0, audited: 0 },
          createdAt: now - 110_000,
          updatedAt: now,
          isTerminal: false,
          needsAttention: false,
        },
      });
    });

    expect(screen.getByTestId('task-mode-card-tsk_working_paused_card').querySelector('.global-task-status-badge')?.textContent).toBe('Working');
    expect(screen.queryByTestId('task-mode-scheduling-tsk_working_paused_card')).toBeNull();
    expect(screen.getByTestId('task-mode-card-tsk_two_deps_child').querySelector('.global-task-status-badge')?.textContent).toBe('In audit');
    expect(screen.queryByTestId('task-mode-scheduling-tsk_two_deps_child')).toBeNull();
  });

  it('shows Paused/Waiting for dependencies ahead of blocked/needs_input flags while keeping flag chips, and keeps aged-out done deps marked Done via completedDepIds fallback', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const now = Date.now();
    render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [{ id: 'srv-1', name: 'M3-Mac', online: true }],
        brains: [{
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          sessionName: 'deck_cd_brain',
          projectName: 'imcodes',
          label: 'CodeDeck',
          state: 'running',
          agentType: 'claude-code',
        }],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_paused_blocked_no_note',
            title: 'Manually paused task with blocked flag and no note',
            status: 'working',
            flags: ['blocked'],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            scheduling: {
              manual: true,
            },
            createdAt: now - 100_000,
            updatedAt: now - 5_000,
            isTerminal: false,
            needsAttention: true,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_dep_needs_input',
            title: 'Dependency wait with needs_input flag and aged-out done dep',
            status: 'queued',
            flags: ['needs_input'],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            scheduling: {
              // tsk_aged_done_a is NOT in snapshot.tasks (expired past 2d/50-row terminal window), only in completedDepIds + dependencyTitles
              dependsOn: ['tsk_aged_done_a', 'tsk_still_waiting_b'],
              completedDepIds: ['tsk_aged_done_a'],
              dependencyTitles: {
                tsk_aged_done_a: 'Aged Done Upstream A',
                tsk_still_waiting_b: 'Still Running Upstream B',
              },
            },
            createdAt: now - 90_000,
            updatedAt: now - 4_000,
            isTerminal: false,
            needsAttention: true,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_still_waiting_b',
            title: 'Still Running Upstream B',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 85_000,
            updatedAt: now - 3_000,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'CodeDeck',
            taskId: 'tsk_plain_blocked',
            title: 'Unpaused blocked task keeps Blocked badge',
            status: 'working',
            flags: ['blocked'],
            round: 1,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 80_000,
            updatedAt: now - 2_000,
            isTerminal: false,
            needsAttention: true,
          },
        ],
      });
    });

    // manual=true + flags=['blocked'] + no note -> Paused badge + independent Blocked flag chip
    const pausedBlockedCard = screen.getByTestId('task-mode-card-tsk_paused_blocked_no_note');
    expect(pausedBlockedCard.querySelector('.global-task-status-badge')?.textContent).toBe('Paused');
    expect(screen.getByTestId('task-mode-running-meta-tsk_paused_blocked_no_note').textContent).toContain('Blocked');

    // dependsOn + needs_input -> Waiting for dependencies badge + Needs input chip + aged-out done A stays Done while B waits
    const depNeedsInputCard = screen.getByTestId('task-mode-card-tsk_dep_needs_input');
    expect(depNeedsInputCard.querySelector('.global-task-status-badge')?.textContent).toBe('Waiting for dependencies');
    expect(screen.getByTestId('task-mode-running-meta-tsk_dep_needs_input').textContent).toContain('Needs input');
    expect(screen.getByTestId('task-mode-scheduling-deps-tsk_dep_needs_input').textContent).toBe('Waiting for: Still Running Upstream B');
    expect(screen.getByTestId('task-mode-scheduling-done-tsk_dep_needs_input').textContent).toBe('✓ Aged Done Upstream A (Done)');

    // No scheduling -> blocked flag priority preserved
    const plainBlockedCard = screen.getByTestId('task-mode-card-tsk_plain_blocked');
    expect(plainBlockedCard.querySelector('.global-task-status-badge')?.textContent).toBe('Blocked');

    // Continuous sequence: normal UPSERT on child (title/checklist update from compatible daemon after server enrichment)
    // preserves aged-out done A and still-waiting B, then final RESUME UPSERT clears scheduling cleanly
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'CodeDeck',
          taskId: 'tsk_dep_needs_input',
          title: 'Dependency wait with updated title & checklist',
          status: 'queued',
          flags: ['needs_input'],
          round: 0,
          checklist: { total: 3, implemented: 1, audited: 0 },
          scheduling: {
            dependsOn: ['tsk_aged_done_a', 'tsk_still_waiting_b'],
            completedDepIds: ['tsk_aged_done_a'],
            dependencyTitles: {
              tsk_aged_done_a: 'Aged Done Upstream A',
              tsk_still_waiting_b: 'Still Running Upstream B',
            },
          },
          createdAt: now - 90_000,
          updatedAt: now - 1_000,
          isTerminal: false,
          needsAttention: true,
        },
      });
    });
    expect(screen.getByTestId('task-mode-scheduling-deps-tsk_dep_needs_input').textContent).toBe('Waiting for: Still Running Upstream B');
    expect(screen.getByTestId('task-mode-scheduling-done-tsk_dep_needs_input').textContent).toBe('✓ Aged Done Upstream A (Done)');

    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_cd_brain',
          brainLabel: 'CodeDeck',
          taskId: 'tsk_dep_needs_input',
          title: 'Dependency wait with updated title & checklist',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 3, implemented: 1, audited: 0 },
          createdAt: now - 90_000,
          updatedAt: now,
          isTerminal: false,
          needsAttention: false,
        },
      });
    });
    expect(screen.getByTestId('task-mode-card-tsk_dep_needs_input').querySelector('.global-task-status-badge')?.textContent).toBe('Working');
    expect(screen.queryByTestId('task-mode-scheduling-tsk_dep_needs_input')).toBeNull();
  });

  it('renders a named virtual parent, nested groups and mixed subtree checkboxes', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} />);
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0]!;
    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: Date.now(),
        servers: [
          { id: 'srv-a', name: 'Alpha', online: true, groupId: 'mid', groupName: 'Middle', parentGroupId: 'root', parentGroupName: 'Root Group' },
          { id: 'srv-b', name: 'Beta', online: true, groupId: 'leaf', groupName: 'Leaf', parentGroupId: 'mid' },
          { id: 'srv-c', name: 'Gamma', online: true, groupId: 'deep', groupName: 'Deep', parentGroupId: 'leaf' },
          { id: 'srv-cycle-a', name: 'Other A', online: true, groupId: 'cycle-a', parentGroupId: 'cycle-b' },
          { id: 'srv-cycle-b', name: 'Other B', online: true, groupId: 'cycle-b', parentGroupId: 'cycle-a' },
          { id: 'srv-self', name: 'Other C', online: true, groupId: 'self', parentGroupId: 'self' },
        ],
        brains: [],
        tasks: [],
        mutedServerIds: [],
      });
    });
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    const list = screen.getByTestId('task-mode-group-filter-list');
    expect(list.classList.contains('global-task-group-tree')).toBe(true);
    const groupToggle = (id: string) => screen.getByTestId(`task-mode-group-toggle-${id}`) as HTMLInputElement;
    const root = groupToggle('root');
    const leaf = groupToggle('leaf');
    const deep = groupToggle('deep');
    expect(root.closest('label')?.textContent).toContain('Root Group');
    expect(list.textContent).toContain('3/3');
    expect(root.closest('label')?.style.paddingInlineStart).toBe('6px');
    expect(leaf.closest('label')?.style.paddingInlineStart).toBe('30px');
    expect(deep.closest('label')?.style.paddingInlineStart).toBe('42px');
    for (const id of ['cycle-a', 'cycle-b', 'self']) {
      expect(groupToggle(id).closest('label')?.style.paddingInlineStart).toBe('6px');
    }

    fireEvent.click(deep);
    expect(root.checked).toBe(false);
    expect(root.indeterminate).toBe(true);
    expect(root.closest('label')?.textContent).toContain('2/3');
    expect(leaf.indeterminate).toBe(true);
    fireEvent.click(root);
    expect(root.checked).toBe(true);
    expect(root.indeterminate).toBe(false);
    expect(deep.checked).toBe(true);
    fireEvent.click(root);
    expect(root.closest('label')?.textContent).toContain('0/3');
    expect(root.indeterminate).toBe(false);
    expect(deep.checked).toBe(false);
    expect(groupToggle('cycle-a').checked).toBe(true);
  });

  it('renders device and group filters with optional conversation drawers and enforces shared roles', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const onJumpToSession = vi.fn();

    render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={onJumpToSession}
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    await act(async () => {
      ws.simulateOpen();
    });

    const now = Date.now();
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [
          {
            id: 'srv-view',
            name: 'Oversight Node',
            online: true,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            groupId: 'grp-ops',
            groupName: 'Ops Dept',
          },
          {
            id: 'srv-part',
            name: 'Shared Project Host',
            online: true,
            accessScope: 'session_share',
            shareRole: 'participant',
          },
        ],
        brains: [
          {
            serverId: 'srv-view',
            serverName: 'Oversight Node',
            serverOnline: true,
            sessionName: 'deck_ops_brain',
            projectName: 'ops-repo',
            label: 'Ops Brain',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            groupId: 'grp-ops',
            groupName: 'Ops Dept',
          },
          {
            serverId: 'srv-part',
            serverName: 'Shared Project Host',
            serverOnline: true,
            sessionName: 'deck_proj_part_brain',
            projectName: 'shared-app',
            label: 'Shared App Brain',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'session_share',
            shareRole: 'participant',
          },
        ],
        tasks: [
          {
            serverId: 'srv-view',
            serverName: 'Oversight Node',
            serverOnline: true,
            projectName: 'ops-repo',
            brainSession: 'deck_ops_brain',
            brainLabel: 'Ops Brain',
            taskId: 'tsk_viewer_1',
            title: 'Read-only oversight task',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 1, audited: 0 },
            createdAt: now - 10_000,
            updatedAt: now - 1_000,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            groupId: 'grp-ops',
            groupName: 'Ops Dept',
          },
          {
            serverId: 'srv-part',
            serverName: 'Shared Project Host',
            serverOnline: true,
            projectName: 'shared-app',
            brainSession: 'deck_proj_part_brain',
            brainLabel: 'Shared App Brain',
            taskId: 'tsk_part_1',
            title: 'Participant shared task',
            status: 'passed',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 2, audited: 2 },
            createdAt: now - 20_000,
            updatedAt: now - 500,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'session_share',
            shareRole: 'participant',
          },
        ],
        mutedServerIds: [],
      });
    });

    // Viewer card shows scope/group + Read-only chip and NEVER renders reply button
    expect(screen.getByTestId('task-mode-share-scope-tsk_viewer_1').textContent).toBe('Ops Dept');
    expect(screen.getByTestId('task-mode-viewer-tsk_viewer_1').textContent).toBe('Read-only');
    expect(screen.queryByTestId('task-mode-reply-tsk_viewer_1')).toBeNull();

    // Participant card shows shared project badge AND allows Reply, while withholding Close/Cancel in context menu
    expect(screen.getByTestId('task-mode-share-scope-tsk_part_1').textContent).toBe('Shared project');
    expect(screen.getByTestId('task-mode-reply-tsk_part_1')).toBeTruthy();

    fireEvent.contextMenu(screen.getByTestId('task-mode-card-tsk_viewer_1'), { clientX: 50, clientY: 50 });
    expect(screen.queryByTestId('task-mode-ctx-cancel-tsk_viewer_1')).toBeNull();
    expect(screen.queryByTestId('task-mode-ctx-reply-tsk_viewer_1')).toBeNull();
    expect(screen.getByTestId('task-mode-ctx-brief-tsk_viewer_1')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-ctx-open-tsk_viewer_1')).toBeNull();

    fireEvent.contextMenu(screen.getByTestId('task-mode-card-tsk_part_1'), { clientX: 60, clientY: 60 });
    expect(screen.queryByTestId('task-mode-ctx-cancel-tsk_part_1')).toBeNull();
    expect(screen.queryByTestId('task-mode-ctx-done-tsk_part_1')).toBeNull();
    expect(screen.getByTestId('task-mode-ctx-reply-tsk_part_1')).toBeTruthy();

    // The participant's conversation is selectable only after expanding its device.
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    expect(screen.getByTestId('task-mode-group-toggle-grp-ops')).toBeTruthy();
    expect(screen.getByTestId('task-mode-group-filter-list').classList.contains('global-task-group-tree')).toBe(false);
    expect(screen.queryByTestId('task-mode-project-filter-list')).toBeNull();
    expect(screen.queryByTestId(/^task-mode-project-toggle-/)).toBeNull();
    fireEvent.click(screen.getByTestId('task-mode-server-expand-srv-part'));
    const projToggle = screen.getByTestId('task-mode-project-toggle-srv-part-deck_proj_part_brain') as HTMLInputElement;
    expect(projToggle.checked).toBe(true);
    fireEvent.click(projToggle);
    expect(projToggle.checked).toBe(false);
    expect(screen.queryByTestId('task-mode-card-tsk_part_1')).toBeNull();
    expect(screen.getByTestId('task-mode-card-tsk_viewer_1')).toBeTruthy();

    fireEvent.click(projToggle);
    expect(screen.getByTestId('task-mode-card-tsk_part_1')).toBeTruthy();

    // Muting the viewer's device sends a server filter without changing participant permissions.
    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-view'));
    expect(ws.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: GLOBAL_TASK_MODE_MSG.SET_FILTER,
      mutedServerIds: ['srv-view'],
    });
    expect(screen.queryByTestId('task-mode-card-tsk_viewer_1')).toBeNull();
    expect(screen.queryByTestId('task-mode-server-expand-srv-view')).toBeNull();
    expect(screen.getByTestId('task-mode-reply-tsk_part_1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-view'));

    // Pure viewer-only state hides + Add / Dispatch button completely
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now + 1000,
        servers: [
          {
            id: 'srv-view',
            name: 'Oversight Node',
            online: true,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            groupId: 'grp-ops',
            groupName: 'Ops Dept',
          },
        ],
        brains: [
          {
            serverId: 'srv-view',
            serverName: 'Oversight Node',
            serverOnline: true,
            sessionName: 'deck_ops_brain',
            projectName: 'ops-repo',
            label: 'Ops Brain',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            groupId: 'grp-ops',
            groupName: 'Ops Dept',
          },
        ],
        tasks: [],
        mutedServerIds: [],
      });
    });
    expect(screen.queryByTestId('task-mode-add-brain-btn')).toBeNull();
  });

  it('keeps viewer servers selectable when a session override grants participant, closes open composer/voice/modal on live downgrade, preserves waiting badge on hidden deps, and renders server stats when projects are muted (P0-1/3/4/5)', async () => {
    const { clearGlobalTaskModeSessionState } = await import('../../src/global-task-mode-store.js');
    clearGlobalTaskModeSessionState();
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} />);

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    fetchSpy.mockClear();
    const now = Date.now();

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [
          {
            id: 'srv-mixed',
            name: 'Mixed Share Host',
            online: true,
            accessScope: 'server_share',
            shareRole: 'viewer',
          },
        ],
        brains: [
          {
            serverId: 'srv-mixed',
            serverName: 'Mixed Share Host',
            serverOnline: true,
            sessionName: 'deck_part_brain',
            projectName: 'part-proj',
            label: 'Participant Brain',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'session_share',
            shareRole: 'participant',
          },
          {
            serverId: 'srv-mixed',
            serverName: 'Mixed Share Host',
            serverOnline: true,
            sessionName: 'deck_view_brain',
            projectName: 'view-proj',
            label: 'Viewer Brain',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'server_share',
            shareRole: 'viewer',
          },
        ],
        tasks: [
          {
            serverId: 'srv-mixed',
            serverName: 'Mixed Share Host',
            serverOnline: true,
            projectName: 'part-proj',
            brainSession: 'deck_part_brain',
            brainLabel: 'Participant Brain',
            taskId: 'tsk_part_live',
            title: 'Waiting hidden dep task',
            status: 'queued',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            scheduling: { hiddenDependencyCount: 1 },
            createdAt: now - 5_000,
            updatedAt: now - 1_000,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'session_share',
            shareRole: 'participant',
          },
          {
            serverId: 'srv-mixed',
            serverName: 'Mixed Share Host',
            serverOnline: true,
            projectName: 'part-proj',
            brainSession: 'deck_part_brain',
            brainLabel: 'Participant Brain',
            taskId: 'tsk_part_done',
            title: 'Done part task',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 1 },
            createdAt: now - 20_000,
            updatedAt: now - 2_000,
            isTerminal: true,
            needsAttention: false,
            accessScope: 'session_share',
            shareRole: 'participant',
          },
        ],
        stats: {
          h24: { completedCount: 3, avgDurationMs: 60_000 },
          h48: { completedCount: 3, avgDurationMs: 60_000 },
          w1: { completedCount: 3, avgDurationMs: 60_000 },
          m1: { completedCount: 12, avgDurationMs: 60_000 },
        },
      });
    });

    // P0-1: Task with hiddenDependencyCount renders waiting badge without exposing hidden upstream titles/IDs
    const waitCard = screen.getByTestId('task-mode-card-tsk_part_live');
    expect(waitCard.querySelector('.global-task-status-badge')?.textContent).toBe('Waiting for dependencies');

    // P0-5: Muting viewer project sends mutedProjectKeys via WS SET_FILTER while keeping server-backed stats intact
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    const expand = screen.getByTestId('task-mode-server-expand-srv-mixed');
    expect(screen.queryByTestId(/^task-mode-project-toggle-/)).toBeNull();
    fireEvent.click(expand);
    const viewerToggle = screen.getByTestId('task-mode-project-toggle-srv-mixed-deck_view_brain');
    expect(viewerToggle.closest('label')?.textContent).toContain('Read-only');
    fireEvent.click(viewerToggle);
    const lastSetFilter = ws.sent
      .map((raw) => JSON.parse(raw) as { type: string; mutedProjectKeys?: string[] })
      .reverse()
      .find((msg) => msg.type === GLOBAL_TASK_MODE_MSG.SET_FILTER);
    expect(lastSetFilter).toMatchObject({ mutedServerIds: [], mutedProjectKeys: ['srv-mixed\u0000deck_view_brain'] });
    expect(screen.getByTestId('task-mode-stat-h24').textContent).toContain('3');
    expect(screen.getByTestId('task-mode-stat-m1').textContent).toContain('12');
    fireEvent.click(expand);
    expect(screen.queryByTestId('task-mode-server-projects-srv-mixed')).toBeNull();
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));

    // P0-3: Server with serverRole=viewer but participant Brain stays selectable in Add/Dispatch modal, exposing ONLY deck_part_brain
    fireEvent.click(screen.getByTestId('task-mode-add-brain-btn'));
    const serverSelect = screen.getByTestId('task-mode-add-server-select') as HTMLSelectElement;
    expect([...serverSelect.options].map((o) => o.value)).toEqual(['srv-mixed']);
    const sessionSelect = screen.getByTestId('task-mode-add-brain-select') as HTMLSelectElement;
    expect([...sessionSelect.options].map((o) => o.value)).toEqual(['deck_part_brain']);
    fireEvent.click(screen.getByTestId('task-mode-add-backdrop'));

    // P0-4: Open Quick Reply Composer on tsk_part_live, then downgrade shareRole -> viewer via live WS SNAPSHOT
    fireEvent.click(screen.getByTestId('task-mode-reply-tsk_part_live'));
    expect(screen.getByTestId('task-mode-composer')).toBeTruthy();

    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now + 2_000,
        servers: [
          {
            id: 'srv-mixed',
            name: 'Mixed Share Host',
            online: true,
            accessScope: 'server_share',
            shareRole: 'viewer',
          },
        ],
        brains: [
          {
            serverId: 'srv-mixed',
            serverName: 'Mixed Share Host',
            serverOnline: true,
            sessionName: 'deck_part_brain',
            projectName: 'part-proj',
            label: 'Participant Brain',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'server_share',
            shareRole: 'viewer',
          },
        ],
        tasks: [
          {
            serverId: 'srv-mixed',
            serverName: 'Mixed Share Host',
            serverOnline: true,
            projectName: 'part-proj',
            brainSession: 'deck_part_brain',
            brainLabel: 'Participant Brain',
            taskId: 'tsk_part_live',
            title: 'Waiting hidden dep task',
            status: 'queued',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            scheduling: { hiddenDependencyCount: 1 },
            createdAt: now - 5_000,
            updatedAt: now - 1_000,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'server_share',
            shareRole: 'viewer',
          },
        ],
      });
    });

    // Open composer closes immediately on downgrade and NEVER dispatches!
    await waitFor(() => expect(screen.queryByTestId('task-mode-composer')).toBeNull());
    expect(screen.getByTestId('task-mode-viewer-tsk_part_live')).toBeTruthy();
    const sendCalls = fetchSpy.mock.calls.filter(([input]) => String(input).includes('/session/send'));
    expect(sendCalls).toEqual([]);
  });

  it('updates open context menu on role downgrade, closes stale close-confirm and brief modal on revocation, and ignores out-of-scope UPSERTs (R3 P0-2)', async () => {
    const { clearGlobalTaskModeSessionState } = await import('../../src/global-task-mode-store.js');
    clearGlobalTaskModeSessionState();
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} />);

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    fetchSpy.mockClear();
    const now = Date.now();

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [
          { id: 'srv-a', name: 'Server A', online: true, accessScope: 'owner', shareRole: 'owner' },
        ],
        brains: [
          {
            serverId: 'srv-a',
            serverName: 'Server A',
            serverOnline: true,
            sessionName: 'deck_a_brain',
            projectName: 'proj-a',
            label: 'Alpha',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'owner',
            shareRole: 'owner',
          },
          {
            serverId: 'srv-a',
            serverName: 'Server A',
            serverOnline: true,
            sessionName: 'deck_b_brain',
            projectName: 'proj-b',
            label: 'Beta',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'owner',
            shareRole: 'owner',
          },
        ],
        tasks: [
          {
            serverId: 'srv-a',
            serverName: 'Server A',
            serverOnline: true,
            projectName: 'proj-a',
            brainSession: 'deck_a_brain',
            brainLabel: 'Alpha',
            taskId: 'tsk_a_open',
            title: 'Task Alpha',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 1, audited: 0 },
            createdAt: now - 5_000,
            updatedAt: now - 1_000,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'owner',
            shareRole: 'owner',
          },
          {
            serverId: 'srv-a',
            serverName: 'Server A',
            serverOnline: true,
            projectName: 'proj-b',
            brainSession: 'deck_b_brain',
            brainLabel: 'Beta',
            taskId: 'tsk_b_revoke',
            title: 'Task Beta',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 0, audited: 0 },
            createdAt: now - 5_000,
            updatedAt: now - 500,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'owner',
            shareRole: 'owner',
          },
        ],
      });
    });

    // 1) Open context menu on owner task tsk_a_open (Cancel visible) -> downgrade srv-a to participant -> Cancel vanishes while Reply stays!
    fireEvent.contextMenu(screen.getByTestId('task-mode-card-tsk_a_open'), { clientX: 50, clientY: 50 });
    expect(screen.getByTestId('task-mode-ctx-cancel-tsk_a_open')).toBeTruthy();
    expect(screen.getByTestId('task-mode-ctx-reply-tsk_a_open')).toBeTruthy();

    // Also open Close Confirm on tsk_a_open, then downgrade owner -> participant: Confirm dialog closes immediately!
    fireEvent.click(screen.getByTestId('task-mode-ctx-cancel-tsk_a_open'));
    expect(screen.getByTestId('task-pair-close-confirm-dialog')).toBeTruthy();

    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now + 1_000,
        servers: [
          { id: 'srv-a', name: 'Server A', online: true, accessScope: 'server_share', shareRole: 'participant' },
        ],
        brains: [
          {
            serverId: 'srv-a',
            serverName: 'Server A',
            serverOnline: true,
            sessionName: 'deck_a_brain',
            projectName: 'proj-a',
            label: 'Alpha',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'server_share',
            shareRole: 'participant',
          },
          {
            serverId: 'srv-a',
            serverName: 'Server A',
            serverOnline: true,
            sessionName: 'deck_b_brain',
            projectName: 'proj-b',
            label: 'Beta',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'server_share',
            shareRole: 'participant',
          },
        ],
        tasks: [
          {
            serverId: 'srv-a',
            serverName: 'Server A',
            serverOnline: true,
            projectName: 'proj-a',
            brainSession: 'deck_a_brain',
            brainLabel: 'Alpha',
            taskId: 'tsk_a_open',
            title: 'Task Alpha',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 1, audited: 0 },
            createdAt: now - 5_000,
            updatedAt: now - 1_000,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'server_share',
            shareRole: 'participant',
          },
          {
            serverId: 'srv-a',
            serverName: 'Server A',
            serverOnline: true,
            projectName: 'proj-b',
            brainSession: 'deck_b_brain',
            brainLabel: 'Beta',
            taskId: 'tsk_b_revoke',
            title: 'Task Beta',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 0, audited: 0 },
            createdAt: now - 5_000,
            updatedAt: now - 500,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'server_share',
            shareRole: 'participant',
          },
        ],
      });
    });

    await waitFor(() => expect(screen.queryByTestId('task-pair-close-confirm-dialog')).toBeNull());
    // Re-open context menu as participant: Reply still works (positive control), Cancel stays absent
    fireEvent.contextMenu(screen.getByTestId('task-mode-card-tsk_a_open'), { clientX: 50, clientY: 50 });
    expect(screen.queryByTestId('task-mode-ctx-cancel-tsk_a_open')).toBeNull();
    expect(screen.getByTestId('task-mode-ctx-reply-tsk_a_open')).toBeTruthy();

    // 2) Open Brief Modal on tsk_b_revoke, then narrow access to session_share [deck_a_brain] only -> Brief Modal closes & stale UPSERT is dropped!
    fireEvent.click(screen.getByTestId('task-mode-brief-btn-tsk_b_revoke'));
    expect(screen.getByTestId('global-task-brief-hud')).toBeTruthy();

    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now + 2_000,
        servers: [
          { id: 'srv-a', name: 'Server A', online: true, accessScope: 'session_share', shareRole: 'participant' },
        ],
        brains: [
          {
            serverId: 'srv-a',
            serverName: 'Server A',
            serverOnline: true,
            sessionName: 'deck_a_brain',
            projectName: 'proj-a',
            label: 'Alpha',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'session_share',
            shareRole: 'participant',
          },
        ],
        tasks: [
          {
            serverId: 'srv-a',
            serverName: 'Server A',
            serverOnline: true,
            projectName: 'proj-a',
            brainSession: 'deck_a_brain',
            brainLabel: 'Alpha',
            taskId: 'tsk_a_open',
            title: 'Task Alpha',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 1, audited: 0 },
            createdAt: now - 5_000,
            updatedAt: now - 1_000,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'session_share',
            shareRole: 'participant',
          },
        ],
      });
    });

    await waitFor(() => expect(screen.queryByTestId('global-task-brief-hud')).toBeNull());
    // Out-of-scope UPSERT for deck_b_brain MUST NOT re-add tsk_b_revoke!
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-a',
          serverName: 'Server A',
          serverOnline: true,
          projectName: 'proj-b',
          brainSession: 'deck_b_brain',
          brainLabel: 'Beta',
          taskId: 'tsk_b_revoke',
          title: 'Task Beta',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 2, implemented: 0, audited: 0 },
          createdAt: now - 5_000,
          updatedAt: now + 3_000,
          isTerminal: false,
          needsAttention: false,
        },
      });
    });
    expect(screen.queryByTestId('task-mode-card-tsk_b_revoke')).toBeNull();
    expect(screen.getByTestId('task-mode-card-tsk_a_open')).toBeTruthy();
    expect(fetchSpy.mock.calls.filter(([u]) => String(u).includes('/task-pairs/') && String(u).includes('/close'))).toEqual([]);
  });

  it('renders full org_oversight post-snapshot Brain updates while keeping role=viewer and rejecting scoped org_oversight unseen Brains (R4 P0-2)', async () => {
    const { clearGlobalTaskModeSessionState } = await import('../../src/global-task-mode-store.js');
    clearGlobalTaskModeSessionState();
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const now = Date.now();
    render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} />);
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    act(() => ws.simulateOpen());

    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [
          { id: 'srv-org-full', name: 'Org Full', online: true, scope: 'full', accessScope: 'org_oversight', shareRole: 'viewer' },
          { id: 'srv-org-scoped', name: 'Org Scoped', online: true, scope: 'sessions', accessScope: 'org_oversight', shareRole: 'viewer' },
        ],
        brains: [
          {
            serverId: 'srv-org-full',
            serverName: 'Org Full',
            serverOnline: true,
            sessionName: 'deck_known',
            projectName: 'known',
            label: 'Known Full',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'org_oversight',
            shareRole: 'viewer',
          },
          {
            serverId: 'srv-org-scoped',
            serverName: 'Org Scoped',
            serverOnline: true,
            sessionName: 'deck_known_s',
            projectName: 'known-s',
            label: 'Known Scoped',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'org_oversight',
            shareRole: 'viewer',
          },
        ],
        tasks: [],
      });
    });

    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-org-full',
          serverName: 'Org Full',
          serverOnline: true,
          projectName: 'fresh-proj',
          brainSession: 'deck_brand_new_full',
          brainLabel: 'Brand New Full',
          taskId: 'tsk_org_full_new',
          title: 'Org Full Visible Task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          createdAt: now,
          updatedAt: now + 500,
          isTerminal: false,
          needsAttention: false,
          accessScope: 'org_oversight',
          shareRole: 'viewer',
        },
      });
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.UPSERT,
        task: {
          serverId: 'srv-org-scoped',
          serverName: 'Org Scoped',
          serverOnline: true,
          projectName: 'hidden-proj',
          brainSession: 'deck_brand_new_scoped',
          brainLabel: 'Brand New Scoped',
          taskId: 'tsk_org_scoped_hidden',
          title: 'Org Scoped Hidden Task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          createdAt: now,
          updatedAt: now + 500,
          isTerminal: false,
          needsAttention: false,
          accessScope: 'org_oversight',
          shareRole: 'viewer',
        },
      });
    });

    expect(screen.getByTestId('task-mode-card-tsk_org_full_new')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-card-tsk_org_scoped_hidden')).toBeNull();
    // Keeps role=viewer read-only constraints: no reply or context close/cancel controls
    fireEvent.contextMenu(screen.getByTestId('task-mode-card-tsk_org_full_new'), { clientX: 40, clientY: 40 });
    expect(screen.queryByTestId('task-mode-ctx-reply-tsk_org_full_new')).toBeNull();
    expect(screen.queryByTestId('task-mode-ctx-cancel-tsk_org_full_new')).toBeNull();
    expect(screen.queryByTestId('task-mode-ctx-done-tsk_org_full_new')).toBeNull();

    // Expanding shows bottom-left collapse button alongside .global-task-detail-actions and clicking it collapses cleanly
    expect(screen.queryByTestId('task-mode-collapse-tsk_org_full_new')).toBeNull();
    fireEvent.click(screen.getByTestId('task-mode-card-tsk_org_full_new'));
    const details = screen.getByTestId('task-mode-details-tsk_org_full_new');
    const bottomCollapse = screen.getByTestId('task-mode-collapse-tsk_org_full_new');
    expect(bottomCollapse).toBeTruthy();
    const footer = bottomCollapse.closest('.global-task-detail-footer');
    expect(footer).not.toBeNull();
    expect(footer?.querySelector('.global-task-detail-actions')).not.toBeNull();
    expect(footer?.firstElementChild).toBe(bottomCollapse);
    expect(details.contains(bottomCollapse)).toBe(true);
    fireEvent.click(bottomCollapse);
    expect(screen.queryByTestId('task-mode-details-tsk_org_full_new')).toBeNull();
    expect(screen.queryByTestId('task-mode-collapse-tsk_org_full_new')).toBeNull();
  });

  it('omits Audit 0/N label and bar on auditor=none cards and brief modal when audited===0, while keeping Audit progress for audited or auditDone>0 tasks', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} />);
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    const now = Date.now();

    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [{ id: 'srv-1', name: 'Local Mac', online: true }],
        brains: [],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'Local Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'MainBrain',
            taskId: 'tsk_no_auditor_zero',
            title: 'Single executor finished task',
            status: 'done',
            flags: [],
            round: 0,
            checklist: { total: 3, implemented: 3, audited: 0 },
            executor: 'deck_sub_exec',
            executorLabel: 'Exec1',
            auditor: 'none',
            auditorModel: '__none__',
            createdAt: now - 60_000,
            updatedAt: now - 10_000,
            isTerminal: true,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'Local Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'MainBrain',
            taskId: 'tsk_audited_full',
            title: 'Audited passed task',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 3, implemented: 3, audited: 3 },
            executor: 'deck_sub_exec',
            executorLabel: 'Exec1',
            auditor: 'deck_sub_aud',
            auditorLabel: 'Aud1',
            createdAt: now - 120_000,
            updatedAt: now - 20_000,
            isTerminal: true,
            needsAttention: false,
          },
        ],
      });
    });

    expect(screen.getByTestId('task-mode-impl-progress-tsk_no_auditor_zero')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-audit-progress-tsk_no_auditor_zero')).toBeNull();
    const noAuditWrap = screen.getByTestId('task-mode-progress-tsk_no_auditor_zero');
    expect(noAuditWrap.querySelector('.global-task-progress-audit-bar')).toBeNull();

    expect(screen.getByTestId('task-mode-impl-progress-tsk_audited_full')).toBeTruthy();
    expect(screen.getByTestId('task-mode-audit-progress-tsk_audited_full')).toBeTruthy();
    const auditedWrap = screen.getByTestId('task-mode-progress-tsk_audited_full');
    expect(auditedWrap.querySelector('.global-task-progress-audit-bar')).not.toBeNull();

    // Opening the brief modal on the auditor=none task hides the Audit progress text/bar and / 0% suffix
    fireEvent.click(screen.getByTestId('task-mode-brief-btn-tsk_no_auditor_zero'));
    const modalProgress = screen.getByTestId('global-task-brief-hud-progress');
    expect(modalProgress.querySelector('.global-task-brief-hud-impl-text')).not.toBeNull();
    expect(modalProgress.querySelector('.global-task-brief-hud-audit-text')).toBeNull();
    expect(modalProgress.querySelector('.global-task-brief-hud-audit-bar')).toBeNull();
    expect(modalProgress.querySelector('.global-task-brief-hud-pct')?.textContent?.trim()).toBe('100%');
  });

  it('prevents Brain preview cross-talk across unrelated tasks sharing a brainSession while attributing task-specific replies', async () => {
    const { ws } = await mountWithSnapshot();
    const now = Date.now();

    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [{ id: 'srv-1', name: 'M3-Mac', online: true }],
        brains: [],
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'Main',
            taskId: 'tsk_tab_flash',
            title: '切换 tab 时停止会话延迟闪烁',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 1, audited: 0 },
            liveSummary: 'Removing tab switch flash timer',
            createdAt: now - 10_000,
            updatedAt: now - 100,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'Main',
            taskId: 'tsk_old_proc',
            title: '升级旧进程残留',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 0, audited: 0 },
            liveSummary: 'Checking daemon reaper PIDs',
            createdAt: now - 10_000,
            updatedAt: now - 200,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3-Mac',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_cd_brain',
            brainLabel: 'Main',
            taskId: 'tsk_voice_cap',
            title: 'iOS 语音采集',
            status: 'done',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 1 },
            createdAt: now - 20_000,
            updatedAt: now - 5_000,
            isTerminal: true,
            needsAttention: false,
          },
        ],
      });
    });

    // 1. Generic/unmatched Brain message when 2 active tasks share deck_cd_brain -> NO card renders cross-talk preview
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_cd_brain',
          projectName: 'imcodes',
          eventId: 'evt-generic-1',
          text: '已推送最新构建等待反馈。',
          ts: now + 100,
        },
      });
    });

    expect(screen.queryByTestId('task-mode-brain-preview-tsk_tab_flash')).toBeNull();
    expect(screen.queryByTestId('task-mode-brain-preview-tsk_old_proc')).toBeNull();
    expect(screen.queryByTestId('task-mode-brain-preview-tsk_voice_cap')).toBeNull();

    // 2. Targeted Brain message referencing one task by title -> ONLY that card renders the Brain preview
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_cd_brain',
          projectName: 'imcodes',
          eventId: 'evt-targeted-2',
          text: '「切换 tab 时停止会话延迟闪烁」已合入 dev 并推送。',
          ts: now + 200,
        },
      });
    });

    expect(screen.getByTestId('task-mode-brain-preview-tsk_tab_flash').textContent).toContain('切换 tab 时停止会话延迟闪烁');
    expect(screen.queryByTestId('task-mode-brain-preview-tsk_old_proc')).toBeNull();
    expect(screen.queryByTestId('task-mode-brain-preview-tsk_voice_cap')).toBeNull();

    // 3. Targeted Brain message by exact taskId -> attributes solely to that card
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.BRAIN_TEXT,
        event: {
          serverId: 'srv-1',
          serverName: 'M3-Mac',
          sessionName: 'deck_cd_brain',
          projectName: 'imcodes',
          eventId: 'evt-targeted-3',
          text: 'Task tsk_old_proc verified on Ubuntu.',
          ts: now + 300,
        },
      });
    });

    expect(screen.queryByTestId('task-mode-brain-preview-tsk_tab_flash')).toBeNull();
    const matchedPreview = screen.getByTestId('task-mode-brain-preview-tsk_old_proc');
    expect(matchedPreview.textContent).toContain('Task verified on Ubuntu.');
    expect(matchedPreview.querySelector('.global-task-brain-preview-text')?.getAttribute('title')).toBe('Task tsk_old_proc verified on Ubuntu.');
    expect(screen.queryByTestId('task-mode-brain-preview-tsk_voice_cap')).toBeNull();
  });

  it('retains existing Pro summary on card slots across liveSummary/audit/brain updates without raw-text flash, isolates across servers, and cleans up on revoke or removal', async () => {
    resetNativeProTaskSummaryCacheForTesting();
    const cardResolvers = new Map<string, Array<(v: { summary?: string; summarized?: boolean }) => void>>();
    const summarizeTaskSummary = vi.fn((args: { taskId: string; rawText: string }) => (
      new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        const key = `${args.taskId}:${args.rawText}`;
        const list = cardResolvers.get(key) ?? [];
        list.push(resolve);
        cardResolvers.set(key, list);
      })
    ));
    const summarizeLiveOverview = vi.fn(async () => ({ summary: 'Overview ok', summarized: true }));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const now = 50_000;
    const makeRow = (serverId: string, liveSummary: string, auditSummary: string) => ({
      serverId,
      serverName: serverId === 'srv-1' ? 'M3' : 'Linux',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_${serverId}_brain`,
      brainLabel: serverId,
      taskId: 'tsk_same_id',
      title: `Task on ${serverId}`,
      status: 'working',
      flags: [] as string[],
      round: 2,
      checklist: { total: 2, implemented: 1, audited: 0 },
      liveSummary,
      lastAudit: {
        verb: 'REWORK' as const,
        round: 1,
        counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
        blocking: ['P0'],
        blockingCount: 1,
        findingsCount: 1,
        summary: auditSummary,
      },
      createdAt: now - 10_000,
      updatedAt: serverId === 'srv-1' ? now : now - 100,
      isTerminal: false,
      needsAttention: false,
    });

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [
        { id: 'srv-1', name: 'M3', online: true },
        { id: 'srv-2', name: 'Linux', online: true },
      ],
      brains: [],
      latestBrainTexts: {
        'srv-1\u0000deck_srv-1_brain': {
          serverId: 'srv-1',
          serverName: 'M3',
          sessionName: 'deck_srv-1_brain',
          eventId: 'evt-b1',
          ts: now,
          text: 'Initial brain reply',
        },
      },
      tasks: [
        makeRow('srv-1', 'Initial clean step', 'Initial audit summary'),
        makeRow('srv-2', 'Server 2 step', 'Server 2 audit'),
      ],
    });

    const view = render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);

    await waitFor(() => expect(cardResolvers.get('tsk_same_id:Initial audit summary')?.length).toBe(1));
    await act(async () => {
      cardResolvers.get('tsk_same_id:Initial audit summary')![0]!({ summary: '旧 audit 总结', summarized: true });
    });
    // srv-1 has latestBrainEvent and is not blocked -> live slot is suppressed and must NOT queue a redundant 3B call
    expect(cardResolvers.get('tsk_same_id:Initial clean step')).toBeUndefined();
    await waitFor(() => expect(cardResolvers.get('brain:srv-1:deck_srv-1_brain:Initial brain reply')?.length).toBe(1));
    await act(async () => {
      cardResolvers.get('brain:srv-1:deck_srv-1_brain:Initial brain reply')![0]!({ summary: '旧 brain 总结', summarized: true });
    });
    await waitFor(() => expect(cardResolvers.get('tsk_same_id:Server 2 audit')?.length).toBe(1));
    await act(async () => {
      cardResolvers.get('tsk_same_id:Server 2 audit')![0]!({ summary: 'Srv2 audit AI', summarized: true });
    });
    await waitFor(() => expect(cardResolvers.get('tsk_same_id:Server 2 step')?.length).toBe(1));
    await act(async () => {
      cardResolvers.get('tsk_same_id:Server 2 step')![0]!({ summary: 'Srv2 live AI', summarized: true });
    });

    const cards = document.querySelectorAll('[data-testid="task-mode-card-tsk_same_id"]');
    expect(cards).toHaveLength(2);
    await waitFor(() => {
      expect(cards[0]!.querySelector('.global-task-live-summary')).toBeNull();
      expect(cards[0]!.querySelector('.global-task-brain-preview-text')?.textContent).toBe('旧 brain 总结');
      expect(cards[1]!.querySelector('.global-task-live-summary')?.textContent).toBe('Srv2 live AI');
    });

    await act(async () => {
      globalTaskModeStore.setState({
        latestBrainTexts: {
          'srv-1\u0000deck_srv-1_brain': {
            serverId: 'srv-1',
            serverName: 'M3',
            sessionName: 'deck_srv-1_brain',
            eventId: 'evt-b2',
            ts: now + 100,
            text: 'Waiting for task-279 raw noisy brain log',
          },
        },
        tasks: [
          makeRow('srv-1', 'Initial clean step', 'Round 2 REWORK raw audit log'),
          makeRow('srv-2', 'cd " " && npx vitest run noisy command', 'Server 2 audit'),
        ],
      });
    });

    // Before new summaries resolve, card MUST keep displaying retained Pro summaries with Crown badge (zero raw noise flash!)
    expect(cards[0]!.querySelector('.global-task-live-summary')).toBeNull();
    expect(cards[0]!.querySelector('.global-task-audit-strip-summary')?.textContent).toBe('旧 audit 总结');
    expect(cards[0]!.querySelector('[data-testid="task-mode-audit-ai-badge-tsk_same_id"]')).not.toBeNull();
    expect(cards[0]!.querySelector('.global-task-brain-preview-text')?.textContent).toBe('旧 brain 总结');
    expect(cards[0]!.querySelector('.global-task-brain-preview-text')?.textContent).not.toContain('Waiting for task-279');
    expect(cards[0]!.querySelector('[data-testid="task-mode-brain-ai-badge-tsk_same_id"]')).not.toBeNull();
    expect(cards[1]!.querySelector('.global-task-live-summary')?.textContent).toBe('Srv2 live AI');
    expect(cards[1]!.querySelector('.global-task-live-summary')?.textContent).not.toContain('npx vitest');
    expect(cards[1]!.querySelector('[data-testid="task-mode-live-ai-badge-tsk_same_id"]')).not.toBeNull();

    await waitFor(() => expect(cardResolvers.get('tsk_same_id:Round 2 REWORK raw audit log')?.length).toBe(1));
    await act(async () => {
      cardResolvers.get('tsk_same_id:Round 2 REWORK raw audit log')![0]!({ summary: '新 audit 总结', summarized: true });
    });
    await waitFor(() => expect(cardResolvers.get('brain:srv-1:deck_srv-1_brain:Waiting for task-279 raw noisy brain log')?.length).toBe(1));
    await act(async () => {
      cardResolvers.get('brain:srv-1:deck_srv-1_brain:Waiting for task-279 raw noisy brain log')![0]!({ summary: '新 brain 总结', summarized: true });
    });
    await waitFor(() => expect(cardResolvers.get('tsk_same_id:cd " " && npx vitest run noisy command')?.length).toBe(1));
    await act(async () => {
      cardResolvers.get('tsk_same_id:cd " " && npx vitest run noisy command')![0]!({ summary: '新 live 总结', summarized: true });
    });

    await waitFor(() => {
      expect(cards[0]!.querySelector('.global-task-audit-strip-summary')?.textContent).toBe('新 audit 总结');
      expect(cards[0]!.querySelector('.global-task-live-summary')).toBeNull();
      expect(cards[0]!.querySelector('.global-task-brain-preview-text')?.textContent).toBe('新 brain 总结');
      expect(cards[1]!.querySelector('.global-task-live-summary')?.textContent).toBe('新 live 总结');
    });

    await act(async () => {
      view.rerender(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked={false} />);
    });
    expect(cards[0]!.querySelector('.global-task-brain-preview-text')?.textContent).not.toBe('新 brain 总结');
    expect(cards[0]!.querySelector('[data-testid="task-mode-brain-ai-badge-tsk_same_id"]')).toBeNull();
    expect(cards[1]!.querySelector('.global-task-live-summary')?.textContent).not.toBe('新 live 总结');
    expect(cards[1]!.querySelector('[data-testid="task-mode-live-ai-badge-tsk_same_id"]')).toBeNull();

    await act(async () => {
      globalTaskModeStore.setState({ tasks: [] });
      view.rerender(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);
    });
    expect(document.querySelector('[data-testid="task-mode-card-tsk_same_id"]')).toBeNull();

    view.unmount();
    resetNativeProTaskSummaryCacheForTesting();
  });

  it('prioritizes un-summarized cards from #1 top-down ahead of cards with retained summaries needing background refresh', async () => {
    resetNativeProTaskSummaryCacheForTesting();
    const callOrder: string[] = [];
    const resolvers = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const summarizeTaskSummary = vi.fn(({ taskId, rawText }: { taskId: string; rawText: string }) => {
      callOrder.push(`${taskId}:${rawText}`);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        resolvers.set(`${taskId}:${rawText}`, resolve);
      });
    });
    const summarizeLiveOverview = vi.fn(async () => ({ summary: 'Overview ok', summarized: true }));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const makeTask = (taskId: string, updatedAt: number, liveSummary: string) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_${taskId}`,
      brainLabel: taskId,
      taskId,
      title: `Title ${taskId}`,
      status: 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary,
      createdAt: 100,
      updatedAt,
      isTerminal: false,
      needsAttention: false,
    });

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [makeTask('tsk_p2', 800, 'Old 2')],
    });

    const view = render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);
    await waitFor(() => expect(resolvers.has('tsk_p2:Old 2')).toBe(true));
    await act(async () => {
      resolvers.get('tsk_p2:Old 2')!({ summary: 'Retained 2', summarized: true });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="task-mode-card-tsk_p2"] .global-task-live-summary')?.textContent).toBe('Retained 2');
    });

    callOrder.length = 0;
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [
          makeTask('tsk_p1', 900, 'Fresh 1'),
          makeTask('tsk_p2', 800, 'Updated 2'),
          makeTask('tsk_p3', 700, 'Fresh 3'),
        ],
      });
    });

    await waitFor(() => expect(resolvers.has('tsk_p1:Fresh 1')).toBe(true));
    await act(async () => {
      resolvers.get('tsk_p1:Fresh 1')!({ summary: 'AI 1', summarized: true });
    });
    await waitFor(() => expect(resolvers.has('tsk_p3:Fresh 3')).toBe(true));
    expect(resolvers.has('tsk_p2:Updated 2')).toBe(false);
    await act(async () => {
      resolvers.get('tsk_p3:Fresh 3')!({ summary: 'AI 3', summarized: true });
    });
    await waitFor(() => expect(resolvers.has('tsk_p2:Updated 2')).toBe(true));
    await act(async () => {
      resolvers.get('tsk_p2:Updated 2')!({ summary: 'AI 2 Updated', summarized: true });
    });

    expect(callOrder).toEqual(['tsk_p1:Fresh 1', 'tsk_p3:Fresh 3', 'tsk_p2:Updated 2']);
    view.unmount();
    resetNativeProTaskSummaryCacheForTesting();
  });

  it('never aborts in-flight card #1 when other cards update rapidly, commits same-card mid-flight summary, and triggers live overview immediately while C2 is hung', async () => {
    resetNativeProTaskSummaryCacheForTesting();
    const callOrder: string[] = [];
    const resolvers = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const overviewSnapshots: Array<Array<{ taskId?: string; rawText?: string }>> = [];
    const summarizeTaskSummary = vi.fn(({ taskId, rawText }: { taskId: string; rawText: string }) => {
      callOrder.push(`${taskId}:${rawText}`);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        resolvers.set(`${taskId}:${rawText}`, resolve);
      });
    });
    const summarizeLiveOverview = vi.fn(async ({ items }: { items: Array<{ taskId?: string; rawText?: string }> }) => {
      overviewSnapshots.push(items.map((i) => ({ taskId: i.taskId, rawText: i.rawText })));
      return { summary: `Overview (${items.find((i) => i.taskId === 'tsk_c1')?.rawText ?? ''})`, summarized: true };
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const makeTask = (taskId: string, updatedAt: number, liveSummary: string) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_${taskId}`,
      brainLabel: taskId,
      taskId,
      title: `Title ${taskId}`,
      status: 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary,
      createdAt: 100,
      updatedAt,
      isTerminal: false,
      needsAttention: false,
    });

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [
        makeTask('tsk_c1', 900, 'C1 Step 1'),
        makeTask('tsk_c2', 800, 'C2 Step 1'),
        makeTask('tsk_c3', 700, 'C3 Step 1'),
      ],
    });

    const view = render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);
    await waitFor(() => expect(resolvers.has('tsk_c1:C1 Step 1')).toBe(true));

    for (let step = 2; step <= 4; step += 1) {
      await act(async () => {
        globalTaskModeStore.setState({
          tasks: [
            makeTask('tsk_c1', 900, step === 4 ? 'C1 Step 2' : 'C1 Step 1'),
            makeTask('tsk_c2', 800, `C2 Step ${step}`),
            makeTask('tsk_c3', 700, `C3 Step ${step}`),
          ],
        });
      });
    }

    expect(callOrder).toEqual(['tsk_c1:C1 Step 1']);

    // Resolving C1 Step 1 while C1 already moved to Step 2 and C2 is still hung MUST immediately display AI C1 Step 1 AND trigger overview with AI C1 Step 1!
    await act(async () => {
      resolvers.get('tsk_c1:C1 Step 1')!({ summary: 'AI C1 Step 1', summarized: true });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="task-mode-card-tsk_c1"] .global-task-live-summary')?.textContent).toBe('AI C1 Step 1');
      expect(resolvers.has('tsk_c2:C2 Step 4')).toBe(true);
      expect(overviewSnapshots.length).toBeGreaterThanOrEqual(1);
      expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Overview (AI C1 Step 1)');
    });
    expect(overviewSnapshots[0]!.find((i) => i.taskId === 'tsk_c1')?.rawText).toBe('AI C1 Step 1');

    await act(async () => {
      resolvers.get('tsk_c2:C2 Step 4')!({ summary: 'AI C2 Step 4', summarized: true });
    });
    await waitFor(() => expect(resolvers.has('tsk_c3:C3 Step 4')).toBe(true));
    await act(async () => {
      resolvers.get('tsk_c3:C3 Step 4')!({ summary: 'AI C3 Step 4', summarized: true });
    });
    await waitFor(() => expect(resolvers.has('tsk_c1:C1 Step 2')).toBe(true));
    await act(async () => {
      resolvers.get('tsk_c1:C1 Step 2')!({ summary: 'AI C1 Step 2', summarized: true });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="task-mode-card-tsk_c1"] .global-task-live-summary')?.textContent).toBe('AI C1 Step 2');
      expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Overview (AI C1 Step 2)');
    });

    expect(callOrder).toEqual([
      'tsk_c1:C1 Step 1',
      'tsk_c2:C2 Step 4',
      'tsk_c3:C3 Step 4',
      'tsk_c1:C1 Step 2',
    ]);
    view.unmount();
    resetNativeProTaskSummaryCacheForTesting();
  });

  it('incrementally produces and updates live overview starting from the 1st summarized card among 9 active tasks with <=2 bounded concurrency and zero banner flicker', async () => {
    resetNativeProTaskSummaryCacheForTesting();
    let inFlightTotal = 0;
    let maxInFlightTotal = 0;
    const cardResolvers = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const overviewCalls: Array<{ itemsCount: number; resolve: (v: { summary?: string; summarized?: boolean }) => void }> = [];

    const summarizeTaskSummary = vi.fn(({ taskId }: { taskId: string }) => {
      inFlightTotal += 1;
      maxInFlightTotal = Math.max(maxInFlightTotal, inFlightTotal);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        cardResolvers.set(taskId, (v) => {
          inFlightTotal -= 1;
          resolve(v);
        });
      });
    });
    const summarizeLiveOverview = vi.fn(({ items }: { items: Array<{ taskId?: string }> }) => {
      inFlightTotal += 1;
      maxInFlightTotal = Math.max(maxInFlightTotal, inFlightTotal);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        overviewCalls.push({
          itemsCount: items.length,
          resolve: (v) => {
            inFlightTotal -= 1;
            resolve(v);
          },
        });
      });
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const tasks9 = Array.from({ length: 9 }, (_, idx) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_nine_${idx}`,
      brainLabel: `B${idx}`,
      taskId: `tsk_nine_${idx}`,
      title: `Nine task ${idx}`,
      status: 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary: `Work step ${idx}`,
      createdAt: 100 + idx,
      updatedAt: 900 - idx,
      isTerminal: false,
      needsAttention: false,
    }));

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: tasks9,
    });

    const view = render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);

    await waitFor(() => expect(cardResolvers.has('tsk_nine_0')).toBe(true));
    expect(overviewCalls).toHaveLength(0);

    await act(async () => {
      cardResolvers.get('tsk_nine_0')!({ summary: 'AI nine 0', summarized: true });
    });
    await waitFor(() => {
      expect(overviewCalls).toHaveLength(1);
      expect(cardResolvers.has('tsk_nine_1')).toBe(true);
    });
    expect(maxInFlightTotal).toBeLessThanOrEqual(2);

    await act(async () => {
      cardResolvers.get('tsk_nine_1')!({ summary: 'AI nine 1', summarized: true });
    });
    await waitFor(() => expect(cardResolvers.has('tsk_nine_2')).toBe(true));
    await act(async () => {
      cardResolvers.get('tsk_nine_2')!({ summary: 'AI nine 2', summarized: true });
    });
    expect(overviewCalls).toHaveLength(1);

    await act(async () => {
      overviewCalls[0]!.resolve({ summary: 'Incremental overview #1', summarized: true });
    });
    await waitFor(() => {
      const banner = screen.getByTestId('task-mode-live-overview');
      expect(banner.textContent).toBe('Incremental overview #1');
      expect(banner.getAttribute('data-refreshing')).toBe('true');
      expect(overviewCalls).toHaveLength(2);
    });

    for (let idx = 3; idx < 8; idx += 1) {
      await waitFor(() => expect(cardResolvers.has(`tsk_nine_${idx}`)).toBe(true));
      await act(async () => {
        cardResolvers.get(`tsk_nine_${idx}`)!({ summary: `AI nine ${idx}`, summarized: true });
      });
    }
    await act(async () => {
      overviewCalls[1]!.resolve({ summary: 'Incremental overview #2', summarized: true });
    });
    await waitFor(() => expect(overviewCalls).toHaveLength(3));
    expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Incremental overview #2');
    await act(async () => {
      overviewCalls[2]!.resolve({ summary: 'Final overview #3', summarized: true });
    });
    await waitFor(() => {
      const banner = screen.getByTestId('task-mode-live-overview');
      expect(banner.textContent).toBe('Final overview #3');
      expect(banner.getAttribute('data-refreshing')).toBeNull();
    });
    expect(maxInFlightTotal).toBeLessThanOrEqual(2);

    view.unmount();
    resetNativeProTaskSummaryCacheForTesting();
  });

  it('injects unresolved REWORK P0 count and audit failure reason (preferring audit Pro summary) into live overview even after status returns to working', async () => {
    resetNativeProTaskSummaryCacheForTesting();
    const overviewCaptured: Array<Array<{ taskId?: string; detail?: string; rawText?: string }>> = [];
    const summarizeTaskSummary = vi.fn(async ({ taskId, rawText }: { taskId: string; rawText: string }) => {
      if (rawText.includes('Missing mutex lock')) {
        return { summary: 'Cache write lacks mutex guard', summarized: true };
      }
      return { summary: `AI:${taskId}:${rawText}`, summarized: true };
    });
    const summarizeLiveOverview = vi.fn(async ({ items }: {
      items: Array<{ taskId?: string; detail?: string; rawText?: string }>;
    }) => {
      overviewCaptured.push(items);
      return { summary: 'Overview with P0 cause', summarized: true };
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_p0_brain',
          brainLabel: 'Main',
          taskId: 'tsk_p0_fail',
          title: 'Cache sync safety',
          status: 'rework',
          flags: [],
          round: 1,
          checklist: { total: 2, implemented: 2, audited: 1 },
          lastAudit: {
            verb: 'REWORK',
            round: 1,
            counts: { p0: 2, p1: 1, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 2,
            findingsCount: 3,
            summary: 'Missing mutex lock on cache write',
          },
          createdAt: 100,
          updatedAt: 500,
          isTerminal: false,
          needsAttention: true,
        },
      ],
    });

    const view = render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);
    await waitFor(() => expect(overviewCaptured.length).toBeGreaterThanOrEqual(1));

    const firstOverviewItem = overviewCaptured.at(-1)![0]!;
    expect(firstOverviewItem.detail).toContain('P0×2');
    expect(firstOverviewItem.detail).toContain('Missing mutex lock on cache write');
    expect(firstOverviewItem.rawText).toContain('P0×2');
    expect(firstOverviewItem.rawText).toContain('Cache write lacks mutex guard');

    overviewCaptured.length = 0;
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_p0_brain',
            brainLabel: 'Main',
            taskId: 'tsk_p0_fail',
            title: 'Cache sync safety',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 2, implemented: 2, audited: 1 },
            liveSummary: 'Adding mutex around cache write',
            lastAudit: {
              verb: 'REWORK',
              round: 1,
              counts: { p0: 2, p1: 1, p2: 0, p3: 0, p4: 0 },
              blocking: ['P0'],
              blockingCount: 2,
              findingsCount: 3,
              summary: 'Missing mutex lock on cache write',
            },
            createdAt: 100,
            updatedAt: 600,
            isTerminal: false,
            needsAttention: true,
          },
        ],
      });
    });

    await waitFor(() => {
      expect(overviewCaptured.length).toBeGreaterThanOrEqual(1);
      const latest = overviewCaptured.at(-1)![0]!;
      expect(latest.rawText).toContain('AI:tsk_p0_fail:Adding mutex around cache write');
    });
    const workingOverviewItem = overviewCaptured.at(-1)![0]!;
    expect(workingOverviewItem.detail).toContain('P0×2');
    expect(workingOverviewItem.detail).toContain('Missing mutex lock on cache write');
    expect(workingOverviewItem.detail).toContain('Adding mutex around cache write');
    expect(workingOverviewItem.rawText).toContain('P0×2');
    expect(workingOverviewItem.rawText).toContain('Cache write lacks mutex guard');
    expect(workingOverviewItem.rawText).toContain('AI:tsk_p0_fail:Adding mutex around cache write');

    // Case B: blockingCount-only (missing counts.p0) + paused task with unresolved REWORK both keep P0/blocking cause & wait reason!
    overviewCaptured.length = 0;
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_blk_only',
            brainLabel: 'Main',
            taskId: 'tsk_blk_only',
            title: 'Blocking count only',
            status: 'rework',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 0 },
            lastAudit: {
              verb: 'REWORK',
              round: 1,
              counts: {} as unknown as { p0: number; p1: number; p2: number; p3: number; p4: number },
              blocking: ['P0'],
              blockingCount: 2,
              findingsCount: 2,
              summary: 'Token validation skipped',
            },
            createdAt: 100,
            updatedAt: 700,
            isTerminal: false,
            needsAttention: true,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_paused_rw',
            brainLabel: 'Main',
            taskId: 'tsk_paused_rework',
            title: 'Paused rework',
            status: 'paused',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 1, audited: 0 },
            scheduling: { manual: true, note: 'Waiting on GPU' },
            lastAudit: {
              verb: 'REWORK',
              round: 1,
              counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
              blocking: ['P0'],
              blockingCount: 1,
              findingsCount: 1,
              summary: 'Race on shared buffer',
            },
            createdAt: 100,
            updatedAt: 650,
            isTerminal: false,
            needsAttention: true,
          },
        ],
      });
    });

    await waitFor(() => {
      expect(overviewCaptured.length).toBeGreaterThanOrEqual(1);
      const latest = overviewCaptured.at(-1)!;
      const pausedItem = latest.find((i) => i.taskId === 'tsk_paused_rework');
      expect(pausedItem?.rawText).toContain('AI:tsk_paused_rework:Race on shared buffer');
    });
    const latestBoth = overviewCaptured.at(-1)!;
    const blkOnlyItem = latestBoth.find((i) => i.taskId === 'tsk_blk_only')!;
    expect(blkOnlyItem.detail).toContain('P0-blocking×2');
    expect(blkOnlyItem.detail).not.toContain('P0×2');
    expect(blkOnlyItem.detail).toContain('Token validation skipped');
    expect(blkOnlyItem.rawText).toContain('P0-blocking×2');
    expect(blkOnlyItem.rawText).toContain('AI:tsk_blk_only:Token validation skipped');

    const pausedRwItem = latestBoth.find((i) => i.taskId === 'tsk_paused_rework')!;
    expect(pausedRwItem.detail).toContain('P0×1');
    expect(pausedRwItem.detail).toContain('Race on shared buffer');
    expect(pausedRwItem.detail).toContain('Paused · Waiting on GPU');
    expect(pausedRwItem.rawText).toContain('P0×1');
    expect(pausedRwItem.rawText).toContain('AI:tsk_paused_rework:Race on shared buffer');
    expect(pausedRwItem.rawText).toContain('Paused · Waiting on GPU');

    view.unmount();
    resetNativeProTaskSummaryCacheForTesting();
  });

  it('never starts a second native overview past 8s timeout while the first native overview hangs, coalescing pending updates behind it', async () => {
    vi.useFakeTimers();
    resetNativeProTaskSummaryCacheForTesting();
    let inFlightTotal = 0;
    let maxInFlightTotal = 0;
    const cardResolvers = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const overviewResolvers: Array<{ items: Array<{ taskId?: string; rawText?: string }>; resolve: (v: { summary?: string; summarized?: boolean }) => void }> = [];

    const summarizeTaskSummary = vi.fn(({ taskId }: { taskId: string }) => {
      inFlightTotal += 1;
      maxInFlightTotal = Math.max(maxInFlightTotal, inFlightTotal);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        cardResolvers.set(taskId, (v) => {
          inFlightTotal -= 1;
          resolve(v);
        });
      });
    });
    const summarizeLiveOverview = vi.fn(({ items }: { items: Array<{ taskId?: string; rawText?: string }> }) => {
      inFlightTotal += 1;
      maxInFlightTotal = Math.max(maxInFlightTotal, inFlightTotal);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        overviewResolvers.push({
          items,
          resolve: (v) => {
            inFlightTotal -= 1;
            resolve(v);
          },
        });
      });
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const makeTask = (taskId: string, updatedAt: number, liveSummary: string) => ({
      serverId: 'srv-1',
      serverName: 'M3',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: `deck_${taskId}`,
      brainLabel: taskId,
      taskId,
      title: `Task ${taskId}`,
      status: 'working',
      flags: [] as string[],
      round: 1,
      checklist: { total: 1, implemented: 0, audited: 0 },
      liveSummary,
      createdAt: 100,
      updatedAt,
      isTerminal: false,
      needsAttention: false,
    });

    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [
        makeTask('tsk_ov_a', 900, 'Step A'),
      ],
    });

    const view = render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);
    await vi.advanceTimersByTimeAsync(20);
    expect(cardResolvers.has('tsk_ov_a')).toBe(true);

    // Finish A -> Overview #1 starts natively and hangs past 8s UI timeout!
    cardResolvers.get('tsk_ov_a')!({ summary: 'AI A', summarized: true });
    await vi.advanceTimersByTimeAsync(20);
    expect(overviewResolvers).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(8_100);
    expect(overviewResolvers).toHaveLength(1);

    // While Overview #1 STILL hangs natively (>8s), add B, C, D and complete B and D (keeping C in-flight briefly, then finishing all):
    // NO second native overview may start before Overview #1 settles, and maxTotal <= 2!
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [
          makeTask('tsk_ov_a', 900, 'Step A'),
          makeTask('tsk_ov_b', 800, 'Step B'),
          makeTask('tsk_ov_c', 700, 'Step C'),
          makeTask('tsk_ov_d', 600, 'Step D'),
        ],
      });
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(cardResolvers.has('tsk_ov_b')).toBe(true);

    cardResolvers.get('tsk_ov_b')!({ summary: 'AI B', summarized: true });
    await vi.advanceTimersByTimeAsync(20);
    expect(cardResolvers.has('tsk_ov_c')).toBe(true);
    expect(overviewResolvers).toHaveLength(1);
    expect(maxInFlightTotal).toBeLessThanOrEqual(2);

    // Finish C -> D starts and finishes while Overview #1 still hangs -> queued overview coalesces without invoking a 2nd native overview yet!
    cardResolvers.get('tsk_ov_c')!({ summary: 'AI C', summarized: true });
    await vi.advanceTimersByTimeAsync(20);
    expect(cardResolvers.has('tsk_ov_d')).toBe(true);
    cardResolvers.get('tsk_ov_d')!({ summary: 'AI D', summarized: true });
    await vi.advanceTimersByTimeAsync(20);
    expect(overviewResolvers).toHaveLength(1);
    expect(maxInFlightTotal).toBeLessThanOrEqual(2);

    // Once hung Overview #1 finally settles -> only ONE coalesced Overview #2 starts with ALL latest AI summaries (A, B, C, D)!
    overviewResolvers[0]! .resolve({ summary: 'Late unused overview', summarized: true });
    await vi.advanceTimersByTimeAsync(20);
    expect(overviewResolvers).toHaveLength(2);
    expect(overviewResolvers[1]!.items.map((i) => i.rawText)).toEqual(['AI A', 'AI B', 'AI C', 'AI D']);

    overviewResolvers[1]!.resolve({ summary: 'Coalesced overview ready', summarized: true });
    await vi.advanceTimersByTimeAsync(20);
    expect(screen.getByTestId('task-mode-live-overview').textContent).toBe('Coalesced overview ready');
    expect(maxInFlightTotal).toBeLessThanOrEqual(2);

    view.unmount();
    resetNativeProTaskSummaryCacheForTesting();
  });

  it('clears retained card slot summaries when activeTasks drops to zero so terminal cards never inherit old working summaries', async () => {
    resetNativeProTaskSummaryCacheForTesting();
    const cardResolvers = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const summarizeTaskSummary = vi.fn(({ taskId, rawText }: { taskId: string; rawText: string }) => (
      new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        cardResolvers.set(`${taskId}:${rawText}`, resolve);
      })
    ));
    const summarizeLiveOverview = vi.fn(async () => ({ summary: 'Active overview', summarized: true }));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_term_clr',
          brainLabel: 'Main',
          taskId: 'tsk_last_act',
          title: 'Last active task',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Working phase raw text',
          lastAudit: {
            verb: 'REWORK',
            round: 1,
            counts: { p0: 1, p1: 0, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 1,
            findingsCount: 1,
            summary: 'Round 1 rework failure',
          },
          createdAt: 100,
          updatedAt: 500,
          isTerminal: false,
          needsAttention: false,
        },
      ],
    });

    const view = render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);
    await waitFor(() => expect(cardResolvers.has('tsk_last_act:Round 1 rework failure')).toBe(true));
    await act(async () => {
      cardResolvers.get('tsk_last_act:Round 1 rework failure')!({ summary: 'AI Working-Phase Audit R1', summarized: true });
    });
    await waitFor(() => expect(cardResolvers.has('tsk_last_act:Working phase raw text')).toBe(true));
    await act(async () => {
      cardResolvers.get('tsk_last_act:Working phase raw text')!({ summary: 'AI Working-Phase Live', summarized: true });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="task-mode-card-tsk_last_act"] .global-task-audit-strip-summary')?.textContent).toBe('AI Working-Phase Audit R1');
    });

    // Transition the last active task to terminal 'done' with Round 2 PASS while Round 2 terminal summarization hangs!
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_term_clr',
            brainLabel: 'Main',
            taskId: 'tsk_last_act',
            title: 'Last active task',
            status: 'done',
            flags: [],
            round: 2,
            checklist: { total: 1, implemented: 1, audited: 1 },
            lastAudit: {
              verb: 'PASS',
              round: 2,
              counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
              blocking: ['P0'],
              blockingCount: 0,
              findingsCount: 0,
              summary: 'Round 2 PASS HEAD abcdef123456 clean; Final done summary',
            },
            createdAt: 100,
            updatedAt: 600,
            isTerminal: true,
            needsAttention: false,
          },
        ],
      });
    });

    // While terminal summary hangs, finished card MUST NOT show old working-phase retained summary ('AI Working-Phase Audit R1')!
    await waitFor(() => expect(cardResolvers.has('tsk_last_act:Round 2 PASS HEAD abcdef123456 clean; Final done summary')).toBe(true));
    const finishedStrip = document.querySelector('[data-testid="task-mode-card-tsk_last_act"] .global-task-audit-strip-summary');
    expect(finishedStrip?.textContent).not.toBe('AI Working-Phase Audit R1');
    expect(finishedStrip?.textContent).toBe('Final done summary');
    expect(screen.queryByTestId('task-mode-live-overview')).toBeNull();

    // Exact terminal AI summary still renders normally once settled
    await act(async () => {
      cardResolvers.get('tsk_last_act:Round 2 PASS HEAD abcdef123456 clean; Final done summary')!({ summary: 'AI Final Done R2', summarized: true });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="task-mode-card-tsk_last_act"] .global-task-audit-strip-summary')?.textContent).toBe('AI Final Done R2');
    });

    view.unmount();
    resetNativeProTaskSummaryCacheForTesting();
  });

  it('retains terminal card Crown summary across audit updates while another task remains active, replacing directly in place on settle', async () => {
    resetNativeProTaskSummaryCacheForTesting();
    const cardResolvers = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const summarizeTaskSummary = vi.fn(({ taskId, rawText }: { taskId: string; rawText: string }) => (
      new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        cardResolvers.set(`${taskId}:${rawText}`, resolve);
      })
    ));
    const summarizeLiveOverview = vi.fn(async () => ({ summary: 'Active A overview', summarized: true }));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          summarizeTaskSummary,
          summarizeLiveOverview,
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true, isTrialEligible: false })),
        },
      },
    });

    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    globalTaskModeStore.setState({
      loading: false,
      connected: true,
      connecting: false,
      servers: [{ id: 'srv-1', name: 'M3', online: true }],
      brains: [],
      tasks: [
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_act_a',
          brainLabel: 'Main A',
          taskId: 'tsk_a_live',
          title: 'Active Task A',
          status: 'working',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 0, audited: 0 },
          liveSummary: 'Active A working',
          createdAt: 100,
          updatedAt: 900,
          isTerminal: false,
          needsAttention: false,
        },
        {
          serverId: 'srv-1',
          serverName: 'M3',
          serverOnline: true,
          projectName: 'imcodes',
          brainSession: 'deck_term_b',
          brainLabel: 'Main B',
          taskId: 'tsk_b_term',
          title: 'Task B',
          status: 'passed',
          flags: [],
          round: 1,
          checklist: { total: 1, implemented: 1, audited: 1 },
          lastAudit: {
            verb: 'PASS',
            round: 1,
            counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
            blocking: ['P0'],
            blockingCount: 0,
            findingsCount: 0,
            summary: 'Round 1 PASS initial audit',
          },
          createdAt: 100,
          updatedAt: 800,
          isTerminal: false,
          needsAttention: false,
        },
      ],
    });

    const view = render(<GlobalTaskModeView onExit={vi.fn()} onJumpToSession={vi.fn()} proUnlocked />);
    await waitFor(() => expect(cardResolvers.has('tsk_a_live:Active A working')).toBe(true));
    await act(async () => {
      cardResolvers.get('tsk_a_live:Active A working')!({ summary: 'AI A working', summarized: true });
    });
    await waitFor(() => expect(cardResolvers.has('tsk_b_term:Round 1 PASS initial audit')).toBe(true));
    await act(async () => {
      cardResolvers.get('tsk_b_term:Round 1 PASS initial audit')!({ summary: 'AI B Audit R1', summarized: true });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="task-mode-card-tsk_b_term"] .global-task-audit-strip-summary')?.textContent).toBe('AI B Audit R1');
    });

    // B transitions to terminal 'done' with updated audit summary while A remains active and B's new terminal summary hangs!
    await act(async () => {
      globalTaskModeStore.setState({
        tasks: [
          {
            serverId: 'srv-1',
            serverName: 'M3',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_act_a',
            brainLabel: 'Main A',
            taskId: 'tsk_a_live',
            title: 'Active Task A',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            liveSummary: 'Active A working',
            createdAt: 100,
            updatedAt: 900,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-1',
            serverName: 'M3',
            serverOnline: true,
            projectName: 'imcodes',
            brainSession: 'deck_term_b',
            brainLabel: 'Main B',
            taskId: 'tsk_b_term',
            title: 'Task B',
            status: 'done',
            flags: [],
            round: 2,
            checklist: { total: 1, implemented: 1, audited: 1 },
            lastAudit: {
              verb: 'PASS',
              round: 2,
              counts: { p0: 0, p1: 0, p2: 0, p3: 0, p4: 0 },
              blocking: ['P0'],
              blockingCount: 0,
              findingsCount: 0,
              summary: 'Round 2 PASS HEAD 1234567890ab noisy terminal log',
            },
            createdAt: 100,
            updatedAt: 950,
            isTerminal: true,
            needsAttention: false,
          },
        ],
      });
    });

    await waitFor(() => expect(cardResolvers.has('tsk_b_term:Round 2 PASS HEAD 1234567890ab noisy terminal log')).toBe(true));
    // While R2 terminal summary hangs (and A is still active), B MUST keep showing old Crown 'AI B Audit R1' (never raw log)!
    const bCard = document.querySelector('[data-testid="task-mode-card-tsk_b_term"]')!;
    expect(bCard.querySelector('.global-task-audit-strip-summary')?.textContent).toBe('AI B Audit R1');
    expect(bCard.querySelector('[data-testid="task-mode-audit-ai-badge-tsk_b_term"]')).not.toBeNull();

    // Resolving R2 terminal summary replaces 'AI B Audit R1' directly with 'AI B Audit R2'!
    await act(async () => {
      cardResolvers.get('tsk_b_term:Round 2 PASS HEAD 1234567890ab noisy terminal log')!({ summary: 'AI B Audit R2', summarized: true });
    });
    await waitFor(() => {
      expect(bCard.querySelector('.global-task-audit-strip-summary')?.textContent).toBe('AI B Audit R2');
      expect(bCard.querySelector('[data-testid="task-mode-audit-ai-badge-tsk_b_term"]')).not.toBeNull();
    });

    view.unmount();
    resetNativeProTaskSummaryCacheForTesting();
  });

  it('supports 3+-level group switcher bar drill-down, Mine/All tabs, owner labels, initialGroupId fallback, and hides Open session on pure org_oversight', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const now = Date.now();
    const view = render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
        initialGroupId="grp-missing"
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;

    // No groups -> group switcher bar stays hidden
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [{ id: 'srv-plain', name: 'Plain', online: true }],
        brains: [],
        tasks: [],
        mutedServerIds: [],
      });
    });
    expect(screen.queryByTestId('task-mode-group-bar')).toBeNull();

    // Populate own + pure org_oversight + mixed org_oversight+participant servers with 3+-level groupAncestors
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now + 100,
        servers: [
          {
            id: 'srv-own',
            name: 'My Box',
            online: true,
            accessScope: 'owner',
            shareRole: 'owner',
          },
          {
            id: 'srv-pay',
            name: 'Payments Host',
            online: true,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            groupId: 'grp-pay',
            groupName: 'Payments',
            groupAncestors: [
              { id: 'grp-co', name: 'Company' },
              { id: 'grp-rnd', name: 'R&D' },
              { id: 'grp-be', name: 'Backend' },
            ],
            ownerLabel: 'Alice',
          },
          {
            id: 'srv-mixed',
            name: 'Mixed Host',
            online: true,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            hasDirectShare: true,
            sessionRoles: { deck_mixed_brain: 'participant' },
            groupId: 'grp-ops',
            groupName: 'Ops',
            groupAncestors: [{ id: 'grp-co', name: 'Company' }],
            ownerLabel: 'Bob',
          },
        ],
        brains: [
          {
            serverId: 'srv-own',
            serverName: 'My Box',
            serverOnline: true,
            sessionName: 'deck_own_brain',
            projectName: 'own',
            label: 'Own Brain',
            state: 'idle',
            agentType: 'claude-code',
          },
          {
            serverId: 'srv-pay',
            serverName: 'Payments Host',
            serverOnline: true,
            sessionName: 'deck_pay_brain',
            projectName: 'pay',
            label: 'Pay Brain',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            ownerLabel: 'Alice',
          },
          {
            serverId: 'srv-mixed',
            serverName: 'Mixed Host',
            serverOnline: true,
            sessionName: 'deck_mixed_brain',
            projectName: 'mixed',
            label: 'Mixed Brain',
            state: 'idle',
            agentType: 'claude-code',
            accessScope: 'org_oversight',
            shareRole: 'participant',
            ownerLabel: 'Bob',
          },
        ],
        tasks: [
          {
            serverId: 'srv-own',
            serverName: 'My Box',
            serverOnline: true,
            projectName: 'own',
            brainSession: 'deck_own_brain',
            brainLabel: 'Own Brain',
            taskId: 'tsk_own',
            title: 'Own task',
            status: 'working',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 1000,
            updatedAt: now - 500,
            isTerminal: false,
            needsAttention: false,
          },
          {
            serverId: 'srv-pay',
            serverName: 'Payments Host',
            serverOnline: true,
            projectName: 'pay',
            brainSession: 'deck_pay_brain',
            brainLabel: 'Pay Brain',
            taskId: 'tsk_pay',
            title: 'Oversight pay task',
            status: 'working',
            flags: [],
            round: 0,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: now - 1000,
            updatedAt: now - 400,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            groupId: 'grp-pay',
            groupName: 'Payments',
            ownerLabel: 'Alice',
          },
          {
            serverId: 'srv-mixed',
            serverName: 'Mixed Host',
            serverOnline: true,
            projectName: 'mixed',
            brainSession: 'deck_mixed_brain',
            brainLabel: 'Mixed Brain',
            taskId: 'tsk_mixed',
            title: 'Mixed participant task',
            status: 'working',
            flags: [],
            round: 0,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: now - 1000,
            updatedAt: now - 300,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'org_oversight',
            shareRole: 'participant',
            groupId: 'grp-ops',
            groupName: 'Ops',
            ownerLabel: 'Bob',
          },
        ],
        mutedServerIds: [],
      });
    });

    // initialGroupId="grp-missing" falls back cleanly to All showing all 3 tasks
    expect(screen.getByTestId('task-mode-group-bar')).toBeTruthy();
    expect(screen.getByTestId('task-mode-group-tab-all').textContent).toContain('3');
    expect(screen.getByTestId('task-mode-group-tab-mine').textContent).toContain('2');
    expect(screen.getByTestId('task-mode-group-tab-grp-co').textContent).toContain('2');
    expect(screen.getByTestId('task-mode-owner-tsk_pay').textContent).toBe('Alice');
    expect(screen.getByTestId('task-mode-owner-tsk_mixed').textContent).toBe('Bob');
    expect(screen.queryByTestId('task-mode-owner-tsk_own')).toBeNull();

    // Pure org_oversight hides Open session on card, context menu, and Brief modal while keeping Brief & Progress
    expect(screen.queryByTestId('task-mode-running-jump-tsk_pay')).toBeNull();
    expect(screen.getByTestId('task-mode-running-brief-tsk_pay')).toBeTruthy();
    expect(screen.getByTestId('task-mode-running-jump-tsk_mixed')).toBeTruthy();

    fireEvent.click(screen.getByTestId('task-mode-running-brief-tsk_pay'));
    await waitFor(() => expect(screen.getByTestId('global-task-brief-hud')).toBeTruthy());
    expect(screen.queryByTestId('global-task-brief-open-session')).toBeNull();
    fireEvent.click(screen.getByTestId('global-task-brief-footer-close'));

    // Drill down: Company -> R&D -> Backend -> Payments
    fireEvent.click(screen.getByTestId('task-mode-group-tab-grp-co'));
    expect(screen.queryByTestId('task-mode-card-tsk_own')).toBeNull();
    expect(screen.getByTestId('task-mode-card-tsk_pay')).toBeTruthy();
    expect(screen.getByTestId('task-mode-card-tsk_mixed')).toBeTruthy();
    expect(screen.getByTestId('task-mode-subgroup-bar')).toBeTruthy();

    fireEvent.click(screen.getByTestId('task-mode-group-tab-grp-rnd'));
    expect(screen.queryByTestId('task-mode-card-tsk_mixed')).toBeNull();
    expect(screen.getByTestId('task-mode-card-tsk_pay')).toBeTruthy();

    fireEvent.click(screen.getByTestId('task-mode-group-tab-grp-be'));
    fireEvent.click(screen.getByTestId('task-mode-group-tab-grp-pay'));
    expect(screen.getByTestId('task-mode-card-tsk_pay')).toBeTruthy();

    // Mine tab shows own + mixed direct share, hides pure oversight
    fireEvent.click(screen.getByTestId('task-mode-group-tab-mine'));
    expect(screen.getByTestId('task-mode-card-tsk_own')).toBeTruthy();
    expect(screen.getByTestId('task-mode-card-tsk_mixed')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-card-tsk_pay')).toBeNull();

    // Server filter shows ownerLabel subtitle/tooltip
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    expect(screen.getByTestId('task-mode-server-filter-list').textContent).toContain('Alice');

    view.unmount();
  });

  it('unmutes only pre-muted servers inside initialGroupId subtree once and preserves other mutes and subsequent manual mute', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    globalTaskModeStore.setMutedServerIds(['srv-pay', 'srv-other-muted']);
    const now = Date.now();
    const view = render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
        initialGroupId="grp-pay"
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [
          {
            id: 'srv-pay',
            name: 'Pay Host',
            online: true,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            hasOrgOversight: true,
            groupId: 'grp-pay',
            groupName: 'Payments',
            groupAncestors: [{ id: 'grp-co', name: 'Company' }, { id: 'grp-rnd', name: 'R&D' }],
          },
          {
            id: 'srv-other-muted',
            name: 'Other Host',
            online: true,
            groupId: 'grp-other',
            groupName: 'Other',
          },
        ],
        brains: [],
        tasks: [],
        appliedFilter: { mutedServerIds: ['srv-pay', 'srv-other-muted'], mutedProjectKeys: [] },
      });
    });

    // Only srv-pay is unmuted; srv-other-muted remains muted and SET_FILTER refreshes the subscription
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY)!)).toEqual(['srv-other-muted']);
    });
    expect(ws.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: GLOBAL_TASK_MODE_MSG.SET_FILTER,
      mutedServerIds: ['srv-other-muted'],
    });

    // Server sends refreshed snapshot with grp-pay task -> immediately visible
    await act(async () => {
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now + 100,
        servers: [
          {
            id: 'srv-pay',
            name: 'Pay Host',
            online: true,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            hasOrgOversight: true,
            groupId: 'grp-pay',
            groupName: 'Payments',
            groupAncestors: [{ id: 'grp-co', name: 'Company' }, { id: 'grp-rnd', name: 'R&D' }],
          },
          {
            id: 'srv-other-muted',
            name: 'Other Host',
            online: true,
            groupId: 'grp-other',
            groupName: 'Other',
          },
        ],
        brains: [],
        tasks: [
          {
            serverId: 'srv-pay',
            serverName: 'Pay Host',
            serverOnline: true,
            projectName: 'pay',
            brainSession: 'deck_pay_brain',
            brainLabel: 'Pay Brain',
            taskId: 'tsk_pay_visible',
            title: 'Deep group visible task',
            status: 'working',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 1000,
            updatedAt: now,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            groupId: 'grp-pay',
            groupName: 'Payments',
          },
        ],
        appliedFilter: { mutedServerIds: ['srv-other-muted'], mutedProjectKeys: [] },
      });
    });
    expect(screen.getByTestId('task-mode-card-tsk_pay_visible')).toBeTruthy();

    // Subsequent manual mute MUST stay muted (one-time unmute never re-triggers)
    fireEvent.click(screen.getByTestId('task-mode-server-filter-btn'));
    fireEvent.click(screen.getByTestId('task-mode-server-toggle-srv-pay'));
    expect(screen.queryByTestId('task-mode-card-tsk_pay_visible')).toBeNull();
    expect(JSON.parse(localStorage.getItem(GLOBAL_TASK_MUTED_SERVERS_STORAGE_KEY)!)).toEqual([
      'srv-other-muted',
      'srv-pay',
    ]);

    view.unmount();
  });

  it('uses per-session share provenance for Mine tab and Open session on mixed direct + oversight servers', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const now = Date.now();
    const view = render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [
          {
            id: 'srv-mixed-scoped',
            name: 'Mixed Scoped',
            online: true,
            scope: 'sessions',
            accessScope: 'session_share',
            shareRole: 'participant',
            hasDirectShare: true,
            hasOrgOversight: true,
            directSharedBrainSessions: ['deck_direct_a'],
            allowedBrainSessions: ['deck_direct_a', 'deck_oversight_b'],
            sessionRoles: { deck_direct_a: 'participant', deck_oversight_b: 'viewer' },
            groupId: 'grp-mix',
            groupName: 'Mix Dept',
          },
          {
            id: 'srv-mixed-full-view',
            name: 'Mixed Full Viewer',
            online: true,
            scope: 'full',
            accessScope: 'org_oversight',
            shareRole: 'viewer',
            hasDirectShare: true,
            hasOrgOversight: true,
            directSharedBrainSessions: ['deck_view_a'],
            groupId: 'grp-mix',
            groupName: 'Mix Dept',
          },
        ],
        brains: [],
        tasks: [
          {
            serverId: 'srv-mixed-scoped',
            serverName: 'Mixed Scoped',
            serverOnline: true,
            projectName: 'dir-a',
            brainSession: 'deck_direct_a',
            brainLabel: 'Direct A',
            taskId: 'tsk_dir_a',
            title: 'Direct session A',
            status: 'working',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 1000,
            updatedAt: now,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'session_share',
            shareRole: 'participant',
          },
          {
            serverId: 'srv-mixed-scoped',
            serverName: 'Mixed Scoped',
            serverOnline: true,
            projectName: 'ovs-b',
            brainSession: 'deck_oversight_b',
            brainLabel: 'Oversight B',
            taskId: 'tsk_ovs_b',
            title: 'Oversight session B',
            status: 'working',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 1000,
            updatedAt: now,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'session_share',
            shareRole: 'viewer',
          },
          {
            serverId: 'srv-mixed-full-view',
            serverName: 'Mixed Full Viewer',
            serverOnline: true,
            projectName: 'view-a',
            brainSession: 'deck_view_a',
            brainLabel: 'Direct Viewer A',
            taskId: 'tsk_view_a',
            title: 'Direct viewer session A',
            status: 'working',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 1000,
            updatedAt: now,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
          },
          {
            serverId: 'srv-mixed-full-view',
            serverName: 'Mixed Full Viewer',
            serverOnline: true,
            projectName: 'sib',
            brainSession: 'deck_ovs_sib',
            brainLabel: 'Oversight Sib',
            taskId: 'tsk_ovs_sib',
            title: 'Oversight sibling',
            status: 'working',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 1000,
            updatedAt: now,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'org_oversight',
            shareRole: 'viewer',
          },
        ],
        mutedServerIds: [],
      });
    });

    // All tab: direct sessions show Open session; oversight-only sessions hide Open session even when server accessScope is session_share
    expect(screen.getByTestId('task-mode-running-jump-tsk_dir_a')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-running-jump-tsk_ovs_b')).toBeNull();
    expect(screen.getByTestId('task-mode-running-jump-tsk_view_a')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-running-jump-tsk_ovs_sib')).toBeNull();

    // Mine tab: only direct-granted sessions appear (tsk_dir_a + tsk_view_a), NOT oversight-only sessions (tsk_ovs_b + tsk_ovs_sib)
    fireEvent.click(screen.getByTestId('task-mode-group-tab-mine'));
    expect(screen.getByTestId('task-mode-card-tsk_dir_a')).toBeTruthy();
    expect(screen.getByTestId('task-mode-card-tsk_view_a')).toBeTruthy();
    expect(screen.queryByTestId('task-mode-card-tsk_ovs_b')).toBeNull();
    expect(screen.queryByTestId('task-mode-card-tsk_ovs_sib')).toBeNull();

    view.unmount();
  });

  it('renders groupName and ownerLabel on owner-role cards without Shared tooltip and avoids clipping Read-only chip via CSS', async () => {
    const { GlobalTaskModeView } = await import('../../src/components/GlobalTaskModeView.js');
    const now = Date.now();
    const view = render(
      <GlobalTaskModeView
        onExit={vi.fn()}
        onJumpToSession={vi.fn()}
      />,
    );

    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    const ws = MockWebSocket.instances[0]!;
    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage({
        type: GLOBAL_TASK_MODE_MSG.SNAPSHOT,
        ts: now,
        servers: [
          {
            id: 'srv-owner-meta',
            name: 'Team Host',
            online: true,
            accessScope: 'owner',
            shareRole: 'owner',
            groupId: 'grp-platform',
            groupName: 'Platform Team',
            ownerLabel: 'Alex',
          },
          {
            id: 'srv-owner-plain',
            name: 'Personal Host',
            online: true,
            accessScope: 'owner',
            shareRole: 'owner',
          },
        ],
        brains: [],
        tasks: [
          {
            serverId: 'srv-owner-meta',
            serverName: 'Team Host',
            serverOnline: true,
            projectName: 'core',
            brainSession: 'deck_core_brain',
            brainLabel: 'Core Brain',
            taskId: 'tsk_owner_meta',
            title: 'Owner card with group and owner metadata',
            status: 'working',
            flags: [],
            round: 1,
            checklist: { total: 1, implemented: 0, audited: 0 },
            createdAt: now - 1000,
            updatedAt: now,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'owner',
            shareRole: 'owner',
            groupId: 'grp-platform',
            groupName: 'Platform Team',
            ownerLabel: 'Alex',
          },
          {
            serverId: 'srv-owner-plain',
            serverName: 'Personal Host',
            serverOnline: true,
            projectName: 'solo',
            brainSession: 'deck_solo_brain',
            brainLabel: 'Solo Brain',
            taskId: 'tsk_owner_plain',
            title: 'Personal owner card without metadata',
            status: 'working',
            flags: [],
            round: 0,
            checklist: { total: 0, implemented: 0, audited: 0 },
            createdAt: now - 1000,
            updatedAt: now,
            isTerminal: false,
            needsAttention: false,
            accessScope: 'owner',
            shareRole: 'owner',
          },
        ],
        mutedServerIds: [],
      });
    });

    const scopeBadge = screen.getByTestId('task-mode-share-scope-tsk_owner_meta');
    expect(scopeBadge.textContent).toBe('Platform Team');
    expect(scopeBadge.getAttribute('title')).toBe('Platform Team');
    expect(scopeBadge.getAttribute('title')?.toLowerCase()).not.toContain('shared');
    expect(screen.getByTestId('task-mode-owner-tsk_owner_meta').textContent).toBe('Alex');

    // Personal owner card with neither groupName nor ownerLabel renders neither badge
    expect(screen.queryByTestId('task-mode-share-scope-tsk_owner_plain')).toBeNull();
    expect(screen.queryByTestId('task-mode-owner-tsk_owner_plain')).toBeNull();

    // CSS invariant check: quick-actions group expands to fit Read-only chip without fixed 40px clipping
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const webRoot = process.cwd().endsWith('/web') ? process.cwd() : resolve(process.cwd(), 'web');
    const stylesCss = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
    const briefCss = readFileSync(resolve(webRoot, 'src/components/global-task-mode-brief.css'), 'utf8');

    expect(stylesCss).toMatch(/\.global-task-card-quick-actions\s*\{[^}]*display:\s*inline-flex;[^}]*flex:\s*0\s+0\s+auto;[^}]*margin-left:\s*auto;/s);
    const viewerRule = stylesCss.match(/\.global-task-viewer-chip\s*\{([^}]*)\}/s);
    expect(viewerRule).not.toBeNull();
    expect(viewerRule![1]).not.toMatch(/margin-left:\s*auto/);

    const briefQuickActionsRule = briefCss.match(/\.global-task-card\s+\.global-task-card-quick-actions\s*\{([^}]*)\}/s);
    expect(briefQuickActionsRule).not.toBeNull();
    expect(briefQuickActionsRule![1]).toMatch(/flex:\s*0\s+0\s+auto;/);
    expect(briefQuickActionsRule![1]).toMatch(/width:\s*auto;/);
    expect(briefQuickActionsRule![1]).not.toMatch(/flex:\s*0\s+0\s+40px;/);
    expect(briefQuickActionsRule![1]).not.toMatch(/(?<!min-)width:\s*40px;/);
    expect(briefCss).toMatch(/\.global-task-card\s+\.global-task-card-quick-actions\s+\.global-task-viewer-chip\s*\{[^}]*margin-left:\s*0;/s);

    view.unmount();
  });
});
