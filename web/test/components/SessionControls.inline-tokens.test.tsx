/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { SessionControls, readComposerElementText } from '../../src/components/SessionControls.js';
import type { SessionInfo } from '../../src/types.js';
import { COMPOSER_TOKEN_CHIP_CLASS, COMPOSER_TOKEN_RAW_ATTR } from '../../src/util/composer-inline-tokens.js';

const mockAliases = [
  { id: 'al_1', name: 'deploy_key', value: 'SUPER_SECRET_VALUE', description: 'prod key' },
];

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string) => key,
  }),
}));

vi.mock('../../src/api.js', () => ({
  apiFetch: vi.fn().mockResolvedValue({}),
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  fetchSupervisorDefaults: vi.fn().mockResolvedValue(null),
  getUserPref: vi.fn().mockResolvedValue(null),
  onUserPrefChanged: vi.fn(() => () => {}),
  patchSession: vi.fn().mockResolvedValue(undefined),
  patchSessionSupervision: vi.fn().mockResolvedValue(null),
  patchSubSession: vi.fn().mockResolvedValue(undefined),
  saveSessionSupervisorDefaults: vi.fn(async (_s: string, _n: string, v: unknown) => v),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  sendSessionViaHttp: vi.fn().mockResolvedValue(undefined),
  uploadFile: vi.fn(),
}));

vi.mock('../../src/hooks/useAliases.js', () => ({
  useAliases: () => ({
    aliases: mockAliases,
    filtered: mockAliases,
    loaded: true,
    loading: false,
    error: null,
    refetch: vi.fn().mockResolvedValue(mockAliases),
    save: vi.fn(),
    remove: vi.fn(),
  }),
}));

vi.mock('../../src/components/VoiceInput.js', () => ({
  isAvailable: () => false,
}));

const quickData = {
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(),
  addCommand: vi.fn(),
  addPhrase: vi.fn(),
  removeCommand: vi.fn(),
  removePhrase: vi.fn(),
  removeHistory: vi.fn(),
  removeSessionHistory: vi.fn(),
  clearHistory: vi.fn(),
  clearSessionHistory: vi.fn(),
};

function makeWs() {
  return {
    connected: true,
    send: vi.fn(),
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    sendSessionMessage: vi.fn().mockReturnValue('cmd_1'),
    sendInput: vi.fn(),
    requestSessionList: vi.fn(),
    subscribeTransportSession: vi.fn(),
    unsubscribeTransportSession: vi.fn(),
    onMessage: vi.fn(() => () => {}),
    onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
    getDaemonCapabilitySnapshot: vi.fn(() => null),
    isDaemonCapabilityStale: vi.fn(() => false),
  };
}

function makeSession(): SessionInfo {
  return {
    name: 'deck_proj_brain',
    project: 'proj',
    role: 'brain',
    agentType: 'claude-code',
    runtimeType: 'process',
    state: 'idle',
  } as SessionInfo;
}

