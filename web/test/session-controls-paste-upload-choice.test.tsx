/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { resetPendingUploadStoreForTests } from '../src/pending-upload-store.js';
import { setServerR2RelayEnabled } from '../src/r2-relay-preference.js';
import { INLINE_PASTE_TEXT_CHAR_LIMIT } from '../src/composer-inline-limit.js';
import type { SessionInfo } from '../src/types.js';

const { directMocks, stableT, stableI18n } = vi.hoisted(() => ({
  directMocks: {
    uploadFileWithDirectFallback: vi.fn(),
    prewarmDirectFileLease: vi.fn(() => undefined),
  },
  stableI18n: { language: 'en', resolvedLanguage: 'en' },
  stableT: (key: string, opts?: Record<string, unknown>) => {
    if (key === 'upload.choice_title') return 'Choose upload method';
    if (key === 'upload.choice_hint') return 'Direct upload tries P2P first; relay transfers via relay service.';
    if (key === 'upload.choice_single') return `${String(opts?.name ?? '')} (${String(opts?.size ?? '')})`;
    if (key === 'upload.choice_multi') return `${String(opts?.count ?? 0)} files selected (${String(opts?.size ?? '')})`;
    if (key === 'upload.choice_more') return `+${String(opts?.count ?? 0)} more`;
    if (key === 'upload.choice_direct_btn') return 'Direct upload';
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

import { SessionControls, resetPendingUploadRecoveryForTests } from '../src/components/SessionControls.js';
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
    resetPendingUploadStoreForTests();
    resetPendingUploadRecoveryForTests();
    resetUploadLifecycleForTests();
    vi.stubGlobal('indexedDB', new IDBFactory());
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
    resetPendingUploadStoreForTests();
    resetPendingUploadRecoveryForTests();
    resetUploadLifecycleForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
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
});
