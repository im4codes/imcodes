import { createPortal } from 'preact/compat';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  DELIVERABLE_FILTER_CATEGORY_LIST,
  DELIVERABLE_ITEM_KINDS,
  DELIVERABLE_SCOPES,
  isSafeDeliverableUrl,
  type DeliverableCategoryCounts,
  type DeliverableFilterCategory,
  type DeliverableItem,
  type DeliverableRecord,
  type DeliverableScope,
  type UpdateDeliverableInput,
} from '@shared/deliverables.js';
import {
  canJumpToDeliverableSource,
  canOpenDeliverableSession,
  formatDeliverableCountSup,
  resolveDeliverableSessionTarget,
  subscribeDeliverablesChanged,
} from '../deliverable-navigation.js';
import { getDeliverable } from '../api/deliverables.js';
import { formatByteSize } from '../util/byte-size.js';
import { copyToClipboard } from '../util/clipboard.js';
import { getActiveCssZoom, getDomRectToLayoutScale, UI_SCALE_EVENT } from '../ui-scale.js';
import {
  formatDeliverableItemQuote,
  formatDeliverableQuote,
  isDeliverableItemQuotable,
  isDeliverableQuotable,
} from '../util/deliverable-quote.js';
import { DeliverableItemGlyph } from './DeliverableInlineCapsules.js';

export interface DeliverableServerInfo {
  id: string;
  name?: string;
  online?: boolean;
}

export interface DeliverablesBarProps {
  expanded: boolean;
  onExpandedChange: (next: boolean) => void;
  items: readonly DeliverableRecord[];
  total: number;
  page: number;
  totalPages: number;
  counts: {
    total: number;
    pinned: number;
    currentSession: number;
    byCategory?: DeliverableCategoryCounts;
  };
  scope: DeliverableScope;
  category: DeliverableFilterCategory;
  pinnedOnly: boolean;
  query: string;
  loading: boolean;
  mutating: boolean;
  error: string | null;
  actionNotice?: string | null;
  currentServerId?: string | null;
  currentProjectDir?: string | null;
  currentSessionName?: string | null;
  servers?: readonly DeliverableServerInfo[];
  focusDeliverableId?: string | null;
  onClearFocus?: () => void;
  onScopeChange: (scope: DeliverableScope) => void;
  onCategoryChange: (category: DeliverableFilterCategory) => void;
  onPinnedOnlyChange: (pinnedOnly: boolean) => void;
  onQueryChange: (query: string) => void;
  onPageChange: (page: number) => void;
  onOpenItem: (item: DeliverableItem, deliverable: DeliverableRecord, mode: 'preview' | 'reveal' | 'download') => void;
  onJumpToSource: (deliverable: DeliverableRecord) => void;
  onQuote?: (text: string) => void;
  onUpdate: (id: string, patch: UpdateDeliverableInput) => Promise<DeliverableRecord | null>;
  onTogglePin: (deliverable: DeliverableRecord) => void | Promise<DeliverableRecord | null>;
  onDelete: (id: string) => Promise<boolean>;
  onRefresh: () => void;
  onDismissError: () => void;
  onDismissNotice?: () => void;
}

const PREVIEW_CHIP_LIMIT = 4;
const DELIVERABLES_PANEL_COMPACT_MAX_H_PX = 280;
const DESKTOP_PORTAL_MEDIA_QUERY = '(max-width: 640px)';
const DESKTOP_PORTAL_SIDE_GUTTER_PX = 8;
const DESKTOP_PORTAL_TOP_GAP_PX = 4;
const DESKTOP_PORTAL_BOTTOM_GUTTER_PX = 12;
const DESKTOP_PANEL_MAX_WIDTH_PX = 720;

interface AnchorCardSnapshot {
  id: string;
  offsetFromTop: number;
}

interface ScrollSnapshot {
  activeScrollTop: number;
  wasCompact: boolean;
  anchorCard: AnchorCardSnapshot | null;
}

interface PanelInteractionSnapshot extends ScrollSnapshot {
  focusPath: number[] | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectionDirection: 'forward' | 'backward' | 'none' | null;
}

function getElementPathFromRoot(root: HTMLElement, target: Element): number[] | null {
  const path: number[] = [];
  let cur: Element | null = target;
  while (cur && cur !== root) {
    const parent: HTMLElement | null = cur.parentElement;
    if (!parent) return null;
    const idx = Array.prototype.indexOf.call(parent.children, cur);
    if (idx < 0) return null;
    path.push(idx);
    cur = parent;
  }
  return cur === root ? path.reverse() : null;
}

function resolveElementPath(root: HTMLElement, path: readonly number[]): HTMLElement | null {
  let cur: Element = root;
  for (const idx of path) {
    const next = cur.children.item(idx);
    if (!next) return null;
    cur = next;
  }
  return cur instanceof HTMLElement ? cur : null;
}

function getPanelScrollContainers(panel: HTMLElement): {
  listEl: HTMLElement | null;
  scrollBodyEl: HTMLElement | null;
} {
  return {
    listEl: panel.querySelector('.deliverables-list') as HTMLElement | null,
    scrollBodyEl: panel.querySelector('.deliverables-scroll-body') as HTMLElement | null,
  };
}

function captureAnchorCard(panel: HTMLElement, scrollEl: HTMLElement): AnchorCardSnapshot | null {
  const containerRect = scrollEl.getBoundingClientRect();
  if (containerRect.height <= 0) return null;
  const rectToLayout = getDomRectToLayoutScale(panel, [scrollEl]);
  const cards = scrollEl.querySelectorAll('[data-deliverable-id]');
  for (const card of cards) {
    const id = card.getAttribute('data-deliverable-id');
    if (!id) continue;
    const rect = card.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if ((rect.bottom - containerRect.top) / rectToLayout > 1) {
      return { id, offsetFromTop: (rect.top - containerRect.top) / rectToLayout };
    }
  }
  return null;
}

function captureScrollSnapshot(panel: HTMLElement, wasCompact: boolean): ScrollSnapshot {
  const { listEl, scrollBodyEl } = getPanelScrollContainers(panel);
  const activeEl = wasCompact ? scrollBodyEl : listEl;
  const activeScrollTop = activeEl ? activeEl.scrollTop : 0;
  const anchorCard = activeEl && activeScrollTop > 0 ? captureAnchorCard(panel, activeEl) : null;
  return { activeScrollTop, wasCompact, anchorCard };
}

