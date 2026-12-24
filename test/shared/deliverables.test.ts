import { describe, expect, it } from 'vitest';
import {
  DELIVERABLE_ITEM_KINDS,
  DELIVERABLE_LIMITS,
  DELIVERABLE_MEDIA_CATEGORIES,
  classifyDeliverableMediaCategory,
  computeDeliverableSingleDedupKey,
  deliverableItemIdentityKey,
  escapeLikePattern,
  isDeliverableFilterCategory,
  isDeliverableItemKind,
  isDeliverableScope,
  isDeliverableSource,
  isSafeDeliverableUrl,
  normalizeDeliverableTags,
} from '../../shared/deliverables.js';

describe('shared/deliverables', () => {
  it('classifies media categories accurately across kinds and extensions', () => {
    expect(classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.LOCAL_DIR, '/tmp/export')).toBe(DELIVERABLE_MEDIA_CATEGORIES.DIR);
    expect(classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.CLOUD_DOC, 'cdoc_123')).toBe(DELIVERABLE_MEDIA_CATEGORIES.CLOUD_DOC);
    expect(classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.URL, 'https://example.com/a.mp4')).toBe(DELIVERABLE_MEDIA_CATEGORIES.URL);
    expect(classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/out/demo.MP4')).toBe(DELIVERABLE_MEDIA_CATEGORIES.VIDEO);
    expect(classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/out/voice.m4a')).toBe(DELIVERABLE_MEDIA_CATEGORIES.AUDIO);
    expect(classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/out/banner.webp')).toBe(DELIVERABLE_MEDIA_CATEGORIES.IMAGE);
    expect(classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/out/report.pdf')).toBe(DELIVERABLE_MEDIA_CATEGORIES.DOCUMENT);
    expect(classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/out/assets.tar.gz')).toBe(DELIVERABLE_MEDIA_CATEGORIES.ARCHIVE);
    expect(classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/out/index.tsx')).toBe(DELIVERABLE_MEDIA_CATEGORIES.CODE);
    expect(classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/out/Makefile')).toBe(DELIVERABLE_MEDIA_CATEGORIES.OTHER);
    expect(classifyDeliverableMediaCategory(DELIVERABLE_ITEM_KINDS.LOCAL_FILE, '/out/.hidden')).toBe(DELIVERABLE_MEDIA_CATEGORIES.OTHER);
  });

  it('allows only http/https deliverable URLs and enforces max length', () => {
    expect(isSafeDeliverableUrl('https://im.codes/demo')).toBe(true);
    expect(isSafeDeliverableUrl('http://localhost:3000/report')).toBe(true);
    expect(isSafeDeliverableUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeDeliverableUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeDeliverableUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeDeliverableUrl('not-a-url')).toBe(false);
    expect(isSafeDeliverableUrl('')).toBe(false);
    expect(isSafeDeliverableUrl(`https://example.com/${'a'.repeat(DELIVERABLE_LIMITS.MAX_URL_CHARS)}`)).toBe(false);
  });

  it('normalizes tags with deduplication, bounds, and jsonb safety', () => {
    expect(normalizeDeliverableTags(undefined)).toEqual([]);
    expect(normalizeDeliverableTags(['  video ', 'Video', '', 'release'])).toEqual(['video', 'release']);
    expect(normalizeDeliverableTags(['🚀', 'path\\sub', '100%_tag', 'say"hi'])).toEqual(['🚀', 'path\\sub', '100%_tag', 'say"hi']);
    expect(normalizeDeliverableTags(['bad\0tag'])).toBeNull();
    expect(normalizeDeliverableTags(['\ud800'])).toBeNull();
    expect(normalizeDeliverableTags(['\udc00'])).toBeNull();
    expect(normalizeDeliverableTags('bad')).toBeNull();
    expect(normalizeDeliverableTags(['a'.repeat(DELIVERABLE_LIMITS.MAX_TAG_CHARS + 1)])).toBeNull();
    expect(normalizeDeliverableTags(Array.from({ length: DELIVERABLE_LIMITS.MAX_TAGS + 1 }, (_, i) => `t${i}`))).toBeNull();
  });

  it('computes single-item dedup keys, identity keys, and LIKE escapes', () => {
    expect(computeDeliverableSingleDedupKey({
      kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
      targetPath: '/a/b.mp4',
    }, 'srv-1')).toBe('single:srv-1:/a/b.mp4');
    expect(computeDeliverableSingleDedupKey({
      kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
      cloudDocId: 'cdoc_99',
    })).toBe('single:cdoc:cdoc_99');
    expect(computeDeliverableSingleDedupKey({
      kind: DELIVERABLE_ITEM_KINDS.URL,
      targetUrl: 'https://example.com/demo',
    })).toBe('single:url:https://example.com/demo');
    expect(computeDeliverableSingleDedupKey({
      kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
      targetPath: `/${'x'.repeat(DELIVERABLE_LIMITS.MAX_DEDUP_KEY_CHARS)}`,
    }, 'srv-1')).toBeNull();

    expect(deliverableItemIdentityKey({
      kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
      serverId: 'srv-1',
      targetPath: '/a/b.mp4',
    })).toBe('local_file|srv-1|/a/b.mp4');

    expect(escapeLikePattern('100%_done\\now')).toBe('100\\%\\_done\\\\now');
  });

  it('validates enum guards strictly', () => {
    expect(isDeliverableItemKind('local_file')).toBe(true);
    expect(isDeliverableItemKind('symlink')).toBe(false);
    expect(isDeliverableFilterCategory('bundle')).toBe(true);
    expect(isDeliverableFilterCategory('video')).toBe(true);
    expect(isDeliverableFilterCategory('unknown')).toBe(false);
    expect(isDeliverableScope('project')).toBe(true);
    expect(isDeliverableScope('tenant')).toBe(false);
    expect(isDeliverableSource('mcp')).toBe(true);
    expect(isDeliverableSource('manual')).toBe(true);
    expect(isDeliverableSource('system')).toBe(false);
  });
});
