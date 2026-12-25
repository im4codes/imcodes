/**
 * @vitest-environment jsdom
 *
 * SessionControls inline `:` / `：` server quick-picker tests:
 * - Opens `.controls-server-picker` on halfwidth `:` and fullwidth `：`
 * - Filters by server name, remark, and serverId via shared `filterCollabServers`
 * - Supports keyboard ArrowDown/ArrowUp/Enter/Tab/Escape and mouse mousedown selection
 * - Replaces mid-sentence `:query` range without swallowing trailing text
 * - Does not falsely trigger on `注意：`, `12:30`, `http://...`, or `::(id)-(name)`
 * - Refetches server list on closed->open edge, suppresses on paste / IME composition
 */
import { render, cleanup, fireEvent, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CollabServerOption } from '../src/hooks/useCollabServers.js';
import type { UseQuickDataResult } from '../src/components/QuickInputPanel.js';

if (typeof Element !== 'undefined' && typeof Element.prototype.scrollIntoView !== 'function') {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { value: () => {}, writable: true, configurable: true });
}
if (typeof document !== 'undefined' && typeof (document as { execCommand?: unknown }).execCommand !== 'function') {
  Object.defineProperty(document, 'execCommand', { value: () => false, writable: true, configurable: true });
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en', changeLanguage: vi.fn() } }),
}));

const serverList: CollabServerOption[] = [
  { serverId: 'srv-mini', name: 'mini', online: true, remark: 'Mac build box', status: 'online', lastHeartbeatAt: 1000 },
  { serverId: 'srv-k1', name: 'k1-srv', online: true, remark: 'Primary Linux dev', status: 'online', lastHeartbeatAt: 1000 },
  { serverId: 'srv-gz', name: 'gz-36', online: false, remark: '广州节点', status: 'offline', lastHeartbeatAt: 500 },
];

const refetchServersMock = vi.fn(async () => serverList);

vi.mock('../src/hooks/useCollabServers.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/hooks/useCollabServers.js')>();
  return {
    ...orig,
    useCollabServers: (query?: string) => ({
      servers: serverList,
      filtered: orig.filterCollabServers(serverList, query),
      loaded: true,
      loading: false,
      error: null,
      stale: false,
      refetch: refetchServersMock,
    }),
  };
});

vi.mock('../src/api/agent-skills.js', () => ({
  listAgentSkills: vi.fn(async () => []),
}));

import { SessionControls, readComposerElementText } from '../src/components/SessionControls.js';

const quickData: UseQuickDataResult = {
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(), addCommand: vi.fn(), addPhrase: vi.fn(),
  removeCommand: vi.fn(), removePhrase: vi.fn(), removeHistory: vi.fn(),
  removeSessionHistory: vi.fn(), clearHistory: vi.fn(), clearSessionHistory: vi.fn(),
};

function makeWs() {
  return {
    connected: true,
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    send: vi.fn(),
    sendInput: vi.fn(),
    onMessage: vi.fn(() => () => {}),
  } as any;
}

function renderControls(over: Record<string, unknown> = {}) {
  const ws = makeWs();
  const onSend = vi.fn();
  const result = render(
    <SessionControls
      ws={ws}
      activeSession={{ name: 'deck_app_brain', project: 'app', role: 'brain', agentType: 'claude-code', state: 'idle', projectDir: '/work/app' } as any}
      quickData={quickData}
      serverId="srv-k1"
      sessions={[]}
      connected
      onSend={onSend}
      {...over}
    />,
  );
  const input = result.container.querySelector('.controls-input') as HTMLElement;
  return { ...result, input, ws, onSend };
}

function setTextAndCaret(el: HTMLElement, text: string, caretOffset = text.length) {
  el.textContent = text;
  const node = el.firstChild;
  if (node) {
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.setStart(node, Math.max(0, Math.min(caretOffset, text.length)));
      range.collapse(true);
      sel?.removeAllRanges();
      sel?.addRange(range);
    } catch { /* ignore */ }
  }
}

