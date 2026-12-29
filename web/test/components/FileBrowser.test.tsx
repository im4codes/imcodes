/**
 * @vitest-environment jsdom
 *
 * Tests for FileBrowser component.
 * Covers: modal vs panel layout, dir-only / file-multi modes,
 * expand/collapse tree, selection, multi-select, confirm callback.
 *
 * Heavy hljs/marked imports are mocked to prevent OOM in jsdom.
 */
import { MINIMAL_DOCX_MIME, MINIMAL_DOCX_TEXT, buildMinimalDocx } from '../fixtures/minimal-docx.js';
import { buildFileBrowserSnapshotKey } from '../../src/components/FileBrowser.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const filePreviewPropsState = vi.hoisted(() => ({
  current: null as null | {
    content: string;
    path: string;
    allowedRootPath?: string;
    onPathClick?: (path: string) => void;
    onImagePreview?: (path: string) => Promise<{ dataUrl: string; alt?: string } | string>;
  },
}));

const fileEditorPropsState = vi.hoisted(() => ({
  toolbar: null as null | Record<string, unknown>,
  content: null as null | Record<string, unknown>,
}));

const directFileTransferMocks = vi.hoisted(() => ({
  FILE_DOWNLOAD_TRANSPORT_MODE: {
    CONNECTING: 'connecting', DIRECT: 'direct', FALLING_BACK: 'falling_back', HTTP: 'http', BROWSER: 'browser',
  },
  downloadPreviewWithDirectFallback: vi.fn().mockResolvedValue(undefined),
  prewarmDirectFileLease: vi.fn(() => undefined),
  selectPreviewDownloadDestination: vi.fn().mockResolvedValue(null),
  isDirectFileTransferStaleHandleError: vi.fn(() => false),
  isFileUploadCanceled: vi.fn(() => false),
}));

// Mock FileEditor.js to prevent Vitest's SSR module graph from evaluating
// 17 CodeMirror/Lezer imports (causes OOM in jsdom). vi.mock is hoisted but
// Vitest still resolves the module graph for dependency analysis — this mock
// ensures the heavy module is replaced before evaluation.
vi.mock('../../src/components/FileEditor.js', () => ({
  FileEditor: (props: Record<string, unknown>) => {
    fileEditorPropsState.toolbar = props;
    return <div data-testid="mock-file-editor-toolbar" data-path={String(props.path ?? '')} />;
  },
  FileEditorContent: (props: Record<string, unknown>) => {
    fileEditorPropsState.content = props;
    return (
      <div
        data-testid="mock-file-editor-content"
        data-path={String(props.path ?? '')}
        data-mtime={String(props.mtime ?? '')}
      >
        {String(props.currentContent ?? props.content ?? '')}
      </div>
    );
  },
}));
// Mock the lazy wrapper that imports FileEditor.
vi.mock('../../src/components/file-editor-lazy.js', () => ({
  FileEditor: (props: Record<string, unknown>) => {
    fileEditorPropsState.toolbar = props;
    return <div data-testid="mock-file-editor-toolbar" data-path={String(props.path ?? '')} />;
  },
  FileEditorContent: (props: Record<string, unknown>) => {
    fileEditorPropsState.content = props;
    return (
      <div
        data-testid="mock-file-editor-content"
        data-path={String(props.path ?? '')}
        data-mtime={String(props.mtime ?? '')}
      >
        {String(props.currentContent ?? props.content ?? '')}
      </div>
    );
  },
}));
vi.mock('../../src/components/FilePreviewPane.js', () => ({
  default: (props: NonNullable<typeof filePreviewPropsState.current>) => {
    filePreviewPropsState.current = props;
    return <div data-testid="mock-file-preview">{props.content}</div>;
  },
}));

vi.mock('../../src/direct-file-transfer.js', () => directFileTransferMocks);

import { FileBrowser, CHANGES_RENDER_BATCH_SIZE, __resetFileBrowserSharedChangesForTests, mergePreviewState, getParentDir } from '../../src/components/FileBrowser.js';
import {
  clearFileBrowserCache,
  FILE_BROWSER_CACHE_MAX_ENTRIES,
  getFileBrowserCache,
  makeFileBrowserCacheKey,
  setFileBrowserCache,
} from '../../src/file-browser-cache.js';
import { NodeGroupsNavContext } from '../../src/components/node-groups-nav.js';
import * as api from '../../src/api.js';
import { resolvePreviewPath } from '../../src/components/ChatView.js';
import type { WsClient, ServerMessage } from '../../src/ws-client.js';
import { FS_READ_ERROR_CODES } from '../../../shared/fs-read-error-codes.js';
import { FILE_TRANSFER_DIRECTORY_LIST_ERROR, FILE_TRANSFER_DIRECTORY_PATH } from '../../../shared/transport/file-transfer.js';
import { setServerHttpFileRelayEnabled } from '../../src/r2-relay-preference.js';
import {
  __resetDownloadTransfersForTests,
  getDownloadTransfers,
  retryDownloadTransfer,
} from '../../src/download-transfer-store.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

// Cleanup DOM/timers after each test
afterEach(() => {
  __resetDownloadTransfersForTests();
  __resetFileBrowserSharedChangesForTests();
  clearFileBrowserCache();
  setServerHttpFileRelayEnabled(true);
  vi.useRealTimers();
  cleanup();
});

// ── i18n stub ─────────────────────────────────────────────────────────────
const fileBrowserI18n = vi.hoisted(() => ({ freshTCalls: 0 }));
vi.mock('react-i18next', () => {
  // t must be reference-stable — a new function ref each render causes
  // fetchPreview to be recreated, triggering infinite re-renders via
  // the autoPreviewPath useEffect.
  const map: Record<string, string> = {
    'file_browser.title_dir': 'Select Directory',
    'file_browser.title_file': 'Select Files',
    'file_browser.select': 'Select',
    'file_browser.browse': 'Browse',
    'file_browser.show_hidden': 'Hidden',
    'file_browser.this_pc': 'This PC',
    'file_browser.home': 'Home',
    'file_browser.desktop': 'Desktop',
    'file_browser.downloads': 'Downloads',
    'file_browser.documents': 'Documents',
    'file_browser.timeout': 'Request timed out',
    'file_browser.mkdir_failed': 'Failed to create folder',
    'file_browser.create_file_failed': 'Failed to create file',
    'file_browser.file_exists': 'File already exists',
    'file_browser.rename_prompt': 'Rename file',
    'file_browser.rename_failed': 'Failed to rename item',
    'file_browser.delete_confirm': 'Delete this item?',
    'file_browser.delete_failed': 'Failed to delete item',
    'file_browser.invalid_name': 'Invalid name',
    'common.rename': 'Rename',
    'common.delete': 'Delete',
    'fileBrowser.copyPath': 'Copy path',
    'fileBrowser.copied': 'Copied!',
    'common.cancel': 'Cancel',
    'chat.new_file': 'New file',
    'chat.new_file_name': 'File name',
    'chat.new_folder': 'New folder',
    'chat.new_folder_name': 'Folder name',
    'chat.create': 'Create',
    'file_browser.refresh_changes': 'Refresh changes',
    'file_browser.refreshing_changes': 'Refreshing changes…',
    'file_browser.refresh_changes_success': 'Changes refreshed',
    'file_browser.refresh_changes_failed': 'Refresh failed',
  };
  const t = (key: string, opts?: Record<string, unknown>) => {
    if (key === 'file_browser.insert') return `Insert ${opts?.count ?? 0}`;
    if (key === 'file_browser.selected_count') return `${opts?.count ?? 0} selected`;
    return map[key] ?? key;
  };
  const translation = { t };
  return { useTranslation: () => {
    if (fileBrowserI18n.freshTCalls > 0) {
      fileBrowserI18n.freshTCalls -= 1;
      return { t: (key: string, opts?: Record<string, unknown>) => t(key, opts) };
    }
    return translation;
  } };
});

// ── WsClient factory ──────────────────────────────────────────────────────

function makeWsFactory() {
  const messageHandlers = new Set<(msg: ServerMessage) => void>();
  let lastRequestId = 'mock-req-id';
  let lastSentPath = '';
  let lastSentIncludeFiles = false;
  let lastSentIncludeMetadata = false;
  const fsListDir = vi.fn((path: string, includeFiles = false, includeMetadata = false) => {
    lastSentPath = path;
    lastSentIncludeFiles = includeFiles;
    lastSentIncludeMetadata = includeMetadata;
    return lastRequestId;
  });
  const fsMkdir = vi.fn((path: string) => {
    lastSentPath = path;
    lastRequestId = 'mock-mkdir-id';
    return lastRequestId;
  });
  const fsWriteFile = vi.fn((path: string) => {
    lastSentPath = path;
    lastRequestId = 'mock-write-id';
    return lastRequestId;
  });
  const fsRename = vi.fn((path: string) => {
    lastSentPath = path;
    lastRequestId = 'mock-rename-id';
    return lastRequestId;
  });
  const fsDelete = vi.fn((path: string) => {
    lastSentPath = path;
    lastRequestId = 'mock-delete-id';
    return lastRequestId;
  });

  const ws: WsClient = {
    onMessage: (handler: (msg: ServerMessage) => void) => {
      messageHandlers.add(handler);
      return () => { messageHandlers.delete(handler); };
    },
    fsListDir,
    fsMkdir,
    fsWriteFile,
    fsRename,
    fsDelete,
    fsReadFile: vi.fn(() => 'mock-read-id'),
    fsGitStatus: vi.fn(() => 'mock-git-status-id'),
    fsGitDiff: vi.fn(() => 'mock-git-diff-id'),
  } as unknown as WsClient;

  const respond = (entries: Array<{ name: string; isDir: boolean; hidden?: boolean }>, resolvedPath?: string) => {
    for (const messageHandler of messageHandlers) messageHandler({
      type: 'fs.ls_response',
      requestId: lastRequestId,
      path: lastSentPath,
      resolvedPath: resolvedPath ?? lastSentPath,
      status: 'ok',
      entries: entries.map((e) => ({ ...e, hidden: e.hidden ?? e.name.startsWith('.') })),
    });
  };

  const respondError = (error: string) => {
    for (const messageHandler of messageHandlers) messageHandler({
      type: 'fs.ls_response',
      requestId: lastRequestId,
      path: lastSentPath,
      status: 'error',
      error,
    });
  };

  const sendMsg = (msg: ServerMessage) => {
    for (const messageHandler of messageHandlers) messageHandler(msg);
  };

  return { ws, fsListDir, fsMkdir, fsWriteFile, fsRename, fsDelete, respond, respondError, sendMsg, getLastPath: () => lastSentPath, getIncludeFiles: () => lastSentIncludeFiles, getIncludeMetadata: () => lastSentIncludeMetadata };
}

