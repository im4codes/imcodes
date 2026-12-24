/**
 * @vitest-environment jsdom
 */
import { cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

const stableT = (key: string) => key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: stableT, i18n: { language: 'en', changeLanguage: () => Promise.resolve() } }),
  Trans: ({ children }: { children?: unknown }) => children,
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('../../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api.js')>();
  return {
    ...actual,
    buildAttachmentDownloadUrl: vi.fn(async (_serverId: string, downloadId: string) => `https://host/dl/${downloadId}`),
    recordRecentDocumentApi: vi.fn(async () => {}),
  };
});

const { FileBrowser } = await import('../../src/components/FileBrowser.js');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('FileBrowser same-path image preview conditional revalidation', () => {
  it('revalidates a cached image preview with cachedVersion on reopen and refreshes when replaced', async () => {
    const fsReadCalls: Array<{ path: string; sessionName?: string; options?: unknown }> = [];
    const handlers = new Set<(msg: any) => void>();
    const ws = {
      connected: true,
      onMessage: vi.fn((cb: (msg: any) => void) => {
        handlers.add(cb);
        return () => handlers.delete(cb);
      }),
      onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
      fsLs: vi.fn(() => 'ls-1'),
      fsGitStatus: vi.fn(() => 'gs-1'),
      fsGitDiff: vi.fn(() => 'gd-1'),
      fsReadFile: vi.fn((path: string, sessionName?: string, options?: unknown) => {
        fsReadCalls.push({ path, sessionName, options });
        return `read-${fsReadCalls.length}`;
      }),
      forgetOwnedDataRequest: vi.fn(),
    };

    const previewUpdates: any[] = [];
    render(
      <FileBrowser
        ws={ws as any}
        mode="file-single"
        layout="panel"
        serverId="srv-1"
        sessionName="deck_test"
        scopeToSessionRoot
        autoPreviewPath="/repo/shot.png"
        initialPreview={{
          status: 'image',
          path: '/repo/shot.png',
          dataUrl: 'https://host/dl/old-handle',
          downloadId: 'old-handle',
          fileVersion: '100:1000',
        }}
        onConfirm={() => {}}
        onPreviewStateChange={(u) => previewUpdates.push(u)}
        hideFooter
      />,
    );

    // Must immediately issue conditional revalidation with cachedVersion
    await waitFor(() => expect(fsReadCalls.length).toBeGreaterThanOrEqual(1));
    expect(fsReadCalls[0]).toMatchObject({
      path: '/repo/shot.png',
      sessionName: 'deck_test',
      options: { chatFileReference: true, cachedVersion: '100:1000' },
    });

    // Disk image replaced -> new download handle and fileVersion update preview state
    for (const h of handlers) {
      h({
        type: 'fs.read_response',
        requestId: 'read-1',
        path: '/repo/shot.png',
        status: 'ok',
        previewMode: 'stream',
        mimeType: 'image/png',
        downloadId: 'new-handle',
        size: 250,
        mtime: 2000,
        mtimeMs: 2000,
        fileVersion: '250:2000',
      });
    }

    await waitFor(() => {
      expect(previewUpdates.some((u) => (
        u.preview?.status === 'image'
        && u.preview?.dataUrl === 'https://host/dl/new-handle'
        && u.preview?.fileVersion === '250:2000'
      ))).toBe(true);
    });
  });

  it('keeps cached image with zero churn when daemon responds notModified: true', async () => {
    const handlers = new Set<(msg: any) => void>();
    const ws = {
      connected: true,
      onMessage: vi.fn((cb: (msg: any) => void) => {
        handlers.add(cb);
        return () => handlers.delete(cb);
      }),
      onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
      fsLs: vi.fn(() => 'ls-1'),
      fsGitStatus: vi.fn(() => 'gs-1'),
      fsGitDiff: vi.fn(() => 'gd-1'),
      fsReadFile: vi.fn(() => 'read-notmod'),
      forgetOwnedDataRequest: vi.fn(),
    };

    const previewUpdates: any[] = [];
    render(
      <FileBrowser
        ws={ws as any}
        mode="file-single"
        layout="panel"
        serverId="srv-1"
        sessionName="deck_test"
        scopeToSessionRoot
        autoPreviewPath="/repo/shot.png"
        initialPreview={{
          status: 'image',
          path: '/repo/shot.png',
          dataUrl: 'https://host/dl/stable-handle',
          downloadId: 'stable-handle',
          fileVersion: '100:1000',
        }}
        onConfirm={() => {}}
        onPreviewStateChange={(u) => previewUpdates.push(u)}
        hideFooter
      />,
    );

    await waitFor(() => expect(ws.fsReadFile).toHaveBeenCalledTimes(1));
    const updatesBefore = previewUpdates.length;

    for (const h of handlers) {
      h({
        type: 'fs.read_response',
        requestId: 'read-notmod',
        path: '/repo/shot.png',
        status: 'ok',
        notModified: true,
        size: 100,
        mtime: 1000,
        mtimeMs: 1000,
        fileVersion: '100:1000',
      });
    }

    await new Promise((r) => setTimeout(r, 20));
    expect(previewUpdates.length).toBe(updatesBefore);
    expect(previewUpdates[previewUpdates.length - 1]?.preview).toMatchObject({
      status: 'image',
      dataUrl: 'https://host/dl/stable-handle',
      fileVersion: '100:1000',
    });
  });
});
