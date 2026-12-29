// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { h } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import {
  DELIVERABLE_ITEM_KINDS,
  DELIVERABLE_MEDIA_CATEGORIES,
  DELIVERABLE_SCOPES,
  DELIVERABLE_SOURCES,
  type DeliverableRecord,
} from '@shared/deliverables.js';
import {
  __resetDeliverableNavigationForTests,
  canOpenDeliverableSession,
  resolveDeliverableSessionTarget,
} from '../src/deliverable-navigation.js';
import { DeliverablesBar } from '../src/components/DeliverablesBar.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key;
      return `${key}:${JSON.stringify(opts)}`;
    },
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

function makeRecord(overrides: Partial<DeliverableRecord> = {}): DeliverableRecord {
  return {
    id: 'del-1',
    serverId: 'srv-1',
    serverName: 'DevBox',
    sessionName: 'deck_sub_sup_auto_1234',
    mainSessionName: 'deck_cd_brain',
    mainSessionLabel: 'CodeDeck',
    projectName: 'cd',
    projectDir: '/code/cd',
    sourceEventId: 'evt-sub-1',
    sourceEventTs: 12345,
    title: 'Release Report',
    summary: '',
    tags: [],
    dedupKey: null,
    source: DELIVERABLE_SOURCES.MCP,
    pinned: false,
    pinnedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
    items: [
      {
        id: 'item-1',
        deliverableId: 'del-1',
        sortOrder: 0,
        kind: DELIVERABLE_ITEM_KINDS.LOCAL_FILE,
        name: 'report.pdf',
        note: '',
        serverId: 'srv-1',
        serverName: 'DevBox',
        targetPath: '/code/cd/report.pdf',
        cloudDocId: null,
        targetUrl: null,
        mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.DOCUMENT,
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        createdAt: 1000,
      },
    ],
    ...overrides,
  };
}

function renderBar(records: DeliverableRecord[], onJumpToSource = vi.fn()) {
  return {
    onJumpToSource,
    ...render(h(DeliverablesBar, {
      expanded: true,
      onExpandedChange: vi.fn(),
      items: records,
      total: records.length,
      page: 1,
      totalPages: 1,
      counts: { total: records.length, pinned: 0, currentSession: records.length },
      loading: false,
      error: null,
      scope: DELIVERABLE_SCOPES.ALL,
      onScopeChange: vi.fn(),
      category: 'all',
      onCategoryChange: vi.fn(),
      pinnedOnly: false,
      onPinnedOnlyChange: vi.fn(),
      query: '',
      onQueryChange: vi.fn(),
      onPageChange: vi.fn(),
      currentServerId: 'srv-1',
      servers: [{ id: 'srv-1', name: 'DevBox', online: true }],
      onOpenItem: vi.fn(),
      onJumpToSource,
      onTogglePin: vi.fn(async () => null),
      onUpdate: vi.fn(async () => null),
      onDelete: vi.fn(async () => true),
      onDismissError: vi.fn(),
    })),
  };
}