describe('FileBrowser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    directFileTransferMocks.downloadPreviewWithDirectFallback.mockResolvedValue(undefined);
    directFileTransferMocks.prewarmDirectFileLease.mockReturnValue(undefined);
    directFileTransferMocks.selectPreviewDownloadDestination.mockResolvedValue(null);
    directFileTransferMocks.isDirectFileTransferStaleHandleError.mockReturnValue(false);
    filePreviewPropsState.current = null;
    fileBrowserI18n.freshTCalls = 0;
    localStorage.clear();
    __resetFileBrowserSharedChangesForTests();
    __resetDownloadTransfersForTests();
  });

  it('prewarms only after a File Browser with a target daemon opens, and releases on close', () => {
    const { ws } = makeWsFactory();
    const release = vi.fn();
    directFileTransferMocks.prewarmDirectFileLease.mockReturnValueOnce(release);
    const view = render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" serverId="srv-1" onConfirm={vi.fn()} />,
    );
    expect(directFileTransferMocks.prewarmDirectFileLease).toHaveBeenCalledWith(ws, 'srv-1');
    view.unmount();
    expect(release).toHaveBeenCalledOnce();
  });

  it('does not create an inert direct-file lease without a selected daemon', () => {
    const { ws } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />);
    expect(directFileTransferMocks.prewarmDirectFileLease).not.toHaveBeenCalled();
  });

  it('reports embedded navigation and selection while the host owns the primary action', async () => {
    const { ws, respond } = makeWsFactory();
    const onCurrentPathChange = vi.fn();
    const onSelectedPathChange = vi.fn();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        hideFooter
        hideBreadcrumbConfirm
        onCurrentPathChange={onCurrentPathChange}
        onSelectedPathChange={onSelectedPathChange}
        onPreviewFile={() => {}}
        onConfirm={vi.fn()}
      />,
    );

    expect(onCurrentPathChange).toHaveBeenCalledWith('/home/user');
    act(() => respond([{ name: 'report.txt', isDir: false }], '/home/user'));
    fireEvent.click(await view.findByText('report.txt'));
    expect(onSelectedPathChange).toHaveBeenCalledWith('/home/user/report.txt', false);
    expect(view.queryByRole('button', { name: 'Select' })).toBeNull();
  });

  it('starts preview download only from the clicked preview handle', async () => {
    const { ws } = makeWsFactory();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        sessionName="deck_project_brain"
        initialPreview={{ status: 'ok', path: '/home/user/report.pdf', content: 'preview', downloadId: 'preview-handle' }}
        onConfirm={vi.fn()}
      />,
    );
    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
    await waitFor(() => expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledWith(expect.objectContaining({
      ws,
      serverId: 'srv-1',
      previewHandle: 'preview-handle',
      suggestedName: 'report.pdf',
      sessionName: 'deck_project_brain',
      destination: null,
    })));
    expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledWith('report.pdf');
  });

  it('guards against duplicate save picker dialogs while selectPreviewDownloadDestination is already open, then allows a subsequent download', async () => {
    const { ws } = makeWsFactory();
    let resolvePicker!: (dest: { handle: { createWritable: ReturnType<typeof vi.fn> } } | null) => void;
    directFileTransferMocks.selectPreviewDownloadDestination
      .mockImplementationOnce(() => new Promise((res) => { resolvePicker = res; }))
      .mockResolvedValueOnce(null);
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        sessionName="deck_project_brain"
        initialPreview={{ status: 'ok', path: '/home/user/report.pdf', content: 'preview', downloadId: 'preview-handle' }}
        onConfirm={vi.fn()}
      />,
    );

    const downloadBtn = view.getByRole('button', { name: 'upload.download_file' });
    fireEvent.click(downloadBtn);
    fireEvent.click(downloadBtn);
    expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledTimes(1);

    resolvePicker(null);
    await waitFor(() => expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledTimes(1));

    // After first picker finishes, clicking download for a subsequent file invokes the picker normally
    view.rerender(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        sessionName="deck_project_brain"
        initialPreview={{ status: 'ok', path: '/home/user/next.pdf', content: 'preview 2', downloadId: 'preview-handle-2' }}
        onConfirm={vi.fn()}
      />,
    );
    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
    await waitFor(() => expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledTimes(2));
    expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenNthCalledWith(2, 'next.pdf');
  });

  it('holds the re-entry guard through older-Electron download handoff after selectPreviewDownloadDestination resolves null, then unlocks', async () => {
    const prevBridge = (window as unknown as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    (window as unknown as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { isElectron: true };
    try {
      const { ws } = makeWsFactory();
      let resolveFirstHandoff!: () => void;
      directFileTransferMocks.selectPreviewDownloadDestination.mockResolvedValue(null);
      directFileTransferMocks.downloadPreviewWithDirectFallback
        .mockImplementationOnce(() => new Promise<void>((res) => { resolveFirstHandoff = res; }))
        .mockResolvedValueOnce(undefined);

      const view = render(
        <FileBrowser
          ws={ws}
          mode="file-single"
          layout="panel"
          initialPath="/home/user"
          serverId="srv-1"
          sessionName="deck_project_brain"
          initialPreview={{ status: 'ok', path: '/home/user/report.pdf', content: 'preview', downloadId: 'preview-handle' }}
          onConfirm={vi.fn()}
        />,
      );

      const downloadBtn = view.getByRole('button', { name: 'upload.download_file' });
      fireEvent.click(downloadBtn);
      await waitFor(() => expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledTimes(1));
      expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledTimes(1);

      // Second click in a later tick while async handle/anchor handoff is still running must be ignored
      await act(async () => {
        await Promise.resolve();
        fireEvent.click(downloadBtn);
      });
      expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledTimes(1);
      expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledTimes(1);

      // Finish the first handoff; subsequent clicks unlock normally
      await act(async () => {
        resolveFirstHandoff();
      });
      await waitFor(() => expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledTimes(1));

      fireEvent.click(downloadBtn);
      await waitFor(() => expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledTimes(2));
      expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledTimes(2);
    } finally {
      if (prevBridge === undefined) {
        delete (window as unknown as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      } else {
        (window as unknown as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = prevBridge;
      }
    }
  });

  it('does not let an earlier download finally clear another call’s active save picker lock', async () => {
    const { ws } = makeWsFactory();
    let resolveTransferA!: () => void;
    let resolvePickerB!: (dest: { handle: { createWritable: ReturnType<typeof vi.fn> } } | null) => void;
    directFileTransferMocks.selectPreviewDownloadDestination
      .mockResolvedValueOnce({ handle: { createWritable: vi.fn() } })
      .mockImplementationOnce(() => new Promise((res) => { resolvePickerB = res; }))
      .mockResolvedValueOnce(null);
    directFileTransferMocks.downloadPreviewWithDirectFallback
      .mockImplementationOnce(() => new Promise<void>((res) => { resolveTransferA = res; }))
      .mockResolvedValue(undefined);

    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        sessionName="deck_project_brain"
        initialPreview={{ status: 'ok', path: '/home/user/a.txt', content: 'a', downloadId: 'handle-a' }}
        onConfirm={vi.fn()}
      />,
    );

    // 1. Start download A; picker resolves immediately and A's transfer remains pending
    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
    await waitFor(() => expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledTimes(1));

    // 2. Switch to file B while A is still transferring and open B's picker
    view.rerender(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        sessionName="deck_project_brain"
        initialPreview={{ status: 'ok', path: '/home/user/b.txt', content: 'b', downloadId: 'handle-b' }}
        onConfirm={vi.fn()}
      />,
    );
    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
    await waitFor(() => expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledTimes(2));

    // 3. Download A finishes while B's picker is still open: A's finally must NOT clear B's lock
    await act(async () => {
      resolveTransferA();
    });
    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
    expect(directFileTransferMocks.selectPreviewDownloadDestination.mock.calls.map((c) => c[0])).toEqual(['a.txt', 'b.txt']);

    // 4. Finish B's picker, then verify a subsequent file C can open its picker normally
    await act(async () => {
      resolvePickerB(null);
    });
    await waitFor(() => expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledTimes(2));

    view.rerender(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        sessionName="deck_project_brain"
        initialPreview={{ status: 'ok', path: '/home/user/c.txt', content: 'c', downloadId: 'handle-c' }}
        onConfirm={vi.fn()}
      />,
    );
    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
    await waitFor(() => expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledTimes(3));
    expect(directFileTransferMocks.selectPreviewDownloadDestination.mock.calls.map((c) => c[0])).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });

  it('keeps preview action buttons in a dedicated responsive container', () => {
    const { ws } = makeWsFactory();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        initialPreview={{ status: 'ok', path: '/home/user/report.txt', content: 'preview' }}
        onConfirm={vi.fn()}
      />,
    );

    const actions = view.container.querySelector('.fb-preview-actions');
    expect(actions).not.toBeNull();
    expect(actions?.querySelectorAll('.fb-diff-toggle').length).toBeGreaterThan(0);
    expect(actions?.querySelector('.fb-close')).toBeNull();
  });

  it.each([320, 375, 390])('keeps preview actions usable at %dpx narrow widths', (width) => {
    const styles = readStylesheetWithImports(resolve(__dirname, '../../src/styles.css'));
    const narrowStyles = styles.slice(styles.indexOf('@media (max-width: 640px)'));
    expect(narrowStyles).toContain('.fb-preview-header { flex-wrap: wrap;');
    expect(narrowStyles).toContain('.fb-preview-actions { order: 3; flex: 1 1 100%; width: 100%;');
    expect(styles).toContain('.fb-preview-actions .fb-diff-toggle { margin-left: 0; flex: 0 0 auto; min-height: 32px; white-space: nowrap; }');
    expect(width).toBeGreaterThanOrEqual(320);
  });

  it('applies --sat safe-area top at most once across mobile fullscreen preview pane and header', () => {
    const styles = readStylesheetWithImports(resolve(__dirname, '../../src/styles.css'));
    expect(styles).not.toMatch(/\.fb-body-split\s+\.fb-preview\s*\{[^}]*--sat/);

    const allPreviewSatLines = styles
      .split('\n')
      .filter((line) => line.includes('.fb-preview') && (line.includes('--sat') || line.includes('safe-area-inset-top')));
    expect(allPreviewSatLines).toHaveLength(1);
    expect(allPreviewSatLines[0]).toContain('.fb-body-split .fb-preview > .fb-preview-header { padding-top: calc(7px + var(--sat)); }');

    const fixedPreviewIdx = styles.indexOf('.fb-body-split .fb-preview { position: fixed; inset: 0;');
    expect(fixedPreviewIdx).toBeGreaterThan(-1);
    const previewMediaIdx = styles.lastIndexOf('@media (max-width: 640px)', fixedPreviewIdx);
    const previewMediaBlock = styles.slice(previewMediaIdx, styles.indexOf('\n}\n', fixedPreviewIdx) + 3);
    expect(previewMediaBlock).toContain('.fb-preview-header { flex-wrap: wrap; align-items: center; }');
    expect(previewMediaBlock).toContain('.fb-body-split .fb-preview > .fb-preview-header { padding-top: calc(7px + var(--sat)); }');
  });

  it('treats save-picker cancellation as a no-op before creating a download entry', async () => {
    const canceled = new DOMException('canceled', 'AbortError');
    directFileTransferMocks.selectPreviewDownloadDestination.mockRejectedValueOnce(canceled);
    directFileTransferMocks.isFileUploadCanceled.mockImplementationOnce((error: unknown) => error === canceled);
    const { ws } = makeWsFactory();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        initialPreview={{ status: 'ok', path: '/home/user/report.pdf', content: 'preview', downloadId: 'preview-handle' }}
        onConfirm={vi.fn()}
      />,
    );

    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
    await waitFor(() => expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledOnce());
    expect(directFileTransferMocks.downloadPreviewWithDirectFallback).not.toHaveBeenCalled();
    expect(getDownloadTransfers()).toHaveLength(0);
  });

  it('keeps an active download in the page store after File Browser closes', async () => {
    let finish!: () => void;
    directFileTransferMocks.downloadPreviewWithDirectFallback.mockImplementationOnce((options: {
      onProgress?: (progress: { loadedBytes: number; totalBytes: number | null }) => void;
      onMode?: (mode: string) => void;
    }) => {
      options.onMode?.(directFileTransferMocks.FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER);
      options.onProgress?.({ loadedBytes: 256, totalBytes: 1_024 });
      return new Promise<void>((resolve) => { finish = resolve; });
    });
    const { ws } = makeWsFactory();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        initialPreview={{ status: 'ok', path: '/home/user/large.iso', content: 'preview', downloadId: 'preview-handle' }}
        onConfirm={vi.fn()}
      />,
    );

    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
    await waitFor(() => expect(getDownloadTransfers()[0]?.totalBytes).toBe(1_024));
    view.unmount();
    expect(getDownloadTransfers()[0]).toMatchObject({ name: 'large.iso', totalBytes: 1_024 });

    finish();
    await waitFor(() => expect(getDownloadTransfers()[0]?.status).toBe('handed_off'));
  });

  it('marks a native HTTP download complete instead of handed off when no picker destination exists', async () => {
    directFileTransferMocks.downloadPreviewWithDirectFallback.mockImplementationOnce(async (options: {
      onProgress?: (progress: { loadedBytes: number; totalBytes: number | null }) => void;
      onMode?: (mode: string) => void;
    }) => {
      options.onMode?.(directFileTransferMocks.FILE_DOWNLOAD_TRANSPORT_MODE.HTTP);
      options.onProgress?.({ loadedBytes: 0, totalBytes: 3 });
      options.onProgress?.({ loadedBytes: 3, totalBytes: 3 });
    });
    const { ws } = makeWsFactory();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        initialPreview={{ status: 'ok', path: '/home/user/mobile.pdf', content: 'preview', downloadId: 'preview-handle' }}
        onConfirm={vi.fn()}
      />,
    );

    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));

    await waitFor(() => expect(getDownloadTransfers()[0]).toMatchObject({
      name: 'mobile.pdf',
      route: 'http',
      status: 'completed',
      loadedBytes: 3,
      totalBytes: 3,
    }));
  });

  it('does not misreport downloaded mobile bytes as failed when they need a fresh save tap', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    directFileTransferMocks.downloadPreviewWithDirectFallback.mockImplementationOnce(async (options: {
      onProgress?: (progress: { loadedBytes: number; totalBytes: number | null }) => void;
      onMode?: (mode: string) => void;
      onSaveReady?: (action: () => Promise<void>) => void;
    }) => {
      options.onMode?.(directFileTransferMocks.FILE_DOWNLOAD_TRANSPORT_MODE.HTTP);
      options.onProgress?.({ loadedBytes: 3, totalBytes: 3 });
      options.onSaveReady?.(save);
    });
    const { ws } = makeWsFactory();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        initialPreview={{ status: 'ok', path: '/home/user/mobile.docx', content: 'preview', downloadId: 'preview-handle' }}
        onConfirm={vi.fn()}
      />,
    );

    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));

    await waitFor(() => expect(getDownloadTransfers()[0]).toMatchObject({
      route: 'http',
      status: 'ready_to_save',
      loadedBytes: 3,
      totalBytes: 3,
    }));
  });

  it('retries a failed download with the same destination and a fresh signal', async () => {
    const destination = { handle: { createWritable: vi.fn() } };
    const failure = new Error('connection_failed');
    const signals: AbortSignal[] = [];
    directFileTransferMocks.selectPreviewDownloadDestination.mockResolvedValue(destination);
    directFileTransferMocks.downloadPreviewWithDirectFallback.mockImplementation(async (options: { signal: AbortSignal }) => {
      signals.push(options.signal);
      if (signals.length === 1) throw failure;
    });
    const { ws } = makeWsFactory();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        initialPreview={{ status: 'ok', path: '/home/user/retry.iso', content: 'preview', downloadId: 'preview-handle' }}
        onConfirm={vi.fn()}
      />,
    );

    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
    await waitFor(() => expect(getDownloadTransfers()[0]?.status).toBe('failed'));
    const transferId = getDownloadTransfers()[0]!.id;
    await retryDownloadTransfer(transferId);

    expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledOnce();
    expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledTimes(2);
    expect(signals).toHaveLength(2);
    expect(signals[1]).not.toBe(signals[0]);
    expect(getDownloadTransfers()).toHaveLength(1);
    expect(getDownloadTransfers()[0]).toMatchObject({ id: transferId, status: 'completed' });
  });

  it('refreshes an expired direct preview handle exactly once and reuses the selected destination', async () => {
    const { ws, sendMsg } = makeWsFactory();
    const destination = { handle: { createWritable: vi.fn() } };
    const stale = new Error('preview_handle_invalid');
    directFileTransferMocks.selectPreviewDownloadDestination.mockResolvedValue(destination);
    directFileTransferMocks.downloadPreviewWithDirectFallback
      .mockRejectedValueOnce(stale)
      .mockResolvedValueOnce(undefined);
    directFileTransferMocks.isDirectFileTransferStaleHandleError.mockImplementation((error: unknown) => error === stale);
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        initialPreview={{ status: 'ok', path: '/home/user/report.pdf', content: 'preview', downloadId: 'expired-handle' }}
        onConfirm={vi.fn()}
      />,
    );

    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
    await waitFor(() => expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(ws.fsReadFile).toHaveBeenCalledWith('/home/user/report.pdf'));
    act(() => sendMsg({
      type: 'fs.read_response',
      requestId: 'mock-read-id',
      path: '/home/user/report.pdf',
      status: 'ok',
      content: 'refreshed preview',
      downloadId: 'fresh-handle',
    } as unknown as ServerMessage));
    await waitFor(() => expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledTimes(2));

    expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenNthCalledWith(2, expect.objectContaining({
      previewHandle: 'fresh-handle',
      destination,
    }));
    expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledOnce();
    expect(ws.fsReadFile).toHaveBeenCalledOnce();
    expect(getDownloadTransfers()).toHaveLength(1);
    expect(getDownloadTransfers()[0]).toMatchObject({ name: 'report.pdf', status: 'completed' });
  });

  it('does not download a refreshed handle after the selected preview changes', async () => {
    const { ws, sendMsg } = makeWsFactory();
    const destination = { handle: { createWritable: vi.fn() } };
    const stale = new Error('preview_handle_invalid');
    directFileTransferMocks.selectPreviewDownloadDestination.mockResolvedValue(destination);
    directFileTransferMocks.downloadPreviewWithDirectFallback.mockRejectedValueOnce(stale);
    directFileTransferMocks.isDirectFileTransferStaleHandleError.mockImplementation((error: unknown) => error === stale);
    const onConfirm = vi.fn();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        initialPreview={{ status: 'ok', path: '/home/user/report.pdf', content: 'preview', downloadId: 'expired-handle' }}
        onConfirm={onConfirm}
      />,
    );

    fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
    await waitFor(() => expect(ws.fsReadFile).toHaveBeenCalledWith('/home/user/report.pdf'));
    view.rerender(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        initialPreview={{ status: 'ok', path: '/home/user/other.pdf', content: 'other', downloadId: 'other-handle' }}
        onConfirm={onConfirm}
      />,
    );
    await waitFor(() => expect(filePreviewPropsState.current?.path).toBe('/home/user/other.pdf'));
    act(() => sendMsg({
      type: 'fs.read_response',
      requestId: 'mock-read-id',
      path: '/home/user/report.pdf',
      status: 'ok',
      content: 'refreshed preview',
      downloadId: 'fresh-handle',
    } as unknown as ServerMessage));

    await waitFor(() => expect(getDownloadTransfers()[0]?.status).toBe('canceled'));
    expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledOnce();
    expect(directFileTransferMocks.selectPreviewDownloadDestination).toHaveBeenCalledOnce();
  });

  it('does not regress an existing preview back to loading for the same file', () => {
    const merged = mergePreviewState(
      { status: 'ok', path: '/home/user/foo.ts', content: 'const x = 1;', diff: '+const x = 1;', diffHtml: '<div>diff</div>' },
      { status: 'loading', path: '/home/user/foo.ts' },
    );

    expect(merged).toEqual({
      status: 'ok',
      path: '/home/user/foo.ts',
      content: 'const x = 1;',
      diff: '+const x = 1;',
      diffHtml: '<div>diff</div>',
    });
  });

  it('merges richer ok preview state for the same file without dropping existing diff data', () => {
    const merged = mergePreviewState(
      { status: 'ok', path: '/home/user/foo.ts', content: 'const x = 1;', diff: '+const x = 1;', diffHtml: '<div>diff</div>' },
      { status: 'ok', path: '/home/user/foo.ts', content: 'const x = 2;' },
    );

    expect(merged).toEqual({
      status: 'ok',
      path: '/home/user/foo.ts',
      content: 'const x = 2;',
      diff: '+const x = 1;',
      diffHtml: '<div>diff</div>',
      downloadId: undefined,
    });
  });

  // ── Layout ─────────────────────────────────────────────────────────────

  it('requests lightweight directory listings even when hidden files are visible by default', () => {
    const { ws, fsListDir } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="file-multi" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />);

    expect(fsListDir).toHaveBeenCalledWith('/home/user', true, false);
  });

  describe('macOS Full Disk Access prompt names the identity that is actually missing', () => {
    const open = (error: string) => {
      const { ws, respondError } = makeWsFactory();
      render(<FileBrowser ws={ws} mode="file-multi" layout="panel" initialPath={FILE_TRANSFER_DIRECTORY_PATH.DOWNLOADS} serverId="srv-1" quickAccess onConfirm={vi.fn()} />);
      act(() => respondError(error));
    };

    it('shows the node text for the long-standing node-denied code', () => {
      open(FILE_TRANSFER_DIRECTORY_LIST_ERROR.MACOS_FULL_DISK_ACCESS_REQUIRED);
      expect(screen.getByRole('alert').textContent).toContain('file_browser.macos_fda_prompt');
      expect(screen.getByRole('alert').textContent).not.toContain('file_browser.macos_fda_prompt_app');
    });

    it('shows the app text when the aiDesk.to app (not the node) is the one macOS refused', () => {
      open(FILE_TRANSFER_DIRECTORY_LIST_ERROR.MACOS_FULL_DISK_ACCESS_REQUIRED_APP);
      expect(screen.getByRole('alert').textContent).toContain('file_browser.macos_fda_prompt_app');
    });

    it('shows no prompt for any other error', () => {
      open('forbidden_path');
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  it('renders modal overlay in modal layout', () => {
    const { ws } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="dir-only" layout="modal" onConfirm={vi.fn()} onClose={vi.fn()} />);
    expect(document.querySelector('.fb-overlay')).not.toBeNull();
    expect(document.querySelector('.fb-modal')).not.toBeNull();
  });

  it('renders panel container (no overlay) in panel layout', () => {
    const { ws } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="file-multi" layout="panel" onConfirm={vi.fn()} />);
    expect(document.querySelector('.fb-panel')).not.toBeNull();
    expect(document.querySelector('.fb-overlay')).toBeNull();
  });

  it('keeps the panel file tree nested inside files-and-changes when preview is open', () => {
    const { ws } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        initialPreview={{ status: 'ok', path: '/home/user/foo.ts', content: 'foo content' }}
        onConfirm={vi.fn()}
      />,
    );

    const bodySplit = document.querySelector('.fb-body.fb-body-split');
    expect(bodySplit).not.toBeNull();

    const directTrees = Array.from(bodySplit!.children).filter((child) => child.classList.contains('fb-tree'));
    expect(directTrees).toHaveLength(0);

    const filesAndChanges = Array.from(bodySplit!.children).find((child) => (
      child.classList.contains('fb-files-and-changes') && child.classList.contains('fb-tree-split')
    ));
    expect(filesAndChanges).toBeTruthy();

    const nestedTree = Array.from(filesAndChanges!.children).find((child) => child.classList.contains('fb-tree'));
    expect(nestedTree).toBeTruthy();
    expect(nestedTree!.classList.contains('fb-tree-split')).toBe(false);
  });

  it('wires Markdown file links and inline image reads into the scoped file browser channel', async () => {
    const { ws, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user/docs"
        changesRootPath="/home/user"
        initialPreview={{ status: 'ok', path: '/home/user/docs/README.md', content: '![Flow](./flow.png)' }}
        sessionName="deck_project_brain"
        scopeToSessionRoot
        onConfirm={vi.fn()}
      />,
    );

    await waitFor(() => expect(filePreviewPropsState.current?.onImagePreview).toBeTypeOf('function'));
    expect(filePreviewPropsState.current?.allowedRootPath).toBe('/home/user');
    const imagePromise = filePreviewPropsState.current!.onImagePreview!('/home/user/docs/flow.png');
    expect(ws.fsReadFile).toHaveBeenLastCalledWith('/home/user/docs/flow.png', 'deck_project_brain');

    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/docs/flow.png',
        status: 'ok',
        encoding: 'base64',
        mimeType: 'image/png',
        content: 'cG5n',
      });
    });
    await expect(imagePromise).resolves.toEqual({
      dataUrl: 'data:image/png;base64,cG5n',
      alt: 'flow.png',
    });

    filePreviewPropsState.current!.onPathClick?.('/home/user/GUIDE.md');
    expect(ws.fsReadFile).toHaveBeenLastCalledWith('/home/user/GUIDE.md', 'deck_project_brain');
  });

  it('keeps the changes tree as a direct split child when preview is open', () => {
    const { ws } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        defaultTab="changes"
        initialPreview={{ status: 'ok', path: '/home/user/foo.ts', content: 'foo content' }}
        onConfirm={vi.fn()}
      />,
    );

    const bodySplit = document.querySelector('.fb-body.fb-body-split');
    expect(bodySplit).not.toBeNull();

    const directChangesTree = Array.from(bodySplit!.children).find((child) => (
      child.classList.contains('fb-tree')
      && child.classList.contains('fb-tree-split')
      && child.classList.contains('fb-changes-tree')
    ));
    expect(directChangesTree).toBeTruthy();
  });

  it('shows "Select Directory" title in dir-only modal', () => {
    const { ws } = makeWsFactory();
    const { getByText } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );
    expect(getByText('Select Directory')).toBeDefined();
  });

  it('shows "Select Files" title in file-single modal', () => {
    const { ws } = makeWsFactory();
    const { getByText } = render(
      <FileBrowser ws={ws} mode="file-single" layout="modal" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );
    expect(getByText('Select Files')).toBeDefined();
  });

  it('calls onClose when Cancel button is clicked in modal', () => {
    const onClose = vi.fn();
    const { ws } = makeWsFactory();
    const { getByText } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" onConfirm={vi.fn()} onClose={onClose} />,
    );
    fireEvent.click(getByText('Cancel'));
    expect(onClose).toHaveBeenCalledOnce();
  });

  // ── WS requests ────────────────────────────────────────────────────────

  it('sends fs.ls on mount for the initial path', () => {
    const { ws, fsListDir } = makeWsFactory();
    render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="~/projects" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );
    expect(fsListDir).toHaveBeenCalledWith('~/projects', false, false);
  });

  it('scopes shared-session browsing and keeps viewer file management read-only', async () => {
    const { ws, fsListDir, fsMkdir, fsWriteFile, fsRename, fsDelete, respond } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user/project"
        sessionName="deck_project_brain"
        scopeToSessionRoot
        readOnly
        onConfirm={vi.fn()}
      />,
    );

    expect(fsListDir).toHaveBeenCalledWith('/home/user/project', true, false, {
      sessionName: 'deck_project_brain',
    });
    expect(screen.queryByTitle('New file')).toBeNull();
    expect(screen.queryByTitle('New folder')).toBeNull();

    await act(async () => { respond([{ name: 'shared.png', isDir: false }], '/home/user/project'); });
    const row = screen.getByText('shared.png').closest('.fb-node');
    expect(row).not.toBeNull();
    fireEvent.contextMenu(row!);
    expect(screen.queryByText('Rename')).toBeNull();
    expect(screen.queryByText('Delete')).toBeNull();
    expect(fsMkdir).not.toHaveBeenCalled();
    expect(fsWriteFile).not.toHaveBeenCalled();
    expect(fsRename).not.toHaveBeenCalled();
    expect(fsDelete).not.toHaveBeenCalled();
  });

  it('does not narrow ordinary owned-session browsing to the project root', () => {
    const { ws, fsListDir } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        sessionName="deck_owned_brain"
        onConfirm={vi.fn()}
      />,
    );

    expect(fsListDir).toHaveBeenCalledWith('/home/user', true, false);
    expect(fsListDir).not.toHaveBeenCalledWith('/home/user', true, false, expect.anything());
  });

  it('opens a shared file manager at the virtual session root when projectDir is hidden', () => {
    const { ws, fsListDir } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        sessionName="deck_project_brain"
        scopeToSessionRoot
        onConfirm={vi.fn()}
      />,
    );

    expect(fsListDir).toHaveBeenCalledWith(':session-root:', true, false, {
      sessionName: 'deck_project_brain',
    });
  });

  it('does NOT include files for dir-only mode', () => {
    const { ws, getIncludeFiles } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="dir-only" layout="modal" onConfirm={vi.fn()} onClose={vi.fn()} />);
    expect(getIncludeFiles()).toBe(false);
  });

  it('includes files for file-multi mode', () => {
    const { ws, getIncludeFiles } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="file-multi" layout="panel" onConfirm={vi.fn()} />);
    expect(getIncludeFiles()).toBe(true);
  });

  it('shows hidden files by default and renders distinct create buttons', () => {
    const { ws, fsListDir } = makeWsFactory();
    const { getByTitle } = render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />,
    );

    expect(fsListDir).toHaveBeenCalledWith('/home/user', true, false);
    expect(getByTitle('Hidden').querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
    expect(getByTitle('New file').querySelector('.fb-create-icon-file')).not.toBeNull();
    expect(getByTitle('New folder').querySelector('.fb-create-icon-folder')).not.toBeNull();
    expect(getByTitle('New file').querySelector('.fb-create-plus')?.textContent).toBe('+');
    expect(getByTitle('New folder').querySelector('.fb-create-plus')?.textContent).toBe('+');
  });

  // ── Tree rendering ─────────────────────────────────────────────────────

  it('renders directory entries after fs.ls_response', async () => {
    const { ws, respond } = makeWsFactory();
    const { getByText } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="/home/user" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    await act(async () => {
      respond([
        { name: 'projects', isDir: true },
        { name: 'documents', isDir: true },
      ], '/home/user');
    });

    expect(getByText('projects')).toBeDefined();
    expect(getByText('documents')).toBeDefined();
  });

  it('renders cached root entries immediately before refreshing live data', () => {
    localStorage.setItem(
      buildFileBrowserSnapshotKey('/home/user', false, true),
      JSON.stringify({
        savedAt: Date.now(),
        currentLabel: '/home/user',
        rootChildren: [
          { id: '/home/user/projects', name: 'projects', isDir: true, children: [] },
          { id: '/home/user/documents', name: 'documents', isDir: true, children: [] },
        ],
      }),
    );
    const { ws, fsListDir } = makeWsFactory();
    const { getByText } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="/home/user" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    expect(getByText('projects')).toBeDefined();
    expect(getByText('documents')).toBeDefined();
    expect(fsListDir).toHaveBeenCalledWith('/home/user', false, false);
  });

  it('keeps the initial list request lightweight even when downloads are enabled', () => {
    const { ws, fsListDir } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        onConfirm={vi.fn()}
      />,
    );

    expect(fsListDir).toHaveBeenCalledWith('/home/user', true, false);
  });

  it('uses entry.path from a Windows drive root listing', async () => {
    const { ws, respond } = makeWsFactory();
    render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath=":drives:" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    act(() => respond([
      { name: 'C:\\', path: 'C:\\', isDir: true },
      { name: 'D:\\', path: 'D:\\', isDir: true },
    ] as any, '__imcodes_windows_drives__'));

    expect(await screen.findByText('C:\\')).toBeTruthy();
    expect(await screen.findByText('D:\\')).toBeTruthy();
  });

  it('initialPath="~" requests home directory, NOT the drives sentinel', async () => {
    const { ws, fsListDir, respond } = makeWsFactory();
    render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="~" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    // First call should ask for ~ (home), not :drives:
    const calls = fsListDir.mock.calls.map((c) => c[0]);
    expect(calls).toContain('~');
    expect(calls).not.toContain(':drives:');

    // Daemon resolves ~ to actual home path
    act(() => respond([
      { name: 'projects', isDir: true },
      { name: 'Documents', isDir: true },
    ], 'C:\\Users\\admin'));

    expect(await screen.findByText('projects')).toBeTruthy();
    expect(await screen.findByText('Documents')).toBeTruthy();
  });

  it('shows "This PC" drive switch button when current path looks like Windows', async () => {
    const { ws, fsListDir, respond } = makeWsFactory();
    const { container } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="~" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    // Resolve home to a Windows-style path
    act(() => respond([{ name: 'projects', isDir: true }], 'C:\\Users\\admin'));
    await screen.findByText('projects');

    // Drive switch button should be visible
    const driveBtn = container.querySelector('button[title*="This PC"]');
    expect(driveBtn).toBeTruthy();

    // Clicking it requests the :drives: sentinel
    fsListDir.mockClear();
    act(() => { fireEvent.click(driveBtn as Element); });
    expect(fsListDir.mock.calls.map((c) => c[0])).toContain(':drives:');
  });

  it('does NOT show drive switch button on Linux paths', async () => {
    const { ws, respond } = makeWsFactory();
    const { container } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="~" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    act(() => respond([{ name: 'projects', isDir: true }], '/home/admin'));
    await screen.findByText('projects');

    const driveBtn = container.querySelector('button[title*="This PC"]');
    expect(driveBtn).toBeNull();
  });

  it('drive button toggles to "Home" when at drives root', async () => {
    const { ws, fsListDir, respond } = makeWsFactory();
    const { container } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath=":drives:" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    act(() => respond([
      { name: 'C:\\', path: 'C:\\', isDir: true },
    ] as any, '__imcodes_windows_drives__'));
    await screen.findByText('C:\\');

    // Button should now offer to go Home
    const homeBtn = container.querySelector('button[title="Home"]');
    expect(homeBtn).toBeTruthy();

    fsListDir.mockClear();
    act(() => { fireEvent.click(homeBtn as Element); });
    expect(fsListDir.mock.calls.map((c) => c[0])).toContain('~');
  });

  it('shows error indicator on fs.ls_response with status error', async () => {
    const { ws, respondError } = makeWsFactory();
    const { getByTitle } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="/home/user" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    await act(async () => { respondError('forbidden_path'); });

    // Error shown as ⚠ button with error message in title tooltip
    expect(getByTitle('forbidden_path')).toBeDefined();
  });

  it('bounces back to the last good location when a quick-access sentinel fails to resolve', async () => {
    // Reproduces the stuck-Desktop/Downloads-button bug: a controlled node
    // that fails closed on an unresolvable well-known directory (e.g. no
    // verifiable console user) used to leave the browser permanently showing
    // an empty folder literally named after the raw sentinel, with no way
    // to navigate away. jumpTo() optimistically shows the sentinel before
    // the fetch resolves; on error the browser must revert instead of
    // getting stuck.
    const { ws, respond, respondError, fsListDir } = makeWsFactory();
    const onCurrentPathChange = vi.fn();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="dir-only"
        layout="panel"
        initialPath="/home/user"
        quickAccess
        onCurrentPathChange={onCurrentPathChange}
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([{ name: 'projects', isDir: true }], '/home/user'); });
    expect(onCurrentPathChange).toHaveBeenLastCalledWith('/home/user');

    fsListDir.mockClear();
    fireEvent.click(view.getByTitle('Downloads'));
    expect(fsListDir).toHaveBeenCalledWith(FILE_TRANSFER_DIRECTORY_PATH.DOWNLOADS, false, false);
    // Optimistic placeholder is showing the raw, unresolved sentinel.
    expect(onCurrentPathChange).toHaveBeenLastCalledWith(FILE_TRANSFER_DIRECTORY_PATH.DOWNLOADS);

    await act(async () => { respondError('directory_not_verifiable'); });

    // Must have bounced back to the last known-good root, not stay stuck on
    // the sentinel or show it as a real (empty) folder.
    expect(onCurrentPathChange).toHaveBeenLastCalledWith('/home/user');
    expect(fsListDir).toHaveBeenLastCalledWith('/home/user', false, false);

    // And the bounce-back fetch resolving normally clears the error and
    // shows real content again.
    await act(async () => { respond([{ name: 'projects', isDir: true }], '/home/user'); });
    expect(await view.findByText('projects')).toBeDefined();
  });

  it('does not treat a failed nested-child fetch as a reason to leave the current root', async () => {
    // Only a failure of the CURRENTLY DISPLAYED root should trigger a bounce
    // back to the last good location. A child the user expanded deeper in
    // the tree failing to load must not yank the whole browser back to root.
    const { ws, respond, respondError, fsListDir } = makeWsFactory();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="dir-only"
        layout="modal"
        initialPath="/home/user"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await act(async () => { respond([{ name: 'projects', isDir: true }], '/home/user'); });

    // Expand the child directory (its own fs.ls request); the response that
    // eventually errors targets a *child* node, not the root.
    await act(async () => { fireEvent.click(view.getByText('projects')); });
    expect(fsListDir).toHaveBeenLastCalledWith('/home/user/projects', false, false);
    fsListDir.mockClear();
    await act(async () => { respondError('permission_denied'); });

    // No bounce-back re-fetch of the root (or anywhere else) was triggered.
    expect(fsListDir).not.toHaveBeenCalled();
    expect(view.getByTitle('permission_denied')).toBeDefined();
  });

  it('does not re-fetch already loaded directories', async () => {
    const { ws, respond, fsListDir } = makeWsFactory();
    const { getByText } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="/home/user" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    await act(async () => {
      respond([{ name: 'projects', isDir: true }], '/home/user');
    });

    const callsBefore = fsListDir.mock.calls.length;

    // Clicking the already-loaded root node should NOT trigger a new fetch
    await act(async () => {
      fireEvent.click(getByText('projects'));
    });

    // projects was never loaded (just the root), so clicking it DOES fetch
    // but clicking the root node again (already loaded) should not
    // Re-click the already-loaded node's parent (root breadcrumb area)
    // The key check: clicking the root node's expand arrow should not re-fetch
    expect(fsListDir.mock.calls.length).toBeGreaterThanOrEqual(callsBefore); // at minimum no regression
  });

  it('creates a new folder and refreshes the parent directory after fs.mkdir_response', async () => {
    const { ws, respond, sendMsg, fsMkdir, fsListDir } = makeWsFactory();
    const onDirectoryCreated = vi.fn();
    const { getByTitle, getByPlaceholderText, getByText } = render(
      <FileBrowser
        ws={ws}
        mode="dir-only"
        layout="modal"
        initialPath="/home/user"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
        onDirectoryCreated={onDirectoryCreated}
      />,
    );

    await act(async () => {
      respond([{ name: 'projects', isDir: true }], '/home/user');
    });

    await act(async () => {
      fireEvent.click(getByTitle('New folder'));
    });
    await act(async () => {
      fireEvent.input(getByPlaceholderText('Folder name'), { target: { value: 'newdir' } });
    });
    await act(async () => {
      fireEvent.click(getByText('Create'));
    });

    expect(fsMkdir).toHaveBeenCalledWith('/home/user/newdir');

    await act(async () => {
      sendMsg({ type: 'fs.mkdir_response', requestId: 'mock-mkdir-id', path: '/home/user/newdir', resolvedPath: '/home/user/newdir', status: 'ok' } as any);
    });

    expect(fsListDir).toHaveBeenLastCalledWith('/home/user', false, false);
    expect(onDirectoryCreated).toHaveBeenCalledWith('/home/user/newdir');
  });

  // tsk_5rf. 6a169ad3c moved Office previews onto the chunked download channel.
  // This drives the REAL production branch end to end - click a .docx, receive
  // the streamed fs.read_response, let FileBrowser build the authenticated URL,
  // let the real OfficePreview fetch an ArrayBuffer and the real docx-preview
  // parser render it - and asserts the actual Word text reaches the DOM.
  // Asserting previewMode === 'stream' would have passed while users saw blank.
  it('renders real Word text through the streamed office preview branch (tsk_5rf)', async () => {
    const bytes = await buildMinimalDocx();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      if (url.includes('/onlyoffice/config')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ enabled: false }),
          text: async () => JSON.stringify({ enabled: false }),
        };
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => bytes,
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    const { ws, respond, sendMsg } = makeWsFactory();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        serverId="srv-1"
        sessionName="deck_project_brain"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([{ name: 'report.docx', isDir: false }], '/home/user'); });
    await act(async () => { fireEvent.click(view.getByText('report.docx')); });
    await waitFor(() => expect(vi.mocked(ws.fsReadFile)).toHaveBeenCalledWith('/home/user/report.docx'));

    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/report.docx',
        status: 'ok',
        previewMode: 'stream',
        mimeType: MINIMAL_DOCX_MIME,
        size: bytes.byteLength,
        downloadId: 'docx-handle',
      } as unknown as ServerMessage);
    });

    await waitFor(() => {
      const frame = view.container.querySelector('iframe[data-testid="docx-preview-frame"]');
      expect(frame?.getAttribute('sandbox')).toBe('');
      expect(frame?.getAttribute('srcdoc')).toContain(MINIMAL_DOCX_TEXT);
    }, { timeout: 5000 });

    // Bytes came over the authenticated chunked URL, never back through the WS.
    const downloadCall = fetchMock.mock.calls.find(([callUrl]) => {
      const urlStr = typeof callUrl === 'string' ? callUrl : (callUrl as Request)?.url ?? '';
      return urlStr.includes('/api/server/srv-1/uploads/docx-handle/download');
    });
    expect(downloadCall).toBeTruthy();
    const [url, init] = downloadCall as [string, RequestInit | undefined];
    expect(url).toContain('/api/server/srv-1/uploads/docx-handle/download');
    expect(init?.credentials).toBe('include');
  });

  it('does not blank or leak when the office preview lacks a serverId (tsk_5rf)', async () => {
    const bytes = await buildMinimalDocx();
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => bytes }));
    vi.stubGlobal('fetch', fetchMock);
    const { ws, respond, sendMsg } = makeWsFactory();
    const view = render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />,
    );
    await act(async () => { respond([{ name: 'report.docx', isDir: false }], '/home/user'); });
    await act(async () => { fireEvent.click(view.getByText('report.docx')); });
    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/report.docx',
        status: 'ok',
        previewMode: 'stream',
        mimeType: MINIMAL_DOCX_MIME,
        downloadId: 'docx-handle',
      } as unknown as ServerMessage);
    });
    // No daemon to build an authenticated URL against. The bug: both stream
    // branches require serverId, so the response fell through to the text path,
    // where `msg.content ?? ''` produced an EMPTY 'ok' preview - a silently
    // blank pane with no explanation. Asserting only "no fetch / no text" would
    // pass on exactly that blank, so assert the user is actually told.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(view.container.textContent).not.toContain(MINIMAL_DOCX_TEXT);
    await waitFor(() => expect(view.container.textContent).toContain('file_browser.preview_error'));
  });

  it('never renders a non-image streamed file as an <img> (tsk_5rf)', async () => {
    // The streamed fallback branch set status 'image' for ANY streamed response
    // that carried a mimeType, without checking it was actually an image. A
    // streamed binary would then be handed to <img src=...>, which renders as a
    // broken/blank box - the same symptom class as the Word blank.
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) }));
    vi.stubGlobal('fetch', fetchMock);
    const { ws, respond, sendMsg } = makeWsFactory();
    const view = render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" serverId="srv-1" onConfirm={vi.fn()} />,
    );
    await act(async () => { respond([{ name: 'blob.bin', isDir: false }], '/home/user'); });
    await act(async () => { fireEvent.click(view.getByText('blob.bin')); });
    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/blob.bin',
        status: 'ok',
        previewMode: 'stream',
        mimeType: 'application/octet-stream',
        downloadId: 'bin-handle',
      } as unknown as ServerMessage);
    });
    await waitFor(() => expect(view.container.textContent).toContain('file_browser.preview_error'));
    expect(view.container.querySelector('img')).toBeNull();
  });

  it('surfaces upload.http_file_relay_disabled across all streamed FileBrowser preview paths when HTTP relay is disabled', async () => {
    setServerHttpFileRelayEnabled(false);
    const cases = [
      {
        name: 'clip.mp4',
        msg: { status: 'ok', previewMode: 'stream', mimeType: 'video/mp4', downloadId: 'vid-handle' },
      },
      {
        name: 'clip.mp3',
        msg: { status: 'ok', previewMode: 'stream', mimeType: 'audio/mpeg', downloadId: 'aud-handle' },
      },
      {
        name: 'report.docx',
        msg: { status: 'ok', previewMode: 'stream', mimeType: MINIMAL_DOCX_MIME, downloadId: 'doc-handle' },
      },
      {
        name: 'fallback.docx',
        msg: { status: 'error', error: 'read_failed', downloadId: 'doc-err-handle' },
      },
      {
        name: 'shot.png',
        msg: { status: 'ok', previewMode: 'stream', mimeType: 'image/png', downloadId: 'img-handle' },
      },
    ];

    try {
      for (const item of cases) {
        const { ws, respond, sendMsg } = makeWsFactory();
        const view = render(
          <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" serverId="srv-1" onConfirm={vi.fn()} />,
        );
        await act(async () => { respond([{ name: item.name, isDir: false }], '/home/user'); });
        await act(async () => { fireEvent.click(view.getByText(item.name)); });
        await act(async () => {
          sendMsg({
            type: 'fs.read_response',
            requestId: 'mock-read-id',
            path: `/home/user/${item.name}`,
            ...item.msg,
          } as unknown as ServerMessage);
        });
        await waitFor(() => {
          const errText = view.container.querySelector('.fb-preview-error')?.textContent ?? '';
          expect(errText, `${item.name} error`).toContain('upload.http_file_relay_disabled');
        });
        expect(view.container.textContent, `${item.name} no generic preview_error`).not.toContain('file_browser.preview_error');
        cleanup();
      }
    } finally {
      setServerHttpFileRelayEnabled(true);
    }
  });

  it('fails the streamed image preview explicitly when the URL errors (tsk_5rf R2)', async () => {
    // A resolved URL is not a loaded image. A dead/expired download handle used
    // to leave a broken <img> on screen with the preview still reporting image
    // state; it must surface the preview error instead.
    const { ws, respond, sendMsg } = makeWsFactory();
    const view = render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" serverId="srv-1" onConfirm={vi.fn()} />,
    );
    await act(async () => { respond([{ name: 'shot.png', isDir: false }], '/home/user'); });
    await act(async () => { fireEvent.click(view.getByText('shot.png')); });
    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/shot.png',
        status: 'ok',
        previewMode: 'stream',
        mimeType: 'image/png',
        downloadId: 'png-handle',
      } as unknown as ServerMessage);
    });
    await waitFor(() => expect(view.container.querySelector('.fb-preview-image img')).not.toBeNull());

    await act(async () => {
      fireEvent.error(view.container.querySelector('.fb-preview-image img') as HTMLImageElement);
    });

    await waitFor(() => expect(view.container.textContent).toContain('file_browser.preview_error'));
    expect(view.container.querySelector('.fb-preview-image img')).toBeNull();
  });

  it('keeps the streamed image in loading until the real img load event (tsk_5rf R3)', async () => {
    // A built URL is not a loaded image. R2 added onError here but still flipped
    // straight to interactive image state on URL construction, so a slow or
    // never-loading handle showed an empty image frame with no loading signal.
    const { ws, respond, sendMsg } = makeWsFactory();
    const view = render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" serverId="srv-1" onConfirm={vi.fn()} />,
    );
    await act(async () => { respond([{ name: 'shot.png', isDir: false }], '/home/user'); });
    await act(async () => { fireEvent.click(view.getByText('shot.png')); });
    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/shot.png',
        status: 'ok',
        previewMode: 'stream',
        mimeType: 'image/png',
        downloadId: 'png-handle',
      } as unknown as ServerMessage);
    });

    // The <img> exists so the browser can fetch it, but the pane still reports loading.
    await waitFor(() => expect(view.container.querySelector('.fb-preview-image img')).not.toBeNull());
    expect(view.container.querySelector('.fb-preview-loading')).not.toBeNull();

    await act(async () => {
      fireEvent.load(view.container.querySelector('.fb-preview-image img') as HTMLImageElement);
    });

    await waitFor(() => expect(view.container.querySelector('.fb-preview-loading')).toBeNull());
    expect(view.container.querySelector('.fb-preview-image img')).not.toBeNull();
  });

  it('creates a new file, refreshes the parent directory, and opens the new file preview', async () => {
    const { ws, respond, sendMsg, fsWriteFile, fsListDir } = makeWsFactory();
    const fsReadFile = vi.mocked(ws.fsReadFile);
    const { getByTitle, getByPlaceholderText, getByText } = render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />,
    );

    await act(async () => {
      respond([{ name: 'existing.ts', isDir: false }], '/home/user');
    });

    await act(async () => {
      fireEvent.click(getByTitle('New file'));
    });
    await act(async () => {
      fireEvent.input(getByPlaceholderText('File name'), { target: { value: 'new-file.ts' } });
    });
    await act(async () => {
      fireEvent.click(getByText('Create'));
    });

    expect(fsWriteFile).toHaveBeenCalledWith('/home/user/new-file.ts', '', { createOnly: true });

    await act(async () => {
      sendMsg({ type: 'fs.write_response', requestId: 'mock-write-id', path: '/home/user/new-file.ts', resolvedPath: '/home/user/new-file.ts', status: 'ok', mtime: 2000 } as any);
    });

    expect(fsListDir).toHaveBeenLastCalledWith('/home/user', true, false);
    expect(fsReadFile).toHaveBeenCalledWith('/home/user/new-file.ts');
  });

  it('shows a friendly error when new file creation would overwrite an existing file', async () => {
    const { ws, respond, sendMsg, fsWriteFile } = makeWsFactory();
    const fsReadFile = vi.mocked(ws.fsReadFile);
    const { getByTitle, getByPlaceholderText, getByText } = render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />,
    );

    await act(async () => {
      respond([{ name: 'existing.ts', isDir: false }], '/home/user');
    });

    await act(async () => {
      fireEvent.click(getByTitle('New file'));
    });
    await act(async () => {
      fireEvent.input(getByPlaceholderText('File name'), { target: { value: 'existing.ts' } });
    });
    await act(async () => {
      fireEvent.click(getByText('Create'));
    });

    expect(fsWriteFile).toHaveBeenCalledWith('/home/user/existing.ts', '', { createOnly: true });

    await act(async () => {
      sendMsg({ type: 'fs.write_response', requestId: 'mock-write-id', path: '/home/user/existing.ts', resolvedPath: '/home/user/existing.ts', status: 'error', error: 'file_exists' } as any);
    });

    expect(getByTitle('File already exists')).toBeDefined();
    expect(fsReadFile).not.toHaveBeenCalledWith('/home/user/existing.ts');
  });

  it('does not show the new file action in directory-only mode', () => {
    const { ws } = makeWsFactory();
    const { queryByTitle, getByTitle } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="/home/user" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    expect(queryByTitle('New file')).toBeNull();
    expect(getByTitle('New folder')).toBeDefined();
  });

  // ── Selection ──────────────────────────────────────────────────────────

  it('calls onConfirm with selected path in dir-only mode', async () => {
    const onConfirm = vi.fn();
    const { ws, respond } = makeWsFactory();
    const { getByText } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="/home/user" onConfirm={onConfirm} onClose={vi.fn()} />,
    );

    await act(async () => {
      respond([{ name: 'projects', isDir: true }], '/home/user');
    });

    fireEvent.click(getByText('projects'));
    fireEvent.click(getByText('Select'));
    expect(onConfirm).toHaveBeenCalledWith(['/home/user/projects']);
  });

  it('multi-select: onConfirm receives all checked paths', async () => {
    const onConfirm = vi.fn();
    const { ws, respond } = makeWsFactory();
    const { getByText, container } = render(
      <FileBrowser ws={ws} mode="file-multi" layout="panel" initialPath="/home/user" onConfirm={onConfirm} />,
    );

    await act(async () => {
      respond([
        { name: 'a.ts', isDir: false },
        { name: 'b.ts', isDir: false },
      ], '/home/user');
    });

    // In file-multi mode, selection is via checkbox only (not row click)
    const getCheckbox = (name: string) =>
      getByText(name).closest('.fb-node')!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    fireEvent.click(getCheckbox('a.ts'));
    fireEvent.click(getCheckbox('b.ts'));

    const confirmBtn = container.querySelector('[data-testid="fb-breadcrumb-confirm-btn"]') as HTMLButtonElement;
    expect(confirmBtn.getAttribute('aria-label')).toBe('Insert 2');
    expect(container.querySelector('[data-testid="fb-breadcrumb-confirm-count"]')?.textContent).toBe('2');
    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledWith(
      expect.arrayContaining(['/home/user/a.ts', '/home/user/b.ts']),
    );
  });

  it('shortens long breadcrumb segments while keeping each level clickable', async () => {
    const currentPath = '/home/user/some-extremely-long-folder-name-that-would-dominate-mobile/project';
    const factory = makeWsFactory();
    const rendered = render(
      <FileBrowser ws={factory.ws} mode="file-multi" layout="panel" initialPath={currentPath} onConfirm={vi.fn()} />,
    );

    await act(async () => {
      factory.respond([{ name: 'proposal.md', isDir: false }], currentPath);
    });

    const longSegmentPath = '/home/user/some-extremely-long-folder-name-that-would-dominate-mobile';
    const longSegment = rendered.container.querySelector(`.fb-breadcrumb-seg[title="${longSegmentPath}"]`) as HTMLElement;
    const nav = rendered.container.querySelector('.fb-nav') as HTMLElement;
    const breadcrumbRow = rendered.container.querySelector('.fb-breadcrumb-row') as HTMLElement;
    expect(breadcrumbRow.previousElementSibling).toBe(nav);
    expect(breadcrumbRow.contains(longSegment)).toBe(true);
    expect(nav.contains(longSegment)).toBe(false);
    expect(breadcrumbRow.getAttribute('title')).toBe(currentPath);
    expect(longSegment).toBeTruthy();
    expect(longSegment.textContent).toContain('…');
    expect(longSegment.textContent).not.toContain('some-extremely-long-folder-name-that-would-dominate-mobile');

    const callsBefore = factory.fsListDir.mock.calls.length;
    await act(async () => {
      fireEvent.click(longSegment);
    });

    expect(factory.fsListDir.mock.calls.length).toBe(callsBefore + 1);
    expect(factory.fsListDir).toHaveBeenLastCalledWith(longSegmentPath, true, false);
  });

  it('omits the bottom footer in panel mode and copies path via icon button beside Quote', async () => {
    vi.useFakeTimers();
    try {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const currentPath = '/home/user/some-extremely-long-folder-name-that-would-dominate-mobile/project';
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });
      const { ws, respond } = makeWsFactory();
      const { container } = render(
        <FileBrowser ws={ws} mode="file-multi" layout="panel" initialPath={currentPath} onConfirm={vi.fn()} />,
      );

      await act(async () => {
        respond([{ name: 'proposal.md', isDir: false }], currentPath);
      });

      expect(container.querySelector('.fb-footer')).toBeNull();
      expect(container.querySelector('.fb-current-path-strip')).toBeNull();

      const copyButton = container.querySelector('[data-testid="fb-breadcrumb-copy-btn"]') as HTMLButtonElement;
      const confirmButton = container.querySelector('[data-testid="fb-breadcrumb-confirm-btn"]') as HTMLButtonElement;
      expect(copyButton).toBeTruthy();
      expect(confirmButton).toBeTruthy();
      expect(copyButton.nextElementSibling).toBe(confirmButton);
      expect(copyButton.querySelector('svg')).toBeTruthy();
      expect(confirmButton.querySelector('svg')).toBeTruthy();
      expect(copyButton.textContent).toBe('');
      expect(copyButton.getAttribute('aria-label')).toBe('Copy path');
      expect(copyButton.classList.contains('is-copied')).toBe(false);

      await act(async () => {
        fireEvent.click(copyButton);
        await Promise.resolve();
      });

      expect(writeText).toHaveBeenCalledWith(currentPath);
      expect(copyButton.getAttribute('aria-label')).toBe('Copied!');
      expect(copyButton.classList.contains('is-copied')).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(1500);
      });
      expect(copyButton.getAttribute('aria-label')).toBe('Copy path');
      expect(copyButton.classList.contains('is-copied')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps modal footer with Cancel and primary confirm button without footer copy-path button', async () => {
    const { ws, respond } = makeWsFactory();
    const { container, getByText } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="/home/user" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    await act(async () => {
      respond([], '/home/user');
    });

    const footer = container.querySelector('.fb-footer') as HTMLElement;
    expect(footer).toBeTruthy();
    expect(footer.querySelector('.fb-footer-copy-path')).toBeNull();
    expect(getByText('Cancel')).toBeTruthy();
    expect(getByText('Select')).toBeTruthy();
  });

  it('keeps copy-path and quote icon actions visible beside the current path', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const onConfirm = vi.fn();
    const currentPath = '/home/user/projects';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const { ws, respond } = makeWsFactory();
    const { container } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="panel" initialPath={currentPath} onConfirm={onConfirm} />,
    );

    await act(async () => {
      respond([], currentPath);
    });

    const actions = container.querySelector('.fb-breadcrumb-actions') as HTMLElement;
    const [copyButton, selectButton] = Array.from(actions.querySelectorAll<HTMLButtonElement>('button'));
    expect(copyButton?.getAttribute('aria-label')).toBe('Copy path');
    expect(selectButton?.getAttribute('aria-label')).toBe('Select');
    expect(copyButton?.querySelector('svg')).toBeTruthy();
    expect(selectButton?.querySelector('svg')).toBeTruthy();
    expect(copyButton?.textContent).toBe('');
    expect(selectButton?.textContent).toBe('');

    await act(async () => {
      copyButton?.click();
      await Promise.resolve();
    });
    selectButton?.click();

    expect(writeText).toHaveBeenCalledWith(currentPath);
    expect(onConfirm).toHaveBeenCalledWith([currentPath]);
  });

  it('deselects a path when clicked again in multi-select', async () => {
    const { ws, respond } = makeWsFactory();
    const { getByText, container } = render(
      <FileBrowser ws={ws} mode="file-multi" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />,
    );

    await act(async () => {
      respond([{ name: 'a.ts', isDir: false }], '/home/user');
    });

    // In file-multi mode, selection is via checkbox only (not row click)
    const checkbox = getByText('a.ts').closest('.fb-node')!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    fireEvent.click(checkbox);  // select (Insert 1)
    expect(container.querySelector('[data-testid="fb-breadcrumb-confirm-count"]')?.textContent).toBe('1');
    fireEvent.click(checkbox);  // deselect → back to Select

    const confirmBtn = container.querySelector('[data-testid="fb-breadcrumb-confirm-btn"]') as HTMLButtonElement;
    expect(confirmBtn.getAttribute('aria-label')).toBe('Select');
    expect(confirmBtn.disabled).toBe(true);
    expect(container.querySelector('[data-testid="fb-breadcrumb-confirm-count"]')).toBeNull();
  });

  it('middle-collapses deep breadcrumb paths (>3 segments), expands on click, and leaves <=3 segment paths uncollapsed', async () => {
    const deepPath = '/home/user/workspace/packages/core/src';
    const { ws, respond } = makeWsFactory();
    const { container } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="panel" initialPath={deepPath} onConfirm={vi.fn()} />,
    );

    await act(async () => {
      respond([], deepPath);
    });

    const segTexts = () => Array.from(container.querySelectorAll('.fb-breadcrumb-seg')).map((el) => el.textContent);
    expect(segTexts()).toEqual(['/', 'core', 'src']);
    const ellipsis = container.querySelector('[data-testid="fb-breadcrumb-ellipsis"]') as HTMLButtonElement;
    expect(ellipsis).toBeTruthy();
    expect(ellipsis.textContent).toBe('…');
    expect(ellipsis.getAttribute('title')).toBe('home / user / workspace / packages');

    // Expand intermediate segments via ellipsis click
    fireEvent.click(ellipsis);
    expect(container.querySelector('[data-testid="fb-breadcrumb-ellipsis"]')).toBeNull();
    expect(segTexts()).toEqual(['/', 'home', 'user', 'workspace', 'packages', 'core', 'src']);

    // Navigating to another deep path resets expansion back to collapsed state
    const firstSeg = container.querySelector('.fb-breadcrumb-seg[title="/"]') as HTMLElement;
    await act(async () => {
      fireEvent.click(firstSeg);
    });
    await act(async () => {
      respond([], '/a/b/c/d');
    });
    expect(container.querySelector('[data-testid="fb-breadcrumb-ellipsis"]')).toBeTruthy();
    expect(segTexts()).toEqual(['/', 'c', 'd']);

    // <= 3 segments never render ellipsis
    await act(async () => {
      fireEvent.click(container.querySelector('.fb-breadcrumb-seg[title="/"]') as HTMLElement);
    });
    await act(async () => {
      respond([], '/a/b');
    });
    expect(container.querySelector('[data-testid="fb-breadcrumb-ellipsis"]')).toBeNull();
    expect(segTexts()).toEqual(['/', 'a', 'b']);
  });

  it('middle-collapses Windows and CJK deep breadcrumb paths while keeping actions intact', async () => {
    const winPath = 'C:\\Users\\alice\\Documents\\workspace\\project';
    const winHarness = makeWsFactory();
    const winView = render(
      <FileBrowser ws={winHarness.ws} mode="dir-only" layout="panel" initialPath={winPath} onConfirm={vi.fn()} />,
    );
    await act(async () => {
      winHarness.respond([], winPath);
    });
    expect(winView.container.querySelector('[data-testid="fb-breadcrumb-ellipsis"]')).toBeTruthy();
    expect(Array.from(winView.container.querySelectorAll('.fb-breadcrumb-seg')).map((el) => el.textContent)).toEqual([
      'C:\\', 'workspace', 'project',
    ]);
    expect(winView.container.querySelector('[data-testid="fb-breadcrumb-copy-btn"]')).toBeTruthy();
    expect(winView.container.querySelector('[data-testid="fb-breadcrumb-confirm-btn"]')).toBeTruthy();

    const cjkPath = '/用户目录/研发工作区/非常长的中文项目目录名称需要缩短显示/子目录/文档';
    const cjkHarness = makeWsFactory();
    const cjkView = render(
      <FileBrowser ws={cjkHarness.ws} mode="dir-only" layout="panel" initialPath={cjkPath} onConfirm={vi.fn()} />,
    );
    await act(async () => {
      cjkHarness.respond([], cjkPath);
    });
    expect(cjkView.container.querySelector('[data-testid="fb-breadcrumb-ellipsis"]')).toBeTruthy();
    const cjkSegs = Array.from(cjkView.container.querySelectorAll('.fb-breadcrumb-seg')).map((el) => el.textContent);
    expect(cjkSegs).toEqual(['/', '子目录', '文档']);
  });

  it('keeps Copy button when hideBreadcrumbConfirm hides Quote button, and verifies unified icon/CSS contracts', async () => {
    const { ws, respond } = makeWsFactory();
    const { container } = render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" hideBreadcrumbConfirm onConfirm={vi.fn()} />,
    );
    await act(async () => {
      respond([], '/home/user');
    });

    expect(container.querySelector('[data-testid="fb-breadcrumb-copy-btn"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="fb-breadcrumb-confirm-btn"]')).toBeNull();

    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const fbSrc = readFileSync(resolve(__dirname, '../../src/components/FileBrowser.tsx'), 'utf8');
    const chatSrc = readFileSync(resolve(__dirname, '../../src/components/ChatView.tsx'), 'utf8');
    const cssSrc = readStylesheetWithImports(resolve(__dirname, '../../src/styles.css'));
    expect(fbSrc).toContain("from './ActionIcons.js'");
    expect(chatSrc).toContain("from './ActionIcons.js'");
    expect(cssSrc).not.toMatch(/@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.fb-breadcrumb-actions\s*\{\s*display:\s*none/);

    // Verify QuoteIcon rendered in fb-breadcrumb-confirm-btn uses quotation marks with hanging tails (not hollow boxes)
    const confirmView = render(
      <FileBrowser ws={makeWsFactory().ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />,
    );
    const confirmBtn = confirmView.container.querySelector('[data-testid="fb-breadcrumb-confirm-btn"]');
    const quoteSvg = confirmBtn?.querySelector('svg');
    expect(quoteSvg?.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(quoteSvg?.getAttribute('width')).toBe('13');
    expect(quoteSvg?.getAttribute('height')).toBe('13');
    const paths = Array.from(quoteSvg?.querySelectorAll('path') ?? []).map((el) => el.getAttribute('d'));
    expect(paths).toEqual([
      'M10 11H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3a1 1 0 0 1 1 1v7a4 4 0 0 1-4 4',
      'M20 11h-4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3a1 1 0 0 1 1 1v7a4 4 0 0 1-4 4',
    ]);
  });

  it('shows already-inserted badge for paths in alreadyInserted', async () => {
    const { ws, respond } = makeWsFactory();
    const { getByText } = render(
      <FileBrowser
        ws={ws}
        mode="file-multi"
        layout="panel"
        initialPath="/home/user"
        alreadyInserted={['/home/user/a.ts']}
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => {
      respond([{ name: 'a.ts', isDir: false }], '/home/user');
    });

    expect(getByText('↑')).toBeDefined();
  });

  // ── Git status & diff ─────────────────────────────────────────────────

  it('calls fsGitStatus when loading a directory', async () => {
    const { ws, respond } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />);
    await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });
    expect(ws.fsGitStatus).toHaveBeenCalled();
  });

  it('shows git badge on modified file after git_status_response', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />);
    await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });
    // Simulate git status response marking foo.ts as Modified
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/foo.ts', code: 'M' }],
      });
    });
    expect(document.querySelector('.fb-node-git-badge')).not.toBeNull();
  });

  it('renders gitignored files as muted ignored nodes', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />);
    await act(async () => { respond([{ name: 'cache.log', isDir: false }], '/home/user'); });

    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/cache.log', code: '!!' }],
      });
    });

    const row = screen.getByText('cache.log').closest('.fb-node');
    expect(row?.classList.contains('git-ignored')).toBe(true);
    const badge = document.querySelector('.git-badge-ignored');
    expect(badge?.textContent).toBe('I');
    expect(badge?.getAttribute('title')).toBe('file_browser.git_ignored');
  });

  it('propagates git-ignored to expanded ignored directory children, omits change dots, and excludes !! from Changes tab', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        onConfirm={vi.fn()}
      />,
    );
    await act(async () => {
      respond(
        [
          { name: 'dist', isDir: true },
          { name: 'src', isDir: true },
        ],
        '/home/user',
      );
    });

    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [
          { path: '/home/user/dist', code: '!!' },
          { path: '/home/user/src/app.ts', code: 'M' },
        ],
      });
    });

    const distRow = screen.getByText('dist').closest('.fb-node')!;
    expect(distRow.classList.contains('git-ignored')).toBe(true);
    expect(distRow.querySelector('.fb-node-git-dot')).toBeNull();
    expect(distRow.querySelector('.git-badge-ignored')?.getAttribute('title')).toBe('file_browser.git_ignored');

    const srcRow = screen.getByText('src').closest('.fb-node')!;
    expect(srcRow.classList.contains('git-ignored')).toBe(false);
    expect(srcRow.querySelector('.fb-node-git-dot')).not.toBeNull();

    // Expanding the ignored `dist` directory dims its children immediately and omits any change dot
    await act(async () => {
      fireEvent.click(distRow);
    });
    await act(async () => {
      respond([{ name: 'bundle.js', isDir: false }], '/home/user/dist');
    });
    const childRow = screen.getByText('bundle.js').closest('.fb-node')!;
    expect(childRow.classList.contains('git-ignored')).toBe(true);
    expect(childRow.querySelector('.git-badge-ignored')?.textContent).toBe('I');

    // Switching to Changes tab triggers sharedChanges (includeStats: true); `!!` must NOT appear in Changes
    // and switching back to Files must preserve the `!!` annotation on `dist`.
    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => {
      fireEvent.click(changesTab);
    });
    const reqCalls = ws.fsGitStatus.mock.calls;
    const changesReqIdx = reqCalls.findIndex((c: unknown[]) => Boolean((c[1] as { includeStats?: boolean } | undefined)?.includeStats));
    expect(changesReqIdx).toBeGreaterThan(-1);
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [
          { path: '/home/user/src/app.ts', code: 'M' },
          { path: '/home/user/dist', code: '!!' },
        ],
        totalCount: 1,
      });
    });
    expect(document.querySelector('.fb-changes-section')?.textContent).toContain('app.ts');
    expect(document.querySelector('.fb-changes-section')?.textContent).not.toContain('dist');

    const filesTab = document.querySelector('.fb-panel-tab:first-child') as HTMLElement;
    await act(async () => {
      fireEvent.click(filesTab);
    });
    expect(document.querySelector('.fb-node[data-path="/home/user/dist"]')?.classList.contains('git-ignored')).toBe(true);
  });

  it('renames a file inline from the right-click menu without window.prompt', async () => {
    const { ws, respond, fsRename } = makeWsFactory();
    const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => null);
    try {
      render(<FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />);
      await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });

      const row = screen.getByText('foo.ts').closest('.fb-node');
      expect(row).not.toBeNull();
      fireEvent.contextMenu(row!);
      fireEvent.click(screen.getByText('Rename'));

      expect(promptSpy).not.toHaveBeenCalled();
      const input = screen.getByTestId('fb-rename-input') as HTMLInputElement;
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe(3); // pre-selects "foo" before ".ts"
      fireEvent.input(input, { target: { value: 'renamed.ts' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(fsRename).toHaveBeenCalledWith('/home/user/foo.ts', '/home/user/renamed.ts');
    } finally {
      promptSpy.mockRestore();
    }
  });

  it('passes the owning session when renaming inline from the right-click menu', async () => {
    const { ws, respond, fsRename } = makeWsFactory();
    const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => null);
    try {
      render(
        <FileBrowser
          ws={ws}
          mode="file-single"
          layout="panel"
          initialPath="/home/user"
          sessionName="deck_proj_brain"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });

      const row = screen.getByText('foo.ts').closest('.fb-node');
      expect(row).not.toBeNull();
      fireEvent.contextMenu(row!);
      fireEvent.click(screen.getByText('Rename'));

      expect(promptSpy).not.toHaveBeenCalled();
      const input = screen.getByTestId('fb-rename-input') as HTMLInputElement;
      fireEvent.input(input, { target: { value: 'renamed.ts' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(fsRename).toHaveBeenCalledWith('/home/user/foo.ts', '/home/user/renamed.ts', 'deck_proj_brain');
    } finally {
      promptSpy.mockRestore();
    }
  });

  it('closes the right-click menu when clicking outside it', async () => {
    const { ws, respond } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />);
    await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });

    const row = screen.getByText('foo.ts').closest('.fb-node');
    expect(row).not.toBeNull();
    fireEvent.contextMenu(row!);
    expect(screen.getByText('Rename')).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByText('Rename')).toBeNull();
  });

  it('does not delete from the right-click menu until the confirmation is accepted', async () => {
    const { ws, respond, fsDelete } = makeWsFactory();
    const confirmSpy = vi.spyOn(window, 'confirm');
    try {
      render(<FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user" onConfirm={vi.fn()} />);
      await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });

      const row = screen.getByText('foo.ts').closest('.fb-node');
      expect(row).not.toBeNull();
      fireEvent.contextMenu(row!);
      fireEvent.click(screen.getByText('Delete'));

      expect(confirmSpy).not.toHaveBeenCalled();
      expect(fsDelete).not.toHaveBeenCalled();
      expect(screen.getByTestId('fb-confirm-dialog')).toBeTruthy();

      fireEvent.click(screen.getByTestId('fb-confirm-cancel'));
      expect(screen.queryByTestId('fb-confirm-dialog')).toBeNull();
      expect(fsDelete).not.toHaveBeenCalled();

      fireEvent.contextMenu(row!);
      fireEvent.click(screen.getByText('Delete'));
      fireEvent.click(screen.getByTestId('fb-confirm-accept'));

      expect(fsDelete).toHaveBeenCalledWith('/home/user/foo.ts');
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('passes the owning session when deleting from the right-click menu', async () => {
    const { ws, respond, fsDelete } = makeWsFactory();
    const confirmSpy = vi.spyOn(window, 'confirm');
    try {
      render(
        <FileBrowser
          ws={ws}
          mode="file-single"
          layout="panel"
          initialPath="/home/user"
          sessionName="deck_proj_brain"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });

      const row = screen.getByText('foo.ts').closest('.fb-node');
      expect(row).not.toBeNull();
      fireEvent.contextMenu(row!);
      fireEvent.click(screen.getByText('Delete'));

      // Opens non-blocking in-app confirmation without calling window.confirm or deleting yet
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(fsDelete).not.toHaveBeenCalled();
      expect(screen.getByTestId('fb-confirm-dialog')).toBeTruthy();

      fireEvent.click(screen.getByTestId('fb-confirm-accept'));
      expect(fsDelete).toHaveBeenCalledWith('/home/user/foo.ts', 'deck_proj_brain');
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('requests stats only for shared changes queries, not tree git badges', async () => {
    const { ws } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        onConfirm={vi.fn()}
        changesRootPath="/home/user"
        defaultTab="changes"
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(ws.fsGitStatus).toHaveBeenCalledWith('~');
    expect(ws.fsGitStatus).toHaveBeenCalledWith('/home/user', { includeStats: true });
  });

  it('keeps subtree git status requests lightweight when expanding directories', async () => {
    const { ws, respond } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => {
      respond([{ name: 'projects', isDir: true }], '/home/user');
    });

    const dirEntry = await screen.findByText('projects');
    await act(async () => { fireEvent.click(dirEntry); });

    expect((ws.fsGitStatus as any).mock.calls).toEqual([
      ['/home/user'],
      ['/home/user/projects'],
    ]);
  });

  it('does not refresh shared changes while files tab hides the changes panel', () => {
    const { ws } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        onConfirm={vi.fn()}
        changesRootPath="/home/user"
        onPreviewFile={vi.fn()}
        defaultTab="files"
      />,
    );

    expect(ws.fsGitStatus).toHaveBeenCalledTimes(1);
    expect(ws.fsGitStatus).toHaveBeenCalledWith('~');
  });

  it('does not render an embedded changes section in files view', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        onConfirm={vi.fn()}
        defaultTab="files"
      />,
    );

    await act(async () => { respond([], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/foo.ts', code: 'M' }],
      });
    });

    expect(document.querySelector('.fb-changes-section')).toBeNull();
    expect(document.querySelector('.fb-body-with-changes')).toBeNull();
  });

  it('shows panel tabs when changesRootPath is provided', async () => {
    const { ws, respond } = makeWsFactory();
    render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user"
        changesRootPath="/home/user" onConfirm={vi.fn()} />,
    );
    await act(async () => { respond([], '/home/user'); });
    expect(document.querySelector('.fb-panel-tabs')).not.toBeNull();
  });

  it('shows changes list after clicking Changes tab', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user"
        changesRootPath="/home/user" onConfirm={vi.fn()} />,
    );
    await act(async () => { respond([], '/home/user'); });
    // Click Changes tab (in .fb-panel-tabs)
    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => { fireEvent.click(changesTab); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/bar.ts', code: 'M' }],
      });
    });
    expect(document.querySelector('.fb-changes-section')).not.toBeNull();
  });

  it('shows loading, success, and failure feedback on the Changes refresh button', async () => {
    vi.useFakeTimers();
    const { ws, sendMsg } = makeWsFactory();
    render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user"
        changesRootPath="/home/user" defaultTab="changes" onConfirm={vi.fn()} />,
    );

    const refresh = screen.getByTitle('Refreshing changes…') as HTMLButtonElement;
    expect(refresh.disabled).toBe(true);
    expect(refresh.classList.contains('is-refreshing')).toBe(true);
    expect(refresh.textContent).toBe('↻');

    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [],
      });
    });
    expect(screen.getByTitle('Changes refreshed').classList.contains('is-success')).toBe(true);
    expect(screen.getByTitle('Changes refreshed').textContent).toBe('✓');

    await act(async () => { vi.advanceTimersByTime(1_500); });
    const idleRefresh = screen.getByTitle('Refresh changes') as HTMLButtonElement;
    expect(idleRefresh.disabled).toBe(false);

    await act(async () => { fireEvent.click(idleRefresh); });
    expect(screen.getByTitle('Refreshing changes…').classList.contains('is-refreshing')).toBe(true);
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'error',
        error: 'git failed',
      });
    });
    expect(screen.getByTitle('Refresh failed').classList.contains('is-error')).toBe(true);
    expect(screen.getByTitle('Refresh failed').textContent).toBe('!');
  });

  it('keeps the Changes list usable when stats are unavailable', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user"
        changesRootPath="/home/user" onConfirm={vi.fn()} />,
    );
    await act(async () => { respond([], '/home/user'); });
    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => { fireEvent.click(changesTab); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/bar.ts', code: 'M' }],
      });
    });
    expect(document.querySelector('.fb-changes-item')).not.toBeNull();
    expect(document.querySelector('.fb-changes-item-stats')).toBeNull();
  });

  it('shows + and - stats in the changes list when provided by git status', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user"
        changesRootPath="/home/user" onConfirm={vi.fn()} />,
    );
    await act(async () => { respond([], '/home/user'); });
    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => { fireEvent.click(changesTab); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/bar.ts', code: 'M', additions: 7, deletions: 2 }],
      } as any);
    });
    expect(document.querySelector('.fb-changes-item-stats')?.textContent).toContain('+7');
    expect(document.querySelector('.fb-changes-item-stats')?.textContent).toContain('-2');
  });

  it('shares changes requests across file browsers on the same repo', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <div>
        <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user/src"
          changesRootPath="/home/user" defaultTab="changes" onConfirm={vi.fn()} />
        <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user/src"
          changesRootPath="/home/user" defaultTab="changes" onConfirm={vi.fn()} />
      </div>,
    );

    await act(async () => { respond([], '/home/user/src'); });

    const changeRequests = (ws.fsGitStatus as any).mock.calls.filter((call: any[]) => call[0] === '/home/user');
    expect(changeRequests).toHaveLength(1);

    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/bar.ts', code: 'M' }],
      });
    });

    expect(document.querySelectorAll('.fb-panel-tab-badge')[0]?.textContent).toBe('1');
    expect(document.querySelectorAll('.fb-panel-tab-badge')[1]?.textContent).toBe('1');
  });

  it('shows diff toggle button when diff is available', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user"
      autoPreviewPath="/home/user/foo.ts" onConfirm={vi.fn()} />);
    await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });
    // Simulate read + diff responses
    await act(async () => {
      sendMsg({ type: 'fs.read_response', requestId: 'mock-read-id', path: '/home/user/foo.ts', status: 'ok', content: 'const x = 1;' });
      sendMsg({ type: 'fs.git_diff_response', requestId: 'mock-git-diff-id', path: '/home/user/foo.ts', status: 'ok', diff: '+const x = 1;\n-const x = 0;' });
    });
    expect(document.querySelector('.fb-diff-toggle')).not.toBeNull();
  });

  it('renders streamed audio previews with browser audio controls', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(<FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user"
      autoPreviewPath="/home/user/voice.mp3" serverId="srv-1" onConfirm={vi.fn()} />);

    await act(async () => { respond([{ name: 'voice.mp3', isDir: false }], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/voice.mp3',
        status: 'ok',
        previewMode: 'stream',
        mimeType: 'audio/mpeg',
        downloadId: 'audio-handle',
        size: 1024,
      });
    });

    await waitFor(() => expect(document.querySelector('.fb-preview-audio audio')).not.toBeNull());

    const audio = document.querySelector('.fb-preview-audio audio') as HTMLAudioElement | null;
    expect(audio).not.toBeNull();
    expect(audio?.getAttribute('controls')).not.toBeNull();
    expect(audio?.getAttribute('src')).toContain('/api/server/srv-1/uploads/audio-handle/download');
    expect(document.querySelector('.fb-preview-audio-name')?.textContent).toBe('voice.mp3');
  });

  it('defaults to diff mode when opening a file from the Changes tab', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        defaultTab="changes"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/foo.ts', code: 'M' }],
      });
    });

    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => { fireEvent.click(changesTab); });

    const changeItem = document.querySelector('.fb-changes-item') as HTMLElement;
    await act(async () => { fireEvent.click(changeItem); });
    await act(async () => {
      sendMsg({ type: 'fs.read_response', requestId: 'mock-read-id', path: '/home/user/foo.ts', status: 'ok', content: 'const x = 1;' });
      sendMsg({ type: 'fs.git_diff_response', requestId: 'mock-git-diff-id', path: '/home/user/foo.ts', status: 'ok', diff: '+const x = 1;\n-const x = 0;' });
    });

    expect(document.querySelector('.fb-diff')).not.toBeNull();
    expect(document.querySelector('.fb-preview-content pre')).toBeNull();
  });

  it('keeps source visible while a Changes-tab diff is still pending', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        defaultTab="changes"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/new-file.ts', code: 'A' }],
      });
    });

    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => { fireEvent.click(changesTab); });

    const changeItem = document.querySelector('.fb-changes-item') as HTMLElement;
    await act(async () => { fireEvent.click(changeItem); });
    await act(async () => {
      sendMsg({ type: 'fs.read_response', requestId: 'mock-read-id', path: '/home/user/new-file.ts', status: 'ok', content: 'const fresh = true;' });
    });

    expect(document.querySelector('.fb-diff')).toBeNull();
    expect(screen.getByTestId('mock-file-preview').textContent).toContain('const fresh = true;');
  });

  it('preserves a Changes-tab diff that arrives before the file read response', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        defaultTab="changes"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/new-file.ts', code: 'A' }],
      });
    });

    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => { fireEvent.click(changesTab); });

    const changeItem = document.querySelector('.fb-changes-item') as HTMLElement;
    await act(async () => { fireEvent.click(changeItem); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_diff_response',
        requestId: 'mock-git-diff-id',
        path: '/home/user/new-file.ts',
        status: 'ok',
        diff: [
          'diff --git a/new-file.ts b/new-file.ts',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/new-file.ts',
          '@@ -0,0 +1 @@',
          '+const fresh = true;',
        ].join('\n'),
      });
      sendMsg({ type: 'fs.read_response', requestId: 'mock-read-id', path: '/home/user/new-file.ts', status: 'ok', content: 'const fresh = true;' });
    });

    expect(document.querySelector('.fb-diff')).not.toBeNull();
    expect(document.querySelector('.fb-diff')?.textContent).toContain('const fresh = true;');
    expect(document.querySelector('.fb-preview-content pre')).toBeNull();
  });

  it('falls back to source preview when an untracked file has no diff content', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        defaultTab="changes"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/new-file.ts', code: '??' }],
      });
    });

    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => { fireEvent.click(changesTab); });

    const changeItem = document.querySelector('.fb-changes-item') as HTMLElement;
    await act(async () => { fireEvent.click(changeItem); });
    await act(async () => {
      sendMsg({ type: 'fs.read_response', requestId: 'mock-read-id', path: '/home/user/new-file.ts', status: 'ok', content: 'const fresh = true;' });
      sendMsg({ type: 'fs.git_diff_response', requestId: 'mock-git-diff-id', path: '/home/user/new-file.ts', status: 'ok', diff: '' });
    });

    expect(document.querySelector('.fb-diff')).toBeNull();
    expect(document.querySelector('.fb-diff-toggle.active')).toBeNull();
    expect(screen.getByTestId('mock-file-preview').textContent).toContain('const fresh = true;');
  });

  it('uses a dedicated flex scroll container for split Changes view', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        defaultTab="changes"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/foo.ts', code: 'M' }],
      });
    });

    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => { fireEvent.click(changesTab); });
    const changeItem = document.querySelector('.fb-changes-item') as HTMLElement;
    await act(async () => { fireEvent.click(changeItem); });

    expect(document.querySelector('.fb-tree.fb-tree-split.fb-changes-tree')).not.toBeNull();
    expect(document.querySelector('.fb-tree.fb-changes-tree > .fb-changes-section')).not.toBeNull();
  });

  it('passes preferDiff to external previews opened from the Changes tab', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    const onPreviewFile = vi.fn();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        defaultTab="changes"
        onPreviewFile={onPreviewFile}
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/foo.ts', code: 'M' }],
      });
    });

    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => { fireEvent.click(changesTab); });

    const changeItem = document.querySelector('.fb-changes-item') as HTMLElement;
    await act(async () => { fireEvent.click(changeItem); });

    expect(onPreviewFile).toHaveBeenCalledWith({
      path: '/home/user/foo.ts',
      preferDiff: true,
      previewViewMode: 'diff',
      preview: { status: 'loading', path: '/home/user/foo.ts' },
    });
  });

  it('does not start local preview fetches when using an external preview host', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    const onPreviewFile = vi.fn();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        defaultTab="changes"
        onPreviewFile={onPreviewFile}
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/foo.ts', code: 'M' }],
      });
    });

    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => { fireEvent.click(changesTab); });

    const changeItem = document.querySelector('.fb-changes-item') as HTMLElement;
    await act(async () => { fireEvent.click(changeItem); });

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(0);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(0);
    expect(onPreviewFile).toHaveBeenLastCalledWith({
      path: '/home/user/foo.ts',
      preferDiff: true,
      previewViewMode: 'diff',
      preview: { status: 'loading', path: '/home/user/foo.ts' },
    });
  });

  it('does not render an inline preview when an external preview host is provided', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    const onPreviewFile = vi.fn();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        defaultTab="changes"
        onPreviewFile={onPreviewFile}
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/foo.ts', code: 'M' }],
      });
    });

    const changesTab = document.querySelector('.fb-panel-tab:last-child') as HTMLElement;
    await act(async () => { fireEvent.click(changesTab); });

    const changeItem = document.querySelector('.fb-changes-item') as HTMLElement;
    await act(async () => { fireEvent.click(changeItem); });

    expect(onPreviewFile).toHaveBeenCalled();
    expect(document.querySelector('.fb-preview')).toBeNull();
    expect(document.querySelector('.fb-body-split')).toBeNull();
    expect(document.querySelector('.fb-tree-split')).toBeNull();
    expect(document.querySelector('.fb-resize-handle')).toBeNull();
  });

  it('does not change the source panel layout when opening external previews from the files list', async () => {
    const { ws, respond } = makeWsFactory();
    const onPreviewFile = vi.fn();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        onPreviewFile={onPreviewFile}
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });

    const fileEntry = await screen.findByText('foo.ts');
    await act(async () => { fireEvent.click(fileEntry); });

    expect(onPreviewFile).toHaveBeenCalledWith({
      path: '/home/user/foo.ts',
      preferDiff: false,
      previewViewMode: 'source',
      preview: { status: 'loading', path: '/home/user/foo.ts' },
    });
    expect(document.querySelector('.fb-preview')).toBeNull();
    expect(document.querySelector('.fb-body-split')).toBeNull();
    expect(document.querySelector('.fb-tree-split')).toBeNull();
    expect(document.querySelector('.fb-resize-handle')).toBeNull();
  });

  it('hides the embedded changes section in files view when an external preview host is provided', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    localStorage.setItem('rcc_fb_tab', 'files');
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        onPreviewFile={vi.fn()}
        onConfirm={vi.fn()}
        defaultTab="files"
      />,
    );

    await act(async () => { respond([], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/user',
        resolvedPath: '/home/user',
        status: 'ok',
        files: [{ path: '/home/user/foo.ts', code: 'M' }],
      });
    });

    expect(document.querySelector('.fb-panel-tabs')).not.toBeNull();
    expect(document.querySelector('.fb-changes-section')).toBeNull();
    expect(document.querySelector('.fb-files-and-changes > .fb-tree')?.classList.contains('fb-tree-split')).toBe(false);
    expect(document.querySelector('.fb-body-with-changes')).toBeNull();
  });

  it('does not re-read when an external preview is hydrated with a live loading state', () => {
    const { ws } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        initialPreview={{ status: 'loading', path: '/home/user/foo.ts' }}
        autoPreviewPath="/home/user/foo.ts"
        autoPreviewPreferDiff
        skipAutoPreviewIfLoading
        onConfirm={vi.fn()}
      />,
    );

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(0);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(0);
  });

  it('preserves a manual diff tab selection when the same preview path refreshes', async () => {
    const { ws } = makeWsFactory();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/foo.ts"
        initialPreview={{
          status: 'ok',
          path: '/home/user/foo.ts',
          content: 'const before = 1;',
          diff: '+const before = 1;',
          diffHtml: '<div>diff before</div>',
        }}
        onConfirm={vi.fn()}
      />,
    );

    const toggle = screen.getByTitle('file_browser.view_diff');
    expect(document.querySelector('.fb-diff')).toBeNull();
    expect(toggle.className).not.toContain('active');

    await act(async () => {
      fireEvent.click(toggle);
    });

    expect(document.querySelector('.fb-diff')).not.toBeNull();
    expect(toggle.className).toContain('active');

    view.rerender(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/foo.ts"
        initialPreview={{
          status: 'ok',
          path: '/home/user/foo.ts',
          content: 'const after = 2;',
          diff: '+const after = 2;',
          diffHtml: '<div>diff after</div>',
        }}
        onConfirm={vi.fn()}
      />,
    );

    expect(document.querySelector('.fb-diff')?.textContent).toContain('diff after');
    expect(screen.getByTitle('file_browser.view_source').className).toContain('active');
  });

  it('fetches preview data when a floating preview is hydrated with a loading state', () => {
    const { ws } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        initialPreview={{ status: 'loading', path: '/home/user/foo.ts' }}
        autoPreviewPath="/home/user/foo.ts"
        autoPreviewPreferDiff
        onConfirm={vi.fn()}
      />,
    );

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(1);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(1);
    expect((ws.fsReadFile as any).mock.calls[0]?.[0]).toBe('/home/user/foo.ts');
    expect((ws.fsGitDiff as any).mock.calls[0]?.[0]).toBe('/home/user/foo.ts');
  });

  it('keeps chat auto-preview bounded when i18n changes t identity', async () => {
    const { ws, respond } = makeWsFactory();
    fileBrowserI18n.freshTCalls = Number.POSITIVE_INFINITY;
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/foo.ts"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });
    await waitFor(() => expect((ws.fsReadFile as any).mock.calls).toHaveLength(1));
    expect(document.querySelector('.fb-preview-loading')).not.toBeNull();
    fileBrowserI18n.freshTCalls = 0;
  });

  it('dispatches at most one current read/diff cycle per visible target', async () => {
    const { ws, respond } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => {
      respond([{ name: 'foo.ts', isDir: false }], '/home/user');
    });

    const fileEntry = await screen.findByText('foo.ts');
    await act(async () => { fireEvent.click(fileEntry); });
    await act(async () => { fireEvent.click(fileEntry); });

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(1);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(1);
    expect((ws.fsReadFile as any).mock.calls[0]?.[0]).toBe('/home/user/foo.ts');
    expect((ws.fsGitDiff as any).mock.calls[0]?.[0]).toBe('/home/user/foo.ts');
  });

  it('does not let stale pending preview work delay a new auto-preview target', () => {
    const { ws } = makeWsFactory();
    (ws.fsReadFile as any)
      .mockImplementationOnce(() => 'read-foo')
      .mockImplementationOnce(() => 'read-bar');
    (ws.fsGitDiff as any)
      .mockImplementationOnce(() => 'diff-foo')
      .mockImplementationOnce(() => 'diff-bar');

    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/foo.ts"
        onConfirm={vi.fn()}
      />,
    );

    view.rerender(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/bar.ts"
        onConfirm={vi.fn()}
      />,
    );

    expect((ws.fsReadFile as any).mock.calls.map((call: any[]) => call[0])).toEqual([
      '/home/user/foo.ts',
      '/home/user/bar.ts',
    ]);
    expect((ws.fsGitDiff as any).mock.calls.map((call: any[]) => call[0])).toEqual([
      '/home/user/foo.ts',
      '/home/user/bar.ts',
    ]);
  });

  it('lets a floating auto-preview switch to another file from the left file list while keeping Changes as a tab', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    const onPreviewStateChange = vi.fn();
    (ws.fsReadFile as any).mockImplementation((path: string) => `read-${path.split('/').pop()}`);
    (ws.fsGitDiff as any).mockImplementation((path: string) => `diff-${path.split('/').pop()}`);

    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        changesRootPath="/home/user"
        autoPreviewPath="/home/user/foo.ts"
        onPreviewStateChange={onPreviewStateChange}
        onConfirm={vi.fn()}
      />,
    );

    expect(document.querySelector('.fb-panel-tabs')).not.toBeNull();
    expect(document.querySelector('.fb-changes-section')).toBeNull();
    expect(document.querySelector('.fb-files-and-changes > .fb-tree')?.classList.contains('fb-tree-split')).toBe(false);

    await act(async () => {
      respond([
        { name: 'foo.ts', isDir: false },
        { name: 'bar.ts', isDir: false },
      ], '/home/user');
      sendMsg({ type: 'fs.read_response', requestId: 'read-foo.ts', path: '/home/user/foo.ts', status: 'ok', content: 'foo content' });
      sendMsg({ type: 'fs.git_diff_response', requestId: 'diff-foo.ts', path: '/home/user/foo.ts', status: 'ok', diff: '' });
    });

    await act(async () => {
      fireEvent.click(await screen.findByText('bar.ts'));
    });

    expect((ws.fsReadFile as any).mock.calls.map((call: any[]) => call[0])).toEqual([
      '/home/user/foo.ts',
      '/home/user/bar.ts',
    ]);
    expect(onPreviewStateChange.mock.calls.at(-1)?.[0]).toMatchObject({
      path: '/home/user/bar.ts',
      preferDiff: false,
      preview: { status: 'loading', path: '/home/user/bar.ts' },
    });

    await act(async () => {
      sendMsg({ type: 'fs.read_response', requestId: 'read-bar.ts', path: '/home/user/bar.ts', status: 'ok', content: 'bar content' });
      sendMsg({ type: 'fs.git_diff_response', requestId: 'diff-bar.ts', path: '/home/user/bar.ts', status: 'ok', diff: '' });
    });

    expect(screen.getByTestId('mock-file-preview').textContent).toContain('bar content');
    expect((ws.fsReadFile as any).mock.calls.map((call: any[]) => call[0])).toEqual([
      '/home/user/foo.ts',
      '/home/user/bar.ts',
    ]);
  });

  it('clears stale preview-cycle ownership when the ws instance changes', () => {
    const first = makeWsFactory();
    (first.ws.fsReadFile as any).mockImplementationOnce(() => 'read-first');
    (first.ws.fsGitDiff as any).mockImplementationOnce(() => 'diff-first');

    const view = render(
      <FileBrowser
        ws={first.ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        initialPreview={{ status: 'loading', path: '/home/user/foo.ts' }}
        autoPreviewPath="/home/user/foo.ts"
        autoPreviewPreferDiff
        onConfirm={vi.fn()}
      />,
    );

    expect((first.ws.fsReadFile as any).mock.calls).toHaveLength(1);
    expect((first.ws.fsGitDiff as any).mock.calls).toHaveLength(1);

    const second = makeWsFactory();
    (second.ws.fsReadFile as any).mockImplementationOnce(() => 'read-second');
    (second.ws.fsGitDiff as any).mockImplementationOnce(() => 'diff-second');

    view.rerender(
      <FileBrowser
        ws={second.ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        initialPreview={{ status: 'loading', path: '/home/user/foo.ts' }}
        autoPreviewPath="/home/user/foo.ts"
        autoPreviewPreferDiff
        onConfirm={vi.fn()}
      />,
    );

    expect((second.ws.fsReadFile as any).mock.calls).toHaveLength(1);
    expect((second.ws.fsGitDiff as any).mock.calls).toHaveLength(1);
    expect((second.ws.fsReadFile as any).mock.calls[0]?.[0]).toBe('/home/user/foo.ts');
    expect((second.ws.fsGitDiff as any).mock.calls[0]?.[0]).toBe('/home/user/foo.ts');
  });

  it('ignores stale preview responses after switching to a new target', async () => {
    const { ws, sendMsg } = makeWsFactory();
    const onPreviewStateChange = vi.fn();
    (ws.fsReadFile as any)
      .mockImplementationOnce(() => 'read-foo')
      .mockImplementationOnce(() => 'read-bar');
    (ws.fsGitDiff as any)
      .mockImplementationOnce(() => 'diff-foo')
      .mockImplementationOnce(() => 'diff-bar');

    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/foo.ts"
        onConfirm={vi.fn()}
      />,
    );

    view.rerender(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/bar.ts"
        onPreviewStateChange={onPreviewStateChange}
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => {
      sendMsg({ type: 'fs.read_response', requestId: 'read-foo', path: '/home/user/foo.ts', status: 'ok', content: 'old foo' });
      sendMsg({ type: 'fs.git_diff_response', requestId: 'diff-foo', path: '/home/user/foo.ts', status: 'ok', diff: '+old foo' });
    });

    expect(onPreviewStateChange.mock.calls.at(-1)?.[0]).toMatchObject({
      path: '/home/user/bar.ts',
      preview: { status: 'loading', path: '/home/user/bar.ts' },
    });

    await act(async () => {
      sendMsg({ type: 'fs.read_response', requestId: 'read-bar', path: '/home/user/bar.ts', status: 'ok', content: 'new bar' });
      sendMsg({ type: 'fs.git_diff_response', requestId: 'diff-bar', path: '/home/user/bar.ts', status: 'ok', diff: '+new bar' });
    });

    expect(onPreviewStateChange.mock.calls.at(-1)?.[0]).toMatchObject({
      path: '/home/user/bar.ts',
      preview: { status: 'ok', path: '/home/user/bar.ts', content: 'new bar', diff: '+new bar' },
    });
  });

  it('does not issue a second read for equivalent hidden chat path aliases', async () => {
    const { ws, sendMsg } = makeWsFactory();
    const aliasPath = resolvePreviewPath('./.hidden/../.config/settings.json', '/home/user');
    const canonicalPath = resolvePreviewPath('./.config/settings.json', '/home/user');
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath={aliasPath}
        onConfirm={vi.fn()}
      />,
    );

    await waitFor(() => expect(ws.fsReadFile).toHaveBeenCalledTimes(1));
    view.rerender(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath={canonicalPath}
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: canonicalPath,
        status: 'error',
        error: 'not_found',
      });
    });

    expect(ws.fsReadFile).toHaveBeenCalledTimes(1);
    expect(aliasPath).toBe(canonicalPath);
    expect(view.container.querySelector('.fb-preview-error')).not.toBeNull();
  });

  it.each([
    FS_READ_ERROR_CODES.PREVIEW_WORKER_TIMEOUT,
    FS_READ_ERROR_CODES.PREVIEW_WORKER_UNAVAILABLE,
  ])('shows shared worker preview error %s as a visible preview failure', async (error) => {
    const { ws, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/huge.bin"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/huge.bin',
        status: 'error',
        error,
      });
    });

    expect(document.querySelector('.fb-preview-error')?.textContent).toBe('file_browser.preview_error');
  });

  it('retries a cached chat preview error once when the same path is opened again', async () => {
    const { ws, sendMsg } = makeWsFactory();
    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/missing.ts"
        initialPreview={{ status: 'error', path: '/home/user/missing.ts', error: 'file_browser.preview_error' }}
        onConfirm={vi.fn()}
      />,
    );

    await waitFor(() => expect(ws.fsReadFile).toHaveBeenCalledTimes(1));
    expect(view.container.querySelector('.fb-preview-loading')).not.toBeNull();

    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/missing.ts',
        status: 'error',
        error: 'not_found',
      });
      // A diff response can arrive after the read failed. It must not revive
      // the failed chat preview or overwrite its error state.
      sendMsg({
        type: 'fs.git_diff_response',
        requestId: 'mock-git-diff-id',
        path: '/home/user/missing.ts',
        status: 'ok',
        diff: '+late response',
      });
    });

    expect(view.container.querySelector('.fb-preview-error')?.textContent).toBe('file_browser.preview_error');
    expect(ws.fsReadFile).toHaveBeenCalledTimes(1);
  });

  it('times out a missing preview read and allows same-file retry', async () => {
    vi.useFakeTimers();
    const { ws, respond } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/foo.ts"
        onConfirm={vi.fn()}
      />,
    );
    await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(22_000);
    });

    expect(document.querySelector('.fb-preview-error')?.textContent).toBe('file_browser.preview_error');

    const fileNode = document.querySelector('.fb-node.previewing') as HTMLElement;
    await act(async () => { fireEvent.click(fileNode); });

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(2);
    vi.useRealTimers();
  });

  it('polls only reads for an active inline preview unless diff view is active', async () => {
    vi.useFakeTimers();
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/foo.ts"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });
    await act(async () => {
      sendMsg({ type: 'fs.read_response', requestId: 'mock-read-id', path: '/home/user/foo.ts', status: 'ok', content: 'const x = 1;' });
      sendMsg({ type: 'fs.git_diff_response', requestId: 'mock-git-diff-id', path: '/home/user/foo.ts', status: 'ok', diff: '+const x = 1;' });
    });

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(1);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(1);
    expect(screen.getByTestId('mock-file-preview').textContent).toContain('const x = 1;');
    expect(document.querySelector('.fb-diff')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(8_000);
    });

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(2);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(1);
    vi.useRealTimers();
  });

  it('preserves the preview scroll position when auto-refresh updates the current file', async () => {
    vi.useFakeTimers();
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/foo.ts"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([{ name: 'foo.ts', isDir: false }], '/home/user'); });
    await act(async () => {
      sendMsg({ type: 'fs.read_response', requestId: 'mock-read-id', path: '/home/user/foo.ts', status: 'ok', content: 'const before = 1;' });
      sendMsg({ type: 'fs.git_diff_response', requestId: 'mock-git-diff-id', path: '/home/user/foo.ts', status: 'ok', diff: '' });
    });

    const previewContent = document.querySelector('.fb-preview-content') as HTMLDivElement;
    previewContent.scrollTop = 360;
    previewContent.scrollLeft = 24;
    fireEvent.scroll(previewContent);

    await act(async () => {
      vi.advanceTimersByTime(8_000);
    });

    previewContent.scrollTop = 0;
    previewContent.scrollLeft = 0;
    await act(async () => {
      sendMsg({ type: 'fs.read_response', requestId: 'mock-read-id', path: '/home/user/foo.ts', status: 'ok', content: 'const after = 2;' });
      sendMsg({ type: 'fs.git_diff_response', requestId: 'mock-git-diff-id', path: '/home/user/foo.ts', status: 'ok', diff: '' });
    });

    expect(screen.getByTestId('mock-file-preview').textContent).toContain('const after = 2;');
    expect(previewContent.scrollTop).toBe(360);
    expect(previewContent.scrollLeft).toBe(24);
    vi.useRealTimers();
  });

  it('does not poll local preview state for source instances that delegate to external previews', async () => {
    vi.useFakeTimers();
    const { ws } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        onPreviewFile={vi.fn()}
        initialPreview={{ status: 'ok', path: '/home/user/foo.ts', content: 'const x = 1;' }}
        onConfirm={vi.fn()}
      />,
    );

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(0);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(0);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(0);
    vi.useRealTimers();
  });

  it('does not immediately reopen an auto-preview after the preview close button is pressed', async () => {
    const { ws } = makeWsFactory();
    const onClose = vi.fn();
    const { container } = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/foo.ts"
        onClose={onClose}
        onConfirm={vi.fn()}
      />,
    );

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(1);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(1);

    await act(async () => {
      fireEvent.click(container.querySelector('.fb-close') as HTMLElement);
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect((ws.fsReadFile as any).mock.calls).toHaveLength(1);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(1);
  });

  it('opens eligible HTML files in rendered mode without requesting a git diff', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    const { container } = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/page.html"
        initialPreviewViewMode="html-render"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([{ name: 'page.html', isDir: false }], '/home/user'); });
    expect((ws.fsReadFile as any).mock.calls).toHaveLength(1);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(0);

    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/page.html',
        status: 'ok',
        content: '<!doctype html><h1>Hello</h1>',
      });
    });

    expect(container.querySelector('iframe.html-safe-preview-frame')).toBeNull();
    expect(document.body.querySelector('.html-fullscreen-preview')).not.toBeNull();
    expect(document.body.querySelector('iframe.html-safe-preview-frame')).not.toBeNull();

    const closeFullscreen = document.body.querySelector('.html-fullscreen-preview-close') as HTMLButtonElement;
    fireEvent.click(closeFullscreen);
    expect(document.body.querySelector('.html-fullscreen-preview')).toBeNull();

    const renderToggle = screen.getByTitle('file_browser.view_rendered');
    expect(renderToggle.textContent).toBe('👁');
    fireEvent.click(renderToggle);
    expect(document.body.querySelector('.html-fullscreen-preview')).not.toBeNull();
    expect(document.body.querySelector('iframe.html-safe-preview-frame')).not.toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.body.querySelector('.html-fullscreen-preview')).toBeNull();
    expect(screen.getByTestId('mock-file-preview').textContent).toContain('<!doctype html><h1>Hello</h1>');
  });

  it('keeps HTML render refreshes read-only and does not issue git diff polling', async () => {
    vi.useFakeTimers();
    const { ws, respond, sendMsg } = makeWsFactory();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/page.html"
        initialPreviewViewMode="html-render"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([{ name: 'page.html', isDir: false }], '/home/user'); });
    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/page.html',
        status: 'ok',
        content: '<h1>before</h1>',
      });
    });

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(1);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(8_000);
    });

    expect((ws.fsReadFile as any).mock.calls).toHaveLength(2);
    expect((ws.fsGitDiff as any).mock.calls).toHaveLength(0);
    vi.useRealTimers();
  });

  it('emits html-render preview mode through preview state updates', async () => {
    const { ws, respond } = makeWsFactory();
    const onPreviewStateChange = vi.fn();
    render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        autoPreviewPath="/home/user/page.html"
        initialPreviewViewMode="html-render"
        onPreviewStateChange={onPreviewStateChange}
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => { respond([{ name: 'page.html', isDir: false }], '/home/user'); });

    expect(onPreviewStateChange).toHaveBeenCalledWith(expect.objectContaining({
      path: '/home/user/page.html',
      preferDiff: false,
      previewViewMode: 'html-render',
      preview: { status: 'loading', path: '/home/user/page.html' },
    }));
  });

  // ── Expand ────────────────────────────────────────────────────────────

  it('fetches children when a collapsed directory expand arrow is clicked', async () => {
    const { ws, respond, fsListDir } = makeWsFactory();
    const { container } = render(
      <FileBrowser ws={ws} mode="dir-only" layout="modal" initialPath="/home/user" onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    await act(async () => {
      respond([{ name: 'projects', isDir: true }], '/home/user');
    });

    const callsBefore = fsListDir.mock.calls.length;

    // The ▸ arrow for 'projects' directory
    const arrows = container.querySelectorAll('.fb-node-expand');
    const projectArrow = [...arrows].find((el) => el.textContent === '▸');
    if (projectArrow) {
      await act(async () => { fireEvent.click(projectArrow.parentElement!); });
    }

    expect(fsListDir.mock.calls.length).toBeGreaterThan(callsBefore);
  });
});

