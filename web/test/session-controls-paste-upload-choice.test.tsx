/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import * as pendingUploadStore from '../src/pending-upload-store.js';
import {
  getCurrentServerDefaultUploadTransport,
  readServerDefaultUploadTransport,
  saveServerDefaultUploadTransport,
  setFileRelayUser,
  setServerR2RelayEnabled,
} from '../src/r2-relay-preference.js';
import { FILE_RELAY_MODE } from '@shared/r2-relay.js';
import { INLINE_PASTE_TEXT_CHAR_LIMIT } from '../src/composer-inline-limit.js';
import type { SessionInfo } from '../src/types.js';

const { directMocks, stableT, stableI18n } = vi.hoisted(() => ({
  directMocks: {
    uploadFileWithDirectFallback: vi.fn(),
    prewarmDirectFileLease: vi.fn(() => undefined),
  },
  stableI18n: { language: 'en', resolvedLanguage: 'en' },
  stableT: (key: string, opts?: Record<string, unknown>) => {
    if (key === 'upload.take_photo') return 'Take photo';
    if (key === 'upload.photo_library') return 'Photo library';
    if (key === 'upload.choice_title') return 'Choose upload method';
    if (key === 'upload.choice_hint') return 'Direct upload tries P2P first; relay transfers via relay service.';
    if (key === 'upload.choice_single') return `${String(opts?.name ?? '')} (${String(opts?.size ?? '')})`;
    if (key === 'upload.choice_multi') return `${String(opts?.count ?? 0)} files selected (${String(opts?.size ?? '')})`;
    if (key === 'upload.choice_more') return `+${String(opts?.count ?? 0)} more`;
    if (key === 'upload.choice_direct_btn') return 'Direct upload';
    if (key === 'upload.choice_remember_label') return 'Set as default for this machine';
    if (key === 'upload.choice_remember_hint') return 'Right-click or long-press the upload button anytime to change or clear the default.';
    if (key === 'upload.default_active_menu') return `Default: ${String(opts?.mode ?? '')}`;
    if (key === 'upload.upload_menu_with_default') return `${String(opts?.mode ?? '')} (right-click or long-press to change or clear the default)`;
    if (key === 'r2_relay.upload_btn') return 'Relay upload';
    if (key === 'common.cancel') return 'Cancel';
    return key;
  },
}));

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: stableI18n,
    t: stableT,
  }),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false, getPlatform: () => 'web' },
  registerPlugin: () => ({ start: async () => ({ started: true }), stop: async () => {} }),
}));

vi.mock('../src/direct-file-transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/direct-file-transfer.js')>();
  return {
    ...actual,
    prewarmDirectFileLease: directMocks.prewarmDirectFileLease,
    uploadFileWithDirectFallback: (...args: Parameters<typeof actual.uploadFileWithDirectFallback>) => (
      directMocks.uploadFileWithDirectFallback(...args)
    ),
  };
});

vi.mock('../src/components/QuickInputPanel.js', () => ({
  QuickInputPanel: () => null,
  EMPTY_QUICK_DATA: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  getNavigableHistory: () => [],
}));

vi.mock('../src/components/VoiceOverlay.js', () => ({
  VoiceOverlay: () => null,
}));

vi.mock('../src/components/VoiceInput.js', () => ({
  isAvailable: () => false,
}));

vi.mock('../src/components/AtPicker.js', () => ({
  AtPicker: () => {
    const [_unused] = useState(false);
    void _unused;
    return null;
  },
}));

vi.mock('../src/components/file-browser-lazy.js', () => ({
  FileBrowser: () => null,
}));

vi.mock('../src/api.js', () => ({
  ApiError: class ApiError extends Error {
    constructor(public status: number, public code: string) {
      super(code);
    }
  },
  uploadFile: vi.fn(),
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  getUserPref: vi.fn().mockResolvedValue(null),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  fetchSupervisorDefaults: vi.fn().mockResolvedValue(null),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  saveSessionSupervisorDefaults: async (_s: string, _n: string, v: unknown) => v,
  patchSession: vi.fn().mockResolvedValue(undefined),
  patchSessionSupervision: vi.fn().mockResolvedValue(null),
  patchSubSession: vi.fn().mockResolvedValue(undefined),
  sendSessionViaHttp: vi.fn().mockResolvedValue(undefined),
  onUserPrefChanged: vi.fn(() => () => {}),
}));

import { SessionControls, readComposerElementText, resetPendingUploadRecoveryForTests } from '../src/components/SessionControls.js';
import { FILE_UPLOAD_TRANSPORT_MODE } from '../src/direct-file-transfer.js';
import { resetUploadLifecycleForTests } from '../src/upload-suspend-wait.js';

const makeQuickData = () => ({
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
});

const makeSession = (name = 'my-session'): SessionInfo => ({
  name,
  project: 'my-project',
  role: 'w1',
  agentType: 'worker',
  state: 'idle',
  projectDir: '/tmp/project',
});

const makeWs = () => ({
  send: vi.fn(),
  sendSessionCommand: vi.fn(),
  sendSessionMessage: vi.fn(),
  sendSessionCommandUrgent: vi.fn(),
  cloneSessionGroup: vi.fn(),
  cancelSessionGroupClone: vi.fn(),
  sendInput: vi.fn(),
  requestSessionList: vi.fn(),
  p2pStatus: vi.fn(),
  p2pListDiscussions: vi.fn(),
  subscribeTransportSession: vi.fn(),
  unsubscribeTransportSession: vi.fn(),
  respondTransportApproval: vi.fn(),
  connected: true,
  targetsServer: vi.fn(() => true),
  subSessionSetModel: vi.fn(),
  fsListDir: vi.fn(() => 'req'),
  onMessage: vi.fn(() => () => {}),
  getDaemonCapabilitySnapshot: vi.fn(() => ({
    daemonId: 'd-1',
    capabilities: [],
    helloEpoch: 1,
    sentAt: Date.now(),
    observedAt: Date.now(),
  })),
  onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
  isDaemonCapabilityStale: vi.fn(() => false),
});

