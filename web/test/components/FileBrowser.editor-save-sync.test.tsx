/**
 * @vitest-environment jsdom
 *
 * Stateful integration test pairing FileBrowser with real FileEditor and FileEditorContent.
 * Covers in-flight edits made after pressing Save (or "Keep mine") so acknowledging v1
 * does not mark v2 as saved, keeps Save enabled, prompts on close, and sends v2 next.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/preact';

const { cmUpdateListeners, mockEditorViews } = vi.hoisted(() => ({
  cmUpdateListeners: [] as Array<(update: { docChanged: boolean; state: { doc: { toString: () => string; length: number } } }) => void>,
  mockEditorViews: [] as Array<{ docText: string; dispatch: ReturnType<typeof vi.fn> }>,
}));

vi.mock('codemirror', () => {
  class MockEditorView {
    docText = '';
    state = {
      doc: { toString: () => this.docText, length: 0 },
      replaceSelection: vi.fn((text: string) => ({ changes: { from: 0, to: 0, insert: text } })),
    };
    dispatch = vi.fn((spec?: { changes?: { insert?: string } }) => {
      if (spec?.changes && typeof spec.changes.insert === 'string') {
        this.docText = spec.changes.insert;
        this.state.doc.length = this.docText.length;
      }
    });
    destroy = vi.fn();
    focus = vi.fn();
    constructor(config: any) {
      if (typeof config?.state?.doc?.toString === 'function') {
        this.docText = config.state.doc.toString();
        this.state.doc.length = this.docText.length;
      }
      mockEditorViews.push(this);
    }
    static theme() { return []; }
    static domEventHandlers() { return []; }
    static updateListener = {
      of: (cb: (update: { docChanged: boolean; state: { doc: { toString: () => string; length: number } } }) => void) => {
        cmUpdateListeners.push(cb);
        return [];
      },
    };
  }
  return { EditorView: MockEditorView, basicSetup: [] };
});
vi.mock('@codemirror/state', () => ({
  EditorState: { create: (cfg?: { doc?: string }) => ({ doc: { toString: () => cfg?.doc ?? '', length: (cfg?.doc ?? '').length } }) },
  Compartment: class {
    of(ext: unknown) { return ext; }
    reconfigure(ext: unknown) { return ext; }
  },
}));
vi.mock('@codemirror/theme-one-dark', () => ({ oneDark: [] }));
vi.mock('@codemirror/lang-javascript', () => ({ javascript: () => [] }));
vi.mock('@codemirror/lang-python', () => ({ python: () => [] }));
vi.mock('@codemirror/lang-json', () => ({ json: () => [] }));
vi.mock('@codemirror/lang-html', () => ({ html: () => [] }));
vi.mock('@codemirror/lang-css', () => ({ css: () => [] }));
vi.mock('@codemirror/lang-markdown', () => ({ markdown: () => [] }));
vi.mock('@codemirror/lang-java', () => ({ java: () => [] }));
vi.mock('@codemirror/lang-cpp', () => ({ cpp: () => [] }));
vi.mock('@codemirror/lang-rust', () => ({ rust: () => [] }));
vi.mock('@codemirror/lang-go', () => ({ go: () => [] }));
vi.mock('@codemirror/lang-sql', () => ({ sql: () => [] }));
vi.mock('@codemirror/lang-php', () => ({ php: () => [] }));
vi.mock('@codemirror/lang-xml', () => ({ xml: () => [] }));
vi.mock('@codemirror/lang-yaml', () => ({ yaml: () => [] }));
vi.mock('@codemirror/lang-sass', () => ({ sass: () => [] }));
vi.mock('@codemirror/lang-less', () => ({ less: () => [] }));
vi.mock('@codemirror/lang-wast', () => ({ wast: () => [] }));

vi.mock('../../src/components/file-editor-lazy.js', async () => {
  const mod = await import('../../src/components/FileEditor.js');
  return { FileEditor: mod.FileEditor, FileEditorContent: mod.FileEditorContent };
});
vi.mock('../../src/components/FilePreviewPane.js', () => ({
  default: ({ content }: { content: string }) => <div data-testid="mock-file-preview">{content}</div>,
}));
vi.mock('../../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api.js')>();
  return {
    ...actual,
    listDocsSharedWithMe: vi.fn().mockResolvedValue([]),
  };
});
vi.mock('../../src/direct-file-transfer.js', () => ({
  FILE_DOWNLOAD_TRANSPORT_MODE: { CONNECTING: 'connecting', DIRECT: 'direct', FALLING_BACK: 'falling_back', HTTP: 'http', BROWSER: 'browser' },
  downloadPreviewWithDirectFallback: vi.fn().mockResolvedValue(undefined),
  prewarmDirectFileLease: vi.fn(() => undefined),
  selectPreviewDownloadDestination: vi.fn().mockResolvedValue(null),
  isDirectFileTransferStaleHandleError: vi.fn(() => false),
  isFileUploadCanceled: vi.fn(() => false),
}));
vi.mock('react-i18next', () => {
  const t = (key: string, opts?: Record<string, unknown> | string) => {
    if (typeof opts === 'string') return key;
    return opts ? `${key}|${JSON.stringify(opts)}` : key;
  };
  const translation = { t };
  return { useTranslation: () => translation };
});

import { FileBrowser } from '../../src/components/FileBrowser.js';
import type { WsClient, ServerMessage } from '../../src/ws-client.js';

function makeWs() {
  const handlers = new Set<(msg: ServerMessage) => void>();
  let writeSeq = 0;
  let readSeq = 0;
  const fsWriteFile = vi.fn((_path: string, _content: string, _opts?: Record<string, unknown>) => `write-${++writeSeq}`);
  const ws = {
    connected: true,
    onMessage: (handler: (msg: ServerMessage) => void) => {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    },
    emit: (msg: ServerMessage) => {
      for (const h of [...handlers]) h(msg);
    },
    send: vi.fn(),
    fsListDir: vi.fn(() => `ls-${++readSeq}`),
    fsReadFile: vi.fn(() => `read-${++readSeq}`),
    fsGitStatus: vi.fn(() => 'gs-1'),
    fsGitDiff: vi.fn(() => 'gd-1'),
    fsWriteFile,
    fsMkdir: vi.fn(() => 'mk-1'),
  };
  return ws;
}

function emitDocEdit(nextText: string) {
  const listener = cmUpdateListeners.at(-1);
  if (!listener) throw new Error('missing CodeMirror updateListener');
  const view = mockEditorViews.at(-1);
  if (view) {
    view.docText = nextText;
    view.state.doc.length = nextText.length;
  }
  act(() => {
    listener({
      docChanged: true,
      state: { doc: { toString: () => nextText, length: nextText.length } },
    });
  });
}

describe('FileBrowser + FileEditor in-flight save sync', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    cmUpdateListeners.length = 0;
    mockEditorViews.length = 0;
    vi.restoreAllMocks();
  });

  it('keeps Save enabled and prompts on close when edits continue while normal or force-write saves are in flight', async () => {
    const ws = makeWs();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

    let readId = '';
    ws.fsReadFile = vi.fn(() => {
      readId = `read-${Math.random().toString(36).slice(2, 6)}`;
      return readId;
    });

    render(
      <FileBrowser
        ws={ws as unknown as WsClient}
        mode="file-single"
        layout="panel"
        initialPath="/repo"
        autoPreviewPath="/repo/note.txt"
        onConfirm={vi.fn()}
      />,
    );

    await act(async () => {
      ws.emit({
        type: 'fs.read_response',
        requestId: readId,
        path: '/repo/note.txt',
        status: 'ok',
        content: 'v0',
        encoding: 'utf8',
        mtime: 1000,
      } as any);
    });

    // Enter edit mode
    await act(async () => {
      fireEvent.click(screen.getByText('fileBrowser.edit'));
    });
    expect(cmUpdateListeners.length).toBeGreaterThan(0);

    // Edit v0 -> v1 and save
    emitDocEdit('v1');
    const saveBtn = screen.getByText('fileBrowser.save').closest('button') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(saveBtn);
    });
    expect(ws.fsWriteFile).toHaveBeenNthCalledWith(1, '/repo/note.txt', 'v1', { expectedMtime: 1000 });

    // Continue typing v2 while v1 save is in flight
    emitDocEdit('v2');

    // v1 write succeeds -> Save must STILL be enabled, close must STILL prompt, and next save must send v2
    await act(async () => {
      ws.emit({ type: 'fs.write_response', requestId: 'write-1', path: '/repo/note.txt', status: 'ok', mtime: 2000 } as any);
    });

    const saveBtnAfterAck = screen.getByText('fileBrowser.save').closest('button') as HTMLButtonElement;
    expect(saveBtnAfterAck.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(screen.getByText('fileBrowser.preview'));
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('fb-confirm-dialog').textContent).toContain('fileBrowser.unsavedChanges');
    await act(async () => {
      fireEvent.click(screen.getByTestId('fb-confirm-cancel'));
    });

    // Second save sends v2 with updated mtime 2000; simulate conflict and test "Keep mine" with in-flight v3 edit
    await act(async () => {
      fireEvent.click(saveBtnAfterAck);
    });
    expect(ws.fsWriteFile).toHaveBeenNthCalledWith(2, '/repo/note.txt', 'v2', { expectedMtime: 2000 });

    await act(async () => {
      ws.emit({
        type: 'fs.write_response',
        requestId: 'write-2',
        path: '/repo/note.txt',
        status: 'conflict',
        diskContent: 'disk-v',
        diskMtime: 2500,
      } as any);
    });

    await act(async () => {
      fireEvent.click(screen.getByText('fileBrowser.conflictKeepMine'));
    });
    expect(ws.fsWriteFile).toHaveBeenNthCalledWith(3, '/repo/note.txt', 'v2', undefined);

    // Continue typing v3 while force-write for v2 is in flight
    emitDocEdit('v3');
    await act(async () => {
      ws.emit({ type: 'fs.write_response', requestId: 'write-3', path: '/repo/note.txt', status: 'ok', mtime: 3000 } as any);
    });

    const saveBtnAfterForceAck = screen.getByText('fileBrowser.save').closest('button') as HTMLButtonElement;
    expect(saveBtnAfterForceAck.disabled).toBe(false);

    confirmSpy.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByText('fileBrowser.preview'));
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('fb-confirm-dialog').textContent).toContain('fileBrowser.unsavedChanges');
    await act(async () => {
      fireEvent.click(screen.getByTestId('fb-confirm-cancel'));
    });

    await act(async () => {
      fireEvent.click(saveBtnAfterForceAck);
    });
    expect(ws.fsWriteFile).toHaveBeenNthCalledWith(4, '/repo/note.txt', 'v3', { expectedMtime: 3000 });
  });
});