describe('SessionControls inline reference capsules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders all 5 marker families via pendingPrefillText as pure capsules without action buttons', async () => {
    const parts = [
      '[CloudDoc: guide.md | id=cdoc_1]',
      '^^(1234567890)-(m3)',
      '::(srv_1)-(k1)',
      '$$(remote-host-tools@local)',
      ';;(deploy_key)',
    ];
    const raw = parts.join(' ');

    const onApplied = vi.fn();
    const { container } = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="srv_1"
        activeSession={makeSession()}
        quickData={quickData}
        pendingPrefillText={raw}
        onPendingPrefillApplied={onApplied}
      />,
    );

    const input = container.querySelector('.controls-input') as HTMLElement;
    await waitFor(() => expect(onApplied).toHaveBeenCalled());

    const chips = Array.from(input.querySelectorAll<HTMLElement>(`.${COMPOSER_TOKEN_CHIP_CLASS}`));
    expect(chips).toHaveLength(5);
    expect(chips.map((c) => c.getAttribute(COMPOSER_TOKEN_RAW_ATTR))).toEqual(parts);
    expect(input.querySelectorAll('button')).toHaveLength(0);
    // Secret alias value must NEVER appear in the composer DOM
    expect(input.textContent).not.toContain('SUPER_SECRET_VALUE');
    expect(readComposerElementText(input)).toBe(raw);
  });

  it('sends canonical raw text with buildAliasSendExtra intact', async () => {
    const ws = makeWs();
    const onSend = vi.fn();
    const raw = 'Check [CloudDoc: a.md | id=cdoc_1] using ;;(deploy_key)';
    const { container } = render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv_1"
        activeSession={makeSession()}
        quickData={quickData}
        pendingPrefillText={raw}
        onSend={onSend}
      />,
    );

    const input = container.querySelector('.controls-input') as HTMLElement;
    await waitFor(() => expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(2));

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    const [sessionName, sentText, meta] = onSend.mock.calls[0]!;
    expect(sessionName).toBe('deck_proj_brain');
    expect(sentText).toBe(raw);
    expect(meta?.extra?.resolvedAliases).toEqual({ deploy_key: 'SUPER_SECRET_VALUE' });
  });

  it('atomically deletes capsules via Backspace, Delete, and mobile beforeinput without leaving partial markers', async () => {
    const t1 = '[CloudDoc: a.md | id=cdoc_1]';
    const t2 = ';;(deploy_key)';
    const t3 = '^^(1234567890)-(m3)';
    const { container } = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="srv_1"
        activeSession={makeSession()}
        quickData={quickData}
        pendingPrefillText={`${t1}${t2}${t3}`}
      />,
    );

    const input = container.querySelector('.controls-input') as HTMLElement;
    await waitFor(() => expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(3));

    const placeAfter = (chipIndex: number) => {
      const chip = input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)[chipIndex]!;
      const range = document.createRange();
      range.setStartAfter(chip);
      range.collapse(true);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    };

    // 1. Backspace deletes t3 atomically
    placeAfter(2);
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(readComposerElementText(input)).toBe(`${t1}${t2}`);
    expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(2);

    // 2. Mobile beforeinput deleteContentBackward deletes t2 atomically
    placeAfter(1);
    const bi = new Event('beforeinput', { bubbles: true, cancelable: true }) as InputEvent;
    Object.defineProperty(bi, 'inputType', { value: 'deleteContentBackward' });
    input.dispatchEvent(bi);
    expect(bi.defaultPrevented).toBe(true);
    expect(readComposerElementText(input)).toBe(t1);
    expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(1);

    // 3. Delete at start of t1 deletes t1 atomically
    const firstChip = input.querySelector(`.${COMPOSER_TOKEN_CHIP_CLASS}`)!;
    const r = document.createRange();
    r.setStartBefore(firstChip);
    r.collapse(true);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    fireEvent.keyDown(input, { key: 'Delete' });
    expect(readComposerElementText(input)).toBe('');
    expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(0);
  });

  it('writes canonical raw markers on copy and cut when selection includes a capsule', async () => {
    const raw = 'hi [CloudDoc: copy.md | id=cdoc_7] ;;(deploy_key) bye';
    const { container } = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="srv_1"
        activeSession={makeSession()}
        quickData={quickData}
        pendingPrefillText={raw}
      />,
    );

    const input = container.querySelector('.controls-input') as HTMLElement;
    await waitFor(() => expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(2));

    const range = document.createRange();
    range.selectNodeContents(input);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    const store: Record<string, string> = {};
    const copyEvent = new Event('copy', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(copyEvent, 'clipboardData', {
      value: { setData: (k: string, v: string) => { store[k] = v; } },
    });
    input.dispatchEvent(copyEvent);
    expect(copyEvent.defaultPrevented).toBe(true);
    expect(store['text/plain']).toBe(raw);

    const cutStore: Record<string, string> = {};
    const cutEvent = new Event('cut', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(cutEvent, 'clipboardData', {
      value: { setData: (k: string, v: string) => { cutStore[k] = v; } },
    });
    input.dispatchEvent(cutEvent);
    expect(cutEvent.defaultPrevented).toBe(true);
    expect(cutStore['text/plain']).toBe(raw);
    expect(readComposerElementText(input)).toBe('');
  });

  it('does NOT rewrite DOM during IME composition and leaves incomplete markers plain', async () => {
    const { container } = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="srv_1"
        activeSession={makeSession()}
        quickData={quickData}
      />,
    );

    const input = container.querySelector('.controls-input') as HTMLElement;
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    input.textContent = ';;(deploy_key) ;;(partial';
    const composingInput = new Event('input', { bubbles: true }) as InputEvent;
    Object.defineProperty(composingInput, 'isComposing', { value: true });
    input.dispatchEvent(composingInput);

    // Must NOT touch DOM while composing
    expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(0);
    expect(input.textContent).toBe(';;(deploy_key) ;;(partial');

    // Once composition ends, complete marker renders as chip while partial stays plain text
    input.dispatchEvent(new Event('compositionend', { bubbles: true }));
    expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(1);
    expect(readComposerElementText(input)).toBe(';;(deploy_key) ;;(partial');
  });

  it('renders pasted text containing markers into capsules without leaving raw tags', async () => {
    const raw = 'Paste [CloudDoc: pasted.md | id=cdoc_p] and ::(srv_1)-(k1)';
    const { container } = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="srv_1"
        activeSession={makeSession()}
        quickData={quickData}
      />,
    );

    const input = container.querySelector('.controls-input') as HTMLElement;
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        files: [],
        getData: (type: string) => (type === 'text/plain' ? raw : ''),
      },
    });
    input.dispatchEvent(pasteEvent);

    await waitFor(() => {
      expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(2);
    });
    expect(readComposerElementText(input)).toBe(raw);
  });

  it('expands partial selections starting, ending, or contained inside chip labels on copy, cut, and beforeinput', async () => {
    const t1 = '[CloudDoc: a.md | id=cdoc_1]';
    const t2 = ';;(deploy_key)';
    const raw = `hi ${t1}${t2} end`;
    const { container } = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="srv_1"
        activeSession={makeSession()}
        quickData={quickData}
        pendingPrefillText={raw}
      />,
    );

    const input = container.querySelector('.controls-input') as HTMLElement;
    await waitFor(() => expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(2));

    const selectAndCopy = (range: Range) => {
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      const store: Record<string, string> = {};
      const ev = new Event('copy', { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(ev, 'clipboardData', {
        value: { setData: (k: string, v: string) => { store[k] = v; } },
      });
      input.dispatchEvent(ev);
      return { ev, text: store['text/plain'] };
    };

    const chips = input.querySelectorAll<HTMLElement>(`.${COMPOSER_TOKEN_CHIP_CLASS}`);
    const t1Label = chips[0]!.querySelector('.chat-cloud-doc-label')!.firstChild!;
    const t2Label = chips[1]!.querySelector('.chat-alias-ref-chip-label')!.firstChild!;
    const leadText = input.firstChild!;
    const trailText = input.lastChild!;

    // 1. Inside alias label -> outside trailing text
    const r1 = document.createRange();
    r1.setStart(t2Label, 2);
    r1.setEnd(trailText, 3);
    const c1 = selectAndCopy(r1);
    expect(c1.ev.defaultPrevented).toBe(true);
    expect(c1.text).toBe(`${t2} en`);

    // 2. Outside leading text -> inside t1 label
    const r2 = document.createRange();
    r2.setStart(leadText, 1);
    r2.setEnd(t1Label, 2);
    const c2 = selectAndCopy(r2);
    expect(c2.ev.defaultPrevented).toBe(true);
    expect(c2.text).toBe(`i ${t1}`);

    // 3. Completely inside t2 label (must NOT touch adjacent t1)
    const r3 = document.createRange();
    r3.setStart(t2Label, 1);
    r3.setEnd(t2Label, 5);
    const c3 = selectAndCopy(r3);
    expect(c3.ev.defaultPrevented).toBe(true);
    expect(c3.text).toBe(t2);

    // 4. Mobile beforeinput with non-collapsed getTargetRanges() strictly inside t2 label deletes ONLY t2
    const bi = new Event('beforeinput', { bubbles: true, cancelable: true }) as InputEvent;
    Object.defineProperty(bi, 'inputType', { value: 'deleteContentBackward' });
    Object.defineProperty(bi, 'getTargetRanges', {
      value: () => [{ startContainer: t2Label, startOffset: 1, endContainer: t2Label, endOffset: 5 }],
    });
    input.dispatchEvent(bi);
    expect(bi.defaultPrevented).toBe(true);
    expect(readComposerElementText(input)).toBe(`hi ${t1} end`);
    expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(1);

    // 5. Cut starting inside remaining chip label extends to full chip + trailing text
    const chipAfter = input.querySelector<HTMLElement>(`.${COMPOSER_TOKEN_CHIP_CLASS}`)!;
    const labelAfter = chipAfter.querySelector('.chat-cloud-doc-label')!.firstChild!;
    const trailAfter = input.lastChild!;
    const rCut = document.createRange();
    rCut.setStart(labelAfter, 1);
    rCut.setEnd(trailAfter, 2);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(rCut);
    const cutStore: Record<string, string> = {};
    const cutEv = new Event('cut', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(cutEv, 'clipboardData', {
      value: { setData: (k: string, v: string) => { cutStore[k] = v; } },
    });
    input.dispatchEvent(cutEv);
    expect(cutEv.defaultPrevented).toBe(true);
    expect(cutStore['text/plain']).toBe(`${t1} e`);
    expect(readComposerElementText(input)).toBe('hi nd');
    expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(0);
  });

  it('guards cut against IME composition without rebuilding DOM, then allows atomic cut after compositionend', async () => {
    const t1 = ';;(deploy_key)';
    const raw = `pre ${t1} post`;
    const { container } = render(
      <SessionControls
        ws={makeWs() as never}
        connected
        serverId="srv_1"
        activeSession={makeSession()}
        quickData={quickData}
        pendingPrefillText={raw}
      />,
    );

    const input = container.querySelector('.controls-input') as HTMLElement;
    await waitFor(() => expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(1));

    const chipBefore = input.querySelector<HTMLElement>(`.${COMPOSER_TOKEN_CHIP_CLASS}`)!;
    const labelNode = chipBefore.querySelector('.chat-alias-ref-chip-label')!.firstChild!;
    const range = document.createRange();
    range.setStart(labelNode, 1);
    range.setEnd(input.lastChild!, 3);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    // During IME composition: cut MUST NOT preventDefault or rebuild DOM
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    const cutDuringImeStore: Record<string, string> = {};
    const cutDuringIme = new Event('cut', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(cutDuringIme, 'clipboardData', {
      value: { setData: (k: string, v: string) => { cutDuringImeStore[k] = v; } },
    });
    input.dispatchEvent(cutDuringIme);

    expect(cutDuringIme.defaultPrevented).toBe(false);
    expect(cutDuringImeStore['text/plain']).toBeUndefined();
    expect(input.querySelector(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toBe(chipBefore);
    expect(readComposerElementText(input)).toBe(raw);

    // After compositionend: the exact same cut writes canonical raw text and deletes atomically
    input.dispatchEvent(new Event('compositionend', { bubbles: true }));
    sel.removeAllRanges();
    sel.addRange(range);
    const cutAfterImeStore: Record<string, string> = {};
    const cutAfterIme = new Event('cut', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(cutAfterIme, 'clipboardData', {
      value: { setData: (k: string, v: string) => { cutAfterImeStore[k] = v; } },
    });
    input.dispatchEvent(cutAfterIme);

    expect(cutAfterIme.defaultPrevented).toBe(true);
    expect(cutAfterImeStore['text/plain']).toBe(`${t1} po`);
    expect(readComposerElementText(input)).toBe('pre st');
    expect(input.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(0);
  });
});
