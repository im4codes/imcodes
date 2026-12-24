// @vitest-environment jsdom
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import {
  DELIVERABLE_ITEM_KINDS,
  DELIVERABLE_MEDIA_CATEGORIES,
  DELIVERABLE_SCOPES,
  DELIVERABLE_SOURCES,
  deliverableItemIdentityKey,
  type DeliverableItem,
  type DeliverableRecord,
} from '@shared/deliverables.js';
import { formatDeliverableCountSup } from '../src/deliverable-navigation.js';
import { matchDeliverablesToTimelineItems } from '../src/deliverable-capsule-matching.js';
import { DeliverablesBar } from '../src/components/DeliverablesBar.js';
import { DeliverableInlineCapsules } from '../src/components/DeliverableInlineCapsules.js';
import { ChatDeliverableBookmarkContext } from '../src/chat-path-actions.js';
import { ChatMarkdown } from '../src/components/ChatMarkdown.js';
import { useDeliverables } from '../src/hooks/useDeliverables.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (
      opts ? `${key}(${JSON.stringify(opts)})` : key
    ),
    i18n: { resolvedLanguage: 'en', language: 'en' },
  }),
}));

const apiMocks = vi.hoisted(() => ({
  listDeliverables: vi.fn(),
  recordDeliverable: vi.fn(),
  updateDeliverable: vi.fn(),
  deleteDeliverable: vi.fn(),
}));

vi.mock('../src/api/deliverables.js', () => ({
  listDeliverables: (...args: unknown[]) => apiMocks.listDeliverables(...args),
  recordDeliverable: (...args: unknown[]) => apiMocks.recordDeliverable(...args),
  updateDeliverable: (...args: unknown[]) => apiMocks.updateDeliverable(...args),
  deleteDeliverable: (...args: unknown[]) => apiMocks.deleteDeliverable(...args),
}));

function makeItem(overrides: Partial<DeliverableItem> = {}): DeliverableItem {
  return {
    id: overrides.id ?? 'item_1',
    deliverableId: overrides.deliverableId ?? 'del_1',
    sortOrder: overrides.sortOrder ?? 0,
    kind: overrides.kind ?? DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
    name: overrides.name ?? 'report.pdf',
    note: overrides.note ?? '',
    serverId: overrides.serverId ?? 'srv_1',
    serverName: overrides.serverName ?? 'Box 1',
    targetPath: overrides.targetPath ?? '/work/report.pdf',
    cloudDocId: overrides.cloudDocId ?? null,
    targetUrl: overrides.targetUrl ?? null,
    mediaCategory: overrides.mediaCategory ?? DELIVERABLE_MEDIA_CATEGORIES.DOCUMENT,
    mimeType: overrides.mimeType ?? 'application/pdf',
    sizeBytes: overrides.sizeBytes ?? 2048,
    createdAt: overrides.createdAt ?? 1_000,
  };
}

