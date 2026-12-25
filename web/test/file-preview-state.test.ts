import { describe, expect, it } from 'vitest';
import {
  MAX_MINIMIZED_FILE_PREVIEWS,
  applyFilePreviewEntryUpdate,
  applyFilePreviewRequestUpdate,
  buildFilePreviewCacheKey,
  buildFilePreviewKey,
  closeFilePreviewEntry,
  minimizeFilePreviewEntry,
  openOrRestoreFilePreviewEntry,
  resolveFilePreviewTitle,
  restoreFilePreviewEntry,
  updateFilePreviewCache,
} from '../src/file-preview-state.js';
import type {
  FilePreviewCache,
  FilePreviewRequestWithViewMode,
  FilePreviewUpdateWithViewMode,
  RetainedFilePreviewEntry,
} from '../src/file-preview-state.js';

describe('file preview state coordination', () => {
  it('ignores stale completed updates for a previous file after a newer preview request is active', () => {
    const active: FilePreviewRequestWithViewMode = {
      path: '/repo/bar.ts',
      rootPath: '/repo',
      preferDiff: false,
      preview: { status: 'loading', path: '/repo/bar.ts' },
    };
    const stale: FilePreviewUpdateWithViewMode = {
      path: '/repo/foo.ts',
      preferDiff: true,
      preview: { status: 'ok', path: '/repo/foo.ts', content: 'old foo', diff: '+old foo' },
    };

    expect(applyFilePreviewRequestUpdate(active, stale)).toBe(active);
  });

  it('accepts cross-file loading updates from the floating preview file list', () => {
    const active: FilePreviewRequestWithViewMode = {
      path: '/repo/foo.ts',
      rootPath: '/repo',
      preferDiff: false,
      preview: { status: 'ok', path: '/repo/foo.ts', content: 'foo' },
    };
    const nextLoading: FilePreviewUpdateWithViewMode = {
      path: '/repo/bar.ts',
      preferDiff: false,
      preview: { status: 'loading', path: '/repo/bar.ts' },
    };

    expect(applyFilePreviewRequestUpdate(active, nextLoading)).toEqual({
      path: '/repo/bar.ts',
      rootPath: '/repo',
      preferDiff: false,
      previewViewMode: 'source',
      preview: { status: 'loading', path: '/repo/bar.ts' },
    });
  });

  it('carries preview view mode on cross-file loading updates', () => {
    const active: FilePreviewRequestWithViewMode = {
      path: '/repo/foo.html',
      rootPath: '/repo',
      preferDiff: false,
      previewViewMode: 'source',
      preview: { status: 'ok', path: '/repo/foo.html', content: '<p>foo</p>' },
    };
    const nextLoading: FilePreviewUpdateWithViewMode = {
      path: '/repo/bar.html',
      preferDiff: false,
      previewViewMode: 'html-render',
      preview: { status: 'loading', path: '/repo/bar.html' },
    };

    expect(applyFilePreviewRequestUpdate(active, nextLoading)).toEqual({
      path: '/repo/bar.html',
      rootPath: '/repo',
      preferDiff: false,
      previewViewMode: 'html-render',
      preview: { status: 'loading', path: '/repo/bar.html' },
    });
  });

  it('updates the active request for richer same-file preview content', () => {
    const active: FilePreviewRequestWithViewMode = {
      path: '/repo/foo.ts',
      rootPath: '/repo',
      preferDiff: undefined,
      preview: { status: 'loading', path: '/repo/foo.ts' },
    };
    const done: FilePreviewUpdateWithViewMode = {
      path: '/repo/foo.ts',
      preferDiff: true,
      preview: { status: 'ok', path: '/repo/foo.ts', content: 'new foo', diff: '+new foo' },
    };

    expect(applyFilePreviewRequestUpdate(active, done)).toEqual({
      path: '/repo/foo.ts',
      rootPath: '/repo',
      preferDiff: true,
      previewViewMode: 'source',
      preview: { status: 'ok', path: '/repo/foo.ts', content: 'new foo', diff: '+new foo' },
    });
  });

  it('preserves html render mode when same-file ok updates omit the mode', () => {
    const active: FilePreviewRequestWithViewMode = {
      path: '/repo/page.html',
      rootPath: '/repo',
      preferDiff: false,
      previewViewMode: 'html-render',
      preview: { status: 'loading', path: '/repo/page.html' },
    };

    expect(applyFilePreviewRequestUpdate(active, {
      path: '/repo/page.html',
      preferDiff: false,
      preview: { status: 'ok', path: '/repo/page.html', content: '<h1>done</h1>' },
    })).toEqual({
      path: '/repo/page.html',
      rootPath: '/repo',
      preferDiff: false,
      previewViewMode: 'html-render',
      preview: { status: 'ok', path: '/repo/page.html', content: '<h1>done</h1>' },
    });
  });

  it('preserves html render mode when same-file error updates omit the mode', () => {
    const active: FilePreviewRequestWithViewMode = {
      path: '/repo/missing.html',
      rootPath: '/repo',
      preferDiff: false,
      previewViewMode: 'html-render',
      preview: { status: 'loading', path: '/repo/missing.html' },
    };

    expect(applyFilePreviewRequestUpdate(active, {
      path: '/repo/missing.html',
      preferDiff: false,
      preview: { status: 'error', path: '/repo/missing.html', error: 'not found' },
    })).toEqual({
      path: '/repo/missing.html',
      rootPath: '/repo',
      preferDiff: false,
      previewViewMode: 'html-render',
      preview: { status: 'error', path: '/repo/missing.html', error: 'not found' },
    });
  });

  it('allows explicit same-file mode updates to replace the current request mode', () => {
    const active: FilePreviewRequestWithViewMode = {
      path: '/repo/page.html',
      rootPath: '/repo',
      preferDiff: false,
      previewViewMode: 'html-render',
      preview: { status: 'ok', path: '/repo/page.html', content: '<h1>done</h1>' },
    };

    expect(applyFilePreviewRequestUpdate(active, {
      path: '/repo/page.html',
      preferDiff: false,
      previewViewMode: 'source',
      preview: { status: 'ok', path: '/repo/page.html', content: '<h1>done</h1>' },
    })).toEqual({
      path: '/repo/page.html',
      rootPath: '/repo',
      preferDiff: false,
      previewViewMode: 'source',
      preview: { status: 'ok', path: '/repo/page.html', content: '<h1>done</h1>' },
    });
  });

  it('does not churn the active request for structurally identical loading updates', () => {
    const active: FilePreviewRequestWithViewMode = {
      path: '/repo/foo.ts',
      rootPath: '/repo',
      preferDiff: false,
      preview: { status: 'loading', path: '/repo/foo.ts' },
    };

    expect(applyFilePreviewRequestUpdate(active, {
      path: '/repo/foo.ts',
      preferDiff: false,
      preview: { status: 'loading', path: '/repo/foo.ts' },
    })).toBe(active);
  });

  it('treats omitted request view mode as source when a same-file update changes state', () => {
    const active: FilePreviewRequestWithViewMode = {
      path: '/repo/foo.ts',
      rootPath: '/repo',
      preferDiff: false,
      preview: { status: 'loading', path: '/repo/foo.ts' },
    };

    expect(applyFilePreviewRequestUpdate(active, {
      path: '/repo/foo.ts',
      preferDiff: false,
      preview: { status: 'error', path: '/repo/foo.ts', error: 'boom' },
    })).toEqual({
      path: '/repo/foo.ts',
      rootPath: '/repo',
      preferDiff: false,
      previewViewMode: 'source',
      preview: { status: 'error', path: '/repo/foo.ts', error: 'boom' },
    });
  });

  it('does not churn the preview cache for structurally identical preview updates', () => {
    const cache: FilePreviewCache = {
      '/repo/foo.ts': {
        preferDiff: false,
        previewViewMode: 'source',
        preview: { status: 'ok' as const, path: '/repo/foo.ts', content: 'foo' },
      },
    };

    expect(updateFilePreviewCache(cache, {
      path: '/repo/foo.ts',
      preferDiff: false,
      preview: { status: 'ok', path: '/repo/foo.ts', content: 'foo' },
    })).toBe(cache);
  });

  it('stores source mode in the preview cache when updates omit the mode', () => {
    expect(updateFilePreviewCache({}, {
      path: '/repo/foo.ts',
      preferDiff: false,
      preview: { status: 'ok', path: '/repo/foo.ts', content: 'foo' },
    })).toEqual({
      '/repo/foo.ts': {
        preferDiff: false,
        previewViewMode: 'source',
        preview: { status: 'ok', path: '/repo/foo.ts', content: 'foo' },
      },
    });
  });

  it('updates the preview cache when content is identical but view mode changes', () => {
    const cache: FilePreviewCache = {
      '/repo/page.html': {
        preferDiff: false,
        previewViewMode: 'source',
        preview: { status: 'ok', path: '/repo/page.html', content: '<p>same</p>' },
      },
    };

    expect(updateFilePreviewCache(cache, {
      path: '/repo/page.html',
      preferDiff: false,
      previewViewMode: 'html-render',
      preview: { status: 'ok', path: '/repo/page.html', content: '<p>same</p>' },
    })).toEqual({
      '/repo/page.html': {
        preferDiff: false,
        previewViewMode: 'html-render',
        preview: { status: 'ok', path: '/repo/page.html', content: '<p>same</p>' },
      },
    });
  });
});

