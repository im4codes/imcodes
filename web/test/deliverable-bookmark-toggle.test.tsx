/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  DELIVERABLE_ITEM_KINDS,
  DELIVERABLE_MEDIA_CATEGORIES,
  DELIVERABLE_SOURCES,
  type DeliverableItem,
  type DeliverableRecord,
} from '@shared/deliverables.js';
import enLocale from '../src/i18n/locales/en.json';
import zhCNLocale from '../src/i18n/locales/zh-CN.json';
import zhTWLocale from '../src/i18n/locales/zh-TW.json';
import esLocale from '../src/i18n/locales/es.json';
import ruLocale from '../src/i18n/locales/ru.json';
import jaLocale from '../src/i18n/locales/ja.json';
import koLocale from '../src/i18n/locales/ko.json';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

const mockInspectLocalPathMetadata = vi.fn();
vi.mock('../src/util/deliverable-file-download.js', () => ({
  inspectLocalPathMetadata: (...args: unknown[]) => mockInspectLocalPathMetadata(...args),
}));

import {
  ChatDeliverableBookmarkContext,
  CloudDocSaveBookmarkButton,
  DeliverableSaveButton,
  type ChatDeliverableBookmarkTarget,
} from '../src/components/ChatFileCapsule.js';
import {
  deliverableItemToInput,
  matchesDeliverableBookmarkItem,
  planDeliverableBookmarkRemoval,
  toggleDeliverableBookmarkFromMessage,
  type DeliverableBookmarkStore,
} from '../src/util/deliverable-bookmark-toggle.js';
import type { WsClient } from '../src/ws-client.js';

function makeItem(overrides: Partial<DeliverableItem> = {}): DeliverableItem {
  return {
    id: 'di_1',
    deliverableId: 'dlv_1',
    sortOrder: 0,
    kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
    name: 'report.pdf',
    note: '',
    serverId: 'srv-1',
    serverName: 'Server One',
    targetPath: '/work/report.pdf',
    cloudDocId: null,
    targetUrl: null,
    mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.DOCUMENT,
    mimeType: 'application/pdf',
    sizeBytes: 2048,
    createdAt: 1000,
    ...overrides,
  };
}

function makeRecord(overrides: Partial<DeliverableRecord> = {}): DeliverableRecord {
  const id = overrides.id ?? 'dlv_1';
  const items = overrides.items ?? [makeItem({ deliverableId: id })];
  return {
    id,
    serverId: 'srv-1',
    serverName: 'Server One',
    sessionName: 'deck_app_brain',
    projectName: 'app',
    projectDir: '/work',
    sourceEventId: 'ev_1',
    sourceEventTs: 1000,
    title: 'report.pdf',
    summary: '',
    tags: [],
    dedupKey: null,
    source: DELIVERABLE_SOURCES.MANUAL,
    pinned: false,
    pinnedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
    items,
  };
}

function makeStore(initial: DeliverableRecord[] = []): DeliverableBookmarkStore & {
  recordMock: ReturnType<typeof vi.fn>;
  updateMock: ReturnType<typeof vi.fn>;
  removeMock: ReturnType<typeof vi.fn>;
  refreshMock: ReturnType<typeof vi.fn>;
} {
  const store = {
    sessionDeliverables: initial,
    recordMock: vi.fn(async (input) => {
      const rec = makeRecord({
        id: `dlv_new_${Math.random().toString(36).slice(2, 7)}`,
        title: input.title,
        dedupKey: input.dedupKey ?? null,
        items: input.items.map((it: Partial<DeliverableItem>, i: number) => makeItem({ ...it, id: `di_new_${i}` })),
      });
      store.sessionDeliverables = [rec, ...store.sessionDeliverables];
      return rec;
    }),
    updateMock: vi.fn(async (id, patch) => {
      const existing = store.sessionDeliverables.find((d) => d.id === id);
      if (!existing) return null;
      const updated = {
        ...existing,
        items: (patch.items ?? []).map((it: Partial<DeliverableItem>, i: number) => makeItem({ ...it, id: `di_upd_${i}`, deliverableId: id })),
      };
      store.sessionDeliverables = store.sessionDeliverables.map((d) => (d.id === id ? updated : d));
      return updated;
    }),
    removeMock: vi.fn(async (id) => {
      store.sessionDeliverables = store.sessionDeliverables.filter((d) => d.id !== id);
      return true;
    }),
    refreshMock: vi.fn(async () => {}),
    record: (input) => store.recordMock(input),
    update: (id, patch) => store.updateMock(id, patch),
    remove: (id) => store.removeMock(id),
    refresh: () => store.refreshMock(),
  };
  return store;
}