function makeDeliverable(overrides: Partial<DeliverableRecord> = {}): DeliverableRecord {
  const id = overrides.id ?? 'del_1';
  return {
    id,
    serverId: overrides.serverId ?? 'srv_1',
    serverName: overrides.serverName ?? 'Box 1',
    sessionName: overrides.sessionName ?? 'deck_demo_brain',
    projectName: overrides.projectName ?? 'demo',
    projectDir: overrides.projectDir ?? '/work',
    sourceEventId: overrides.sourceEventId !== undefined ? overrides.sourceEventId : null,
    sourceEventTs: overrides.sourceEventTs !== undefined ? overrides.sourceEventTs : null,
    title: overrides.title ?? 'Release Bundle',
    summary: overrides.summary ?? 'All final artifacts',
    tags: overrides.tags ?? ['release'],
    dedupKey: overrides.dedupKey ?? null,
    source: overrides.source ?? DELIVERABLE_SOURCES.MCP,
    pinned: overrides.pinned ?? false,
    pinnedAt: overrides.pinnedAt ?? null,
    createdAt: overrides.createdAt ?? 10_000,
    updatedAt: overrides.updatedAt ?? 10_000,
    items: overrides.items ?? [makeItem({ deliverableId: id })],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('Deliverables helpers', () => {
  it('formats superscript counts accurately across boundaries', () => {
    expect(formatDeliverableCountSup(0)).toBeNull();
    expect(formatDeliverableCountSup(-3)).toBeNull();
    expect(formatDeliverableCountSup(1)).toBe('1');
    expect(formatDeliverableCountSup(99)).toBe('99');
    expect(formatDeliverableCountSup(100)).toBe('99+');
    expect(formatDeliverableCountSup(9999)).toBe('99+');
  });

  it('matches deliverables to timeline items once with exact and AI turn-time anchoring', () => {
    const timeline = [
      { key: 'u1', type: 'event' as const, eventId: 'evt_user_1', ts: 1_000 },
      { key: 'a1', type: 'assistant-block' as const, eventIds: ['evt_a1_0', 'evt_a1_1'], ts: 5_000, lastTs: 8_000 },
      { key: 'a2', type: 'assistant-block' as const, eventIds: ['evt_a2_0'], ts: 20_000, lastTs: 24_000 },
    ];
    const exact = makeDeliverable({ id: 'd_exact', sourceEventId: 'evt_a1_1', sourceEventTs: 6_000 });
    const midTurn = makeDeliverable({ id: 'd_mid', sourceEventId: 'evt_hidden_tool', sourceEventTs: 21_000, createdAt: 21_000 });
    const trailing = makeDeliverable({ id: 'd_trail', sourceEventId: null, createdAt: 35_000 });
    const otherServer = makeDeliverable({ id: 'd_other', serverId: 'srv_2', sourceEventId: 'evt_a1_1' });

    const mapped = matchDeliverablesToTimelineItems(
      [exact, midTurn, trailing, otherServer],
      timeline,
      'srv_1',
      'deck_demo_brain',
    );

    expect(mapped.get('a1')?.map((d) => d.id)).toEqual(['d_exact']);
    expect(mapped.get('a2')?.map((d) => d.id)).toEqual(['d_mid', 'd_trail']);

    const totalAssigned = Array.from(mapped.values()).reduce((sum, list) => sum + list.length, 0);
    expect(totalAssigned).toBe(3);
  });
});

describe('DeliverablesBar', () => {
  const baseProps = () => ({
    expanded: false,
    onExpandedChange: vi.fn(),
    items: [] as DeliverableRecord[],
    total: 0,
    page: 1,
    totalPages: 1,
    counts: { total: 0, pinned: 0, currentSession: 0 },
    scope: DELIVERABLE_SCOPES.ALL,
    category: 'all' as const,
    pinnedOnly: false,
    query: '',
    loading: false,
    mutating: false,
    error: null,
    currentServerId: 'srv_1',
    currentProjectDir: '/work',
    currentSessionName: 'deck_demo_brain',
    servers: [
      { id: 'srv_1', name: 'Box 1', online: true },
      { id: 'srv_2', name: 'Box 2', online: false },
    ],
    onScopeChange: vi.fn(),
    onCategoryChange: vi.fn(),
    onPinnedOnlyChange: vi.fn(),
    onQueryChange: vi.fn(),
    onPageChange: vi.fn(),
    onOpenItem: vi.fn(),
    onJumpToSource: vi.fn(),
    onUpdate: vi.fn().mockResolvedValue(makeDeliverable()),
    onTogglePin: vi.fn(),
    onDelete: vi.fn().mockResolvedValue(true),
    onRefresh: vi.fn(),
    onDismissError: vi.fn(),
  });

  it('hides superscript at 0 and displays 99+ above 99', () => {
    const props = baseProps();
    const view0 = render(h(DeliverablesBar, props));
    expect(view0.queryByTestId('deliverables-count-sup')).toBeNull();
    cleanup();

    const view99 = render(h(DeliverablesBar, { ...props, counts: { total: 99, pinned: 0, currentSession: 0 } }));
    expect(view99.getByTestId('deliverables-count-sup').textContent).toBe('99');
    cleanup();

    const view100 = render(h(DeliverablesBar, { ...props, counts: { total: 100, pinned: 0, currentSession: 0 } }));
    expect(view100.getByTestId('deliverables-count-sup').textContent).toBe('99+');
  });

  it('renders bundles, offline badge, unsafe URL guard, inline edit, delete-record confirm, jump, and pagination', async () => {
    const bundleItems = Array.from({ length: 5 }, (_, i) => makeItem({
      id: `bi_${i}`,
      name: `asset-${i}.mp4`,
      note: `note-${i}`,
      targetPath: `/work/asset-${i}.mp4`,
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.VIDEO,
    }));
    const bundle = makeDeliverable({
      id: 'del_bundle',
      title: 'Promo Pack',
      summary: 'Video assets',
      tags: ['video', 'launch'],
      pinned: true,
      serverId: 'srv_2',
      serverName: 'Box 2',
      sourceEventId: 'evt_src_1',
      items: bundleItems,
    });
    const badUrl = makeDeliverable({
      id: 'del_bad_url',
      title: 'Unsafe',
      items: [makeItem({
        id: 'u1',
        kind: DELIVERABLE_ITEM_KINDS.URL,
        name: 'bad',
        targetPath: null,
        targetUrl: 'javascript:alert(1)',
        mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.URL,
      })],
    });
    const props = {
      ...baseProps(),
      expanded: true,
      items: [bundle, badUrl],
      total: 42,
      page: 2,
      totalPages: 3,
      counts: { total: 42, pinned: 1, currentSession: 2 },
    };

    const view = render(h(DeliverablesBar, props));
    expect(view.getByText('deliverables.offline')).toBeTruthy();

    // Unsafe URL button is disabled.
    const unsafeBtn = view.getByText('Unsafe').closest('button')!;
    expect(unsafeBtn.disabled).toBe(true);

    // Bundle shows first 4 chips + expand all 5.
    expect(view.getAllByText(/asset-\d\.mp4/)).toHaveLength(4);
    fireEvent.click(view.getByText('deliverables.expandAll({"count":5})'));
    expect(view.getByText('note-4')).toBeTruthy();

    // Jump to source closes panel and calls callback.
    fireEvent.click(view.getByText('deliverables.jumpToSource'));
    expect(props.onExpandedChange).toHaveBeenCalledWith(false);
    expect(props.onJumpToSource).toHaveBeenCalledWith(bundle);

    // Inline edit submits updated title/summary/tags.
    fireEvent.click(view.getAllByText(/deliverables\.edit/)[0]!);
    const titleInput = view.getByLabelText('deliverables.editTitlePlaceholder') as HTMLInputElement;
    const tagsInput = view.getByLabelText('deliverables.editTagsPlaceholder') as HTMLInputElement;
    fireEvent.input(titleInput, { target: { value: 'Promo Pack v2' } });
    fireEvent.input(tagsInput, { target: { value: 'v2, final' } });
    fireEvent.click(view.getByText('common.save'));
    await waitFor(() => expect(props.onUpdate).toHaveBeenCalledWith('del_bundle', {
      title: 'Promo Pack v2',
      summary: 'Video assets',
      tags: ['v2', 'final'],
    }));

    // Delete requires inline confirmation showing record-only notice.
    fireEvent.click(view.getAllByText(/deliverables\.deleteRecord/)[0]!);
    expect(view.getByText('deliverables.deleteRecordOnlyHint')).toBeTruthy();
    fireEvent.click(view.getByText('common.confirm'));
    await waitFor(() => expect(props.onDelete).toHaveBeenCalledWith('del_bundle'));

    // Pagination triggers next/prev/first.
    fireEvent.click(view.getByText('deliverables.pageNext'));
    expect(props.onPageChange).toHaveBeenCalledWith(3);
    fireEvent.click(view.getByText('deliverables.pagePrev'));
    expect(props.onPageChange).toHaveBeenCalledWith(1);
  });
});

describe('DeliverableInlineCapsules', () => {
  it('toggles between compact capsule and expanded bundle card with preview/pin/open-in-panel', () => {
    const items = Array.from({ length: 50 }, (_, i) => makeItem({
      id: `i_${i}`,
      name: `file-${i}.png`,
      note: i === 0 ? 'Hero frame' : '',
      targetPath: `/out/file-${i}.png`,
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.IMAGE,
    }));
    const rec = makeDeliverable({ id: 'del_big', title: 'Big Bundle', summary: 'Fifty renders', pinned: true, items });
    const onOpenItem = vi.fn();
    const onTogglePin = vi.fn();
    const onOpenInPanel = vi.fn();

    const view = render(h(DeliverableInlineCapsules, {
      deliverables: [rec],
      onOpenItem,
      onTogglePin,
      onOpenInPanel,
    }));

    const capsule = view.getByTestId('deliverable-capsule');
    expect(capsule.textContent).toContain('Big Bundle');
    expect(capsule.textContent).toContain('deliverables.fileCount({"count":50})');

    fireEvent.click(capsule.querySelector('.deliverable-capsule-toggle')!);
    expect(view.getByTestId('deliverable-expanded-card')).toBeTruthy();
    expect(view.getByText('Fifty renders')).toBeTruthy();
    expect(view.getByText('Hero frame')).toBeTruthy();
    expect(view.getAllByText(/file-\d+\.png/)).toHaveLength(50);

    fireEvent.click(view.getByText('file-0.png'));
    expect(onOpenItem).toHaveBeenCalledWith(items[0], rec, 'preview');

    fireEvent.click(view.getByText(/deliverables\.unpin/));
    expect(onTogglePin).toHaveBeenCalledWith(rec);

    fireEvent.click(view.getByText('deliverables.openInPanel'));
    expect(onOpenInPanel).toHaveBeenCalledWith(rec);

    fireEvent.click(view.getByText(/deliverables\.collapse/));
    expect(view.queryByTestId('deliverable-expanded-card')).toBeNull();
  });
});

describe('ChatMarkdown deliverable bookmark action', () => {
  it('renders save buttons for local paths and CloudDoc links only when context is provided', () => {
    const md = 'Output `/work/demo.mp4` and [CloudDoc: Plan.md | id=cdoc_abc123]';
    const noCtx = render(h(ChatMarkdown, { text: md, onPathClick: vi.fn(), onCloudDocClick: vi.fn() }));
    expect(noCtx.queryAllByTestId('chat-save-deliverable-btn')).toHaveLength(0);
    cleanup();

    const onSave = vi.fn();
    const savedKeys = new Set([
      deliverableItemIdentityKey({ kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC, cloudDocId: 'cdoc_abc123' }),
    ]);
    const withCtx = render(
      h(ChatDeliverableBookmarkContext.Provider, {
        value: {
          serverId: 'srv_1',
          savedItemKeys: savedKeys,
          saveLabel: 'Save to Deliverables',
          savedLabel: 'Saved to Deliverables',
          onSaveDeliverable: onSave,
        },
      }, h(ChatMarkdown, { text: md, onPathClick: vi.fn(), onCloudDocClick: vi.fn() })),
    );
    const btns = withCtx.getAllByTestId('chat-save-deliverable-btn');
    expect(btns).toHaveLength(2);
    expect(btns[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(btns[1]!.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(btns[0]!);
    expect(onSave).toHaveBeenCalledWith({
      kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
      name: 'demo.mp4',
      targetPath: '/work/demo.mp4',
    });
    fireEvent.click(btns[1]!);
    expect(onSave).toHaveBeenCalledWith({
      kind: DELIVERABLE_ITEM_KINDS.CLOUD_DOC,
      cloudDocId: 'cdoc_abc123',
      name: 'Plan.md',
    });
  });
});

describe('useDeliverables hook', () => {
  it('loads deliverables and immediately propagates recorded items across session state', async () => {
    const initial = makeDeliverable({ id: 'd_init', title: 'Initial' });
    const created = makeDeliverable({ id: 'd_new', title: 'Saved File' });
    apiMocks.listDeliverables.mockResolvedValue({
      items: [initial],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });
    apiMocks.recordDeliverable.mockResolvedValue({ deliverable: created, created: true });

    let hookApi!: ReturnType<typeof useDeliverables>;
    function Harness() {
      hookApi = useDeliverables({
        serverId: 'srv_1',
        sessionName: 'deck_demo_brain',
        projectDir: '/work',
        enabled: true,
      });
      return h('div', { 'data-testid': 'count' }, String(hookApi.sessionDeliverables.length));
    }

    const view = render(h(Harness, null));
    await waitFor(() => expect(view.getByTestId('count').textContent).toBe('1'));
    expect(apiMocks.listDeliverables).toHaveBeenCalledWith(expect.objectContaining({
      scope: DELIVERABLE_SCOPES.ALL,
      pageSize: 20,
    }));

    await hookApi.record({
      title: 'Saved File',
      source: DELIVERABLE_SOURCES.MANUAL,
      serverId: 'srv_1',
      sessionName: 'deck_demo_brain',
      items: [{ kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE, name: 'a.txt', targetPath: '/work/a.txt' }],
    });
    await waitFor(() => expect(apiMocks.recordDeliverable).toHaveBeenCalledTimes(1));
  });
});