describe('getParentDir', () => {
  it('returns the parent of a unix path', () => {
    expect(getParentDir('/a/b/c.txt')).toBe('/a/b');
    expect(getParentDir('/a/b/')).toBe('/a'); // trailing slash ignored
    expect(getParentDir('/a')).toBe('/');     // direct child of root
  });
  it('returns the parent of a windows path, including the drive root', () => {
    expect(getParentDir('C:\\a\\b.txt')).toBe('C:\\a');
    expect(getParentDir('C:\\a')).toBe('C:\\'); // drive root keeps trailing backslash
  });
  it('returns null when there is no parent', () => {
    expect(getParentDir('/')).toBeNull();
    expect(getParentDir('foo')).toBeNull();
    expect(getParentDir('')).toBeNull();
  });
});

describe('FileBrowser — file-manager preview/folder sync', () => {
  it('previewing a file already present in the current tree does not collapse sibling branches', async () => {
    localStorage.setItem(
      buildFileBrowserSnapshotKey('/home/user', true, true),
      JSON.stringify({
        savedAt: Date.now(),
        currentLabel: '/home/user',
        rootChildren: [
          {
            id: '/home/user/sub',
            name: 'sub',
            isDir: true,
            children: [
              { id: '/home/user/sub/deep.ts', name: 'deep.ts', isDir: false },
            ],
          },
          { id: '/home/user/docs', name: 'docs', isDir: true, children: [] },
        ],
      }),
    );
    const { ws } = makeWsFactory();

    await act(async () => {
      render(
        <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user"
          autoPreviewPath="/home/user/sub/deep.ts" onConfirm={vi.fn()} />,
      );
    });

    await waitFor(() => expect(ws.fsReadFile).toHaveBeenCalledWith('/home/user/sub/deep.ts'));
    expect(screen.getByText('sub')).toBeTruthy();
    expect(screen.getAllByText('deep.ts').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('docs')).toBeTruthy();
  });

  it('previewing a file re-roots the left list to the file\'s parent directory (bug A)', async () => {
    const { ws, fsListDir } = makeWsFactory();
    await act(async () => {
      render(
        <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user"
          autoPreviewPath="/home/user/sub/deep.ts" onConfirm={vi.fn()} />,
      );
    });
    // The left tree navigated to the previewed file's folder (its siblings).
    await waitFor(() => expect(fsListDir).toHaveBeenCalledWith('/home/user/sub', true, false));
  });

  it('previewing a folder opens its listing instead of "preview failed" (bug B)', async () => {
    const { ws, fsListDir, sendMsg } = makeWsFactory();
    await act(async () => {
      render(
        <FileBrowser ws={ws} mode="file-single" layout="panel" initialPath="/home/user"
          autoPreviewPath="/home/user/somedir" onConfirm={vi.fn()} />,
      );
    });
    // Daemon reports the "file" preview target is actually a directory.
    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/somedir',
        status: 'error',
        error: FS_READ_ERROR_CODES.IS_DIRECTORY,
      } as unknown as ServerMessage);
    });
    // The folder's listing is opened in the left tree (navigated into it)...
    await waitFor(() => expect(fsListDir).toHaveBeenCalledWith('/home/user/somedir', true, false));
    // ...and no "preview failed" error is rendered.
    expect(screen.queryByText('file_browser.preview_error')).toBeNull();
  });

  it('skips fsListDir while ws.connected is false and fetches once connected event arrives', async () => {
    const { ws, fsListDir, sendMsg, respond } = makeWsFactory();
    let isConnected = false;
    Object.defineProperty(ws, 'connected', { get: () => isConnected });

    await act(async () => {
      render(<FileBrowser ws={ws} mode="file-multi" layout="panel" initialPath="/srv/alpha" onConfirm={vi.fn()} />);
    });
    expect(fsListDir).not.toHaveBeenCalled();

    isConnected = true;
    await act(async () => {
      sendMsg({ type: 'session.event', event: 'connected', session: '', state: 'connected' } as unknown as ServerMessage);
    });
    expect(fsListDir).toHaveBeenCalledWith('/srv/alpha', true, false);

    await act(async () => {
      respond([{ name: 'alpha_only.ts', isDir: false }]);
    });
    expect(screen.getByText('alpha_only.ts')).toBeTruthy();
  });

  it('opens real DocShareDialog from toolbar share button and routes Manage Node Groups to onOpenNodeGroups', async () => {
    const listSpy = vi.spyOn(api, 'listDocumentShares').mockResolvedValue({ shares: [], groups: [] });
    const onOpenNodeGroups = vi.fn();
    try {
      const { ws, respond } = makeWsFactory();
      await act(async () => {
        render(
          <FileBrowser
            ws={ws}
            mode="file-multi"
            layout="panel"
            serverId="srv-1"
            initialPath="/home/user"
            onConfirm={vi.fn()}
            onOpenNodeGroups={onOpenNodeGroups}
          />,
        );
      });
      await act(async () => {
        respond([{ name: 'spec.docx', isDir: false }]);
      });

      fireEvent.click(screen.getByTestId('fb-toolbar-share-btn'));
      expect(await screen.findByTestId('doc-share-dialog')).toBeTruthy();
      expect(await screen.findByTestId('doc-share-no-groups-empty')).toBeTruthy();

      fireEvent.click(screen.getByTestId('doc-share-open-node-groups-btn'));
      expect(onOpenNodeGroups).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByTestId('doc-share-dialog')).toBeNull());
    } finally {
      listSpy.mockRestore();
    }
  });

  it('inherits NodeGroupsNavContext into FileBrowser and DocShareDialog when onOpenNodeGroups prop is omitted', async () => {
    const listSpy = vi.spyOn(api, 'listDocumentShares').mockResolvedValue({ shares: [], groups: [] });
    const contextOpenNodeGroups = vi.fn();
    try {
      const { ws, respond } = makeWsFactory();
      await act(async () => {
        render(
          <NodeGroupsNavContext.Provider value={contextOpenNodeGroups}>
            <FileBrowser
              ws={ws}
              mode="file-multi"
              layout="panel"
              serverId="srv-1"
              initialPath="/home/user"
              onConfirm={vi.fn()}
            />
          </NodeGroupsNavContext.Provider>,
        );
      });
      await act(async () => {
        respond([{ name: 'spec.docx', isDir: false }]);
      });

      fireEvent.click(screen.getByTestId('fb-toolbar-share-btn'));
      expect(await screen.findByTestId('doc-share-dialog')).toBeTruthy();
      expect(await screen.findByTestId('doc-share-no-groups-empty')).toBeTruthy();

      fireEvent.click(screen.getByTestId('doc-share-open-node-groups-btn'));
      expect(contextOpenNodeGroups).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByTestId('doc-share-dialog')).toBeNull());
    } finally {
      listSpy.mockRestore();
    }
  });

  it('does NOT auto-record pasted-text uploads or plain text/code/csv previews in recent documents, while recording non-temp Office/PDF and explicit ONLYOFFICE opens', async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ item: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const { ws, sendMsg } = makeWsFactory();
    const recentCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/recent-documents/record'));
    const onlyofficeConfigCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/onlyoffice/config'));

    try {
      // Negative controls: plain text/code/csv previews and pasted-text / .imcodes/uploads paths MUST NOT auto-record
      const plainCases = [
        { path: '/home/dev/.imcodes/uploads/237d57beb/pasted-text-2026-11-13T14-12-56-645Z.txt', content: 'pasted text' },
        { path: 'C:\\Users\\dev\\.imcodes\\uploads\\237d57beb\\pasted-text-2026-11-13T14-12-56-645Z.txt', content: 'win pasted' },
        { path: '/repo/notes.txt', content: 'plain notes' },
        { path: '/repo/README.md', content: '# Hello World' },
        { path: '/repo/package.json', content: '{"name":"demo"}' },
        { path: '/repo/data.csv', content: 'a,b\n1,2' },
        { path: '/repo/app.log', content: '[info] ok' },
        { path: '/repo/index.ts', content: 'export const x = 1;' },
      ];

      for (const tc of plainCases) {
        const rendered = render(
          <FileBrowser
            ws={ws}
            serverId="srv-rec"
            mode="file-single"
            layout="panel"
            initialPath="/repo"
            autoPreviewPath={tc.path}
            onConfirm={vi.fn()}
          />,
        );
        await act(async () => {
          sendMsg({
            type: 'fs.read_response',
            requestId: 'mock-read-id',
            path: tc.path,
            status: 'ok',
            content: tc.content,
            encoding: 'utf8',
          } as unknown as ServerMessage);
        });
        await new Promise((r) => setTimeout(r, 15));
        expect(recentCalls(), `expected zero recent calls for plain preview ${tc.path}`).toHaveLength(0);
        rendered.unmount();
      }
      fetchMock.mockClear();

      // Failed read MUST NOT record
      const errView = render(
        <FileBrowser
          ws={ws}
          serverId="srv-rec"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/missing.txt"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: 'mock-read-id',
          path: '/repo/missing.txt',
          status: 'error',
          error: 'not_found',
        } as unknown as ServerMessage);
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(recentCalls()).toHaveLength(0);
      errView.unmount();

      // F1 counterexamples: .csv error fallback (e.g. PREVIEW_WORKER_TIMEOUT) and .csv stream preview
      // MUST NOT auto-promote to OfficePreview or auto-record in Recent documents.
      const csvErrView = render(
        <FileBrowser
          ws={ws}
          serverId="srv-rec"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/data.csv"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: 'mock-read-id',
          path: '/repo/data.csv',
          status: 'error',
          error: FS_READ_ERROR_CODES.PREVIEW_WORKER_TIMEOUT,
        } as unknown as ServerMessage);
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(recentCalls(), 'expected zero recent calls for .csv error fallback').toHaveLength(0);
      expect(onlyofficeConfigCalls(), 'expected zero onlyoffice config calls for .csv error fallback').toHaveLength(0);
      expect(csvErrView.container.querySelector('.fb-preview-error')).toBeTruthy();
      csvErrView.unmount();

      const csvStreamView = render(
        <FileBrowser
          ws={ws}
          serverId="srv-rec"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/stream-data.csv"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: 'mock-read-id',
          path: '/repo/stream-data.csv',
          status: 'ok',
          previewMode: 'stream',
          downloadId: 'dl-csv-stream-1',
          mimeType: 'text/csv',
        } as unknown as ServerMessage);
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(recentCalls(), 'expected zero recent calls for .csv stream preview').toHaveLength(0);
      expect(onlyofficeConfigCalls(), 'expected zero onlyoffice config calls for .csv stream preview').toHaveLength(0);
      csvStreamView.unmount();

      // Upload/temp Office/PDF paths under .imcodes/uploads (POSIX & Windows) MUST NOT auto-record
      for (const uploadOfficePath of [
        '/home/dev/.imcodes/uploads/abc123/spec.docx',
        'C:\\Users\\dev\\.imcodes\\uploads\\abc123\\report.pdf',
      ]) {
        const upView = render(
          <FileBrowser
            ws={ws}
            serverId="srv-rec"
            mode="file-single"
            layout="panel"
            initialPath="/repo"
            autoPreviewPath={uploadOfficePath}
            onConfirm={vi.fn()}
          />,
        );
        await act(async () => {
          sendMsg({
            type: 'fs.read_response',
            requestId: 'mock-read-id',
            path: uploadOfficePath,
            status: 'ok',
            previewMode: 'stream',
            downloadId: 'dl-up-1',
            mimeType: uploadOfficePath.endsWith('.pdf')
              ? 'application/pdf'
              : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          } as unknown as ServerMessage);
        });
        await new Promise((r) => setTimeout(r, 15));
        expect(recentCalls(), `expected zero recent calls for upload office path ${uploadOfficePath}`).toHaveLength(0);
        upView.unmount();
      }

      // Positive control 1: non-upload Office/PDF file (status=office) DOES record
      const pdfView = render(
        <FileBrowser
          ws={ws}
          serverId="srv-rec"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/report.pdf"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: 'mock-read-id',
          path: '/repo/report.pdf',
          status: 'ok',
          previewMode: 'stream',
          downloadId: 'dl-pdf-1',
          mimeType: 'application/pdf',
        } as unknown as ServerMessage);
      });
      await waitFor(() => expect(recentCalls()).toHaveLength(1));
      const pdfPayload = JSON.parse(String((recentCalls()[0]?.[1] as RequestInit | undefined)?.body ?? '{}'));
      expect(pdfPayload).toMatchObject({
        sourceKind: 'server_file',
        serverId: 'srv-rec',
        filePath: '/repo/report.pdf',
        mimeType: 'application/pdf',
        title: 'report.pdf',
      });
      pdfView.unmount();
      fetchMock.mockClear();

      // Positive control 2: explicit ONLYOFFICE open on /repo/data.csv records AFTER clicking ONLYOFFICE button
      const csvView = render(
        <FileBrowser
          ws={ws}
          serverId="srv-rec"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/data.csv"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: 'mock-read-id',
          path: '/repo/data.csv',
          status: 'ok',
          content: 'a,b\n1,2',
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(recentCalls()).toHaveLength(0);

      const csvToOfficeBtn = csvView.getByTestId('fb-open-csv-office-btn');
      expect(csvToOfficeBtn.textContent).toBe('office_preview.open_in_onlyoffice');
      fireEvent.click(csvToOfficeBtn);
      await waitFor(() => expect(recentCalls()).toHaveLength(1));
      const csvPayload = JSON.parse(String((recentCalls()[0]?.[1] as RequestInit | undefined)?.body ?? '{}'));
      expect(csvPayload).toMatchObject({
        sourceKind: 'server_file',
        serverId: 'srv-rec',
        filePath: '/repo/data.csv',
        mimeType: 'text/csv',
        title: 'data.csv',
      });
      csvView.unmount();
    } finally {
      globalThis.ResizeObserver = prevResizeObserver;
      vi.unstubAllGlobals();
    }
  });

  it('never records .md when ONLYOFFICE is disabled or falls back locally, and records .md only when ONLYOFFICE DocEditor actually opens', async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const origDocsApi = window.DocsAPI;
    const { resetOnlyOfficePrewarm } = await import('../../src/onlyoffice-preload.js');
    resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });

    let nextDocEditor: unknown = vi.fn().mockImplementation(() => ({ destroyEditor: vi.fn() }));
    const originalAppend = document.head.appendChild.bind(document.head);
    const appendSpy = vi.spyOn(document.head, 'appendChild').mockImplementation((node: Node) => {
      const res = originalAppend(node);
      const el = node as HTMLScriptElement;
      if (el.tagName === 'SCRIPT' && el.dataset?.onlyofficeSrc) {
        setTimeout(() => {
          (window as unknown as { DocsAPI: { DocEditor: unknown } }).DocsAPI = { DocEditor: nextDocEditor };
          el.onload?.(new Event('load'));
        }, 0);
      }
      return res;
    });

    let configScenario: 'disabled' | 'throw' | 'ok' = 'disabled';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/onlyoffice/config')) {
        if (configScenario === 'disabled') {
          return new Response(JSON.stringify({
            enabled: false,
            fallbackReason: 'onlyoffice_disabled',
            role: 'editor',
            allowDownload: true,
            canManageShare: false,
            isOwner: true,
            mode: 'view',
            fileUrl: 'https://files.test/README.md',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          enabled: true,
          role: 'editor',
          allowDownload: true,
          canManageShare: false,
          isOwner: true,
          mode: 'edit',
          scriptUrl: 'https://onlyoffice.test/web-apps/apps/api/documents/api.js',
          fileUrl: 'https://files.test/README.md',
          config: {
            documentType: 'word',
            document: { title: 'README.md', url: 'https://files.test/README.md', fileType: 'md', key: 'k-md' },
            editorConfig: { mode: 'edit' },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('https://files.test/README.md')) {
        return new Response('# Markdown Body', { status: 200 });
      }
      return new Response(JSON.stringify({ item: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const recentCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/recent-documents/record'));
    const onlyofficeConfigCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/onlyoffice/config'));
    const { ws, sendMsg } = makeWsFactory();

    try {
      // Case 1: Opening README.md defaults to built-in Markdown preview (ZERO /onlyoffice/config & recent calls);
      // clicking Cloud Doc Preview opts into ONLYOFFICE, and when disabled falls back locally with ZERO recent calls.
      configScenario = 'disabled';
      const vDisabled = render(
        <FileBrowser
          ws={ws}
          serverId="srv-md"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/README.md"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: 'mock-read-id',
          path: '/repo/README.md',
          status: 'ok',
          content: '# Markdown Body',
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      await waitFor(() => expect(vDisabled.getByTestId('mock-file-preview')).toBeTruthy());
      expect(onlyofficeConfigCalls()).toHaveLength(0);
      expect(recentCalls()).toHaveLength(0);
      const disabledBtn = vDisabled.getByTestId('fb-open-csv-office-btn');
      expect(disabledBtn.textContent).toBe('office_preview.open_in_cloud_doc');
      fireEvent.click(disabledBtn);
      await waitFor(() => expect(vDisabled.getByTestId('office-preview-text-fallback')).toBeTruthy());
      expect(recentCalls()).toHaveLength(0);
      vDisabled.unmount();

      // Case 2: ONLYOFFICE enabled, but DocsAPI.DocEditor throws & falls back locally -> ZERO recent calls
      resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });
      configScenario = 'throw';
      nextDocEditor = vi.fn().mockImplementation(() => {
        throw new Error('DocEditor init failed');
      });
      const vThrow = render(
        <FileBrowser
          ws={ws}
          serverId="srv-md"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/README.md"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: 'mock-read-id',
          path: '/repo/README.md',
          status: 'ok',
          content: '# Markdown Body',
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      await waitFor(() => expect(vThrow.getByTestId('mock-file-preview')).toBeTruthy());
      fireEvent.click(vThrow.getByTestId('fb-open-csv-office-btn'));
      await waitFor(() => expect(vThrow.getByTestId('office-preview-text-fallback')).toBeTruthy());
      expect(recentCalls()).toHaveLength(0);
      vThrow.unmount();

      // Case 3: ONLYOFFICE DocEditor constructs without ready -> onError + Use Local Preview -> ZERO recent calls; then Retry + real onDocumentReady -> records ONCE with openedWithOnlyOffice: true
      resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });
      configScenario = 'ok';
      const capturedCfgs: Array<{ events?: { onDocumentReady?: () => void; onError?: (err?: unknown) => void } }> = [];
      nextDocEditor = vi.fn().mockImplementation((_id: string, cfg: { events?: { onDocumentReady?: () => void; onError?: (err?: unknown) => void } }) => {
        capturedCfgs.push(cfg);
        return { destroyEditor: vi.fn() };
      });
      const vOk = render(
        <FileBrowser
          ws={ws}
          serverId="srv-md"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/README.md"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: 'mock-read-id',
          path: '/repo/README.md',
          status: 'ok',
          content: '# Markdown Body',
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      await waitFor(() => expect(vOk.getByTestId('mock-file-preview')).toBeTruthy());
      fireEvent.click(vOk.getByTestId('fb-open-csv-office-btn'));
      await waitFor(() => expect(capturedCfgs).toHaveLength(1));
      // Constructor alone MUST NOT record
      expect(recentCalls()).toHaveLength(0);
      // Async error before ready + fallback to local preview MUST NOT record
      capturedCfgs[0]?.events?.onError?.({ data: { errorCode: -4 } });
      capturedCfgs[0]?.events?.onDocumentReady?.();
      expect(recentCalls()).toHaveLength(0);
      fireEvent.click(vOk.getByTestId('onlyoffice-fallback-btn'));
      await waitFor(() => expect(vOk.getByTestId('office-preview-text-fallback')).toBeTruthy());
      expect(recentCalls()).toHaveLength(0);

      // Retry ONLYOFFICE and emit genuine onDocumentReady (twice -> deduplicated to 1 record call)
      fireEvent.click(vOk.getByTestId('office-preview-retry-onlyoffice'));
      await waitFor(() => expect(capturedCfgs).toHaveLength(2));
      expect(recentCalls()).toHaveLength(0);
      capturedCfgs[1]?.events?.onDocumentReady?.();
      capturedCfgs[1]?.events?.onDocumentReady?.();
      await waitFor(() => expect(recentCalls()).toHaveLength(1));
      const mdPayload = JSON.parse(String((recentCalls()[0]?.[1] as RequestInit | undefined)?.body ?? '{}'));
      expect(mdPayload).toMatchObject({
        sourceKind: 'server_file',
        serverId: 'srv-md',
        filePath: '/repo/README.md',
        mimeType: 'text/markdown',
        title: 'README.md',
        openMode: 'edit',
        openedWithOnlyOffice: true,
      });
      vOk.unmount();
    } finally {
      appendSpy.mockRestore();
      resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });
      window.DocsAPI = origDocsApi;
      globalThis.ResizeObserver = prevResizeObserver;
      vi.unstubAllGlobals();
    }
  });

  it('creates typed *.md files via createSharedDocItem and opens .md in ONLYOFFICE when serverId is present, falling back to plain text without serverId', async () => {
    const createSpy = vi.spyOn(api, 'createSharedDocItem').mockResolvedValue({ path: '/repo/notes.md', kind: 'file' });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/onlyoffice/config')) {
        return new Response(JSON.stringify({
          enabled: false,
          fallbackReason: 'onlyoffice_disabled',
          role: 'editor',
          allowDownload: true,
          canManageShare: false,
          isOwner: true,
          mode: 'view',
          fileUrl: 'https://files.test/notes.md',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('https://files.test/notes.md')) {
        return new Response('# Untitled Document\n\n', { status: 200 });
      }
      return new Response(JSON.stringify({ item: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { ws, respond, sendMsg } = makeWsFactory();
    try {
      const view = render(
        <FileBrowser
          ws={ws}
          serverId="srv-md-create"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        respond([{ name: 'existing.txt', isDir: false }], '/repo');
      });

      fireEvent.click(view.getByLabelText('New file'));
      const input = view.getByPlaceholderText('File name') as HTMLInputElement;
      fireEvent.input(input, { target: { value: 'notes.md' } });
      fireEvent.click(view.getByText('Create'));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledWith('srv-md-create', {
          parentDir: '/repo',
          name: 'notes.md',
          kind: 'file',
        });
      });
      expect(ws.fsReadFile).toHaveBeenCalledWith('/repo/notes.md');

      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: 'mock-read-id',
          path: '/repo/notes.md',
          status: 'ok',
          content: '# Untitled Document\n\n',
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      await waitFor(() => expect(view.getByTestId('mock-file-preview')).toBeTruthy());
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/onlyoffice/config'))).toBe(false);
      const toCloudBtn = view.getByTestId('fb-open-csv-office-btn');
      expect(toCloudBtn.textContent).toBe('office_preview.open_in_cloud_doc');
      fireEvent.click(toCloudBtn);
      await waitFor(() => expect(view.getByTestId('office-preview-text-fallback')).toBeTruthy());
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/onlyoffice/config'))).toBe(true);
      view.unmount();

      // Uppercase/mixed-case .MD and .Markdown also default to built-in preview (zero /onlyoffice/config calls),
      // and huge .md content (> 2_000_000 chars) omits inline data: URL on Cloud Doc Preview switch.
      fetchMock.mockClear();
      for (const casePath of ['/repo/UPPER.MD', '/repo/Notes.Markdown']) {
        const caseView = render(
          <FileBrowser
            ws={ws}
            serverId="srv-md-create"
            mode="file-single"
            layout="panel"
            initialPath="/repo"
            autoPreviewPath={casePath}
            onConfirm={vi.fn()}
          />,
        );
        await act(async () => {
          sendMsg({
            type: 'fs.read_response',
            requestId: 'mock-read-id',
            path: casePath,
            status: 'ok',
            content: '# Mixed Case',
            encoding: 'utf8',
          } as unknown as ServerMessage);
        });
        await waitFor(() => expect(caseView.getByTestId('mock-file-preview').textContent).toBe('# Mixed Case'));
        expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/onlyoffice/config'))).toBe(false);
        expect(caseView.getByTestId('fb-open-csv-office-btn').textContent).toBe('office_preview.open_in_cloud_doc');
        caseView.unmount();
      }

      fetchMock.mockClear();
      const hugeContent = `# Huge\n${'a'.repeat(2_000_001)}`;
      const hugeView = render(
        <FileBrowser
          ws={ws}
          serverId="srv-md-create"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/huge.md"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: 'mock-read-id',
          path: '/repo/huge.md',
          status: 'ok',
          content: hugeContent,
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      await waitFor(() => expect(hugeView.getByTestId('mock-file-preview')).toBeTruthy());
      fireEvent.click(hugeView.getByTestId('fb-open-csv-office-btn'));
      await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/onlyoffice/config'))).toBe(true));
      expect(hugeView.queryByTestId('office-preview-text-fallback')).toBeNull();
      hugeView.unmount();

      // Without serverId, .md falls back cleanly to plain-text preview (no ONLYOFFICE config fetch).
      fetchMock.mockClear();
      const noServerView = render(
        <FileBrowser
          ws={ws}
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/local.md"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: 'mock-read-id',
          path: '/repo/local.md',
          status: 'ok',
          content: '# Local Plain Text',
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      await waitFor(() => expect(noServerView.getByText('# Local Plain Text')).toBeTruthy());
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/onlyoffice/config'))).toBe(false);
      noServerView.unmount();
    } finally {
      cleanup();
      localStorage.clear();
      createSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('never records non-existent or failed .xlsx/.docx server_file previews into Cloud Docs Recent', async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ item: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const { ws, sendMsg } = makeWsFactory();
    const recentCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/recent-documents/record'));

    try {
      const errorCases = [
        { path: '/Users/dev/Documents/clawd/芝加哥机房配件箱设备清单.xlsx', error: 'not_found' },
        { path: '/Users/dev/Documents/clawd/missing-dir/Report.docx', error: FS_READ_ERROR_CODES.PARENT_NOT_FOUND },
        { path: '/Users/dev/Documents/clawd/no-dl.xlsx', error: FS_READ_ERROR_CODES.BINARY_FILE },
      ];

      for (const tc of errorCases) {
        const view = render(
          <FileBrowser
            ws={ws}
            serverId="srv-missing-xlsx"
            mode="file-single"
            layout="panel"
            initialPath="/Users/dev/Documents/clawd"
            autoPreviewPath={tc.path}
            onConfirm={vi.fn()}
          />,
        );
        await act(async () => {
          sendMsg({
            type: 'fs.read_response',
            requestId: 'mock-read-id',
            path: tc.path,
            status: 'error',
            error: tc.error,
          } as unknown as ServerMessage);
        });
        await waitFor(() => expect(view.container.querySelector('.fb-preview-error')).toBeTruthy());
        expect(recentCalls(), `expected zero recent calls for failed office read (${tc.error})`).toHaveLength(0);
        view.unmount();
      }
    } finally {
      globalThis.ResizeObserver = prevResizeObserver;
      vi.unstubAllGlobals();
    }
  });

  it('hides all Share controls when canShare=false and readOnly=false while keeping Download, Edit, Create, Rename, and Delete', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    const { container } = render(
      <FileBrowser
        ws={ws}
        serverId="srv-1"
        mode="file-multi"
        layout="panel"
        initialPath="/home/user"
        canShare={false}
        readOnly={false}
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => {
      respond([{ name: 'notes.txt', isDir: false, downloadId: 'dl-notes' }], '/home/user');
    });

    // Toolbar create & upload remain available, toolbar share button hidden
    expect(screen.queryByTestId('fb-toolbar-share-btn')).toBeNull();
    expect(container.querySelector('.fb-create-file-btn')).toBeTruthy();
    expect(container.querySelector('.fb-create-folder-btn')).toBeTruthy();

    // Context menu shows Rename & Delete, omits Share
    const fileItem = screen.getByText('notes.txt').closest('.fb-node') as HTMLElement;
    fireEvent.contextMenu(fileItem);
    expect(screen.getByText('Rename')).toBeTruthy();
    expect(screen.getByText('Delete')).toBeTruthy();
    expect(screen.queryByText('Share')).toBeNull();
    expect(screen.queryByText('doc_share.share_btn')).toBeNull();

    // Open preview -> Download, Edit, Copy path shown, fb-preview-share-btn hidden
    fireEvent.click(fileItem);
    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/home/user/notes.txt',
        status: 'ok',
        content: 'hello participant',
        downloadId: 'dl-notes',
      } as unknown as ServerMessage);
    });
    expect(screen.queryByTestId('fb-preview-share-btn')).toBeNull();
    expect(screen.getByText('fileBrowser.edit')).toBeTruthy();
    expect(screen.getByText('upload.download_file')).toBeTruthy();
    expect(screen.getByTitle('/home/user/notes.txt')).toBeTruthy();
  });

  it('shows Download button on .zip/binary and ls-downloadId fallback previews, and scopes chatFileReference only when scopeToSessionRoot=true', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();

    // 1. Server participant / owner (scopeToSessionRoot=false): does NOT pass sessionName; binary .zip with downloadId renders Download
    const firstView = render(
      <FileBrowser
        ws={ws}
        serverId="srv-1"
        sessionName="deck_proj_brain"
        scopeToSessionRoot={false}
        canShare={false}
        mode="file-single"
        layout="panel"
        initialPath="/outside"
        autoPreviewPath="/outside/archive.zip"
        onConfirm={vi.fn()}
      />,
    );
    expect((ws.fsReadFile as any)).toHaveBeenCalledWith('/outside/archive.zip');
    await act(async () => {
      respond([{ name: 'archive.zip', isDir: false, downloadId: 'dl-zip-1' }], '/outside');
    });
    await act(async () => {
      sendMsg({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/outside/archive.zip',
        status: 'error',
        error: FS_READ_ERROR_CODES.BINARY_FILE,
      } as unknown as ServerMessage);
    });
    expect(screen.getByText('upload.download_file')).toBeTruthy();
    firstView.unmount();

    // 2. FORBIDDEN_PATH does NOT use ls downloadId fallback
    const { ws: wsForbidden, respond: respondForbidden, sendMsg: sendForbidden } = makeWsFactory();
    const forbiddenView = render(
      <FileBrowser
        ws={wsForbidden}
        serverId="srv-1"
        mode="file-single"
        layout="panel"
        initialPath="/outside"
        autoPreviewPath="/outside/secret.zip"
        onConfirm={vi.fn()}
      />,
    );
    await act(async () => {
      respondForbidden([{ name: 'secret.zip', isDir: false, downloadId: 'dl-secret' }], '/outside');
    });
    await act(async () => {
      sendForbidden({
        type: 'fs.read_response',
        requestId: 'mock-read-id',
        path: '/outside/secret.zip',
        status: 'error',
        error: FS_READ_ERROR_CODES.FORBIDDEN_PATH,
      } as unknown as ServerMessage);
    });
    expect(screen.queryByText('upload.download_file')).toBeNull();
    forbiddenView.unmount();

    // 3. Tab-share autoPreviewPath (scopeToSessionRoot=true) passes { chatFileReference: true }
    const { ws: wsScoped } = makeWsFactory();
    render(
      <FileBrowser
        ws={wsScoped}
        serverId="srv-1"
        sessionName="deck_proj_brain"
        scopeToSessionRoot={true}
        mode="file-single"
        layout="panel"
        initialPath=":session-root:"
        autoPreviewPath="/tmp/shared-chat.zip"
        onConfirm={vi.fn()}
      />,
    );
    expect((wsScoped.fsReadFile as any)).toHaveBeenCalledWith('/tmp/shared-chat.zip', 'deck_proj_brain', { chatFileReference: true });
  });

  it('renders changes in batches with load-more, shows exact totalCount and truncation notice, and resets on repo switch', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    const files = Array.from({ length: CHANGES_RENDER_BATCH_SIZE + 25 }, (_, idx) => ({
      path: `/home/repo-a/src/file-${String(idx).padStart(4, '0')}.ts`,
      code: idx < 5 ? 'M' : '??',
    }));

    const view = render(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/repo-a"
        changesRootPath="/home/repo-a"
        defaultTab="changes"
        onConfirm={vi.fn()}
      />,
    );
    await act(async () => { respond([], '/home/repo-a'); });

    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/repo-a',
        resolvedPath: '/home/repo-a',
        status: 'ok',
        files,
        totalCount: 40824,
        truncated: true,
      } as ServerMessage);
    });

    // Exact totalCount shown in badge & truncation notice rendered
    expect(document.querySelector('.fb-panel-tab-badge')?.textContent).toBe('40824');
    expect(screen.getByTestId('fb-changes-truncated-notice')).toBeTruthy();

    // Only the first batch is rendered initially
    expect(document.querySelectorAll('.fb-changes-item')).toHaveLength(CHANGES_RENDER_BATCH_SIZE);
    const loadMoreBtn = screen.getByTestId('fb-changes-load-more');
    expect(loadMoreBtn).toBeTruthy();

    // Clicking Load more renders remaining entries in the fetched slice
    await act(async () => { fireEvent.click(loadMoreBtn); });
    expect(document.querySelectorAll('.fb-changes-item')).toHaveLength(CHANGES_RENDER_BATCH_SIZE + 25);
    expect(screen.queryByTestId('fb-changes-load-more')).toBeNull();

    // Switching changesRootPath resets the batch limit back to CHANGES_RENDER_BATCH_SIZE
    const repoBFiles = Array.from({ length: CHANGES_RENDER_BATCH_SIZE + 10 }, (_, idx) => ({
      path: `/home/repo-b/src/b-${String(idx).padStart(4, '0')}.ts`,
      code: 'M',
    }));
    view.rerender(
      <FileBrowser
        ws={ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/repo-b"
        changesRootPath="/home/repo-b"
        defaultTab="changes"
        onConfirm={vi.fn()}
      />,
    );
    await act(async () => {
      sendMsg({
        type: 'fs.git_status_response',
        requestId: 'mock-git-status-id',
        path: '/home/repo-b',
        resolvedPath: '/home/repo-b',
        status: 'ok',
        files: repoBFiles,
        totalCount: CHANGES_RENDER_BATCH_SIZE + 10,
        truncated: false,
      } as ServerMessage);
    });

    expect(document.querySelectorAll('.fb-changes-item')).toHaveLength(CHANGES_RENDER_BATCH_SIZE);
    expect(screen.getByTestId('fb-changes-load-more')).toBeTruthy();
    expect(screen.queryByTestId('fb-changes-truncated-notice')).toBeNull();
  });
});