describe('multi-preview retention and minimized dock state helpers', () => {
  it('distinguishes keys by serverId, sessionName, rootPath, and path', () => {
    const k1 = buildFilePreviewKey('srv-a', { path: '/repo/a.ts', rootPath: '/repo', sessionName: 's1' });
    const k2 = buildFilePreviewKey('srv-b', { path: '/repo/a.ts', rootPath: '/repo', sessionName: 's1' });
    const k3 = buildFilePreviewKey('srv-a', { path: '/repo/a.ts', rootPath: '/repo', sessionName: 's2' });
    const k4 = buildFilePreviewKey('srv-a', { path: '/repo/b.ts', rootPath: '/repo', sessionName: 's1' });
    expect(new Set([k1, k2, k3, k4]).size).toBe(4);
  });

  it('retains minimized previews when opening another file and restores existing instance without duplicating', () => {
    let entries: RetainedFilePreviewEntry[] = [];
    const openA = openOrRestoreFilePreviewEntry(entries, {
      serverId: 'srv-1',
      request: { path: '/repo/a.md', rootPath: '/repo', preview: { status: 'ok', path: '/repo/a.md', content: 'A' } },
      initialPath: '/repo',
      mountSeq: 1,
      now: 100,
    });
    entries = openA.entries;
    expect(openA.reused).toBe(false);
    expect(openA.target.windowId).toBe('file-preview');

    // Minimize A
    entries = minimizeFilePreviewEntry(entries, openA.target.key, 200).entries;
    expect(entries[0].minimized).toBe(true);

    // Open B while A is minimized — A remains minimized, B gets distinct windowId
    const openB = openOrRestoreFilePreviewEntry(entries, {
      serverId: 'srv-1',
      request: { path: '/repo/b.md', rootPath: '/repo', preview: { status: 'ok', path: '/repo/b.md', content: 'B' } },
      initialPath: '/repo',
      mountSeq: 2,
      now: 300,
    });
    entries = openB.entries;
    expect(entries).toHaveLength(2);
    expect(entries[0].minimized).toBe(true);
    expect(openB.target.windowId).toBe('file-preview-2');

    // Reopen A — restores in place with exact same mountKey, windowId, and loaded preview state
    const reopenA = openOrRestoreFilePreviewEntry(entries, {
      serverId: 'srv-1',
      request: { path: '/repo/a.md', rootPath: '/repo' },
      initialPath: '/repo',
      mountSeq: 3,
      now: 400,
      preserveExistingOnRestore: true,
    });
    entries = reopenA.entries;
    expect(reopenA.reused).toBe(true);
    expect(entries).toHaveLength(2);
    expect(reopenA.target.mountKey).toBe(openA.target.mountKey);
    expect(reopenA.target.windowId).toBe('file-preview');
    expect(reopenA.target.minimized).toBe(false);
    expect(reopenA.target.request.preview).toEqual({ status: 'ok', path: '/repo/a.md', content: 'A' });
  });

  it('evicts oldest minimized preview when exceeding MAX_MINIMIZED_FILE_PREVIEWS without evicting active previews', () => {
    let entries: RetainedFilePreviewEntry[] = [];
    for (let i = 0; i < MAX_MINIMIZED_FILE_PREVIEWS + 1; i += 1) {
      const opened = openOrRestoreFilePreviewEntry(entries, {
        serverId: 'srv-1',
        request: { path: `/repo/doc-${i}.md`, rootPath: '/repo' },
        initialPath: '/repo',
        mountSeq: i + 1,
        now: 100 + i,
      });
      entries = minimizeFilePreviewEntry(opened.entries, opened.target.key, 1000 + i).entries;
    }
    expect(entries.filter((e) => e.minimized)).toHaveLength(MAX_MINIMIZED_FILE_PREVIEWS);
    expect(entries.some((e) => e.request.path === '/repo/doc-0.md')).toBe(false);
    expect(entries.some((e) => e.request.path === `/repo/doc-${MAX_MINIMIZED_FILE_PREVIEWS}.md`)).toBe(true);

    // Adding an active preview does not evict any minimized entry
    const active = openOrRestoreFilePreviewEntry(entries, {
      serverId: 'srv-1',
      request: { path: '/repo/active.md', rootPath: '/repo' },
      initialPath: '/repo',
      mountSeq: 99,
      now: 2000,
    });
    expect(active.entries.filter((e) => e.minimized)).toHaveLength(MAX_MINIMIZED_FILE_PREVIEWS);
    expect(active.entries.filter((e) => !e.minimized)).toHaveLength(1);
  });

  it('updates, restores, and closes only the targeted preview entry', () => {
    const a = openOrRestoreFilePreviewEntry([], {
      serverId: 'srv-1',
      request: { path: '/repo/a.md', rootPath: '/repo' },
      initialPath: '/repo',
      mountSeq: 1,
      now: 10,
    });
    const b = openOrRestoreFilePreviewEntry(a.entries, {
      serverId: 'srv-1',
      request: { path: '/repo/b.md', rootPath: '/repo' },
      initialPath: '/repo',
      mountSeq: 2,
      now: 20,
    });
    let entries = minimizeFilePreviewEntry(b.entries, a.target.key, 30).entries;
    entries = applyFilePreviewEntryUpdate(entries, a.target.key, {
      path: '/repo/a.md',
      preferDiff: false,
      preview: { status: 'ok', path: '/repo/a.md', content: 'updated A' },
    });
    expect(entries[0].request.preview).toEqual({ status: 'ok', path: '/repo/a.md', content: 'updated A' });
    expect(entries[1].request.preview).toBeUndefined();

    const restored = restoreFilePreviewEntry(entries, a.target.key, 40);
    expect(restored.target?.minimized).toBe(false);

    const closed = closeFilePreviewEntry(restored.entries, a.target.key);
    expect(closed.removed?.request.path).toBe('/repo/a.md');
    expect(closed.entries).toHaveLength(1);
    expect(closed.entries[0].request.path).toBe('/repo/b.md');
  });

  it('preserves minimized html-render mode when reopened from a ChatView-style source/loading link', () => {
    const openA = openOrRestoreFilePreviewEntry([], {
      serverId: 'srv-1',
      request: {
        path: '/repo/index.html',
        sessionName: 's1',
        rootPath: '/repo',
        preferDiff: false,
        previewViewMode: 'html-render',
        preview: { status: 'ok', path: '/repo/index.html', content: '<h1>Rendered</h1>' },
      },
      initialPath: '/repo',
      mountSeq: 1,
      now: 100,
    });
    const minimized = minimizeFilePreviewEntry(openA.entries, openA.target.key, 200).entries;

    // ChatView plain link always sends previewViewMode:'source', preferDiff:false, preview:{status:'loading'}
    const reopened = openOrRestoreFilePreviewEntry(minimized, {
      serverId: 'srv-1',
      request: {
        path: '/repo/index.html',
        sessionName: 's1',
        rootPath: '/repo',
        preferDiff: false,
        previewViewMode: 'source',
        preview: { status: 'loading', path: '/repo/index.html' },
      },
      initialPath: '/repo',
      mountSeq: 2,
      now: 300,
    });
    expect(reopened.reused).toBe(true);
    expect(reopened.entries).toHaveLength(1);
    expect(reopened.target.minimized).toBe(false);
    expect(reopened.target.request.previewViewMode).toBe('html-render');
    expect(reopened.target.request.preview).toEqual({ status: 'ok', path: '/repo/index.html', content: '<h1>Rendered</h1>' });
  });

  it('matches current file path after A -> B navigation inside the same window instead of stale initial key', () => {
    const openA = openOrRestoreFilePreviewEntry([], {
      serverId: 'srv-1',
      request: {
        path: '/repo/a.md',
        sessionName: 's1',
        rootPath: '/repo',
        preview: { status: 'ok', path: '/repo/a.md', content: 'A' },
      },
      initialPath: '/repo',
      mountSeq: 1,
      now: 100,
    });
    // Navigate A -> B inside the same window
    let entries = applyFilePreviewEntryUpdate(openA.entries, openA.target.key, {
      path: '/repo/b.md',
      preferDiff: false,
      preview: { status: 'loading', path: '/repo/b.md' },
    });
    entries = applyFilePreviewEntryUpdate(entries, openA.target.key, {
      path: '/repo/b.md',
      preferDiff: false,
      preview: { status: 'ok', path: '/repo/b.md', content: 'B' },
    });
    entries = minimizeFilePreviewEntry(entries, openA.target.key, 200).entries;

    // Reopening A must open a NEW preview for A (never return the window holding B)
    const reopenA = openOrRestoreFilePreviewEntry(entries, {
      serverId: 'srv-1',
      request: {
        path: '/repo/a.md',
        sessionName: 's1',
        rootPath: '/repo',
        preview: { status: 'loading', path: '/repo/a.md' },
      },
      initialPath: '/repo',
      mountSeq: 2,
      now: 300,
    });
    expect(reopenA.reused).toBe(false);
    expect(reopenA.entries).toHaveLength(2);
    expect(reopenA.target.request.path).toBe('/repo/a.md');
    expect(reopenA.entries[0].request.path).toBe('/repo/b.md');
    expect(reopenA.entries[0].minimized).toBe(true);
    expect(reopenA.target.key).not.toBe(reopenA.entries[0].key);

    // Reopening B restores the existing window holding B
    const reopenB = openOrRestoreFilePreviewEntry(reopenA.entries, {
      serverId: 'srv-1',
      request: { path: '/repo/b.md', sessionName: 's1', rootPath: '/repo' },
      initialPath: '/repo',
      mountSeq: 3,
      now: 400,
    });
    expect(reopenB.reused).toBe(true);
    expect(reopenB.target.request.path).toBe('/repo/b.md');
    expect(reopenB.target.key).toBe(openA.target.key);
  });

  it('prefers restoring the minimized original B instance when active A navigates to B (same-identity collision)', () => {
    const openA = openOrRestoreFilePreviewEntry([], {
      serverId: 'srv-1',
      request: {
        path: '/repo/a.html',
        sessionName: 's1',
        rootPath: '/repo',
        previewViewMode: 'source',
        preview: { status: 'ok', path: '/repo/a.html', content: 'A source' },
      },
      initialPath: '/repo',
      mountSeq: 1,
      now: 100,
    });
    const openB = openOrRestoreFilePreviewEntry(openA.entries, {
      serverId: 'srv-1',
      request: {
        path: '/repo/b.html',
        sessionName: 's1',
        rootPath: '/repo',
        previewViewMode: 'html-render',
        preview: { status: 'ok', path: '/repo/b.html', content: '<h1>B rendered</h1>' },
      },
      initialPath: '/repo',
      mountSeq: 2,
      now: 200,
    });
    // Minimize B (window file-preview-2, html-render)
    let entries = minimizeFilePreviewEntry(openB.entries, openB.target.key, 300).entries;
    // Active A (window file-preview, source) navigates in-window to B
    entries = applyFilePreviewEntryUpdate(entries, openA.target.key, {
      path: '/repo/b.html',
      preferDiff: false,
      previewViewMode: 'source',
      preview: { status: 'loading', path: '/repo/b.html' },
    });
    entries = applyFilePreviewEntryUpdate(entries, openA.target.key, {
      path: '/repo/b.html',
      preferDiff: false,
      previewViewMode: 'source',
      preview: { status: 'ok', path: '/repo/b.html', content: 'B source in A' },
    });

    // Reopening B from chat must restore the minimized original B instance (file-preview-2, html-render)
    const reopenB = openOrRestoreFilePreviewEntry(entries, {
      serverId: 'srv-1',
      request: {
        path: '/repo/b.html',
        sessionName: 's1',
        rootPath: '/repo',
        preferDiff: false,
        previewViewMode: 'source',
        preview: { status: 'loading', path: '/repo/b.html' },
      },
      initialPath: '/repo',
      mountSeq: 3,
      now: 400,
    });
    expect(reopenB.reused).toBe(true);
    expect(reopenB.target.windowId).toBe('file-preview-2');
    expect(reopenB.target.key).toBe(openB.target.key);
    expect(reopenB.target.minimized).toBe(false);
    expect(reopenB.target.request.previewViewMode).toBe('html-render');
    expect(reopenB.target.request.preview).toEqual({ status: 'ok', path: '/repo/b.html', content: '<h1>B rendered</h1>' });
  });

  it('isolates cache keys and entry updates for same absolute path across different sessions', () => {
    const k1 = buildFilePreviewCacheKey('srv-1', 's1', '/repo', '/repo/same.ts');
    const k2 = buildFilePreviewCacheKey('srv-1', 's2', '/repo', '/repo/same.ts');
    expect(k1).not.toBe(k2);

    let cache: FilePreviewCache = {};
    cache = updateFilePreviewCache(cache, {
      path: '/repo/same.ts',
      preferDiff: false,
      previewViewMode: 'source',
      preview: { status: 'ok', path: '/repo/same.ts', content: 'source' },
    }, k1);
    cache = updateFilePreviewCache(cache, {
      path: '/repo/same.ts',
      preferDiff: true,
      previewViewMode: 'diff',
      preview: { status: 'ok', path: '/repo/same.ts', content: 'diff', diff: '+x' },
    }, k2);

    // Re-publishing identical scoped state returns the exact same cache object (no churn)
    const afterNoop = updateFilePreviewCache(cache, {
      path: '/repo/same.ts',
      preferDiff: false,
      previewViewMode: 'source',
      preview: { status: 'ok', path: '/repo/same.ts', content: 'source' },
    }, k1);
    expect(afterNoop).toBe(cache);
    expect(cache[k1].previewViewMode).toBe('source');
    expect(cache[k2].previewViewMode).toBe('diff');
  });

  it('uses the localized fallback in resolveFilePreviewTitle when path has no filename', () => {
    expect(resolveFilePreviewTitle('/repo/docs/guide.md', '预览')).toBe('guide.md');
    expect(resolveFilePreviewTitle('C:\\repo\\notes.txt', '预览')).toBe('notes.txt');
    expect(resolveFilePreviewTitle('   ', '预览')).toBe('预览');
    expect(resolveFilePreviewTitle('', 'Vista previa')).toBe('Vista previa');
  });
});
