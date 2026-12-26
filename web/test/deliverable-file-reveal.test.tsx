/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { DELIVERABLE_ITEM_KINDS, DELIVERABLE_MEDIA_CATEGORIES, DELIVERABLE_SOURCES, type DeliverableRecord } from '@shared/deliverables.js';

const apiMocks = vi.hoisted(() => ({
  listDeliverables: vi.fn(),
  getDeliverable: vi.fn(),
  recordDeliverable: vi.fn(),
  updateDeliverable: vi.fn(),
  deleteDeliverable: vi.fn(),
}));

vi.mock('../src/api/deliverables.js', () => ({
  listDeliverables: (...args: unknown[]) => apiMocks.listDeliverables(...args),
  getDeliverable: (...args: unknown[]) => apiMocks.getDeliverable(...args),
  recordDeliverable: (...args: unknown[]) => apiMocks.recordDeliverable(...args),
  updateDeliverable: (...args: unknown[]) => apiMocks.updateDeliverable(...args),
  deleteDeliverable: (...args: unknown[]) => apiMocks.deleteDeliverable(...args),
}));
vi.mock('../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({ value: true, rawValue: true, loaded: true, loading: false, stale: false, error: null, setValue: vi.fn() }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));

import { ChatView } from '../src/components/ChatView.js';
import { FileBrowser, type FileBrowserRevealRequest } from '../src/components/FileBrowser.js';
import {
  __resetDeliverableNavigationForTests,
  peekPendingDeliverableOpenRemote,
  subscribeDeliverableActionNotice,
  subscribeDeliverableOpenRemote,
} from '../src/deliverable-navigation.js';
import {
  resolveDeliverableFileBrowserZIndex,
  resolveDeliverableRevealPaths,
  resolveFilePreviewOverRevealZIndex,
} from '../src/util/deliverable-file-reveal.js';
import { DESKTOP_WINDOW_IDS, DESKTOP_WINDOW_KINDS, MOBILE_FLOATING_PANEL_Z_OFFSET, createDesktopWindowStack } from '../src/window-stack.js';
import type { TimelineEvent } from '../../../src/shared/timeline/types.js';
import type { WsClient } from '../src/ws-client.js';

function makeMockWs(dirEntriesByPath: Record<string, Array<{ name: string; path: string; isDir: boolean; hidden?: boolean }>>): WsClient {
  const listeners = new Set<(msg: Record<string, unknown>) => void>();
  let seq = 0;
  return {
    connected: true,
    onMessage: (fn: (msg: Record<string, unknown>) => void) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    fsListDir: (dirPath: string) => {
      const requestId = `req-${++seq}`;
      const entries = dirEntriesByPath[dirPath] ?? [];
      queueMicrotask(() => {
        for (const fn of listeners) {
          fn({
            type: 'fs.ls_response',
            requestId,
            path: dirPath,
            resolvedPath: dirPath,
            status: 'ok',
            entries,
          });
        }
      });
      return requestId;
    },
    fsGitStatus: () => null,
    fsGitDiff: () => null,
    fsReadFile: () => 'read-1',
    send: () => {},
    getExplicitAccountUserId: () => undefined,
  } as unknown as WsClient;
}

describe('Deliverable standalone file reveal behavior', () => {
  const serverId = 'srv-1';
  const sessionId = 'deck_demo_brain';
  const filePath = '/repo/docs/report "v2" (final).pdf';
  const dirPath = '/repo/docs';

  beforeEach(() => {
    localStorage.clear();
    apiMocks.listDeliverables.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('always routes LOCAL_FILE and LOCAL_DIR reveals to onRevealDirectory without opening the ChatView right file panel', async () => {
    const fileRec: DeliverableRecord = {
      id: 'd_file',
      serverId,
      serverName: 'Local',
      sessionName: sessionId,
      projectName: 'demo',
      projectDir: '/repo',
      title: 'Report Pack',
      summary: '',
      source: DELIVERABLE_SOURCES.MANUAL,
      pinned: false,
      pinnedAt: null,
      dedupKey: null,
      tags: [],
      sourceEventId: 'e_reply',
      sourceEventTs: 2000,
      createdAt: 2000,
      updatedAt: 2000,
      items: [
        {
          id: 'i_file',
          deliverableId: 'd_file',
          sortOrder: 0,
          kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
          name: 'report.pdf',
          note: '',
          targetPath: filePath,
          cloudDocId: null,
          targetUrl: null,
          mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.DOC,
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          serverId,
          serverName: 'Local',
          createdAt: 2000,
        },
        {
          id: 'i_dir',
          deliverableId: 'd_file',
          sortOrder: 1,
          kind: DELIVERABLE_ITEM_KINDS.LOCAL_DIR,
          name: 'docs',
          note: '',
          targetPath: dirPath,
          cloudDocId: null,
          targetUrl: null,
          mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.OTHER,
          mimeType: null,
          sizeBytes: null,
          serverId,
          serverName: 'Local',
          createdAt: 2000,
        },
      ],
    };
    apiMocks.listDeliverables.mockResolvedValue({
      items: [fileRec],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });

    const events: TimelineEvent[] = [
      { eventId: 'e_user', sessionId, ts: 1000, seq: 1, epoch: 1, source: 'daemon', confidence: 'high', type: 'user.message', payload: { text: 'make report' } },
      { eventId: 'e_reply', sessionId, ts: 2000, seq: 2, epoch: 1, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'Done!' } },
    ];
    const onRevealDirectory = vi.fn<(req: FileBrowserRevealRequest) => void>();
    const ws = makeMockWs({ [dirPath]: [] });

    const v = render(h(ChatView, {
      events,
      loading: false,
      visible: true,
      sessionId,
      serverId,
      workdir: '/repo',
      ws,
      deliverablesEnabled: true,
      scopeFilesToSession: true,
      readOnlyFiles: true,
      canManageFileShares: false,
      onRevealDirectory,
    }));

    // 1. Open DeliverablesBar popover, expand the bundle card, and reveal LOCAL_FILE -> never opens .chat-file-panel
    fireEvent.click(await v.findByTestId('deliverables-trigger'));
    const card = await v.findByTestId('deliverables-card');
    fireEvent.click(card.querySelector('.deliverables-card-title-btn')!);
    const revealBtns = await v.findAllByTitle('deliverables.revealInFolder');
    fireEvent.click(revealBtns[0]!);
    expect(onRevealDirectory).toHaveBeenCalledTimes(1);
    expect(onRevealDirectory).toHaveBeenLastCalledWith({
      dir: dirPath,
      highlightPath: filePath,
      sessionName: sessionId,
      rootPath: '/repo',
      serverId,
      scopeToSessionRoot: true,
      readOnly: true,
      canShare: false,
    });
    expect(v.container.querySelector('.chat-file-panel')).toBeNull();
    // Same-server reveal keeps DeliverablesBar expanded so users can inspect multiple items continuously.
    expect(v.queryByTestId('deliverables-panel')).not.toBeNull();

    // 2. Directly click LOCAL_DIR inside the still-open DeliverablesBar popover -> highlightPath is undefined, still no right panel
    const card2 = await v.findByTestId('deliverables-card');
    if (!card2.querySelector('.deliverable-item-open')) {
      fireEvent.click(card2.querySelector('.deliverables-card-title-btn')!);
    }
    const dirBtns = Array.from(card2.querySelectorAll<HTMLButtonElement>('.deliverable-item-open'));
    const dirOpen = dirBtns.find((b) => b.textContent?.includes('docs'));
    expect(dirOpen).toBeTruthy();
    fireEvent.click(dirOpen!);
    expect(onRevealDirectory).toHaveBeenCalledTimes(2);
    expect(onRevealDirectory).toHaveBeenLastCalledWith({
      dir: dirPath,
      highlightPath: undefined,
      sessionName: sessionId,
      rootPath: '/repo',
      serverId,
      scopeToSessionRoot: true,
      readOnly: true,
      canShare: false,
    });
    expect(v.container.querySelector('.chat-file-panel')).toBeNull();

    // 3. Inline capsule inside message bubble also routes through onRevealDirectory
    const capsule = await v.findByTestId('deliverable-capsule');
    fireEvent.click(capsule.querySelector('.deliverable-capsule-toggle')!);
    const inlineRevealBtns = await v.findAllByTitle('deliverables.revealInFolder');
    fireEvent.click(inlineRevealBtns[0]!);
    expect(onRevealDirectory).toHaveBeenCalledTimes(3);
    expect(v.container.querySelector('.chat-file-panel')).toBeNull();
  });

  it('forces the Files tab when forceDefaultTab is true even if rcc_fb_tab=changes, keeps Changes tab visible, and does not overwrite rcc_fb_tab', async () => {
    localStorage.setItem('rcc_fb_tab', 'changes');
    const ws = makeMockWs({
      '/repo/docs': [
        { name: 'a.txt', path: '/repo/docs/a.txt', isDir: false },
        { name: 'target.pdf', path: '/repo/docs/target.pdf', isDir: false },
      ],
    });

    const v1 = render(h(FileBrowser, {
      ws,
      mode: 'file-single',
      layout: 'panel',
      initialPath: '/repo/docs',
      highlightPath: '/repo/docs/target.pdf',
      changesRootPath: '/repo',
      defaultTab: 'files',
      forceDefaultTab: true,
      hideFooter: true,
      onConfirm: () => {},
    }));

    const tabs = v1.container.querySelectorAll('.fb-panel-tab');
    expect(tabs.length).toBe(2);
    expect(tabs[0]!.classList.contains('active')).toBe(true);
    expect(tabs[1]!.classList.contains('active')).toBe(false);
    expect(localStorage.getItem('rcc_fb_tab')).toBe('changes');
    await waitFor(() => {
      const target = Array.from(v1.container.querySelectorAll('[data-path]'))
        .find((el) => el.getAttribute('data-path') === '/repo/docs/target.pdf');
      expect(target?.classList.contains('is-highlight-target')).toBe(true);
      expect(target?.classList.contains('selected')).toBe(true);
    });
    // Clicking another node clears the reveal highlight naturally.
    const other = Array.from(v1.container.querySelectorAll('[data-path]'))
      .find((el) => el.getAttribute('data-path') === '/repo/docs/a.txt')!;
    fireEvent.click(other);
    const targetAfter = Array.from(v1.container.querySelectorAll('[data-path]'))
      .find((el) => el.getAttribute('data-path') === '/repo/docs/target.pdf');
    expect(targetAfter?.classList.contains('is-highlight-target')).toBe(false);
    v1.unmount();

    // Without forceDefaultTab, saved rcc_fb_tab='changes' is still honored for toolbar file browser.
    const v2 = render(h(FileBrowser, {
      ws,
      mode: 'file-multi',
      layout: 'panel',
      initialPath: '/repo/docs',
      changesRootPath: '/repo',
      onConfirm: () => {},
    }));
    const tabs2 = v2.container.querySelectorAll('.fb-panel-tab');
    expect(tabs2[1]!.classList.contains('active')).toBe(true);
    v2.unmount();
  });

  it('registers deliverableFileBrowser independently from fileBrowser and subSession in the desktop window stack', () => {
    const stack = createDesktopWindowStack();
    stack.ensureWindow(DESKTOP_WINDOW_IDS.subSession('sub1'), { kind: DESKTOP_WINDOW_KINDS.subSession, subId: 'sub1' }, { bringToFront: true });
    stack.ensureWindow(DESKTOP_WINDOW_IDS.fileBrowser, { kind: DESKTOP_WINDOW_KINDS.fileBrowser }, { bringToFront: true });
    stack.ensureWindow(DESKTOP_WINDOW_IDS.deliverableFileBrowser, { kind: DESKTOP_WINDOW_KINDS.deliverableFileBrowser }, { bringToFront: true });
    expect(stack.getZIndex(DESKTOP_WINDOW_IDS.deliverableFileBrowser))
      .toBeGreaterThan(stack.getZIndex(DESKTOP_WINDOW_IDS.fileBrowser)!);
    expect(stack.getZIndex(DESKTOP_WINDOW_IDS.fileBrowser))
      .toBeGreaterThan(stack.getZIndex(DESKTOP_WINDOW_IDS.subSession('sub1'))!);
    stack.removeWindow(DESKTOP_WINDOW_IDS.deliverableFileBrowser);
    expect(stack.getZIndex(DESKTOP_WINDOW_IDS.deliverableFileBrowser)).toBeNull();
    expect(stack.getZIndex(DESKTOP_WINDOW_IDS.fileBrowser)).toBeTypeOf('number');
  });

  it('resolves bare filenames, relative subdirectories, lexical segments, trailing slashes, and Windows paths consistently', () => {
    expect(resolveDeliverableRevealPaths('report.pdf', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/repo')).toEqual({
      resolvedPath: '/repo/report.pdf',
      dir: '/repo',
      highlightPath: '/repo/report.pdf',
    });
    expect(resolveDeliverableRevealPaths('docs/sub/report.pdf', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/repo/')).toEqual({
      resolvedPath: '/repo/docs/sub/report.pdf',
      dir: '/repo/docs/sub',
      highlightPath: '/repo/docs/sub/report.pdf',
    });
    expect(resolveDeliverableRevealPaths('./docs/../out/file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/repo')).toEqual({
      resolvedPath: '/repo/out/file.txt',
      dir: '/repo/out',
      highlightPath: '/repo/out/file.txt',
    });
    expect(resolveDeliverableRevealPaths('docs\\sub\\a.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, 'C:\\work\\proj\\')).toEqual({
      resolvedPath: 'C:\\work\\proj\\docs\\sub\\a.txt',
      dir: 'C:\\work\\proj\\docs\\sub',
      highlightPath: 'C:\\work\\proj\\docs\\sub\\a.txt',
    });
    expect(resolveDeliverableRevealPaths('report.pdf', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, null)).toEqual({
      resolvedPath: '~/report.pdf',
      dir: '~',
      highlightPath: '~/report.pdf',
    });
    expect(resolveDeliverableRevealPaths('docs/sub/', DELIVERABLE_ITEM_KINDS.LOCAL_DIR, '/repo')).toEqual({
      resolvedPath: '/repo/docs/sub',
      dir: '/repo/docs/sub',
      highlightPath: undefined,
    });
    // Real filesystem filenames containing literal %20, trailing quotes, trailing commas, and backticks MUST stay verbatim.
    expect(resolveDeliverableRevealPaths('/repo/docs/a%20b.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/repo')).toEqual({
      resolvedPath: '/repo/docs/a%20b.txt',
      dir: '/repo/docs',
      highlightPath: '/repo/docs/a%20b.txt',
    });
    expect(resolveDeliverableRevealPaths('/repo/docs/file"', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/repo')).toEqual({
      resolvedPath: '/repo/docs/file"',
      dir: '/repo/docs',
      highlightPath: '/repo/docs/file"',
    });
    expect(resolveDeliverableRevealPaths('/repo/docs/note,', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/repo')).toEqual({
      resolvedPath: '/repo/docs/note,',
      dir: '/repo/docs',
      highlightPath: '/repo/docs/note,',
    });
    expect(resolveDeliverableRevealPaths('docs/`raw`.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/repo')).toEqual({
      resolvedPath: '/repo/docs/`raw`.txt',
      dir: '/repo/docs',
      highlightPath: '/repo/docs/`raw`.txt',
    });
    // POSIX filenames/directories containing literal backslashes MUST stay POSIX `/`-separated.
    expect(resolveDeliverableRevealPaths('/home/alice/proj/a\\b.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/home/alice/proj')).toEqual({
      resolvedPath: '/home/alice/proj/a\\b.txt',
      dir: '/home/alice/proj',
      highlightPath: '/home/alice/proj/a\\b.txt',
    });
    expect(resolveDeliverableRevealPaths('/home/alice/dir\\/file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/home/alice')).toEqual({
      resolvedPath: '/home/alice/dir\\/file.txt',
      dir: '/home/alice/dir\\',
      highlightPath: '/home/alice/dir\\/file.txt',
    });
    expect(resolveDeliverableRevealPaths('/home/alice/dir\\', DELIVERABLE_ITEM_KINDS.LOCAL_DIR, '/home/alice')).toEqual({
      resolvedPath: '/home/alice/dir\\',
      dir: '/home/alice/dir\\',
      highlightPath: undefined,
    });
    expect(resolveDeliverableRevealPaths('sub/a\\b.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/home/alice/dir\\name')).toEqual({
      resolvedPath: '/home/alice/dir\\name/sub/a\\b.txt',
      dir: '/home/alice/dir\\name/sub',
      highlightPath: '/home/alice/dir\\name/sub/a\\b.txt',
    });
    // Windows drive roots and forward-slash drive paths stay drive-rooted.
    expect(resolveDeliverableRevealPaths('C:\\report.pdf', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, 'C:\\work')).toEqual({
      resolvedPath: 'C:\\report.pdf',
      dir: 'C:\\',
      highlightPath: 'C:\\report.pdf',
    });
    expect(resolveDeliverableRevealPaths('C:\\', DELIVERABLE_ITEM_KINDS.LOCAL_DIR, 'C:\\work')).toEqual({
      resolvedPath: 'C:\\',
      dir: 'C:\\',
      highlightPath: undefined,
    });
    expect(resolveDeliverableRevealPaths('C:\\sub\\..\\..\\report.pdf', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, 'C:\\work')).toEqual({
      resolvedPath: 'C:\\report.pdf',
      dir: 'C:\\',
      highlightPath: 'C:\\report.pdf',
    });
    expect(resolveDeliverableRevealPaths('C:/report.pdf', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, 'C:/work')).toEqual({
      resolvedPath: 'C:/report.pdf',
      dir: 'C:/',
      highlightPath: 'C:/report.pdf',
    });
    expect(resolveDeliverableRevealPaths('report.pdf', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, 'C:/')).toEqual({
      resolvedPath: 'C:/report.pdf',
      dir: 'C:/',
      highlightPath: 'C:/report.pdf',
    });
    // Windows UNC paths are treated as absolute and keep their \\server\share root intact.
    expect(resolveDeliverableRevealPaths('\\\\srv\\share\\report.pdf', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/home/alice/proj')).toEqual({
      resolvedPath: '\\\\srv\\share\\report.pdf',
      dir: '\\\\srv\\share',
      highlightPath: '\\\\srv\\share\\report.pdf',
    });
    expect(resolveDeliverableRevealPaths('\\\\srv\\share\\sub\\report.pdf', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/home/alice/proj')).toEqual({
      resolvedPath: '\\\\srv\\share\\sub\\report.pdf',
      dir: '\\\\srv\\share\\sub',
      highlightPath: '\\\\srv\\share\\sub\\report.pdf',
    });
    expect(resolveDeliverableRevealPaths('\\\\srv\\share\\', DELIVERABLE_ITEM_KINDS.LOCAL_DIR, '/home/alice/proj')).toEqual({
      resolvedPath: '\\\\srv\\share',
      dir: '\\\\srv\\share',
      highlightPath: undefined,
    });
    expect(resolveDeliverableRevealPaths('\\\\srv\\share\\..\\..\\report.pdf', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/home/alice/proj')).toEqual({
      resolvedPath: '\\\\srv\\share\\report.pdf',
      dir: '\\\\srv\\share',
      highlightPath: '\\\\srv\\share\\report.pdf',
    });
    expect(resolveDeliverableRevealPaths('sub/report.pdf', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '\\\\srv\\share\\')).toEqual({
      resolvedPath: '\\\\srv\\share\\sub\\report.pdf',
      dir: '\\\\srv\\share\\sub',
      highlightPath: '\\\\srv\\share\\sub\\report.pdf',
    });
    // Forward-slash UNC paths keep their //server/share root intact across drive, UNC, and missing/default bases.
    for (const baseDir of ['C:/work', 'C:\\work', '//srv/share/work', '\\\\srv\\share\\work', undefined] as const) {
      expect(resolveDeliverableRevealPaths('//srv/share/sub/file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, baseDir)).toEqual({
        resolvedPath: '//srv/share/sub/file.txt',
        dir: '//srv/share/sub',
        highlightPath: '//srv/share/sub/file.txt',
      });
    }
    expect(resolveDeliverableRevealPaths('sub/file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '//srv/share/work')).toEqual({
      resolvedPath: '//srv/share/work/sub/file.txt',
      dir: '//srv/share/work/sub',
      highlightPath: '//srv/share/work/sub/file.txt',
    });
    expect(resolveDeliverableRevealPaths('../../file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '//srv/share/work')).toEqual({
      resolvedPath: '//srv/share/file.txt',
      dir: '//srv/share',
      highlightPath: '//srv/share/file.txt',
    });
    expect(resolveDeliverableRevealPaths('file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '//srv/share/')).toEqual({
      resolvedPath: '//srv/share/file.txt',
      dir: '//srv/share',
      highlightPath: '//srv/share/file.txt',
    });
    expect(resolveDeliverableRevealPaths('//srv/share/../../file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, undefined)).toEqual({
      resolvedPath: '//srv/share/file.txt',
      dir: '//srv/share',
      highlightPath: '//srv/share/file.txt',
    });
    expect(resolveDeliverableRevealPaths('//srv/share/../../file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '')).toEqual({
      resolvedPath: '//srv/share/file.txt',
      dir: '//srv/share',
      highlightPath: '//srv/share/file.txt',
    });
    // Per Brain's 3-rule path contract:
    // 1. Explicit POSIX baseDir (/home/alice/proj, ~, ~/proj) folds // with POSIX semantics.
    // 2. Explicit Windows/UNC baseDir (C:/work, //srv/share/work) preserves //server/share and clamps .. at share root.
    // 3. Missing/empty baseDir (undefined/null/'') also preserves //server/share and clamps .. at share root.
    for (const posixBase of ['/home/alice', '/home/alice/proj', '~', '~/proj']) {
      expect(resolveDeliverableRevealPaths('//home/alice/../bob/file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, posixBase)).toEqual({
        resolvedPath: '/home/bob/file.txt',
        dir: '/home/bob',
        highlightPath: '/home/bob/file.txt',
      });
    }
    for (const winOrEmptyBase of ['C:/work', '//srv/share/work', undefined, null, ''] as const) {
      expect(resolveDeliverableRevealPaths('//home/alice/../bob/file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, winOrEmptyBase)).toEqual({
        resolvedPath: '//home/alice/bob/file.txt',
        dir: '//home/alice/bob',
        highlightPath: '//home/alice/bob/file.txt',
      });
    }
    expect(resolveDeliverableRevealPaths('//srv/share/file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, 'C:\\work')).toEqual({
      resolvedPath: '//srv/share/file.txt',
      dir: '//srv/share',
      highlightPath: '//srv/share/file.txt',
    });
    expect(resolveDeliverableRevealPaths('//srv/share/../../file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, 'C:/work')).toEqual({
      resolvedPath: '//srv/share/file.txt',
      dir: '//srv/share',
      highlightPath: '//srv/share/file.txt',
    });
    expect(resolveDeliverableRevealPaths('//srv/share/', DELIVERABLE_ITEM_KINDS.LOCAL_DIR, 'C:/work')).toEqual({
      resolvedPath: '//srv/share',
      dir: '//srv/share',
      highlightPath: undefined,
    });
    // Single-slash POSIX path remains POSIX even under /srv/share.
    expect(resolveDeliverableRevealPaths('/srv/share/sub/file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/home/alice/proj')).toEqual({
      resolvedPath: '/srv/share/sub/file.txt',
      dir: '/srv/share/sub',
      highlightPath: '/srv/share/sub/file.txt',
    });
  });

  it('requests the forward-slash UNC directory from daemon and highlights matching backslash UNC row IDs across drive, UNC, and missing bases', async () => {
    for (const baseDir of ['C:/work', '//srv/share/work', undefined] as const) {
      const resolved = resolveDeliverableRevealPaths('//srv/share/sub/file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, baseDir);
      expect(resolved.dir).toBe('//srv/share/sub');
      const requestedDirs: string[] = [];
      const handlers = new Set<(msg: ServerMessage) => void>();
      const ws = {
        connected: true,
        fsListDir(dirPath: string) {
          requestedDirs.push(dirPath);
          const reqId = `req-unc-${requestedDirs.length}`;
          queueMicrotask(() => {
            const msg = {
              type: 'fs.ls_response',
              requestId: reqId,
              path: dirPath,
              resolvedPath: '\\\\srv\\share\\sub',
              status: 'ok',
              entries: [
                { name: 'other.txt', path: '\\\\srv\\share\\sub\\other.txt', isDir: false },
                { name: 'file.txt', path: '\\\\srv\\share\\sub\\file.txt', isDir: false },
              ],
            } as unknown as ServerMessage;
            for (const cb of handlers) cb(msg);
          });
          return reqId;
        },
        fsGitStatus: () => 'git-1',
        fsGitDiff: () => null,
        onMessage(cb: (msg: ServerMessage) => void) {
          handlers.add(cb);
          return () => { handlers.delete(cb); };
        },
      } as unknown as WsClient;

      const v = render(h(FileBrowser, {
        ws,
        mode: 'file-single',
        layout: 'panel',
        initialPath: resolved.dir,
        highlightPath: resolved.highlightPath,
        defaultTab: 'files',
        forceDefaultTab: true,
        hideFooter: true,
        onConfirm: () => {},
      }));
      await waitFor(() => {
        expect(requestedDirs).toContain('//srv/share/sub');
        const rows = Array.from(v.container.querySelectorAll('[data-path]'));
        const targetRow = rows.find((el) => el.getAttribute('data-path') === '\\\\srv\\share\\sub\\file.txt');
        const decoyRow = rows.find((el) => el.getAttribute('data-path') === '\\\\srv\\share\\sub\\other.txt');
        expect(targetRow?.classList.contains('is-highlight-target')).toBe(true);
        expect(decoyRow?.classList.contains('is-highlight-target')).toBe(false);
      });
      v.unmount();
    }
  });

  it('highlights the exact literal filename when both literal and decoded/stripped siblings exist in the same directory', async () => {
    const cases = [
      { target: '/repo/docs/a%20b.txt', decoy: '/repo/docs/a b.txt', name: 'a%20b.txt', decoyName: 'a b.txt' },
      { target: '/repo/docs/file"', decoy: '/repo/docs/file', name: 'file"', decoyName: 'file' },
      { target: '/repo/docs/note,', decoy: '/repo/docs/note', name: 'note,', decoyName: 'note' },
      { target: '/repo/docs/report\\', decoy: '/repo/docs/report', name: 'report\\', decoyName: 'report' },
      { target: '/repo/docs/a\\b.txt', decoy: '/repo/docs/a/b.txt', name: 'a\\b.txt', decoyName: 'a/b.txt' },
    ];
    for (const c of cases) {
      const resolved = resolveDeliverableRevealPaths(c.target, DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/repo');
      const ws = makeMockWs({
        [resolved.dir]: [
          { name: c.decoyName, path: c.decoy, isDir: false },
          { name: c.name, path: c.target, isDir: false },
        ],
      });
      const v = render(h(FileBrowser, {
        ws,
        mode: 'file-single',
        layout: 'panel',
        initialPath: resolved.dir,
        highlightPath: resolved.highlightPath,
        defaultTab: 'files',
        forceDefaultTab: true,
        hideFooter: true,
        onConfirm: () => {},
      }));
      await waitFor(() => {
        const rows = Array.from(v.container.querySelectorAll('[data-path]'));
        const targetRow = rows.find((el) => el.getAttribute('data-path') === c.target);
        const decoyRow = rows.find((el) => el.getAttribute('data-path') === c.decoy);
        expect(targetRow?.classList.contains('is-highlight-target')).toBe(true);
        expect(decoyRow?.classList.contains('is-highlight-target')).toBe(false);
      });
      v.unmount();
    }
  });

  it('routes //home/alice/../bob/file.txt directory requests and highlight rebasing per the 3-rule POSIX/Windows/empty baseDir contract', async () => {
    const scenarios = [
      {
        baseDir: '/home/alice/proj' as string | undefined,
        expectedReqDir: '/home/bob',
        resolvedParent: '/home/bob',
        targetRow: '/home/bob/file.txt',
        decoyRow: '/home/bob/other.txt',
      },
      {
        baseDir: 'C:/work' as string | undefined,
        expectedReqDir: '//home/alice/bob',
        resolvedParent: '\\\\home\\alice\\bob',
        targetRow: '\\\\home\\alice\\bob\\file.txt',
        decoyRow: '\\\\home\\alice\\bob\\other.txt',
      },
      {
        baseDir: undefined,
        expectedReqDir: '//home/alice/bob',
        resolvedParent: '\\\\home\\alice\\bob',
        targetRow: '\\\\home\\alice\\bob\\file.txt',
        decoyRow: '\\\\home\\alice\\bob\\other.txt',
      },
    ];
    for (const s of scenarios) {
      const resolved = resolveDeliverableRevealPaths('//home/alice/../bob/file.txt', DELIVERABLE_ITEM_KINDS.LOCAL_FILE, s.baseDir);
      expect(resolved.dir).toBe(s.expectedReqDir);
      const requestedDirs: string[] = [];
      const handlers = new Set<(msg: ServerMessage) => void>();
      const ws = {
        connected: true,
        fsListDir(dirPath: string) {
          requestedDirs.push(dirPath);
          const reqId = `req-ambig-${requestedDirs.length}`;
          queueMicrotask(() => {
            const msg = {
              type: 'fs.ls_response',
              requestId: reqId,
              path: dirPath,
              resolvedPath: s.resolvedParent,
              status: 'ok',
              entries: [
                { name: 'other.txt', path: s.decoyRow, isDir: false },
                { name: 'file.txt', path: s.targetRow, isDir: false },
              ],
            } as unknown as ServerMessage;
            for (const cb of handlers) cb(msg);
          });
          return reqId;
        },
        fsGitStatus: () => 'git-1',
        fsGitDiff: () => null,
        onMessage(cb: (msg: ServerMessage) => void) {
          handlers.add(cb);
          return () => { handlers.delete(cb); };
        },
      } as unknown as WsClient;

      const v = render(h(FileBrowser, {
        ws,
        mode: 'file-single',
        layout: 'panel',
        initialPath: resolved.dir,
        highlightPath: resolved.highlightPath,
        defaultTab: 'files',
        forceDefaultTab: true,
        hideFooter: true,
        onConfirm: () => {},
      }));
      await waitFor(() => {
        expect(requestedDirs).toContain(s.expectedReqDir);
        const rows = Array.from(v.container.querySelectorAll('[data-path]'));
        const targetEl = rows.find((el) => el.getAttribute('data-path') === s.targetRow);
        const decoyEl = rows.find((el) => el.getAttribute('data-path') === s.decoyRow);
        expect(targetEl?.classList.contains('is-highlight-target')).toBe(true);
        expect(decoyEl?.classList.contains('is-highlight-target')).toBe(false);
      });
      v.unmount();
    }
  });

  it('resolves relative deliverable paths from rec.projectDir and forwards unknown cross-server shared targets to app.tsx instead of reporting offline', async () => {
    __resetDeliverableNavigationForTests();
    const rec: DeliverableRecord = {
      id: 'd_rel',
      serverId,
      serverName: 'Local',
      sessionName: sessionId,
      projectName: 'demo',
      projectDir: '/custom-proj',
      title: 'Relative Pack',
      summary: '',
      source: DELIVERABLE_SOURCES.MANUAL,
      pinned: false,
      pinnedAt: null,
      dedupKey: null,
      tags: [],
      sourceEventId: 'e_rel',
      sourceEventTs: 2000,
      createdAt: 2000,
      updatedAt: 2000,
      items: [
        {
          id: 'i_rel_file',
          deliverableId: 'd_rel',
          sortOrder: 0,
          kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
          name: 'notes.md',
          note: '',
          targetPath: 'docs/notes.md',
          cloudDocId: null,
          targetUrl: null,
          mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.DOC,
          mimeType: 'text/markdown',
          sizeBytes: 120,
          serverId,
          serverName: 'Local',
          createdAt: 2000,
        },
        {
          id: 'i_shared_remote',
          deliverableId: 'd_rel',
          sortOrder: 1,
          kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
          name: 'remote.pdf',
          note: '',
          targetPath: 'remote.pdf',
          cloudDocId: null,
          targetUrl: null,
          mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.DOC,
          mimeType: 'application/pdf',
          sizeBytes: 240,
          serverId: 'srv-shared-first-visit',
          serverName: 'Shared Partner',
          createdAt: 2000,
        },
      ],
    };
    apiMocks.listDeliverables.mockResolvedValue({
      items: [rec],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });
    const onRevealDirectory = vi.fn<(req: FileBrowserRevealRequest) => void>();
    const remoteRequests: string[] = [];
    const notices: string[] = [];
    const unsubRemote = subscribeDeliverableOpenRemote((r) => remoteRequests.push(r.serverId));
    const unsubNotice = subscribeDeliverableActionNotice((n) => notices.push(n.message));
    try {
      const v = render(h(ChatView, {
        events: [{ eventId: 'e_rel', sessionId, ts: 2000, seq: 1, epoch: 1, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'ok' } }],
        loading: false,
        visible: true,
        sessionId,
        serverId,
        workdir: '/other-workdir',
        ws: makeMockWs({ '/custom-proj/docs': [] }),
        deliverablesEnabled: true,
        onRevealDirectory,
      }));
      fireEvent.click(await v.findByTestId('deliverables-trigger'));
      const card = await v.findByTestId('deliverables-card');
      fireEvent.click(card.querySelector('.deliverables-card-title-btn')!);
      const revealBtns = await v.findAllByTitle('deliverables.revealInFolder');
      // 1. Relative subdir file resolves against rec.projectDir (/custom-proj), not workdir.
      fireEvent.click(revealBtns[0]!);
      expect(onRevealDirectory).toHaveBeenCalledWith(expect.objectContaining({
        dir: '/custom-proj/docs',
        highlightPath: '/custom-proj/docs/notes.md',
        rootPath: '/custom-proj',
      }));
      // Same-server reveal keeps DeliverablesBar open.
      expect(v.queryByTestId('deliverables-panel')).not.toBeNull();
      // 2. Unknown cross-server target (not in machinePresence) is forwarded to app.tsx instead of failing offline,
      //    and closes the DeliverablesBar popover.
      const card2 = await v.findByTestId('deliverables-card');
      if (!card2.querySelector('.deliverable-item-open')) {
        fireEvent.click(card2.querySelector('.deliverables-card-title-btn')!);
      }
      const revealBtns2 = await v.findAllByTitle('deliverables.revealInFolder');
      fireEvent.click(revealBtns2[1]!);
      expect(remoteRequests).toEqual(['srv-shared-first-visit']);
      expect(peekPendingDeliverableOpenRemote()?.serverId).toBe('srv-shared-first-visit');
      expect(notices).toEqual([]);
      expect(v.queryByTestId('deliverables-panel')).toBeNull();
      v.unmount();
    } finally {
      unsubRemote();
      unsubNotice();
      __resetDeliverableNavigationForTests();
    }
  });

  it('preserves missing baseDir through ChatView deliverable button while honoring explicit ~ as POSIX', async () => {
    __resetDeliverableNavigationForTests();
    const uncRec: DeliverableRecord = {
      id: 'd_unc_default',
      serverId,
      serverName: 'Local',
      sessionName: sessionId,
      projectName: 'demo',
      projectDir: null,
      title: 'UNC Pack',
      summary: '',
      source: DELIVERABLE_SOURCES.MANUAL,
      pinned: false,
      pinnedAt: null,
      dedupKey: null,
      tags: [],
      sourceEventId: 'e_unc',
      sourceEventTs: 2001,
      createdAt: 2001,
      updatedAt: 2001,
      items: [{
        id: 'i_unc',
        deliverableId: 'd_unc_default',
        sortOrder: 0,
        kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
        name: 'file.txt',
        note: '',
        targetPath: '//srv/share/sub/file.txt',
        cloudDocId: null,
        targetUrl: null,
        mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.OTHER,
        mimeType: 'text/plain',
        sizeBytes: 10,
        serverId,
        serverName: 'Local',
        createdAt: 2001,
      }],
    };
    apiMocks.listDeliverables.mockResolvedValue({
      items: [uncRec],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });

    // 1. Both rec.projectDir and workdir missing -> preserves forward-slash UNC root //srv/share/sub.
    const onRevealMissing = vi.fn<(req: FileBrowserRevealRequest) => void>();
    const v1 = render(h(ChatView, {
      events: [{ eventId: 'e_unc', sessionId, ts: 2001, seq: 1, epoch: 1, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'ok' } }],
      loading: false,
      visible: true,
      sessionId,
      serverId,
      ws: makeMockWs({ '//srv/share/sub': [] }),
      deliverablesEnabled: true,
      onRevealDirectory: onRevealMissing,
    }));
    fireEvent.click(await v1.findByTestId('deliverables-trigger'));
    const card1 = await v1.findByTestId('deliverables-card');
    fireEvent.click(card1.querySelector('.deliverables-card-title-btn')!);
    fireEvent.click((await v1.findAllByTitle('deliverables.revealInFolder'))[0]!);
    expect(onRevealMissing).toHaveBeenCalledWith(expect.objectContaining({
      dir: '//srv/share/sub',
      highlightPath: '//srv/share/sub/file.txt',
      rootPath: undefined,
    }));
    v1.unmount();

    // 2. Explicit workdir='~' -> POSIX context folds //srv/share/sub/file.txt to /srv/share/sub/file.txt.
    const onRevealTilde = vi.fn<(req: FileBrowserRevealRequest) => void>();
    const v2 = render(h(ChatView, {
      events: [{ eventId: 'e_unc', sessionId, ts: 2001, seq: 1, epoch: 1, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'ok' } }],
      loading: false,
      visible: true,
      sessionId,
      serverId,
      workdir: '~',
      ws: makeMockWs({ '/srv/share/sub': [] }),
      deliverablesEnabled: true,
      onRevealDirectory: onRevealTilde,
    }));
    fireEvent.click(await v2.findByTestId('deliverables-trigger'));
    const card2 = await v2.findByTestId('deliverables-card');
    fireEvent.click(card2.querySelector('.deliverables-card-title-btn')!);
    fireEvent.click((await v2.findAllByTitle('deliverables.revealInFolder'))[0]!);
    expect(onRevealTilde).toHaveBeenCalledWith(expect.objectContaining({
      dir: '/srv/share/sub',
      highlightPath: '/srv/share/sub/file.txt',
      rootPath: '~',
    }));
    v2.unmount();
  });

  it('keeps reveal window strictly above mobile CloudDocs, RemoteDesktop, and desktop full-viewport maximized windows, and keeps preview above reveal', () => {
    const mobileOverCloudDocs = resolveDeliverableFileBrowserZIndex({
      isMobile: true,
      stackZIndex: 6540,
      cloudDocsOpen: true,
      cloudDocsZIndex: 6520,
    });
    expect(mobileOverCloudDocs).toBeGreaterThan(6520 + MOBILE_FLOATING_PANEL_Z_OFFSET);
    expect(mobileOverCloudDocs).toBeLessThan(20000);

    const mobileOverRemoteDesktop = resolveDeliverableFileBrowserZIndex({
      isMobile: true,
      stackZIndex: 6540,
      remoteDesktopOpen: true,
      remoteDesktopZIndex: 7000,
    });
    expect(mobileOverRemoteDesktop).toBeGreaterThan(7000 + MOBILE_FLOATING_PANEL_Z_OFFSET);
    expect(mobileOverRemoteDesktop).toBeLessThan(20000);

    const mobilePreviewRawZ = resolveFilePreviewOverRevealZIndex(6500, mobileOverRemoteDesktop, true, true);
    expect(mobilePreviewRawZ + MOBILE_FLOATING_PANEL_Z_OFFSET).toBeGreaterThan(mobileOverRemoteDesktop);
    expect(mobilePreviewRawZ + MOBILE_FLOATING_PANEL_Z_OFFSET).toBeLessThan(20000);

    const desktopOverMaxCloudDocs = resolveDeliverableFileBrowserZIndex({
      isMobile: false,
      stackZIndex: 7020,
      cloudDocsOpen: true,
      cloudDocsZIndex: 7000,
      cloudDocsFullViewportMaximized: true,
    });
    expect(desktopOverMaxCloudDocs).toBeGreaterThan(9990);
    expect(desktopOverMaxCloudDocs).toBeLessThan(20000);

    const desktopPreviewZ = resolveFilePreviewOverRevealZIndex(7030, desktopOverMaxCloudDocs, true, false);
    expect(desktopPreviewZ).toBeGreaterThan(desktopOverMaxCloudDocs);
    expect(desktopPreviewZ).toBeLessThan(20000);
  });
});