const mockWs = {} as WsClient;
const mockT = (key: string, opts?: Record<string, unknown>) =>
  opts?.title ? `${key}:${String(opts.title)}` : (opts?.server ? `${key}:${String(opts.server)}` : key);

afterEach(() => {
  cleanup();
  mockInspectLocalPathMetadata.mockReset();
  vi.restoreAllMocks();
});

describe('deliverable bookmark toggle', () => {
  it('defines removeFromDeliverables and removedToast across all 7 locales', () => {
    const locales = {
      en: enLocale,
      'zh-CN': zhCNLocale,
      'zh-TW': zhTWLocale,
      es: esLocale,
      ru: ruLocale,
      ja: jaLocale,
      ko: koLocale,
    };
    for (const [lang, bundle] of Object.entries(locales)) {
      const dlv = (bundle as { deliverables?: Record<string, string> }).deliverables ?? {};
      expect(typeof dlv.removeFromDeliverables, `${lang} missing removeFromDeliverables`).toBe('string');
      expect(dlv.removeFromDeliverables!.length, `${lang} empty removeFromDeliverables`).toBeGreaterThan(0);
      expect(typeof dlv.removedToast, `${lang} missing removedToast`).toBe('string');
      expect(dlv.removedToast, `${lang} removedToast missing {{title}}`).toContain('{{title}}');
    }
  });

  it('toggles saved local file, local dir, and cloud doc off (remove) then back on (record)', async () => {
    const cases: Array<{
      label: string;
      target: ChatDeliverableBookmarkTarget;
      record: DeliverableRecord;
      meta?: { exists: boolean; isDir: boolean; resolvedPath: string; sizeBytes: number };
    }> = [
      {
        label: 'local_file',
        target: { kind: 'local_auto', name: 'report.pdf', targetPath: 'report.pdf' },
        record: makeRecord({
          id: 'dlv_file',
          items: [makeItem({ id: 'di_f', deliverableId: 'dlv_file', kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE, serverId: 'srv-1', targetPath: '/work/report.pdf' })],
        }),
        meta: { exists: true, isDir: false, resolvedPath: '/work/report.pdf', sizeBytes: 2048 },
      },
      {
        label: 'local_dir',
        target: { kind: 'local_auto', name: 'dist', targetPath: 'dist' },
        record: makeRecord({
          id: 'dlv_dir',
          title: 'dist',
          items: [makeItem({ id: 'di_d', deliverableId: 'dlv_dir', kind: DELIVERABLE_ITEM_KINDS.LOCAL_DIR, name: 'dist', serverId: 'srv-1', targetPath: '/work/dist' })],
        }),
        meta: { exists: true, isDir: true, resolvedPath: '/work/dist', sizeBytes: 0 },
      },
      {
        label: 'cloud_doc',
        target: { kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC, name: 'Spec.docx', cloudDocId: 'cdoc_abc123' },
        record: makeRecord({
          id: 'dlv_doc',
          title: 'Spec.docx',
          items: [makeItem({ id: 'di_c', deliverableId: 'dlv_doc', kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC, name: 'Spec.docx', targetPath: null, cloudDocId: 'cdoc_abc123' })],
        }),
      },
    ];

    for (const c of cases) {
      const store = makeStore([c.record]);
      const showNotice = vi.fn();
      mockInspectLocalPathMetadata.mockReset();
      if (c.meta) mockInspectLocalPathMetadata.mockResolvedValue(c.meta);

      // 1. Saved -> unbookmark removes record without stat or record()
      await toggleDeliverableBookmarkFromMessage({
        target: c.target,
        deliverablesEnabled: true,
        serverId: 'srv-1',
        sessionId: 'deck_app_brain',
        workdir: '/work',
        ws: mockWs,
        deliverables: store,
        resolvePath: (p) => (p.startsWith('/') ? p : `/work/${p}`),
        showNotice,
        t: mockT,
      });

      expect(store.removeMock, c.label).toHaveBeenCalledWith(c.record.id);
      expect(store.recordMock, c.label).not.toHaveBeenCalled();
      expect(mockInspectLocalPathMetadata, c.label).not.toHaveBeenCalled();
      expect(showNotice, c.label).toHaveBeenLastCalledWith(`deliverables.removedToast:${c.target.name}`, 'info');
      expect(store.sessionDeliverables, c.label).toHaveLength(0);

      // 2. Unsaved -> clicking again re-bookmarks via record()
      await toggleDeliverableBookmarkFromMessage({
        target: c.target,
        deliverablesEnabled: true,
        serverId: 'srv-1',
        sessionId: 'deck_app_brain',
        workdir: '/work',
        ws: mockWs,
        deliverables: store,
        resolvePath: (p) => (p.startsWith('/') ? p : `/work/${p}`),
        showNotice,
        t: mockT,
      });

      expect(store.recordMock, c.label).toHaveBeenCalledTimes(1);
      expect(store.sessionDeliverables, c.label).toHaveLength(1);
      if (c.meta) {
        expect(mockInspectLocalPathMetadata, c.label).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('unbookmarks saved local files even when machine is offline (ws=null) or file is deleted from disk', async () => {
    const rec = makeRecord({
      id: 'dlv_offline',
      items: [makeItem({ id: 'di_off', deliverableId: 'dlv_offline', serverId: 'srv-1', targetPath: '/work/gone.pdf' })],
    });
    const store = makeStore([rec]);
    const showNotice = vi.fn();

    mockInspectLocalPathMetadata.mockResolvedValue({ exists: false, isDir: false, resolvedPath: '/work/gone.pdf' });

    await toggleDeliverableBookmarkFromMessage({
      target: { kind: 'local_auto', name: 'gone.pdf', targetPath: '/work/gone.pdf' },
      deliverablesEnabled: true,
      serverId: 'srv-1',
      sessionId: 'deck_app_brain',
      ws: null,
      deliverables: store,
      resolvePath: (p) => p,
      showNotice,
      t: mockT,
    });

    expect(mockInspectLocalPathMetadata).not.toHaveBeenCalled();
    expect(store.removeMock).toHaveBeenCalledWith('dlv_offline');
    expect(showNotice).toHaveBeenCalledWith('deliverables.removedToast:gone.pdf', 'info');
  });

  it('prunes only the matching item from a bundle while preserving sibling fields including serverId: null', async () => {
    const deletedMachineSibling = makeItem({
      id: 'di_deleted_srv',
      deliverableId: 'dlv_bundle',
      sortOrder: 1,
      name: 'old-host.xlsx',
      note: 'keep this note',
      serverId: null,
      serverName: 'Retired Box',
      targetPath: '/archive/old-host.xlsx',
      cloudDocId: null,
      targetUrl: null,
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.DOCUMENT,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 98765,
    });
    const urlSibling = makeItem({
      id: 'di_url',
      deliverableId: 'dlv_bundle',
      sortOrder: 2,
      kind: DELIVERABLE_ITEM_KINDS.URL,
      name: 'Preview',
      note: 'staging link',
      serverId: 'srv-2',
      serverName: 'Box 2',
      targetPath: null,
      targetUrl: 'https://example.com/preview',
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.LINK,
      mimeType: null,
      sizeBytes: null,
    });
    const bundle = makeRecord({
      id: 'dlv_bundle',
      items: [
        makeItem({ id: 'di_target', deliverableId: 'dlv_bundle', serverId: 'srv-1', targetPath: '/work/report.pdf' }),
        deletedMachineSibling,
        urlSibling,
      ],
    });
    const store = makeStore([bundle]);
    const showNotice = vi.fn();

    await toggleDeliverableBookmarkFromMessage({
      target: { kind: 'local_auto', name: 'report.pdf', targetPath: '/work/report.pdf' },
      deliverablesEnabled: true,
      serverId: 'srv-1',
      sessionId: 'deck_app_brain',
      ws: null,
      deliverables: store,
      resolvePath: (p) => p,
      showNotice,
      t: mockT,
    });

    expect(store.removeMock).not.toHaveBeenCalled();
    expect(store.updateMock).toHaveBeenCalledTimes(1);
    expect(store.updateMock).toHaveBeenCalledWith('dlv_bundle', {
      items: [deliverableItemToInput(deletedMachineSibling), deliverableItemToInput(urlSibling)],
    });
    const sentItems = store.updateMock.mock.calls[0]![1].items;
    expect(sentItems[0]).toMatchObject({
      serverId: null,
      serverName: 'Retired Box',
      note: 'keep this note',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 98765,
    });
    expect('serverId' in sentItems[0]).toBe(true);
    expect(sentItems[1]).toMatchObject({
      kind: DELIVERABLE_ITEM_KINDS.URL,
      targetUrl: 'https://example.com/preview',
      serverId: 'srv-2',
      note: 'staging link',
    });
    expect(showNotice).toHaveBeenCalledWith('deliverables.removedToast:report.pdf', 'info');
  });

  it('deletes a bundle instead of patching empty items when every item matches, and clears duplicates across multiple records', async () => {
    const dupBundle = makeRecord({
      id: 'dlv_all_match',
      items: [
        makeItem({ id: 'di_a', deliverableId: 'dlv_all_match', serverId: 'srv-1', targetPath: '/work/dup.pdf' }),
        makeItem({ id: 'di_b', deliverableId: 'dlv_all_match', serverId: 'srv-1', targetPath: '/work/dup.pdf' }),
      ],
    });
    const mixedBundle = makeRecord({
      id: 'dlv_mixed',
      items: [
        makeItem({ id: 'di_c', deliverableId: 'dlv_mixed', serverId: 'srv-1', targetPath: '/work/dup.pdf' }),
        makeItem({ id: 'di_keep', deliverableId: 'dlv_mixed', serverId: 'srv-1', targetPath: '/work/keep.pdf', name: 'keep.pdf' }),
      ],
    });
    const otherServerSamePath = makeRecord({
      id: 'dlv_other_srv',
      serverId: 'srv-2',
      items: [
        makeItem({ id: 'di_other', deliverableId: 'dlv_other_srv', serverId: 'srv-2', targetPath: '/work/dup.pdf' }),
      ],
    });

    const planned = planDeliverableBookmarkRemoval(
      [dupBundle, mixedBundle, otherServerSamePath],
      { kind: 'local', serverId: 'srv-1', resolvedPath: '/work/dup.pdf' },
    );
    expect(planned).toHaveLength(2);
    expect(planned[0]).toEqual({ kind: 'delete', id: 'dlv_all_match' });
    expect(planned[1]).toMatchObject({ kind: 'prune', id: 'dlv_mixed' });

    const store = makeStore([dupBundle, mixedBundle, otherServerSamePath]);
    const showNotice = vi.fn();
    await toggleDeliverableBookmarkFromMessage({
      target: { kind: 'local_auto', name: 'dup.pdf', targetPath: '/work/dup.pdf' },
      deliverablesEnabled: true,
      serverId: 'srv-1',
      sessionId: 'deck_app_brain',
      ws: null,
      deliverables: store,
      resolvePath: (p) => p,
      showNotice,
      t: mockT,
    });

    expect(store.removeMock).toHaveBeenCalledWith('dlv_all_match');
    expect(store.updateMock).toHaveBeenCalledWith('dlv_mixed', {
      items: [expect.objectContaining({ targetPath: '/work/keep.pdf', serverId: 'srv-1' })],
    });
    // Cross-machine record with identical path MUST remain completely untouched
    expect(store.sessionDeliverables.map((d) => d.id)).toEqual(['dlv_mixed', 'dlv_other_srv']);
    expect(matchesDeliverableBookmarkItem(otherServerSamePath.items[0]!, { kind: 'local', serverId: 'srv-1', resolvedPath: '/work/dup.pdf' })).toBe(false);
    expect(matchesDeliverableBookmarkItem(makeItem({ kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC, cloudDocId: null }), { kind: 'cloud_doc', cloudDocId: '' })).toBe(false);
  });

  it('guards against concurrent double-clicks on the same target and refreshes on partial failure', async () => {
    let resolveFirst!: (v: boolean) => void;
    const rec1 = makeRecord({ id: 'dlv_1', items: [makeItem({ id: 'di_1', deliverableId: 'dlv_1', targetPath: '/work/race.pdf' })] });
    const rec2 = makeRecord({ id: 'dlv_2', items: [makeItem({ id: 'di_2', deliverableId: 'dlv_2', targetPath: '/work/race.pdf' })] });
    const store = makeStore([rec1, rec2]);
    store.removeMock
      .mockImplementationOnce(() => new Promise<boolean>((res) => { resolveFirst = res; }))
      .mockResolvedValueOnce(false);
    const showNotice = vi.fn();

    const p1 = toggleDeliverableBookmarkFromMessage({
      target: { kind: 'local_auto', name: 'race.pdf', targetPath: '/work/race.pdf' },
      deliverablesEnabled: true,
      serverId: 'srv-1',
      sessionId: 'deck_app_brain',
      ws: null,
      deliverables: store,
      resolvePath: (p) => p,
      showNotice,
      t: mockT,
    });
    const p2 = toggleDeliverableBookmarkFromMessage({
      target: { kind: 'local_auto', name: 'race.pdf', targetPath: '/work/race.pdf' },
      deliverablesEnabled: true,
      serverId: 'srv-1',
      sessionId: 'deck_app_brain',
      ws: null,
      deliverables: store,
      resolvePath: (p) => p,
      showNotice,
      t: mockT,
    });

    // Second concurrent call ignored while first is in-flight
    try {
      expect(store.removeMock).toHaveBeenCalledTimes(1);
    } finally {
      resolveFirst(true);
    }
    await Promise.all([p1, p2]);

    await waitFor(() => {
      expect(store.removeMock).toHaveBeenCalledTimes(2);
    });
    expect(showNotice).toHaveBeenCalledWith('deliverables.requestFailed', 'error');
    expect(store.refreshMock).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent removals of different items from the same bundle using latest returned items (no lost update)', async () => {
    const itemA = makeItem({ id: 'di_a', deliverableId: 'dlv_shared', name: 'A.pdf', targetPath: '/work/A.pdf' });
    const itemB = makeItem({ id: 'di_b', deliverableId: 'dlv_shared', name: 'B.pdf', targetPath: '/work/B.pdf' });
    const itemC = makeItem({ id: 'di_c', deliverableId: 'dlv_shared', name: 'C.pdf', targetPath: '/work/C.pdf', serverId: null, serverName: 'Old Box' });
    const initialBundle = makeRecord({ id: 'dlv_shared', items: [itemA, itemB, itemC] });

    // Server-side simulated full-replace store with 10ms network latency
    let serverBundle: DeliverableRecord | null = initialBundle;
    const updateMock = vi.fn(async (_id: string, patch: { items?: Array<Partial<DeliverableItem>> }) => {
      await new Promise((res) => setTimeout(res, 10));
      serverBundle = {
        ...initialBundle,
        items: (patch.items ?? []).map((it, idx) => makeItem({ ...it, id: `di_srv_${idx}`, deliverableId: 'dlv_shared' })),
      };
      return serverBundle;
    });
    const removeMock = vi.fn(async () => {
      await new Promise((res) => setTimeout(res, 10));
      serverBundle = null;
      return true;
    });
    const refreshMock = vi.fn(async () => {});
    // Intentionally pass the SAME stale closure snapshot [A, B, C] to both concurrent calls!
    const staleStore: DeliverableBookmarkStore = {
      sessionDeliverables: [initialBundle],
      record: vi.fn(async () => null),
      update: updateMock,
      remove: removeMock,
      refresh: refreshMock,
    };
    const showNotice = vi.fn();

    await Promise.all([
      toggleDeliverableBookmarkFromMessage({
        target: { kind: 'local_auto', name: 'A.pdf', targetPath: '/work/A.pdf' },
        deliverablesEnabled: true,
        serverId: 'srv-1',
        sessionId: 'deck_app_brain',
        ws: null,
        deliverables: staleStore,
        resolvePath: (p) => p,
        showNotice,
        t: mockT,
      }),
      toggleDeliverableBookmarkFromMessage({
        target: { kind: 'local_auto', name: 'B.pdf', targetPath: '/work/B.pdf' },
        deliverablesEnabled: true,
        serverId: 'srv-1',
        sessionId: 'deck_app_brain',
        ws: null,
        deliverables: staleStore,
        resolvePath: (p) => p,
        showNotice,
        t: mockT,
      }),
    ]);

    expect(updateMock).toHaveBeenCalledTimes(2);
    expect(removeMock).not.toHaveBeenCalled();
    expect(serverBundle!.items.map((it) => it.targetPath)).toEqual(['/work/C.pdf']);
    expect(serverBundle!.items[0]!.serverId).toBeNull();
    expect(showNotice).toHaveBeenCalledWith('deliverables.removedToast:A.pdf', 'info');
    expect(showNotice).toHaveBeenCalledWith('deliverables.removedToast:B.pdf', 'info');
  });

  it('deletes a 2-item bundle cleanly when both items are unbookmarked concurrently', async () => {
    const itemA = makeItem({ id: 'di_a', deliverableId: 'dlv_pair', name: 'A.pdf', targetPath: '/work/A.pdf' });
    const itemB = makeItem({ id: 'di_b', deliverableId: 'dlv_pair', name: 'B.pdf', targetPath: '/work/B.pdf' });
    const initialBundle = makeRecord({ id: 'dlv_pair', items: [itemA, itemB] });

    let serverBundle: DeliverableRecord | null = initialBundle;
    const updateMock = vi.fn(async (_id: string, patch: { items?: Array<Partial<DeliverableItem>> }) => {
      await new Promise((res) => setTimeout(res, 10));
      serverBundle = {
        ...initialBundle,
        items: (patch.items ?? []).map((it, idx) => makeItem({ ...it, id: `di_pair_${idx}`, deliverableId: 'dlv_pair' })),
      };
      return serverBundle;
    });
    const removeMock = vi.fn(async () => {
      await new Promise((res) => setTimeout(res, 10));
      serverBundle = null;
      return true;
    });
    const staleStore: DeliverableBookmarkStore = {
      sessionDeliverables: [initialBundle],
      record: vi.fn(async () => null),
      update: updateMock,
      remove: removeMock,
      refresh: vi.fn(async () => {}),
    };
    const showNotice = vi.fn();

    await Promise.all([
      toggleDeliverableBookmarkFromMessage({
        target: { kind: 'local_auto', name: 'A.pdf', targetPath: '/work/A.pdf' },
        deliverablesEnabled: true,
        serverId: 'srv-1',
        sessionId: 'deck_app_brain',
        ws: null,
        deliverables: staleStore,
        resolvePath: (p) => p,
        showNotice,
        t: mockT,
      }),
      toggleDeliverableBookmarkFromMessage({
        target: { kind: 'local_auto', name: 'B.pdf', targetPath: '/work/B.pdf' },
        deliverablesEnabled: true,
        serverId: 'srv-1',
        sessionId: 'deck_app_brain',
        ws: null,
        deliverables: staleStore,
        resolvePath: (p) => p,
        showNotice,
        t: mockT,
      }),
    ]);

    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(removeMock).toHaveBeenCalledWith('dlv_pair');
    expect(serverBundle).toBeNull();
  });

  it('always refreshes on single remove=false, single update=null, or failed record=null and recovers queue after thrown error', async () => {
    // 1. Single remove returns false -> error toast + refresh once
    const storeRemoveFail = makeStore([
      makeRecord({ id: 'dlv_rm_fail', items: [makeItem({ id: 'di_1', deliverableId: 'dlv_rm_fail', targetPath: '/work/rm.pdf' })] }),
    ]);
    storeRemoveFail.removeMock.mockResolvedValueOnce(false);
    const notice1 = vi.fn();
    await toggleDeliverableBookmarkFromMessage({
      target: { kind: 'local_auto', name: 'rm.pdf', targetPath: '/work/rm.pdf' },
      deliverablesEnabled: true,
      serverId: 'srv-1',
      sessionId: 'deck_app_brain',
      ws: null,
      deliverables: storeRemoveFail,
      resolvePath: (p) => p,
      showNotice: notice1,
      t: mockT,
    });
    expect(notice1).toHaveBeenCalledWith('deliverables.requestFailed', 'error');
    expect(storeRemoveFail.refreshMock).toHaveBeenCalledTimes(1);

    // 2. Single bundle update returns null -> error toast + refresh once
    const storeUpdateFail = makeStore([
      makeRecord({
        id: 'dlv_up_fail',
        items: [
          makeItem({ id: 'di_1', deliverableId: 'dlv_up_fail', targetPath: '/work/a.pdf' }),
          makeItem({ id: 'di_2', deliverableId: 'dlv_up_fail', targetPath: '/work/b.pdf' }),
        ],
      }),
    ]);
    storeUpdateFail.updateMock.mockResolvedValueOnce(null);
    const notice2 = vi.fn();
    await toggleDeliverableBookmarkFromMessage({
      target: { kind: 'local_auto', name: 'a.pdf', targetPath: '/work/a.pdf' },
      deliverablesEnabled: true,
      serverId: 'srv-1',
      sessionId: 'deck_app_brain',
      ws: null,
      deliverables: storeUpdateFail,
      resolvePath: (p) => p,
      showNotice: notice2,
      t: mockT,
    });
    expect(notice2).toHaveBeenCalledWith('deliverables.requestFailed', 'error');
    expect(storeUpdateFail.refreshMock).toHaveBeenCalledTimes(1);

    // 3. Record returns null -> error toast + refresh once
    const storeRecordFail = makeStore([]);
    storeRecordFail.recordMock.mockResolvedValueOnce(null);
    const notice3 = vi.fn();
    await toggleDeliverableBookmarkFromMessage({
      target: { kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC, name: 'Spec.docx', cloudDocId: 'cdoc_fail' },
      deliverablesEnabled: true,
      serverId: 'srv-1',
      sessionId: 'deck_app_brain',
      ws: null,
      deliverables: storeRecordFail,
      resolvePath: (p) => p,
      showNotice: notice3,
      t: mockT,
    });
    expect(notice3).toHaveBeenCalledWith('deliverables.requestFailed', 'error');
    expect(storeRecordFail.refreshMock).toHaveBeenCalledTimes(1);

    // 4. Thrown error in first queued op does not wedge subsequent op on same session
    const storeThrow = makeStore([
      makeRecord({ id: 'dlv_t1', items: [makeItem({ id: 'di_t1', deliverableId: 'dlv_t1', targetPath: '/work/t1.pdf' })] }),
      makeRecord({ id: 'dlv_t2', items: [makeItem({ id: 'di_t2', deliverableId: 'dlv_t2', targetPath: '/work/t2.pdf' })] }),
    ]);
    storeThrow.removeMock.mockRejectedValueOnce(new Error('boom'));
    const notice4 = vi.fn();
    const [r1, r2] = await Promise.allSettled([
      toggleDeliverableBookmarkFromMessage({
        target: { kind: 'local_auto', name: 't1.pdf', targetPath: '/work/t1.pdf' },
        deliverablesEnabled: true,
        serverId: 'srv-1',
        sessionId: 'deck_app_brain',
        ws: null,
        deliverables: storeThrow,
        resolvePath: (p) => p,
        showNotice: notice4,
        t: mockT,
      }),
      toggleDeliverableBookmarkFromMessage({
        target: { kind: 'local_auto', name: 't2.pdf', targetPath: '/work/t2.pdf' },
        deliverablesEnabled: true,
        serverId: 'srv-1',
        sessionId: 'deck_app_brain',
        ws: null,
        deliverables: storeThrow,
        resolvePath: (p) => p,
        showNotice: notice4,
        t: mockT,
      }),
    ]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('fulfilled');
    expect(storeThrow.removeMock).toHaveBeenCalledWith('dlv_t2');
    expect(notice4).toHaveBeenCalledWith('deliverables.removedToast:t2.pdf', 'info');
  });

  it('shows removeLabel when saved=true and falls back to savedLabel when removeLabel is omitted', () => {
    const onSave = vi.fn();
    const target: ChatDeliverableBookmarkTarget = {
      kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
      cloudDocId: 'cdoc_1',
      name: 'Doc.md',
    };

    const { rerender } = render(
      <DeliverableSaveButton
        target={target}
        saved={true}
        saveLabel="Save"
        savedLabel="Saved"
        removeLabel="Remove from Deliverables"
        onSave={onSave}
      />,
    );
    let btn = screen.getByTestId('chat-save-deliverable-btn');
    expect(btn.getAttribute('title')).toBe('Remove from Deliverables');
    expect(btn.getAttribute('aria-label')).toBe('Remove from Deliverables');
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(btn.textContent).toBe('★');
    fireEvent.click(btn);
    expect(onSave).toHaveBeenCalledTimes(1);

    // Fallback when removeLabel is omitted
    rerender(
      <DeliverableSaveButton
        target={target}
        saved={true}
        saveLabel="Save"
        savedLabel="Saved"
        onSave={onSave}
      />,
    );
    btn = screen.getByTestId('chat-save-deliverable-btn');
    expect(btn.getAttribute('title')).toBe('Saved');

    // CloudDocSaveBookmarkButton passes context removeLabel through
    cleanup();
    render(
      <ChatDeliverableBookmarkContext.Provider value={{
        savedItemKeys: new Set(['cloud_doc|cdoc_1']),
        saveLabel: 'Save',
        savedLabel: 'Saved',
        removeLabel: 'Remove from Deliverables',
        onSaveDeliverable: onSave,
      }}>
        <CloudDocSaveBookmarkButton docId="cdoc_1" name="Doc.md" />
      </ChatDeliverableBookmarkContext.Provider>,
    );
    const cdocBtn = screen.getByTestId('chat-save-deliverable-btn');
    expect(cdocBtn.getAttribute('title')).toBe('Remove from Deliverables');
    expect(cdocBtn.textContent).toBe('★');
  });
});