function typeText(el: HTMLElement, text: string, caretOffset = text.length, extraInit: Record<string, unknown> = {}) {
  setTextAndCaret(el, text, caretOffset);
  fireEvent.input(el, extraInit);
}

beforeEach(() => {
  refetchServersMock.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('SessionControls inline : / ： server picker', () => {
  it('opens on halfwidth : and fullwidth ：, filters by name and remark, and refetches on open edge', async () => {
    const { container, input } = renderControls();

    // Halfwidth :
    typeText(input, ':');
    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')).not.toBeNull();
    });
    expect(refetchServersMock).toHaveBeenCalledTimes(1);
    const allOptions = container.querySelectorAll('.controls-server-picker [role="option"]');
    expect(allOptions).toHaveLength(3);
    // Current server badge rendered for srv-k1
    expect(container.querySelector('[data-server-id="srv-k1"]')?.textContent).toContain('server_ref.current_badge');
    // Offline hint rendered for srv-gz
    expect(container.querySelector('[data-server-id="srv-gz"]')?.textContent).toContain('server_ref.offline_hint');

    // Typing query filters without extra refetch calls
    typeText(input, ':mi');
    await waitFor(() => {
      expect(container.querySelectorAll('.controls-server-picker [role="option"]')).toHaveLength(1);
    });
    expect(container.querySelector('[data-server-id="srv-mini"]')).not.toBeNull();
    expect(refetchServersMock).toHaveBeenCalledTimes(1);

    // Fullwidth ： with Chinese remark query
    typeText(input, '请帮我看下 ：广州');
    await waitFor(() => {
      const opts = container.querySelectorAll('.controls-server-picker [role="option"]');
      expect(opts).toHaveLength(1);
      expect(opts[0]?.getAttribute('data-server-id')).toBe('srv-gz');
    });

    // Unmatched query displays localized empty state
    typeText(input, ':no-such-server');
    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')?.textContent).toContain('server_ref.no_results');
    });
  });

  it('supports keyboard ArrowDown/ArrowUp/Enter/Escape and mousedown selection', async () => {
    const { container, input, onSend } = renderControls();

    typeText(input, ':');
    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')).not.toBeNull();
    });

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    await waitFor(() => {
      expect(container.querySelector('[data-server-id="srv-k1"]')?.getAttribute('aria-selected')).toBe('true');
    });

    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')).toBeNull();
    });
    expect(readComposerElementText(input)).toBe('::(srv-k1)-(k1-srv) ');
    expect(onSend).not.toHaveBeenCalled();

    // Open again, Escape closes picker without clearing input
    typeText(input, '：mi');
    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')).not.toBeNull();
    });
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')).toBeNull();
    });
    expect(input.textContent).toBe('：mi');

    // Mouse mousedown selects without blurring
    typeText(input, 'hello :gz');
    await waitFor(() => {
      expect(container.querySelector('[data-server-id="srv-gz"]')).not.toBeNull();
    });
    fireEvent.mouseDown(container.querySelector('[data-server-id="srv-gz"]')!);
    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')).toBeNull();
    });
    expect(readComposerElementText(input)).toBe('hello ::(srv-gz)-(gz-36) ');
  });

  it('replaces mid-sentence :query without deleting trailing text', async () => {
    const { container, input } = renderControls();
    const sentence = '帮我去 :mi 检查一下';
    // Caret right after `:mi` (offset 7), before ` 检查一下`
    typeText(input, sentence, 7);
    await waitFor(() => {
      expect(container.querySelector('[data-server-id="srv-mini"]')).not.toBeNull();
    });
    fireEvent.mouseDown(container.querySelector('[data-server-id="srv-mini"]')!);
    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')).toBeNull();
    });
    expect(readComposerElementText(input)).toContain('帮我去 ::(srv-mini)-(mini)');
    expect(readComposerElementText(input)).toContain('检查一下');
  });

  it('does not falsely trigger on prose colons, times, URLs, double colons, existing markers, paste, or IME composition', async () => {
    const { container, input } = renderControls();
    const samples = [
      '注意：',
      '请帮我查一下：mini',
      '12:30',
      'http://example.com',
      'https://example.com',
      'foo:bar',
      '::',
      '：：',
      ':：',
      '：:',
      '::(srv-mini)-(mini)',
    ];
    for (const s of samples) {
      typeText(input, s);
      expect(container.querySelector('.controls-server-picker'), `should not open for ${s}`).toBeNull();
    }

    // IME composition suppresses trigger
    typeText(input, ':mi', 3, { isComposing: true });
    expect(container.querySelector('.controls-server-picker')).toBeNull();

    // Paste suppresses trigger on the following input event
    fireEvent.paste(input, {
      clipboardData: { getData: () => ':mi', files: [], types: ['text/plain'] },
    });
    typeText(input, ':mi');
    expect(container.querySelector('.controls-server-picker')).toBeNull();
  });

  it('stays mutually exclusive with @ in both input orders and preserves @ trigger ownership and range', async () => {
    const { container, input } = renderControls();

    // Order 1: `:` opens server picker, then `@` yields exclusively to `.at-picker`
    typeText(input, ':');
    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')).not.toBeNull();
    });
    typeText(input, ':@');
    await waitFor(() => {
      expect(container.querySelector('.at-picker')).not.toBeNull();
      expect(container.querySelector('.controls-server-picker')).toBeNull();
    });
    // Backspacing back to `:` re-opens `.controls-server-picker` cleanly
    typeText(input, ':');
    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')).not.toBeNull();
      expect(container.querySelector('.at-picker')).toBeNull();
    });

    // Order 2: `@` -> enter Servers stage -> type ` :` keeps ONLY `.at-picker` open with its query intact
    typeText(input, '@');
    await waitFor(() => {
      expect(container.querySelector('.at-picker')).not.toBeNull();
      expect(container.querySelector('.controls-server-picker')).toBeNull();
    });
    const serversCategory = container.querySelector('.at-picker [data-testid="at-picker-category-servers"]')
      ?? Array.from(container.querySelectorAll('.at-picker [role="option"]')).find((el) => el.textContent?.includes('server_ref.category'));
    expect(serversCategory).not.toBeNull();
    fireEvent.click(serversCategory!);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="at-picker-server-srv-mini"]')).not.toBeNull();
    });
    typeText(input, '@ :');
    await waitFor(() => {
      expect(container.querySelector('.at-picker')).not.toBeNull();
      expect(container.querySelector('.controls-server-picker')).toBeNull();
    });
    expect(container.querySelector('.at-picker')?.textContent).toContain(' :');

    // Also verify selecting a server inside `@` still replaces the `@` range cleanly and preserves leading text
    typeText(input, '@mini');
    await waitFor(() => {
      expect(container.querySelector('[data-testid="at-picker-server-srv-mini"]')).not.toBeNull();
      expect(container.querySelector('.controls-server-picker')).toBeNull();
    });
    fireEvent.click(container.querySelector('[data-testid="at-picker-server-srv-mini"]')!);
    await waitFor(() => {
      expect(container.querySelector('.at-picker')).toBeNull();
    });
    expect(readComposerElementText(input)).toBe('::(srv-mini)-(mini) ');
  });

  it('closes an open server picker on manual paste fallback (execCommand=false, no input event) so subsequent Enter sends normally', async () => {
    const { container, input, onSend } = renderControls();

    // Open server picker first via `:mi`
    typeText(input, ':mi');
    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')).not.toBeNull();
    });

    // Simulate manual paste fallback (execCommand returns false, NO subsequent input event)
    const origExec = (document as { execCommand?: unknown }).execCommand;
    Object.defineProperty(document, 'execCommand', { value: () => false, writable: true, configurable: true });
    try {
      fireEvent.paste(input, {
        clipboardData: { getData: () => ' unrelated text', files: [], types: ['text/plain'] },
      });
    } finally {
      Object.defineProperty(document, 'execCommand', { value: origExec, writable: true, configurable: true });
    }

    await waitFor(() => {
      expect(container.querySelector('.controls-server-picker')).toBeNull();
    });
    expect(input.textContent).toBe(':mi unrelated text');

    // Next Enter must send immediately rather than being swallowed by a stale server range
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
  });
});