describe('Deliverables main session attribution & 1-click open session', () => {
  afterEach(() => {
    cleanup();
    __resetDeliverableNavigationForTests();
    vi.restoreAllMocks();
  });

  it('redirects sub-session deliverables to owning main session and strips sub-session event anchors', () => {
    const subRec = makeRecord();
    expect(canOpenDeliverableSession(subRec)).toBe(true);
    expect(resolveDeliverableSessionTarget(subRec)).toEqual({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      isMainSessionRedirect: true,
      eventId: null,
      eventTs: null,
    });

    // No event anchor at all -> still openable
    const noAnchorRec = makeRecord({
      sessionName: 'deck_cd_brain',
      mainSessionName: 'deck_cd_brain',
      sourceEventId: null,
      sourceEventTs: null,
    });
    expect(canOpenDeliverableSession(noAnchorRec)).toBe(true);
    expect(resolveDeliverableSessionTarget(noAnchorRec)).toEqual({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      isMainSessionRedirect: false,
      eventId: null,
      eventTs: null,
    });

    // Exact same-session event anchor is preserved
    const sameAnchorRec = makeRecord({
      sessionName: 'deck_cd_brain',
      mainSessionName: 'deck_cd_brain',
      sourceEventId: 'evt-main-1',
      sourceEventTs: 9999,
    });
    expect(resolveDeliverableSessionTarget(sameAnchorRec)).toEqual({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      isMainSessionRedirect: false,
      eventId: 'evt-main-1',
      eventTs: 9999,
    });

    // Missing serverId cannot open
    expect(canOpenDeliverableSession(makeRecord({ serverId: null }))).toBe(false);
    expect(resolveDeliverableSessionTarget(makeRecord({ serverId: null }))).toBeNull();

    // Null source sessionName with inferred mainSessionName & historical sourceEventTs MUST strip anchors
    const inferredRec = makeRecord({
      sessionName: null,
      mainSessionName: 'deck_cd_brain',
      sourceEventId: null,
      sourceEventTs: 12345,
    });
    expect(resolveDeliverableSessionTarget(inferredRec)).toEqual({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      isMainSessionRedirect: false,
      eventId: null,
      eventTs: null,
    });
  });

  it('renders openSession (not jumpToSource) for inferred mainSessionName with historical timestamp and null sessionName', () => {
    const inferredRec = makeRecord({
      sessionName: null,
      mainSessionName: 'deck_cd_brain',
      mainSessionLabel: 'CodeDeck',
      sourceEventId: null,
      sourceEventTs: 12345,
    });
    const { getByTestId } = renderBar([inferredRec]);
    expect(getByTestId('deliverable-open-session-btn').textContent).toBe('deliverables.openSession');
  });

  it('displays owning main session badge and openSession button for sub-session deliverables without leaking raw sub id as sole label', () => {
    const rec = makeRecord();
    const { getByTestId, onJumpToSource } = renderBar([rec]);

    const badge = getByTestId('deliverable-owner-badge');
    expect(badge.textContent).toContain('CodeDeck');
    expect(badge.textContent).not.toContain('deck_sub_sup_auto_1234');
    expect(badge.getAttribute('title')).toContain('deck_cd_brain');
    expect(badge.getAttribute('title')).toContain('deck_sub_sup_auto_1234');

    const btn = getByTestId('deliverable-open-session-btn');
    expect(btn.textContent).toBe('deliverables.openSession');
    fireEvent.click(btn);
    expect(onJumpToSource).toHaveBeenCalledWith(rec);
  });

  it('renders openSession button when sourceEventId and sourceEventTs are null and degrades cleanly for legacy server responses', () => {
    const legacyNoAnchor = makeRecord({
      sessionName: 'deck_legacy_brain',
      mainSessionName: undefined,
      mainSessionLabel: undefined,
      projectName: null,
      sourceEventId: null,
      sourceEventTs: null,
    });
    const { getByTestId } = renderBar([legacyNoAnchor]);
    expect(getByTestId('deliverable-owner-badge').textContent).toContain('deck_legacy_brain');
    expect(getByTestId('deliverable-open-session-btn').textContent).toBe('deliverables.openSession');
  });

  it('keeps deliverables session keys localized across all 7 locales', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const localesDir = path.resolve(__dirname, '../src/i18n/locales');
    for (const locale of locales) {
      const json = JSON.parse(readFileSync(path.join(localesDir, `${locale}.json`), 'utf8')) as {
        deliverables?: Record<string, string>;
      };
      expect(typeof json.deliverables?.openSession, `${locale} openSession`).toBe('string');
      expect(typeof json.deliverables?.openSessionTitle, `${locale} openSessionTitle`).toBe('string');
      expect(typeof json.deliverables?.ownerMainSession, `${locale} ownerMainSession`).toBe('string');
    }
  });
});