function restoreScrollSnapshot(
  panel: HTMLElement,
  snapshot: ScrollSnapshot,
  nowCompact: boolean,
): void {
  const { listEl, scrollBodyEl } = getPanelScrollContainers(panel);
  const targetEl = nowCompact ? scrollBodyEl : listEl;
  const otherEl = nowCompact ? listEl : scrollBodyEl;
  if (otherEl && otherEl.scrollTop !== 0) {
    otherEl.scrollTop = 0;
  }
  if (!targetEl) return;
  const maxScroll = Math.max(0, targetEl.scrollHeight - targetEl.clientHeight);
  if (snapshot.activeScrollTop <= 0 && !snapshot.anchorCard) {
    targetEl.scrollTop = 0;
    return;
  }
  if (snapshot.anchorCard && maxScroll > 0) {
    const card = Array.from(targetEl.querySelectorAll('[data-deliverable-id]'))
      .find((el) => el.getAttribute('data-deliverable-id') === snapshot.anchorCard!.id);
    if (card) {
      const containerRect = targetEl.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      if (containerRect.height > 0 && cardRect.height > 0) {
        const rectToLayout = getDomRectToLayoutScale(panel, [targetEl]);
        const currentOffsetLayout = (cardRect.top - containerRect.top) / rectToLayout;
        const deltaLayout = currentOffsetLayout - snapshot.anchorCard.offsetFromTop;
        const targetTop = Math.round(targetEl.scrollTop + deltaLayout);
        targetEl.scrollTop = Math.max(0, Math.min(maxScroll, targetTop));
        return;
      }
    }
  }
  targetEl.scrollTop = Math.max(0, Math.min(maxScroll, snapshot.activeScrollTop));
}

function capturePanelInteractionSnapshot(panel: HTMLElement): PanelInteractionSnapshot {
  const wasCompact = panel.classList.contains('is-compact');
  const scrollSnapshot = captureScrollSnapshot(panel, wasCompact);
  const active = panel.ownerDocument?.activeElement;
  let focusPath: number[] | null = null;
  let selectionStart: number | null = null;
  let selectionEnd: number | null = null;
  let selectionDirection: 'forward' | 'backward' | 'none' | null = null;
  if (active instanceof Element && panel.contains(active)) {
    focusPath = getElementPathFromRoot(panel, active);
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
      try {
        selectionStart = active.selectionStart;
        selectionEnd = active.selectionEnd;
        selectionDirection = active.selectionDirection;
      } catch {
        // Ignore input types that do not support selection ranges (e.g. number).
      }
    }
  }
  return {
    ...scrollSnapshot,
    focusPath,
    selectionStart,
    selectionEnd,
    selectionDirection,
  };
}

function restorePanelInteractionSnapshot(
  panel: HTMLElement,
  snapshot: PanelInteractionSnapshot,
): void {
  const nowCompact = panel.classList.contains('is-compact');
  restoreScrollSnapshot(panel, snapshot, nowCompact);
  if (snapshot.focusPath) {
    const focusEl = resolveElementPath(panel, snapshot.focusPath);
    if (focusEl) {
      try {
        focusEl.focus({ preventScroll: true });
      } catch {
        focusEl.focus();
      }
      if (
        (focusEl instanceof HTMLInputElement || focusEl instanceof HTMLTextAreaElement)
        && snapshot.selectionStart !== null
        && snapshot.selectionEnd !== null
      ) {
        try {
          focusEl.setSelectionRange(
            snapshot.selectionStart,
            snapshot.selectionEnd,
            snapshot.selectionDirection ?? undefined,
          );
        } catch {
          // Ignore input types that reject setSelectionRange.
        }
      }
    }
  }
}

function readIsMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(DESKTOP_PORTAL_MEDIA_QUERY).matches;
  }
  return window.innerWidth <= 640;
}

const FOREGROUND_OVERLAY_SELECTOR = [
  '.floating-panel',
  '[data-testid="deliverable-file-browser-window"]',
  '.deliverable-file-browser-window',
  '.mobile-deliverable-fb-overlay',
  '.minimized-doc-dock',
  '[data-testid="minimized-doc-dock"]',
  '.fb-lightbox',
  '.image-lightbox',
  '.modal-backdrop',
  '[role="dialog"]:not([data-testid="deliverables-panel"])',
  '[aria-modal="true"]',
].join(', ');

const BLOCKING_ESCAPE_OVERLAY_SELECTOR = [
  '.floating-panel:not(.is-minimized)',
  '[data-testid="deliverable-file-browser-window"]',
  '.deliverable-file-browser-window',
  '.mobile-deliverable-fb-overlay',
  '.fb-lightbox',
  '.image-lightbox',
  '.modal-backdrop',
  '[role="dialog"]:not([data-testid="deliverables-panel"])',
  '[aria-modal="true"]',
].join(', ');

function isOwnHostOverlay(el: Element, barEl: HTMLElement | null, panelEl: HTMLElement | null): boolean {
  if (barEl && el.contains(barEl)) return true;
  if (panelEl && el.contains(panelEl)) return true;
  return false;
}