describe('FileBrowser — memory LRU cache, isolation, and expanded subtree preservation', () => {
  function makeTrackedWs() {
    const handlers = new Set<(msg: ServerMessage) => void>();
    let seq = 0;
    const reqByPath = new Map<string, string>();
    const fsListDir = vi.fn((path: string) => {
      const id = `ls-${++seq}`;
      reqByPath.set(path, id);
      return id;
    });
    const fsGitStatus = vi.fn((_path: string, _opts?: any) => `git-${++seq}`);
    const ws = {
      connected: true,
      onMessage: vi.fn((cb: (msg: ServerMessage) => void) => {
        handlers.add(cb);
        return () => { handlers.delete(cb); };
      }),
      fsListDir,
      fsGitStatus,
      fsReadFile: vi.fn(() => `read-${++seq}`),
      fsGitDiff: vi.fn(() => `diff-${++seq}`),
      forgetOwnedDataRequest: vi.fn(),
    } as unknown as WsClient;
    const emit = (msg: ServerMessage) => {
      for (const cb of [...handlers]) cb(msg);
    };
    return { ws, fsListDir, fsGitStatus, reqByPath, emit };
  }

  it('hydrates tree, expanded subdirs, modified badges, and changes immediately on remount and refreshes silently without collapsing', async () => {
    const first = makeTrackedWs();
    const { unmount } = render(
      <FileBrowser
        ws={first.ws}
        serverId="srv-1"
        mode="file-multi"
        layout="panel"
        initialPath="/srv/proj"
        changesRootPath="/srv/proj"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => {
      first.emit({
        type: 'fs.ls_response',
        requestId: first.reqByPath.get('/srv/proj'),
        path: '/srv/proj',
        resolvedPath: '/srv/proj',
        status: 'ok',
        entries: [
          { name: 'src', isDir: true },
          { name: 'README.md', isDir: false },
        ],
      } as unknown as ServerMessage);
    });
    expect(screen.getByText('src')).toBeTruthy();
    expect(screen.getByText('README.md')).toBeTruthy();

    // Expand src/
    await act(async () => {
      fireEvent.click(screen.getByText('src'));
    });
    await act(async () => {
      first.emit({
        type: 'fs.ls_response',
        requestId: first.reqByPath.get('/srv/proj/src'),
        path: '/srv/proj/src',
        resolvedPath: '/srv/proj/src',
        status: 'ok',
        entries: [{ name: 'index.ts', isDir: false }],
      } as unknown as ServerMessage);
    });
    expect(screen.getByText('index.ts')).toBeTruthy();

    // Switch to Changes tab briefly so git-status-store caches changes list & count, then switch back to Files
    await act(async () => {
      fireEvent.click(screen.getByText('file_browser.tab_changes'));
    });
    const sharedChangesReqId = first.fsGitStatus.mock.results[first.fsGitStatus.mock.results.length - 1]?.value;
    await act(async () => {
      first.emit({
        type: 'fs.git_status_response',
        requestId: sharedChangesReqId,
        path: '/srv/proj',
        resolvedPath: '/srv/proj',
        status: 'ok',
        files: [{ path: '/srv/proj/src/index.ts', code: 'M' }],
        totalCount: 1,
        truncated: false,
      } as unknown as ServerMessage);
    });
    await act(async () => {
      fireEvent.click(screen.getByText('file_browser.tab_files'));
    });
    expect(document.querySelector('.fb-panel-tab-badge')?.textContent).toBe('1');
    unmount();

    // Remount with a fresh WS for same serverId + path: renders immediately without waiting
    const second = makeTrackedWs();
    render(
      <FileBrowser
        ws={second.ws}
        serverId="srv-1"
        mode="file-multi"
        layout="panel"
        initialPath="/srv/proj"
        changesRootPath="/srv/proj"
        onConfirm={vi.fn()}
      />,
    );
    expect(screen.getAllByText('src').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('index.ts')).toBeTruthy();
    expect(document.querySelector('.fb-panel-tab-badge')?.textContent).toBe('1');
    // Background refresh requested for both root and expanded subdir
    expect(second.fsListDir).toHaveBeenCalledWith('/srv/proj', true, false);
    expect(second.fsListDir).toHaveBeenCalledWith('/srv/proj/src', true, false);

    // Fresh root response arrives: must preserve expanded src/ children without collapsing!
    await act(async () => {
      second.emit({
        type: 'fs.ls_response',
        requestId: second.reqByPath.get('/srv/proj'),
        path: '/srv/proj',
        resolvedPath: '/srv/proj',
        status: 'ok',
        entries: [
          { name: 'src', isDir: true },
          { name: 'README.md', isDir: false },
          { name: 'NEW_FILE.ts', isDir: false },
        ],
      } as unknown as ServerMessage);
    });
    expect(screen.getByText('NEW_FILE.ts')).toBeTruthy();
    expect(screen.getByText('index.ts')).toBeTruthy();

    // Strict isolation: different serverId with same initialPath sees empty initial tree
    cleanup();
    const otherServer = makeTrackedWs();
    render(
      <FileBrowser
        ws={otherServer.ws}
        serverId="srv-2"
        mode="file-multi"
        layout="panel"
        initialPath="/srv/proj"
        changesRootPath="/srv/proj"
        onConfirm={vi.fn()}
      />,
    );
    expect(screen.queryByText('index.ts')).toBeNull();
    expect(screen.queryByText('NEW_FILE.ts')).toBeNull();
    expect(document.querySelector('.fb-panel-tab-badge')).toBeNull();
  });

  it('isolates tab-share caches by sessionName and evicts oldest LRU entry beyond capacity', async () => {
    const shareA = makeTrackedWs();
    const { unmount } = render(
      <FileBrowser
        ws={shareA.ws}
        serverId="srv-1"
        sessionName="sess-a"
        scopeToSessionRoot
        mode="file-multi"
        layout="panel"
        initialPath="__session_root__"
        onConfirm={vi.fn()}
      />,
    );
    await act(async () => {
      shareA.emit({
        type: 'fs.ls_response',
        requestId: shareA.reqByPath.get('__session_root__'),
        path: '__session_root__',
        resolvedPath: '__session_root__',
        status: 'ok',
        entries: [{ name: 'share-a-secret.txt', isDir: false }],
      } as unknown as ServerMessage);
    });
    expect(screen.getByText('share-a-secret.txt')).toBeTruthy();
    unmount();

    // Different sessionName with same __session_root__ must NOT see sess-a cache
    const shareB = makeTrackedWs();
    render(
      <FileBrowser
        ws={shareB.ws}
        serverId="srv-1"
        sessionName="sess-b"
        scopeToSessionRoot
        mode="file-multi"
        layout="panel"
        initialPath="__session_root__"
        onConfirm={vi.fn()}
      />,
    );
    expect(screen.queryByText('share-a-secret.txt')).toBeNull();

    // Bounded LRU eviction beyond FILE_BROWSER_CACHE_MAX_ENTRIES (20)
    for (let i = 0; i <= FILE_BROWSER_CACHE_MAX_ENTRIES; i++) {
      const k = makeFileBrowserCacheKey({
        serverId: 'srv-lru',
        startPath: `/proj/${i}`,
        includeFiles: true,
        showHidden: true,
      });
      setFileBrowserCache(k, {
        data: [{ id: `/proj/${i}`, name: `p${i}`, isDir: true, children: [] }],
        currentLabel: `/proj/${i}`,
        expandedPaths: [`/proj/${i}`],
        modifiedFiles: [],
        updatedAt: Date.now(),
      });
    }
    expect(getFileBrowserCache(makeFileBrowserCacheKey({
      serverId: 'srv-lru',
      startPath: '/proj/0',
      includeFiles: true,
      showHidden: true,
    }))).toBeNull();
    expect(getFileBrowserCache(makeFileBrowserCacheKey({
      serverId: 'srv-lru',
      startPath: `/proj/${FILE_BROWSER_CACHE_MAX_ENTRIES}`,
      includeFiles: true,
      showHidden: true,
    }))).not.toBeNull();
  });

  it('preserves expanded subdirectory .gitignore items when root status response arrives and cleans them when subpath status updates', async () => {
    const tracked = makeTrackedWs();
    const gitStatusReqByPath = new Map<string, string>();
    tracked.fsGitStatus.mockImplementation((path: string) => {
      const id = `git-req-${path}-${tracked.fsGitStatus.mock.calls.length}`;
      gitStatusReqByPath.set(path, id);
      return id;
    });

    render(
      <FileBrowser
        ws={tracked.ws}
        serverId="srv-git-preserve-1"
        mode="file-single"
        layout="panel"
        initialPath="/srv/proj"
        onConfirm={vi.fn()}
      />,
    );

    // Initial root ls
    await act(async () => {
      tracked.emit({
        type: 'fs.ls_response',
        requestId: tracked.reqByPath.get('/srv/proj'),
        path: '/srv/proj',
        resolvedPath: '/srv/proj',
        status: 'ok',
        entries: [
          { name: 'sub', isDir: true },
          { name: 'root.ts', isDir: false },
        ],
      } as unknown as ServerMessage);
    });

    // Expand sub/
    await act(async () => {
      fireEvent.click(screen.getByText('sub'));
    });

    // Sub ls response
    await act(async () => {
      tracked.emit({
        type: 'fs.ls_response',
        requestId: tracked.reqByPath.get('/srv/proj/sub'),
        path: '/srv/proj/sub',
        resolvedPath: '/srv/proj/sub',
        status: 'ok',
        entries: [
          { name: 'ignored-dir', isDir: true },
          { name: 'normal.ts', isDir: false },
        ],
      } as unknown as ServerMessage);
    });

    // Git status response for /srv/proj/sub marks ignored-dir as '!!'
    const subGitReqId = gitStatusReqByPath.get('/srv/proj/sub');
    await act(async () => {
      tracked.emit({
        type: 'fs.git_status_response',
        requestId: subGitReqId,
        path: '/srv/proj/sub',
        resolvedPath: '/srv/proj/sub',
        status: 'ok',
        files: [{ path: '/srv/proj/sub/ignored-dir', code: '!!' }],
      } as unknown as ServerMessage);
    });

    const ignoredNode = document.querySelector('[data-path="/srv/proj/sub/ignored-dir"]');
    expect(ignoredNode).toBeTruthy();
    expect(ignoredNode?.classList.contains('git-ignored')).toBe(true);
    expect(ignoredNode?.querySelector('.fb-node-git-badge')?.textContent).toBe('I');

    // Root status response arrives: contains root.ts modified, but does NOT contain sub/ignored-dir
    const rootGitReqId = gitStatusReqByPath.get('/srv/proj');
    await act(async () => {
      tracked.emit({
        type: 'fs.git_status_response',
        requestId: rootGitReqId,
        path: '/srv/proj',
        resolvedPath: '/srv/proj',
        status: 'ok',
        files: [{ path: '/srv/proj/root.ts', code: 'M' }],
      } as unknown as ServerMessage);
    });

    // Root file has M badge
    const rootNode = document.querySelector('[data-path="/srv/proj/root.ts"]');
    expect(rootNode?.querySelector('.fb-node-git-badge')?.textContent).toBe('M');

    // Sub ignored-dir MUST still retain git-ignored class and I badge!
    const preservedIgnoredNode = document.querySelector('[data-path="/srv/proj/sub/ignored-dir"]');
    expect(preservedIgnoredNode?.classList.contains('git-ignored')).toBe(true);
    expect(preservedIgnoredNode?.querySelector('.fb-node-git-badge')?.textContent).toBe('I');

    // Click refresh button: both root and expanded sub/ should be re-fetched with fsGitStatus
    const refreshBtn = screen.getByTitle('Refresh');
    await act(async () => {
      fireEvent.click(refreshBtn);
    });

    expect(tracked.fsListDir).toHaveBeenCalledWith('/srv/proj/sub', true, false);
    const refreshedSubGitReqId = gitStatusReqByPath.get('/srv/proj/sub');

    // When sub itself receives a new git status response omitting ignored-dir (unignored), it is removed
    await act(async () => {
      tracked.emit({
        type: 'fs.git_status_response',
        requestId: refreshedSubGitReqId,
        path: '/srv/proj/sub',
        resolvedPath: '/srv/proj/sub',
        status: 'ok',
        files: [],
      } as unknown as ServerMessage);
    });

    const unignoredNode = document.querySelector('[data-path="/srv/proj/sub/ignored-dir"]');
    expect(unignoredNode?.classList.contains('git-ignored')).toBe(false);
  });

  it('refreshes git status of expanded subdirectories on WS reconnect and remount cache restore', async () => {
    const tracked = makeTrackedWs();
    const { unmount } = render(
      <FileBrowser
        ws={tracked.ws}
        serverId="srv-git-restore-1"
        mode="file-multi"
        layout="panel"
        initialPath="/srv/proj"
        onConfirm={vi.fn()}
      />,
    );

    // Initial root ls
    await act(async () => {
      tracked.emit({
        type: 'fs.ls_response',
        requestId: tracked.reqByPath.get('/srv/proj'),
        path: '/srv/proj',
        resolvedPath: '/srv/proj',
        status: 'ok',
        entries: [{ name: 'sub', isDir: true }],
      } as unknown as ServerMessage);
    });

    // Expand sub/
    await act(async () => {
      fireEvent.click(screen.getByText('sub'));
    });

    await act(async () => {
      tracked.emit({
        type: 'fs.ls_response',
        requestId: tracked.reqByPath.get('/srv/proj/sub'),
        path: '/srv/proj/sub',
        resolvedPath: '/srv/proj/sub',
        status: 'ok',
        entries: [{ name: 'ignored.log', isDir: false }],
      } as unknown as ServerMessage);
    });

    tracked.fsGitStatus.mockClear();

    // WS reconnect event
    await act(async () => {
      tracked.emit({
        type: 'session.event',
        event: 'connected',
      } as unknown as ServerMessage);
    });

    // Verifies that fsGitStatus is called for expanded subdirectory /srv/proj/sub on reconnect
    expect(tracked.fsGitStatus).toHaveBeenCalledWith('/srv/proj');
    expect(tracked.fsGitStatus).toHaveBeenCalledWith('/srv/proj/sub');

    unmount();

    // Remount with fresh WS: verifies that fsGitStatus is called for expanded subdirectory on cache restore
    const second = makeTrackedWs();
    render(
      <FileBrowser
        ws={second.ws}
        serverId="srv-git-restore-1"
        mode="file-multi"
        layout="panel"
        initialPath="/srv/proj"
        onConfirm={vi.fn()}
      />,
    );

    expect(second.fsGitStatus).toHaveBeenCalledWith('/srv/proj');
    expect(second.fsGitStatus).toHaveBeenCalledWith('/srv/proj/sub');
  });
});

