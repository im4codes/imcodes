/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import {
  listPendingUploadsForKey,
  persistPendingUploadFile,
  resetPendingUploadStoreForTests,
} from '../src/pending-upload-store.js';
import * as pendingUploadStore from '../src/pending-upload-store.js';
import type { SessionInfo } from '../src/types.js';

const { directMocks, stableT, stableI18n } = vi.hoisted(() => ({
  directMocks: {
    uploadFileWithDirectFallback: vi.fn(),
    prewarmDirectFileLease: vi.fn(() => undefined),
  },
  stableI18n: { language: 'en', resolvedLanguage: 'en' },
  stableT: (key: string, opts?: Record<string, unknown>) => {
    if (key === 'upload.cancel') return 'Cancel';
    if (key === 'upload.cancel_named') return `Cancel ${String(opts?.name ?? '')}`;
    if (key === 'upload.retry') return 'Retry';
    if (key === 'common.dismiss') return 'Dismiss';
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
  Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' },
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

import { SessionControls, __composerUploadProgressForTests, resetPendingUploadRecoveryForTests } from '../src/components/SessionControls.js';
import { DirectFileTransferFailure } from '../src/direct-file-transfer.js';
import { DIRECT_FILE_TRANSFER_ERROR } from '@shared/direct-file-transfer.js';
import { installNativeAppResumeRefresh } from '../src/app-resume-refresh.js';
import { setFileRelayUser, setServerR2RelayEnabled } from '../src/r2-relay-preference.js';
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

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
}

async function installTestNativeAppState() {
  let appStateChange!: (state: { isActive: boolean }) => void;
  const dispose = await installNativeAppResumeRefresh(true, vi.fn(), {
    addListener: async (_eventName, listener) => {
      appStateChange = listener;
      return { remove: vi.fn() };
    },
  });
  return { appStateChange, dispose };
}

async function chooseR2File(file: File) {
  const input = screen.getByTestId('composer-r2-upload-input');
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => {
    fireEvent(input, new Event('change', { bubbles: true }));
  });
}

// Wait for the actual lifecycle transition, not repeated accessible-role
// queries over the large composer DOM while IndexedDB is still persisting.
function waitForUploadState(
  key: string,
  matches: (uploads: ReturnType<typeof __composerUploadProgressForTests.getSnapshot>['uploads']) => boolean,
): Promise<void> {
  if (matches(__composerUploadProgressForTests.getSnapshot(key).uploads)) return Promise.resolve();
  return new Promise(resolve => {
    const unsubscribe = __composerUploadProgressForTests.subscribe(key, ({ uploads }) => {
      if (!matches(uploads)) return;
      unsubscribe();
      resolve();
    });
  });
}

describe('SessionControls mobile upload IDB persistence, auto-retry & cleanup', () => {
  const prevCapacitor = (globalThis as { Capacitor?: unknown }).Capacitor;

  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    resetPendingUploadRecoveryForTests();
    resetPendingUploadStoreForTests();
    resetUploadLifecycleForTests();
    vi.stubGlobal('indexedDB', new IDBFactory());
    directMocks.uploadFileWithDirectFallback.mockReset();
    directMocks.prewarmDirectFileLease.mockReset();
    setVisibility('visible');
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    };
  });

  afterEach(async () => {
    cleanup();
    setFileRelayUser(null);
    setServerR2RelayEnabled(false);
    resetPendingUploadRecoveryForTests();
    resetPendingUploadStoreForTests();
    resetUploadLifecycleForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
    setVisibility('visible');
    (globalThis as { Capacitor?: unknown }).Capacitor = prevCapacitor;
  });

  it('labels relay preparation and transport phases, and cancels before a stalled storage open can send', async () => {
    setServerR2RelayEnabled(true);
    const activeSession = makeSession('relay-phase');
    render(<SessionControls ws={makeWs() as never} connected activeSession={activeSession}
      quickData={makeQuickData() as never} serverId="srv-1" />);
    const openRequest = {} as IDBOpenDBRequest;
    vi.stubGlobal('indexedDB', { open: () => openRequest });
    resetPendingUploadStoreForTests();
    await chooseR2File(new File(['fixture'], 'fixture.png', { type: 'image/png' }));
    expect(screen.getByTestId('composer-upload-phase').textContent).toBe('upload.phase.preparing');
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
    const cancelBtn = screen.getByRole('button', { name: 'Cancel fixture.png' });
    fireEvent.click(cancelBtn);
    expect(screen.getByTestId('composer-upload-row')).toBeTruthy();
    fireEvent.click(cancelBtn);
    await act(async () => {
      openRequest.onblocked?.call(openRequest, new Event('blocked') as IDBVersionChangeEvent);
    });
    await waitFor(() => expect(screen.queryByTestId('composer-upload-row')).toBeNull());
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

    vi.stubGlobal('indexedDB', new IDBFactory());
    resetPendingUploadStoreForTests();
    let finish!: (value: unknown) => void;
    directMocks.uploadFileWithDirectFallback.mockImplementation((options) => {
      options.onR2Phase?.('staging');
      return new Promise(resolve => { finish = resolve; });
    });
    await chooseR2File(new File(['other'], 'other.png', { type: 'image/png' }));
    await waitFor(() => expect(screen.getByTestId('composer-upload-phase').textContent).toBe('upload.phase.staging'));
    const options = directMocks.uploadFileWithDirectFallback.mock.calls[0][0];
    expect(options.preferRelay).toBe(true);
    await act(async () => options.onR2Phase?.('uploading'));
    expect(screen.getByTestId('composer-upload-phase').textContent).toBe('upload.phase.uploading');
    await act(async () => options.onR2Phase?.('committing'));
    expect(screen.getByTestId('composer-upload-phase').textContent).toBe('upload.phase.committing');
    await act(async () => finish({ ok: true, attachment: { id: 'done', daemonPath: '/tmp/fixture.png' } }));
    await waitFor(() => expect(screen.queryByTestId('composer-upload-row')).toBeNull());
    expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledOnce();
  });

  it('starts a waiting R2 upload exactly once on native-only foreground resume', async () => {
    const { appStateChange, dispose } = await installTestNativeAppState();
    setServerR2RelayEnabled(true);
    try {
      const activeSession: SessionInfo = {
        ...makeSession('native-relay'),
        sharedState: { targetKind: 'main', effectiveRole: 'participant', status: 'active' },
      };
      render(
        <SessionControls
          ws={makeWs() as never}
          connected
          activeSession={activeSession}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );
      directMocks.uploadFileWithDirectFallback.mockResolvedValue({
        ok: true,
        attachment: { id: 'native-relay-attachment', daemonPath: '/tmp/native-relay.txt' },
      });

      appStateChange({ isActive: false });
      const file = new File(['native foreground fixture'], 'native-relay.txt', { type: 'text/plain' });
      await chooseR2File(file);
      const key = 'composer:srv-1:session:native-relay';
      await waitFor(() => {
        expect(__composerUploadProgressForTests.getSnapshot(key).uploads[0]?.waitingForConnection).toBe(true);
      });
      const [pending] = await listPendingUploadsForKey(key, 'srv-1');
      expect(pending?.meta).toMatchObject({ sessionName: 'native-relay', preferRelay: true });
      expect(screen.getByTestId('composer-upload-progress').textContent).toBe('0%');
      expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

      setVisibility('hidden');
      await act(async () => appStateChange({ isActive: true }));
      expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

      setVisibility('visible');
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      await act(async () => appStateChange({ isActive: true }));
      expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
      online.mockRestore();

      await act(async () => {
        appStateChange({ isActive: true });
        appStateChange({ isActive: true });
      });
      expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          serverId: 'srv-1',
          sessionName: 'native-relay',
          clientUploadId: pending.meta.clientUploadId,
          preferRelay: true,
          file: expect.objectContaining({ name: file.name, size: file.size }),
        }),
      );
      await waitFor(async () => expect(await listPendingUploadsForKey(key, 'srv-1')).toHaveLength(0));
    } finally {
      dispose();
    }
  });

  it.each(['cancel', 'switch session', 'switch server', 'switch account'] as const)(
    'does not wake the original waiting upload on native resume after %s',
    async (change) => {
      const { appStateChange, dispose } = await installTestNativeAppState();
      setFileRelayUser('uploader');
      setServerR2RelayEnabled(true);
      try {
        const props = {
          ws: makeWs() as never,
          connected: true,
          activeSession: makeSession('native-waiting'),
          quickData: makeQuickData() as never,
          serverId: 'srv-1',
        };
        const { container, rerender } = render(<SessionControls {...props} />);
        const key = 'composer:srv-1:session:native-waiting';
        appStateChange({ isActive: false });
        await chooseR2File(new File(['queued attachment'], 'waiting.txt'));
        await waitFor(() => {
          expect(__composerUploadProgressForTests.getSnapshot(key).uploads[0]?.waitingForConnection).toBe(true);
        });

        if (change === 'cancel') {
          fireEvent.click(container.querySelector('.composer-upload-cancel')!);
          fireEvent.click(container.querySelector('.composer-upload-cancel')!);
          await waitFor(async () => expect(await listPendingUploadsForKey(key, 'srv-1')).toHaveLength(0));
        } else if (change === 'switch account') {
          await act(async () => setFileRelayUser('another-user'));
        } else if (change === 'switch session') {
          rerender(<SessionControls {...props} activeSession={makeSession('another-session')} />);
        } else {
          rerender(<SessionControls {...props} serverId="srv-2" />);
        }

        await act(async () => appStateChange({ isActive: true }));
        expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
      } finally {
        dispose();
      }
    },
  );

  it('starts the original upload once when native resume arrives during file persistence', async () => {
    const { appStateChange, dispose } = await installTestNativeAppState();
    setServerR2RelayEnabled(true);
    try {
      render(
        <SessionControls
          ws={makeWs() as never}
          connected
          activeSession={makeSession('native-persisting')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );
      directMocks.uploadFileWithDirectFallback.mockResolvedValue({
        ok: true,
        attachment: { id: 'persisting-attachment', daemonPath: '/tmp/native-persisting.txt' },
      });
      const bytes = new TextEncoder().encode('native early resume');
      const file = new File([bytes], 'native-persisting.txt');
      const chunk = file.slice();
      let finishRead!: (value: ArrayBuffer) => void;
      const read = vi.fn(() => new Promise<ArrayBuffer>((resolve) => { finishRead = resolve; }));
      Object.defineProperty(chunk, 'arrayBuffer', { value: read });
      vi.spyOn(file, 'slice').mockReturnValue(chunk);

      appStateChange({ isActive: false });
      await chooseR2File(file);
      await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      await act(async () => appStateChange({ isActive: true }));
      expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

      finishRead(bytes.buffer);
      await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
      await act(async () => appStateChange({ isActive: true }));
      expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);
      await waitFor(async () => {
        expect(await listPendingUploadsForKey('composer:srv-1:session:native-persisting', 'srv-1')).toHaveLength(0);
      });
    } finally {
      dispose();
    }
  });

  it('persists native upload into IndexedDB and auto-retries with same clientUploadId on foreground resume', async () => {
    const seenClientIds: string[] = [];
    let failFirst = true;
    directMocks.uploadFileWithDirectFallback.mockImplementation(async (opts: {
      clientUploadId?: string;
      file: File;
    }) => {
      seenClientIds.push(opts.clientUploadId ?? '');
      if (failFirst) {
        failFirst = false;
        throw new Error('network error');
      }
      return {
        ok: true,
        attachment: {
          id: 'att-1',
          source: 'upload',
          serverId: 'srv-1',
          daemonPath: `/tmp/${opts.file.name}`,
          originalName: opts.file.name,
          size: opts.file.size,
          createdAt: '2026-11-15T00:00:00.000Z',
          downloadable: true,
        },
      };
    });

    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as never}
        activeSession={makeSession('my-session')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    const file = new File(['hello-ios-android'], 'mobile-photo.jpg', { type: 'image/jpeg' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [file],
        getData: () => '',
      },
    });

    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getAllByTestId('composer-upload-row')).toHaveLength(1));

    // Pending record must still be in IndexedDB while upload is in error state awaiting recovery
    const storedAfterFail = await listPendingUploadsForKey('composer:srv-1:session:my-session', 'srv-1');
    expect(storedAfterFail).toHaveLength(1);
    expect(storedAfterFail[0].meta.clientUploadId).toBe(seenClientIds[0]);

    // Simulate returning to foreground / regaining network -> auto-retries with exact same clientUploadId
    await act(async () => {
      setVisibility('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      setVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
    expect(seenClientIds[0]).toBeTruthy();
    expect(seenClientIds[1]).toBe(seenClientIds[0]);

    // Upon success, IDB record is deleted cleanly
    await waitFor(async () => {
      const remaining = await listPendingUploadsForKey('composer:srv-1:session:my-session', 'srv-1');
      expect(remaining).toHaveLength(0);
    });
  });

  it('automatically recovers persisted pending upload on cold-start mount and avoids duplicate recovery', async () => {
    const file = new File(['survives-wkcontent-kill'], 'recover-me.bin', { type: 'application/octet-stream' });
    await persistPendingUploadFile({
      serverId: 'srv-1',
      sessionName: '',
      composerKey: 'composer:srv-1:session:my-session',
      clientUploadId: 'cid-cold-start-1',
      file,
    });

    directMocks.uploadFileWithDirectFallback.mockImplementation(async (opts: {
      clientUploadId?: string;
      file: File;
    }) => ({
      ok: true,
      attachment: {
        id: 'att-cold',
        source: 'upload',
        serverId: 'srv-1',
        daemonPath: '/tmp/recover-me.bin',
        originalName: opts.file.name,
        size: opts.file.size,
        createdAt: '2026-11-15T00:00:00.000Z',
        downloadable: true,
      },
    }));

    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as never}
        activeSession={makeSession('my-session')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: 'srv-1',
        clientUploadId: 'cid-cold-start-1',
      }),
    );

    await waitFor(async () => {
      const remaining = await listPendingUploadsForKey('composer:srv-1:session:my-session', 'srv-1');
      expect(remaining).toHaveLength(0);
    });
  });

  it('deletes IndexedDB record on user Cancel or Dismiss and never auto-restarts on foreground', async () => {
    let rejectFirst!: (err: unknown) => void;
    directMocks.uploadFileWithDirectFallback
      .mockImplementationOnce((opts: { signal?: AbortSignal }) => (
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
          opts.signal?.addEventListener('abort', () => {
            const abortErr = new Error('canceled');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        })
      ))
      .mockRejectedValueOnce(new Error('network error'));

    const ws = makeWs();
    const { container } = render(
      <SessionControls
        ws={ws as never}
        activeSession={makeSession('my-session')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;

    // Case 1: Cancel an in-flight upload
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['cancel-me'], 'cancel.bin', { type: 'application/octet-stream' })],
        getData: () => '',
      },
    });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    await waitFor(async () => expect(await listPendingUploadsForKey('composer:srv-1:session:my-session', 'srv-1')).toHaveLength(1));

    const cancelBtn = container.querySelector('.composer-upload-cancel') as HTMLButtonElement;
    expect(cancelBtn).toBeTruthy();
    fireEvent.click(cancelBtn);
    fireEvent.click(cancelBtn);
    void rejectFirst;

    await waitFor(async () => expect(await listPendingUploadsForKey('composer:srv-1:session:my-session', 'srv-1')).toHaveLength(0));

    // Case 2: Fail then Dismiss -> deletes IDB record
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['dismiss-me'], 'dismiss.bin', { type: 'application/octet-stream' })],
        getData: () => '',
      },
    });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(container.querySelector('.composer-upload-dismiss')).toBeTruthy());
    expect(await listPendingUploadsForKey('composer:srv-1:session:my-session', 'srv-1')).toHaveLength(1);

    fireEvent.click(container.querySelector('.composer-upload-dismiss') as HTMLButtonElement);
    await waitFor(async () => expect(await listPendingUploadsForKey('composer:srv-1:session:my-session', 'srv-1')).toHaveLength(0));

    // Foreground/online events afterwards must NOT re-trigger either canceled or dismissed upload
    await act(async () => {
      setVisibility('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      setVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
    });
    expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2);
  });

  it('persists web (!isNative) uploads in IndexedDB and preserves row + recovers across app-switch and WS reconnect while CONNECTING', async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => false,
      getPlatform: () => 'web',
    };

    const seenClientIds: string[] = [];
    let rejectFirstAttempt!: (err: unknown) => void;
    directMocks.uploadFileWithDirectFallback
      .mockImplementationOnce((opts: { clientUploadId?: string }) => {
        seenClientIds.push(opts.clientUploadId ?? '');
        return new Promise((_resolve, reject) => {
          rejectFirstAttempt = reject;
        });
      })
      .mockImplementationOnce(async (opts: { clientUploadId?: string; file: File }) => {
        seenClientIds.push(opts.clientUploadId ?? '');
        return {
          ok: true,
          attachment: {
            id: 'att-web-1',
            source: 'upload',
            serverId: 'srv-1',
            daemonPath: `/tmp/${opts.file.name}`,
            originalName: opts.file.name,
            size: opts.file.size,
            createdAt: '2026-11-16T00:00:00.000Z',
            downloadable: true,
          },
        };
      });

    const ws = makeWs();
    const { rerender } = render(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('web-session')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    const file = new File(['web-connecting-persist'], 'web-photo.jpg', { type: 'image/jpeg' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [file],
        getData: () => '',
      },
    });

    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    // Web must await IndexedDB persistence before starting transport so IDB already holds it during CONNECTING
    const storedOnConnecting = await listPendingUploadsForKey('composer:srv-1:session:web-session', 'srv-1');
    expect(storedOnConnecting).toHaveLength(1);
    expect(storedOnConnecting[0].meta.clientUploadId).toBe(seenClientIds[0]);

    // User switches out while still CONNECTING and WS drops (connected=false)
    await act(async () => {
      setVisibility('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    rerender(
      <SessionControls
        ws={{ ...ws, connected: false } as never}
        connected={false}
        activeSession={makeSession('web-session')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    // Non-user AbortError while disconnected must NOT delete IndexedDB or drop the row
    await act(async () => {
      const nonUserAbort = new Error('ws closed');
      nonUserAbort.name = 'AbortError';
      rejectFirstAttempt(nonUserAbort);
    });
    await waitFor(() => expect(screen.getAllByTestId('composer-upload-row')).toHaveLength(1));
    expect(await listPendingUploadsForKey('composer:srv-1:session:web-session', 'srv-1')).toHaveLength(1);

    // User returns to foreground and WS reconnects -> auto-retries with exact same clientUploadId and succeeds
    await act(async () => {
      setVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    rerender(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('web-session')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
    expect(seenClientIds[1]).toBe(seenClientIds[0]);
    await waitFor(async () => {
      expect(await listPendingUploadsForKey('composer:srv-1:session:web-session', 'srv-1')).toHaveLength(0);
    });
  });

  it('preserves non-user CANCELED error uploads, survives multiple reconnect/resume failures after cold mount, and keeps CONNECTING row visible before WS connects', async () => {
    const file = new File(['cold-reconnect'], 'reconnect.bin', { type: 'application/octet-stream' });
    await persistPendingUploadFile({
      serverId: 'srv-1',
      sessionName: '',
      composerKey: 'composer:srv-1:session:cold-reconnect',
      clientUploadId: 'cid-cold-multi-retry',
      file,
    });

    directMocks.uploadFileWithDirectFallback
      .mockRejectedValueOnce(new DirectFileTransferFailure(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false))
      .mockRejectedValueOnce(new Error('transient reconnect failure'))
      .mockResolvedValueOnce({
        ok: true,
        attachment: {
          id: 'att-recovered',
          source: 'upload',
          serverId: 'srv-1',
          daemonPath: '/tmp/reconnect.bin',
          originalName: 'reconnect.bin',
          size: file.size,
          createdAt: '2026-11-16T00:00:00.000Z',
          downloadable: true,
        },
      });

    const ws = makeWs();
    // Mount with connected=false (e.g. WebView reloaded right after returning from another app while WS reconnects)
    const { rerender } = render(
      <SessionControls
        ws={{ ...ws, connected: false } as never}
        connected={false}
        activeSession={makeSession('cold-reconnect')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    // CONNECTING row must appear immediately even before WS finishes reconnecting, without firing transport yet
    await waitFor(() => expect(screen.getAllByTestId('composer-upload-row')).toHaveLength(1));
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

    // Connect -> attempt 1 throws non-user CANCELED -> row & IDB MUST NOT be deleted
    rerender(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('cold-reconnect')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getAllByTestId('composer-upload-row')).toHaveLength(1));
    expect(await listPendingUploadsForKey('composer:srv-1:session:cold-reconnect', 'srv-1')).toHaveLength(1);

    // Background -> foreground wake triggers attempt 2, which also fails transiently
    await act(async () => {
      setVisibility('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      setVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
    expect(await listPendingUploadsForKey('composer:srv-1:session:cold-reconnect', 'srv-1')).toHaveLength(1);

    // Subsequent WS disconnect -> reconnect still auto-retries (not blocked by autoRetried/recoveredPendingUploadIds) and succeeds!
    rerender(
      <SessionControls
        ws={{ ...ws, connected: false } as never}
        connected={false}
        activeSession={makeSession('cold-reconnect')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );
    rerender(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('cold-reconnect')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(3));
    await waitFor(async () => {
      expect(await listPendingUploadsForKey('composer:srv-1:session:cold-reconnect', 'srv-1')).toHaveLength(0);
    });
  });

  it('auto-retries an upload whose pre-background attempt rejects shortly after returning to foreground', async () => {
    let rejectStale!: (err: unknown) => void;
    directMocks.uploadFileWithDirectFallback
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectStale = reject;
      }))
      .mockResolvedValueOnce({
        ok: true,
        attachment: {
          id: 'att-stale-retry',
          source: 'upload',
          serverId: 'srv-1',
          daemonPath: '/tmp/stale.bin',
          originalName: 'stale.bin',
          size: 5,
          createdAt: '2026-11-16T00:00:00.000Z',
          downloadable: true,
        },
      });

    render(
      <SessionControls
        ws={makeWs() as never}
        connected={true}
        activeSession={makeSession('stale-session')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['stale'], 'stale.bin', { type: 'application/octet-stream' })],
        getData: () => '',
      },
    });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));

    // App goes background then returns BEFORE stale promise rejects
    await act(async () => {
      setVisibility('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      setVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // Now stale attempt rejects after app is already visible again -> must auto-retry without waiting for another wake
    await act(async () => {
      rejectStale(new Error('stale socket dropped'));
    });
    await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
    await waitFor(async () => {
      expect(await listPendingUploadsForKey('composer:srv-1:session:stale-session', 'srv-1')).toHaveLength(0);
    });
  });

  it('resumes a waitingForConnection upload when switching back to its session while connected is already true', async () => {
    directMocks.uploadFileWithDirectFallback.mockResolvedValueOnce({
      ok: true,
      attachment: {
        id: 'att-switched-back',
        source: 'upload',
        serverId: 'srv-1',
        daemonPath: '/tmp/switch.bin',
        originalName: 'switch.bin',
        size: 6,
        createdAt: '2026-11-16T00:00:00.000Z',
        downloadable: true,
      },
    });

    const ws = makeWs();
    const { rerender } = render(
      <SessionControls
        ws={{ ...ws, connected: false } as never}
        connected={false}
        activeSession={makeSession('sess-a')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        files: [new File(['switch'], 'switch.bin', { type: 'application/octet-stream' })],
        getData: () => '',
      },
    });
    await waitFor(() => expect(screen.getAllByTestId('composer-upload-row')).toHaveLength(1));
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

    // Switch to sess-b while connected transitions true, then switch back to sess-a while connected stays true
    rerender(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('sess-b')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

    rerender(
      <SessionControls
        ws={ws as never}
        connected={true}
        activeSession={makeSession('sess-a')}
        quickData={makeQuickData() as never}
        serverId="srv-1"
      />,
    );
    await act(async () => {
      await waitForUploadState('composer:srv-1:session:sess-a', uploads => uploads.length === 0);
    });
    expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);
    expect(await listPendingUploadsForKey('composer:srv-1:session:sess-a', 'srv-1')).toHaveLength(0);
  });

  it.each(['manual retry', 'online retry', 'dismiss'] as const)(
    'blocks sending with an incomplete multi-file batch until %s',
    async (recovery) => {
      const uploadResult = (name: string) => ({
        ok: true,
        attachment: {
          id: name,
          source: 'upload',
          serverId: 'srv-1',
          daemonPath: `/tmp/${name}`,
          originalName: name,
          size: 1,
          createdAt: '2026-11-15T00:00:00.000Z',
          downloadable: true,
        },
      });
      const retried = Promise.withResolvers<ReturnType<typeof uploadResult>>();
      const retryStarted = Promise.withResolvers<void>();
      const session = makeSession('batch-' + recovery.replace(' ', '-'));
      const key = 'composer:srv-1:session:' + session.name;
      let failedFileAttempts = 0;
      directMocks.uploadFileWithDirectFallback.mockImplementation(async ({ file }: { file: File }) => {
        if (file.name === 'ready.txt') return uploadResult(file.name);
        if (++failedFileAttempts === 1) throw new Error('network error');
        retryStarted.resolve();
        return retried.promise;
      });
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={session}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );
      const input = screen.getByRole('textbox');
      input.textContent = 'keep this draft';
      fireEvent.input(input);
      const send = screen.getByRole<HTMLButtonElement>('button', { name: 'common.send' });
      try {
        await act(async () => {
          fireEvent.paste(input, {
            clipboardData: {
              files: [new File(['a'], 'ready.txt'), new File(['b'], 'failed.txt')],
              getData: () => '',
            },
          });
          await waitForUploadState(key, uploads =>
            uploads.some(item => item.name === 'ready.txt' && item.status === 'done')
            && uploads.some(item => item.name === 'failed.txt' && item.status === 'error'));
        });

        const retry = screen.getByRole<HTMLButtonElement>('button', { name: 'Retry: failed.txt' });
        const dismiss = screen.getByRole<HTMLButtonElement>('button', { name: 'upload.dismiss_failure: failed.txt' });
        expect(retry.disabled).toBe(false);
        expect(dismiss.disabled).toBe(false);
        expect(send.disabled).toBe(true);
        fireEvent.click(send);
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(ws.sendSessionCommandUrgent).not.toHaveBeenCalled();
        expect(screen.getByText('upload.send_blocked_failed')).toBeTruthy();

        if (recovery === 'dismiss') {
          fireEvent.click(dismiss);
        } else {
          const observed: string[][] = [];
          const unsubscribe = __composerUploadProgressForTests.subscribe(key, ({ uploads }) => {
            observed.push(uploads.filter((item) => item.name === 'failed.txt').map((item) => item.status));
          });
          try {
            await act(async () => {
              if (recovery === 'manual retry') fireEvent.click(retry);
              else window.dispatchEvent(new Event('online'));
              await retryStarted.promise;
            });
            expect(failedFileAttempts).toBe(2);
            expect(observed[0]).toEqual(['uploading']);
            expect(observed.every((statuses) => statuses.includes('uploading'))).toBe(true);
            expect(send.disabled).toBe(true);
            fireEvent.keyDown(input, { key: 'Enter' });
            expect(ws.sendSessionCommandUrgent).not.toHaveBeenCalled();
            expect(screen.getByText('upload.uploading')).toBeTruthy();
          } finally {
            unsubscribe();
          }
        }
      } finally {
        // Settle the deferred transport even if an earlier assertion fails.
        await act(async () => { retried.resolve(uploadResult('failed.txt')); });
      }

      await act(async () => {
        await waitForUploadState(key, uploads => uploads.length === 0);
      });
      expect(send.disabled).toBe(false);
      expect(directMocks.uploadFileWithDirectFallback.mock.calls.map(([options]) => [options.sessionName, options.file.name]).sort()).toEqual(
        (recovery === 'dismiss' ? ['failed.txt', 'ready.txt'] : ['failed.txt', 'failed.txt', 'ready.txt']).map(name => [session.name, name]),
      );
      expect(await listPendingUploadsForKey(key, 'srv-1')).toHaveLength(0);
      fireEvent.keyDown(input, { key: 'Enter' });
      const paths = recovery === 'dismiss' ? '#1:(/tmp/ready.txt)' : '#1:(/tmp/ready.txt) #2:(/tmp/failed.txt)';
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledExactlyOnceWith('send', expect.objectContaining({
        text: `${paths} keep this draft`,
      }));
    },
  );

  it('cancels late persistence during test teardown before it reaches the next transport mock', async () => {
    const started = Promise.withResolvers<void>();
    const read = Promise.withResolvers<ArrayBuffer>();
    const finished = Promise.withResolvers<void>();
    const persist = pendingUploadStore.persistPendingUploadFile;
    vi.spyOn(pendingUploadStore, 'persistPendingUploadFile').mockImplementation(async options => {
      try {
        return await persist(options);
      } finally {
        finished.resolve();
      }
    });
    const file = new File(['delayed'], 'late.txt');
    const chunk = file.slice();
    Object.defineProperty(chunk, 'arrayBuffer', {
      value: () => {
        started.resolve();
        return read.promise;
      },
    });
    vi.spyOn(file, 'slice').mockReturnValue(chunk);
    render(<SessionControls ws={makeWs() as never} connected activeSession={makeSession('late-persist')}
      quickData={makeQuickData() as never} serverId="srv-1" />);
    try {
      await act(async () => {
        fireEvent.paste(screen.getByRole('textbox'), {
          clipboardData: { files: [file], getData: () => '' },
        });
        await started.promise;
      });
      expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
      cleanup();
      resetPendingUploadRecoveryForTests();
    } finally {
      await act(async () => {
        read.resolve(new TextEncoder().encode('delayed').buffer);
        await finished.promise;
      });
    }
    expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();
    expect(await listPendingUploadsForKey('composer:srv-1:session:late-persist', 'srv-1')).toHaveLength(0);
  });

  it('updateComposerUploadProgress skips listener notification when progress and speedBps are unchanged', async () => {
    const { __composerUploadProgressForTests } = await import('../src/components/SessionControls.js');
    const key = 'srv-progress:sess-progress';
    const baseTime = 1_000_000;
    __composerUploadProgressForTests.addItems(key, [{
      id: 'up-1',
      scope: { userId: null, serverId: 'srv-progress', sessionName: 'sess-progress' },
      name: 'huge.mp4',
      progress: 12,
      status: 'uploading',
      transport: 'direct',
      totalBytes: 1_000_000_000,
      startedAt: baseTime,
      lastSampleAt: baseTime,
      lastSampleBytes: 120_000_000,
      speedBps: 50_000_000,
      updatedAt: baseTime,
    }]);

    const listener = vi.fn();
    const unsub = __composerUploadProgressForTests.subscribe(key, listener);
    try {
      // Unchanged integer rounded percentage & sub-250ms window -> no notification
      __composerUploadProgressForTests.updateProgress(key, 'up-1', 12.1, baseTime + 50);
      __composerUploadProgressForTests.updateProgress(key, 'up-1', 12.4, baseTime + 100);
      __composerUploadProgressForTests.updateProgress(key, 'up-1', 12.0, baseTime + 500);
      expect(listener).not.toHaveBeenCalled();

      // Actual percentage advance -> emits once
      __composerUploadProgressForTests.updateProgress(key, 'up-1', 13, baseTime + 550);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0]?.[0].uploads[0]?.progress).toBe(13);
    } finally {
      unsub();
    }
  });

  it('preserves preferRelay=true from dedicated R2 Relay Upload button across offline queueing, manual retry, and reload IDB recovery', async () => {
    const { setServerR2RelayEnabled } = await import('../src/r2-relay-preference.js');
    try {
      setServerR2RelayEnabled(true);
      const ws = makeWs();
      const file = new File(['offline-r2'], 'offline-r2.bin', { type: 'application/octet-stream' });

      // 1) Offline queue via composer-r2-upload-btn -> reconnects -> first call receives preferRelay: true
      directMocks.uploadFileWithDirectFallback
        .mockRejectedValueOnce(new Error('transient relay error'))
        .mockResolvedValueOnce({
          ok: true,
          attachment: {
            id: 'att-r2-retry-ok',
            source: 'upload',
            serverId: 'srv-1',
            daemonPath: '/tmp/offline-r2.bin',
            originalName: 'offline-r2.bin',
            size: file.size,
            createdAt: '2026-11-16T00:00:00.000Z',
            downloadable: true,
          },
        });

      const { rerender, unmount } = render(
        <SessionControls
          ws={{ ...ws, connected: false } as never}
          connected={false}
          activeSession={makeSession('r2-offline')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );

      const r2Input = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      Object.defineProperty(r2Input, 'files', { configurable: true, value: [file] });
      await act(async () => {
        fireEvent(r2Input, new Event('change', { bubbles: true }));
      });

      await act(async () => {
        await waitForUploadState('composer:srv-1:session:r2-offline', uploads => uploads.some(item => item.waitingForConnection));
      });
      expect(screen.getAllByTestId('composer-upload-row')).toHaveLength(1);
      expect(await listPendingUploadsForKey('composer:srv-1:session:r2-offline', 'srv-1')).toHaveLength(1);
      expect((await listPendingUploadsForKey('composer:srv-1:session:r2-offline', 'srv-1'))[0]?.meta.preferRelay).toBe(true);
      expect(directMocks.uploadFileWithDirectFallback).not.toHaveBeenCalled();

      // Reconnect -> waiting item starts with preferRelay: true
      rerender(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('r2-offline')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );
      await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
      expect(directMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).toMatchObject({
        serverId: 'srv-1',
        preferRelay: true,
      });

      // Manual retry of the failed item also preserves preferRelay: true
      await act(async () => {
        await waitForUploadState('composer:srv-1:session:r2-offline', uploads => uploads.some(item => item.status === 'error'));
      });
      const retryBtn = screen.getByRole('button', { name: 'Retry: offline-r2.bin' });
      fireEvent.click(retryBtn);
      await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
      expect(directMocks.uploadFileWithDirectFallback.mock.calls[1]?.[0]).toMatchObject({
        serverId: 'srv-1',
        preferRelay: true,
      });
      await waitFor(async () => expect(await listPendingUploadsForKey('composer:srv-1:session:r2-offline', 'srv-1')).toHaveLength(0));
      unmount();

      // 2) Cold reload recovery restores meta.preferRelay: true, while legacy record without preferRelay stays direct-first
      directMocks.uploadFileWithDirectFallback.mockReset();
      directMocks.uploadFileWithDirectFallback.mockResolvedValue({
        ok: true,
        attachment: {
          id: 'att-r2-cold',
          source: 'upload',
          serverId: 'srv-1',
          daemonPath: '/tmp/recovered.bin',
          originalName: 'recovered.bin',
          size: 4,
          createdAt: '2026-11-16T00:00:00.000Z',
          downloadable: true,
        },
      });
      await persistPendingUploadFile({
        clientUploadId: 'cid-cold-r2-true',
        serverId: 'srv-1',
        sessionName: '',
        composerKey: 'composer:srv-1:session:r2-cold',
        file: new File(['r2'], 'cold-r2.bin'),
        preferRelay: true,
      });
      await persistPendingUploadFile({
        clientUploadId: 'cid-cold-legacy',
        serverId: 'srv-1',
        sessionName: '',
        composerKey: 'composer:srv-1:session:r2-cold',
        file: new File(['dr'], 'cold-legacy.bin'),
      });

      render(
        <SessionControls
          ws={ws as never}
          connected={true}
          activeSession={makeSession('r2-cold')}
          quickData={makeQuickData() as never}
          serverId="srv-1"
        />,
      );

      await waitFor(() => expect(directMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
      const callsById = new Map(
        directMocks.uploadFileWithDirectFallback.mock.calls.map((c) => [c[0]?.clientUploadId, c[0]]),
      );
      expect(callsById.get('cid-cold-r2-true')?.preferRelay).toBe(true);
      expect(callsById.get('cid-cold-legacy')?.preferRelay).toBeUndefined();
    } finally {
      setServerR2RelayEnabled(false);
    }
  });
});
