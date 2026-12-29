/**
 * @vitest-environment jsdom
 *
 * Dedicated tests for Markdown default built-in preview behavior, fb_prefer_editor
 * isolation, Changes list click behavior, .markdown/.Markdown ONLYOFFICE switching,
 * and in-flight auto-refresh race invalidation in FileBrowser.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/preact';

vi.mock('../../src/components/FileEditor.js', () => ({
  FileEditor: (props: Record<string, unknown>) => (
    <div data-testid="mock-file-editor-toolbar" data-path={String(props.path ?? '')} />
  ),
  FileEditorContent: (props: Record<string, unknown>) => (
    <div
      data-testid="mock-file-editor-content"
      data-path={String(props.path ?? '')}
      data-mtime={String(props.mtime ?? '')}
    >
      {String(props.currentContent ?? props.content ?? '')}
    </div>
  ),
}));
vi.mock('../../src/components/file-editor-lazy.js', () => ({
  FileEditor: (props: Record<string, unknown>) => (
    <div data-testid="mock-file-editor-toolbar" data-path={String(props.path ?? '')} />
  ),
  FileEditorContent: (props: Record<string, unknown>) => (
    <div
      data-testid="mock-file-editor-content"
      data-path={String(props.path ?? '')}
      data-mtime={String(props.mtime ?? '')}
    >
      {String(props.currentContent ?? props.content ?? '')}
    </div>
  ),
}));
vi.mock('../../src/components/FilePreviewPane.js', () => ({
  default: (props: { content: string; path: string }) => (
    <div data-testid="mock-file-preview" data-path={props.path}>{props.content}</div>
  ),
}));
vi.mock('../../src/direct-file-transfer.js', () => ({
  FILE_DOWNLOAD_TRANSPORT_MODE: {
    CONNECTING: 'connecting', DIRECT: 'direct', FALLING_BACK: 'falling_back', HTTP: 'http', BROWSER: 'browser',
  },
  downloadPreviewWithDirectFallback: vi.fn().mockResolvedValue(undefined),
  prewarmDirectFileLease: vi.fn(() => undefined),
  selectPreviewDownloadDestination: vi.fn().mockResolvedValue(null),
  isDirectFileTransferStaleHandleError: vi.fn(() => false),
  isFileUploadCanceled: vi.fn(() => false),
}));
vi.mock('react-i18next', () => {
  const map: Record<string, string> = {
    'chat.new_file': 'New file',
    'chat.new_file_name': 'File name',
    'chat.create': 'Create',
    'file_browser.changes': 'Changes',
  };
  const t = (key: string) => map[key] ?? key;
  const translation = { t };
  return { useTranslation: () => translation };
});

import * as api from '../../src/api.js';
import type { WsClient, ServerMessage } from '../../src/ws-client.js';
import {
  FileBrowser,
  __resetFileBrowserSharedChangesForTests,
} from '../../src/components/FileBrowser.js';
import { clearFileBrowserCache } from '../../src/file-browser-cache.js';
import {
  buildManualOfficePreviewState,
  getAutoOfficePreviewType,
  getOfficeType,
  isNativeTextSwitchableFile,
  MAX_INLINE_OFFICE_DATA_URL_CHARS,
  resolveInitialIsEditing,
  shouldDefaultEditorOnOpen,
} from '../../src/components/file-browser-preview-helpers.js';

function makeResizeObserverStub() {
  const prev = globalThis.ResizeObserver;
  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  return () => {
    globalThis.ResizeObserver = prev;
  };
}

function makeWsFactory() {
  const messageHandlers = new Set<(msg: ServerMessage) => void>();
  let readSeq = 0;
  let diffSeq = 0;
  let listSeq = 0;
  const listPaths = new Map<string, string>();
  const readReqs: Array<{ requestId: string; path: string }> = [];
  const diffReqs: Array<{ requestId: string; path: string }> = [];

  const ws: WsClient = {
    connected: true,
    onMessage: (handler: (msg: ServerMessage) => void) => {
      messageHandlers.add(handler);
      return () => { messageHandlers.delete(handler); };
    },
    fsListDir: vi.fn((path: string) => {
      const id = `list-${++listSeq}`;
      listPaths.set(id, path);
      return id;
    }),
    fsReadFile: vi.fn((path: string) => {
      const id = `read-${++readSeq}`;
      readReqs.push({ requestId: id, path });
      return id;
    }),
    fsGitStatus: vi.fn(() => 'git-status-1'),
    fsGitDiff: vi.fn((path: string) => {
      const id = `diff-${++diffSeq}`;
      diffReqs.push({ requestId: id, path });
      return id;
    }),
    fsMkdir: vi.fn(() => 'mkdir-1'),
    fsWriteFile: vi.fn(() => 'write-1'),
    fsRename: vi.fn(() => 'rename-1'),
    fsDelete: vi.fn(() => 'delete-1'),
  } as unknown as WsClient;

  const sendMsg = (msg: ServerMessage) => {
    for (const h of messageHandlers) h(msg);
  };

  const respondDir = (dirPath: string, entries: Array<{ name: string; isDir: boolean; hidden?: boolean }>) => {
    const reqId = [...listPaths.entries()].reverse().find(([, p]) => p === dirPath)?.[0] ?? 'list-1';
    sendMsg({
      type: 'fs.ls_response',
      requestId: reqId,
      path: dirPath,
      resolvedPath: dirPath,
      status: 'ok',
      entries: entries.map((e) => ({ ...e, hidden: e.hidden ?? e.name.startsWith('.') })),
    } as unknown as ServerMessage);
  };

  return { ws, readReqs, diffReqs, sendMsg, respondDir };
}

afterEach(() => {
  __resetFileBrowserSharedChangesForTests();
  clearFileBrowserCache();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  cleanup();
});

describe('file-browser-preview-helpers', () => {
  it('classifies markdown extensions consistently and isolates editor preference', () => {
    expect(getOfficeType('/repo/a.md')).toBe('text/markdown');
    expect(getOfficeType('/repo/a.Markdown')).toBe('text/markdown');
    expect(getAutoOfficePreviewType('/repo/a.md')).toBeNull();
    expect(getAutoOfficePreviewType('/repo/a.markdown')).toBeNull();
    expect(getAutoOfficePreviewType('/repo/a.docx')).toContain('wordprocessingml');
    expect(isNativeTextSwitchableFile('/repo/a.Markdown')).toBe(true);

    expect(shouldDefaultEditorOnOpen({ readOnly: false, filePath: '/repo/a.md', prefEnabled: true })).toBe(false);
    expect(shouldDefaultEditorOnOpen({ readOnly: false, filePath: '/repo/a.Markdown', prefEnabled: true })).toBe(false);
    expect(shouldDefaultEditorOnOpen({ readOnly: false, filePath: '/repo/a.ts', prefEnabled: true })).toBe(true);
    expect(resolveInitialIsEditing({ readOnly: false, autoPreviewPath: '/repo/a.markdown', prefEnabled: true })).toBe(false);
    expect(resolveInitialIsEditing({
      readOnly: false,
      initialPreview: { status: 'ok', path: '/repo/cached.MD' },
      prefEnabled: true,
    })).toBe(false);

    const inlineState = buildManualOfficePreviewState({ path: '/repo/a.markdown', content: '# Hi' });
    expect(inlineState.mimeType).toBe('text/markdown');
    expect(inlineState.srcUrl).toContain('data:text/markdown;charset=utf-8,');
    const hugeState = buildManualOfficePreviewState({
      path: '/repo/huge.md',
      content: 'a'.repeat(MAX_INLINE_OFFICE_DATA_URL_CHARS + 1),
    });
    expect(hugeState.srcUrl).toBe('');
  });
});

describe('FileBrowser — Markdown default built-in preview & Cloud Doc switch', () => {
  it('creates typed *.md files via createSharedDocItem and defaults .md/.MD/.Markdown to built-in preview (huge .md omits inline data URL & no-serverId fallback)', async () => {
    const restoreRo = makeResizeObserverStub();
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
    const { ws, readReqs, sendMsg, respondDir } = makeWsFactory();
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
        respondDir('/repo', [{ name: 'existing.txt', isDir: false }]);
      });

      fireEvent.click(view.getByLabelText('New file'));
      fireEvent.input(view.getByPlaceholderText('File name') as HTMLInputElement, { target: { value: 'notes.md' } });
      fireEvent.click(view.getByText('Create'));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledWith('srv-md-create', {
          parentDir: '/repo',
          name: 'notes.md',
          kind: 'file',
        });
      });
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: readReqs.at(-1)!.requestId,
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
            requestId: readReqs.at(-1)!.requestId,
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
          requestId: readReqs.at(-1)!.requestId,
          path: '/repo/huge.md',
          status: 'ok',
          content: `# Huge\n${'a'.repeat(MAX_INLINE_OFFICE_DATA_URL_CHARS + 1)}`,
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      await waitFor(() => expect(hugeView.getByTestId('mock-file-preview')).toBeTruthy());
      fireEvent.click(hugeView.getByTestId('fb-open-csv-office-btn'));
      await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/onlyoffice/config'))).toBe(true));
      expect(hugeView.queryByTestId('office-preview-text-fallback')).toBeNull();
      hugeView.unmount();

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
          requestId: readReqs.at(-1)!.requestId,
          path: '/repo/local.md',
          status: 'ok',
          content: '# Local Plain Text',
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      await waitFor(() => expect(noServerView.getByText('# Local Plain Text')).toBeTruthy());
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/onlyoffice/config'))).toBe(false);
    } finally {
      restoreRo();
    }
  });

  it('opens .md and .markdown in FilePreviewPane even when fb_prefer_editor=1 across mount, cached first frame, tree click, and switches to editor only on Edit', async () => {
    const restoreRo = makeResizeObserverStub();
    localStorage.setItem('fb_prefer_editor', '1');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ enabled: false }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { ws, readReqs, sendMsg, respondDir } = makeWsFactory();
    try {
      // 1. Mount with autoPreviewPath for .markdown
      const view = render(
        <FileBrowser
          ws={ws}
          serverId="srv-pref"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/guide.markdown"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        respondDir('/repo', [
          { name: 'guide.markdown', isDir: false },
          { name: 'README.md', isDir: false },
          { name: 'app.ts', isDir: false },
        ]);
        sendMsg({
          type: 'fs.read_response',
          requestId: readReqs.at(-1)!.requestId,
          path: '/repo/guide.markdown',
          status: 'ok',
          content: '# Guide',
          mtime: 100,
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      expect(await view.findByTestId('mock-file-preview')).toBeTruthy();
      expect(view.queryByTestId('mock-file-editor-content')).toBeNull();
      expect(view.getByTestId('fb-open-csv-office-btn')).toBeTruthy();

      // 2. Non-Markdown file (app.ts) still respects fb_prefer_editor=1
      await act(async () => {
        fireEvent.click(view.getByText('app.ts'));
      });
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: readReqs.at(-1)!.requestId,
          path: '/repo/app.ts',
          status: 'ok',
          content: 'export const a = 1;',
          mtime: 101,
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      expect(await view.findByTestId('mock-file-editor-content')).toBeTruthy();

      // 3. Tree click back to README.md resets to rendered preview
      await act(async () => {
        fireEvent.click(view.getByText('README.md'));
      });
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: readReqs.at(-1)!.requestId,
          path: '/repo/README.md',
          status: 'ok',
          content: '# Readme',
          mtime: 102,
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      expect(await view.findByTestId('mock-file-preview')).toBeTruthy();
      expect(view.queryByTestId('mock-file-editor-content')).toBeNull();

      // 4. Explicit Edit button still opens FileEditorContent
      await act(async () => {
        fireEvent.click(view.getByText('fileBrowser.edit'));
      });
      expect(await view.findByTestId('mock-file-editor-content')).toBeTruthy();
      view.unmount();

      // 5. Cached initialPreview first frame for .md with fb_prefer_editor=1
      const cachedView = render(
        <FileBrowser
          ws={ws}
          serverId="srv-pref"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/cached.md"
          initialPreview={{ status: 'ok', path: '/repo/cached.md', content: '# Cached' }}
          onConfirm={vi.fn()}
        />,
      );
      expect(await cachedView.findByTestId('mock-file-preview')).toBeTruthy();
      expect(cachedView.queryByTestId('mock-file-editor-content')).toBeNull();
      expect(cachedView.getByTestId('fb-open-csv-office-btn')).toBeTruthy();
      cachedView.unmount();

      // 6. Switching initialPreview prop from edited .ts to cached .markdown clears isEditing
      const dynamicView = render(
        <FileBrowser
          ws={ws}
          serverId="srv-pref"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          initialPreview={{ status: 'ok', path: '/repo/app.ts', content: 'const x = 1;' }}
          onConfirm={vi.fn()}
        />,
      );
      expect(await dynamicView.findByTestId('mock-file-editor-content')).toBeTruthy();
      dynamicView.rerender(
        <FileBrowser
          ws={ws}
          serverId="srv-pref"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          initialPreview={{ status: 'ok', path: '/repo/switched.markdown', content: '# Switched' }}
          onConfirm={vi.fn()}
        />,
      );
      expect(await dynamicView.findByTestId('mock-file-preview')).toBeTruthy();
      expect(dynamicView.queryByTestId('mock-file-editor-content')).toBeNull();
    } finally {
      restoreRo();
    }
  });

  it('opens modified .md/.markdown rows from the Changes list in FilePreviewPane (source), while .ts rows open diff and explicit Diff toggle works', async () => {
    const restoreRo = makeResizeObserverStub();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ enabled: false }), { status: 200 })));
    const { ws, readReqs, diffReqs, sendMsg } = makeWsFactory();
    try {
      const view = render(
        <FileBrowser
          ws={ws}
          serverId="srv-changes"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          changesRootPath="/repo"
          defaultTab="changes"
          forceDefaultTab
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.git_status_response',
          requestId: 'git-status-1',
          path: '/repo',
          status: 'ok',
          files: [
            { path: '/repo/docs.markdown', code: 'M', additions: 2, deletions: 1 },
            { path: '/repo/index.ts', code: 'M', additions: 1, deletions: 0 },
          ],
          totalCount: 2,
          truncated: false,
        } as unknown as ServerMessage);
      });

      // Click modified .markdown row -> renders FilePreviewPane, NOT .fb-diff
      await act(async () => {
        fireEvent.click(await view.findByText('docs.markdown'));
      });
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: readReqs.at(-1)!.requestId,
          path: '/repo/docs.markdown',
          status: 'ok',
          content: '# Updated Docs',
          encoding: 'utf8',
        } as unknown as ServerMessage);
        sendMsg({
          type: 'fs.git_diff_response',
          requestId: diffReqs.at(-1)!.requestId,
          path: '/repo/docs.markdown',
          status: 'ok',
          diff: '@@ -1 +1 @@\n-# Docs\n+# Updated Docs',
        } as unknown as ServerMessage);
      });
      expect(await view.findByTestId('mock-file-preview')).toBeTruthy();
      expect(document.querySelector('.fb-diff')).toBeNull();

      // Explicit Diff toggle button switches to diff view
      await act(async () => {
        fireEvent.click(view.getByText('file_browser.view_diff'));
      });
      expect(document.querySelector('.fb-diff')).toBeTruthy();

      // Non-Markdown modified row (.ts) still opens diff directly
      await act(async () => {
        fireEvent.click(view.getByText('index.ts'));
      });
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: readReqs.at(-1)!.requestId,
          path: '/repo/index.ts',
          status: 'ok',
          content: 'export const v = 2;',
          encoding: 'utf8',
        } as unknown as ServerMessage);
        sendMsg({
          type: 'fs.git_diff_response',
          requestId: diffReqs.at(-1)!.requestId,
          path: '/repo/index.ts',
          status: 'ok',
          diff: '@@ -1 +1 @@\n-export const v = 1;\n+export const v = 2;',
        } as unknown as ServerMessage);
      });
      await waitFor(() => expect(document.querySelector('.fb-diff')).toBeTruthy());
    } finally {
      restoreRo();
    }
  });

  it('switches .markdown and .Markdown to ONLYOFFICE (fileType md) via config route and switches back to Built-in Preview', async () => {
    const restoreRo = makeResizeObserverStub();
    const origDocsApi = window.DocsAPI;
    const { resetOnlyOfficePrewarm } = await import('../../src/onlyoffice-preload.js');
    resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });

    const docEditors: Array<Record<string, unknown>> = [];
    const originalAppend = document.head.appendChild.bind(document.head);
    const appendSpy = vi.spyOn(document.head, 'appendChild').mockImplementation((node: Node) => {
      const res = originalAppend(node);
      const el = node as HTMLScriptElement;
      if (el.tagName === 'SCRIPT' && el.dataset?.onlyofficeSrc) {
        setTimeout(() => {
          (window as unknown as { DocsAPI: { DocEditor: unknown } }).DocsAPI = {
            DocEditor: vi.fn((_id: string, cfg: Record<string, unknown>) => {
              docEditors.push(cfg);
              return { destroyEditor: vi.fn() };
            }),
          };
          el.onload?.(new Event('load'));
        }, 0);
      }
      return res;
    });

    const configPaths: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/onlyoffice/config')) {
        const parsed = new URL(url, 'http://localhost');
        const reqPath = parsed.searchParams.get('path') ?? '';
        configPaths.push(reqPath);
        return new Response(JSON.stringify({
          enabled: true,
          role: 'editor',
          allowDownload: true,
          canManageShare: false,
          isOwner: true,
          mode: 'edit',
          scriptUrl: 'https://onlyoffice.test/web-apps/apps/api/documents/api.js',
          fileUrl: `https://files.test${reqPath}`,
          config: {
            documentType: 'word',
            document: {
              title: reqPath.split('/').pop(),
              url: `https://files.test${reqPath}`,
              fileType: 'md',
              key: `k-${configPaths.length}`,
            },
            editorConfig: { mode: 'edit' },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ item: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const { ws, readReqs, sendMsg } = makeWsFactory();
    try {
      let expectedEditors = 0;
      for (const targetPath of ['/repo/notes.markdown', '/repo/Notes.Markdown']) {
        expectedEditors += 1;
        const view = render(
          <FileBrowser
            ws={ws}
            serverId="srv-md-switch"
            mode="file-single"
            layout="panel"
            initialPath="/repo"
            autoPreviewPath={targetPath}
            onConfirm={vi.fn()}
          />,
        );
        await act(async () => {
          sendMsg({
            type: 'fs.read_response',
            requestId: readReqs.at(-1)!.requestId,
            path: targetPath,
            status: 'ok',
            content: '# Original',
            mtime: 100,
            encoding: 'utf8',
          } as unknown as ServerMessage);
        });
        expect(await view.findByTestId('mock-file-preview')).toBeTruthy();

        await act(async () => {
          fireEvent.click(view.getByTestId('fb-open-csv-office-btn'));
        });
        await waitFor(() => expect(configPaths.at(-1)).toBe(targetPath));
        await waitFor(() => expect(docEditors).toHaveLength(expectedEditors));
        const cfg = docEditors.at(-1) as { document: { fileType: string; title: string } };
        expect(cfg.document.fileType).toBe('md');
        expect(cfg.document.title).toBe(targetPath.split('/').pop());

        const backBtn = await view.findByTestId('fb-switch-native-editor-btn');
        expect(backBtn.textContent).toBe('file_browser.builtin_preview');
        const readCountBefore = readReqs.length;
        await act(async () => {
          fireEvent.click(backBtn);
        });
        expect(readReqs.length).toBe(readCountBefore + 1);
        await act(async () => {
          sendMsg({
            type: 'fs.read_response',
            requestId: readReqs.at(-1)!.requestId,
            path: targetPath,
            status: 'ok',
            content: '# Updated in Cloud Doc',
            mtime: 200,
            encoding: 'utf8',
          } as unknown as ServerMessage);
        });
        expect((await view.findByTestId('mock-file-preview')).textContent).toBe('# Updated in Cloud Doc');
        expect(view.queryByTestId('mock-file-editor-content')).toBeNull();
        view.unmount();
      }
    } finally {
      appendSpy.mockRestore();
      window.DocsAPI = origDocsApi;
      restoreRo();
    }
  });

  it('ignores stale in-flight auto-refresh read/diff responses arriving after manually switching to Cloud Doc Preview', async () => {
    vi.useFakeTimers();
    const restoreRo = makeResizeObserverStub();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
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
          fileUrl: 'https://files.test/race.markdown',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('https://files.test/race.markdown')) {
        return new Response('# Race Initial', { status: 200 });
      }
      return new Response(JSON.stringify({ item: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const { ws, readReqs, diffReqs, sendMsg } = makeWsFactory();
    try {
      const view = render(
        <FileBrowser
          ws={ws}
          serverId="srv-race"
          mode="file-single"
          layout="panel"
          initialPath="/repo"
          autoPreviewPath="/repo/race.markdown"
          onConfirm={vi.fn()}
        />,
      );
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: readReqs.at(-1)!.requestId,
          path: '/repo/race.markdown',
          status: 'ok',
          content: '# Race Initial',
          mtime: 1000,
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      expect(view.getByTestId('mock-file-preview').textContent).toBe('# Race Initial');

      // Advance 8s so auto-refresh sends an in-flight read request (still unresolved)
      await act(async () => {
        vi.advanceTimersByTime(8_000);
      });
      expect(readReqs.length).toBe(2);
      const staleRefreshReqId = readReqs[1]!.requestId;
      const initialDiffReqId = diffReqs[0]?.requestId;

      // User clicks Cloud Doc Preview BEFORE the in-flight refresh responds
      await act(async () => {
        fireEvent.click(view.getByTestId('fb-open-csv-office-btn'));
      });
      // Now deliver stale changed read & diff responses from before the switch
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: staleRefreshReqId,
          path: '/repo/race.markdown',
          status: 'ok',
          content: '# STALE EXTERNAL UPDATE',
          mtime: 1005,
          encoding: 'utf8',
        } as unknown as ServerMessage);
        if (initialDiffReqId) {
          sendMsg({
            type: 'fs.git_diff_response',
            requestId: initialDiffReqId,
            path: '/repo/race.markdown',
            status: 'ok',
            diff: '@@ -1 +1 @@\n-# Race Initial\n+# STALE EXTERNAL UPDATE',
          } as unknown as ServerMessage);
        }
      });

      // Must stay in Cloud Doc Preview (office) rendering local fallback via text/markdown MIME, NEVER revert to FilePreviewPane!
      vi.useRealTimers();
      expect(view.queryByTestId('mock-file-preview')).toBeNull();
      expect((await view.findByTestId('office-preview-text-fallback')).textContent).toBe('# Race Initial');
      expect(view.getByTestId('fb-switch-native-editor-btn').textContent).toBe('file_browser.builtin_preview');

      // Switching back starts a fresh read cycle and lands on Built-in Preview
      const readsBeforeBack = readReqs.length;
      await act(async () => {
        fireEvent.click(view.getByTestId('fb-switch-native-editor-btn'));
      });
      expect(readReqs.length).toBe(readsBeforeBack + 1);
      await act(async () => {
        sendMsg({
          type: 'fs.read_response',
          requestId: readReqs.at(-1)!.requestId,
          path: '/repo/race.markdown',
          status: 'ok',
          content: '# Fresh After Return',
          mtime: 1010,
          encoding: 'utf8',
        } as unknown as ServerMessage);
      });
      expect(screen.getByTestId('mock-file-preview').textContent).toBe('# Fresh After Return');
    } finally {
      restoreRo();
    }
  });
});