describe('SessionControls paste & drop upload transport choice when R2 relay is enabled', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    pendingUploadStore.resetPendingUploadStoreForTests();
    resetPendingUploadRecoveryForTests();
    resetUploadLifecycleForTests();
    vi.stubGlobal('indexedDB', new IDBFactory());
    setFileRelayUser('user-a');
    setServerR2RelayEnabled(false);
    directMocks.uploadFileWithDirectFallback.mockReset();
    directMocks.uploadFileWithDirectFallback.mockImplementation(async (opts: { file: File }) => ({
      ok: true,
      attachment: {
        id: `att-${opts.file.name}`,
        source: 'upload',
        serverId: 'srv-1',
        daemonPath: `/tmp/${opts.file.name}`,
        originalName: opts.file.name,
        size: opts.file.size,
        createdAt: '2026-12-01T00:00:00.000Z',
        downloadable: true,
      },
    }));
  });

  afterEach(() => {
    cleanup();
    setServerR2RelayEnabled(false);
    setFileRelayUser(null);
    pendingUploadStore.resetPendingUploadStoreForTests();
    resetPendingUploadRecoveryForTests();
    resetUploadLifecycleForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it.each(['owner', 'participant'] as const)('binds %s composer image uploads to the active session', async (role) => {
    const session = makeSession('bound-image-session');
    render(<SessionControls
      ws={makeWs() as never} connected={true}
      activeSession={role === 'owner' ? session : {
        ...session, sharedState: { targetKind: 'main', effectiveRole: 'participant', status: 'active' },
      }}
      quickData={makeQuickData() as never} serverId="srv-1" />);
    const file = new File(['image fixture'], 'preview.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [file], getData: () => '' } });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).toMatchObject({
      serverId: 'srv-1', sessionName: session.name, file,
    });
  });

  it('uploads immediately on paste and drop without prompting when R2 relay is disabled', async () => {
    setServerR2RelayEnabled(false);
    render(
      <SessionControls
        ws={makeWs() as never}
        connected={true}
        activeSession={makeSession('direct-only')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');
    const pastedFile = new File(['abc'], 'pasted.txt', { type: 'text/plain' });
    fireEvent.paste(input, {
      clipboardData: { files: [pastedFile], getData: () => '' },
    });

    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).not.toHaveProperty('preferRelay', true);

    const droppedFile = new File(['xyz'], 'dropped.png', { type: 'image/png' });
    fireEvent.drop(input, {
      dataTransfer: { files: [droppedFile], types: ['Files'], dropEffect: 'copy' },
    });

    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback.mock.calls[1]?.[0]).not.toHaveProperty('preferRelay', true);
  });

  it('pastes annotated chat text and paths alongside a synthesized image but uploads a normal screenshot', async () => {
    setServerR2RelayEnabled(false);
    render(
      <SessionControls
        ws={makeWs() as never}
        connected={true}
        activeSession={makeSession('direct-only')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');
    const file = new File(['image'], 'image.png', { type: 'image/png' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [file],
        getData: (type: string) => type === 'text/html'
          ? '<div class="chat-event"><p>Look at this:</p><span data-copy-text="#1:(/repo/image.png)">image.png</span></div>'
          : 'Look at this:\nimage.png',
      },
    });
    expect(readComposerElementText(input, { preserveEditingLines: true })).toBe('Look at this:\n#1:(/repo/image.png)');
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

    fireEvent.paste(input, {
      clipboardData: {
        files: [file],
        getData: (type: string) => type === 'text/html' ? '<img alt="Screenshot">' : 'Screenshot',
      },
    });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
  });

  it('blocks sends until the pasted file transport choice is resolved', () => {
    setServerR2RelayEnabled(true);
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('r2-paste')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );
    const input = screen.getByRole('textbox');
    input.textContent = 'send with the pasted file';
    fireEvent.input(input);
    act(() => {
      fireEvent.paste(input, {
        clipboardData: { files: [new File(['file'], 'pasted.txt')], getData: () => '' },
      });
      fireEvent.keyDown(input, { key: 'Enter' });
    });

    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'common.send' });
    expect(ws.sendSessionCommandUrgent).not.toHaveBeenCalled();
    expect(send.disabled).toBe(true);
    expect(screen.getByText('upload.send_blocked_choice')).toBeTruthy();
    fireEvent.click(screen.getByTestId('upload-choice-cancel-btn'));
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledExactlyOnceWith('send', expect.objectContaining({
      text: 'send with the pasted file',
    }));
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
  });

  it('prompts on paste when R2 relay is enabled, snapshots mutable FileList, and routes Direct vs Relay vs Cancel/Esc cleanly', async () => {
    setServerR2RelayEnabled(true);
    const { container } = render(
      <SessionControls
        ws={makeWs() as never}
        connected={true}
        activeSession={makeSession('r2-paste')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');
    const mutableFiles = [new File(['1234567890'], 'archive.zip', { type: 'application/zip' })];
    const clipboardData = { files: mutableFiles, getData: () => '' };
    fireEvent.paste(input, { clipboardData });
    // Simulate browser clearing clipboard FileList immediately after synchronous event exit
    mutableFiles.length = 0;

    const dialog = await screen.findByTestId('upload-transport-choice-dialog');
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByTestId('upload-choice-summary').textContent).toBe('archive.zip (10 B)');
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

    // 1) Choose Direct upload -> uploads without preferRelay=true
    fireEvent.click(screen.getByTestId('upload-choice-direct-btn'));
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]?.file?.name).toBe('archive.zip');
    expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).not.toHaveProperty('preferRelay', true);

    // 2) Re-paste and choose Relay upload -> uploads with preferRelay: true
    directMocks.uploadFileWithDirectFallback.mockClear();
    const relayFile = new File(['relay-data'], 'bundle.tar.gz', { type: 'application/gzip' });
    fireEvent.paste(input, { clipboardData: { files: [relayFile], getData: () => '' } });
    await screen.findByTestId('upload-transport-choice-dialog');
    fireEvent.click(screen.getByTestId('upload-choice-relay-btn'));
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).toMatchObject({
      serverId: 'srv-1',
      file: relayFile,
      preferRelay: true,
    });

    // 3) Cancel button, backdrop click, and Escape close with 0 uploads and stop Escape propagation
    directMocks.uploadFileWithDirectFallback.mockClear();
    const cancelFile = new File(['nope'], 'cancel-me.png', { type: 'image/png' });
    fireEvent.paste(input, { clipboardData: { files: [cancelFile], getData: () => '' } });
    await screen.findByTestId('upload-transport-choice-dialog');
    fireEvent.click(screen.getByTestId('upload-choice-cancel-btn'));
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

    fireEvent.paste(input, { clipboardData: { files: [cancelFile], getData: () => '' } });
    await screen.findByTestId('upload-transport-choice-dialog');
    fireEvent.click(screen.getByTestId('upload-transport-choice-overlay'));
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

    fireEvent.paste(input, { clipboardData: { files: [cancelFile], getData: () => '' } });
    await screen.findByTestId('upload-transport-choice-dialog');
    // Confirm dialog moves initial focus onto the primary choice button and Escape restores focus to composer
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('upload-choice-direct-btn'));
    });
    const leakedEscapes: string[] = [];
    const onInputEsc = (ev: KeyboardEvent) => leakedEscapes.push(ev.key);
    input.addEventListener('keydown', onInputEsc);
    fireEvent.keyDown(document, { key: 'Escape', bubbles: true });
    input.removeEventListener('keydown', onInputEsc);
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
    expect(leakedEscapes).toEqual([]);
    expect(document.activeElement).toBe(input);

    // 4) Paperclip file input still uploads directly without double-prompting
    const normalInput = container.querySelector('input[type="file"]:not([data-testid="composer-r2-upload-input"])') as HTMLInputElement;
    const pickedFile = new File(['picked'], 'picked.txt', { type: 'text/plain' });
    Object.defineProperty(normalInput, 'files', { configurable: true, value: [pickedFile] });
    await act(async () => {
      fireEvent(normalInput, new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
  });

  it('prompts on drop, accumulates multi-file batches, and skips modal for oversized plain-text paste', async () => {
    setServerR2RelayEnabled(true);
    render(
      <SessionControls
        ws={makeWs() as never}
        connected={true}
        activeSession={makeSession('r2-drop')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');
    const f1 = new File(['11'], 'one.png', { type: 'image/png' });
    const f2 = new File(['222'], 'two.png', { type: 'image/png' });
    const f3 = new File(['3333'], 'three.png', { type: 'image/png' });
    const f4 = new File(['44444'], 'four.png', { type: 'image/png' });

    fireEvent.drop(input, {
      dataTransfer: { files: [f1, f2, f3], types: ['Files'], dropEffect: 'copy' },
    });
    await screen.findByTestId('upload-transport-choice-dialog');
    // Initial focus moves to upload-choice-direct-btn; re-pasting onto document.activeElement
    // (as a real Ctrl+V does while the modal holds focus) must append cleanly once!
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('upload-choice-direct-btn'));
    });
    const f4Mutable = [f4];
    fireEvent.paste(document.activeElement!, {
      clipboardData: { files: f4Mutable, getData: () => '' },
    });
    f4Mutable.length = 0;

    await waitFor(() => {
      expect(screen.getByTestId('upload-choice-summary').textContent).toBe('4 files selected (14 B)');
    });
    const listText = screen.getByTestId('upload-choice-file-list').textContent ?? '';
    expect(listText).toContain('one.png');
    expect(listText).toContain('two.png');
    expect(listText).toContain('three.png');
    expect(listText).toContain('+1 more');

    // Also dropping another file directly onto the modal overlay appends exactly once
    const f5 = new File(['555555'], 'five.png', { type: 'image/png' });
    fireEvent.drop(screen.getByTestId('upload-transport-choice-overlay'), {
      dataTransfer: { files: [f5], types: ['Files'], dropEffect: 'copy' },
    });
    await waitFor(() => {
      expect(screen.getByTestId('upload-choice-summary').textContent).toBe('5 files selected (20 B)');
    });

    fireEvent.click(screen.getByTestId('upload-choice-relay-btn'));
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(5));
    expect(document.activeElement).toBe(input);
    const uploadedNames = directMocks.uploadFileWithDirectFallback.mock.calls.map((c) => c[0]?.file?.name);
    expect(uploadedNames).toEqual(['one.png', 'two.png', 'three.png', 'four.png', 'five.png']);
    for (const call of directMocks.uploadFileWithDirectFallback.mock.calls) {
      expect(call[0]).toHaveProperty('preferRelay', true);
    }

    // Long plain-text paste must not open the upload transport choice modal
    directMocks.uploadFileWithDirectFallback.mockClear();
    const longText = 'z'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 100);
    fireEvent.paste(input, {
      clipboardData: { getData: (type: string) => (type === 'text/plain' ? longText : '') },
    });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
  });

  it('clears pending upload choice when active session or server changes so files cannot leak across sessions', async () => {
    setServerR2RelayEnabled(true);
    const ws = makeWs();
    const { rerender } = render(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('session-a')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');
    const secretFile = new File(['secret'], 'session-a-secret.txt', { type: 'text/plain' });
    fireEvent.paste(input, {
      clipboardData: { files: [secretFile], getData: () => '' },
    });
    await screen.findByTestId('upload-transport-choice-dialog');

    // Switch session -> choice dialog clears with 0 uploads
    rerender(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('session-b')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );
    await waitFor(() => expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull());
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

    // Open in session-b and switch server -> clears cleanly too
    fireEvent.paste(input, {
      clipboardData: { files: [secretFile], getData: () => '' },
    });
    await screen.findByTestId('upload-transport-choice-dialog');
    rerender(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('session-b')}
        quickData={makeQuickData() as never}
        serverId="srv-2"
      />,
    );
    await waitFor(() => expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull());
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
  });

  it('persists per-machine default when checkbox is checked, scopes cleanly by (userId, serverId), and lets right-click upload menu clear it', async () => {
    setServerR2RelayEnabled(true);
    const ws = makeWs();
    const { container, rerender } = render(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('machine-default')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');

    // 1) Checkbox defaults to unchecked; checking it and cancelling must NOT save any default
    const firstFile = new File(['abc'], 'draft.png', { type: 'image/png' });
    fireEvent.paste(input, { clipboardData: { files: [firstFile], getData: () => '' } });
    await screen.findByTestId('upload-transport-choice-dialog');
    const rememberBox = screen.getByTestId('upload-choice-remember-checkbox') as HTMLInputElement;
    expect(rememberBox.checked).toBe(false);
    fireEvent.click(rememberBox);
    expect(rememberBox.checked).toBe(true);
    fireEvent.click(screen.getByTestId('upload-choice-cancel-btn'));
    expect(getCurrentServerDefaultUploadTransport('srv-1')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

    // 2) Re-open modal -> checkbox resets to unchecked; check and confirm Relay upload -> saves 'r2_relay' for (user-a, srv-1)
    fireEvent.paste(input, { clipboardData: { files: [firstFile], getData: () => '' } });
    await screen.findByTestId('upload-transport-choice-dialog');
    const rememberBox2 = screen.getByTestId('upload-choice-remember-checkbox') as HTMLInputElement;
    expect(rememberBox2.checked).toBe(false);
    fireEvent.click(rememberBox2);
    expect(rememberBox2.checked).toBe(true);
    fireEvent.click(screen.getByTestId('upload-choice-relay-btn'));
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).toHaveProperty('preferRelay', true);
    expect(getCurrentServerDefaultUploadTransport('srv-1')).toBe(FILE_RELAY_MODE.R2);

    // 3) Subsequent paste & drop on srv-1 skip modal and upload directly with preferRelay: true
    directMocks.uploadFileWithDirectFallback.mockClear();
    const autoPasteFile = new File(['p1'], 'auto-relay-paste.bin', { type: 'application/octet-stream' });
    fireEvent.paste(input, { clipboardData: { files: [autoPasteFile], getData: () => '' } });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).toMatchObject({
      serverId: 'srv-1',
      file: autoPasteFile,
      preferRelay: true,
    });

    const autoDropFile = new File(['d1'], 'auto-relay-drop.bin', { type: 'application/octet-stream' });
    fireEvent.drop(input, { dataTransfer: { files: [autoDropFile], types: ['Files'], dropEffect: 'copy' } });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback.mock.calls[1]?.[0]).toMatchObject({
      serverId: 'srv-1',
      file: autoDropFile,
      preferRelay: true,
    });

    // 4) On desktop split buttons, left-clicking either button always uses its own transport (ignoring machine default),
    // while the default button shows the dot and right-clicking any upload button opens the 1-item clear-default menu.
    expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
    const directBtn = screen.getByTestId('composer-upload-direct-btn');
    const r2Btn = screen.getByTestId('composer-r2-upload-btn');
    expect(r2Btn.getAttribute('data-default-transport')).toBe(FILE_RELAY_MODE.R2);
    expect(r2Btn.querySelector('.composer-upload-default-dot.is-relay')).toBeTruthy();
    expect(directBtn.getAttribute('data-default-transport')).toBeNull();
    expect(directBtn.querySelector('.composer-upload-default-dot')).toBeNull();

    const r2Input = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
    const r2ClickSpy = vi.spyOn(r2Input, 'click');
    fireEvent.click(r2Btn);
    expect(r2ClickSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

    const normalInput = container.querySelector('input[type="file"]:not([data-testid="composer-r2-upload-input"])') as HTMLInputElement;
    const normalClickSpy = vi.spyOn(normalInput, 'click');
    fireEvent.click(directBtn);
    expect(normalClickSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

    const ctxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    directBtn.dispatchEvent(ctxEvent);
    expect(ctxEvent.defaultPrevented).toBe(true);
    await screen.findByTestId('composer-upload-menu');
    expect(screen.getAllByTestId('composer-upload-direct-btn')).toHaveLength(1);
    expect(screen.getAllByTestId('composer-r2-upload-btn')).toHaveLength(1);
    const toggleItem = screen.getByTestId('composer-upload-default-toggle');
    expect(toggleItem.getAttribute('role')).toBe('menuitemcheckbox');
    expect(toggleItem.getAttribute('aria-checked')).toBe('true');
    expect(toggleItem.textContent).toContain('Default: Relay upload');

    // 5) Clicking the checkbox item clears the machine default, closes the 1-item menu, removes dots, and subsequent right-clicks do not open a menu
    fireEvent.click(toggleItem);
    await waitFor(() => expect(getCurrentServerDefaultUploadTransport('srv-1')).toBeNull());
    expect(screen.queryByTestId('composer-upload-default-toggle')).toBeNull();
    expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
    expect(r2Btn.getAttribute('data-default-transport')).toBeNull();
    expect(r2Btn.querySelector('.composer-upload-default-dot')).toBeNull();

    const noDefaultCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    r2Btn.dispatchEvent(noDefaultCtx);
    expect(noDefaultCtx.defaultPrevented).toBe(false);
    expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

    // 6) Verify Direct default workflow & desktop direct dot + direct/relay independent clicks
    directMocks.uploadFileWithDirectFallback.mockClear();
    const directSeedFile = new File(['dir'], 'seed-direct.txt', { type: 'text/plain' });
    fireEvent.paste(input, { clipboardData: { files: [directSeedFile], getData: () => '' } });
    await screen.findByTestId('upload-transport-choice-dialog');
    fireEvent.click(screen.getByTestId('upload-choice-remember-checkbox'));
    fireEvent.click(screen.getByTestId('upload-choice-direct-btn'));
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).not.toHaveProperty('preferRelay', true);
    expect(getCurrentServerDefaultUploadTransport('srv-1')).toBe(FILE_RELAY_MODE.DIRECT);

    expect(directBtn.getAttribute('data-default-transport')).toBe(FILE_RELAY_MODE.DIRECT);
    expect(directBtn.querySelector('.composer-upload-default-dot.is-direct')).toBeTruthy();
    expect(r2Btn.getAttribute('data-default-transport')).toBeNull();
    normalClickSpy.mockClear();
    r2ClickSpy.mockClear();
    fireEvent.click(directBtn);
    expect(normalClickSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(r2Btn);
    expect(r2ClickSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

    // 7) Machine-level isolation: srv-2 must still prompt independently
    rerender(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('machine-default')}
        quickData={makeQuickData() as never}
        serverId="srv-2"
      />,
    );
    fireEvent.paste(input, { clipboardData: { files: [new File(['s2'], 'srv2.txt')], getData: () => '' } });
    await screen.findByTestId('upload-transport-choice-dialog');
    fireEvent.click(screen.getByTestId('upload-choice-cancel-btn'));

    // 8) Account-level isolation: user-b on srv-1 must NOT inherit user-a's srv-1 default
    rerender(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('machine-default')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );
    await act(async () => {
      setFileRelayUser('user-b');
    });
    fireEvent.paste(input, { clipboardData: { files: [new File(['ub'], 'userb.txt')], getData: () => '' } });
    await screen.findByTestId('upload-transport-choice-dialog');
    fireEvent.click(screen.getByTestId('upload-choice-cancel-btn'));

    // 9) When R2 relay is disabled, a saved R2 default is ignored (direct upload, no modal)
    await act(async () => {
      setFileRelayUser('user-a');
      saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.R2);
      setServerR2RelayEnabled(false);
    });
    directMocks.uploadFileWithDirectFallback.mockClear();
    fireEvent.paste(input, { clipboardData: { files: [new File(['off'], 'r2-off.txt')], getData: () => '' } });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).not.toHaveProperty('preferRelay', true);
  });

  it('keeps desktop relay uploads on relay with a saved Direct default, even while waiting or failing', async () => {
    setServerR2RelayEnabled(true);
    saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.DIRECT);
    const ws = makeWs();
    const session = makeSession('desktop-direct-default');
    const quickData = makeQuickData();
    const controls = (connected: boolean) => (
      <SessionControls
        ws={ws as never}
        connected={connected}
        activeSession={session}
        quickData={quickData as never}
        serverId="srv-1"
      />
    );
    const { container, rerender } = render(controls(true));
    const composer = screen.getByRole('textbox');
    const directInput = container.querySelector<HTMLInputElement>('input[type="file"]:not([data-testid="composer-r2-upload-input"])')!;
    const directClick = vi.spyOn(directInput, 'click');
    const directUploads = [
      { name: 'pasted.txt', select: (file: File) => fireEvent.paste(composer, { clipboardData: { files: [file], getData: () => '' } }) },
      { name: 'dropped.txt', select: (file: File) => fireEvent.drop(composer, { dataTransfer: { files: [file], types: ['Files'], dropEffect: 'copy' } }) },
      {
        name: 'direct.txt',
        select: (file: File) => {
          fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
          expect(directClick).toHaveBeenCalledOnce();
          Object.defineProperty(directInput, 'files', { configurable: true, value: [file] });
          fireEvent(directInput, new Event('change', { bubbles: true }));
        },
      },
    ];
    const completeDirectUpload = directMocks.uploadFileWithDirectFallback.getMockImplementation()!;
    for (const [index, { name, select }] of directUploads.entries()) {
      const finish = Promise.withResolvers<void>();
      directMocks.uploadFileWithDirectFallback.mockImplementationOnce(async (options) => {
        await finish.promise;
        return completeDirectUpload(options);
      });
      select(new File(['data'], name, { type: 'text/plain' }));
      expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
      await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(index + 1));
      expect(screen.getByTestId('composer-upload-row').getAttribute('data-transport')).toBe(FILE_UPLOAD_TRANSPORT_MODE.CONNECTING);
      const options = directMocks.uploadFileWithDirectFallback.mock.calls[index]?.[0];
      expect(options.file.name).toBe(name);
      expect(options).not.toHaveProperty('preferRelay');
      await act(async () => finish.resolve());
      await waitFor(() => expect(screen.queryByTestId('composer-upload-row')).toBeNull());
    }

    const persistence = Promise.withResolvers<Awaited<ReturnType<typeof pendingUploadStore.persistPendingUploadFile>>>();
    const persist = vi.spyOn(pendingUploadStore, 'persistPendingUploadFile').mockReturnValueOnce(persistence.promise);
    const relay = Promise.withResolvers<never>();
    directMocks.uploadFileWithDirectFallback.mockReturnValueOnce(relay.promise);
    const relayInput = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
    const relayClick = vi.spyOn(relayInput, 'click');
    const file = new File(['data'], 'relay.txt', { type: 'text/plain' });
    const expectRelayRow = () => {
      expect(screen.getByTestId('composer-upload-row').getAttribute('data-transport')).toBe(FILE_UPLOAD_TRANSPORT_MODE.RELAY);
      expect(screen.getByTestId('composer-upload-transport').textContent).toContain('upload.transport.relay');
    };

    fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
    expect(relayClick).toHaveBeenCalledOnce();
    Object.defineProperty(relayInput, 'files', { configurable: true, value: [file] });
    fireEvent(relayInput, new Event('change', { bubbles: true }));
    await screen.findByTestId('composer-upload-row');
    expectRelayRow();
    expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({ file, preferRelay: true }));
    expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(3);

    rerender(controls(false));
    await act(async () => persistence.resolve({ persisted: false, snapshotFile: null }));
    expectRelayRow();
    expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(3);

    rerender(controls(true));
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(4));
    expect(directMocks.uploadFileWithDirectFallback).toHaveBeenLastCalledWith(expect.objectContaining({
      file,
      preferRelay: true,
      serverId: 'srv-1',
    }));
    expectRelayRow();

    await act(async () => relay.reject(new Error('relay_failed')));
    expect(screen.getByText('upload.upload_failed')).toBeTruthy();
    expectRelayRow();
    expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(4);
    expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBe(FILE_RELAY_MODE.DIRECT);
  });

  it('uses the new machine default synchronously on first-frame switch in parent layout effect without stale fallback', async () => {
    setServerR2RelayEnabled(true);
    saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.R2);

    const ws = makeWs();
    let triggeredFirstFrameCheck = false;
    let firstFrameDirectDefaultAttr: string | null = 'unset';
    let firstFrameRelayDefaultAttr: string | null = 'unset';
    let firstFrameCtxPrevented: boolean | null = null;

    function MachineSwitchHarness({ serverId }: { serverId: string }) {
      const checkedRef = useRef(false);
      useLayoutEffect(() => {
        if (serverId !== 'srv-2' || checkedRef.current) return;
        checkedRef.current = true;
        triggeredFirstFrameCheck = true;
        const directBtn = document.querySelector('[data-testid="composer-upload-direct-btn"]') as HTMLButtonElement | null;
        const relayBtn = document.querySelector('[data-testid="composer-r2-upload-btn"]') as HTMLButtonElement | null;
        firstFrameDirectDefaultAttr = directBtn?.getAttribute('data-default-transport') ?? null;
        firstFrameRelayDefaultAttr = relayBtn?.getAttribute('data-default-transport') ?? null;
        const ctxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        relayBtn?.dispatchEvent(ctxEvent);
        firstFrameCtxPrevented = ctxEvent.defaultPrevented;
      }, [serverId]);

      return (
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('layout-switch')}
          quickData={makeQuickData() as never}
          serverId={serverId}
        />
      );
    }

    const { rerender } = render(<MachineSwitchHarness serverId="srv-1" />);
    expect(screen.getByTestId('composer-r2-upload-btn').getAttribute('data-default-transport')).toBe(FILE_RELAY_MODE.R2);
    expect(screen.getByTestId('composer-upload-direct-btn').getAttribute('data-default-transport')).toBeNull();

    rerender(<MachineSwitchHarness serverId="srv-2" />);
    expect(triggeredFirstFrameCheck).toBe(true);
    expect(firstFrameDirectDefaultAttr).toBeNull();
    expect(firstFrameRelayDefaultAttr).toBeNull();
    expect(firstFrameCtxPrevented).toBe(false);
    expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

    // Pasting immediately on srv-2 must open the choice dialog rather than auto-uploading with srv-1's relay default
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [new File(['b2'], 'srv2-first-frame.txt')], getData: () => '' },
    });
    await screen.findByTestId('upload-transport-choice-dialog');
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
  });

  it('invalidates an open checked choice dialog on account switch so stale choices cannot write to or upload under the new account', async () => {
    setServerR2RelayEnabled(true);
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('same-session')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');
    const accountAFile = new File(['secret-a'], 'account-a.txt', { type: 'text/plain' });
    fireEvent.paste(input, { clipboardData: { files: [accountAFile], getData: () => '' } });
    await screen.findByTestId('upload-transport-choice-dialog');

    fireEvent.click(screen.getByTestId('upload-choice-remember-checkbox'));
    expect((screen.getByTestId('upload-choice-remember-checkbox') as HTMLInputElement).checked).toBe(true);

    // Keep reference to the confirm button before account switch, then switch only userId on same machine/session
    const staleRelayBtn = screen.getByTestId('upload-choice-relay-btn');
    setFileRelayUser('user-b');
    // Even if clicked synchronously before React re-renders, stale batch must fail closed
    staleRelayBtn.click();

    await waitFor(() => expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull());
    expect(readServerDefaultUploadTransport('user-b', 'srv-1')).toBeNull();
    expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBeNull();
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
  });

  it('prevents a stale right-click menu toggle from clearing the new account default on account switch and allows B fresh menu to clear B only', async () => {
    setServerR2RelayEnabled(true);
    saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.R2);
    saveServerDefaultUploadTransport('user-b', 'srv-1', FILE_RELAY_MODE.DIRECT);

    render(
      <SessionControls
        ws={makeWs() as never}
        connected={true}
        activeSession={makeSession('menu-scope')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    const r2BtnA = screen.getByTestId('composer-r2-upload-btn');
    r2BtnA.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await screen.findByTestId('composer-upload-menu');
    const staleToggleBtn = screen.getByTestId('composer-upload-default-toggle');
    expect(staleToggleBtn.textContent).toContain('Default: Relay upload');

    // Switch to account B and synchronously click A's stale clear button in the same event loop
    setFileRelayUser('user-b');
    staleToggleBtn.click();

    await waitFor(() => expect(screen.queryByTestId('composer-upload-menu')).toBeNull());
    expect(readServerDefaultUploadTransport('user-b', 'srv-1')).toBe(FILE_RELAY_MODE.DIRECT);
    expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBe(FILE_RELAY_MODE.R2);

    // Account B opens a fresh right-click menu on the active direct button and clears only B's default
    const directBtnB = screen.getByTestId('composer-upload-direct-btn');
    expect(directBtnB.getAttribute('data-default-transport')).toBe(FILE_RELAY_MODE.DIRECT);
    expect(screen.getByTestId('composer-r2-upload-btn').getAttribute('data-default-transport')).toBeNull();
    directBtnB.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await screen.findByTestId('composer-upload-menu');
    const toggleBtnB = screen.getByTestId('composer-upload-default-toggle');
    expect(toggleBtnB.textContent).toContain('Default: Direct upload');
    fireEvent.click(toggleBtnB);

    await waitFor(() => expect(readServerDefaultUploadTransport('user-b', 'srv-1')).toBeNull());
    expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
    expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBe(FILE_RELAY_MODE.R2);
  });

  it('preserves the unified mobile + upload trigger default click, right-click clear, and keeps split desktop buttons enabled while uploading', async () => {
    setServerR2RelayEnabled(true);
    saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.R2);
    const ws = makeWs();
    const prevInnerWidth = window.innerWidth;

    try {
      // Mobile web uses split triggers with default dot & right-click clear menu
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      const { rerender } = render(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('mobile-default')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );
      const mobileR2Btn = screen.getByTestId('composer-r2-upload-btn');
      expect(mobileR2Btn.getAttribute('data-default-transport')).toBe(FILE_RELAY_MODE.R2);
      expect(screen.getByTestId('composer-upload-direct-btn').getAttribute('data-default-transport')).toBeNull();
      const r2Input = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      const r2ClickSpy = vi.spyOn(r2Input, 'click');
      fireEvent.click(mobileR2Btn);
      expect(r2ClickSpy).toHaveBeenCalledTimes(1);
      mobileR2Btn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await screen.findByTestId('composer-upload-menu');
      expect(screen.getByTestId('composer-upload-default-toggle').textContent).toContain('Default: Relay upload');

      // Desktop split buttons both disable and show uploading glyph while a transfer is active
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      let resolveUpload: ((v: unknown) => void) | undefined;
      directMocks.uploadFileWithDirectFallback.mockImplementation(() => new Promise((resolve) => {
        resolveUpload = resolve;
      }));
      rerender(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('desktop-uploading')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );
      const r2DesktopInput = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      Object.defineProperty(r2DesktopInput, 'files', { configurable: true, value: [new File(['up'], 'up.txt')] });
      await act(async () => {
        fireEvent(r2DesktopInput, new Event('change', { bubbles: true }));
      });
      const directBtn = screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement;
      const r2Btn = screen.getByTestId('composer-r2-upload-btn') as HTMLButtonElement;
      await waitFor(() => {
        expect(resolveUpload).toBeTypeOf('function');
      });
      // Upload triggers remain enabled with normal icons, default dot, and menu gesture during active uploads.
      expect(directBtn.disabled).toBe(false);
      expect(r2Btn.disabled).toBe(false);
      expect(directBtn.textContent).not.toBe('...');
      expect(r2Btn.textContent).not.toBe('...');
      expect(r2Btn.querySelector('.composer-upload-default-dot.is-relay')).toBeTruthy();
      vi.useFakeTimers();
      try {
        uploadPointer(r2Btn, 'down');
        await act(async () => vi.advanceTimersByTimeAsync(450));
        expect(screen.getByTestId('composer-upload-menu')).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
      await act(async () => {
        resolveUpload!({ ok: true, attachment: { id: 'att-done', serverId: 'srv-1', daemonPath: '/tmp/up.txt' } });
      });
      await waitFor(() => expect(directBtn.disabled).toBe(false));
      expect(r2Btn.disabled).toBe(false);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevInnerWidth });
    }
  });

  function uploadPointer(target: EventTarget, type: 'down' | 'move' | 'up' | 'cancel', x = 20, pointerId = 1) {
    const name = target instanceof HTMLElement && !('onpointer' + type in target)
      ? 'Pointer' + type[0].toUpperCase() + type.slice(1)
      : 'pointer' + type;
    fireEvent(target, Object.assign(new Event(name, { bubbles: true, cancelable: true }), {
      button: 0, buttons: type === 'up' || type === 'cancel' ? 0 : 1,
      clientX: x, clientY: 30, pointerId, pointerType: 'touch', isPrimary: true,
    }));
  }

  it.each([
    { platform: 'ios', mode: FILE_RELAY_MODE.DIRECT },
    { platform: 'ios', mode: FILE_RELAY_MODE.R2 },
    { platform: 'android', mode: FILE_RELAY_MODE.DIRECT },
    { platform: 'android', mode: FILE_RELAY_MODE.R2 },
  ])('long-press opens the default menu on $platform with $mode and consumes the release click', async ({ platform, mode }) => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => platform });
    setServerR2RelayEnabled(true);
    saveServerDefaultUploadTransport('user-a', 'srv-1', mode);
    vi.useFakeTimers();
    try {
      const { container } = render(<SessionControls ws={makeWs() as never} connected={true} activeSession={makeSession('mobile-hold')}
        quickData={makeQuickData() as never} serverId="srv-1" />);
      const triggerTestId = mode === FILE_RELAY_MODE.DIRECT
        ? 'composer-upload-direct-btn'
        : 'composer-r2-upload-btn';
      const trigger = screen.getByTestId(triggerTestId);
      const pickers = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]'))
        .map(input => vi.spyOn(input, 'click').mockImplementation(() => {}));
      uploadPointer(trigger, 'down');
      await act(async () => vi.advanceTimersByTimeAsync(449));
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByTestId('composer-upload-default-toggle')).toBeTruthy();

      // Native long-press may synthesize contextmenu before and after pointerup.
      // Keep the finger down well beyond the 400ms post-release click guard.
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      fireEvent.contextMenu(trigger);
      uploadPointer(window, 'up');
      fireEvent.click(trigger);
      fireEvent.contextMenu(trigger);
      expect(screen.getByTestId('composer-upload-menu')).toBeTruthy();
      for (const click of pickers) expect(click).not.toHaveBeenCalled();
      expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('composer-upload-default-toggle'));
      expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBeNull();
      expect(screen.queryByTestId('composer-upload-default-toggle')).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  it('keeps short taps normal, cancels moved and interrupted gestures, and preserves desktop split right-click', async () => {
    const originalWidth = window.innerWidth;
    const ws = makeWs();
    const props = (name: string) => ({ ws: ws as never, connected: true, activeSession: makeSession(name), quickData: makeQuickData() as never, serverId: 'srv-1' });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'ios' });
    setServerR2RelayEnabled(true);
    saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.R2);
    vi.useFakeTimers();
    try {
      const { rerender } = render(<SessionControls {...props('tap-and-drag')} />);
      const trigger = screen.getByTestId('composer-r2-upload-btn');
      const relayClick = vi.spyOn(screen.getByTestId('composer-r2-upload-input') as HTMLInputElement, 'click').mockImplementation(() => {});

      uploadPointer(trigger, 'down');
      await act(async () => vi.advanceTimersByTimeAsync(100));
      uploadPointer(window, 'up');
      fireEvent.click(trigger);
      await act(async () => vi.advanceTimersByTimeAsync(450));
      expect(relayClick).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      // A touch that scrolls/moves must not turn into a long press or upload,
      // even if the browser still synthesizes contextmenu and click events.
      uploadPointer(trigger, 'down', 20, 2);
      uploadPointer(window, 'move', 31, 2);
      await act(async () => vi.advanceTimersByTimeAsync(500));
      fireEvent.contextMenu(trigger);
      uploadPointer(window, 'up', 31, 2);
      fireEvent.click(trigger);
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      expect(relayClick).toHaveBeenCalledTimes(1);

      uploadPointer(trigger, 'down', 20, 3);
      uploadPointer(window, 'cancel', 20, 3);
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      // The next deliberate tap immediately works, even within click guard time.
      uploadPointer(trigger, 'down', 20, 4);
      uploadPointer(window, 'up', 20, 4);
      fireEvent.click(trigger);
      expect(relayClick).toHaveBeenCalledTimes(2);

      vi.stubGlobal('Capacitor', { isNativePlatform: () => false, getPlatform: () => 'web' });
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      rerender(<SessionControls {...props('desktop-split')} />);
      const direct = screen.getByTestId('composer-upload-direct-btn');
      const relay = screen.getByTestId('composer-r2-upload-btn');
      for (const button of [direct, relay]) {
        uploadPointer(button, 'down');
        await act(async () => vi.advanceTimersByTimeAsync(450));
        expect(screen.getByTestId('composer-upload-default-toggle')).toBeTruthy();
        uploadPointer(window, 'up');
        fireEvent.click(button);
        expect(screen.getByTestId('composer-upload-default-toggle')).toBeTruthy();
        fireEvent.keyDown(document, { key: 'Escape' });
      }
      fireEvent.contextMenu(relay);
      expect(screen.getByTestId('composer-upload-default-toggle')).toBeTruthy();
      fireEvent.click(screen.getByTestId('composer-upload-default-toggle'));
      expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  it.each(['server', 'session', 'account', 'disabled', 'unmount'] as const)(
    'cancels an in-flight long press on %s change', async (boundary) => {
      const originalWidth = window.innerWidth;
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'ios' });
      setServerR2RelayEnabled(true);
      saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.R2);
      saveServerDefaultUploadTransport('user-a', 'srv-2', FILE_RELAY_MODE.R2);
      saveServerDefaultUploadTransport('user-b', 'srv-1', FILE_RELAY_MODE.R2);
      vi.useFakeTimers();
      try {
        const ws = makeWs();
        const renderControls = (serverId = 'srv-1', name = 'old-session', writable = true) => (
          <SessionControls ws={ws as never} connected={true}
            activeSession={writable ? makeSession(name) : { ...makeSession(name), sharedState: { status: 'active', effectiveRole: 'viewer' } }}
            quickData={makeQuickData() as never} serverId={serverId} />
        );
        const { rerender, unmount } = render(renderControls());
        const trigger = screen.getByTestId('composer-r2-upload-btn');
        uploadPointer(trigger, 'down');
        await act(async () => vi.advanceTimersByTimeAsync(200));
        if (boundary === 'server') rerender(renderControls('srv-2'));
        else if (boundary === 'session') rerender(renderControls('srv-1', 'new-session'));
        else if (boundary === 'account') await act(async () => setFileRelayUser('user-b'));
        else if (boundary === 'disabled') rerender(renderControls('srv-1', 'old-session', false));
        else unmount();
        await act(async () => vi.advanceTimersByTimeAsync(500));
        expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
        if (boundary === 'disabled') {
          const disabled = screen.getByTestId('composer-r2-upload-btn') as HTMLButtonElement;
          expect(disabled.disabled).toBe(true);
          uploadPointer(disabled, 'down', 20, 2);
          await act(async () => vi.advanceTimersByTimeAsync(450));
          expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
        } else if (boundary !== 'unmount') {
          // A fresh press in the replacement scope can still open its own menu.
          const next = screen.getByTestId('composer-r2-upload-btn');
          uploadPointer(next, 'down', 20, 2);
          await act(async () => vi.advanceTimersByTimeAsync(450));
          expect(screen.getByTestId('composer-upload-default-toggle')).toBeTruthy();
          uploadPointer(window, 'up', 20, 2);
        }
      } finally {
        cleanup();
        vi.useRealTimers();
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
      }
    },
  );

  it.each([390, 1280])('keeps explicit direct/relay split triggers and Take photo/Photo library/Choose files routes distinct on Android at %ipx', async (width) => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'android' });
    setServerR2RelayEnabled(true);
    try {
      saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.R2);
      render(<SessionControls ws={makeWs() as never} connected={true} activeSession={makeSession('android-routes')}
        quickData={makeQuickData() as never} serverId="srv-1" />);
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      const entries = [
        { trigger: 'composer-upload-direct-btn', item: 'composer-upload-files-btn', input: 'composer-android-file-upload-input', relay: false },
        { trigger: 'composer-upload-direct-btn', item: 'composer-upload-camera-btn', input: 'composer-camera-upload-input', relay: false },
        { trigger: 'composer-upload-direct-btn', item: 'composer-upload-gallery-btn', input: 'composer-gallery-upload-input', relay: false },
        { trigger: 'composer-r2-upload-btn', item: 'composer-upload-files-btn', input: 'composer-r2-upload-input', relay: true },
        { trigger: 'composer-r2-upload-btn', item: 'composer-upload-camera-btn', input: 'composer-camera-upload-input', relay: true },
        { trigger: 'composer-r2-upload-btn', item: 'composer-upload-gallery-btn', input: 'composer-gallery-upload-input', relay: true },
      ];
      for (const [index, entry] of entries.entries()) {
        fireEvent.click(screen.getByTestId(entry.trigger));
        const input = screen.getByTestId(entry.input) as HTMLInputElement;
        const clicked = vi.spyOn(input, 'click').mockImplementation(() => {});
        fireEvent.click(screen.getByTestId(entry.item));
        expect(clicked).toHaveBeenCalledTimes(1);
        expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
        const file = new File(['payload'], 'selection-' + index + '.jpg', { type: 'image/jpeg' });
        Object.defineProperty(input, 'files', { configurable: true, value: [file] });
        fireEvent(input, new Event('change', { bubbles: true }));
        await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(index + 1));
        const args = directMocks.uploadFileWithDirectFallback.mock.calls.at(-1)?.[0];
        expect(args.file.name).toBe(file.name);
        expect(args.file.size).toBe(file.size);
        if (entry.relay) expect(args).toHaveProperty('preferRelay', true);
        else expect(args).not.toHaveProperty('preferRelay', true);
        await waitFor(() => expect((screen.getByTestId(entry.trigger) as HTMLButtonElement).disabled).toBe(false));
      }
      expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBe(FILE_RELAY_MODE.R2);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  it('uses split upload UX on Android (portrait, landscape, tablet) with Take photo, Photo library, and Choose files across R2 off/on and single fallback when R2 is disabled', async () => {
    setServerR2RelayEnabled(false);
    const ws = makeWs();
    const prevInnerWidth = window.innerWidth;
    const prevUaDesc = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
    const prevCapacitor = (globalThis as Record<string, unknown>).Capacitor;

    try {
      // 1. Mobile Android portrait without R2 renders 1 paperclip upload button (no + menu) opening Take photo, Photo library, Choose files routed direct
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      Object.defineProperty(window.navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
      });
      const { rerender } = render(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('android-no-r2')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );

      const cameraInput = screen.getByTestId('composer-camera-upload-input') as HTMLInputElement;
      const galleryInput = screen.getByTestId('composer-gallery-upload-input') as HTMLInputElement;
      const androidFileInput = screen.getByTestId('composer-android-file-upload-input') as HTMLInputElement;
      expect(cameraInput.getAttribute('accept')).toBe('image/*');
      expect(cameraInput.getAttribute('capture')).toBe('environment');
      expect(galleryInput.getAttribute('accept')).toBe('image/*,video/*');
      expect(galleryInput.multiple).toBe(true);
      expect(androidFileInput.multiple).toBe(true);

      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.queryByTestId('composer-r2-upload-btn')).toBeNull();
      const singleBtn = screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement;
      fireEvent.click(singleBtn);
      await screen.findByTestId('composer-upload-menu');
      expect(screen.getByTestId('composer-upload-camera-btn').textContent).toContain('Take photo');
      expect(screen.getByTestId('composer-upload-gallery-btn').textContent).toContain('Photo library');
      expect(screen.getByTestId('composer-upload-files-btn').textContent).toContain('upload.upload_file');

      const camClickSpy = vi.spyOn(cameraInput, 'click');
      fireEvent.click(screen.getByTestId('composer-upload-camera-btn'));
      expect(camClickSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      Object.defineProperty(cameraInput, 'files', { configurable: true, value: [new File(['img'], 'cam.jpg', { type: 'image/jpeg' })] });
      fireEvent(cameraInput, new Event('change', { bubbles: true }));
      await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
      expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).not.toHaveProperty('preferRelay', true);
      await waitFor(() => expect((screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement).disabled).toBe(false));

      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      await screen.findByTestId('composer-upload-menu');
      const androidFileClickSpy = vi.spyOn(androidFileInput, 'click');
      fireEvent.click(screen.getByTestId('composer-upload-files-btn'));
      expect(androidFileClickSpy).toHaveBeenCalledTimes(1);
      Object.defineProperty(androidFileInput, 'files', { configurable: true, value: [new File(['doc'], 'notes.txt', { type: 'text/plain' })] });
      fireEvent(androidFileInput, new Event('change', { bubbles: true }));
      await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
      expect(directMocks.uploadFileWithDirectFallback.mock.calls[1]?.[0]).not.toHaveProperty('preferRelay', true);
      await waitFor(() => expect((screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement).disabled).toBe(false));

      // 2. Capacitor Android with R2 + saved defaultTransport='r2' keeps split buttons:
      //    Relay -> Gallery uploads with preferRelay=true, while Direct -> Camera/Files uploads Direct
      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
      };
      setServerR2RelayEnabled(true);
      saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.R2);
      rerender(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('android-r2-default')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );

      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.getByTestId('composer-upload-direct-btn')).toBeDefined();
      expect(screen.getByTestId('composer-r2-upload-btn')).toBeDefined();
      expect(screen.getByTestId('composer-r2-upload-btn').getAttribute('data-default-transport')).toBe(FILE_RELAY_MODE.R2);

      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      await screen.findByTestId('composer-upload-menu');
      const galleryInputR2 = screen.getByTestId('composer-gallery-upload-input') as HTMLInputElement;
      const galClickSpy = vi.spyOn(galleryInputR2, 'click');
      fireEvent.click(screen.getByTestId('composer-upload-gallery-btn'));
      expect(galClickSpy).toHaveBeenCalledTimes(1);
      Object.defineProperty(galleryInputR2, 'files', { configurable: true, value: [new File(['vid'], 'clip.mp4', { type: 'video/mp4' })] });
      fireEvent(galleryInputR2, new Event('change', { bubbles: true }));
      await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(3));
      expect(directMocks.uploadFileWithDirectFallback).toHaveBeenLastCalledWith(
        expect.objectContaining({ preferRelay: true }),
      );
      await waitFor(() => expect((screen.getByTestId('composer-r2-upload-btn') as HTMLButtonElement).disabled).toBe(false));

      // Explicit Direct -> Take photo under active relay default must never inherit relay preference
      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      await screen.findByTestId('composer-upload-menu');
      fireEvent.click(screen.getByTestId('composer-upload-camera-btn'));
      Object.defineProperty(cameraInput, 'files', { configurable: true, value: [new File(['cam'], 'direct-cam.jpg', { type: 'image/jpeg' })] });
      fireEvent(cameraInput, new Event('change', { bubbles: true }));
      await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(4));
      expect(directMocks.uploadFileWithDirectFallback.mock.calls.at(-1)?.[0]).not.toHaveProperty('preferRelay', true);
      await waitFor(() => expect((screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement).disabled).toBe(false));

      // 3. Landscape / Tablet Android (innerWidth = 844 and 1280) renders split buttons + Android media inputs identically
      for (const width of [844, 1280]) {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
        rerender(
          <SessionControls
            ws={ws as never}
            connected={true}
            activeSession={makeSession(`android-wide-${width}`)}
            quickData={makeQuickData() as never}
            serverId="srv-1"
          />,
        );
        expect(screen.getByTestId('composer-camera-upload-input')).toBeDefined();
        expect(screen.getByTestId('composer-gallery-upload-input')).toBeDefined();
        expect(screen.getByTestId('composer-android-file-upload-input')).toBeDefined();
        expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
        expect(screen.getByTestId('composer-upload-direct-btn')).toBeDefined();
        expect(screen.getByTestId('composer-r2-upload-btn')).toBeDefined();
      }

      // Context menu opens clear-default menu identically to iOS and clears default
      fireEvent.contextMenu(screen.getByTestId('composer-r2-upload-btn'));
      expect((await screen.findByTestId('composer-upload-default-toggle')).textContent).toContain('Default: Relay upload');
      fireEvent.click(screen.getByTestId('composer-upload-default-toggle'));
      expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBeNull();
      expect(screen.getByTestId('composer-r2-upload-btn').getAttribute('data-default-transport')).toBeNull();

      // 4. Desktop and iOS mobile match split / single-fallback behavior without Android-specific inputs
      delete (globalThis as Record<string, unknown>).Capacitor;
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      Object.defineProperty(window.navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      });
      rerender(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('desktop-mac')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );
      expect(screen.queryByTestId('composer-camera-upload-input')).toBeNull();
      expect(screen.queryByTestId('composer-gallery-upload-input')).toBeNull();
      expect(screen.queryByTestId('composer-android-file-upload-input')).toBeNull();
      expect(screen.getByTestId('composer-upload-direct-btn')).toBeDefined();
      expect(screen.getByTestId('composer-r2-upload-btn')).toBeDefined();

      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
      };
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      Object.defineProperty(window.navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
      });
      setServerR2RelayEnabled(false);
      rerender(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('ios-mobile')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );
      expect(screen.queryByTestId('composer-camera-upload-input')).toBeNull();
      expect(screen.queryByTestId('composer-gallery-upload-input')).toBeNull();
      expect(screen.queryByTestId('composer-android-file-upload-input')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevInnerWidth });
      if (prevUaDesc) Object.defineProperty(window.navigator, 'userAgent', prevUaDesc);
      if (prevCapacitor === undefined) {
        delete (globalThis as Record<string, unknown>).Capacitor;
      } else {
        (globalThis as Record<string, unknown>).Capacitor = prevCapacitor;
      }
    }
  });

  it('rejects unlaunched and invalidated Android camera, gallery, and file picker callbacks across R2 toggles and scope switches without falling back to default transport', async () => {
    const prevCapacitor = (globalThis as Record<string, unknown>).Capacitor;
    const prevInnerWidth = window.innerWidth;
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
    };
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    setServerR2RelayEnabled(true);
    saveServerDefaultUploadTransport('user-a', 'srv-1', FILE_RELAY_MODE.DIRECT);

    try {
      const ws = makeWs();
      const { rerender } = render(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('android-sess-1')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );

      // 1. Unlaunched direct dispatches across all Android chooser inputs drop cleanly (no dialog, no default fallback)
      for (const testId of [
        'composer-camera-upload-input',
        'composer-gallery-upload-input',
        'composer-android-file-upload-input',
        'composer-r2-upload-input',
      ]) {
        const input = screen.getByTestId(testId) as HTMLInputElement;
        Object.defineProperty(input, 'files', {
          configurable: true,
          value: [new File(['unlaunched'], `${testId}.jpg`, { type: 'image/jpeg' })],
        });
        fireEvent(input, new Event('change', { bubbles: true }));
      }
      expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
      expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

      // 2. Auditor counterexample: Relay -> Photo library / Take photo / Choose files while R2 turns off
      //    (and even if R2 turns back on) must NEVER fall back to Direct or leak to subsequent upload
      const r2ToggleCases = [
        { item: 'composer-upload-gallery-btn', input: 'composer-gallery-upload-input', retoggleOn: false },
        { item: 'composer-upload-camera-btn', input: 'composer-camera-upload-input', retoggleOn: true },
        { item: 'composer-upload-files-btn', input: 'composer-r2-upload-input', retoggleOn: true },
      ] as const;
      for (const tc of r2ToggleCases) {
        act(() => { setServerR2RelayEnabled(true); });
        fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
        const input = screen.getByTestId(tc.input) as HTMLInputElement;
        vi.spyOn(input, 'click').mockImplementation(() => {});
        fireEvent.click(screen.getByTestId(tc.item));
        act(() => { setServerR2RelayEnabled(false); });
        if (tc.retoggleOn) {
          act(() => { setServerR2RelayEnabled(true); });
        }
        Object.defineProperty(input, 'files', {
          configurable: true,
          value: [new File(['stale-r2'], `stale-${tc.item}.jpg`, { type: 'image/jpeg' })],
        });
        fireEvent(input, new Event('change', { bubbles: true }));
        expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
        expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
      }

      // Subsequent legitimate selection after R2 off (Direct -> Photo library) works normally
      act(() => { setServerR2RelayEnabled(false); });
      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      fireEvent.click(screen.getByTestId('composer-upload-gallery-btn'));
      const galleryInput = screen.getByTestId('composer-gallery-upload-input') as HTMLInputElement;
      Object.defineProperty(galleryInput, 'files', {
        configurable: true,
        value: [new File(['fresh-direct'], 'fresh-direct.jpg', { type: 'image/jpeg' })],
      });
      fireEvent(galleryInput, new Event('change', { bubbles: true }));
      await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
      expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).not.toHaveProperty('preferRelay', true);
      expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0].file.name).toBe('fresh-direct.jpg');
      await waitFor(() => expect((screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement).disabled).toBe(false));

      // 3. Session, server, and account switches (including switching back) invalidate open Android pickers across all 3 sources
      act(() => { setServerR2RelayEnabled(true); });

      // 3a. Session switch invalidates open Direct -> Take photo
      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      fireEvent.click(screen.getByTestId('composer-upload-camera-btn'));
      rerender(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('android-sess-2')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );
      rerender(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('android-sess-1')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );
      const cameraInput = screen.getByTestId('composer-camera-upload-input') as HTMLInputElement;
      Object.defineProperty(cameraInput, 'files', {
        configurable: true,
        value: [new File(['stale-sess'], 'stale-sess.jpg', { type: 'image/jpeg' })],
      });
      fireEvent(cameraInput, new Event('change', { bubbles: true }));
      expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);

      // 3b. Server switch invalidates open Direct -> Choose files
      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      fireEvent.click(screen.getByTestId('composer-upload-files-btn'));
      rerender(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('android-sess-1')}
          quickData={makeQuickData() as never}
          serverId="srv-2"
        />,
      );
      const androidFilesInput = screen.getByTestId('composer-android-file-upload-input') as HTMLInputElement;
      Object.defineProperty(androidFilesInput, 'files', {
        configurable: true,
        value: [new File(['stale-srv'], 'stale-srv.txt', { type: 'text/plain' })],
      });
      fireEvent(androidFilesInput, new Event('change', { bubbles: true }));
      expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);

      // 3c. Account switch invalidates open Relay -> Choose files (even if switched back)
      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      fireEvent.click(screen.getByTestId('composer-upload-files-btn'));
      act(() => { setFileRelayUser('user-b'); });
      act(() => { setFileRelayUser('user-a'); });
      const relayFilesInput = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      Object.defineProperty(relayFilesInput, 'files', {
        configurable: true,
        value: [new File(['stale-acct'], 'stale-acct.txt', { type: 'text/plain' })],
      });
      fireEvent(relayFilesInput, new Event('change', { bubbles: true }));
      expect(relayFilesInput.value).toBe('');
      expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);

      // 3d. inputDisabled invalidates an open Direct -> Photo library picker even if activeSession returns
      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      fireEvent.click(screen.getByTestId('composer-upload-gallery-btn'));
      rerender(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={null}
          quickData={makeQuickData() as never}
          serverId="srv-2"
        />,
      );
      rerender(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('android-sess-1')}
          quickData={makeQuickData() as never}
          serverId="srv-2"
        />,
      );
      Object.defineProperty(galleryInput, 'files', {
        configurable: true,
        value: [new File(['stale-disabled'], 'stale-disabled.jpg', { type: 'image/jpeg' })],
      });
      fireEvent(galleryInput, new Event('change', { bubbles: true }));
      expect(galleryInput.value).toBe('');
      expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);

      // 4. Subsequent valid Relay -> Photo library upload in live scope succeeds with preferRelay: true
      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      fireEvent.click(screen.getByTestId('composer-upload-gallery-btn'));
      Object.defineProperty(galleryInput, 'files', {
        configurable: true,
        value: [new File(['fresh-relay'], 'fresh-relay.jpg', { type: 'image/jpeg' })],
      });
      fireEvent(galleryInput, new Event('change', { bubbles: true }));
      await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
      expect(directMocks.uploadFileWithDirectFallback).toHaveBeenLastCalledWith(
        expect.objectContaining({
          serverId: 'srv-2',
          preferRelay: true,
        }),
      );
      expect(directMocks.uploadFileWithDirectFallback.mock.calls[1]?.[0].file.name).toBe('fresh-relay.jpg');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevInnerWidth });
      if (prevCapacitor === undefined) {
        delete (globalThis as Record<string, unknown>).Capacitor;
      } else {
        (globalThis as Record<string, unknown>).Capacitor = prevCapacitor;
      }
    }
  });

  it.each(['paste', 'drop'] as const)(
    'prompts for Direct vs Relay upload on Android %s selection when R2 is enabled and no default transport is saved',
    async (source) => {
      const prevCapacitor = (globalThis as Record<string, unknown>).Capacitor;
      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
      };
      setServerR2RelayEnabled(true);
      expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBeNull();

      try {
        const ws = makeWs();
        const { rerender } = render(
          <SessionControls
            ws={ws as never}
            connected={true}
            activeSession={makeSession(`android-choice-${source}`)}
            quickData={makeQuickData() as never}
            serverId="srv-1"
          />,
        );

        const dispatchFiles = (files: File[]) => {
          const target = screen.getByRole('textbox');
          if (source === 'paste') {
            fireEvent.paste(target, { clipboardData: { files, getData: () => '' } });
          } else {
            fireEvent.drop(target, { dataTransfer: { files, types: ['Files'], dropEffect: 'copy' } });
          }
        };

        // Empty selection does not open dialog
        dispatchFiles([]);
        expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
        expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

        // 1. Cancel aborts without uploading
        const f1 = new File(['photo-1'], `${source}-1.jpg`, { type: 'image/jpeg' });
        dispatchFiles([f1]);
        expect(await screen.findByTestId('upload-transport-choice-dialog')).toBeDefined();
        expect(screen.getByTestId('upload-choice-summary').textContent).toContain(`${source}-1.jpg`);
        expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('upload-choice-cancel-btn'));
        expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
        expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

        // 2. Selecting Relay uploads with preferRelay=true without persisting default (including multi-file snapshot)
        const relayFiles = [
          new File(['photo-2a'], `${source}-2a.jpg`, { type: 'image/jpeg' }),
          new File(['photo-2b'], `${source}-2b.jpg`, { type: 'image/jpeg' }),
        ];
        dispatchFiles(relayFiles);
        relayFiles.length = 0;
        expect(await screen.findByTestId('upload-transport-choice-dialog')).toBeDefined();
        expect(screen.getByTestId('upload-choice-summary').textContent).toContain('2 files selected');
        fireEvent.click(screen.getByTestId('upload-choice-relay-btn'));
        await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
        expect(directMocks.uploadFileWithDirectFallback).toHaveBeenLastCalledWith(
          expect.objectContaining({ preferRelay: true }),
        );
        expect(directMocks.uploadFileWithDirectFallback.mock.calls.at(-1)?.[0].file.name).toBe(`${source}-2b.jpg`);
        expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBeNull();
        await waitFor(() => expect((screen.getByTestId('composer-r2-upload-btn') as HTMLButtonElement).disabled).toBe(false));

        // 3. Selecting Direct uploads without preferRelay without persisting default
        const f3 = new File(['photo-3'], `${source}-3.jpg`, { type: 'image/jpeg' });
        dispatchFiles([f3]);
        expect(await screen.findByTestId('upload-transport-choice-dialog')).toBeDefined();
        fireEvent.click(screen.getByTestId('upload-choice-direct-btn'));
        await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(3));
        expect(directMocks.uploadFileWithDirectFallback.mock.calls.at(-1)?.[0]).not.toHaveProperty('preferRelay', true);
        expect(directMocks.uploadFileWithDirectFallback.mock.calls.at(-1)?.[0].file.name).toBe(`${source}-3.jpg`);
        expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBeNull();
        await waitFor(() => expect((screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement).disabled).toBe(false));

        // 4. Scope change / disabling R2 auto-dismisses pending choice, and inputDisabled ignores selection
        dispatchFiles([new File(['scope'], `${source}-scope.jpg`, { type: 'image/jpeg' })]);
        expect(await screen.findByTestId('upload-transport-choice-dialog')).toBeDefined();
        rerender(
          <SessionControls
            ws={ws as never}
            connected={true}
            activeSession={makeSession(`android-choice-${source}-other`)}
            quickData={makeQuickData() as never}
            serverId="srv-1"
          />,
        );
        await waitFor(() => expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull());
        expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(3);

        dispatchFiles([new File(['r2-off'], `${source}-r2-off.jpg`, { type: 'image/jpeg' })]);
        expect(await screen.findByTestId('upload-transport-choice-dialog')).toBeDefined();
        act(() => { setServerR2RelayEnabled(false); });
        await waitFor(() => expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull());
        act(() => { setServerR2RelayEnabled(true); });

        rerender(
          <SessionControls
            ws={ws as never}
            connected={true}
            activeSession={null}
            quickData={makeQuickData() as never}
            serverId="srv-1"
          />,
        );
        dispatchFiles([new File(['disabled'], `${source}-disabled.jpg`, { type: 'image/jpeg' })]);
        expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
        expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(3);

        rerender(
          <SessionControls
            ws={ws as never}
            connected={true}
            activeSession={makeSession(`android-choice-${source}-other`)}
            quickData={makeQuickData() as never}
            serverId="srv-1"
          />,
        );

        // 5. Remembering choice persists per-server default and skips dialog on subsequent selections
        const rememberChoice = source === 'paste' ? 'relay' : 'direct';
        dispatchFiles([new File(['remember'], `${source}-remember.jpg`, { type: 'image/jpeg' })]);
        expect(await screen.findByTestId('upload-transport-choice-dialog')).toBeDefined();
        fireEvent.click(screen.getByTestId('upload-choice-remember-checkbox'));
        fireEvent.click(screen.getByTestId(rememberChoice === 'relay' ? 'upload-choice-relay-btn' : 'upload-choice-direct-btn'));
        await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(4));
        expect(readServerDefaultUploadTransport('user-a', 'srv-1')).toBe(
          rememberChoice === 'relay' ? FILE_RELAY_MODE.R2 : FILE_RELAY_MODE.DIRECT,
        );
        await waitFor(() => expect((screen.getByTestId('composer-r2-upload-btn') as HTMLButtonElement).disabled).toBe(false));

        dispatchFiles([new File(['followup'], `${source}-followup.jpg`, { type: 'image/jpeg' })]);
        expect(screen.queryByTestId('upload-transport-choice-dialog')).toBeNull();
        await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(5));
        if (rememberChoice === 'relay') {
          expect(directMocks.uploadFileWithDirectFallback).toHaveBeenLastCalledWith(
            expect.objectContaining({ preferRelay: true }),
          );
        } else {
          expect(directMocks.uploadFileWithDirectFallback.mock.calls.at(-1)?.[0]).not.toHaveProperty('preferRelay', true);
        }
      } finally {
        if (prevCapacitor === undefined) {
          delete (globalThis as Record<string, unknown>).Capacitor;
        } else {
          (globalThis as Record<string, unknown>).Capacitor = prevCapacitor;
        }
      }
    },
  );
});
