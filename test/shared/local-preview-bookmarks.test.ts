import { describe, expect, it } from 'vitest';
import {
  LOCAL_PREVIEW_BOOKMARKS_LIMITS,
  deleteLocalPreviewBookmark,
  emptyLocalPreviewBookmarkStore,
  makeLocalPreviewBookmarkTargetKey,
  normalizeLocalPreviewBookmarkPath,
  normalizeLocalPreviewBookmarkStore,
  setLocalPreviewBookmarkPinned,
  updateLocalPreviewBookmarkMetadata,
  upsertLocalPreviewBookmark,
} from '../../shared/local-preview-bookmarks.js';

describe('shared/local-preview-bookmarks', () => {
  it('normalizes paths, strips control chars, and clamps length', () => {
    expect(normalizeLocalPreviewBookmarkPath('')).toBe('/');
    expect(normalizeLocalPreviewBookmarkPath('docs')).toBe('/docs');
    expect(normalizeLocalPreviewBookmarkPath(' /a\u0000b\nc ')).toBe('/abc');
    const longPath = `/${'x'.repeat(LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_PATH_CHARS + 50)}`;
    expect(normalizeLocalPreviewBookmarkPath(longPath)).toHaveLength(LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_PATH_CHARS);
    expect(makeLocalPreviewBookmarkTargetKey(' srv-1 ', 3000, 'docs')).toBe('srv-1:3000:/docs');
  });

  it('deduplicates by id and target key, sorts pinned desc then updatedAt desc, and drops invalid entries', () => {
    const normalized = normalizeLocalPreviewBookmarkStore({
      version: 1,
      revision: 4,
      items: [
        { id: 'bad-port', serverId: 's1', port: 99999, path: '/', title: 'Bad' },
        { id: 'a', serverId: 's1', port: 3000, path: '/', title: 'Older', pinned: false, updatedAt: 10 },
        { id: 'a', serverId: 's1', port: 3000, path: '/', title: 'NewerSameId', pinned: false, updatedAt: 20 },
        { id: 'b', serverId: 's1', port: 3000, path: '/', title: 'NewerSameTarget', pinned: false, updatedAt: 30 },
        { id: 'c', serverId: 's2', port: 8080, path: '/admin', title: 'Pinned', pinned: true, updatedAt: 5 },
      ],
    });
    expect(normalized.revision).toBe(4);
    expect(normalized.items.map((i) => i.id)).toEqual(['c', 'b']);
    expect(normalized.items[1]?.title).toBe('NewerSameTarget');
  });

  it('upserts idempotently by id or target key, enforces MAX_ITEMS only for new inserts, and bumps revision', () => {
    let store = emptyLocalPreviewBookmarkStore();
    for (let i = 0; i < LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_ITEMS; i += 1) {
      const res = upsertLocalPreviewBookmark(store, {
        title: `App ${i}`,
        serverId: 'srv-1',
        port: 3000 + i,
        path: '/',
      }, 1000 + i);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      store = res.store;
    }
    expect(store.items).toHaveLength(LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_ITEMS);
    expect(store.revision).toBe(LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_ITEMS);

    // 61st distinct bookmark is rejected.
    const overflow = upsertLocalPreviewBookmark(store, {
      title: 'Overflow',
      serverId: 'srv-1',
      port: 9999,
      path: '/',
    }, 5000);
    expect(overflow).toEqual({ ok: false, error: 'limit_reached' });

    // Updating an existing target succeeds and does not grow count.
    const updated = upsertLocalPreviewBookmark(store, {
      title: 'Updated App 0',
      serverId: 'srv-1',
      port: 3000,
      path: '/',
      pinned: true,
    }, 5001);
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.store.items).toHaveLength(LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_ITEMS);
    expect(updated.store.items[0]?.title).toBe('Updated App 0');
    expect(updated.store.items[0]?.pinned).toBe(true);
    expect(updated.store.revision).toBe(store.revision + 1);
  });

  it('deletes by id or target key and rejects invalid selectors without bumping revision on miss', () => {
    const first = upsertLocalPreviewBookmark(emptyLocalPreviewBookmarkStore(), {
      id: 'bm-1',
      title: 'One',
      serverId: 'srv-1',
      port: 5173,
      path: 'app',
    }, 100);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    expect(deleteLocalPreviewBookmark(first.store, {})).toEqual({ ok: false, error: 'invalid_selector' });
    const miss = deleteLocalPreviewBookmark(first.store, { id: 'missing' });
    expect(miss).toEqual({ ok: true, deleted: false, store: first.store });

    const byTarget = deleteLocalPreviewBookmark(first.store, { serverId: 'srv-1', port: 5173, path: '/app' });
    expect(byTarget.ok).toBe(true);
    if (!byTarget.ok) return;
    expect(byTarget.deleted).toBe(true);
    expect(byTarget.store.items).toHaveLength(0);
    expect(byTarget.store.revision).toBe(first.store.revision + 1);
  });

  it('toggles only pinned via setLocalPreviewBookmarkPinned without clobbering fields or resurrecting deleted cards', () => {
    const first = upsertLocalPreviewBookmark(emptyLocalPreviewBookmarkStore(), {
      id: 'bm-pin-1',
      title: 'Latest AI Title',
      serverId: 'srv-1',
      port: 3000,
      path: '/app',
      pinned: false,
    }, 100);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const pinned = setLocalPreviewBookmarkPinned(first.store, 'bm-pin-1', true, 200);
    expect(pinned.ok).toBe(true);
    if (!pinned.ok) return;
    expect(pinned.bookmark).toMatchObject({
      id: 'bm-pin-1',
      title: 'Latest AI Title',
      serverId: 'srv-1',
      port: 3000,
      path: '/app',
      pinned: true,
    });
    expect(pinned.store.revision).toBe(first.store.revision + 1);

    // Missing / deleted id fails closed and never resurrects.
    expect(setLocalPreviewBookmarkPinned(pinned.store, 'bm-deleted', true, 300)).toEqual({
      ok: false,
      error: 'bookmark_not_found',
    });
  });

  it('returns bookmark_conflict instead of silently deleting another card when rebinding an existing id to a taken target', () => {
    const aRes = upsertLocalPreviewBookmark(emptyLocalPreviewBookmarkStore(), {
      id: 'bm-a',
      title: 'Card A',
      serverId: 'srv-1',
      port: 3000,
      path: '/a',
      pinned: false,
    }, 100);
    expect(aRes.ok).toBe(true);
    if (!aRes.ok) return;

    const bRes = upsertLocalPreviewBookmark(aRes.store, {
      id: 'bm-b',
      title: 'Card B',
      serverId: 'srv-1',
      port: 4000,
      path: '/b',
      pinned: true,
    }, 200);
    expect(bRes.ok).toBe(true);
    if (!bRes.ok) return;

    const collide = upsertLocalPreviewBookmark(bRes.store, {
      id: 'bm-a',
      title: 'Card A Rebound',
      serverId: 'srv-1',
      port: 4000,
      path: '/b',
    }, 300);
    expect(collide).toEqual({ ok: false, error: 'bookmark_conflict' });
    // Store remains untouched with both cards and original revision.
    expect(bRes.store.items).toHaveLength(2);
    expect(bRes.store.revision).toBe(2);
  });

  it('guards automated managed-app upserts with expectedManagedAppId and blocks stale ids from reclaiming manual cards', () => {
    const initial = upsertLocalPreviewBookmark(emptyLocalPreviewBookmarkStore(), {
      id: 'bm-app-1',
      title: 'App A',
      serverId: 'srv-1',
      port: 18400,
      path: '/ui',
      pinned: true,
      managedAppId: 'app-a',
    }, 100);
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;

    // Normal port migration succeeds when id, serverId, and expectedManagedAppId match.
    const migrated = upsertLocalPreviewBookmark(initial.store, {
      id: 'bm-app-1',
      title: 'App A',
      serverId: 'srv-1',
      port: 18401,
      path: '/ui',
      pinned: true,
      managedAppId: 'app-a',
      expectedManagedAppId: 'app-a',
    }, 200);
    expect(migrated.ok).toBe(true);
    if (!migrated.ok) return;
    expect(migrated.bookmark.id).toBe('bm-app-1');
    expect(migrated.bookmark.port).toBe(18401);

    // After user unlinks card and unpins it, expectedManagedAppId rejects reclaiming it.
    const unlinked = updateLocalPreviewBookmarkMetadata(migrated.store, 'bm-app-1', {
      managedAppId: null,
      pinned: false,
    }, 300);
    expect(unlinked.ok).toBe(true);
    if (!unlinked.ok) return;

    const reclaimUnlinked = upsertLocalPreviewBookmark(unlinked.store, {
      id: 'bm-app-1',
      title: 'App A',
      serverId: 'srv-1',
      port: 18401,
      path: '/ui',
      pinned: true,
      managedAppId: 'app-a',
      expectedManagedAppId: 'app-a',
    }, 400);
    expect(reclaimUnlinked).toEqual({ ok: false, error: 'bookmark_conflict' });
    expect(unlinked.store.items[0]).toMatchObject({
      id: 'bm-app-1',
      pinned: false,
    });
    expect(unlinked.store.items[0]?.managedAppId).toBeUndefined();

    // Explicit human linking (matching existing card id without expectedManagedAppId) still works.
    const humanRelink = upsertLocalPreviewBookmark(unlinked.store, {
      id: 'bm-app-1',
      title: 'Human Linked',
      serverId: 'srv-1',
      port: 18401,
      path: '/ui',
      managedAppId: 'app-b',
    }, 500);
    expect(humanRelink.ok).toBe(true);
    if (!humanRelink.ok) return;

    // Wrong app owner or wrong serverId rejected by expectedManagedAppId.
    expect(upsertLocalPreviewBookmark(humanRelink.store, {
      id: 'bm-app-1',
      title: 'App A',
      serverId: 'srv-1',
      port: 18401,
      path: '/ui',
      managedAppId: 'app-a',
      expectedManagedAppId: 'app-a',
    }, 600)).toEqual({ ok: false, error: 'bookmark_conflict' });
    expect(upsertLocalPreviewBookmark(humanRelink.store, {
      id: 'bm-app-1',
      title: 'App B',
      serverId: 'srv-2',
      port: 18401,
      path: '/ui',
      managedAppId: 'app-b',
      expectedManagedAppId: 'app-b',
    }, 600)).toEqual({ ok: false, error: 'bookmark_conflict' });

    // Card deleted and replaced by a manual card at the same address:
    // stale id fails with bookmark_not_found (with expectedManagedAppId) AND bookmark_conflict (older caller without it).
    const deleted = deleteLocalPreviewBookmark(humanRelink.store, { id: 'bm-app-1' });
    expect(deleted.ok).toBe(true);
    if (!deleted.ok) return;
    const manual = upsertLocalPreviewBookmark(deleted.store, {
      id: 'bm-manual-recreated',
      title: 'Manual',
      serverId: 'srv-1',
      port: 18401,
      path: '/ui',
      pinned: false,
    }, 700);
    expect(manual.ok).toBe(true);
    if (!manual.ok) return;

    expect(upsertLocalPreviewBookmark(manual.store, {
      id: 'bm-app-1',
      title: 'App B',
      serverId: 'srv-1',
      port: 18401,
      path: '/ui',
      pinned: true,
      managedAppId: 'app-b',
      expectedManagedAppId: 'app-b',
    }, 800)).toEqual({ ok: false, error: 'bookmark_not_found' });

    expect(upsertLocalPreviewBookmark(manual.store, {
      id: 'bm-app-1',
      title: 'App B',
      serverId: 'srv-1',
      port: 18401,
      path: '/ui',
      pinned: true,
      managedAppId: 'app-b',
    }, 800)).toEqual({ ok: false, error: 'bookmark_conflict' });

    expect(manual.store.items).toHaveLength(1);
    expect(manual.store.items[0]).toMatchObject({
      id: 'bm-manual-recreated',
      title: 'Manual',
      pinned: false,
    });
    expect(manual.store.items[0]?.managedAppId).toBeUndefined();
  });

  it('guards id deletes with expectedServerId so cross-server moves cannot be deleted by the origin app', () => {
    const seeded = upsertLocalPreviewBookmark(emptyLocalPreviewBookmarkStore(), {
      id: 'bm-move-1',
      title: 'App A',
      serverId: 'srv-1',
      port: 18410,
      path: '/app',
      pinned: true,
      managedAppId: 'app-a',
    }, 100);
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;

    // Move card to srv-2 while preserving managedAppId (omitted field).
    const moved = upsertLocalPreviewBookmark(seeded.store, {
      id: 'bm-move-1',
      title: 'Moved',
      serverId: 'srv-2',
      port: 18410,
      path: '/app',
    }, 200);
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;

    // Deleting with origin serverId srv-1 preserves the moved srv-2 card.
    expect(deleteLocalPreviewBookmark(moved.store, {
      id: 'bm-move-1',
      expectedManagedAppId: 'app-a',
      expectedServerId: 'srv-1',
    })).toEqual({ ok: true, deleted: false, store: moved.store });

    // Invalid expectedServerId fails closed.
    expect(deleteLocalPreviewBookmark(moved.store, {
      id: 'bm-move-1',
      expectedServerId: '   ',
    })).toEqual({ ok: false, error: 'invalid_selector' });

    // Matching serverId + managedAppId deletes normally.
    const removed = deleteLocalPreviewBookmark(moved.store, {
      id: 'bm-move-1',
      expectedManagedAppId: 'app-a',
      expectedServerId: 'srv-2',
    });
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.deleted).toBe(true);
    expect(removed.store.items).toHaveLength(0);
  });
});