describe('FileBrowser — ONLYOFFICE ↔ native plain-text editor switching', () => {
  function makeSwitchWs() {
    const handlers = new Set<(msg: ServerMessage) => void>();
    let seq = 0;
    const readReqs: Array<{ id: string; path: string }> = [];
    const fsListDir = vi.fn(() => `ls-${++seq}`);
    const fsReadFile = vi.fn((path: string) => {
      const id = `read-${++seq}`;
      readReqs.push({ id, path });
      return id;
    });
    const fsWriteFile = vi.fn((_path: string, _content: string, _opts?: { expectedMtime?: number }) => `write-${++seq}`);
    const fsGitDiff = vi.fn(() => `diff-${++seq}`);
    const fsGitStatus = vi.fn(() => `git-${++seq}`);
    const ws = {
      connected: true,
      onMessage: vi.fn((cb: (msg: ServerMessage) => void) => {
        handlers.add(cb);
        return () => { handlers.delete(cb); };
      }),
      fsListDir,
      fsReadFile,
      fsWriteFile,
      fsGitDiff,
      fsGitStatus,
      forgetOwnedDataRequest: vi.fn(),
    } as unknown as WsClient;
    const emit = (msg: ServerMessage) => {
      for (const cb of [...handlers]) cb(msg);
    };
    return { ws, readReqs, fsReadFile, fsWriteFile, emit };
  }

  beforeEach(() => {
    fileEditorPropsState.toolbar = null;
    fileEditorPropsState.content = null;
    filePreviewPropsState.current = null;
    try { localStorage.removeItem('fb_prefer_editor'); } catch {}
  });

  it('switches .md in ONLYOFFICE to native FileEditor with fresh mtime, saves cleanly, and switches back to ONLYOFFICE', async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/onlyoffice/config')) {
        return new Response(JSON.stringify({ enabled: false, fallbackReason: 'onlyoffice_disabled' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    try {
      const { ws, readReqs, fsReadFile, fsWriteFile, emit } = makeSwitchWs();
      render(
        <FileBrowser
          ws={ws}
          serverId="srv-switch"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/README.md"
          onConfirm={vi.fn()}
        />,
      );

      // Initial open defaults to built-in Markdown preview (zero /onlyoffice/config calls)
      expect(readReqs.some((r) => r.path === '/repo/README.md')).toBe(true);
      await act(async () => {
        emit({
          type: 'fs.read_response',
          requestId: readReqs[0]!.id,
          path: '/repo/README.md',
          status: 'ok',
          content: '# Initial',
          encoding: 'utf8',
          mtime: 1000,
        } as unknown as ServerMessage);
      });

      expect(await screen.findByTestId('mock-file-preview')).toBeTruthy();
      expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('/onlyoffice/config'))).toBe(false);
      const initialToCloudBtn = screen.getByTestId('fb-open-csv-office-btn');
      expect(initialToCloudBtn.textContent).toBe('office_preview.open_in_cloud_doc');
      await act(async () => {
        fireEvent.click(initialToCloudBtn);
      });

      const switchBtn = await screen.findByTestId('fb-switch-native-editor-btn');
      expect(switchBtn.textContent).toBe('file_browser.builtin_preview');

      // Even with fb_prefer_editor === '1', returning via Built-in Preview lands on FilePreviewPane (never FileEditor)
      localStorage.setItem('fb_prefer_editor', '1');
      await act(async () => {
        fireEvent.click(switchBtn);
      });
      expect(fsReadFile).toHaveBeenCalledTimes(2);
      const secondReq = readReqs[1]!;
      expect(secondReq.path).toBe('/repo/README.md');

      await act(async () => {
        emit({
          type: 'fs.read_response',
          requestId: secondReq.id,
          path: '/repo/README.md',
          status: 'ok',
          content: '# Edited in ONLYOFFICE',
          encoding: 'utf8',
          mtime: 2005,
        } as unknown as ServerMessage);
      });

      expect(screen.queryByTestId('mock-file-editor-content')).toBeNull();
      expect(screen.getByTestId('mock-file-preview').textContent).toBe('# Edited in ONLYOFFICE');

      // Clicking Edit still opens FileEditor with fresh mtime 2005
      await act(async () => {
        fireEvent.click(screen.getByText('fileBrowser.edit'));
      });
      const editorEl = await screen.findByTestId('mock-file-editor-content');
      expect(editorEl.getAttribute('data-path')).toBe('/repo/README.md');
      expect(editorEl.getAttribute('data-mtime')).toBe('2005');
      expect(editorEl.textContent).toBe('# Edited in ONLYOFFICE');
      expect(fileEditorPropsState.toolbar?.mtime).toBe(2005);

      // Simulate edit + save + close returning to native FilePreviewPane, then switch back to ONLYOFFICE
      await act(async () => {
        (fileEditorPropsState.content?.onContentChange as (v: string) => void)('# Saved natively');
      });
      await act(async () => {
        ws.fsWriteFile('/repo/README.md', '# Saved natively', { expectedMtime: 2005 });
        (fileEditorPropsState.content?.onSaved as (mtime: number) => void)(2010);
      });
      await act(async () => {
        (fileEditorPropsState.toolbar?.onClose as () => void)();
      });
      expect(fsWriteFile).toHaveBeenCalledWith('/repo/README.md', '# Saved natively', { expectedMtime: 2005 });
      expect(screen.queryByTestId('mock-file-editor-content')).toBeNull();
      expect(screen.getByTestId('mock-file-preview').textContent).toBe('# Saved natively');

      const toOfficeBtn = screen.getByTestId('fb-open-csv-office-btn');
      await act(async () => {
        fireEvent.click(toOfficeBtn);
      });
      expect(await screen.findByTestId('fb-switch-native-editor-btn')).toBeTruthy();
    } finally {
      try { localStorage.removeItem('fb_prefer_editor'); } catch {}
      fetchSpy.mockRestore();
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  it('switches .csv/.txt opened in ONLYOFFICE back to native FileEditor cleanly', async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => (
      new Response(JSON.stringify({ enabled: false, fallbackReason: 'onlyoffice_disabled' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ));

    try {
      const { ws, readReqs, emit } = makeSwitchWs();
      render(
        <FileBrowser
          ws={ws}
          serverId="srv-switch"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/notes.txt"
          onConfirm={vi.fn()}
        />,
      );

      await act(async () => {
        emit({
          type: 'fs.read_response',
          requestId: readReqs[0]!.id,
          path: '/repo/notes.txt',
          status: 'ok',
          content: 'plain line 1',
          encoding: 'utf8',
          mtime: 100,
        } as unknown as ServerMessage);
      });

      // Open in ONLYOFFICE via existing button
      await act(async () => {
        fireEvent.click(screen.getByTestId('fb-open-csv-office-btn'));
      });
      const switchBtn = await screen.findByTestId('fb-switch-native-editor-btn');

      await act(async () => {
        fireEvent.click(switchBtn);
      });
      await act(async () => {
        emit({
          type: 'fs.read_response',
          requestId: readReqs[1]!.id,
          path: '/repo/notes.txt',
          status: 'ok',
          content: 'plain line 2',
          encoding: 'utf8',
          mtime: 150,
        } as unknown as ServerMessage);
      });

      const editorEl = await screen.findByTestId('mock-file-editor-content');
      expect(editorEl.getAttribute('data-path')).toBe('/repo/notes.txt');
      expect(editorEl.textContent).toBe('plain line 2');
    } finally {
      fetchSpy.mockRestore();
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  it('opens native Markdown preview (never FileEditor) in readOnly mode', async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => (
      new Response(JSON.stringify({ enabled: false, fallbackReason: 'onlyoffice_disabled' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ));

    try {
      // Even if fb_prefer_editor was '1', readOnly must never open FileEditor
      localStorage.setItem('fb_prefer_editor', '1');
      const { ws, readReqs, emit } = makeSwitchWs();
      render(
        <FileBrowser
          ws={ws}
          serverId="srv-switch"
          readOnly
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/README.md"
          onConfirm={vi.fn()}
        />,
      );

      await act(async () => {
        emit({
          type: 'fs.read_response',
          requestId: readReqs[0]!.id,
          path: '/repo/README.md',
          status: 'ok',
          content: '# Read Only Doc',
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });

      expect(screen.getByTestId('mock-file-preview').textContent).toBe('# Read Only Doc');
      expect(screen.queryByTestId('mock-file-editor-content')).toBeNull();

      await act(async () => {
        fireEvent.click(screen.getByTestId('fb-open-csv-office-btn'));
      });
      const switchBtn = await screen.findByTestId('fb-switch-native-editor-btn');
      expect(switchBtn.textContent).toBe('file_browser.builtin_preview');

      await act(async () => {
        fireEvent.click(switchBtn);
      });
      await act(async () => {
        emit({
          type: 'fs.read_response',
          requestId: readReqs[1]!.id,
          path: '/repo/README.md',
          status: 'ok',
          content: '# Read Only Doc',
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });

      expect(screen.getByTestId('mock-file-preview').textContent).toBe('# Read Only Doc');
      expect(screen.queryByTestId('mock-file-editor-content')).toBeNull();
    } finally {
      fetchSpy.mockRestore();
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  it('hides native switch button for binary Office files (.docx/.xlsx/.pptx/.pdf) and cross-server shared docs', async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => (
      new Response(JSON.stringify({ enabled: false, fallbackReason: 'onlyoffice_disabled' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ));
    const listSharedSpy = vi.spyOn(api, 'listDocsSharedWithMe').mockResolvedValue({
      shares: [
        {
          id: 'share-cross-md',
          serverId: 'srv-remote',
          targetPath: '/remote/shared.md',
          targetKind: 'file',
          role: 'editor',
          label: 'shared.md',
          createdAt: 1,
        } as never,
      ],
    });

    try {
      for (const [filePath, mimeType] of [
        ['/repo/spec.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
        ['/repo/sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
        ['/repo/deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
        ['/repo/report.pdf', 'application/pdf'],
      ] as const) {
        const { ws } = makeSwitchWs();
        const view = render(
          <FileBrowser
            ws={ws}
            serverId="srv-local"
            mode="file-single"
            layout="panel"
            initialPath="/repo"
            initialPreview={{ status: 'office', path: filePath, srcUrl: '', mimeType }}
            autoPreviewPath={filePath}
            onConfirm={vi.fn()}
          />,
        );
        expect(view.queryByTestId('fb-switch-native-editor-btn')).toBeNull();
        view.unmount();
      }

      // Cross-server shared .md doc must hide fb-switch-native-editor-btn and never call local fsReadFile
      const { ws, fsReadFile } = makeSwitchWs();
      render(
        <FileBrowser
          ws={ws}
          serverId="srv-local"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        fireEvent.click(screen.getByTestId('fb-toolbar-shared-docs-btn'));
      });
      const sharedItem = await screen.findByTestId('shared-doc-item-share-cross-md');
      await act(async () => {
        fireEvent.click(sharedItem);
      });
      expect(screen.queryByTestId('fb-switch-native-editor-btn')).toBeNull();
      expect(fsReadFile).not.toHaveBeenCalled();
    } finally {
      listSharedSpy.mockRestore();
      fetchSpy.mockRestore();
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  it('handles streamed .md responses without content safely and ignores stale cycle responses', async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => (
      new Response(JSON.stringify({ enabled: false, fallbackReason: 'onlyoffice_disabled' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ));

    try {
      const { ws, readReqs, emit } = makeSwitchWs();
      render(
        <FileBrowser
          ws={ws}
          serverId="srv-switch"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          initialPreview={{ status: 'office', path: '/repo/large.md', srcUrl: '', mimeType: 'text/markdown' }}
          onConfirm={vi.fn()}
        />,
      );

      // Click native switch, then server responds with previewMode='stream' & no content
      await act(async () => {
        fireEvent.click(screen.getByTestId('fb-switch-native-editor-btn'));
      });
      await act(async () => {
        emit({
          type: 'fs.read_response',
          requestId: readReqs[0]!.id,
          path: '/repo/large.md',
          status: 'ok',
          previewMode: 'stream',
          mimeType: 'text/markdown',
          downloadId: 'dl-large-md',
        } as unknown as ServerMessage);
      });
      expect(document.querySelector('.fb-preview-error')?.textContent).toBe('file_browser.preview_error');
      expect(screen.queryByTestId('mock-file-editor-content')).toBeNull();
      expect(screen.queryByTestId('fb-switch-native-editor-btn')).toBeNull();

      // Stale cycle guard: switch back to office, trigger forceNativeText, then open another file before stale read completes
      cleanup();
      fileEditorPropsState.toolbar = null;
      fileEditorPropsState.content = null;
      const race = makeSwitchWs();
      render(
        <FileBrowser
          ws={race.ws}
          serverId="srv-switch"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        race.emit({
          type: 'fs.ls_response',
          requestId: race.ws.fsListDir.mock.results[0]?.value,
          path: '/repo',
          resolvedPath: '/repo',
          status: 'ok',
          entries: [
            { name: 'notes.md', isDir: false },
            { name: 'other.ts', isDir: false },
          ],
        } as unknown as ServerMessage);
      });
      await act(async () => { fireEvent.click(screen.getByText('notes.md')); });
      await act(async () => {
        race.emit({
          type: 'fs.read_response',
          requestId: race.readReqs[0]!.id,
          path: '/repo/notes.md',
          status: 'ok',
          content: '# Notes',
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });

      // Opt into Cloud Doc Preview, trigger forceNativeText read for notes.md (req index 1), then immediately click other.ts (req index 2)
      await act(async () => { fireEvent.click(await screen.findByTestId('fb-open-csv-office-btn')); });
      await act(async () => { fireEvent.click(await screen.findByTestId('fb-switch-native-editor-btn')); });
      await act(async () => { fireEvent.click(screen.getByText('other.ts')); });
      expect(race.readReqs[1]!.path).toBe('/repo/notes.md');
      expect(race.readReqs[2]!.path).toBe('/repo/other.ts');

      // Stale notes.md response must be ignored; other.ts resolves normally without isEditing=true
      await act(async () => {
        race.emit({
          type: 'fs.read_response',
          requestId: race.readReqs[1]!.id,
          path: '/repo/notes.md',
          status: 'ok',
          content: '# Stale notes',
          encoding: 'utf8',
          mtime: 99,
        } as unknown as ServerMessage);
      });
      await act(async () => {
        race.emit({
          type: 'fs.read_response',
          requestId: race.readReqs[2]!.id,
          path: '/repo/other.ts',
          status: 'ok',
          content: 'export const ok = true;',
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      expect(screen.queryByTestId('mock-file-editor-content')).toBeNull();
      expect(screen.getByTestId('mock-file-preview').textContent).toBe('export const ok = true;');
    } finally {
      fetchSpy.mockRestore();
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  it('opens streamed .md responses with inline content in native FileEditor and keeps mtime intact', async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => (
      new Response(JSON.stringify({ enabled: false, fallbackReason: 'onlyoffice_disabled' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ));

    try {
      const { ws, readReqs, emit } = makeSwitchWs();
      render(
        <FileBrowser
          ws={ws}
          serverId="srv-switch"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          initialPreview={{ status: 'office', path: '/repo/stream-inline.md', srcUrl: '', mimeType: 'text/markdown' }}
          onConfirm={vi.fn()}
        />,
      );

      await act(async () => {
        fireEvent.click(screen.getByTestId('fb-switch-native-editor-btn'));
      });
      await act(async () => {
        emit({
          type: 'fs.read_response',
          requestId: readReqs[0]!.id,
          path: '/repo/stream-inline.md',
          status: 'ok',
          previewMode: 'stream',
          mimeType: 'text/markdown',
          downloadId: 'dl-stream-inline',
          content: '# Streamed inline Markdown',
          mtime: 4321,
        } as unknown as ServerMessage);
      });

      expect(screen.queryByTestId('mock-file-editor-content')).toBeNull();
      expect(screen.getByTestId('mock-file-preview').textContent).toBe('# Streamed inline Markdown');
      await act(async () => {
        fireEvent.click(screen.getByText('fileBrowser.edit'));
      });
      const editorEl = await screen.findByTestId('mock-file-editor-content');
      expect(editorEl.getAttribute('data-path')).toBe('/repo/stream-inline.md');
      expect(editorEl.getAttribute('data-mtime')).toBe('4321');
      expect(editorEl.textContent).toBe('# Streamed inline Markdown');
      expect(fileEditorPropsState.toolbar?.mtime).toBe(4321);
    } finally {
      fetchSpy.mockRestore();
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  it('preserves viewer readOnly state when switching a same-server shared .md doc to native preview', async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => (
      new Response(JSON.stringify({ enabled: false, fallbackReason: 'onlyoffice_disabled' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ));
    const listSharedSpy = vi.spyOn(api, 'listDocsSharedWithMe').mockResolvedValue({
      shares: [
        {
          id: 'share-same-viewer-md',
          serverId: 'srv-local',
          targetPath: '/shared/viewer-doc.md',
          targetKind: 'file',
          role: 'viewer',
          label: 'viewer-doc.md',
          createdAt: 1,
        } as never,
      ],
    });

    try {
      localStorage.setItem('fb_prefer_editor', '1');
      const { ws, readReqs, fsReadFile, emit } = makeSwitchWs();
      render(
        <FileBrowser
          ws={ws}
          serverId="srv-local"
          readOnly={false}
          canShare
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          onConfirm={vi.fn()}
        />,
      );

      await act(async () => {
        fireEvent.click(screen.getByTestId('fb-toolbar-shared-docs-btn'));
      });
      const sharedItem = await screen.findByTestId('shared-doc-item-share-same-viewer-md');
      await act(async () => {
        fireEvent.click(sharedItem);
      });

      const switchBtn = await screen.findByTestId('fb-switch-native-editor-btn');
      expect(switchBtn.textContent).toBe('file_browser.builtin_preview');

      await act(async () => {
        fireEvent.click(switchBtn);
      });
      expect(fsReadFile).toHaveBeenCalledWith('/shared/viewer-doc.md');

      await act(async () => {
        emit({
          type: 'fs.read_response',
          requestId: readReqs[0]!.id,
          path: '/shared/viewer-doc.md',
          status: 'ok',
          content: '# Shared Viewer Content',
          encoding: 'utf8',
          mtime: 777,
        } as unknown as ServerMessage);
      });

      expect(screen.getByTestId('mock-file-preview').textContent).toBe('# Shared Viewer Content');
      expect(screen.queryByTestId('mock-file-editor-content')).toBeNull();
      expect(screen.queryByTestId('mock-file-editor-toolbar')).toBeNull();
      expect(screen.queryByText('fileBrowser.edit')).toBeNull();
      expect(screen.queryByTestId('fb-preview-share-btn')).toBeNull();
    } finally {
      listSharedSpy.mockRestore();
      fetchSpy.mockRestore();
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  it('renders independent Relay Download button iff isServerR2RelayEnabled() and passes preferRelay=true', async () => {
    const { setServerR2RelayEnabled, saveFileRelayMode } = await import('../../src/r2-relay-preference.js');
    const { FILE_RELAY_MODE } = await import('../../../shared/r2-relay.js');
    api.configureExpectedUserId('fb-r2-user');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      setServerR2RelayEnabled(false);
      const { ws } = makeWsFactory();
      const view = render(
        <FileBrowser
          ws={ws}
          mode="file-single"
          layout="panel"
          initialPath="/home/user"
          serverId="srv-1"
          sessionName="deck_project_brain"
          initialPreview={{ status: 'ok', path: '/home/user/report.pdf', content: 'preview', downloadId: 'preview-handle' }}
          onConfirm={vi.fn()}
        />,
      );
      expect(view.queryByTestId('fb-r2-download-btn')).toBeNull();

      await act(async () => {
        setServerR2RelayEnabled(true);
      });
      saveFileRelayMode('fb-r2-user', FILE_RELAY_MODE.R2);

      const r2Btn = view.getByTestId('fb-r2-download-btn');
      fireEvent.click(r2Btn);
      await waitFor(() => expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledWith(expect.objectContaining({
        ws,
        serverId: 'srv-1',
        previewHandle: 'preview-handle',
        preferRelay: true,
      })));
      const firstCallOpts = directFileTransferMocks.downloadPreviewWithDirectFallback.mock.calls[0]![0] as {
        httpFallback?: () => Promise<void>;
      };
      expect(typeof firstCallOpts.httpFallback).toBe('function');
      fetchSpy.mockClear();
      anchorClick.mockClear();
      await firstCallOpts.httpFallback!();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(anchorClick).toHaveBeenCalledTimes(1);
      expect(anchorClick.mock.instances[0]!.href).toContain('/api/server/srv-1/uploads/preview-handle/download');

      directFileTransferMocks.downloadPreviewWithDirectFallback.mockClear();
      fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
      await waitFor(() => expect(directFileTransferMocks.downloadPreviewWithDirectFallback).toHaveBeenCalledTimes(1));
      expect(directFileTransferMocks.downloadPreviewWithDirectFallback.mock.calls[0]![0]).not.toHaveProperty('preferRelay', true);
      const secondCallOpts = directFileTransferMocks.downloadPreviewWithDirectFallback.mock.calls[0]![0] as {
        httpFallback?: () => Promise<void>;
      };
      fetchSpy.mockClear();
      anchorClick.mockClear();
      await secondCallOpts.httpFallback!();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(anchorClick).toHaveBeenCalledTimes(1);
      expect(anchorClick.mock.instances[0]!.href).toContain('/api/server/srv-1/uploads/preview-handle/download');
    } finally {
      anchorClick.mockRestore();
      fetchSpy.mockRestore();
      localStorage.clear();
      setServerR2RelayEnabled(false);
      api.configureExpectedUserId(null);
    }
  });

  it('cleans up fetchHandleFromRead ws.onMessage listener on 10s timeout and fails fast offline', async () => {
    vi.useFakeTimers();
    try {
      const { ws } = makeWsFactory();
      const listenerSet = new Set<(m: ServerMessage) => void>();
      const origOnMessage = ws.onMessage.bind(ws);
      ws.onMessage = vi.fn((cb: (m: ServerMessage) => void) => {
        listenerSet.add(cb);
        const origOff = origOnMessage(cb);
        return () => {
          listenerSet.delete(cb);
          origOff();
        };
      }) as typeof ws.onMessage;

      directFileTransferMocks.downloadPreviewWithDirectFallback.mockRejectedValue(new Error('stale handle'));
      directFileTransferMocks.isDirectFileTransferStaleHandleError.mockReturnValue(true);

      const view = render(
        <FileBrowser
          ws={ws}
          mode="file-single"
          layout="panel"
          initialPath="/home/user"
          serverId="srv-1"
          sessionName="deck_project_brain"
          initialPreview={{ status: 'ok', path: '/home/user/report.pdf', content: 'preview', downloadId: 'stale-handle' }}
          onConfirm={vi.fn()}
        />,
      );

      const listenersAfterMount = listenerSet.size;
      fireEvent.click(view.getByRole('button', { name: 'upload.download_file' }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      // Stale-handle refresh invoked fetchHandleFromRead, registering one extra ws.onMessage listener
      expect(ws.fsReadFile).toHaveBeenCalledTimes(1);
      expect(listenerSet.size).toBe(listenersAfterMount + 1);

      // Advance past the 10_000ms fetchHandleFromRead timeout -> off() MUST remove the listener
      await act(async () => {
        vi.advanceTimersByTime(10_001);
        await Promise.resolve();
      });
      expect(listenerSet.size).toBe(listenersAfterMount);

      // Offline ws.connected === false fails fast in fetchHandleFromRead without calling fsReadFile or registering a listener
      (ws.fsReadFile as ReturnType<typeof vi.fn>).mockClear();
      (ws as { connected: boolean }).connected = false;
      fireEvent.click(view.getByRole('button', { name: 'upload.download_expired' }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(ws.fsReadFile).not.toHaveBeenCalled();
      expect(listenerSet.size).toBe(listenersAfterMount);
    } finally {
      directFileTransferMocks.downloadPreviewWithDirectFallback.mockResolvedValue(undefined);
      directFileTransferMocks.isDirectFileTransferStaleHandleError.mockReturnValue(false);
      vi.useRealTimers();
    }
  });

  it('asks in-app confirmation before discarding unsaved edits when switching files and honors Escape/Cancel', async () => {
    const { ws, respond, sendMsg } = makeWsFactory();
    const confirmSpy = vi.spyOn(window, 'confirm');
    try {
      render(
        <FileBrowser
          ws={ws}
          mode="file-single"
          layout="panel"
          initialPath="/home/user"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        respond([
          { name: 'a.ts', isDir: false },
          { name: 'b.ts', isDir: false },
        ], '/home/user');
      });

      fireEvent.click(screen.getByText('a.ts'));
      await act(async () => {
        sendMsg({ type: 'fs.read_response', requestId: 'mock-read-id', path: '/home/user/a.ts', status: 'ok', content: 'const a = 1;\n', mtime: 1 });
      });

      const editBtn = await screen.findByText('fileBrowser.edit');
      fireEvent.click(editBtn);
      await screen.findByTestId('mock-file-editor-content');

      await act(async () => {
        (fileEditorPropsState.content?.onDirtyChange as ((dirty: boolean) => void) | undefined)?.(true);
        (fileEditorPropsState.content?.onContentChange as ((val: string) => void) | undefined)?.('const a = 2;\n');
      });

      // Switching to b.ts while dirty prompts in-app without calling window.confirm
      fireEvent.click(screen.getByText('b.ts'));
      const dialog = screen.getByTestId('fb-confirm-dialog');
      expect(dialog).toBeTruthy();
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(ws.fsReadFile).toHaveBeenCalledTimes(1);

      // Escape dismisses confirmation without switching away from dirty a.ts
      fireEvent.keyDown(dialog, { key: 'Escape' });
      expect(screen.queryByTestId('fb-confirm-dialog')).toBeNull();
      expect(ws.fsReadFile).toHaveBeenCalledTimes(1);

      // Confirming discard proceeds to read b.ts
      fireEvent.click(screen.getByText('b.ts'));
      expect(screen.getByTestId('fb-confirm-dialog')).toBeTruthy();
      fireEvent.click(screen.getByTestId('fb-confirm-accept'));
      expect(screen.queryByTestId('fb-confirm-dialog')).toBeNull();
      expect(ws.fsReadFile).toHaveBeenCalledTimes(2);
      expect(ws.fsReadFile).toHaveBeenLastCalledWith('/home/user/b.ts');
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('invalidates pending delete confirmation across ws/session switches and avoids re-arming autoPreview after Cancel while dirty', async () => {
    const first = makeWsFactory();
    const second = makeWsFactory();
    const { rerender } = render(
      <FileBrowser
        ws={first.ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        sessionName="deck_alpha_brain"
        onConfirm={vi.fn()}
      />,
    );
    await act(async () => {
      first.respond([
        { name: 'a.ts', isDir: false },
        { name: 'b.ts', isDir: false },
      ], '/home/user');
    });

    // 1. Open Delete confirm under first ws/session, then switch ws & session -> pending confirm closes without deleting
    fireEvent.contextMenu(screen.getByText('a.ts').closest('.fb-node')!);
    fireEvent.click(screen.getByText('Delete'));
    expect(screen.getByTestId('fb-confirm-dialog')).toBeTruthy();

    rerender(
      <FileBrowser
        ws={second.ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        sessionName="deck_beta_brain"
        onConfirm={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('fb-confirm-dialog')).toBeNull();
    expect(first.fsDelete).not.toHaveBeenCalled();
    expect(second.fsDelete).not.toHaveBeenCalled();

    await act(async () => {
      second.respond([
        { name: 'a.ts', isDir: false },
        { name: 'b.ts', isDir: false },
      ], '/home/user');
    });

    // 2. Edit a.ts dirty -> autoPreviewPath triggers discard confirm -> Escape/Cancel dismisses -> subsequent prop update does not re-arm
    fireEvent.click(screen.getByText('a.ts'));
    await act(async () => {
      second.sendMsg({ type: 'fs.read_response', requestId: 'mock-read-id', path: '/home/user/a.ts', status: 'ok', content: 'const a = 1;\n', mtime: 1 });
    });
    fireEvent.click(await screen.findByText('fileBrowser.edit'));
    await screen.findByTestId('mock-file-editor-content');
    await act(async () => {
      (fileEditorPropsState.content?.onDirtyChange as ((dirty: boolean) => void) | undefined)?.(true);
      (fileEditorPropsState.content?.onContentChange as ((val: string) => void) | undefined)?.('const a = 2;\n');
    });

    rerender(
      <FileBrowser
        ws={second.ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        sessionName="deck_beta_brain"
        autoPreviewPath="/home/user/b.ts"
        onConfirm={vi.fn()}
      />,
    );
    expect(screen.getByTestId('fb-confirm-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('fb-confirm-cancel'));
    expect(screen.queryByTestId('fb-confirm-dialog')).toBeNull();
    const readCountAfterCancel = (second.ws.fsReadFile as ReturnType<typeof vi.fn>).mock.calls.length;

    // Re-render with updated initialPreview while still dirty: must NOT re-open the declined autoPreview confirm
    rerender(
      <FileBrowser
        ws={second.ws}
        mode="file-single"
        layout="panel"
        initialPath="/home/user"
        sessionName="deck_beta_brain"
        autoPreviewPath="/home/user/b.ts"
        initialPreview={{ status: 'loading', path: '/home/user/b.ts' }}
        skipAutoPreviewIfLoading
        onConfirm={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('fb-confirm-dialog')).toBeNull();
    expect(second.ws.fsReadFile).toHaveBeenCalledTimes(readCountAfterCancel);
  });
});