function isInsideSelectorInEvent(
  event: Event,
  selector: string,
  opts?: { excludeMinimizedPanel?: boolean; barEl?: HTMLElement | null; panelEl?: HTMLElement | null },
): boolean {
  const matches = (el: Element): boolean => {
    if (!el.matches(selector)) return false;
    if (opts?.excludeMinimizedPanel && el.closest('.floating-panel.is-minimized')) return false;
    if (isOwnHostOverlay(el, opts?.barEl ?? null, opts?.panelEl ?? null)) return false;
    return true;
  };
  const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
  if (path) {
    for (const node of path) {
      if (node instanceof Element && matches(node)) return true;
    }
  }
  let cur: Element | null = event.target instanceof Element ? event.target : null;
  while (cur) {
    if (matches(cur)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function hasBlockingEscapeOverlay(
  event: KeyboardEvent,
  barEl: HTMLElement | null,
  panelEl: HTMLElement | null,
): boolean {
  if (isInsideSelectorInEvent(event, BLOCKING_ESCAPE_OVERLAY_SELECTOR, {
    excludeMinimizedPanel: true,
    barEl,
    panelEl,
  })) {
    return true;
  }
  return Array.from(document.querySelectorAll(BLOCKING_ESCAPE_OVERLAY_SELECTOR)).some(
    (el) => !el.closest('.floating-panel.is-minimized') && !isOwnHostOverlay(el, barEl, panelEl),
  );
}

export function DeliverablesBar({
  expanded,
  onExpandedChange,
  items,
  total,
  page,
  totalPages,
  counts,
  scope,
  category,
  pinnedOnly,
  query,
  loading,
  mutating,
  error,
  actionNotice,
  currentServerId,
  currentProjectDir,
  currentSessionName,
  servers = [],
  focusDeliverableId,
  onClearFocus,
  onScopeChange,
  onCategoryChange,
  onPinnedOnlyChange,
  onQueryChange,
  onPageChange,
  onOpenItem,
  onJumpToSource,
  onQuote,
  onUpdate,
  onTogglePin,
  onDelete,
  onRefresh,
  onDismissError,
  onDismissNotice,
}: DeliverablesBarProps) {
  const { t, i18n } = useTranslation();
  const barRef = useRef<HTMLElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [expandedBundles, setExpandedBundles] = useState<ReadonlySet<string>>(() => new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editSummary, setEditSummary] = useState('');
  const [editTags, setEditTags] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [pageJumpInput, setPageJumpInput] = useState(String(page));
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [focusedRecord, setFocusedRecord] = useState<DeliverableRecord | null>(null);
  const [focusLoading, setFocusLoading] = useState(false);
  const [focusNotFound, setFocusNotFound] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() => readIsMobileViewport());
  const [insideSubcardWindow, setInsideSubcardWindow] = useState<boolean>(false);
  const isMobileViewportRef = useRef<boolean>(isMobileViewport);
  const pendingRestoreRef = useRef<PanelInteractionSnapshot | null>(null);
  const focusSeqRef = useRef(0);

  useLayoutEffect(() => {
    if (!expanded) pendingRestoreRef.current = null;
  }, [expanded]);

  useLayoutEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const syncViewport = () => {
      const next = readIsMobileViewport();
      if (next !== isMobileViewportRef.current) {
        // Capture scroll, visible item anchor, focus, and input selection BEFORE
        // the desktop-portal <-> mobile-inline host swap unmounts the old panel DOM.
        if (panelRef.current && !pendingRestoreRef.current) {
          pendingRestoreRef.current = capturePanelInteractionSnapshot(panelRef.current);
        }
        isMobileViewportRef.current = next;
        setIsMobileViewport(next);
      }
    };
    syncViewport();
    const mql = typeof window.matchMedia === 'function'
      ? window.matchMedia(DESKTOP_PORTAL_MEDIA_QUERY)
      : null;
    if (mql) {
      if (typeof mql.addEventListener === 'function') mql.addEventListener('change', syncViewport);
      else if (typeof mql.addListener === 'function') mql.addListener(syncViewport);
    }
    window.addEventListener('resize', syncViewport);
    window.addEventListener(UI_SCALE_EVENT, syncViewport);
    return () => {
      if (mql) {
        if (typeof mql.removeEventListener === 'function') mql.removeEventListener('change', syncViewport);
        else if (typeof mql.removeListener === 'function') mql.removeListener(syncViewport);
      }
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener(UI_SCALE_EVENT, syncViewport);
    };
  }, []);

  useLayoutEffect(() => {
    const inside = Boolean(barRef.current?.closest('.subcard-preview, .subsession-window'));
    setInsideSubcardWindow((prev) => (prev === inside ? prev : inside));
  }, [expanded]);

  const effectiveInsideSubcard = barRef.current
    ? Boolean(barRef.current.closest('.subcard-preview, .subsession-window'))
    : insideSubcardWindow;
  const useDesktopPortal = expanded
    && !isMobileViewport
    && !effectiveInsideSubcard
    && typeof document !== 'undefined'
    && Boolean(document.body);

  useEffect(() => {
    setPageJumpInput(String(page));
  }, [page]);

  const focusedInCurrentPage = focusDeliverableId
    ? items.find((rec) => rec.id === focusDeliverableId) ?? null
    : null;

  useEffect(() => {
    if (!focusDeliverableId || !expanded) {
      focusSeqRef.current += 1;
      setFocusedRecord(null);
      setFocusLoading(false);
      setFocusNotFound(false);
      return;
    }
    setExpandedBundles((prev) => {
      if (prev.has(focusDeliverableId)) return prev;
      const next = new Set(prev);
      next.add(focusDeliverableId);
      return next;
    });
    if (focusedInCurrentPage) {
      focusSeqRef.current += 1;
      setFocusedRecord(null);
      setFocusLoading(false);
      setFocusNotFound(false);
      const cardEl = panelRef.current?.querySelector(`[data-deliverable-id="${focusDeliverableId}"]`);
      if (cardEl && typeof (cardEl as HTMLElement).scrollIntoView === 'function') {
        (cardEl as HTMLElement).scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    const seq = ++focusSeqRef.current;
    setFocusLoading(true);
    setFocusNotFound(false);
    void getDeliverable(focusDeliverableId)
      .then((rec) => {
        if (focusSeqRef.current !== seq) return;
        setFocusedRecord(rec);
        setFocusNotFound(false);
      })
      .catch(() => {
        if (focusSeqRef.current !== seq) return;
        setFocusedRecord(null);
        setFocusNotFound(true);
      })
      .finally(() => {
        if (focusSeqRef.current === seq) setFocusLoading(false);
      });
  }, [expanded, focusDeliverableId, focusedInCurrentPage]);

  useLayoutEffect(() => {
    if (!expanded) return undefined;
    const onClickOutside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
      const inBar = Boolean(
        barRef.current && (
          (target && barRef.current.contains(target))
          || (path && path.includes(barRef.current))
        ),
      );
      const inPanel = Boolean(
        panelRef.current && (
          (target && panelRef.current.contains(target))
          || (path && path.includes(panelRef.current))
        ),
      );
      if (!inBar && !inPanel && !isInsideSelectorInEvent(event, FOREGROUND_OVERLAY_SELECTOR, {
        barEl: barRef.current,
        panelEl: panelRef.current,
      })) {
        onExpandedChange(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (hasBlockingEscapeOverlay(event, barRef.current, panelRef.current)) return;
        if (editingId) setEditingId(null);
        else if (confirmDeleteId) setConfirmDeleteId(null);
        else onExpandedChange(false);
      }
    };
    document.addEventListener('click', onClickOutside);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('click', onClickOutside);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [confirmDeleteId, editingId, expanded, onExpandedChange]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!expanded || !panel) return undefined;

    const chatPane = barRef.current?.closest('.chat-main, .chat-view-wrap') as HTMLElement | null;
    const titlebar = barRef.current?.closest('.chat-titlebar') as HTMLElement | null;
    const clearLayoutStyles = () => {
      panel.style.removeProperty('top');
      panel.style.removeProperty('left');
      panel.style.removeProperty('right');
      panel.style.removeProperty('width');
      panel.style.removeProperty('--deliverables-panel-max-h');
      panel.classList.remove('is-compact');
    };

    const applyCompactClass = (nextCompact: boolean) => {
      const prevCompact = panel.classList.contains('is-compact');
      const compactSwapSnapshot = prevCompact !== nextCompact && !pendingRestoreRef.current
        ? captureScrollSnapshot(panel, prevCompact)
        : null;
      panel.classList.toggle('is-compact', nextCompact);
      if (compactSwapSnapshot) {
        restoreScrollSnapshot(panel, compactSwapSnapshot, nextCompact);
      }
    };

    const updateLayout = () => {
      const cssZoom = getActiveCssZoom(panel.ownerDocument);
      const vv = typeof window !== 'undefined' ? window.visualViewport : null;

      if (useDesktopPortal) {
        const chatPaneRect = chatPane?.getBoundingClientRect();
        const titlebarRect = titlebar?.getBoundingClientRect();
        const barRect = barRef.current?.getBoundingClientRect();
        const hasChatRect = Boolean(
          chatPaneRect && (chatPaneRect.width > 0 || chatPaneRect.height > 0 || chatPaneRect.bottom > 0),
        );
        const anchorRect = titlebarRect && (titlebarRect.height > 0 || titlebarRect.bottom > 0)
          ? titlebarRect
          : (barRect && (barRect.height > 0 || barRect.bottom > 0) ? barRect : null);
        // Skip in jsdom or hidden layouts where DOM geometry is zero.
        if (!hasChatRect && !anchorRect) {
          clearLayoutStyles();
          return;
        }
        const fallbackEls = [chatPane, titlebar].filter(Boolean) as HTMLElement[];
        const rectToLayout = getDomRectToLayoutScale(panel, fallbackEls.length > 0 ? fallbackEls : undefined);
        const viewportWidthVisual = vv
          ? vv.offsetLeft + vv.width
          : (typeof window !== 'undefined' ? window.innerWidth : 0);
        const viewportHeightVisual = vv
          ? vv.offsetTop + vv.height
          : (typeof window !== 'undefined' ? window.innerHeight : 0);
        const viewportWidthLayout = viewportWidthVisual / cssZoom;
        const vvBottomLayout = viewportHeightVisual / cssZoom;

        const panelTopLayout = anchorRect
          ? Math.max(8, Math.round(anchorRect.bottom / rectToLayout + DESKTOP_PORTAL_TOP_GAP_PX))
          : 8;
        const maxRightLayout = Math.max(
          DESKTOP_PORTAL_SIDE_GUTTER_PX,
          Math.floor(viewportWidthLayout - DESKTOP_PORTAL_SIDE_GUTTER_PX),
        );
        const rawLeftLayout = chatPaneRect && chatPaneRect.width > 0
          ? chatPaneRect.left / rectToLayout + DESKTOP_PORTAL_SIDE_GUTTER_PX
          : DESKTOP_PORTAL_SIDE_GUTTER_PX;
        const rawRightLayout = chatPaneRect && chatPaneRect.width > 0
          ? chatPaneRect.right / rectToLayout - DESKTOP_PORTAL_SIDE_GUTTER_PX
          : viewportWidthLayout - DESKTOP_PORTAL_SIDE_GUTTER_PX;
        const panelLeftLayout = Math.max(
          DESKTOP_PORTAL_SIDE_GUTTER_PX,
          Math.min(maxRightLayout, Math.round(rawLeftLayout)),
        );
        const panelRightLayout = Math.max(
          panelLeftLayout,
          Math.min(maxRightLayout, Math.round(rawRightLayout)),
        );
        const maxViewportWidthLayout = Math.max(
          0,
          Math.floor(viewportWidthLayout - DESKTOP_PORTAL_SIDE_GUTTER_PX * 2),
        );
        const panelWidthLayout = Math.max(
          0,
          Math.min(DESKTOP_PANEL_MAX_WIDTH_PX, maxViewportWidthLayout, panelRightLayout - panelLeftLayout),
        );

        panel.style.top = `${panelTopLayout}px`;
        panel.style.left = `${panelLeftLayout}px`;
        panel.style.right = 'auto';
        panel.style.width = `${panelWidthLayout}px`;

        const rawAvailableLayout = Math.floor(vvBottomLayout - panelTopLayout - DESKTOP_PORTAL_BOTTOM_GUTTER_PX);
        if (!Number.isFinite(rawAvailableLayout) || rawAvailableLayout <= 0) {
          panel.style.removeProperty('--deliverables-panel-max-h');
          applyCompactClass(false);
          return;
        }
        panel.style.setProperty('--deliverables-panel-max-h', `${rawAvailableLayout}px`);
        applyCompactClass(rawAvailableLayout <= DELIVERABLES_PANEL_COMPACT_MAX_H_PX);
        return;
      }

      const containerRect = chatPane?.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      // Skip in jsdom or hidden layouts where DOM geometry is zero.
      if (!containerRect || (containerRect.height === 0 && containerRect.bottom === 0)) {
        clearLayoutStyles();
        return;
      }
      const rectToLayout = getDomRectToLayoutScale(panel, chatPane ? [chatPane] : undefined);
      const panelTopLayout = panelRect.top / rectToLayout;
      const containerBottomLayout = containerRect.bottom / rectToLayout;
      const vvBottomVisual = vv
        ? vv.offsetTop + vv.height
        : (typeof window !== 'undefined' ? window.innerHeight : containerRect.bottom * (cssZoom / rectToLayout));
      const vvBottomLayout = vvBottomVisual / cssZoom;
      const availableBottomLayout = Math.min(containerBottomLayout, vvBottomLayout);
      const rawAvailableLayout = Math.floor(availableBottomLayout - panelTopLayout - 8);
      if (rawAvailableLayout <= 0) {
        panel.style.removeProperty('--deliverables-panel-max-h');
        applyCompactClass(false);
        return;
      }
      panel.style.setProperty('--deliverables-panel-max-h', `${rawAvailableLayout}px`);
      applyCompactClass(rawAvailableLayout <= DELIVERABLES_PANEL_COMPACT_MAX_H_PX);
    };

    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && panel.contains(target)) return;
      updateLayout();
    };

    updateLayout();
    const pendingSnapshot = pendingRestoreRef.current;
    if (pendingSnapshot) {
      pendingRestoreRef.current = null;
      restorePanelInteractionSnapshot(panel, pendingSnapshot);
    }
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(updateLayout);
      if (chatPane) ro.observe(chatPane);
      if (useDesktopPortal) {
        if (titlebar) ro.observe(titlebar);
        if (typeof document !== 'undefined' && document.documentElement) {
          ro.observe(document.documentElement);
        }
      }
    }
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', updateLayout);
      window.addEventListener(UI_SCALE_EVENT, updateLayout);
      if (useDesktopPortal) {
        window.addEventListener('scroll', onScroll, { capture: true, passive: true });
      }
    }
    vv?.addEventListener('resize', updateLayout);
    vv?.addEventListener('scroll', updateLayout);
    return () => {
      ro?.disconnect();
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', updateLayout);
        window.removeEventListener(UI_SCALE_EVENT, updateLayout);
        if (useDesktopPortal) {
          window.removeEventListener('scroll', onScroll, true);
        }
      }
      vv?.removeEventListener('resize', updateLayout);
      vv?.removeEventListener('scroll', updateLayout);
      clearLayoutStyles();
    };
  }, [expanded, useDesktopPortal]);

  useEffect(() => {
    if (!expanded || !focusDeliverableId) return undefined;
    return subscribeDeliverablesChanged((detail) => {
      if (detail.action === 'update' && detail.deliverable && detail.deliverable.id === focusDeliverableId) {
        setFocusedRecord((prev) => (prev?.id === focusDeliverableId ? detail.deliverable! : prev));
      } else if (detail.action === 'delete' && detail.id === focusDeliverableId) {
        setFocusedRecord((prev) => (prev?.id === focusDeliverableId ? null : prev));
        setFocusNotFound(true);
      }
    });
  }, [expanded, focusDeliverableId]);

  const badgeCount = currentSessionName ? counts.currentSession : counts.total;
  const supText = formatDeliverableCountSup(badgeCount);

  const serverOnlineMap = new Map<string, { name?: string; online?: boolean }>();
  for (const s of servers) serverOnlineMap.set(s.id, { name: s.name, online: s.online });
  const quoteCtx = {
    currentServerId,
    resolveServerName: (id: string) => serverOnlineMap.get(id)?.name,
  };

  const startEdit = (rec: DeliverableRecord) => {
    setConfirmDeleteId(null);
    setEditingId(rec.id);
    setEditTitle(rec.title);
    setEditSummary(rec.summary);
    setEditTags(rec.tags.join(', '));
  };

  const saveEdit = async (rec: DeliverableRecord) => {
    const trimmedTitle = editTitle.trim();
    if (!trimmedTitle) return;
    const tags = editTags
      .split(/[,，]/)
      .map((tag) => tag.trim())
      .filter(Boolean);
    const updated = await onUpdate(rec.id, {
      title: trimmedTitle,
      summary: editSummary.trim(),
      tags,
    });
    if (updated) {
      setFocusedRecord((prev) => (prev?.id === updated.id ? updated : prev));
      setEditingId(null);
    }
  };

  const copyPaths = (rec: DeliverableRecord) => {
    const lines = rec.items
      .map((it) => it.targetPath ?? it.targetUrl ?? it.cloudDocId ?? it.name)
      .filter(Boolean);
    if (lines.length === 0) return;
    copyToClipboard(lines.join('\n'), () => {
      setCopiedId(rec.id);
      window.setTimeout(() => setCopiedId((prev) => (prev === rec.id ? null : prev)), 1500);
    });
  };

  const toggleBundle = (id: string) => {
    setExpandedBundles((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submitPageJump = () => {
    const parsed = Number(pageJumpInput);
    if (Number.isFinite(parsed) && parsed >= 1) {
      onPageChange(Math.min(Math.max(1, Math.floor(parsed)), Math.max(1, totalPages)));
    } else {
      setPageJumpInput(String(page));
    }
  };

  const scopeOptions: Array<{ id: DeliverableScope; label: string; disabled: boolean }> = [
    { id: DELIVERABLE_SCOPES.SESSION, label: t('deliverables.scope_session'), disabled: !currentSessionName },
    { id: DELIVERABLE_SCOPES.PROJECT, label: t('deliverables.scope_project'), disabled: !currentProjectDir },
    { id: DELIVERABLE_SCOPES.SERVER, label: t('deliverables.scope_server'), disabled: !currentServerId },
    { id: DELIVERABLE_SCOPES.ALL, label: t('deliverables.scope_all'), disabled: false },
  ];

  const filtersActive = query.trim().length > 0 || category !== 'all' || pinnedOnly;

  const renderCard = (rec: DeliverableRecord, isFocusedSection = false) => {
    const isBundle = rec.items.length > 1;
    const bundleExpanded = expandedBundles.has(rec.id);
    const primaryItem = rec.items[0];
    const isPrimaryLocal = primaryItem?.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE
      || primaryItem?.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR;
    // Local items use their own persisted serverId exclusively; never fall back
    // to the parent deliverable's serverId when a sub-item's machine was deleted.
    const itemServerId = isPrimaryLocal ? (primaryItem?.serverId ?? null) : (rec.serverId ?? null);
    const missingServer = isPrimaryLocal && !itemServerId;
    const serverInfo = itemServerId ? serverOnlineMap.get(itemServerId) : undefined;
    const isOffline = Boolean(serverInfo && serverInfo.online === false);
    const isEditing = editingId === rec.id;
    const confirmingDelete = confirmDeleteId === rec.id;
    const isFocused = isFocusedSection || focusDeliverableId === rec.id;
    const previewChips = isBundle ? rec.items.slice(0, PREVIEW_CHIP_LIMIT) : [];
    const canJump = canJumpToDeliverableSource(rec);
    const canOpenSession = canOpenDeliverableSession(rec);
    const sessionTarget = resolveDeliverableSessionTarget(rec);
    const showExactEventJump = canJump && Boolean(sessionTarget && (sessionTarget.eventId || sessionTarget.eventTs !== null));
    const ownerMainName = rec.mainSessionName?.trim() || null;
    const origSessionName = rec.sessionName?.trim() || null;
    const ownerLabel = rec.mainSessionLabel?.trim()
      || rec.projectName?.trim()
      || ownerMainName
      || origSessionName
      || null;
    const isFromSubSession = Boolean(ownerMainName && origSessionName && ownerMainName !== origSessionName);
    const ownerTooltip = isFromSubSession
      ? `${ownerMainName} ← ${origSessionName}`
      : (ownerMainName || origSessionName || undefined);
    const cardQuotable = isDeliverableQuotable(rec);
    const displayServerName = (isPrimaryLocal ? primaryItem?.serverName : rec.serverName)
      || serverInfo?.name
      || (itemServerId && itemServerId !== currentServerId ? itemServerId : null);

    return (
      <article
        key={isFocusedSection ? `focused:${rec.id}` : rec.id}
        class={`deliverables-card${rec.pinned ? ' is-pinned' : ''}${isFocused ? ' is-focused' : ''}`}
        data-testid={isFocusedSection ? 'deliverables-focused-card' : 'deliverables-card'}
        data-deliverable-id={rec.id}
      >
        {isEditing ? (
          <form
            class="deliverables-edit-form"
            onSubmit={(e) => {
              e.preventDefault();
              void saveEdit(rec);
            }}
          >
            <input
              type="text"
              value={editTitle}
              onInput={(e) => setEditTitle((e.currentTarget as HTMLInputElement).value)}
              placeholder={t('deliverables.editTitlePlaceholder')}
              aria-label={t('deliverables.editTitlePlaceholder')}
            />
            <textarea
              rows={2}
              value={editSummary}
              onInput={(e) => setEditSummary((e.currentTarget as HTMLTextAreaElement).value)}
              placeholder={t('deliverables.editSummaryPlaceholder')}
              aria-label={t('deliverables.editSummaryPlaceholder')}
            />
            <input
              type="text"
              value={editTags}
              onInput={(e) => setEditTags((e.currentTarget as HTMLInputElement).value)}
              placeholder={t('deliverables.editTagsPlaceholder')}
              aria-label={t('deliverables.editTagsPlaceholder')}
            />
            <div class="deliverables-edit-actions">
              <button type="submit" disabled={mutating || !editTitle.trim()}>
                {t('common.save')}
              </button>
              <button type="button" onClick={() => setEditingId(null)}>
                {t('common.cancel')}
              </button>
            </div>
          </form>
        ) : (
          <>
            <div class="deliverables-card-head">
              <button
                type="button"
                class="deliverables-card-title-btn"
                disabled={
                  (!isBundle && missingServer)
                  || (!isBundle && primaryItem?.kind === DELIVERABLE_ITEM_KINDS.URL && !isSafeDeliverableUrl(primaryItem.targetUrl ?? ''))
                }
                title={(!isBundle && missingServer) ? t('deliverables.serverMissing') : undefined}
                onClick={() => {
                  if (!isBundle && missingServer) return;
                  if (!isBundle && primaryItem) onOpenItem(primaryItem, rec, 'preview');
                  else toggleBundle(rec.id);
                }}
              >
                <span class="deliverables-card-glyph" aria-hidden="true">
                  {rec.pinned ? '⭐' : (primaryItem ? <DeliverableItemGlyph item={primaryItem} /> : '📦')}
                </span>
                <span class="deliverables-card-title">{rec.title}</span>
              </button>
              <div class="deliverables-card-badges">
                {isBundle && (
                  <span class="deliverable-count-badge">
                    {t('deliverables.fileCount', { count: rec.items.length })}
                  </span>
                )}
                {scope === DELIVERABLE_SCOPES.ALL && displayServerName && (
                  <span class="deliverables-server-badge">{displayServerName}</span>
                )}
                {missingServer && (
                  <span class="deliverables-offline-badge">{t('deliverables.serverUnavailable')}</span>
                )}
                {!missingServer && isOffline && (
                  <span class="deliverables-offline-badge">{t('deliverables.offline')}</span>
                )}
              </div>
            </div>

            {rec.summary && <p class="deliverables-card-summary">{rec.summary}</p>}

            {rec.tags.length > 0 && (
              <div class="deliverable-tags">
                {rec.tags.map((tag) => (
                  <span key={tag} class="deliverable-tag">#{tag}</span>
                ))}
              </div>
            )}

            {isBundle && !bundleExpanded && (
              <div class="deliverables-chips-row">
                {previewChips.map((chip) => {
                  const chipIsLocal = chip.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE
                    || chip.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR;
                  const chipMissingServer = chipIsLocal && !chip.serverId;
                  const urlSafe = chip.kind !== DELIVERABLE_ITEM_KINDS.URL
                    || isSafeDeliverableUrl(chip.targetUrl ?? '');
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      class="deliverables-item-chip"
                      disabled={!urlSafe || chipMissingServer}
                      title={chipMissingServer
                        ? t('deliverables.serverMissing')
                        : (chip.note || chip.targetPath || chip.targetUrl || chip.name)}
                      onClick={() => {
                        if (!urlSafe || chipMissingServer) return;
                        onOpenItem(chip, rec, 'preview');
                      }}
                    >
                      <DeliverableItemGlyph item={chip} />
                      <span>{chip.name}</span>
                    </button>
                  );
                })}
                <button
                  type="button"
                  class="deliverables-expand-btn"
                  onClick={() => toggleBundle(rec.id)}
                >
                  {rec.items.length > PREVIEW_CHIP_LIMIT
                    ? t('deliverables.expandAll', { count: rec.items.length })
                    : t('deliverables.expandDetails')}
                </button>
              </div>
            )}

            {isBundle && bundleExpanded && (
              <div class="deliverables-bundle-body">
                <ul class="deliverable-expanded-items">
                  {rec.items.map((item) => {
                    const isUrl = item.kind === DELIVERABLE_ITEM_KINDS.URL;
                    const urlSafe = !isUrl || Boolean(item.targetUrl && isSafeDeliverableUrl(item.targetUrl));
                    const isLocal = item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE
                      || item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR;
                    const itemMissingServer = isLocal && !item.serverId;
                    const itemQuotable = isDeliverableItemQuotable(item);
                    const showLocalBtns = isLocal && !itemMissingServer;
                    return (
                      <li key={item.id} class="deliverable-expanded-item">
                        <button
                          type="button"
                          class="deliverable-item-open"
                          disabled={!urlSafe || itemMissingServer}
                          title={itemMissingServer
                            ? t('deliverables.serverMissing')
                            : (item.targetPath ?? item.targetUrl ?? item.cloudDocId ?? item.name)}
                          onClick={() => {
                            if (!urlSafe || itemMissingServer) return;
                            onOpenItem(item, rec, 'preview');
                          }}
                        >
                          <span class="deliverable-item-icon"><DeliverableItemGlyph item={item} /></span>
                          <span class="deliverable-item-text">
                            <span class="deliverable-item-name">{item.name}</span>
                            {item.note && <span class="deliverable-item-note">{item.note}</span>}
                            {itemMissingServer && <span class="deliverable-item-note">{t('deliverables.serverMissing')}</span>}
                          </span>
                          {typeof item.sizeBytes === 'number' && (
                            <span class="deliverable-item-size">{formatByteSize(item.sizeBytes)}</span>
                          )}
                        </button>
                        {(showLocalBtns || Boolean(onQuote)) && (
                          <div class="deliverable-item-btns">
                            {onQuote && (
                              <button
                                type="button"
                                class="deliverable-mini-btn"
                                data-testid="deliverable-item-quote-btn"
                                disabled={!itemQuotable}
                                title={t('deliverables.quoteItem')}
                                aria-label={t('deliverables.quoteItem')}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (!itemQuotable) return;
                                  const text = formatDeliverableItemQuote(item, rec, quoteCtx);
                                  if (!text) return;
                                  onQuote(text);
                                  onExpandedChange(false);
                                }}
                              >💬</button>
                            )}
                            {showLocalBtns && item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE && (
                              <button
                                type="button"
                                class="deliverable-mini-btn"
                                title={t('deliverables.download')}
                                aria-label={t('deliverables.download')}
                                onClick={() => onOpenItem(item, rec, 'download')}
                              >⬇</button>
                            )}
                            {showLocalBtns && (
                              <button
                                type="button"
                                class="deliverable-mini-btn"
                                title={t('deliverables.revealInFolder')}
                                aria-label={t('deliverables.revealInFolder')}
                                onClick={() => onOpenItem(item, rec, 'reveal')}
                              >📂</button>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
                <button
                  type="button"
                  class="deliverables-expand-btn"
                  onClick={() => toggleBundle(rec.id)}
                >
                  {t('deliverables.collapse')} ▴
                </button>
              </div>
            )}

            <div class="deliverables-card-meta">
              {ownerLabel && (
                <span
                  class="deliverables-owner-badge"
                  data-testid="deliverable-owner-badge"
                  title={ownerTooltip}
                >
                  {t('deliverables.ownerMainSession', { session: ownerLabel })}
                </span>
              )}
              <span>
                {!isBundle && typeof primaryItem?.sizeBytes === 'number'
                  ? `${formatByteSize(primaryItem.sizeBytes)} · `
                  : ''}
                {new Date(rec.updatedAt).toLocaleString(i18n.resolvedLanguage || i18n.language)}
              </span>
            </div>

            <div class="deliverables-card-actions">
              {onQuote && (
                <button
                  type="button"
                  class="deliverable-action-btn"
                  data-testid="deliverable-quote-btn"
                  disabled={!cardQuotable}
                  title={t('deliverables.quoteDeliverable')}
                  onClick={() => {
                    if (!cardQuotable) return;
                    const text = formatDeliverableQuote(rec, quoteCtx);
                    if (!text) return;
                    onQuote(text);
                    onExpandedChange(false);
                  }}
                >
                  💬 {t('common.quote')}
                </button>
              )}
              {canOpenSession && (
                <button
                  type="button"
                  class="deliverable-action-btn"
                  data-testid="deliverable-open-session-btn"
                  title={t('deliverables.openSessionTitle', { session: ownerLabel || sessionTarget?.sessionName || '' })}
                  onClick={() => {
                    onExpandedChange(false);
                    onJumpToSource(rec);
                  }}
                >
                  {showExactEventJump ? t('deliverables.jumpToSource') : t('deliverables.openSession')}
                </button>
              )}
              <button
                type="button"
                class="deliverable-action-btn"
                disabled={mutating}
                onClick={() => {
                  void Promise.resolve(onTogglePin(rec)).then((updated) => {
                    if (updated) {
                      setFocusedRecord((prev) => (prev?.id === updated.id ? updated : prev));
                    }
                  });
                }}
              >
                {rec.pinned ? `★ ${t('deliverables.unpin')}` : `☆ ${t('deliverables.pin')}`}
              </button>
              <button
                type="button"
                class="deliverable-action-btn"
                disabled={mutating}
                onClick={() => startEdit(rec)}
              >
                ✏️ {t('deliverables.edit')}
              </button>
              {!isBundle && primaryItem?.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE && !missingServer && (
                <button
                  type="button"
                  class="deliverable-action-btn"
                  title={t('deliverables.download')}
                  onClick={() => onOpenItem(primaryItem, rec, 'download')}
                >
                  ⬇ {t('deliverables.download')}
                </button>
              )}
              {!isBundle && primaryItem && isPrimaryLocal && !missingServer && (
                <button
                  type="button"
                  class="deliverable-action-btn"
                  title={t('deliverables.revealInFolder')}
                  onClick={() => onOpenItem(primaryItem, rec, 'reveal')}
                >
                  📂 {t('deliverables.revealInFolder')}
                </button>
              )}
              <button
                type="button"
                class="deliverable-action-btn"
                onClick={() => copyPaths(rec)}
              >
                {copiedId === rec.id ? `✓ ${t('common.copied')}` : `📋 ${t('deliverables.copyPath')}`}
              </button>
              {confirmingDelete ? (
                <span class="deliverables-delete-confirm">
                  <span>{t('deliverables.deleteRecordOnlyHint')}</span>
                  <button
                    type="button"
                    class="deliverable-action-btn is-danger"
                    disabled={mutating}
                    onClick={() => {
                      void onDelete(rec.id).then((ok) => {
                        if (ok) {
                          setConfirmDeleteId(null);
                          if (focusedRecord?.id === rec.id) setFocusedRecord(null);
                        }
                      });
                    }}
                  >
                    {t('common.confirm')}
                  </button>
                  <button
                    type="button"
                    class="deliverable-action-btn"
                    onClick={() => setConfirmDeleteId(null)}
                  >
                    {t('common.cancel')}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  class="deliverable-action-btn is-danger"
                  disabled={mutating}
                  title={t('deliverables.deleteRecordOnlyHint')}
                  onClick={() => setConfirmDeleteId(rec.id)}
                >
                  🗑 {t('deliverables.deleteRecord')}
                </button>
              )}
            </div>
          </>
        )}
      </article>
    );
  };

  const panelNode = expanded ? (
    <div
      ref={panelRef}
      class={`deliverables-panel${useDesktopPortal ? ' is-desktop-portal' : ''}`}
      data-testid="deliverables-panel"
      role="dialog"
      aria-label={t('deliverables.title')}
      onClick={(e) => e.stopPropagation()}
    >
      <div class="deliverables-panel-head">
            <strong>{t('deliverables.title')}</strong>
            <div class="deliverables-panel-head-actions">
              <button
                type="button"
                class="deliverables-mini-btn"
                title={t('common.refresh')}
                aria-label={t('common.refresh')}
                disabled={loading}
                onClick={onRefresh}
              >↻</button>
              <button
                type="button"
                class="deliverables-mini-btn"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => onExpandedChange(false)}
              >✕</button>
            </div>
          </div>

          <div class="deliverables-tabs-row">
            <div class="deliverables-tabs" role="tablist">
              {scopeOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={scope === opt.id}
                  class={scope === opt.id ? 'active' : ''}
                  disabled={opt.disabled}
                  onClick={() => onScopeChange(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              class={`deliverables-pinned-toggle${pinnedOnly ? ' active' : ''}`}
              aria-pressed={pinnedOnly}
              onClick={() => onPinnedOnlyChange(!pinnedOnly)}
            >
              ⭐ {t('deliverables.pinnedOnly')}
            </button>
          </div>

          <div class="deliverables-scroll-body">
            <div class="deliverables-filters">
              <input
                type="search"
                value={query}
                onInput={(e) => onQueryChange((e.currentTarget as HTMLInputElement).value)}
                placeholder={t('deliverables.searchPlaceholder')}
                aria-label={t('deliverables.searchLabel')}
              />
              <select
                value={category}
                onInput={(e) => onCategoryChange((e.currentTarget as HTMLSelectElement).value as DeliverableFilterCategory)}
                aria-label={t('deliverables.categoryLabel')}
              >
                {DELIVERABLE_FILTER_CATEGORY_LIST.map((cat) => {
                  const catCount = counts.byCategory?.[cat];
                  const label = t(`deliverables.cat_${cat}`);
                  return (
                    <option key={cat} value={cat}>
                      {typeof catCount === 'number' && Number.isFinite(catCount) ? `${label} (${catCount})` : label}
                    </option>
                  );
                })}
              </select>
            </div>

            {error && (
              <button type="button" class="deliverables-error" onClick={onDismissError}>
                {t('deliverables.requestFailed')}
              </button>
            )}
            {actionNotice && (
              <button type="button" class="deliverables-notice" onClick={onDismissNotice}>
                {actionNotice}
              </button>
            )}

            {focusDeliverableId && !focusedInCurrentPage && (
              <div class="deliverables-focused-section" data-testid="deliverables-focused-section">
                <div class="deliverables-focused-head">
                  <span>{t('deliverables.focusCardTitle')}</span>
                  <button
                    type="button"
                    class="deliverable-action-btn"
                    onClick={() => {
                      setFocusedRecord(null);
                      setFocusNotFound(false);
                      onClearFocus?.();
                    }}
                  >
                    {t('deliverables.backToList')}
                  </button>
                </div>
                {focusLoading && (
                  <div class="deliverables-empty">{t('common.loading')}</div>
                )}
                {!focusLoading && focusNotFound && (
                  <div class="deliverables-empty">{t('deliverables.focusNotFound')}</div>
                )}
                {!focusLoading && focusedRecord && renderCard(focusedRecord, true)}
              </div>
            )}

            <div class="deliverables-list">
              {loading && items.length === 0 ? (
                <div class="deliverables-empty">{t('common.loading')}</div>
              ) : items.length === 0 ? (
                <div class="deliverables-empty">
                  {t(filtersActive ? 'deliverables.noMatches' : 'deliverables.empty')}
                </div>
              ) : (
                items.map((rec) => renderCard(rec))
              )}
            </div>
          </div>

          <div class="deliverables-pagination" data-testid="deliverables-pagination">
            <button
              type="button"
              disabled={page <= 1 || loading}
              onClick={() => onPageChange(1)}
            >
              {t('deliverables.pageFirst')}
            </button>
            <button
              type="button"
              disabled={page <= 1 || loading}
              onClick={() => onPageChange(page - 1)}
            >
              {t('deliverables.pagePrev')}
            </button>
            <span class="deliverables-page-status">
              <input
                type="number"
                min={1}
                max={Math.max(1, totalPages)}
                value={pageJumpInput}
                aria-label={t('deliverables.pageJumpLabel')}
                onInput={(e) => setPageJumpInput((e.currentTarget as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') submitPageJump();
                }}
                onBlur={submitPageJump}
              />
              <span>/ {Math.max(1, totalPages)}</span>
            </span>
            <button
              type="button"
              disabled={page >= totalPages || loading}
              onClick={() => onPageChange(page + 1)}
            >
              {t('deliverables.pageNext')}
            </button>
            <span class="deliverables-total-count">
              {t('deliverables.totalCount', { count: total })}
            </span>
      </div>
    </div>
  ) : null;

  return (
    <section
      ref={barRef}
      class={`deliverables-bar${expanded ? ' expanded' : ''}`}
      aria-label={t('deliverables.title')}
    >
      <button
        type="button"
        class="deliverables-trigger"
        data-testid="deliverables-trigger"
        aria-expanded={expanded}
        aria-label={t('deliverables.summary', { count: badgeCount })}
        title={t('deliverables.summary', { count: badgeCount })}
        onClick={() => onExpandedChange(!expanded)}
      >
        <span class="deliverables-trigger-icon" aria-hidden="true">📦</span>
        {supText && (
          <sup class="deliverables-count-sup" data-testid="deliverables-count-sup">
            {supText}
          </sup>
        )}
      </button>

      {useDesktopPortal ? createPortal(panelNode, document.body) : panelNode}
    </section>
  );
}
