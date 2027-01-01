import { CloudDocsGlyphIcon } from './CloudDocsGlyphIcon.js';
import { CloudDocsKnowledgeSearch } from './CloudDocsKnowledgeSearch.js';
import { openMemoryCenterPanel } from './memory-center/memory-center-store.js';
import { KNOWLEDGE_MOUNT_TARGET_TYPES } from '@shared/knowledge-mounts.js';
import { runCloudDocFolderWikiWithNotice, runCloudDocReindexWithNotice } from '../cloud-docs-search-api.js';
export { CloudDocsGlyphIcon };
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { lazy, Suspense } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  ApiError,
  createBlankCloudDocApi,
  createCloudDocFolderApi,
  deleteCloudDocApi,
  deleteCloudDocFolderApi,
  deleteRecentDocumentApi,
  downloadCloudDocApi,
  generateCloudDocFolderSummariesApi,
  generateCloudDocSummaryApi,
  listCloudDocSharesApi,
  listCloudDocTeamsApi,
  listCloudDocsApi,
  listRecentDocumentsApi,
  recordRecentDocumentApi,
  revokeCloudDocShareApi,
  updateCloudDocApi,
  updateCloudDocFolderApi,
  uploadCloudDocApi,
  upsertCloudDocShareApi,
} from '../api.js';
import { fetchAuthAccounts, mergeCompanionCloudDocOwners } from '../api/multi-account.js';
import {
  CLOUD_DOCS_MAX_UPLOAD_BYTES,
  CLOUD_DOC_AI_SUMMARY_MAX_CHARS,
  CLOUD_DOC_AUTO_SUMMARY_EXEC_WAIT_WINDOW_MS,
  CLOUD_DOC_BLANK_TYPES,
  CLOUD_DOC_SUPPORTED_EXTENSIONS,
  type CloudDocAiIndexMode,
  type CloudDocBlankType,
  type CloudDocFolder,
  type CloudDocItem,
  type CloudDocShareMode,
  type CloudDocShareRecord,
  type CloudDocShareRole,
  type CloudDocShareTargetKind,
  type CloudDocTeamOption,
  type RecentDocumentItem,
  type SharedCloudDocItem,
  type SharedCloudFolderItem,
  getCloudDocExt,
  getCloudDocMeta,
  evaluateCloudDocFolderSkillChain,
  isCloudDocSkillDocAutoMatched,
  isCloudDocSkillDocIncluded,
  isMarkdownFilePath,
  isSupportedCloudDocFilename,
  normalizeCloudDocAiIndexMode,
  normalizeCloudDocName,
} from '@shared/cloud-docs.js';
import { dismissHtmlSplashForDirectEntry } from '../html-splash.js';
import { isFileUploadCanceled } from '../download-destination.js';
import { useCloudDocsZoomGuardRef } from '../hooks/useCloudDocsZoomGuardRef.js';
import { isImeComposingKeyEvent } from '../ime-keyboard.js';
import { prewarmOnlyOfficeComponents } from '../onlyoffice-preload.js';
import { isMobileOnlyOfficeViewport, subscribeOnlyOfficeViewportChange } from '../onlyoffice-viewport.js';
import { DeferredRetireSlot, useDeferredRetiringItems } from '../util/iframe-teardown.js';
import type { CompanionAccountInfo } from '@shared/multi-account.js';
import { enterprisePlugin } from '@enterprise';
import { resolveEnterpriseAccountBadge } from '../enterprise/contract.js';
import type { CloudDocQuoteTarget } from '../cloud-docs-reference.js';
import { publishCloudDocQuote } from '../cloud-docs-window.js';
import { CloudDocsMainChatFloat, type CloudDocsMainChatContext } from './CloudDocsMainChatFloat.js';
import { MobilePreviewRenameModal } from './MobilePreviewRenameModal.js';
import type { OfficePreviewControlsHandle, OfficePreviewEmbeddedControlsState } from './OfficePreview.js';

const OfficePreview = lazy(() => import('./OfficePreview.js'));

export const CLOUD_DOCS_MINI_CHAT_HEIGHT_STORAGE_KEY = 'imcodes_cloud_docs_mini_chat_height_v1';

export type CloudDocsTab = 'recent' | 'my_docs' | 'shared';
export type CloudDocsViewMode = 'list' | 'grid';
export type CloudDocsSortBy = 'updated' | 'name' | 'size';
export type CloudDocsTypeFilter = 'all' | 'word' | 'cell' | 'slide' | 'pdf';

export interface CloudDocsMountContext {
  projectKey?: string | null;
  canonicalProjectKey?: string | null;
  sessionName?: string | null;
  parentSession?: string | null;
  serverId?: string | null;
  sharedSession?: boolean;
}

export interface CloudDocsPanelProps {
  onClose?: () => void;
  onCloseMobilePanel?: () => void;
  onMinimize?: () => void;
  onPreviewActiveChange?: (active: boolean) => void;
  onPreviewTitleChange?: (title: string | null) => void;
  initialTab?: CloudDocsTab;
  standalone?: boolean;
  initialFolderId?: string | null;
  initialDocId?: string | null;
  docRequest?: { docId: string; seq: number } | null;
  onQuoteDoc?: (target: CloudDocQuoteTarget) => void;
  mainChat?: CloudDocsMainChatContext | null;
  mountContext?: CloudDocsMountContext | null;
  onRemoteDesktopClick?: (targetId: string) => void;
  companionAccounts?: CompanionAccountInfo[];
  primaryAccount?: { userId?: string | null; badge: string; label?: string } | null;
}

type PreviewTarget =
  | {
      kind: 'cloud_doc';
      id: string;
      name: string;
      mimeType: string;
      readOnly: boolean;
      allowDownload: boolean;
      isOwner: boolean;
    }
  | {
      kind: 'server_file';
      recentId: string;
      serverId: string;
      serverName: string | null;
      sessionName: string | null;
      path: string;
      title: string;
      mimeType: string;
      readOnly: boolean;
    };

type MenuTarget =
  | { kind: 'folder'; id: string }
  | { kind: 'doc'; id: string }
  | { kind: 'shared-folder'; id: string }
  | { kind: 'shared-doc'; id: string };

type MovingTarget =
  | { kind: 'doc'; id: string }
  | { kind: 'shared-doc'; id: string }
  | { kind: 'shared-folder'; id: string };

type ContextMenuTarget =
  | { kind: 'doc'; doc: CloudDocItem }
  | { kind: 'folder'; folder: CloudDocFolder }
  | { kind: 'shared-doc'; doc: SharedCloudDocItem }
  | { kind: 'shared-folder'; folder: SharedCloudFolderItem }
  | { kind: 'recent-doc'; item: RecentDocumentItem }
  | { kind: 'canvas' };

interface ContextMenuState {
  rawX: number;
  rawY: number;
  x: number;
  y: number;
  target: ContextMenuTarget;
}

const CONTEXT_MENU_PADDING = 8;
const DEFAULT_CONTEXT_MENU_WIDTH = 216;
const DEFAULT_CONTEXT_MENU_HEIGHT = 260;

/**
 * Clamp right-click context menu coordinates cleanly inside the current viewport.
 */
export function clampCloudDocsContextMenuPosition(
  rawX: number,
  rawY: number,
  viewportWidth: number,
  viewportHeight: number,
  menuWidth = DEFAULT_CONTEXT_MENU_WIDTH,
  menuHeight = DEFAULT_CONTEXT_MENU_HEIGHT,
): { x: number; y: number } {
  const safeVw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1024;
  const safeVh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 768;
  const safeW = Number.isFinite(menuWidth) && menuWidth > 0 ? menuWidth : DEFAULT_CONTEXT_MENU_WIDTH;
  const safeH = Number.isFinite(menuHeight) && menuHeight > 0 ? menuHeight : DEFAULT_CONTEXT_MENU_HEIGHT;
  const maxX = Math.max(CONTEXT_MENU_PADDING, safeVw - safeW - CONTEXT_MENU_PADDING);
  const maxY = Math.max(CONTEXT_MENU_PADDING, safeVh - safeH - CONTEXT_MENU_PADDING);
  return {
    x: Math.min(Math.max(CONTEXT_MENU_PADDING, Math.round(rawX)), Math.round(maxX)),
    y: Math.min(Math.max(CONTEXT_MENU_PADDING, Math.round(rawY)), Math.round(maxY)),
  };
}

function getDocVisualKind(name: string): 'word' | 'cell' | 'slide' | 'pdf' {
  return getCloudDocMeta(name)?.documentType ?? 'word';
}

function DocKindIcon({ name, size = 20 }: { name: string; size?: number }) {
  const kind = getDocVisualKind(name);
  const isMd = name.trim().toLowerCase().endsWith('.md');
  const bg = isMd ? '#0d9488' : kind === 'cell' ? '#059669' : kind === 'slide' ? '#d97706' : kind === 'pdf' ? '#dc2626' : '#2563eb';
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ display: 'block', flexShrink: 0 }}>
      <rect x="3" y="2" width="18" height="20" rx="4" fill={bg} />
      {isMd ? (
        <path
          d="M6.75 15.5v-7l2.75 3.3 2.75-3.3v7M15.75 8.5v7m0 0-2-2m2 2 2-2"
          stroke="#ffffff"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      ) : kind === 'cell' ? (
        <path
          d="M7 8.5h10M7 12h10M7 15.5h10M12 8.5v7"
          stroke="#ffffff"
          stroke-width="1.5"
          stroke-linecap="round"
        />
      ) : kind === 'slide' ? (
        <>
          <rect x="6.5" y="7.5" width="11" height="7" rx="1.2" stroke="#ffffff" stroke-width="1.5" />
          <path d="M12 14.5v3M9.5 17.5h5" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round" />
        </>
      ) : kind === 'pdf' ? (
        <path
          d="M8 15.5V8.5h2.2a2 2 0 1 1 0 4H8m5.5-4h2a2 2 0 0 1 0 4v3"
          stroke="#ffffff"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      ) : (
        <path d="M7.5 8.5h9M7.5 12h9M7.5 15.5h6" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round" />
      )}
    </svg>
  );
}

function FolderSvgIcon({ shared = false, size = 20 }: { shared?: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ display: 'block', flexShrink: 0 }}>
      <path
        d="M3.5 6.5A1.75 1.75 0 0 1 5.25 4.75h4.1l1.7 1.75h7.7a1.75 1.75 0 0 1 1.75 1.75v9A1.75 1.75 0 0 1 18.75 19H5.25A1.75 1.75 0 0 1 3.5 17.25V6.5Z"
        fill={shared ? '#1d4ed8' : '#475569'}
        stroke={shared ? '#60a5fa' : '#94a3b8'}
        stroke-width="1.3"
      />
      {shared && (
        <circle cx="15.5" cy="13.5" r="2.2" fill="#e0f2fe" />
      )}
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="2" />
      <path d="m16.5 16.5 4 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M20 11a8 8 0 0 0-14.6-4.5M4 4v4.5h4.5M4 13a8 8 0 0 0 14.6 4.5M20 20v-4.5h-4.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

function CloseIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
    </svg>
  );
}

function MinimizeIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M6 10l6 6 6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

function BackArrowIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M19 12H5m0 0 6-6m-6 6 6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 4v11m0 0-4-4m4 4 4-4M5 19h14" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

function UploadIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 16V5m0 0-4 4m4-4 4 4M5 19h14" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

function PreviewEyeIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EditDocIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function FullscreenEnterIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 3H5a2 2 0 0 0-2 2v3" />
      <path d="M16 3h3a2 2 0 0 1 2 2v3" />
      <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
      <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
    </svg>
  );
}

function FullscreenExitIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 14h4v4" />
      <path d="M20 10h-4V6" />
      <path d="M14 20v-4h4" />
      <path d="M10 4v4H6" />
    </svg>
  );
}

function ShareIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="18" cy="5" r="2.75" stroke="currentColor" stroke-width="1.8" />
      <circle cx="6" cy="12" r="2.75" stroke="currentColor" stroke-width="1.8" />
      <circle cx="18" cy="19" r="2.75" stroke="currentColor" stroke-width="1.8" />
      <path d="m8.4 10.7 7.2-4.2m-7.2 6.8 7.2 4.2" stroke="currentColor" stroke-width="1.8" />
    </svg>
  );
}

function MoreVertIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="12" cy="5.5" r="1.75" />
      <circle cx="12" cy="12" r="1.75" />
      <circle cx="12" cy="18.5" r="1.75" />
    </svg>
  );
}

function ViewListIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
    </svg>
  );
}

function ViewGridIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" stroke="currentColor" stroke-width="1.8" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" stroke="currentColor" stroke-width="1.8" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" stroke="currentColor" stroke-width="1.8" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" stroke="currentColor" stroke-width="1.8" />
    </svg>
  );
}

function FolderPlusIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M3.5 6.5A1.5 1.5 0 0 1 5 5h4.2l1.6 1.75H19a1.5 1.5 0 0 1 1.5 1.5V18A1.5 1.5 0 0 1 19 19.5H5A1.5 1.5 0 0 1 3.5 18V6.5Z" stroke="currentColor" stroke-width="1.8" />
      <path d="M12 10.5v5M9.5 13h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
    </svg>
  );
}

/** Shared title + optional single-line AI summary subtitle used across own and shared Cloud Doc rows/cards. */
function CloudDocRowMeta({ doc }: { doc: Pick<CloudDocItem, 'id' | 'name' | 'aiSummary'> }) {
  const summary = (doc.aiSummary ?? '').trim();
  return (
    <div class="cloud-docs-row-meta">
      <div class="cloud-docs-row-title" title={doc.name}>{doc.name}</div>
      {summary ? (
        <div
          class="cloud-docs-row-subtitle"
          title={summary}
          data-testid={`cloud-doc-subtitle-${doc.id}`}
        >
          {summary}
        </div>
      ) : null}
    </div>
  );
}

function PencilIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M14.5 5.5 18.5 9.5M4 20h4l10.2-10.2a1.4 1.4 0 0 0 0-2L16.2 5.8a1.4 1.4 0 0 0-2 0L4 16v4Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" />
    </svg>
  );
}

function PrincipalIcon({ mode }: { mode: CloudDocShareMode }) {
  return mode === 'team' ? (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <circle cx="9" cy="8.5" r="3" stroke="currentColor" stroke-width="1.8" />
      <path d="M3.5 18.5a5.5 5.5 0 0 1 11 0" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
      <path d="M16.5 7.5a2.5 2.5 0 0 1 0 5M18 18.5a4 4 0 0 0-2-3.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
    </svg>
  ) : (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <circle cx="12" cy="8.5" r="3.2" stroke="currentColor" stroke-width="1.8" />
      <path d="M5.5 19a6.5 6.5 0 0 1 13 0" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
    </svg>
  );
}

function OpenDocIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M14 4h6v6m0-6-9 9M19 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

function MoveFolderIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M3.5 6.5A1.5 1.5 0 0 1 5 5h4l1.6 1.75H19a1.5 1.5 0 0 1 1.5 1.5V18A1.5 1.5 0 0 1 19 19.5H5A1.5 1.5 0 0 1 3.5 18V6.5Z" stroke="currentColor" stroke-width="1.8" />
      <path d="M9.5 13h5m0 0-2-2m2 2-2 2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M4.5 7h15M9.5 4.5h5M8 7v11.5a1.5 1.5 0 0 0 1.5 1.5h5a1.5 1.5 0 0 0 1.5-1.5V7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

function QuoteIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M10 11H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3a1 1 0 0 1 1 1v7a4 4 0 0 1-4 4m14-6h-4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3a1 1 0 0 1 1 1v7a4 4 0 0 1-4 4"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

function SparklesIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3l1.7 4.8L18.5 9.5l-4.8 1.7L12 16l-1.7-4.8L5.5 9.5l4.8-1.7L12 3Z"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linejoin="round"
      />
      <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z" fill="currentColor" />
    </svg>
  );
}

export function buildUniqueAutoDocName(
  type: CloudDocBlankType,
  existingDocs: readonly CloudDocItem[],
  folderId: string | null,
  baseTitle: string,
): string {
  const ext = `.${type}`;
  const cleanBase = baseTitle.trim() || 'Untitled';
  const existing = new Set(
    existingDocs
      .filter((doc) => (doc.folderId ?? null) === folderId)
      .map((doc) => doc.name.toLowerCase()),
  );
  const firstCandidate = normalizeCloudDocName(`${cleanBase}${ext}`, ext) ?? `Untitled${ext}`;
  if (!existing.has(firstCandidate.toLowerCase())) {
    return firstCandidate;
  }
  const maxAttempt = existing.size + 2;
  for (let idx = 2; idx <= maxAttempt; idx += 1) {
    const candidate = normalizeCloudDocName(`${cleanBase} ${idx}${ext}`, ext);
    if (candidate && !existing.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return normalizeCloudDocName(`${cleanBase} ${maxAttempt + 1}${ext}`, ext) ?? firstCandidate;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return '';
  }
}

function resolveNextAiIndexMode(mode: CloudDocAiIndexMode, autoMatched: boolean): CloudDocAiIndexMode {
  if (mode === 'pin' || mode === 'exclude') return 'auto';
  return autoMatched ? 'exclude' : 'pin';
}

export function CloudDocsPanel({
  onClose,
  onCloseMobilePanel,
  onMinimize,
  onPreviewActiveChange,
  onPreviewTitleChange,
  initialTab = 'recent',
  standalone = false,
  initialFolderId = null,
  initialDocId = null,
  docRequest = null,
  onQuoteDoc,
  mainChat = null,
  mountContext = null,
  onRemoteDesktopClick,
  companionAccounts,
  primaryAccount = null,
}: CloudDocsPanelProps) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const [standaloneCompanions, setStandaloneCompanions] = useState<CompanionAccountInfo[]>([]);
  const [standalonePrimaryBadge, setStandalonePrimaryBadge] = useState<string | null>(null);
  const [activeAccountUserId, setActiveAccountUserId] = useState<string | null>(null);
  const effectiveCompanions = companionAccounts ?? standaloneCompanions;
  const effectiveCompanionsRef = useRef(effectiveCompanions);
  effectiveCompanionsRef.current = effectiveCompanions;
  const effectiveActiveAccountUserId = useMemo(
    () => (activeAccountUserId && effectiveCompanions.some((c) => c.userId === activeAccountUserId)
      ? activeAccountUserId
      : null),
    [activeAccountUserId, effectiveCompanions],
  );
  const effectiveActiveAccountRef = useRef<string | null>(null);
  effectiveActiveAccountRef.current = effectiveActiveAccountUserId;
  const accountScopeOpt = useCallback(
    (uid: string | null): { accountUserId: string | null } | Record<string, never> => (
      uid !== null || effectiveCompanionsRef.current.length > 0 ? { accountUserId: uid } : {}
    ),
    [],
  );
  const accountScopeArgs = useCallback(
    (uid: string | null): [{ accountUserId: string | null }] | [] => (
      uid !== null || effectiveCompanionsRef.current.length > 0 ? [{ accountUserId: uid }] : []
    ),
    [],
  );
  const signalOrScope = useCallback(
    (uid: string | null, signal?: AbortSignal): AbortSignal | { signal?: AbortSignal; accountUserId: string | null } | undefined => (
      uid !== null || effectiveCompanionsRef.current.length > 0
        ? { ...(signal ? { signal } : {}), accountUserId: uid }
        : signal
    ),
    [],
  );
  const prevActiveAccountScopeRef = useRef<string | null>(effectiveActiveAccountUserId);
  const isAccountScopeTransitionPending = prevActiveAccountScopeRef.current !== effectiveActiveAccountUserId;
  const [activeTab, setActiveTab] = useState<CloudDocsTab>(initialTab);
  const [viewMode, setViewMode] = useState<CloudDocsViewMode>('list');
  const [sortBy, setSortBy] = useState<CloudDocsSortBy>('updated');
  const [typeFilter, setTypeFilter] = useState<CloudDocsTypeFilter>('all');
  const [search, setSearch] = useState('');
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(initialFolderId);

  const [folders, setFolders] = useState<CloudDocFolder[]>([]);
  const [docs, setDocs] = useState<CloudDocItem[]>([]);
  const [sharedFolders, setSharedFolders] = useState<SharedCloudFolderItem[]>([]);
  const [sharedDocs, setSharedDocs] = useState<SharedCloudDocItem[]>([]);
  const [sharedCurrentFolderId, setSharedCurrentFolderId] = useState<string | null>(null);
  const [teams, setTeams] = useState<CloudDocTeamOption[]>([]);
  const [recentItems, setRecentItems] = useState<RecentDocumentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [recentBlockedNotice, setRecentBlockedNotice] = useState<RecentDocumentItem | null>(null);

  const [shareTarget, setShareTarget] = useState<{ kind: CloudDocShareTargetKind; id: string; name: string } | null>(null);
  const [shareList, setShareList] = useState<CloudDocShareRecord[]>([]);
  const [shareLoading, setShareLoading] = useState(false);
  const [shareSubmitting, setShareSubmitting] = useState(false);
  const [shareMode, setShareMode] = useState<CloudDocShareMode>('team');
  const [shareTeamId, setShareTeamId] = useState('');
  const [shareUsername, setShareUsername] = useState('');
  const [shareRole, setShareRole] = useState<CloudDocShareRole>('viewer');
  const [shareAllowDownload, setShareAllowDownload] = useState(true);

  const activePreviewRef = useRef<{ docId: string | null; previewSeq: number; editGen: number }>({
    docId: null,
    previewSeq: 0,
    editGen: 0,
  });
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() => isMobileOnlyOfficeViewport());
  useEffect(() => subscribeOnlyOfficeViewportChange(() => {
    setIsMobileViewport(isMobileOnlyOfficeViewport());
  }), []);
  const panelRootRef = useCloudDocsZoomGuardRef<HTMLDivElement>();
  const previewTargetReadOnly = previewTarget?.readOnly ?? false;
  const showPreview = !isAccountScopeTransitionPending && Boolean(previewTarget);
  const activeStageKey = showPreview && previewTarget
    ? (previewTarget.kind === 'cloud_doc'
        ? `${activePreviewRef.current.previewSeq}:${effectiveActiveAccountUserId ?? 'primary'}:cloud_doc:${previewTarget.id}`
        : `${activePreviewRef.current.previewSeq}:${effectiveActiveAccountUserId ?? 'primary'}:server_file:${previewTarget.serverId}:${previewTarget.path}`)
    : null;
  const previewInitialMode = useMemo<'view' | 'edit'>(
    () => (previewTargetReadOnly || isMobileOnlyOfficeViewport() ? 'view' : 'edit'),
    [activeStageKey, previewTargetReadOnly, isMobileViewport],
  );
  const [manualModeOverride, setManualModeOverride] = useState<{
    stageKey: string;
    mode: 'view' | 'edit';
  } | null>(null);
  const previewMode: 'view' | 'edit' = (
    !previewTargetReadOnly
    && activeStageKey !== null
    && manualModeOverride?.stageKey === activeStageKey
  )
    ? manualModeOverride.mode
    : previewInitialMode;
  const [officeControlsStateEntry, setOfficeControlsStateEntry] = useState<{
    stageKey: string;
    state: OfficePreviewEmbeddedControlsState;
  } | null>(null);
  const officeControlsState: OfficePreviewEmbeddedControlsState | null = (
    activeStageKey !== null && officeControlsStateEntry?.stageKey === activeStageKey
  )
    ? officeControlsStateEntry.state
    : null;
  const activePreviewStageKeyRef = useRef<string | null>(null);
  activePreviewStageKeyRef.current = activeStageKey;
  const setActivePreviewMode = useCallback((nextMode: 'view' | 'edit') => {
    const stageKey = activePreviewStageKeyRef.current;
    if (!stageKey || previewTargetReadOnly) return;
    setManualModeOverride({ stageKey, mode: nextMode });
  }, [previewTargetReadOnly]);
  const previewStageBindingsRef = useRef<Map<string, {
    controlsHandleRef: { current: OfficePreviewControlsHandle | null };
    onModeChange: (nextMode: 'view' | 'edit') => void;
    onEmbeddedControlsStateChange: (state: OfficePreviewEmbeddedControlsState | null) => void;
    onOnlyOfficeOpened: (info: { mode: 'view' | 'edit' }) => void;
    onNativePreviewOpened: (info: { mode: 'view'; fileType: 'pdf' }) => void;
  }>>(new Map());
  const handleOnlyOfficeOpenedRef = useRef<(info: { mode: 'view' | 'edit' }) => void>(() => {});
  const handleNativePreviewOpenedRef = useRef<(info: { mode: 'view'; fileType: 'pdf' }) => void>(() => {});
  const getActivePreviewControlsHandle = useCallback((): OfficePreviewControlsHandle | null => {
    const activeKey = activePreviewStageKeyRef.current;
    if (!activeKey) return null;
    return previewStageBindingsRef.current.get(activeKey)?.controlsHandleRef.current ?? null;
  }, []);
  const getPreviewStageBinding = useCallback((stageKey: string) => {
    let binding = previewStageBindingsRef.current.get(stageKey);
    if (!binding) {
      binding = {
        controlsHandleRef: { current: null },
        onModeChange: (nextMode) => {
          if (activePreviewStageKeyRef.current !== stageKey || previewTargetReadOnlyRef.current) return;
          setManualModeOverride({ stageKey, mode: nextMode });
        },
        onEmbeddedControlsStateChange: (state) => {
          if (activePreviewStageKeyRef.current !== stageKey) return;
          setOfficeControlsStateEntry((prev) => (state ? { stageKey, state } : (prev?.stageKey === stageKey ? null : prev)));
        },
        onOnlyOfficeOpened: (info) => {
          if (activePreviewStageKeyRef.current !== stageKey) return;
          handleOnlyOfficeOpenedRef.current(info);
        },
        onNativePreviewOpened: (info) => {
          if (activePreviewStageKeyRef.current !== stageKey) return;
          handleNativePreviewOpenedRef.current(info);
        },
      };
      previewStageBindingsRef.current.set(stageKey, binding);
    }
    return binding;
  }, []);
  const previewTargetReadOnlyRef = useRef(previewTargetReadOnly);
  previewTargetReadOnlyRef.current = previewTargetReadOnly;
  const [previewMoreMenuOpen, setPreviewMoreMenuOpen] = useState(false);
  const [mobilePreviewRenameOpen, setMobilePreviewRenameOpen] = useState(false);
  const previewMoreMenuWrapRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    setManualModeOverride((prev) => (prev && prev.stageKey === activeStageKey ? prev : null));
    setOfficeControlsStateEntry((prev) => (prev && prev.stageKey === activeStageKey ? prev : null));
    setPreviewMoreMenuOpen(false);
    setMobilePreviewRenameOpen(false);
  }, [activeStageKey]);
  useEffect(() => {
    onPreviewActiveChange?.(Boolean(!isAccountScopeTransitionPending && previewTarget));
  }, [onPreviewActiveChange, isAccountScopeTransitionPending, previewTarget]);
  useEffect(() => () => {
    onPreviewActiveChange?.(false);
  }, [onPreviewActiveChange]);
  const activePreviewTitle = !isAccountScopeTransitionPending && previewTarget
    ? (previewTarget.kind === 'cloud_doc' ? previewTarget.name : previewTarget.title)
    : null;
  useEffect(() => {
    onPreviewTitleChange?.(activePreviewTitle);
  }, [onPreviewTitleChange, activePreviewTitle]);
  useEffect(() => () => {
    onPreviewTitleChange?.(null);
  }, [onPreviewTitleChange]);
  useEffect(() => {
    if (!previewMoreMenuOpen || typeof document === 'undefined') return;
    const handlePointerDown = (e: PointerEvent) => {
      if (previewMoreMenuWrapRef.current && !previewMoreMenuWrapRef.current.contains(e.target as Node)) {
        setPreviewMoreMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewMoreMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [previewMoreMenuOpen]);
  const [previewTitleDraft, setPreviewTitleDraft] = useState('');
  const [previewTitleStatus, setPreviewTitleStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [quoteNotice, setQuoteNotice] = useState<{ kind: 'ok' | 'warn'; text: string } | null>(null);
  const quoteNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRecordedOnlyOfficeKeyRef = useRef<string | null>(null);

  useEffect(() => {
    lastRecordedOnlyOfficeKeyRef.current = null;
  }, [previewTarget]);

  useEffect(() => () => {
    if (quoteNoticeTimerRef.current) clearTimeout(quoteNoticeTimerRef.current);
  }, []);

  const showQuoteNotice = useCallback((kind: 'ok' | 'warn', text: string) => {
    setQuoteNotice({ kind, text });
    if (quoteNoticeTimerRef.current) clearTimeout(quoteNoticeTimerRef.current);
    quoteNoticeTimerRef.current = setTimeout(() => {
      setQuoteNotice(null);
      quoteNoticeTimerRef.current = null;
    }, 2800);
  }, []);

  const previewQuoteTarget = useMemo<CloudDocQuoteTarget | null>(() => {
    if (!previewTarget) return null;
    if (previewTarget.kind === 'cloud_doc') {
      return {
        kind: 'cloud_doc',
        docId: previewTarget.id,
        name: previewTarget.name,
        mimeType: previewTarget.mimeType,
      };
    }
    return {
      kind: 'server_file',
      path: previewTarget.path,
      name: previewTarget.title,
      serverId: previewTarget.serverId,
    };
  }, [previewTarget]);

  const buildRecentQuoteTarget = useCallback((item: RecentDocumentItem): CloudDocQuoteTarget | null => {
    if (!item.accessible) return null;
    if (item.sourceKind === 'cloud_doc' && item.cloudDocId) {
      return {
        kind: 'cloud_doc',
        docId: item.cloudDocId,
        name: item.title,
        mimeType: item.mimeType,
      };
    }
    if (item.sourceKind === 'server_file' && item.filePath) {
      return {
        kind: 'server_file',
        path: item.filePath,
        name: item.title,
        serverId: item.serverId ?? undefined,
      };
    }
    return null;
  }, []);

  const handleQuoteTarget = useCallback((target: CloudDocQuoteTarget) => {
    if (onQuoteDoc) {
      onQuoteDoc(target);
      showQuoteNotice('ok', t('cloud_docs.quote.inserted', { name: target.name }));
      return;
    }
    const posted = publishCloudDocQuote(target);
    if (posted) {
      showQuoteNotice('ok', t('cloud_docs.quote.sent_to_main', { name: target.name }));
    } else {
      showQuoteNotice('warn', t('cloud_docs.quote.no_target_window', 'No active IM.codes session window found'));
    }
  }, [onQuoteDoc, showQuoteNotice, t]);

  const handleOnlyOfficeOpened = useCallback((info: { mode: 'view' | 'edit' }) => {
    if (!previewTarget || typeof recordRecentDocumentApi !== 'function') return;
    if (previewTarget.kind === 'cloud_doc') {
      if (!isMarkdownFilePath(previewTarget.name, previewTarget.mimeType)) return;
      const key = `cloud_doc:${previewTarget.id}`;
      if (lastRecordedOnlyOfficeKeyRef.current === key) return;
      lastRecordedOnlyOfficeKeyRef.current = key;
      void recordRecentDocumentApi({
        sourceKind: 'cloud_doc',
        cloudDocId: previewTarget.id,
        title: previewTarget.name,
        mimeType: previewTarget.mimeType,
        openMode: info.mode,
        openedWithOnlyOffice: true,
      }, ...accountScopeArgs(effectiveActiveAccountRef.current)).catch(() => {});
      return;
    }
    if (!isMarkdownFilePath(previewTarget.path, previewTarget.mimeType)) return;
    const key = `server_file:${previewTarget.serverId}:${previewTarget.path}`;
    if (lastRecordedOnlyOfficeKeyRef.current === key) return;
    lastRecordedOnlyOfficeKeyRef.current = key;
    void recordRecentDocumentApi({
      sourceKind: 'server_file',
      serverId: previewTarget.serverId,
      sessionName: previewTarget.sessionName,
      filePath: previewTarget.path,
      title: previewTarget.title,
      mimeType: previewTarget.mimeType,
      openMode: info.mode,
      openedWithOnlyOffice: true,
    }, ...accountScopeArgs(effectiveActiveAccountRef.current)).catch(() => {});
  }, [accountScopeArgs, previewTarget]);

  const handleNativePreviewOpened = useCallback((info: { mode: 'view'; fileType: 'pdf' }) => {
    if (!previewTarget || typeof recordRecentDocumentApi !== 'function') return;
    if (previewTarget.kind === 'cloud_doc') {
      const key = `cloud_doc:${previewTarget.id}:native`;
      if (lastRecordedOnlyOfficeKeyRef.current === key) return;
      lastRecordedOnlyOfficeKeyRef.current = key;
      void recordRecentDocumentApi({
        sourceKind: 'cloud_doc',
        cloudDocId: previewTarget.id,
        title: previewTarget.name,
        mimeType: previewTarget.mimeType,
        openMode: info.mode,
        openedWithOnlyOffice: false,
      }, ...accountScopeArgs(effectiveActiveAccountRef.current)).catch(() => {});
      return;
    }
    const key = `server_file:${previewTarget.serverId}:${previewTarget.path}:native`;
    if (lastRecordedOnlyOfficeKeyRef.current === key) return;
    lastRecordedOnlyOfficeKeyRef.current = key;
    void recordRecentDocumentApi({
      sourceKind: 'server_file',
      serverId: previewTarget.serverId,
      sessionName: previewTarget.sessionName,
      filePath: previewTarget.path,
      title: previewTarget.title,
      mimeType: previewTarget.mimeType,
      openMode: info.mode,
      openedWithOnlyOffice: false,
    }, ...accountScopeArgs(effectiveActiveAccountRef.current)).catch(() => {});
  }, [accountScopeArgs, previewTarget]);
  handleNativePreviewOpenedRef.current = handleNativePreviewOpened;

  const [openMenu, setOpenMenu] = useState<MenuTarget | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [newFolderMode, setNewFolderMode] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingTarget, setRenamingTarget] = useState<
    | { kind: 'folder'; id: string; value: string; shared?: boolean }
    | { kind: 'doc'; id: string; value: string; aiSummary: string; initialAiSummary: string; shared?: boolean }
    | null
  >(null);
  const [movingTarget, setMovingTarget] = useState<MovingTarget | null>(null);
  const [movingFolderTargetId, setMovingFolderTargetId] = useState<string>('');
  const [confirmDelete, setConfirmDelete] = useState<
    | { kind: 'folder'; id: string; name: string }
    | { kind: 'doc'; id: string; name: string }
    | null
  >(null);
  const [generatingDocIds, setGeneratingDocIds] = useState<Set<string>>(() => new Set());
  const [generatingFolderId, setGeneratingFolderId] = useState<string | null>(null);
  const [summaryNotice, setSummaryNotice] = useState<{ kind: 'info' | 'warn' | 'error'; text: string } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const accountViewGenRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const docsHydratedRef = useRef(false);
  const authoritativeDocsRef = useRef<CloudDocItem[]>([]);
  const activeLoadPromiseRef = useRef<Promise<CloudDocItem[] | null> | null>(null);
  const shareSeqRef = useRef(0);
  const shareAbortRef = useRef<AbortController | null>(null);
  const shareTargetRef = useRef<{ kind: CloudDocShareTargetKind; id: string; name: string } | null>(null);
  const previewTitleInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchComposingRef = useRef(false);
  const previewTitleCancelledRef = useRef(false);
  const savedStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queuedSummaryRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSummaryDocsRef = useRef<Map<string, { baselineSummary: string }>>(new Map());
  const queuedSummaryPollAttemptRef = useRef(0);
  const folderSummaryCursorRef = useRef<Map<string, string>>(new Map());
  const editGenCounterRef = useRef(0);
  type TitleSaveIntent = {
    name: string;
    fallbackMime: string;
    editGen: number;
  };
  type TitleSaveQueueEntry = {
    inFlight: boolean;
    activeIntent: TitleSaveIntent | null;
    lastQueuedName: string;
    pending: TitleSaveIntent | null;
  };
  const titleSaveQueueRef = useRef<Map<string, TitleSaveQueueEntry>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    void prewarmOnlyOfficeComponents();
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
      shareSeqRef.current += 1;
      shareAbortRef.current?.abort();
      shareAbortRef.current = null;
      shareTargetRef.current = null;
      if (savedStatusTimerRef.current) clearTimeout(savedStatusTimerRef.current);
      if (queuedSummaryRefreshTimerRef.current) clearTimeout(queuedSummaryRefreshTimerRef.current);
      pendingSummaryDocsRef.current.clear();
      folderSummaryCursorRef.current.clear();
    };
  }, []);

  useLayoutEffect(() => {
    if (standalone) {
      dismissHtmlSplashForDirectEntry();
    }
  }, [standalone]);

  useEffect(() => {
    if (mobileSearchOpen) {
      searchInputRef.current?.focus();
    }
  }, [mobileSearchOpen]);

  useEffect(() => {
    const el = searchInputRef.current;
    if (!el) return;
    const handleCompositionStart = () => {
      searchComposingRef.current = true;
    };
    const handleCompositionEnd = () => {
      searchComposingRef.current = false;
    };
    el.addEventListener('compositionstart', handleCompositionStart);
    el.addEventListener('compositionend', handleCompositionEnd);
    return () => {
      el.removeEventListener('compositionstart', handleCompositionStart);
      el.removeEventListener('compositionend', handleCompositionEnd);
      searchComposingRef.current = false;
    };
  }, [previewTarget]);

  const isCurrentAccountView = useCallback((viewGen: number, accountUserId: string | null) => (
    mountedRef.current
    && viewGen === accountViewGenRef.current
    && effectiveActiveAccountRef.current === accountUserId
  ), []);

  // Invalidates any pre-mutation list read so stale GET responses/errors cannot roll back newer projections.
  const invalidatePendingRefresh = useCallback(() => {
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    activeLoadPromiseRef.current = null;
    if (mountedRef.current) setLoading(false);
  }, []);

  const applyDocsProjection = useCallback((
    updater: (current: CloudDocItem[]) => CloudDocItem[],
    scope?: { viewGen: number; accountUserId: string | null },
  ): boolean => {
    if (scope && !isCurrentAccountView(scope.viewGen, scope.accountUserId)) {
      return false;
    }
    invalidatePendingRefresh();
    const next = updater(authoritativeDocsRef.current);
    authoritativeDocsRef.current = next;
    if (mountedRef.current) setDocs(next);
    return true;
  }, [invalidatePendingRefresh, isCurrentAccountView]);

  const invalidateDocsAuthority = useCallback((
    scope?: { viewGen: number; accountUserId: string | null },
  ) => {
    if (scope && !isCurrentAccountView(scope.viewGen, scope.accountUserId)) {
      return;
    }
    invalidatePendingRefresh();
    docsHydratedRef.current = false;
  }, [invalidatePendingRefresh, isCurrentAccountView]);

  const closeMobileSearch = useCallback(() => {
    searchComposingRef.current = false;
    setMobileSearchOpen(false);
  }, []);

  const openPreview = useCallback((target: PreviewTarget | null) => {
    if (savedStatusTimerRef.current) {
      clearTimeout(savedStatusTimerRef.current);
      savedStatusTimerRef.current = null;
    }
    const nextPreviewSeq = activePreviewRef.current.previewSeq + 1;
    previewTitleCancelledRef.current = false;
    setContextMenu(null);
    closeMobileSearch();
    setPreviewTarget(target);
    if (!target) {
      activePreviewRef.current = {
        docId: null,
        previewSeq: nextPreviewSeq,
        editGen: ++editGenCounterRef.current,
      };
      setPreviewTitleDraft('');
      setPreviewTitleStatus('idle');
    } else if (target.kind === 'cloud_doc') {
      const q = titleSaveQueueRef.current.get(target.id);
      const activeSave = q && (q.inFlight || q.pending) ? (q.pending ?? q.activeIntent) : null;
      activePreviewRef.current = {
        docId: target.id,
        previewSeq: nextPreviewSeq,
        editGen: activeSave ? activeSave.editGen : ++editGenCounterRef.current,
      };
      setPreviewTitleDraft(activeSave ? q!.lastQueuedName : target.name);
      setPreviewTitleStatus(activeSave ? 'saving' : 'idle');
    } else {
      activePreviewRef.current = {
        docId: null,
        previewSeq: nextPreviewSeq,
        editGen: ++editGenCounterRef.current,
      };
      setPreviewTitleDraft(target.title);
      setPreviewTitleStatus('idle');
    }
  }, [closeMobileSearch]);

  // Close open overflow menu, right-click context menu, or share dialog cleanly on outside click / Escape / blur / resize.
  useEffect(() => {
    if (!openMenu && !shareTarget && !contextMenu) return;
    const onPointerDown = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (openMenu && !target?.closest('.cloud-docs-menu-wrap')) {
        setOpenMenu(null);
      }
      if (contextMenu && !target?.closest('[data-testid="cloud-docs-context-menu"]')) {
        setContextMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (openMenu) setOpenMenu(null);
      if (contextMenu) setContextMenu(null);
      if (shareTarget) closeShareDialog();
    };
    const onWindowDismiss = () => {
      if (contextMenu) setContextMenu(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onWindowDismiss);
    window.addEventListener('resize', onWindowDismiss);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onWindowDismiss);
      window.removeEventListener('resize', onWindowDismiss);
    };
  }, [openMenu, shareTarget, contextMenu]);

  const contextMenuTargetKey = contextMenu
    ? (
      contextMenu.target.kind === 'canvas'
        ? 'canvas'
        : contextMenu.target.kind === 'recent-doc'
          ? `recent:${contextMenu.target.item.id}`
          : contextMenu.target.kind === 'folder' || contextMenu.target.kind === 'shared-folder'
            ? `${contextMenu.target.kind}:${contextMenu.target.folder.id}`
            : `${contextMenu.target.kind}:${contextMenu.target.doc.id}`
    )
    : null;

  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) return;
    const rect = contextMenuRef.current.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const clamped = clampCloudDocsContextMenuPosition(
      contextMenu.rawX,
      contextMenu.rawY,
      window.innerWidth,
      window.innerHeight,
      rect.width,
      rect.height,
    );
    if (clamped.x !== contextMenu.x || clamped.y !== contextMenu.y) {
      setContextMenu((prev) => (prev ? { ...prev, x: clamped.x, y: clamped.y } : null));
    }
  }, [contextMenuTargetKey, contextMenu?.rawX, contextMenu?.rawY]);

  const openContextMenu = useCallback((e: MouseEvent, target: ContextMenuTarget) => {
    e.preventDefault();
    e.stopPropagation();
    setOpenMenu(null);
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
    const clamped = clampCloudDocsContextMenuPosition(e.clientX, e.clientY, vw, vh);
    setContextMenu({
      rawX: e.clientX,
      rawY: e.clientY,
      x: clamped.x,
      y: clamped.y,
      target,
    });
  }, []);

  useEffect(() => {
    if (!standalone || companionAccounts !== undefined) return;
    let active = true;
    void fetchAuthAccounts()
      .then((res) => {
        if (!active) return;
        const companions = Array.isArray(res?.companionAccounts) ? res.companionAccounts : [];
        setStandaloneCompanions(companions);
        const primary = Array.isArray(res?.accounts) ? (res.accounts.find((a) => a.isActive) ?? res.accounts[0]) : undefined;
        if (primary) {
          const badge = resolveEnterpriseAccountBadge(enterprisePlugin, primary, (k, o) => tRef.current(k, o?.defaultValue ?? k))
            || primary.displayName?.trim()
            || primary.username?.trim()
            || null;
          setStandalonePrimaryBadge(badge);
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, [standalone, companionAccounts]);

  const resetAccountScopedListsAndTransientState = useCallback(() => {
    accountViewGenRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    loadSeqRef.current += 1;
    activeLoadPromiseRef.current = null;
    shareSeqRef.current += 1;
    shareAbortRef.current?.abort();
    shareAbortRef.current = null;
    shareTargetRef.current = null;
    if (quoteNoticeTimerRef.current) {
      clearTimeout(quoteNoticeTimerRef.current);
      quoteNoticeTimerRef.current = null;
    }
    if (savedStatusTimerRef.current) {
      clearTimeout(savedStatusTimerRef.current);
      savedStatusTimerRef.current = null;
    }
    if (queuedSummaryRefreshTimerRef.current) {
      clearTimeout(queuedSummaryRefreshTimerRef.current);
      queuedSummaryRefreshTimerRef.current = null;
    }
    pendingSummaryDocsRef.current.clear();
    folderSummaryCursorRef.current.clear();
    titleSaveQueueRef.current.clear();
    docsHydratedRef.current = false;
    authoritativeDocsRef.current = [];
    setLoading(true);
    setBusy(false);
    setGeneratingFolderId(null);
    setGeneratingDocIds(new Set());
    setShareLoading(false);
    setShareSubmitting(false);
    setFolders([]);
    setDocs([]);
    setSharedFolders([]);
    setSharedDocs([]);
    setRecentItems([]);
    setTeams([]);
    setCurrentFolderId(null);
    setSharedCurrentFolderId(null);
    setNewFolderMode(false);
    setNewFolderName('');
    setMovingFolderTargetId('');
    setPreviewTarget(null);
    setPreviewTitleDraft('');
    setPreviewTitleStatus('idle');
    setQuoteNotice(null);
    setShareTarget(null);
    setShareList([]);
    setContextMenu(null);
    setOpenMenu(null);
    setRenamingTarget(null);
    setMovingTarget(null);
    setConfirmDelete(null);
    setRecentBlockedNotice(null);
    setSummaryNotice(null);
    setError(null);
  }, []);

  const refreshData = useCallback((): Promise<CloudDocItem[] | null> => {
    const seq = ++loadSeqRef.current;
    const viewGen = accountViewGenRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const targetAccountUserId = effectiveActiveAccountUserId;

    setLoading(true);
    setError(null);
    const promise = (async (): Promise<CloudDocItem[] | null> => {
      try {
        const [cloudRes, recentRes, teamsRes] = await Promise.all([
          listCloudDocsApi({ allFolders: true, signal: controller.signal, ...accountScopeOpt(targetAccountUserId) }),
          listRecentDocumentsApi({ signal: controller.signal, ...accountScopeOpt(targetAccountUserId) }),
          listCloudDocTeamsApi({ signal: controller.signal, ...accountScopeOpt(targetAccountUserId) }).catch(() => ({ teams: [] as CloudDocTeamOption[] })),
        ]);
        if (
          controller.signal.aborted
          || seq !== loadSeqRef.current
          || !isCurrentAccountView(viewGen, targetAccountUserId)
        ) {
          return null;
        }
        if (targetAccountUserId) {
          const docOwnerEntries: Array<[string, string]> = [
            ...cloudRes.docs.map((d): [string, string] => [d.id, targetAccountUserId]),
            ...(cloudRes.sharedDocs ?? []).map((d): [string, string] => [d.id, targetAccountUserId]),
            ...recentRes.items
              .filter((r) => Boolean(r.cloudDocId))
              .map((r): [string, string] => [r.cloudDocId!, targetAccountUserId]),
          ];
          const folderOwnerEntries: Array<[string, string]> = [
            ...cloudRes.folders.map((f): [string, string] => [f.id, targetAccountUserId]),
            ...(cloudRes.sharedFolders ?? []).map((f): [string, string] => [f.id, targetAccountUserId]),
          ];
          mergeCompanionCloudDocOwners(docOwnerEntries, folderOwnerEntries);
        } else if (effectiveCompanionsRef.current.length > 0) {
          const primaryDocClear: Array<[string, string]> = cloudRes.docs.map((d) => [d.id, '']);
          const primaryFolderClear: Array<[string, string]> = cloudRes.folders.map((f) => [f.id, '']);
          mergeCompanionCloudDocOwners(primaryDocClear, primaryFolderClear);
        }
        docsHydratedRef.current = true;
        const nextDocs = Array.isArray(cloudRes.docs) ? cloudRes.docs : [];
        const nextFolders = Array.isArray(cloudRes.folders) ? cloudRes.folders : [];
        authoritativeDocsRef.current = nextDocs;
        setFolders(nextFolders);
        setDocs(nextDocs);
        setSharedFolders(cloudRes.sharedFolders ?? []);
        setSharedDocs(cloudRes.sharedDocs ?? []);
        setRecentItems(recentRes.items);
        setTeams(teamsRes.teams);
        if (teamsRes.teams.length > 0) {
          setShareTeamId((prev) => (prev && teamsRes.teams.some((tm) => tm.id === prev) ? prev : teamsRes.teams[0]!.id));
        }
        return cloudRes.docs;
      } catch (err: unknown) {
        if (
          controller.signal.aborted
          || seq !== loadSeqRef.current
          || !isCurrentAccountView(viewGen, targetAccountUserId)
        ) {
          return null;
        }
        if (err instanceof DOMException && err.name === 'AbortError') return null;
        docsHydratedRef.current = false;
        const msg = err instanceof ApiError ? err.message : (err instanceof Error ? err.message : String(err));
        setError(msg || tRef.current('cloud_docs.errors.load_failed', 'Failed to load documents'));
        return null;
      } finally {
        if (seq === loadSeqRef.current && isCurrentAccountView(viewGen, targetAccountUserId)) {
          setLoading(false);
        }
        if (seq === loadSeqRef.current) {
          activeLoadPromiseRef.current = null;
        }
      }
    })();
    activeLoadPromiseRef.current = promise;
    return promise;
  }, [accountScopeOpt, effectiveActiveAccountUserId, isCurrentAccountView]);

  const handleSelectAccountView = useCallback((nextAccountUserId: string | null) => {
    const normalized = nextAccountUserId?.trim() || null;
    if (normalized === effectiveActiveAccountRef.current) return;
    effectiveActiveAccountRef.current = normalized;
    prevActiveAccountScopeRef.current = normalized;
    resetAccountScopedListsAndTransientState();
    setActiveAccountUserId(normalized);
  }, [resetAccountScopedListsAndTransientState]);

  useLayoutEffect(() => {
    if (activeAccountUserId && effectiveActiveAccountUserId !== activeAccountUserId) {
      setActiveAccountUserId(null);
    }
    if (prevActiveAccountScopeRef.current !== effectiveActiveAccountUserId) {
      prevActiveAccountScopeRef.current = effectiveActiveAccountUserId;
      resetAccountScopedListsAndTransientState();
    }
  }, [activeAccountUserId, effectiveActiveAccountUserId, resetAccountScopedListsAndTransientState]);

  useEffect(() => {
    void refreshData();
  }, [refreshData]);

  useEffect(() => {
    if (!standalone) return;
    document.title = t('cloud_docs.title', 'Cloud Docs');
  }, [standalone, t]);

  const miniDocReqSeqRef = useRef(0);
  const [pendingDocRequest, setPendingDocRequest] = useState<{ key: string; docId: string } | null>(() => {
    if (docRequest?.docId) return { key: `req:${docRequest.seq}:${docRequest.docId}`, docId: docRequest.docId };
    if (initialDocId) return { key: `init:${initialDocId}`, docId: initialDocId };
    return null;
  });

  useEffect(() => {
    if (!docRequest?.docId) return;
    setPendingDocRequest({
      key: `req:${docRequest.seq}:${docRequest.docId}`,
      docId: docRequest.docId,
    });
  }, [docRequest]);

  useEffect(() => {
    if (!initialDocId) return;
    setPendingDocRequest((prev) => (prev ? prev : { key: `init:${initialDocId}`, docId: initialDocId }));
  }, [initialDocId]);

  const [knowledgeTick, setKnowledgeTick] = useState(0);
  const handleOpenDocFromMiniChat = useCallback((docId: string) => {
    const trimmed = docId.trim();
    if (!trimmed) return;
    setPendingDocRequest({
      key: `mini:${++miniDocReqSeqRef.current}:${trimmed}`,
      docId: trimmed,
    });
  }, []);

  const resolvedDocRequestKeyRef = useRef<string | null>(null);
  const refreshedDocRequestKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingDocRequest || resolvedDocRequestKeyRef.current === pendingDocRequest.key || loading || isAccountScopeTransitionPending) return;
    const { key: requestKey, docId: targetDocId } = pendingDocRequest;
    const ownDoc = docs.find((d) => d.id === targetDocId);
    if (ownDoc) {
      resolvedDocRequestKeyRef.current = requestKey;
      openPreview({
        kind: 'cloud_doc',
        id: ownDoc.id,
        name: ownDoc.name,
        mimeType: ownDoc.mimeType,
        readOnly: false,
        allowDownload: true,
        isOwner: true,
      });
      return;
    }
    const sharedDoc = sharedDocs.find((d) => d.id === targetDocId);
    if (sharedDoc) {
      resolvedDocRequestKeyRef.current = requestKey;
      openPreview({
        kind: 'cloud_doc',
        id: sharedDoc.id,
        name: sharedDoc.name,
        mimeType: sharedDoc.mimeType,
        readOnly: sharedDoc.role !== 'editor',
        allowDownload: sharedDoc.allowDownload,
        isOwner: false,
      });
      return;
    }
    if (refreshedDocRequestKeyRef.current !== requestKey) {
      refreshedDocRequestKeyRef.current = requestKey;
      void refreshData();
      return;
    }
    resolvedDocRequestKeyRef.current = requestKey;
    if (docsHydratedRef.current) {
      setError(tRef.current('cloud_docs.errors.doc_not_found', 'Document not found or inaccessible'));
    }
  }, [pendingDocRequest, loading, isAccountScopeTransitionPending, docs, sharedDocs, openPreview, refreshData]);

  const folderMap = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);

  const breadcrumbs = useMemo(() => {
    const chain: CloudDocFolder[] = [];
    const seen = new Set<string>();
    let curId = currentFolderId;
    while (curId && !seen.has(curId)) {
      seen.add(curId);
      const folder = folderMap.get(curId);
      if (!folder) break;
      chain.unshift(folder);
      curId = folder.parentId;
    }
    return chain;
  }, [currentFolderId, folderMap]);

  const normalizedSearch = search.trim().toLowerCase();

  const sortFoldersList = useCallback(
    <T extends { name: string; updatedAt: number }>(list: readonly T[]): T[] => (
      [...list].sort((a, b) => (
        sortBy === 'name'
          ? a.name.localeCompare(b.name)
          : (b.updatedAt - a.updatedAt) || a.name.localeCompare(b.name)
      ))
    ),
    [sortBy],
  );

  const sortDocsList = useCallback(
    <T extends { name: string; updatedAt: number; sizeBytes: number }>(list: readonly T[]): T[] => (
      [...list].sort((a, b) => {
        if (sortBy === 'name') return a.name.localeCompare(b.name);
        if (sortBy === 'size') return (b.sizeBytes - a.sizeBytes) || a.name.localeCompare(b.name);
        return (b.updatedAt - a.updatedAt) || a.name.localeCompare(b.name);
      })
    ),
    [sortBy],
  );

  const matchesTypeFilter = useCallback(
    (name: string) => typeFilter === 'all' || getDocVisualKind(name) === typeFilter,
    [typeFilter],
  );

  const visibleFolders = useMemo(() => {
    const base = normalizedSearch
      ? folders.filter((f) => f.name.toLowerCase().includes(normalizedSearch))
      : folders.filter((f) => (f.parentId ?? null) === currentFolderId);
    return sortFoldersList(base);
  }, [folders, currentFolderId, normalizedSearch, sortFoldersList]);

  const visibleDocs = useMemo(() => {
    const base = normalizedSearch
      ? docs.filter((d) => d.name.toLowerCase().includes(normalizedSearch))
      : docs.filter((d) => (d.folderId ?? null) === currentFolderId);
    return sortDocsList(base.filter((d) => matchesTypeFilter(d.name)));
  }, [docs, currentFolderId, normalizedSearch, matchesTypeFilter, sortDocsList]);

  const visibleRecentItems = useMemo(() => {
    const searched = !normalizedSearch
      ? recentItems
      : recentItems.filter((item) =>
          item.title.toLowerCase().includes(normalizedSearch)
          || (item.serverName ?? '').toLowerCase().includes(normalizedSearch)
          || (item.filePath ?? '').toLowerCase().includes(normalizedSearch)
          || (item.ownerName ?? '').toLowerCase().includes(normalizedSearch)
          || (item.sharedTeamName ?? '').toLowerCase().includes(normalizedSearch),
        );
    const filtered = searched.filter((item) => matchesTypeFilter(item.title));
    return [...filtered].sort((a, b) => (
      sortBy === 'name' ? a.title.localeCompare(b.title) : b.lastOpenedAt - a.lastOpenedAt
    ));
  }, [recentItems, normalizedSearch, matchesTypeFilter, sortBy]);

  const sharedFolderMap = useMemo(
    () => new Map(sharedFolders.map((f) => [f.id, f])),
    [sharedFolders],
  );

  const sharedBreadcrumbs = useMemo(() => {
    const chain: SharedCloudFolderItem[] = [];
    const seen = new Set<string>();
    let curId = sharedCurrentFolderId;
    while (curId && !seen.has(curId)) {
      seen.add(curId);
      const folder = sharedFolderMap.get(curId);
      if (!folder) break;
      chain.unshift(folder);
      curId = folder.parentId && sharedFolderMap.has(folder.parentId) ? folder.parentId : null;
    }
    return chain;
  }, [sharedCurrentFolderId, sharedFolderMap]);

  const visibleSharedFolders = useMemo(() => {
    const base = normalizedSearch
      ? sharedFolders.filter(
          (f) => f.name.toLowerCase().includes(normalizedSearch) || f.ownerName.toLowerCase().includes(normalizedSearch),
        )
      : sharedCurrentFolderId === null
        ? sharedFolders.filter((f) => !f.parentId || !sharedFolderMap.has(f.parentId))
        : sharedFolders.filter((f) => f.parentId === sharedCurrentFolderId);
    return sortFoldersList(base);
  }, [sharedFolders, sharedCurrentFolderId, sharedFolderMap, normalizedSearch, sortFoldersList]);

  const visibleSharedDocs = useMemo(() => {
    const base = normalizedSearch
      ? sharedDocs.filter(
          (d) => d.name.toLowerCase().includes(normalizedSearch) || d.ownerName.toLowerCase().includes(normalizedSearch),
        )
      : sharedCurrentFolderId === null
        ? sharedDocs.filter((d) => !d.folderId || !sharedFolderMap.has(d.folderId))
        : sharedDocs.filter((d) => d.folderId === sharedCurrentFolderId);
    return sortDocsList(base.filter((d) => matchesTypeFilter(d.name)));
  }, [sharedDocs, sharedCurrentFolderId, sharedFolderMap, normalizedSearch, matchesTypeFilter, sortDocsList]);

  const activeSharedFolder = useMemo(
    () => (sharedCurrentFolderId ? sharedFolderMap.get(sharedCurrentFolderId) ?? null : null),
    [sharedCurrentFolderId, sharedFolderMap],
  );
  const canEditActiveSharedFolder = activeTab === 'shared' && activeSharedFolder?.role === 'editor';

  const editableSharedFolders = useMemo(
    () => sharedFolders.filter((folder) => folder.role === 'editor'),
    [sharedFolders],
  );

  const isSharedFolderDescendant = useCallback(
    (candidateParentId: string, folderId: string): boolean => {
      let curId: string | null = candidateParentId;
      const visited = new Set<string>();
      while (curId && !visited.has(curId)) {
        if (curId === folderId) return true;
        visited.add(curId);
        curId = sharedFolderMap.get(curId)?.parentId ?? null;
      }
      return false;
    },
    [sharedFolderMap],
  );

  const getMovableSharedFolderTargets = useCallback(
    (folder: SharedCloudFolderItem): SharedCloudFolderItem[] => editableSharedFolders.filter(
      (candidate) => candidate.userId === folder.userId && !isSharedFolderDescendant(candidate.id, folder.id),
    ),
    [editableSharedFolders, isSharedFolderDescendant],
  );

  const resolveInitialSharedMoveTargetId = useCallback(
    (preferredId: string | null | undefined, allowedTargets: readonly SharedCloudFolderItem[]): string => (
      preferredId && allowedTargets.some((candidate) => candidate.id === preferredId)
        ? preferredId
        : allowedTargets[0]?.id ?? ''
    ),
    [],
  );

  const buildSharedFolderDocItem = useCallback(
    (doc: CloudDocItem, parentFolder: SharedCloudFolderItem): SharedCloudDocItem => ({
      ...doc,
      role: 'editor',
      allowDownload: parentFolder.allowDownload,
      ownerName: parentFolder.ownerName,
      ownerUsername: parentFolder.ownerUsername,
      sharedVia: 'folder',
      sharedTeamName: parentFolder.sharedTeamName,
      folderName: parentFolder.name,
    }),
    [],
  );

  const handleCreateFolder = async (e: Event) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed || busy) return;
    const inSharedEditor = activeTab === 'shared' && activeSharedFolder?.role === 'editor';
    if (activeTab === 'shared' && !inSharedEditor) return;
    const parentId = inSharedEditor ? sharedCurrentFolderId : currentFolderId;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    setBusy(true);
    setError(null);
    try {
      await createCloudDocFolderApi(
        { name: trimmed, parentId },
        ...accountScopeArgs(targetAccountUserId),
      );
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setNewFolderName('');
      setNewFolderMode(false);
      await refreshData();
    } catch (err: unknown) {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentAccountView(viewGen, targetAccountUserId)) setBusy(false);
    }
  };

  const handleCreateBlankInstant = async (type: CloudDocBlankType) => {
    if (busy) return;
    const inSharedEditor = activeTab === 'shared' && activeSharedFolder?.role === 'editor';
    if (activeTab === 'shared' && !inSharedEditor) return;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const scope = { viewGen, accountUserId: targetAccountUserId };
    setBusy(true);
    setError(null);
    setOpenMenu(null);
    setNewFolderMode(false);
    const targetFolderId = inSharedEditor
      ? sharedCurrentFolderId
      : activeTab === 'my_docs'
        ? currentFolderId
        : null;
    const baseTitle = type === 'md'
      ? t('cloud_docs.untitled_name.md', 'Untitled Markdown')
      : type === 'xlsx'
        ? t('cloud_docs.untitled_name.xlsx', 'Untitled spreadsheet')
        : type === 'pptx'
          ? t('cloud_docs.untitled_name.pptx', 'Untitled presentation')
          : t('cloud_docs.untitled_name.docx', 'Untitled document');
    try {
      let currentDocs = authoritativeDocsRef.current;
      if (!docsHydratedRef.current) {
        let hydrated: CloudDocItem[] | null = null;
        if (activeLoadPromiseRef.current) {
          const prevSeq = loadSeqRef.current;
          hydrated = await activeLoadPromiseRef.current;
          if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
          if (hydrated === null && !docsHydratedRef.current && loadSeqRef.current !== prevSeq) {
            hydrated = activeLoadPromiseRef.current
              ? await activeLoadPromiseRef.current
              : await refreshData();
          }
        } else {
          hydrated = await refreshData();
        }
        if (!isCurrentAccountView(viewGen, targetAccountUserId) || hydrated === null) return;
        currentDocs = hydrated;
      }
      const existingList = inSharedEditor ? sharedDocs : currentDocs;
      const uniqueName = buildUniqueAutoDocName(type, existingList, targetFolderId, baseTitle);
      const res = await createBlankCloudDocApi({
        type,
        name: uniqueName,
        folderId: targetFolderId,
      }, ...accountScopeArgs(targetAccountUserId));
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      if (res?.doc) {
        if (targetAccountUserId) {
          mergeCompanionCloudDocOwners([[res.doc.id, targetAccountUserId]]);
        }
        if (inSharedEditor && activeSharedFolder) {
          setSharedDocs((prev) => [
            ...prev.filter((d) => d.id !== res.doc.id),
            buildSharedFolderDocItem(res.doc, activeSharedFolder),
          ]);
        } else {
          applyDocsProjection((prev) => [...prev.filter((d) => d.id !== res.doc.id), res.doc], scope);
        }
      } else if (!inSharedEditor) {
        invalidateDocsAuthority(scope);
      }
      await refreshData();
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      openPreview({
        kind: 'cloud_doc',
        id: res.doc.id,
        name: res.doc.name,
        mimeType: res.doc.mimeType,
        readOnly: false,
        allowDownload: inSharedEditor ? activeSharedFolder.allowDownload : true,
        isOwner: !inSharedEditor,
      });
    } catch (err: unknown) {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentAccountView(viewGen, targetAccountUserId)) setBusy(false);
    }
  };

  const uploadSelectedFile = async (file: File) => {
    if (busy) return;
    const inSharedEditor = activeTab === 'shared' && activeSharedFolder?.role === 'editor';
    if (activeTab === 'shared' && !inSharedEditor) return;
    if (file.size > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
      setError(t('cloud_docs.errors.file_too_large', 'File exceeds the 50 MB limit'));
      return;
    }
    if (!isSupportedCloudDocFilename(file.name)) {
      setError(t('cloud_docs.errors.unsupported_format', 'Unsupported document format'));
      return;
    }

    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const scope = { viewGen, accountUserId: targetAccountUserId };
    const targetFolderId = inSharedEditor
      ? sharedCurrentFolderId
      : activeTab === 'my_docs'
        ? currentFolderId
        : null;
    setBusy(true);
    setError(null);
    try {
      const res = await uploadCloudDocApi(file, {
        folderId: targetFolderId,
        ...accountScopeOpt(targetAccountUserId),
      });
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      if (activeTab === 'recent') {
        setCurrentFolderId(res?.doc?.folderId ?? targetFolderId);
        setActiveTab('my_docs');
      }
      setContextMenu(null);
      setOpenMenu(null);
      if (res?.doc) {
        if (targetAccountUserId) {
          mergeCompanionCloudDocOwners([[res.doc.id, targetAccountUserId]]);
        }
        if (inSharedEditor && activeSharedFolder) {
          setSharedDocs((prev) => [
            ...prev.filter((d) => d.id !== res.doc.id),
            buildSharedFolderDocItem(res.doc, activeSharedFolder),
          ]);
        } else {
          applyDocsProjection((prev) => [...prev.filter((d) => d.id !== res.doc.id), res.doc], scope);
        }
      } else if (!inSharedEditor) {
        invalidateDocsAuthority(scope);
      }
      await refreshData();
    } catch (err: unknown) {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentAccountView(viewGen, targetAccountUserId)) setBusy(false);
    }
  };

  const handleUploadChange = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    await uploadSelectedFile(file);
  };

  const handleDropUpload = (e: DragEvent) => {
    e.preventDefault();
    setDragActive(false);
    if (activeTab === 'shared' && !canEditActiveSharedFolder) return;
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      void uploadSelectedFile(file);
    }
  };

  const handleRenameSubmit = async (e: Event) => {
    e.preventDefault();
    if (!renamingTarget || busy) return;
    const trimmed = renamingTarget.value.trim();
    if (!trimmed) return;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const scope = { viewGen, accountUserId: targetAccountUserId };
    setBusy(true);
    setError(null);
    try {
      if (renamingTarget.kind === 'folder') {
        const res = await updateCloudDocFolderApi(
          renamingTarget.id,
          { name: trimmed },
          ...accountScopeArgs(targetAccountUserId),
        );
        if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
        if (renamingTarget.shared) {
          setSharedFolders((prev) => prev.map((f) => (
            f.id === renamingTarget.id ? { ...f, name: res?.folder?.name ?? trimmed } : f
          )));
        } else {
          setFolders((prev) => prev.map((f) => (
            f.id === renamingTarget.id ? (res?.folder ?? { ...f, name: trimmed }) : f
          )));
        }
      } else {
        const aiSummaryChanged = !renamingTarget.shared && renamingTarget.aiSummary !== renamingTarget.initialAiSummary;
        const res = await updateCloudDocApi(renamingTarget.id, {
          name: trimmed,
          ...(aiSummaryChanged ? { aiSummary: renamingTarget.aiSummary } : {}),
        }, ...accountScopeArgs(targetAccountUserId));
        if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
        if (renamingTarget.shared) {
          setSharedDocs((prev) => prev.map((d) => (
            d.id === renamingTarget.id ? { ...d, ...(res?.doc ?? {}), name: res?.doc?.name ?? trimmed } : d
          )));
        } else {
          applyDocsProjection((prev) =>
            prev.map((d) => (d.id === renamingTarget.id ? (res?.doc ?? {
              ...d,
              name: trimmed,
              ...(aiSummaryChanged ? { aiSummary: renamingTarget.aiSummary } : {}),
            }) : d)),
            scope,
          );
        }
      }
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setRenamingTarget(null);
      await refreshData();
    } catch (err: unknown) {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentAccountView(viewGen, targetAccountUserId)) setBusy(false);
    }
  };

  const getFolderAutoIndexed = useCallback(
    (folder: CloudDocFolder): boolean => (
      evaluateCloudDocFolderSkillChain(folder.id, folderMap, (f) => !f.parentId).indexed
      && normalizeCloudDocAiIndexMode(folder.aiIndexMode) === 'auto'
    ),
    [folderMap],
  );

  const getDocAutoIndexed = useCallback(
    (doc: CloudDocItem): boolean => {
      const folderEval = evaluateCloudDocFolderSkillChain(doc.folderId, folderMap, (f) => !f.parentId);
      return isCloudDocSkillDocAutoMatched(doc, folderEval);
    },
    [folderMap],
  );

  const getAiIndexToggleLabel = useCallback(
    (mode: CloudDocAiIndexMode, autoMatched: boolean): string => {
      if (mode === 'pin') return t('cloud_docs.ai_index.unpin', 'Unpin from AI Skill Index');
      if (mode === 'exclude') return t('cloud_docs.ai_index.allow', 'Include in AI Skill Index');
      return autoMatched
        ? t('cloud_docs.ai_index.exclude', 'Exclude from AI Skill Index')
        : t('cloud_docs.ai_index.pin', 'Pin to AI Skill Index');
    },
    [t],
  );

  const handleToggleFolderAiIndex = async (folder: CloudDocFolder) => {
    if (busy) return;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const currentMode = normalizeCloudDocAiIndexMode(folder.aiIndexMode);
    const nextMode = resolveNextAiIndexMode(currentMode, getFolderAutoIndexed(folder));
    setBusy(true);
    setError(null);
    setOpenMenu(null);
    try {
      const res = await updateCloudDocFolderApi(
        folder.id,
        { aiIndexMode: nextMode },
        ...accountScopeArgs(targetAccountUserId),
      );
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setFolders((prev) => prev.map((f) => (f.id === folder.id ? (res?.folder ?? { ...f, aiIndexMode: nextMode }) : f)));
      await refreshData();
    } catch (err: unknown) {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentAccountView(viewGen, targetAccountUserId)) setBusy(false);
    }
  };

  const handleToggleDocAiIndex = async (doc: CloudDocItem) => {
    if (busy) return;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const scope = { viewGen, accountUserId: targetAccountUserId };
    const currentMode = normalizeCloudDocAiIndexMode(doc.aiIndexMode);
    const nextMode = resolveNextAiIndexMode(currentMode, getDocAutoIndexed(doc));
    setBusy(true);
    setError(null);
    setOpenMenu(null);
    try {
      const res = await updateCloudDocApi(
        doc.id,
        { aiIndexMode: nextMode },
        ...accountScopeArgs(targetAccountUserId),
      );
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      applyDocsProjection((prev) =>
        prev.map((d) => (d.id === doc.id ? (res?.doc ?? { ...d, aiIndexMode: nextMode }) : d)),
        scope,
      );
      await refreshData();
    } catch (err: unknown) {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentAccountView(viewGen, targetAccountUserId)) setBusy(false);
    }
  };

  const mergeUpdatedSummaryDocs = useCallback((
    updatedDocsList: readonly CloudDocItem[],
    scope?: { viewGen: number; accountUserId: string | null },
  ) => {
    if (updatedDocsList.length === 0) return;
    const byId = new Map(updatedDocsList.map((d) => [d.id, d]));
    applyDocsProjection((prev) => prev.map((d) => byId.get(d.id) ?? d), scope);
  }, [applyDocsProjection]);

  // Bounded schedule aligned with server+daemon queue wait (60m) + execution window (15m) = 75m.
  const QUEUED_SUMMARY_POLL_DELAYS_MS = [2_000, 3_000, 5_000, 5_000, 10_000, 15_000, 20_000] as const;
  const QUEUED_SUMMARY_POLL_SLOW_INTERVAL_MS = 30_000;
  const QUEUED_SUMMARY_POLL_INITIAL_MS = QUEUED_SUMMARY_POLL_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
  const QUEUED_SUMMARY_POLL_MAX_ATTEMPTS =
    QUEUED_SUMMARY_POLL_DELAYS_MS.length
    + Math.ceil(
      Math.max(0, CLOUD_DOC_AUTO_SUMMARY_EXEC_WAIT_WINDOW_MS - QUEUED_SUMMARY_POLL_INITIAL_MS)
      / QUEUED_SUMMARY_POLL_SLOW_INTERVAL_MS,
    );

  const scheduleQueuedSummaryRefresh = useCallback((
    docIds: readonly string[],
    scope?: { viewGen: number; accountUserId: string | null },
  ) => {
    const viewGen = scope?.viewGen ?? accountViewGenRef.current;
    const targetAccountUserId = scope ? scope.accountUserId : effectiveActiveAccountRef.current;
    const byId = new Map(authoritativeDocsRef.current.map((d) => [d.id, d]));
    for (const id of docIds) {
      const existing = byId.get(id);
      pendingSummaryDocsRef.current.set(id, {
        baselineSummary: existing?.aiSummary ?? '',
      });
    }
    queuedSummaryPollAttemptRef.current = 0;
    if (queuedSummaryRefreshTimerRef.current) clearTimeout(queuedSummaryRefreshTimerRef.current);

    const scheduleNext = () => {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      const idx = queuedSummaryPollAttemptRef.current;
      if (pendingSummaryDocsRef.current.size === 0) {
        return;
      }
      if (idx >= QUEUED_SUMMARY_POLL_MAX_ATTEMPTS) {
        const docsById = new Map(authoritativeDocsRef.current.map((d) => [d.id, d]));
        const stillServerPending = [...pendingSummaryDocsRef.current.keys()].some(
          (pendingId) => docsById.get(pendingId)?.aiSummaryPending === true,
        );
        if (!stillServerPending || idx >= QUEUED_SUMMARY_POLL_MAX_ATTEMPTS + 10) {
          pendingSummaryDocsRef.current.clear();
          setSummaryNotice({
            kind: 'error',
            text: t('cloud_docs.ai_summary.doc_timeout', 'AI summary generation timed out — please try again'),
          });
          return;
        }
      }
      const delayMs = idx < QUEUED_SUMMARY_POLL_DELAYS_MS.length
        ? QUEUED_SUMMARY_POLL_DELAYS_MS[idx]!
        : QUEUED_SUMMARY_POLL_SLOW_INTERVAL_MS;
      queuedSummaryPollAttemptRef.current = idx + 1;
      queuedSummaryRefreshTimerRef.current = setTimeout(() => {
        queuedSummaryRefreshTimerRef.current = null;
        if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
        void refreshData().then((freshDocs) => {
          if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
          if (freshDocs) {
            const freshById = new Map(freshDocs.map((d) => [d.id, d]));
            for (const [pendingId, baseline] of [...pendingSummaryDocsRef.current.entries()]) {
              const doc = freshById.get(pendingId);
              if (!doc) {
                if (pendingId !== '__folder_batch__') {
                  pendingSummaryDocsRef.current.delete(pendingId);
                }
                continue;
              }
              const nextSummary = doc.aiSummary ?? '';
              const isResolved = doc.aiSummaryUpToDate !== undefined
                ? (doc.aiSummaryUpToDate && nextSummary.trim().length > 0)
                : (nextSummary.trim().length > 0 && nextSummary !== baseline.baselineSummary);
              if (isResolved) {
                pendingSummaryDocsRef.current.delete(pendingId);
                setRenamingTarget((prev) => {
                  if (!prev || prev.kind !== 'doc' || prev.id !== pendingId) return prev;
                  if (prev.aiSummary !== prev.initialAiSummary) return prev;
                  return { ...prev, aiSummary: nextSummary, initialAiSummary: nextSummary };
                });
                continue;
              }
              if (doc.aiSummaryError === 'timeout') {
                pendingSummaryDocsRef.current.delete(pendingId);
                setSummaryNotice({
                  kind: 'error',
                  text: t('cloud_docs.ai_summary.doc_timeout', 'AI summary generation timed out — please try again'),
                });
              } else if (doc.aiSummaryError === 'failed') {
                pendingSummaryDocsRef.current.delete(pendingId);
                setSummaryNotice({
                  kind: 'error',
                  text: t('cloud_docs.ai_summary.doc_failed', 'AI summary generation failed — please try again'),
                });
              } else if (doc.aiSummaryPending === false) {
                pendingSummaryDocsRef.current.delete(pendingId);
              }
            }
          }
          if (pendingSummaryDocsRef.current.size > 0) {
            scheduleNext();
          }
        });
      }, delayMs);
    };

    scheduleNext();
  }, [isCurrentAccountView, refreshData, t]);

  const handleSummaryActionError = useCallback((err: unknown) => {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const bodyText = err instanceof ApiError ? err.body : '';
    if (rawMsg.includes('compression_model_unavailable') || bodyText.includes('compression_model_unavailable')) {
      setSummaryNotice({
        kind: 'error',
        text: t('cloud_docs.ai_summary.model_unavailable', 'No compression model configured and no online node available'),
      });
      return;
    }
    if (rawMsg.includes('summary_queue_full') || bodyText.includes('summary_queue_full')) {
      setSummaryNotice({
        kind: 'error',
        text: t('cloud_docs.ai_summary.queue_full', 'Online node summary queue is full — please try again shortly'),
      });
      return;
    }
    setError(rawMsg);
  }, [t]);

  const handleGenerateDocSummary = async (docId: string) => {
    if (busy || generatingDocIds.has(docId)) return;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const scope = { viewGen, accountUserId: targetAccountUserId };
    setOpenMenu(null);
    setError(null);
    setSummaryNotice(null);
    setGeneratingDocIds((prev) => {
      const next = new Set(prev);
      next.add(docId);
      return next;
    });
    try {
      const res = await generateCloudDocSummaryApi(docId, ...accountScopeArgs(targetAccountUserId));
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      if (res.doc) {
        mergeUpdatedSummaryDocs([res.doc], scope);
      }
      if (res.status === 'completed') {
        pendingSummaryDocsRef.current.delete(docId);
        if (res.doc) {
          const nextSummary = res.doc.aiSummary ?? '';
          setRenamingTarget((prev) => {
            if (!prev || prev.kind !== 'doc' || prev.id !== docId) return prev;
            if (prev.aiSummary !== prev.initialAiSummary) return prev;
            return { ...prev, aiSummary: nextSummary, initialAiSummary: nextSummary };
          });
        }
        setSummaryNotice({
          kind: 'info',
          text: t('cloud_docs.ai_summary.doc_completed', 'AI summary updated'),
        });
      } else if (res.status === 'skipped_unchanged') {
        pendingSummaryDocsRef.current.delete(docId);
        setSummaryNotice({
          kind: 'info',
          text: t('cloud_docs.ai_summary.doc_unchanged', 'Content unchanged — kept existing AI summary'),
        });
      } else if (res.status === 'queued') {
        setSummaryNotice({
          kind: 'info',
          text: t('cloud_docs.ai_summary.doc_queued', 'Queued AI summary generation on online node'),
        });
        scheduleQueuedSummaryRefresh([docId], scope);
      } else if (res.status === 'skipped_empty') {
        setSummaryNotice({
          kind: 'warn',
          text: t('cloud_docs.ai_summary.doc_empty', 'Document has no extractable text to summarize'),
        });
      }
    } catch (err: unknown) {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      handleSummaryActionError(err);
    } finally {
      if (isCurrentAccountView(viewGen, targetAccountUserId)) {
        setGeneratingDocIds((prev) => {
          if (!prev.has(docId)) return prev;
          const next = new Set(prev);
          next.delete(docId);
          return next;
        });
      }
    }
  };

  const handleGenerateFolderSummaries = async (folderId: string | null) => {
    if (busy || generatingFolderId !== null) return;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const scope = { viewGen, accountUserId: targetAccountUserId };
    setOpenMenu(null);
    setError(null);
    setSummaryNotice(null);
    setGeneratingFolderId(folderId ?? 'root');
    const cursorKey = folderId ?? '__root__';
    try {
      const cursor = folderSummaryCursorRef.current.get(cursorKey) ?? null;
      const res = await generateCloudDocFolderSummariesApi(
        folderId,
        cursor,
        ...accountScopeArgs(targetAccountUserId),
      );
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      if (res.truncated && res.nextCursor) {
        folderSummaryCursorRef.current.set(cursorKey, res.nextCursor);
      } else {
        folderSummaryCursorRef.current.delete(cursorKey);
      }
      if (res.updatedDocs?.length) {
        mergeUpdatedSummaryDocs(res.updatedDocs, scope);
      }
      const total = Number(res.total ?? 0);
      const completed = Number(res.completed ?? 0);
      const queued = Number(res.queued ?? 0);
      const skippedUnchanged = Number(res.skippedUnchanged ?? 0);
      const skippedEmpty = Number(res.skippedEmpty ?? 0);
      const failed = Number(res.failed ?? 0);
      const unavailable = Number(res.unavailable ?? 0);
      const isPureAllUnchanged = completed === 0
        && queued === 0
        && failed === 0
        && unavailable === 0
        && skippedEmpty === 0
        && !res.truncated
        && skippedUnchanged > 0;
      const isNoneEligible = total === 0
        || (
          completed === 0
          && queued === 0
          && skippedUnchanged === 0
          && skippedEmpty === 0
          && failed === 0
          && unavailable === 0
          && !res.truncated
        );

      if (isPureAllUnchanged) {
        setSummaryNotice({
          kind: 'info',
          text: t(
            'cloud_docs.ai_summary.folder_all_unchanged',
            'All {{count}} documents already have up-to-date AI summaries',
            { count: skippedUnchanged },
          ),
        });
      } else if (isNoneEligible) {
        setSummaryNotice({
          kind: 'warn',
          text: t('cloud_docs.ai_summary.folder_none_eligible', 'No documents eligible for summary generation'),
        });
      } else {
        const parts: string[] = [
          t(
            'cloud_docs.ai_summary.folder_result',
            'Summaries updated: {{completed}}, unchanged skipped: {{skipped}}, queued: {{queued}}',
            { completed, skipped: skippedUnchanged, queued },
          ),
        ];
        if (skippedEmpty > 0) {
          parts.push(t('cloud_docs.ai_summary.folder_empty_suffix', 'empty: {{count}}', { count: skippedEmpty }));
        }
        if (failed > 0) {
          parts.push(t('cloud_docs.ai_summary.folder_failed_suffix', 'failed: {{count}}', { count: failed }));
        }
        if (unavailable > 0) {
          parts.push(t('cloud_docs.ai_summary.folder_unavailable_suffix', 'unavailable: {{count}}', { count: unavailable }));
        }
        if (res.truncated) {
          parts.push(t('cloud_docs.ai_summary.folder_truncated_suffix', 'more remaining — click again to continue'));
        }
        const hasIssue = failed > 0 || unavailable > 0 || (completed === 0 && queued === 0);
        setSummaryNotice({
          kind: hasIssue ? 'warn' : 'info',
          text: parts.join(' · '),
        });
        if (queued > 0) {
          scheduleQueuedSummaryRefresh(res.queuedDocIds?.length ? res.queuedDocIds : ['__folder_batch__'], scope);
        }
      }
    } catch (err: unknown) {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      handleSummaryActionError(err);
    } finally {
      if (isCurrentAccountView(viewGen, targetAccountUserId)) {
        setGeneratingFolderId(null);
      }
    }
  };

  const commitPreviewTitleRename = async (explicitRaw?: string) => {
    if (!previewTarget || previewTarget.kind !== 'cloud_doc' || previewTarget.readOnly || !previewTarget.isOwner) return;
    const raw = (explicitRaw ?? previewTitleDraft).trim();
    if (!raw) {
      setPreviewTitleDraft(previewTarget.name);
      return;
    }
    const requiredExt = getCloudDocExt(previewTarget.name);
    const nextName = normalizeCloudDocName(raw, requiredExt || undefined);
    if (!nextName) {
      setPreviewTitleDraft(previewTarget.name);
      return;
    }

    const docId = previewTarget.id;
    const existingEntry = titleSaveQueueRef.current.get(docId);
    const currentEffectiveName = existingEntry && (existingEntry.inFlight || existingEntry.pending)
      ? existingEntry.lastQueuedName
      : previewTarget.name;
    if (nextName === currentEffectiveName) {
      if (!existingEntry?.inFlight && !existingEntry?.pending) {
        setPreviewTitleDraft(previewTarget.name);
      }
      return;
    }

    const intent: TitleSaveIntent = {
      name: nextName,
      fallbackMime: previewTarget.mimeType,
      editGen: activePreviewRef.current.editGen,
    };

    const entry: TitleSaveQueueEntry = existingEntry ?? {
      inFlight: false,
      activeIntent: null,
      lastQueuedName: nextName,
      pending: null,
    };
    entry.lastQueuedName = nextName;
    entry.pending = intent;
    titleSaveQueueRef.current.set(docId, entry);

    if (savedStatusTimerRef.current) {
      clearTimeout(savedStatusTimerRef.current);
      savedStatusTimerRef.current = null;
    }
    setPreviewTitleStatus('saving');
    setError(null);

    if (entry.inFlight) return;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const scope = { viewGen, accountUserId: targetAccountUserId };
    entry.inFlight = true;

    try {
      while (entry.pending) {
        if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
        const currentIntent = entry.pending;
        entry.pending = null;
        entry.activeIntent = currentIntent;
        if (activePreviewRef.current.docId === docId) {
          setPreviewTitleStatus('saving');
        }
        const res = await updateCloudDocApi(
          docId,
          { name: currentIntent.name },
          ...accountScopeArgs(targetAccountUserId),
        );
        if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
        const finalName = res?.doc?.name || currentIntent.name;
        const finalMime = res?.doc?.mimeType || currentIntent.fallbackMime;

        applyDocsProjection((prev) =>
          prev.map((d) => (d.id === docId ? (res?.doc ?? { ...d, name: finalName, mimeType: finalMime }) : d)),
          scope,
        );
        setRecentItems((prev) => prev.map((r) => (
          r.cloudDocId === docId ? { ...r, title: finalName, mimeType: finalMime } : r
        )));
        setPreviewTarget((prev) => (
          prev && prev.kind === 'cloud_doc' && prev.id === docId
            ? { ...prev, name: finalName, mimeType: finalMime }
            : prev
        ));

        const sameDocActive = activePreviewRef.current.docId === docId;
        const hasMorePending = entry.pending !== null;
        const noNewerLocalEdit = activePreviewRef.current.editGen === currentIntent.editGen;
        if (sameDocActive && !hasMorePending && noNewerLocalEdit) {
          setPreviewTitleDraft(finalName);
          setPreviewTitleStatus('saved');
          if (savedStatusTimerRef.current) clearTimeout(savedStatusTimerRef.current);
          const timerDocId = docId;
          const timerEditGen = currentIntent.editGen;
          savedStatusTimerRef.current = setTimeout(() => {
            if (
              isCurrentAccountView(viewGen, targetAccountUserId)
              && activePreviewRef.current.docId === timerDocId
              && activePreviewRef.current.editGen === timerEditGen
            ) {
              setPreviewTitleStatus('idle');
            }
          }, 1800);
        } else if (sameDocActive && !hasMorePending && !noNewerLocalEdit) {
          setPreviewTitleStatus('idle');
        }
      }
    } catch (err: unknown) {
      entry.pending = null;
      entry.activeIntent = null;
      entry.lastQueuedName = '';
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      if (activePreviewRef.current.docId === docId) {
        setPreviewTitleStatus('idle');
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      entry.inFlight = false;
      entry.activeIntent = null;
      if (!entry.pending) {
        titleSaveQueueRef.current.delete(docId);
      }
    }
  };

  const handleMoveSubmit = async (e: Event) => {
    e.preventDefault();
    if (!movingTarget || busy) return;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const scope = { viewGen, accountUserId: targetAccountUserId };
    setBusy(true);
    setError(null);
    try {
      if (movingTarget.kind === 'shared-folder') {
        const folder = sharedFolderMap.get(movingTarget.id) ?? null;
        const allowedTargets = folder ? getMovableSharedFolderTargets(folder) : [];
        if (!movingFolderTargetId || !allowedTargets.some((c) => c.id === movingFolderTargetId)) return;
        const res = await updateCloudDocFolderApi(
          movingTarget.id,
          { parentId: movingFolderTargetId },
          ...accountScopeArgs(targetAccountUserId),
        );
        if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
        setSharedFolders((prev) => prev.map((f) => (
          f.id === movingTarget.id ? { ...f, parentId: res?.folder?.parentId ?? movingFolderTargetId } : f
        )));
      } else if (movingTarget.kind === 'shared-doc') {
        const sharedDoc = sharedDocs.find((d) => d.id === movingTarget.id) ?? null;
        const allowedTargets = sharedDoc ? editableSharedFolders.filter((f) => f.userId === sharedDoc.userId) : [];
        if (!movingFolderTargetId || !allowedTargets.some((f) => f.id === movingFolderTargetId)) return;
        const res = await updateCloudDocApi(
          movingTarget.id,
          { folderId: movingFolderTargetId },
          ...accountScopeArgs(targetAccountUserId),
        );
        if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
        setSharedDocs((prev) => prev.map((d) => (
          d.id === movingTarget.id ? { ...d, ...(res?.doc ?? {}), folderId: res?.doc?.folderId ?? movingFolderTargetId } : d
        )));
      } else {
        const nextFolderId = movingFolderTargetId || null;
        const ownedDoc = docs.find((d) => d.id === movingTarget.id) ?? null;
        const res = await updateCloudDocApi(
          movingTarget.id,
          { folderId: nextFolderId },
          ...accountScopeArgs(targetAccountUserId),
        );
        if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
        const targetSharedFolder = nextFolderId ? sharedFolderMap.get(nextFolderId) ?? null : null;
        const movedCrossOwner = Boolean(
          targetSharedFolder && ownedDoc && (res?.doc?.userId ?? targetSharedFolder.userId) !== ownedDoc.userId,
        );
        if (movedCrossOwner) {
          applyDocsProjection((prev) => prev.filter((d) => d.id !== movingTarget.id), scope);
          if (res?.doc && targetSharedFolder) {
            setSharedDocs((prev) => [
              ...prev.filter((d) => d.id !== res.doc.id),
              buildSharedFolderDocItem(res.doc, targetSharedFolder),
            ]);
          }
        } else {
          applyDocsProjection((prev) =>
            prev.map((d) => (d.id === movingTarget.id ? (res?.doc ?? { ...d, folderId: nextFolderId }) : d)),
            scope,
          );
        }
      }
      setMovingTarget(null);
      setMovingFolderTargetId('');
      await refreshData();
    } catch (err: unknown) {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentAccountView(viewGen, targetAccountUserId)) setBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmDelete || busy) return;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const scope = { viewGen, accountUserId: targetAccountUserId };
    setBusy(true);
    setError(null);
    try {
      if (confirmDelete.kind === 'folder') {
        await deleteCloudDocFolderApi(confirmDelete.id, ...accountScopeArgs(targetAccountUserId));
        if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
        invalidateDocsAuthority(scope);
        if (currentFolderId === confirmDelete.id) {
          setCurrentFolderId(null);
        }
      } else {
        await deleteCloudDocApi(confirmDelete.id, ...accountScopeArgs(targetAccountUserId));
        if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
        applyDocsProjection((prev) => prev.filter((d) => d.id !== confirmDelete.id), scope);
      }
      setConfirmDelete(null);
      await refreshData();
    } catch (err: unknown) {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentAccountView(viewGen, targetAccountUserId)) setBusy(false);
    }
  };

  const handleDeleteRecent = async (recentId: string) => {
    if (busy) return;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    setBusy(true);
    setError(null);
    try {
      await deleteRecentDocumentApi(recentId, ...accountScopeArgs(targetAccountUserId));
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      if (recentBlockedNotice?.id === recentId) {
        setRecentBlockedNotice(null);
      }
      setRecentItems((prev) => prev.filter((item) => item.id !== recentId));
    } catch (err: unknown) {
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentAccountView(viewGen, targetAccountUserId)) setBusy(false);
    }
  };

  const handleOpenRecentItem = (item: RecentDocumentItem) => {
    setRecentBlockedNotice(null);
    if (!item.accessible || (item.sourceKind === 'server_file' && !item.serverOnline)) {
      setRecentBlockedNotice(item);
      return;
    }
    if (item.sourceKind === 'cloud_doc' && item.cloudDocId) {
      const ownDoc = docs.find((d) => d.id === item.cloudDocId);
      const sharedDoc = sharedDocs.find((sd) => sd.id === item.cloudDocId);
      const isOwned = Boolean(ownDoc) || (!sharedDoc && item.role !== 'viewer');
      const readOnly = ownDoc
        ? false
        : item.role
          ? item.role !== 'editor'
          : sharedDoc
            ? sharedDoc.role !== 'editor'
            : false;
      openPreview({
        kind: 'cloud_doc',
        id: item.cloudDocId,
        name: item.title,
        mimeType: item.mimeType,
        readOnly,
        allowDownload: item.allowDownload !== false,
        isOwner: isOwned,
      });
      return;
    }
    if (item.sourceKind === 'server_file' && item.serverId && item.filePath) {
      openPreview({
        kind: 'server_file',
        recentId: item.id,
        serverId: item.serverId,
        serverName: item.serverName,
        sessionName: item.sessionName,
        path: item.filePath,
        title: item.title,
        mimeType: item.mimeType,
        readOnly: item.role ? item.role !== 'editor' : false,
      });
    }
  };

  const handleOpenCloudDoc = (doc: CloudDocItem) => {
    setRecentBlockedNotice(null);
    setOpenMenu(null);
    openPreview({
      kind: 'cloud_doc',
      id: doc.id,
      name: doc.name,
      mimeType: doc.mimeType,
      readOnly: false,
      allowDownload: true,
      isOwner: true,
    });
  };

  const handleOpenSharedCloudDoc = (doc: SharedCloudDocItem) => {
    setRecentBlockedNotice(null);
    setOpenMenu(null);
    openPreview({
      kind: 'cloud_doc',
      id: doc.id,
      name: doc.name,
      mimeType: doc.mimeType,
      readOnly: doc.role !== 'editor',
      allowDownload: doc.allowDownload,
      isOwner: false,
    });
  };

  const isCurrentShareTarget = (seq: number, kind: CloudDocShareTargetKind, id: string): boolean => (
    mountedRef.current
    && shareSeqRef.current === seq
    && shareTargetRef.current?.kind === kind
    && shareTargetRef.current?.id === id
  );

  function closeShareDialog() {
    shareSeqRef.current += 1;
    shareAbortRef.current?.abort();
    shareAbortRef.current = null;
    shareTargetRef.current = null;
    setShareTarget(null);
    setShareList([]);
    setShareLoading(false);
    setShareSubmitting(false);
  }

  const handleDownloadCloudDoc = async (docId: string, filename: string) => {
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    try {
      await downloadCloudDocApi(docId, filename, ...accountScopeArgs(targetAccountUserId));
    } catch (err: unknown) {
      if (isFileUploadCanceled(err)) return;
      if (!isCurrentAccountView(viewGen, targetAccountUserId)) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const openShareDialog = async (kind: CloudDocShareTargetKind, id: string, name: string) => {
    setOpenMenu(null);
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const seq = ++shareSeqRef.current;
    shareAbortRef.current?.abort();
    const controller = new AbortController();
    shareAbortRef.current = controller;
    const nextTarget = { kind, id, name };
    shareTargetRef.current = nextTarget;

    setShareTarget(nextTarget);
    setShareList([]);
    setShareLoading(true);
    setShareSubmitting(false);
    setError(null);
    try {
      const [sharesRes, teamsRes] = await Promise.all([
        listCloudDocSharesApi(kind, id, signalOrScope(targetAccountUserId, controller.signal)),
        listCloudDocTeamsApi({ signal: controller.signal, ...accountScopeOpt(targetAccountUserId) }).catch(() => ({ teams })),
      ]);
      if (!isCurrentShareTarget(seq, kind, id) || !isCurrentAccountView(viewGen, targetAccountUserId) || controller.signal.aborted) return;
      setShareList(sharesRes.shares);
      setTeams(teamsRes.teams);
      if (teamsRes.teams.length > 0 && !shareTeamId) {
        setShareTeamId(teamsRes.teams[0]!.id);
      }
      if (teamsRes.teams.length === 0) {
        setShareMode('user');
      }
    } catch (err: unknown) {
      if (!isCurrentShareTarget(seq, kind, id) || !isCurrentAccountView(viewGen, targetAccountUserId) || controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentShareTarget(seq, kind, id) && isCurrentAccountView(viewGen, targetAccountUserId)) {
        setShareLoading(false);
      }
    }
  };

  const handleCreateShare = async (e: Event) => {
    e.preventDefault();
    const target = shareTargetRef.current ?? shareTarget;
    if (!target || shareSubmitting) return;
    if (shareMode === 'team' && !shareTeamId) return;
    if (shareMode === 'user' && !shareUsername.trim()) return;

    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const seq = shareSeqRef.current;
    const controller = shareAbortRef.current;
    setShareSubmitting(true);
    setError(null);
    try {
      await upsertCloudDocShareApi(
        {
          targetKind: target.kind,
          targetId: target.id,
          shareMode,
          targetTeamId: shareMode === 'team' ? shareTeamId : undefined,
          targetUsername: shareMode === 'user' ? shareUsername.trim() : undefined,
          role: shareRole,
          allowDownload: shareAllowDownload,
        },
        signalOrScope(targetAccountUserId, controller?.signal),
      );
      if (!isCurrentShareTarget(seq, target.kind, target.id) || !isCurrentAccountView(viewGen, targetAccountUserId) || controller?.signal.aborted) return;
      const res = await listCloudDocSharesApi(
        target.kind,
        target.id,
        signalOrScope(targetAccountUserId, controller?.signal),
      );
      if (!isCurrentShareTarget(seq, target.kind, target.id) || !isCurrentAccountView(viewGen, targetAccountUserId) || controller?.signal.aborted) return;
      setShareList(res.shares);
      setShareUsername('');
    } catch (err: unknown) {
      if (!isCurrentShareTarget(seq, target.kind, target.id) || !isCurrentAccountView(viewGen, targetAccountUserId) || controller?.signal.aborted) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentShareTarget(seq, target.kind, target.id) && isCurrentAccountView(viewGen, targetAccountUserId)) {
        setShareSubmitting(false);
      }
    }
  };

  const handleRevokeShare = async (shareId: string) => {
    const target = shareTargetRef.current ?? shareTarget;
    if (!target || shareSubmitting) return;
    const targetAccountUserId = effectiveActiveAccountRef.current;
    const viewGen = accountViewGenRef.current;
    const seq = shareSeqRef.current;
    const controller = shareAbortRef.current;
    setShareSubmitting(true);
    setError(null);
    try {
      await revokeCloudDocShareApi(
        shareId,
        signalOrScope(targetAccountUserId, controller?.signal),
      );
      if (!isCurrentShareTarget(seq, target.kind, target.id) || !isCurrentAccountView(viewGen, targetAccountUserId) || controller?.signal.aborted) return;
      setShareList((prev) => prev.filter((s) => s.id !== shareId));
    } catch (err: unknown) {
      if (!isCurrentShareTarget(seq, target.kind, target.id) || !isCurrentAccountView(viewGen, targetAccountUserId) || controller?.signal.aborted) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrentShareTarget(seq, target.kind, target.id) && isCurrentAccountView(viewGen, targetAccountUserId)) {
        setShareSubmitting(false);
      }
    }
  };

  const renderShareModal = () => {
    if (!shareTarget) return null;
    return (
      <div
        class="cloud-docs-modal-backdrop"
        role="dialog"
        aria-modal="true"
        onClick={(e) => {
          if (e.target === e.currentTarget) closeShareDialog();
        }}
      >
        <div class="cloud-docs-share-panel" data-testid="cloud-docs-share-panel">
          <div class="cloud-docs-share-head">
            <span class="cloud-docs-share-title">
              <ShareIcon />
              <span>{t('cloud_docs.share.title', 'Share "{{name}}"', { name: shareTarget.name })}</span>
            </span>
            <button
              type="button"
              class="cloud-docs-icon-btn"
              data-testid="cloud-docs-share-close"
              onClick={closeShareDialog}
              aria-label={t('window.close', 'Close')}
            >
              <CloseIcon />
            </button>
          </div>
          <form class="cloud-docs-share-form" onSubmit={(e) => void handleCreateShare(e)}>
            <select
              class="cloud-docs-input"
              data-testid="cloud-docs-share-mode-select"
              value={shareMode}
              onInput={(e) => setShareMode((e.currentTarget as HTMLSelectElement).value as CloudDocShareMode)}
              onChange={(e) => setShareMode((e.currentTarget as HTMLSelectElement).value as CloudDocShareMode)}
            >
              <option value="team">{t('cloud_docs.share.mode_team', 'Node Group (Team)')}</option>
              <option value="user">{t('cloud_docs.share.mode_user', 'User')}</option>
            </select>
            {shareMode === 'team' ? (
              teams.length > 0 ? (
                <select
                  class="cloud-docs-input"
                  data-testid="cloud-docs-share-team-select"
                  value={shareTeamId}
                  onInput={(e) => setShareTeamId((e.currentTarget as HTMLSelectElement).value)}
                  onChange={(e) => setShareTeamId((e.currentTarget as HTMLSelectElement).value)}
                >
                  {teams.map((tm) => (
                    <option key={tm.id} value={tm.id}>{tm.name}</option>
                  ))}
                </select>
              ) : (
                <span class="cloud-docs-share-hint" data-testid="cloud-docs-share-no-teams">
                  {t('cloud_docs.share.no_teams', 'No controlled-node groups available')}
                </span>
              )
            ) : (
              <input
                type="text"
                class="cloud-docs-input"
                data-testid="cloud-docs-share-user-input"
                placeholder={t('cloud_docs.share.user_placeholder', 'Username or user ID')}
                value={shareUsername}
                onInput={(e) => setShareUsername((e.currentTarget as HTMLInputElement).value)}
              />
            )}
            <select
              class="cloud-docs-input"
              data-testid="cloud-docs-share-role-select"
              value={shareRole}
              onInput={(e) => setShareRole((e.currentTarget as HTMLSelectElement).value as CloudDocShareRole)}
              onChange={(e) => setShareRole((e.currentTarget as HTMLSelectElement).value as CloudDocShareRole)}
            >
              <option value="viewer">{t('cloud_docs.share.role_viewer', 'Viewer')}</option>
              <option value="editor">{t('cloud_docs.share.role_editor', 'Editor')}</option>
            </select>
            <label class="cloud-docs-share-checkbox">
              <input
                type="checkbox"
                data-testid="cloud-docs-share-download-checkbox"
                checked={shareAllowDownload}
                onInput={(e) => setShareAllowDownload((e.currentTarget as HTMLInputElement).checked)}
                onChange={(e) => setShareAllowDownload((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{t('cloud_docs.share.allow_download', 'Allow Download')}</span>
            </label>
            <button
              type="submit"
              class="cloud-docs-btn is-primary"
              data-testid="cloud-docs-share-submit"
              disabled={busy || shareSubmitting || (shareMode === 'team' ? !shareTeamId : !shareUsername.trim())}
            >
              {t('cloud_docs.share.submit', 'Share')}
            </button>
          </form>
          {shareLoading ? (
            <div class="cloud-docs-share-hint">{t('common.loading', 'Loading...')}</div>
          ) : shareList.length > 0 && (
            <div class="cloud-docs-share-list" data-testid="cloud-docs-share-list">
              {shareList.map((s) => (
                <div key={s.id} class="cloud-docs-share-item" data-testid={`cloud-doc-share-item-${s.id}`}>
                  <span class="cloud-docs-share-principal">
                    <PrincipalIcon mode={s.shareMode} />
                    <span>
                      {s.shareMode === 'team'
                        ? (s.targetTeamName || s.targetTeamId)
                        : (s.targetUserName || s.targetUserUsername || s.targetUserId)}
                      {' · '}
                      {s.role === 'editor'
                        ? t('cloud_docs.share.role_editor', 'Editor')
                        : t('cloud_docs.share.role_viewer', 'Viewer')}
                      {!s.allowDownload ? ` · ${t('cloud_docs.share.no_download', 'No Download')}` : ''}
                    </span>
                  </span>
                  <button
                    type="button"
                    class="cloud-docs-btn is-danger"
                    data-testid={`revoke-cloud-share-${s.id}`}
                    onClick={() => void handleRevokeShare(s.id)}
                    disabled={busy || shareSubmitting}
                  >
                    {t('cloud_docs.share.revoke', 'Revoke')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderContextMenu = () => {
    if (!contextMenu) return null;
    const { target, x, y } = contextMenu;
    const runAction = (fn: () => void) => {
      setContextMenu(null);
      fn();
    };

    const renderOwnedDocItems = (doc: CloudDocItem) => (
      <>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-open"
          onClick={() => runAction(() => handleOpenCloudDoc(doc))}
        >
          <OpenDocIcon />
          <span>{t('cloud_docs.actions.edit', 'Edit')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-quote"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => runAction(() => handleQuoteTarget({
            kind: 'cloud_doc',
            docId: doc.id,
            name: doc.name,
            mimeType: doc.mimeType,
          }))}
        >
          <QuoteIcon />
          <span>{t('cloud_docs.actions.quote', 'Quote')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-download"
          onClick={() => runAction(() => { void handleDownloadCloudDoc(doc.id, doc.name); })}
        >
          <DownloadIcon />
          <span>{t('cloud_docs.actions.download', 'Download')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-share"
          onClick={() => runAction(() => { void openShareDialog('doc', doc.id, doc.name); })}
        >
          <ShareIcon />
          <span>{t('cloud_docs.actions.share', 'Share')}</span>
        </button>
        <div class="cloud-docs-context-divider" role="separator" />
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-rename"
          disabled={busy}
          onClick={() => runAction(() => setRenamingTarget({
            kind: 'doc',
            id: doc.id,
            value: doc.name,
            aiSummary: doc.aiSummary ?? '',
            initialAiSummary: doc.aiSummary ?? '',
          }))}
        >
          <PencilIcon />
          <span>{t('cloud_docs.actions.rename', 'Rename')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-ai-index"
          disabled={busy}
          onClick={() => runAction(() => { void handleToggleDocAiIndex(doc); })}
        >
          <span>{getAiIndexToggleLabel(normalizeCloudDocAiIndexMode(doc.aiIndexMode), getDocAutoIndexed(doc))}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-mount"
          onClick={() => runAction(() => {
            openMemoryCenterPanel({
              tab: 'knowledge',
              projectKey: mountContext?.projectKey ?? null,
              canonicalProjectKey: mountContext?.canonicalProjectKey ?? null,
              sessionName: mountContext?.sessionName ?? null,
              parentSession: mountContext?.parentSession ?? null,
              serverId: mountContext?.serverId ?? null,
              sharedSession: mountContext?.sharedSession ?? false,
              scopeType: mountContext?.projectKey ? 'project' : undefined,
              accountUserId: effectiveActiveAccountRef.current ?? null,
              pendingMountTarget: {
                targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC,
                targetId: doc.id,
                targetName: doc.name,
              },
            });
          })}
        >
          <span>{t('cloud_docs.actions.mount_to_scope')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-generate-summary"
          disabled={busy || generatingDocIds.has(doc.id)}
          onClick={() => runAction(() => { void handleGenerateDocSummary(doc.id); })}
        >
          <SparklesIcon />
          <span>{t('cloud_docs.ai_summary.generate_doc', 'Generate / Update AI Summary')}</span>
        </button>
        <button type="button" role="menuitem" class="cloud-docs-popover-item" data-testid="cloud-docs-ctx-reindex-doc" disabled={busy} onClick={() => runAction(() => { void runCloudDocReindexWithNotice(doc.id, t, setSummaryNotice, () => setKnowledgeTick((n) => n + 1), effectiveActiveAccountRef.current ?? 'primary'); })}>
          <RefreshIcon />
          <span>{t('cloud_docs.knowledge_search.reindex_doc', 'Rebuild Vector Index')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-move"
          disabled={busy}
          onClick={() => runAction(() => {
            setMovingTarget({ kind: 'doc', id: doc.id });
            setMovingFolderTargetId(doc.folderId ?? '');
          })}
        >
          <MoveFolderIcon />
          <span>{t('cloud_docs.actions.move', 'Move')}</span>
        </button>
        <div class="cloud-docs-context-divider" role="separator" />
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item is-danger"
          data-testid="cloud-docs-ctx-delete"
          disabled={busy}
          onClick={() => runAction(() => setConfirmDelete({ kind: 'doc', id: doc.id, name: doc.name }))}
        >
          <TrashIcon />
          <span>{t('common.delete', 'Delete')}</span>
        </button>
      </>
    );

    const renderOwnedFolderItems = (folder: CloudDocFolder) => (
      <>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-open"
          onClick={() => runAction(() => setCurrentFolderId(folder.id))}
        >
          <OpenDocIcon />
          <span>{t('cloud_docs.actions.open', 'Open')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-share"
          onClick={() => runAction(() => { void openShareDialog('folder', folder.id, folder.name); })}
        >
          <ShareIcon />
          <span>{t('cloud_docs.actions.share', 'Share')}</span>
        </button>
        <div class="cloud-docs-context-divider" role="separator" />
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-rename"
          disabled={busy}
          onClick={() => runAction(() => setRenamingTarget({ kind: 'folder', id: folder.id, value: folder.name }))}
        >
          <PencilIcon />
          <span>{t('cloud_docs.actions.rename', 'Rename')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-ai-index"
          disabled={busy}
          onClick={() => runAction(() => { void handleToggleFolderAiIndex(folder); })}
        >
          <span>{getAiIndexToggleLabel(normalizeCloudDocAiIndexMode(folder.aiIndexMode), getFolderAutoIndexed(folder))}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-mount"
          onClick={() => runAction(() => {
            openMemoryCenterPanel({
              tab: 'knowledge',
              projectKey: mountContext?.projectKey ?? null,
              canonicalProjectKey: mountContext?.canonicalProjectKey ?? null,
              sessionName: mountContext?.sessionName ?? null,
              parentSession: mountContext?.parentSession ?? null,
              serverId: mountContext?.serverId ?? null,
              sharedSession: mountContext?.sharedSession ?? false,
              scopeType: mountContext?.projectKey ? 'project' : undefined,
              accountUserId: effectiveActiveAccountRef.current ?? null,
              pendingMountTarget: {
                targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
                targetId: folder.id,
                targetName: folder.name,
              },
            });
          })}
        >
          <span>{t('cloud_docs.actions.mount_to_scope')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-generate-folder-summaries"
          disabled={busy || generatingFolderId !== null}
          onClick={() => runAction(() => { void handleGenerateFolderSummaries(folder.id); })}
        >
          <SparklesIcon />
          <span>{t('cloud_docs.ai_summary.generate_folder', 'Generate / Update Folder Summaries')}</span>
        </button>
        <button type="button" role="menuitem" class="cloud-docs-popover-item" data-testid="cloud-docs-ctx-generate-wiki" disabled={busy} onClick={() => runAction(() => { void runCloudDocFolderWikiWithNotice(folder.id, t, setSummaryNotice, async (id) => { setKnowledgeTick((n) => n + 1); await refreshData(); handleOpenDocFromMiniChat(id); }, effectiveActiveAccountRef.current ?? 'primary'); })}>
          <OpenDocIcon />
          <span>{t('cloud_docs.knowledge_search.generate_wiki', 'Generate Folder Wiki')}</span>
        </button>
        <div class="cloud-docs-context-divider" role="separator" />
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item is-danger"
          data-testid="cloud-docs-ctx-delete"
          disabled={busy}
          onClick={() => runAction(() => setConfirmDelete({ kind: 'folder', id: folder.id, name: folder.name }))}
        >
          <TrashIcon />
          <span>{t('common.delete', 'Delete')}</span>
        </button>
      </>
    );

    const renderSharedDocItems = (doc: SharedCloudDocItem) => {
      const sameOwnerFolders = doc.role === 'editor'
        ? editableSharedFolders.filter((f) => f.userId === doc.userId)
        : [];
      return (
      <>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-open"
          onClick={() => runAction(() => handleOpenSharedCloudDoc(doc))}
        >
          <OpenDocIcon />
          <span>
            {doc.role === 'editor'
              ? t('cloud_docs.actions.edit', 'Edit')
              : t('cloud_docs.actions.view', 'View')}
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-quote"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => runAction(() => handleQuoteTarget({
            kind: 'cloud_doc',
            docId: doc.id,
            name: doc.name,
            mimeType: doc.mimeType,
          }))}
        >
          <QuoteIcon />
          <span>{t('cloud_docs.actions.quote', 'Quote')}</span>
        </button>
        {doc.allowDownload && (
          <button
            type="button"
            role="menuitem"
            class="cloud-docs-popover-item"
            data-testid="cloud-docs-ctx-download"
            onClick={() => runAction(() => { void handleDownloadCloudDoc(doc.id, doc.name); })}
          >
            <DownloadIcon />
            <span>{t('cloud_docs.actions.download', 'Download')}</span>
          </button>
        )}
        {doc.role === 'editor' && (
          <>
            <div class="cloud-docs-context-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              class="cloud-docs-popover-item"
              data-testid="cloud-docs-ctx-rename"
              disabled={busy}
              onClick={() => runAction(() => setRenamingTarget({
                kind: 'doc',
                id: doc.id,
                value: doc.name,
                aiSummary: doc.aiSummary ?? '',
                initialAiSummary: doc.aiSummary ?? '',
                shared: true,
              }))}
            >
              <PencilIcon />
              <span>{t('cloud_docs.actions.rename', 'Rename')}</span>
            </button>
            {sameOwnerFolders.length > 0 && (
              <button
                type="button"
                role="menuitem"
                class="cloud-docs-popover-item"
                data-testid="cloud-docs-ctx-move"
                disabled={busy}
                onClick={() => runAction(() => {
                  setMovingTarget({ kind: 'shared-doc', id: doc.id });
                  setMovingFolderTargetId(resolveInitialSharedMoveTargetId(doc.folderId, sameOwnerFolders));
                })}
              >
                <MoveFolderIcon />
                <span>{t('cloud_docs.actions.move', 'Move')}</span>
              </button>
            )}
          </>
        )}
      </>
      );
    };

    const renderSharedFolderItems = (folder: SharedCloudFolderItem) => {
      const movableTargets = folder.role === 'editor' ? getMovableSharedFolderTargets(folder) : [];
      return (
      <>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-open"
          onClick={() => runAction(() => setSharedCurrentFolderId(folder.id))}
        >
          <OpenDocIcon />
          <span>{t('cloud_docs.actions.open', 'Open')}</span>
        </button>
        {folder.role === 'editor' && (
          <>
            <div class="cloud-docs-context-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              class="cloud-docs-popover-item"
              data-testid="cloud-docs-ctx-rename"
              disabled={busy}
              onClick={() => runAction(() => setRenamingTarget({ kind: 'folder', id: folder.id, value: folder.name, shared: true }))}
            >
              <PencilIcon />
              <span>{t('cloud_docs.actions.rename', 'Rename')}</span>
            </button>
            {movableTargets.length > 0 && (
              <button
                type="button"
                role="menuitem"
                class="cloud-docs-popover-item"
                data-testid="cloud-docs-ctx-move"
                disabled={busy}
                onClick={() => runAction(() => {
                  setMovingTarget({ kind: 'shared-folder', id: folder.id });
                  setMovingFolderTargetId(resolveInitialSharedMoveTargetId(folder.parentId, movableTargets));
                })}
              >
                <MoveFolderIcon />
                <span>{t('cloud_docs.actions.move', 'Move')}</span>
              </button>
            )}
          </>
        )}
      </>
      );
    };

    const renderRecentDocItems = (item: RecentDocumentItem) => {
      const isOwnedCloudDoc = Boolean(
        item.sourceKind === 'cloud_doc'
        && item.cloudDocId
        && docs.some((d) => d.id === item.cloudDocId),
      );
      const ownedDoc = isOwnedCloudDoc ? docs.find((d) => d.id === item.cloudDocId) ?? null : null;
      const canEdit = item.role ? item.role === 'editor' : item.openMode === 'edit';
      const canDownloadCloud = Boolean(
        item.sourceKind === 'cloud_doc'
        && item.cloudDocId
        && item.accessible
        && item.allowDownload !== false,
      );
      const quoteTarget = buildRecentQuoteTarget(item);
      return (
        <>
          <button
            type="button"
            role="menuitem"
            class="cloud-docs-popover-item"
            data-testid="cloud-docs-ctx-open"
            onClick={() => runAction(() => handleOpenRecentItem(item))}
          >
            <OpenDocIcon />
            <span>
              {canEdit
                ? t('cloud_docs.actions.edit', 'Edit')
                : item.role === 'viewer' || item.openMode === 'view'
                  ? t('cloud_docs.actions.view', 'View')
                  : t('cloud_docs.actions.open', 'Open')}
            </span>
          </button>
          {quoteTarget && (
            <button
              type="button"
              role="menuitem"
              class="cloud-docs-popover-item"
              data-testid="cloud-docs-ctx-quote"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runAction(() => handleQuoteTarget(quoteTarget))}
            >
              <QuoteIcon />
              <span>{t('cloud_docs.actions.quote', 'Quote')}</span>
            </button>
          )}
          {canDownloadCloud && item.cloudDocId && (
            <button
              type="button"
              role="menuitem"
              class="cloud-docs-popover-item"
              data-testid="cloud-docs-ctx-download"
              onClick={() => runAction(() => { void handleDownloadCloudDoc(item.cloudDocId!, item.title); })}
            >
              <DownloadIcon />
              <span>{t('cloud_docs.actions.download', 'Download')}</span>
            </button>
          )}
          {ownedDoc && (
            <button
              type="button"
              role="menuitem"
              class="cloud-docs-popover-item"
              data-testid="cloud-docs-ctx-share"
              onClick={() => runAction(() => { void openShareDialog('doc', ownedDoc.id, ownedDoc.name); })}
            >
              <ShareIcon />
              <span>{t('cloud_docs.actions.share', 'Share')}</span>
            </button>
          )}
          <div class="cloud-docs-context-divider" role="separator" />
          <button
            type="button"
            role="menuitem"
            class="cloud-docs-popover-item is-danger"
            data-testid="cloud-docs-ctx-remove-recent"
            disabled={busy}
            onClick={() => runAction(() => { void handleDeleteRecent(item.id); })}
          >
            <CloseIcon size={13} />
            <span>{t('cloud_docs.actions.remove_recent', 'Remove from Recent')}</span>
          </button>
        </>
      );
    };

    const renderCanvasItems = () => (
      <>
        {(activeTab !== 'shared' || canEditActiveSharedFolder) && (
          <>
            <button
              type="button"
              role="menuitem"
              class="cloud-docs-popover-item"
              data-testid="cloud-docs-ctx-new-md"
              disabled={busy}
              onClick={() => runAction(() => { void handleCreateBlankInstant('md'); })}
            >
              <DocKindIcon name="new.md" size={14} />
              <span>{t('cloud_docs.gallery.blank_md', 'Blank Markdown')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="cloud-docs-popover-item"
              data-testid="cloud-docs-ctx-new-docx"
              disabled={busy}
              onClick={() => runAction(() => { void handleCreateBlankInstant('docx'); })}
            >
              <DocKindIcon name="new.docx" size={14} />
              <span>{t('cloud_docs.gallery.blank_docx', 'Blank document')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="cloud-docs-popover-item"
              data-testid="cloud-docs-ctx-new-xlsx"
              disabled={busy}
              onClick={() => runAction(() => { void handleCreateBlankInstant('xlsx'); })}
            >
              <DocKindIcon name="new.xlsx" size={14} />
              <span>{t('cloud_docs.gallery.blank_xlsx', 'Blank spreadsheet')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="cloud-docs-popover-item"
              data-testid="cloud-docs-ctx-new-pptx"
              disabled={busy}
              onClick={() => runAction(() => { void handleCreateBlankInstant('pptx'); })}
            >
              <DocKindIcon name="new.pptx" size={14} />
              <span>{t('cloud_docs.gallery.blank_pptx', 'Blank presentation')}</span>
            </button>
            {(activeTab === 'my_docs' || canEditActiveSharedFolder) && (
              <button
                type="button"
                role="menuitem"
                class="cloud-docs-popover-item"
                data-testid="cloud-docs-ctx-new-folder"
                disabled={busy}
                onClick={() => runAction(() => setNewFolderMode(true))}
              >
                <FolderPlusIcon />
                <span>{t('cloud_docs.actions.new_folder', 'New Folder')}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              class="cloud-docs-popover-item"
              data-testid="cloud-docs-ctx-upload"
              disabled={busy}
              onClick={() => runAction(() => fileInputRef.current?.click())}
            >
              <UploadIcon />
              <span>{t('cloud_docs.actions.upload', 'Upload')}</span>
            </button>
            <div class="cloud-docs-context-divider" role="separator" />
          </>
        )}
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-toggle-view"
          onClick={() => runAction(() => setViewMode((prev) => (prev === 'grid' ? 'list' : 'grid')))}
        >
          {viewMode === 'grid' ? <ViewListIcon /> : <ViewGridIcon />}
          <span>
            {viewMode === 'grid'
              ? t('cloud_docs.view.list', 'List view')
              : t('cloud_docs.view.grid', 'Grid view')}
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          class="cloud-docs-popover-item"
          data-testid="cloud-docs-ctx-refresh"
          disabled={loading || busy}
          onClick={() => runAction(() => { void refreshData(); })}
        >
          <RefreshIcon />
          <span>{t('common.refresh', 'Refresh')}</span>
        </button>
      </>
    );

    return (
      <div
        ref={contextMenuRef}
        class="cloud-docs-context-menu"
        data-testid="cloud-docs-context-menu"
        data-target-kind={target.kind}
        role="menu"
        style={{ left: `${x}px`, top: `${y}px` }}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {target.kind === 'doc' && renderOwnedDocItems(target.doc)}
        {target.kind === 'folder' && renderOwnedFolderItems(target.folder)}
        {target.kind === 'shared-doc' && renderSharedDocItems(target.doc)}
        {target.kind === 'shared-folder' && renderSharedFolderItems(target.folder)}
        {target.kind === 'recent-doc' && renderRecentDocItems(target.item)}
        {target.kind === 'canvas' && renderCanvasItems()}
      </div>
    );
  };

  handleOnlyOfficeOpenedRef.current = handleOnlyOfficeOpened;
  const activePreviewItems = activeStageKey && previewTarget
    ? [{
        key: activeStageKey,
        target: previewTarget,
      }]
    : [];
  const renderedPreviewStages = useDeferredRetiringItems(activePreviewItems, (item) => item.key);
  const liveStageKeys = new Set(renderedPreviewStages.map((item) => item.key));
  for (const key of Array.from(previewStageBindingsRef.current.keys())) {
    if (!liveStageKeys.has(key)) {
      previewStageBindingsRef.current.delete(key);
    }
  }
  const previewStageNodes = renderedPreviewStages.map((item) => {
    if (item.isRetiring) {
      return (
        <DeferredRetireSlot
          key={item.key}
          isRetiring={true}
          onSettled={item.onSettled}
          testId="cloud-docs-preview-retire-host"
        >
          {null}
        </DeferredRetireSlot>
      );
    }
    const target = item.value.target;
    const stageBinding = getPreviewStageBinding(item.key);
    return (
      <DeferredRetireSlot
        key={item.key}
        isRetiring={false}
        onSettled={item.onSettled}
        testId="cloud-docs-preview-retire-host"
      >
        <div class="cloud-docs-preview-stage">
          <Suspense fallback={<div class="cloud-docs-loading">…</div>}>
            {target.kind === 'cloud_doc' ? (
              <OfficePreview
                key={`${effectiveActiveAccountUserId ?? 'primary'}:${target.id}`}
                cloudDocId={target.id}
                mimeType={target.mimeType}
                path={target.name}
                accountUserId={effectiveActiveAccountUserId}
                readOnly={target.readOnly}
                initialMode={previewInitialMode}
                mode={previewMode}
                onModeChange={stageBinding.onModeChange}
                hideToolbarOnMobile={isMobileViewport}
                onEmbeddedControlsStateChange={stageBinding.onEmbeddedControlsStateChange}
                controlsHandleRef={stageBinding.controlsHandleRef}
                onOnlyOfficeOpened={stageBinding.onOnlyOfficeOpened}
                onNativePreviewOpened={stageBinding.onNativePreviewOpened}
              />
            ) : (
              <OfficePreview
                key={`${effectiveActiveAccountUserId ?? 'primary'}:${target.serverId}:${target.path}`}
                serverId={target.serverId}
                sessionName={target.sessionName ?? undefined}
                mimeType={target.mimeType}
                path={target.path}
                accountUserId={effectiveActiveAccountUserId}
                readOnly={target.readOnly}
                initialMode={previewInitialMode}
                mode={previewMode}
                onModeChange={stageBinding.onModeChange}
                hideToolbarOnMobile={isMobileViewport}
                onEmbeddedControlsStateChange={stageBinding.onEmbeddedControlsStateChange}
                controlsHandleRef={stageBinding.controlsHandleRef}
                onOnlyOfficeOpened={stageBinding.onOnlyOfficeOpened}
                onNativePreviewOpened={stageBinding.onNativePreviewOpened}
              />
            )}
          </Suspense>
        </div>
      </DeferredRetireSlot>
    );
  });

  let previewChromeNode = null;
  let previewOverlaysNode = null;

  if (showPreview && previewTarget) {
    const targetName = previewTarget.kind === 'cloud_doc' ? previewTarget.name : previewTarget.title;
    const canRenameInPreview = previewTarget.kind === 'cloud_doc' && !previewTarget.readOnly && previewTarget.isOwner;
    const canShareInPreview = previewTarget.kind === 'cloud_doc' && previewTarget.isOwner;
    const canDownloadCloudDoc = previewTarget.kind === 'cloud_doc' && previewTarget.allowDownload;
    const canDownloadServerFile =
      previewTarget.kind === 'server_file'
      && Boolean(officeControlsState?.allowDownload)
      && Boolean(officeControlsState?.hasDownloadAction || officeControlsState?.downloadUrl);
    const canDownloadInPreview = canDownloadCloudDoc || canDownloadServerFile;
    const hasPreviewOverflowActions = Boolean(
      canRenameInPreview
      || canShareInPreview
      || canDownloadInPreview
      || previewQuoteTarget
      || officeControlsState?.canFallbackLocal
      || officeControlsState?.canOpenInOnlyOffice
      || officeControlsState,
    );

    previewChromeNode = (
      <>
        <div
          class={`cloud-docs-preview-header${isMobileViewport ? ' is-mobile-unified' : ''}`}
          data-testid="cloud-docs-preview-header"
        >
          <button
            type="button"
            class="cloud-docs-btn"
            data-testid="cloud-docs-preview-back"
            aria-label={t('cloud_docs.actions.back_to_list', 'Back')}
            title={t('cloud_docs.actions.back_to_list', 'Back')}
            onClick={() => {
              setPreviewMoreMenuOpen(false);
              openPreview(null);
              void refreshData();
            }}
          >
            <BackArrowIcon />
            <span class="cloud-docs-preview-btn-label">{t('cloud_docs.actions.back_to_list', 'Back')}</span>
          </button>
          <DocKindIcon name={targetName} size={22} />
          {canRenameInPreview && !isMobileViewport ? (
            <div class="cloud-docs-preview-title-wrap" data-testid="cloud-docs-preview-title-wrap">
              <input
                ref={previewTitleInputRef}
                type="text"
                class="cloud-docs-preview-title-input"
                data-testid="cloud-docs-preview-title-input"
                aria-label={t('cloud_docs.preview.rename_aria', 'Document title')}
                value={previewTitleDraft}
                onFocus={() => {
                  previewTitleCancelledRef.current = false;
                }}
                onInput={(e) => {
                  const val = (e.currentTarget as HTMLInputElement).value;
                  previewTitleCancelledRef.current = false;
                  activePreviewRef.current.editGen = ++editGenCounterRef.current;
                  if (savedStatusTimerRef.current) {
                    clearTimeout(savedStatusTimerRef.current);
                    savedStatusTimerRef.current = null;
                  }
                  setPreviewTitleDraft(val);
                  setPreviewTitleStatus((prev) => (prev === 'saved' ? 'idle' : prev));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    const val = (e.currentTarget as HTMLInputElement).value;
                    void commitPreviewTitleRename(val);
                    (e.currentTarget as HTMLInputElement).blur();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    previewTitleCancelledRef.current = true;
                    activePreviewRef.current.editGen = ++editGenCounterRef.current;
                    if (savedStatusTimerRef.current) {
                      clearTimeout(savedStatusTimerRef.current);
                      savedStatusTimerRef.current = null;
                    }
                    setPreviewTitleDraft(previewTarget.name);
                    setPreviewTitleStatus('idle');
                    (e.currentTarget as HTMLInputElement).blur();
                  }
                }}
                onBlur={(e) => {
                  if (previewTitleCancelledRef.current) {
                    previewTitleCancelledRef.current = false;
                    return;
                  }
                  void commitPreviewTitleRename((e.currentTarget as HTMLInputElement).value);
                }}
              />
              <span
                class="cloud-docs-preview-edit-hint"
                aria-hidden="true"
                onClick={() => previewTitleInputRef.current?.focus()}
              >
                <PencilIcon />
              </span>
              {previewTitleStatus === 'saving' && (
                <span class="cloud-docs-preview-save-state" data-testid="cloud-docs-preview-saving">
                  {t('cloud_docs.preview.saving', 'Saving...')}
                </span>
              )}
              {previewTitleStatus === 'saved' && (
                <span class="cloud-docs-preview-save-state is-saved" data-testid="cloud-docs-preview-saved">
                  {t('cloud_docs.preview.saved', 'Saved')}
                </span>
              )}
            </div>
          ) : (
            <div class="cloud-docs-preview-title-wrap" data-testid="cloud-docs-preview-title-wrap">
              <span
                class="cloud-docs-preview-title"
                data-testid="cloud-docs-preview-title"
                title={previewTarget.kind === 'cloud_doc' ? previewTarget.name : previewTarget.path}
              >
                {targetName}
              </span>
              {previewTarget.readOnly && (
                <span class="cloud-docs-badge is-muted">{t('cloud_docs.preview.read_only', 'Read-only')}</span>
              )}
            </div>
          )}
          {isMobileViewport ? (
            <div class="cloud-docs-preview-actions is-mobile-unified">
              {officeControlsState?.canEdit && (
                <div class="cloud-docs-mobile-mode-toggle" role="group" aria-label={t('office_preview.mode_edit', 'Collaborate / Edit')}>
                  <button
                    type="button"
                    class={`cloud-docs-mobile-mode-btn${previewMode === 'view' ? ' is-active' : ''}`}
                    data-testid="cloud-docs-mobile-mode-view"
                    aria-label={t('office_preview.mode_view', 'Preview')}
                    title={t('office_preview.mode_view', 'Preview')}
                    aria-pressed={previewMode === 'view'}
                    onClick={() => setActivePreviewMode('view')}
                  >
                    <PreviewEyeIcon />
                  </button>
                  <button
                    type="button"
                    class={`cloud-docs-mobile-mode-btn${previewMode === 'edit' ? ' is-active' : ''}`}
                    data-testid="cloud-docs-mobile-mode-edit"
                    aria-label={t('office_preview.mode_edit', 'Collaborate / Edit')}
                    title={t('office_preview.mode_edit', 'Collaborate / Edit')}
                    aria-pressed={previewMode === 'edit'}
                    onClick={() => setActivePreviewMode('edit')}
                  >
                    <EditDocIcon />
                  </button>
                </div>
              )}
              {officeControlsState && (
                <button
                  type="button"
                  class={`cloud-docs-btn${officeControlsState.isFullscreen ? ' is-active' : ''}`}
                  data-testid="cloud-docs-mobile-fullscreen"
                  aria-label={officeControlsState.isFullscreen
                    ? t('office_preview.exit_fullscreen', 'Exit Fullscreen')
                    : t('office_preview.fullscreen', 'Fullscreen')}
                  title={officeControlsState.isFullscreen
                    ? t('office_preview.exit_fullscreen', 'Exit Fullscreen')
                    : t('office_preview.fullscreen', 'Fullscreen')}
                  aria-pressed={officeControlsState.isFullscreen}
                  onClick={() => {
                    setPreviewMoreMenuOpen(false);
                    getActivePreviewControlsHandle()?.toggleFullscreen();
                  }}
                >
                  {officeControlsState.isFullscreen ? <FullscreenExitIcon /> : <FullscreenEnterIcon />}
                </button>
              )}
              {hasPreviewOverflowActions && (
                <div class="cloud-docs-preview-more-wrap" ref={previewMoreMenuWrapRef}>
                  <button
                    type="button"
                    class="cloud-docs-btn"
                    data-testid="cloud-docs-preview-more-btn"
                    aria-label={t('cloud_docs.actions.more', 'More actions')}
                    title={t('cloud_docs.actions.more', 'More actions')}
                    aria-expanded={previewMoreMenuOpen}
                    onClick={() => setPreviewMoreMenuOpen((open) => !open)}
                  >
                    <MoreVertIcon />
                  </button>
                  {previewMoreMenuOpen && (
                    <div class="cloud-docs-preview-more-menu" data-testid="cloud-docs-preview-more-menu" role="menu">
                      {canRenameInPreview && (
                        <button
                          type="button"
                          role="menuitem"
                          class="cloud-docs-popover-item"
                          data-testid="cloud-docs-preview-rename"
                          onClick={() => {
                            setPreviewMoreMenuOpen(false);
                            setPreviewTitleDraft(previewTarget.name);
                            setMobilePreviewRenameOpen(true);
                          }}
                        >
                          <PencilIcon />
                          <span>{t('cloud_docs.actions.rename', 'Rename')}</span>
                        </button>
                      )}
                      {canShareInPreview && (
                        <button
                          type="button"
                          role="menuitem"
                          class="cloud-docs-popover-item"
                          data-testid="cloud-docs-preview-share"
                          onClick={() => {
                            setPreviewMoreMenuOpen(false);
                            void openShareDialog('doc', previewTarget.id, previewTarget.name);
                          }}
                        >
                          <ShareIcon />
                          <span>{t('cloud_docs.actions.share', 'Share')}</span>
                        </button>
                      )}
                      {canDownloadCloudDoc && (
                        <button
                          type="button"
                          role="menuitem"
                          class="cloud-docs-popover-item"
                          data-testid="cloud-docs-preview-download"
                          onClick={() => {
                            setPreviewMoreMenuOpen(false);
                            void handleDownloadCloudDoc(previewTarget.id, previewTarget.name);
                          }}
                        >
                          <DownloadIcon />
                          <span>{t('cloud_docs.actions.download', 'Download')}</span>
                        </button>
                      )}
                      {canDownloadServerFile && (
                        officeControlsState?.hasDownloadAction ? (
                          <button
                            type="button"
                            role="menuitem"
                            class="cloud-docs-popover-item"
                            data-testid="cloud-docs-preview-download"
                            onClick={() => {
                              setPreviewMoreMenuOpen(false);
                              getActivePreviewControlsHandle()?.triggerDownload?.();
                            }}
                          >
                            <DownloadIcon />
                            <span>{t('cloud_docs.actions.download', 'Download')}</span>
                          </button>
                        ) : officeControlsState?.downloadUrl ? (
                          <a
                            role="menuitem"
                            class="cloud-docs-popover-item"
                            data-testid="cloud-docs-preview-download"
                            href={officeControlsState.downloadUrl}
                            download={officeControlsState.downloadFileName || true}
                            onClick={() => setPreviewMoreMenuOpen(false)}
                          >
                            <DownloadIcon />
                            <span>{t('cloud_docs.actions.download', 'Download')}</span>
                          </a>
                        ) : null
                      )}
                      {previewQuoteTarget && (
                        <button
                          type="button"
                          role="menuitem"
                          class="cloud-docs-popover-item"
                          data-testid="cloud-docs-preview-quote"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setPreviewMoreMenuOpen(false);
                            handleQuoteTarget(previewQuoteTarget);
                          }}
                        >
                          <QuoteIcon />
                          <span>{t('cloud_docs.actions.quote', 'Quote')}</span>
                        </button>
                      )}
                      {officeControlsState?.canOpenInOnlyOffice && (
                        <button
                          type="button"
                          role="menuitem"
                          class="cloud-docs-popover-item"
                          data-testid="cloud-docs-preview-open-onlyoffice"
                          onClick={() => {
                            setPreviewMoreMenuOpen(false);
                            getActivePreviewControlsHandle()?.openInOnlyOffice?.();
                          }}
                        >
                          <span>{t('office_preview.open_with_onlyoffice', 'Open in ONLYOFFICE')}</span>
                        </button>
                      )}
                      {officeControlsState?.canFallbackLocal && (
                        <button
                          type="button"
                          role="menuitem"
                          class="cloud-docs-popover-item"
                          data-testid="cloud-docs-preview-local-fallback"
                          onClick={() => {
                            setPreviewMoreMenuOpen(false);
                            getActivePreviewControlsHandle()?.fallbackLocal();
                          }}
                        >
                          <span>{t('office_preview.local_preview', 'Local Preview')}</span>
                        </button>
                      )}
                      {officeControlsState && (
                        <button
                          type="button"
                          role="menuitem"
                          class="cloud-docs-popover-item"
                          data-testid="cloud-docs-preview-fullscreen"
                          onClick={() => {
                            setPreviewMoreMenuOpen(false);
                            getActivePreviewControlsHandle()?.toggleFullscreen();
                          }}
                        >
                          <span>
                            {officeControlsState.isFullscreen
                              ? t('office_preview.exit_fullscreen', 'Exit Fullscreen')
                              : t('office_preview.fullscreen', 'Fullscreen')}
                          </span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
              {onMinimize && (
                <button
                  type="button"
                  class="cloud-docs-btn"
                  data-testid="cloud-docs-preview-minimize"
                  aria-label={t('window.minimize', 'Minimize')}
                  title={t('window.minimize', 'Minimize')}
                  onClick={() => {
                    setPreviewMoreMenuOpen(false);
                    onMinimize();
                  }}
                >
                  <MinimizeIcon />
                </button>
              )}
              {(onCloseMobilePanel || onClose) && (
                <button
                  type="button"
                  class="cloud-docs-btn"
                  data-testid="cloud-docs-preview-close"
                  aria-label={t('window.close', 'Close')}
                  title={t('window.close', 'Close')}
                  onClick={() => {
                    setPreviewMoreMenuOpen(false);
                    (onCloseMobilePanel ?? onClose)?.();
                  }}
                >
                  <CloseIcon />
                </button>
              )}
            </div>
          ) : (
            <div class="cloud-docs-preview-actions">
              {previewQuoteTarget && (
                <button
                  type="button"
                  class="cloud-docs-btn"
                  data-testid="cloud-docs-preview-quote"
                  aria-label={t('cloud_docs.actions.quote', 'Quote')}
                  title={t('cloud_docs.actions.quote', 'Quote')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleQuoteTarget(previewQuoteTarget)}
                >
                  <QuoteIcon />
                  <span class="cloud-docs-preview-btn-label">{t('cloud_docs.actions.quote', 'Quote')}</span>
                </button>
              )}
              {canShareInPreview && (
                <button
                  type="button"
                  class="cloud-docs-btn is-primary"
                  data-testid="cloud-docs-preview-share"
                  aria-label={t('cloud_docs.actions.share', 'Share')}
                  title={t('cloud_docs.actions.share', 'Share')}
                  onClick={() => void openShareDialog('doc', previewTarget.id, previewTarget.name)}
                >
                  <ShareIcon />
                  <span class="cloud-docs-preview-btn-label">{t('cloud_docs.actions.share', 'Share')}</span>
                </button>
              )}
              {canDownloadCloudDoc && (
                <button
                  type="button"
                  class="cloud-docs-btn"
                  data-testid="cloud-docs-preview-download"
                  aria-label={t('cloud_docs.actions.download', 'Download')}
                  title={t('cloud_docs.actions.download', 'Download')}
                  onClick={() => void handleDownloadCloudDoc(previewTarget.id, previewTarget.name)}
                >
                  <DownloadIcon />
                  <span class="cloud-docs-preview-btn-label">{t('cloud_docs.actions.download', 'Download')}</span>
                </button>
              )}
            </div>
          )}
        </div>
        {!isAccountScopeTransitionPending && quoteNotice && (
          <div
            class={`cloud-docs-banner${quoteNotice.kind === 'warn' ? ' is-warning' : ' is-info'}`}
            data-testid="cloud-docs-quote-notice"
          >
            <span>{quoteNotice.text}</span>
            <button type="button" class="cloud-docs-link-btn" onClick={() => setQuoteNotice(null)}><CloseIcon /></button>
          </div>
        )}
        {!isAccountScopeTransitionPending && error && (
          <div class="cloud-docs-banner is-error" data-testid="cloud-docs-error">
            <span>{error}</span>
            <button type="button" class="cloud-docs-link-btn" onClick={() => setError(null)}><CloseIcon /></button>
          </div>
        )}
      </>
    );

    previewOverlaysNode = (
      <>
        {mainChat && !standalone && !(isMobileViewport && previewMode === 'view') && (
          <CloudDocsMainChatFloat
            mainChat={mainChat}
            activePreviewQuote={previewQuoteTarget}
            onOpenDoc={handleOpenDocFromMiniChat}
            onRemoteDesktopClick={onRemoteDesktopClick}
            heightStorageKey={CLOUD_DOCS_MINI_CHAT_HEIGHT_STORAGE_KEY}
          />
        )}
        {isMobileViewport && canRenameInPreview && (
          <MobilePreviewRenameModal
            open={mobilePreviewRenameOpen}
            value={previewTitleDraft}
            saving={previewTitleStatus === 'saving'}
            onInput={(val) => {
              previewTitleCancelledRef.current = false;
              activePreviewRef.current.editGen = ++editGenCounterRef.current;
              setPreviewTitleDraft(val);
            }}
            onSubmit={(val) => {
              void commitPreviewTitleRename(val);
              setMobilePreviewRenameOpen(false);
            }}
            onCancel={() => {
              previewTitleCancelledRef.current = true;
              setPreviewTitleDraft(previewTarget.name);
              setMobilePreviewRenameOpen(false);
            }}
          />
        )}
        {renderShareModal()}
      </>
    );
  }

  const listContainerClass = viewMode === 'grid' ? 'cloud-docs-grid' : 'cloud-docs-list';
  const showGallery = activeTab === 'recent' || activeTab === 'my_docs' || canEditActiveSharedFolder;
  const movingSharedDoc = movingTarget?.kind === 'shared-doc'
    ? sharedDocs.find((d) => d.id === movingTarget.id) ?? null
    : null;
  const movingSharedFolder = movingTarget?.kind === 'shared-folder'
    ? sharedFolderMap.get(movingTarget.id) ?? null
    : null;
  const movingSharedTargetFolders = movingSharedDoc
    ? editableSharedFolders.filter((f) => f.userId === movingSharedDoc.userId)
    : movingSharedFolder
      ? getMovableSharedFolderTargets(movingSharedFolder)
      : [];
  const movingTargetHasValidSharedSelection = movingTarget?.kind === 'doc'
    || (Boolean(movingFolderTargetId) && movingSharedTargetFolders.some((f) => f.id === movingFolderTargetId));

  if (showPreview && previewTarget) {
    return (
      <div ref={panelRootRef} class={`cloud-docs-panel${standalone ? ' is-standalone' : ''}`} data-testid="cloud-docs-panel">
        {previewChromeNode}
        {previewStageNodes}
        {previewOverlaysNode}
      </div>
    );
  }

  return (
    <div ref={panelRootRef} class={`cloud-docs-panel${standalone ? ' is-standalone' : ''}`} data-testid="cloud-docs-panel">
      <>
      <div
        class={`cloud-docs-header${mobileSearchOpen ? ' is-mobile-search-open' : ''}`}
        data-testid="cloud-docs-header"
      >
        <div class="cloud-docs-header-brand">
          <div class="cloud-docs-brand-mark">
            <CloudDocsGlyphIcon size={20} />
            <span class="cloud-docs-brand-title">{t('cloud_docs.title', 'Cloud Docs')}</span>
          </div>
          <div class="cloud-docs-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'recent'}
              aria-label={t('cloud_docs.tabs.recent', 'Recent')}
              title={t('cloud_docs.tabs.recent', 'Recent')}
              data-testid="cloud-docs-tab-recent"
              class={`cloud-docs-tab${activeTab === 'recent' ? ' is-active' : ''}`}
              onClick={() => { setContextMenu(null); setActiveTab('recent'); }}
            >
              <span class="cloud-docs-tab-label-desktop">{t('cloud_docs.tabs.recent', 'Recent')}</span>
              <span class="cloud-docs-tab-label-compact" aria-hidden="true">{t('cloud_docs.tabs_compact.recent', 'Recent')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'my_docs'}
              aria-label={t('cloud_docs.tabs.my_docs', 'Cloud Docs')}
              title={t('cloud_docs.tabs.my_docs', 'Cloud Docs')}
              data-testid="cloud-docs-tab-my-docs"
              class={`cloud-docs-tab${activeTab === 'my_docs' ? ' is-active' : ''}`}
              onClick={() => { setContextMenu(null); setActiveTab('my_docs'); }}
            >
              <span class="cloud-docs-tab-label-desktop">{t('cloud_docs.tabs.my_docs', 'Cloud Docs')}</span>
              <span class="cloud-docs-tab-label-compact" aria-hidden="true">{t('cloud_docs.tabs_compact.my_docs', 'Docs')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'shared'}
              aria-label={t('cloud_docs.tabs.shared', 'Shared')}
              title={t('cloud_docs.tabs.shared', 'Shared')}
              data-testid="cloud-docs-tab-shared"
              class={`cloud-docs-tab${activeTab === 'shared' ? ' is-active' : ''}`}
              onClick={() => { setContextMenu(null); setActiveTab('shared'); }}
            >
              <span class="cloud-docs-tab-label-desktop">{t('cloud_docs.tabs.shared', 'Shared')}</span>
              <span class="cloud-docs-tab-label-compact" aria-hidden="true">{t('cloud_docs.tabs_compact.shared', 'Shared')}</span>
              {(sharedFolders.length + sharedDocs.length) > 0 && (
                <span class="cloud-docs-tab-count">{sharedFolders.length + sharedDocs.length}</span>
              )}
            </button>
          </div>
          {effectiveCompanions.length > 0 && (
            <div class="cloud-docs-account-switcher" role="group" aria-label={t('account.switchView', 'Account view')} data-testid="cloud-docs-account-switcher">
              <button
                type="button"
                class={`cloud-docs-account-pill${effectiveActiveAccountUserId === null ? ' is-active' : ''}`}
                data-testid="cloud-docs-account-pill-primary"
                aria-pressed={effectiveActiveAccountUserId === null}
                onClick={() => handleSelectAccountView(null)}
              >
                {primaryAccount?.badge || standalonePrimaryBadge || t('account.primaryBadge', 'Primary')}
              </button>
              {effectiveCompanions.map((acc) => {
                const label = resolveEnterpriseAccountBadge(enterprisePlugin, acc, (k, o) => t(k, o?.defaultValue ?? k))
                  || acc.badgeLabel?.trim()
                  || acc.displayName?.trim()
                  || acc.username?.trim()
                  || acc.userId;
                const isSelected = effectiveActiveAccountUserId === acc.userId;
                return (
                  <button
                    key={acc.userId}
                    type="button"
                    class={`cloud-docs-account-pill${isSelected ? ' is-active' : ''}`}
                    data-testid={`cloud-docs-account-pill-${acc.userId}`}
                    aria-pressed={isSelected}
                    onClick={() => handleSelectAccountView(acc.userId)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div class="cloud-docs-header-right">
          <div
            class={`cloud-docs-search-pill${mobileSearchOpen ? ' is-mobile-open' : ''}${search ? ' has-search-value' : ''}`}
            data-testid="cloud-docs-search-pill"
          >
            <button
              type="button"
              class={`cloud-docs-search-toggle${search ? ' has-value' : ''}`}
              data-testid="cloud-docs-search-toggle"
              aria-label={t('cloud_docs.search_placeholder', 'Search documents...')}
              aria-expanded={mobileSearchOpen}
              title={search ? `${t('cloud_docs.search_placeholder', 'Search documents...')}: ${search}` : t('cloud_docs.search_placeholder', 'Search documents...')}
              onClick={() => setMobileSearchOpen(true)}
            >
              <SearchIcon />
            </button>
            {mobileSearchOpen && (
              <button
                type="button"
                class="cloud-docs-search-collapse"
                data-testid="cloud-docs-search-collapse"
                aria-label={t('cloud_docs.actions.back_to_list', 'Back')}
                title={t('cloud_docs.actions.back_to_list', 'Back')}
                onClick={closeMobileSearch}
              >
                <BackArrowIcon />
              </button>
            )}
            <span class="cloud-docs-search-icon" aria-hidden="true"><SearchIcon /></span>
            <input
              ref={searchInputRef}
              type="search"
              class="cloud-docs-search"
              data-testid="cloud-docs-search"
              placeholder={t('cloud_docs.search_placeholder', 'Search documents...')}
              value={search}
              onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (searchComposingRef.current || isImeComposingKeyEvent(e)) return;
                if (mobileSearchOpen && (e.key === 'Escape' || e.key === 'Enter')) {
                  e.stopPropagation();
                  closeMobileSearch();
                }
              }}
            />
            {search && (
              <button
                type="button"
                class="cloud-docs-search-clear"
                data-testid="cloud-docs-search-clear"
                onClick={() => {
                  setSearch('');
                  if (mobileSearchOpen) searchInputRef.current?.focus();
                }}
                aria-label={t('cloud_docs.actions.clear_search', 'Clear search')}
              >
                <CloseIcon size={12} />
              </button>
            )}
          </div>

          <select
            class="cloud-docs-select"
            data-testid="cloud-docs-type-filter"
            aria-label={t('cloud_docs.filter.all', 'All types')}
            value={typeFilter}
            onInput={(e) => setTypeFilter((e.currentTarget as HTMLSelectElement).value as CloudDocsTypeFilter)}
            onChange={(e) => setTypeFilter((e.currentTarget as HTMLSelectElement).value as CloudDocsTypeFilter)}
          >
            <option value="all">{t('cloud_docs.filter.all', 'All types')}</option>
            <option value="word">{t('cloud_docs.filter.word', 'Documents')}</option>
            <option value="cell">{t('cloud_docs.filter.cell', 'Spreadsheets')}</option>
            <option value="slide">{t('cloud_docs.filter.slide', 'Presentations')}</option>
            <option value="pdf">{t('cloud_docs.filter.pdf', 'PDFs')}</option>
          </select>

          <select
            class="cloud-docs-select"
            data-testid="cloud-docs-sort-select"
            aria-label={t('cloud_docs.sort.label', 'Sort by')}
            value={sortBy}
            onInput={(e) => setSortBy((e.currentTarget as HTMLSelectElement).value as CloudDocsSortBy)}
            onChange={(e) => setSortBy((e.currentTarget as HTMLSelectElement).value as CloudDocsSortBy)}
          >
            <option value="updated">{t('cloud_docs.sort.updated', 'Last modified')}</option>
            <option value="name">{t('cloud_docs.sort.name', 'Name')}</option>
            <option value="size">{t('cloud_docs.sort.size', 'Size')}</option>
          </select>

          <div class="cloud-docs-view-toggle" role="group">
            <button
              type="button"
              class={`cloud-docs-icon-btn${viewMode === 'list' ? ' is-active' : ''}`}
              data-testid="cloud-docs-view-list"
              onClick={() => setViewMode('list')}
              title={t('cloud_docs.view.list', 'List view')}
              aria-pressed={viewMode === 'list'}
            >
              <ViewListIcon />
            </button>
            <button
              type="button"
              class={`cloud-docs-icon-btn${viewMode === 'grid' ? ' is-active' : ''}`}
              data-testid="cloud-docs-view-grid"
              onClick={() => setViewMode('grid')}
              title={t('cloud_docs.view.grid', 'Grid view')}
              aria-pressed={viewMode === 'grid'}
            >
              <ViewGridIcon />
            </button>
          </div>

          <button
            type="button"
            class="cloud-docs-icon-btn"
            data-testid="cloud-docs-refresh"
            onClick={() => void refreshData()}
            disabled={loading || busy || isAccountScopeTransitionPending}
            title={t('common.refresh', 'Refresh')}
            aria-label={t('common.refresh', 'Refresh')}
          >
            <RefreshIcon />
          </button>
          {onClose && (
            <button
              type="button"
              class="cloud-docs-icon-btn"
              onClick={onClose}
              aria-label={t('window.close', 'Close')}
            >
              <CloseIcon />
            </button>
          )}
        </div>
      </div>

      {!isAccountScopeTransitionPending && quoteNotice && (
        <div
          class={`cloud-docs-banner${quoteNotice.kind === 'warn' ? ' is-warning' : ' is-info'}`}
          data-testid="cloud-docs-quote-notice"
        >
          <span>{quoteNotice.text}</span>
          <button type="button" class="cloud-docs-link-btn" onClick={() => setQuoteNotice(null)}><CloseIcon /></button>
        </div>
      )}

      {!isAccountScopeTransitionPending && error && (
        <div class="cloud-docs-banner is-error" data-testid="cloud-docs-error">
          <span>{error}</span>
          <button type="button" class="cloud-docs-link-btn" onClick={() => setError(null)}><CloseIcon /></button>
        </div>
      )}

      {!isAccountScopeTransitionPending && summaryNotice && (
        <div
          class={`cloud-docs-banner${summaryNotice.kind === 'error' ? ' is-error' : summaryNotice.kind === 'warn' ? ' is-warning' : ' is-info'}`}
          data-testid="cloud-docs-summary-notice"
        >
          <span>{summaryNotice.text}</span>
          <button type="button" class="cloud-docs-link-btn" onClick={() => setSummaryNotice(null)}><CloseIcon /></button>
        </div>
      )}

      {!isAccountScopeTransitionPending && recentBlockedNotice && (
        <div class="cloud-docs-banner is-warning" data-testid="cloud-docs-recent-blocked">
          <span>
            {recentBlockedNotice.accessReason === 'server_offline' || (recentBlockedNotice.sourceKind === 'server_file' && !recentBlockedNotice.serverOnline)
              ? t('cloud_docs.errors.server_offline', 'The server is currently offline. Reconnect the server and refresh, or remove this entry.')
              : recentBlockedNotice.accessReason === 'server_not_found'
                ? t('cloud_docs.errors.server_not_found', 'This server no longer exists or is unavailable.')
                : recentBlockedNotice.accessReason === 'cloud_doc_missing'
                  ? t('cloud_docs.errors.doc_missing', 'This cloud document is no longer available.')
                  : t('cloud_docs.errors.access_denied', 'You no longer have permission to open this document.')}
          </span>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            {(recentBlockedNotice.accessReason === 'server_offline' || (recentBlockedNotice.sourceKind === 'server_file' && !recentBlockedNotice.serverOnline)) && (
              <button
                type="button"
                class="cloud-docs-btn"
                data-testid="cloud-docs-refresh-blocked-recent"
                onClick={() => void refreshData()}
              >
                {t('common.refresh', 'Refresh')}
              </button>
            )}
            <button
              type="button"
              class="cloud-docs-btn"
              data-testid="cloud-docs-remove-blocked-recent"
              onClick={() => void handleDeleteRecent(recentBlockedNotice.id)}
            >
              {t('cloud_docs.actions.remove_recent', 'Remove from Recent')}
            </button>
          </div>
        </div>
      )}

      {showGallery && (
        <div class="cloud-docs-gallery-section" data-testid="cloud-docs-template-gallery">
          <div class="cloud-docs-gallery-head">
            <span class="cloud-docs-gallery-title">{t('cloud_docs.gallery.title', 'Start a new document')}</span>
            <div class="cloud-docs-gallery-actions">
              {(activeTab === 'my_docs' || canEditActiveSharedFolder) && (
                <button
                  type="button"
                  class="cloud-docs-btn"
                  data-testid="cloud-docs-new-folder-btn"
                  onClick={() => setNewFolderMode((v) => !v)}
                  disabled={busy || isAccountScopeTransitionPending}
                >
                  <FolderPlusIcon />
                  <span>{t('cloud_docs.actions.new_folder', 'New Folder')}</span>
                </button>
              )}
              <button
                type="button"
                class="cloud-docs-btn is-primary"
                data-testid="cloud-docs-upload-btn"
                onClick={() => fileInputRef.current?.click()}
                disabled={busy || isAccountScopeTransitionPending}
              >
                <UploadIcon />
                <span>{t('cloud_docs.actions.upload', 'Upload')}</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept={CLOUD_DOC_SUPPORTED_EXTENSIONS.join(',')}
                style={{ display: 'none' }}
                onChange={(e) => void handleUploadChange(e)}
              />
            </div>
          </div>

          <div class="cloud-docs-gallery-strip" data-testid="cloud-docs-gallery-strip">
            {CLOUD_DOC_BLANK_TYPES.map((type) => {
              const cardTitle = type === 'md'
                ? t('cloud_docs.gallery.blank_md', 'Blank Markdown')
                : type === 'xlsx'
                  ? t('cloud_docs.gallery.blank_xlsx', 'Blank spreadsheet')
                  : type === 'pptx'
                    ? t('cloud_docs.gallery.blank_pptx', 'Blank presentation')
                    : t('cloud_docs.gallery.blank_docx', 'Blank document');
              return (
                <button
                  key={type}
                  type="button"
                  class={`cloud-docs-template-card is-${type}`}
                  data-testid={`cloud-docs-new-${type}-btn`}
                  onClick={() => void handleCreateBlankInstant(type)}
                  disabled={busy || isAccountScopeTransitionPending}
                  title={cardTitle}
                  aria-label={cardTitle}
                >
                  <DocKindIcon name={`new.${type}`} size={16} />
                  <span class="cloud-docs-template-plus" aria-hidden="true">+</span>
                  <span class="cloud-docs-template-ext">{t(`cloud_docs.blank_type.${type}`, type.toUpperCase())}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {!isAccountScopeTransitionPending && activeTab === 'my_docs' && (
        <div class="cloud-docs-toolbar">
          <div class="cloud-docs-breadcrumbs">
            <button
              type="button"
              class={`cloud-docs-crumb${currentFolderId === null ? ' is-current' : ''}`}
              onClick={() => setCurrentFolderId(null)}
            >
              {t('cloud_docs.root_folder', 'Root')}
            </button>
            {breadcrumbs.map((folder) => (
              <span key={folder.id} class="cloud-docs-crumb-sep">
                <span>/</span>
                <button
                  type="button"
                  class={`cloud-docs-crumb${currentFolderId === folder.id ? ' is-current' : ''}`}
                  onClick={() => setCurrentFolderId(folder.id)}
                >
                  {folder.name}
                </button>
              </span>
            ))}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 6, flexShrink: 1, minWidth: 0 }}>
            <button
              type="button"
              class="cloud-docs-btn"
              data-testid="cloud-docs-mount-header-btn"
              style={{ whiteSpace: 'normal', textAlign: 'center' }}
              onClick={() => openMemoryCenterPanel({
                tab: 'knowledge',
                projectKey: mountContext?.projectKey ?? null,
                canonicalProjectKey: mountContext?.canonicalProjectKey ?? null,
                sessionName: mountContext?.sessionName ?? null,
                parentSession: mountContext?.parentSession ?? null,
                serverId: mountContext?.serverId ?? null,
                sharedSession: mountContext?.sharedSession ?? false,
                scopeType: mountContext?.projectKey ? 'project' : undefined,
                accountUserId: effectiveActiveAccountRef.current ?? null,
                ...(currentFolderId ? {
                  pendingMountTarget: {
                    targetType: KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
                    targetId: currentFolderId,
                    targetName: breadcrumbs.find((b) => b.id === currentFolderId)?.name,
                  },
                } : {}),
              })}
              title={t('cloud_docs.actions.mount_to_scope')}
            >
              <span>{t('cloud_docs.actions.mount_to_scope')}</span>
            </button>
            <button
              type="button"
              class="cloud-docs-btn"
              data-testid="cloud-docs-generate-folder-summaries-btn"
              onClick={() => void handleGenerateFolderSummaries(currentFolderId)}
              disabled={busy || generatingFolderId !== null || (folders.length === 0 && docs.length === 0)}
              title={t('cloud_docs.ai_summary.generate_folder', 'Generate / Update Folder Summaries')}
            >
              <SparklesIcon />
              <span>
                {generatingFolderId !== null
                  ? t('cloud_docs.ai_summary.generating', 'Generating...')
                  : t('cloud_docs.ai_summary.generate_folder', 'Generate / Update Folder Summaries')}
              </span>
            </button>
          </div>
        </div>
      )}

      {!isAccountScopeTransitionPending && (activeTab === 'my_docs' || canEditActiveSharedFolder) && newFolderMode && (
        <form class="cloud-docs-inline-form" onSubmit={(e) => void handleCreateFolder(e)}>
          <input
            type="text"
            class="cloud-docs-input"
            data-testid="cloud-docs-new-folder-input"
            placeholder={t('cloud_docs.placeholders.folder_name', 'Folder name')}
            value={newFolderName}
            onInput={(e) => setNewFolderName((e.currentTarget as HTMLInputElement).value)}
          />
          <button type="submit" class="cloud-docs-btn is-primary" data-testid="cloud-docs-create-folder-submit" disabled={busy || !newFolderName.trim()}>
            {t('cloud_docs.actions.create', 'Create')}
          </button>
          <button type="button" class="cloud-docs-btn" onClick={() => { setNewFolderMode(false); setNewFolderName(''); }}>
            {t('common.cancel', 'Cancel')}
          </button>
        </form>
      )}

      {!isAccountScopeTransitionPending && renamingTarget && (
        <form class="cloud-docs-inline-form" onSubmit={(e) => void handleRenameSubmit(e)}>
          <input
            type="text"
            class="cloud-docs-input"
            data-testid="cloud-docs-rename-input"
            value={renamingTarget.value}
            onInput={(e) => {
              const val = (e.currentTarget as HTMLInputElement).value;
              setRenamingTarget((prev) => (prev ? { ...prev, value: val } : null));
            }}
          />
          {renamingTarget.kind === 'doc' && !renamingTarget.shared && (
            <>
              <input
                type="text"
                class="cloud-docs-input"
                data-testid="cloud-docs-ai-summary-input"
                maxLength={CLOUD_DOC_AI_SUMMARY_MAX_CHARS}
                placeholder={t('cloud_docs.ai_index.summary_placeholder', 'AI summary (optional)')}
                value={renamingTarget.aiSummary}
                onInput={(e) => {
                  const val = (e.currentTarget as HTMLInputElement).value;
                  setRenamingTarget((prev) => (prev && prev.kind === 'doc' ? { ...prev, aiSummary: val } : prev));
                }}
              />
              <button
                type="button"
                class="cloud-docs-btn"
                data-testid="cloud-docs-ai-summary-generate-btn"
                disabled={busy || generatingDocIds.has(renamingTarget.id)}
                onClick={() => void handleGenerateDocSummary(renamingTarget.id)}
              >
                <SparklesIcon />
                <span>
                  {generatingDocIds.has(renamingTarget.id)
                    ? t('cloud_docs.ai_summary.generating', 'Generating...')
                    : t('cloud_docs.ai_summary.generate_short', 'Generate AI Summary')}
                </span>
              </button>
            </>
          )}
          <button type="submit" class="cloud-docs-btn is-primary" data-testid="cloud-docs-rename-submit" disabled={busy || !renamingTarget.value.trim()}>
            {t('common.save', 'Save')}
          </button>
          <button type="button" class="cloud-docs-btn" onClick={() => setRenamingTarget(null)}>
            {t('common.cancel', 'Cancel')}
          </button>
        </form>
      )}

      {!isAccountScopeTransitionPending && movingTarget && (
        <form class="cloud-docs-inline-form" onSubmit={(e) => void handleMoveSubmit(e)}>
          <select
            class="cloud-docs-input"
            data-testid="cloud-docs-move-select"
            value={movingFolderTargetId}
            onInput={(e) => setMovingFolderTargetId((e.currentTarget as HTMLSelectElement).value)}
            onChange={(e) => setMovingFolderTargetId((e.currentTarget as HTMLSelectElement).value)}
          >
            {movingTarget.kind === 'doc' ? (
              <>
                <option value="">{t('cloud_docs.root_folder', 'Root')}</option>
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>{folder.name}</option>
                ))}
                {editableSharedFolders.length > 0 && (
                  <optgroup label={t('cloud_docs.tabs.shared', 'Shared')}>
                    {editableSharedFolders.map((folder) => (
                      <option key={folder.id} value={folder.id}>
                        {`${folder.name} (${folder.ownerName})`}
                      </option>
                    ))}
                  </optgroup>
                )}
              </>
            ) : (
              movingSharedTargetFolders.map((folder) => (
                <option key={folder.id} value={folder.id}>{folder.name}</option>
              ))
            )}
          </select>
          <button
            type="submit"
            class="cloud-docs-btn is-primary"
            data-testid="cloud-docs-move-submit"
            disabled={busy || !movingTargetHasValidSharedSelection}
          >
            {t('cloud_docs.actions.move', 'Move')}
          </button>
          <button type="button" class="cloud-docs-btn" onClick={() => { setMovingTarget(null); setMovingFolderTargetId(''); }}>
            {t('common.cancel', 'Cancel')}
          </button>
        </form>
      )}

      {!isAccountScopeTransitionPending && confirmDelete && (
        <div class="cloud-docs-banner is-warning" data-testid="cloud-docs-delete-confirm">
          <span>
            {t('cloud_docs.confirm_delete', 'Delete "{{name}}"?', { name: confirmDelete.name })}
          </span>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <button type="button" class="cloud-docs-btn is-danger" data-testid="cloud-docs-confirm-delete-btn" onClick={() => void handleConfirmDelete()} disabled={busy}>
              {t('common.delete', 'Delete')}
            </button>
            <button type="button" class="cloud-docs-btn" onClick={() => setConfirmDelete(null)}>
              {t('common.cancel', 'Cancel')}
            </button>
          </div>
        </div>
      )}

      {!isAccountScopeTransitionPending && (activeTab === 'my_docs' || activeTab === 'shared') && (
        <CloudDocsKnowledgeSearch
          folderId={activeTab === 'shared' ? sharedCurrentFolderId : currentFolderId}
          accountScopeKey={effectiveActiveAccountUserId ?? 'primary'}
          canWrite={activeTab === 'my_docs' || canEditActiveSharedFolder}
          canReindexFolder={activeTab === 'my_docs'}
          disabled={loading || busy || isAccountScopeTransitionPending}
          refreshToken={knowledgeTick + docs.length + folders.length}
          onOpenDoc={handleOpenDocFromMiniChat}
          onRefreshDocs={refreshData}
          onNotice={setSummaryNotice}
        />
      )}

      <div
        class={`cloud-docs-body${dragActive ? ' is-drag-over' : ''}`}
        data-testid="cloud-docs-canvas"
        onContextMenu={(e) => {
          if (!isAccountScopeTransitionPending) openContextMenu(e as unknown as MouseEvent, { kind: 'canvas' });
        }}
        onScroll={() => { if (contextMenu) setContextMenu(null); }}
        onDragOver={(e) => {
          if ((activeTab === 'shared' && !canEditActiveSharedFolder) || isAccountScopeTransitionPending) return;
          e.preventDefault();
          if (!dragActive) setDragActive(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDragActive(false);
        }}
        onDrop={(e) => {
          if (!isAccountScopeTransitionPending) handleDropUpload(e as unknown as DragEvent);
        }}
      >
        {!isAccountScopeTransitionPending && dragActive && (
          <div class="cloud-docs-drop-overlay" data-testid="cloud-docs-drop-overlay">
            <UploadIcon />
            <span>{t('cloud_docs.drop_hint', 'Drop supported Office or PDF file to upload')}</span>
          </div>
        )}

        {loading || isAccountScopeTransitionPending ? (
          <div class="cloud-docs-empty" data-testid="cloud-docs-loading">{t('common.loading', 'Loading...')}</div>
        ) : activeTab === 'recent' ? (
          visibleRecentItems.length === 0 ? (
            <div class="cloud-docs-empty" data-testid="cloud-docs-recent-empty">
              <div class="cloud-docs-empty-icon"><CloudDocsGlyphIcon size={36} /></div>
              <p>{t('cloud_docs.empty.recent', 'No recently viewed documents yet. Open any document in File Browser or Cloud Docs to see it here.')}</p>
            </div>
          ) : (
            <div class={listContainerClass} data-testid="cloud-docs-recent-list">
              {viewMode === 'list' && (
                <div class="cloud-docs-list-head" aria-hidden="true">
                  <span>{t('cloud_docs.columns.name', 'Name')}</span>
                  <span>{t('cloud_docs.columns.details', 'Location / Owner')}</span>
                  <span>{t('cloud_docs.columns.modified', 'Modified')}</span>
                  <span>{t('cloud_docs.columns.actions', 'Actions')}</span>
                </div>
              )}
              {visibleRecentItems.map((item) => (
                <div
                  key={item.id}
                  class={`cloud-docs-row${viewMode === 'grid' ? ' is-card' : ''}${!item.accessible ? ' is-inaccessible' : ''}`}
                  data-testid={`recent-doc-row-${item.id}`}
                  onContextMenu={(e) => openContextMenu(e as unknown as MouseEvent, { kind: 'recent-doc', item })}
                >
                  <button
                    type="button"
                    class="cloud-docs-row-main"
                    onClick={() => handleOpenRecentItem(item)}
                  >
                    <span class="cloud-docs-row-icon"><DocKindIcon name={item.title} size={viewMode === 'grid' ? 28 : 22} /></span>
                    <div class="cloud-docs-row-meta">
                      <div class="cloud-docs-row-title" title={item.title}>{item.title}</div>
                    </div>
                  </button>
                  <div class="cloud-docs-row-col is-details">
                    <span class={`cloud-docs-badge ${item.sourceKind === 'cloud_doc' ? 'is-cloud' : 'is-server'}`}>
                      {item.sourceKind === 'cloud_doc'
                        ? t('cloud_docs.source.cloud_doc', 'Cloud Doc')
                        : (item.serverName || item.serverId || t('cloud_docs.source.server_file', 'Server'))}
                    </span>
                    {item.accessible && item.isOwner === false && item.role && (
                      <span class="cloud-docs-badge is-cloud">
                        {item.role === 'editor'
                          ? t('cloud_docs.share.role_editor', 'Editor')
                          : t('cloud_docs.share.role_viewer', 'Viewer')}
                      </span>
                    )}
                    {item.accessible && item.ownerName && (
                      <span>{item.ownerName}</span>
                    )}
                    {item.accessible && item.sharedTeamName && (
                      <span class="cloud-docs-team-chip">
                        <PrincipalIcon mode="team" />
                        <span>{item.sharedTeamName}</span>
                      </span>
                    )}
                    {item.filePath && <span class="cloud-docs-path" title={item.filePath}>{item.filePath}</span>}
                    {!item.accessible && (
                      <span class="cloud-docs-badge is-warn">
                        {t('cloud_docs.badges.no_access', 'Unavailable')}
                      </span>
                    )}
                    {item.accessible && item.sourceKind === 'server_file' && !item.serverOnline && (
                      <span class="cloud-docs-badge is-muted">
                        {t('cloud_docs.badges.server_offline', 'Offline')}
                      </span>
                    )}
                  </div>
                  <div class="cloud-docs-row-col is-metric">
                    <span class="cloud-docs-time">{formatTime(item.lastOpenedAt)}</span>
                  </div>
                  <div class="cloud-docs-row-actions">
                    {(() => {
                      const quoteTarget = buildRecentQuoteTarget(item);
                      return quoteTarget ? (
                        <button
                          type="button"
                          class="cloud-docs-icon-btn"
                          data-testid={`quote-recent-${item.id}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleQuoteTarget(quoteTarget)}
                          title={t('cloud_docs.actions.quote', 'Quote')}
                          aria-label={t('cloud_docs.actions.quote', 'Quote')}
                        >
                          <QuoteIcon size={13} />
                        </button>
                      ) : null;
                    })()}
                    <button
                      type="button"
                      class="cloud-docs-icon-btn"
                      data-testid={`remove-recent-${item.id}`}
                      onClick={() => void handleDeleteRecent(item.id)}
                      title={t('cloud_docs.actions.remove_recent', 'Remove')}
                      aria-label={t('cloud_docs.actions.remove_recent', 'Remove')}
                    >
                      <CloseIcon size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : activeTab === 'shared' ? (
          <>
            {sharedBreadcrumbs.length > 0 && (
              <div class="cloud-docs-toolbar">
                <div class="cloud-docs-breadcrumbs">
                  <button
                    type="button"
                    class={`cloud-docs-crumb${sharedCurrentFolderId === null ? ' is-current' : ''}`}
                    onClick={() => setSharedCurrentFolderId(null)}
                  >
                    {t('cloud_docs.tabs.shared', 'Shared')}
                  </button>
                  {sharedBreadcrumbs.map((folder) => (
                    <span key={folder.id} class="cloud-docs-crumb-sep">
                      <span>/</span>
                      <button
                        type="button"
                        class={`cloud-docs-crumb${sharedCurrentFolderId === folder.id ? ' is-current' : ''}`}
                        onClick={() => setSharedCurrentFolderId(folder.id)}
                      >
                        {folder.name}
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            )}
            {visibleSharedFolders.length === 0 && visibleSharedDocs.length === 0 ? (
              <div class="cloud-docs-empty" data-testid="cloud-docs-shared-empty">
                <div class="cloud-docs-empty-icon"><FolderSvgIcon shared size={36} /></div>
                <p>{t('cloud_docs.empty.shared', 'No cloud documents or folders have been shared with you yet.')}</p>
              </div>
            ) : (
              <div class={listContainerClass} data-testid="cloud-docs-shared-list">
                {viewMode === 'list' && (
                  <div class="cloud-docs-list-head" aria-hidden="true">
                    <span>{t('cloud_docs.columns.name', 'Name')}</span>
                    <span>{t('cloud_docs.columns.details', 'Location / Owner')}</span>
                    <span>{t('cloud_docs.columns.size', 'Size')}</span>
                    <span>{t('cloud_docs.columns.actions', 'Actions')}</span>
                  </div>
                )}
                {visibleSharedFolders.map((folder) => {
                  const sharedFolderIndexed = !folder.aiAncestorExcluded && evaluateCloudDocFolderSkillChain(
                    folder.id,
                    sharedFolderMap,
                    (f) => !f.parentId || !sharedFolderMap.has(f.parentId),
                  ).indexed;
                  return (
                  <div
                    key={folder.id}
                    class={`cloud-docs-row${viewMode === 'grid' ? ' is-card' : ''}`}
                    data-testid={`shared-cloud-folder-row-${folder.id}`}
                    onContextMenu={(e) => openContextMenu(e as unknown as MouseEvent, { kind: 'shared-folder', folder })}
                  >
                    <button
                      type="button"
                      class="cloud-docs-row-main"
                      onClick={() => setSharedCurrentFolderId(folder.id)}
                    >
                      <span class="cloud-docs-row-icon"><FolderSvgIcon shared size={viewMode === 'grid' ? 28 : 22} /></span>
                      <div class="cloud-docs-row-meta">
                        <div class="cloud-docs-row-title" title={folder.name}>{folder.name}</div>
                      </div>
                    </button>
                    <div class="cloud-docs-row-col is-details">
                      <span class="cloud-docs-badge is-cloud">
                        {folder.role === 'editor'
                          ? t('cloud_docs.share.role_editor', 'Editor')
                          : t('cloud_docs.share.role_viewer', 'Viewer')}
                      </span>
                      {sharedFolderIndexed && (
                        <span class="cloud-docs-badge is-ai" data-testid={`shared-cloud-folder-ai-badge-${folder.id}`}>
                          {t('cloud_docs.ai_index.badge', 'AI Skill')}
                        </span>
                      )}
                      <span>{folder.ownerName}</span>
                      {folder.sharedTeamName && (
                        <span class="cloud-docs-team-chip">
                          <PrincipalIcon mode="team" />
                          <span>{folder.sharedTeamName}</span>
                        </span>
                      )}
                    </div>
                    <div class="cloud-docs-row-col is-metric">
                      <span class="cloud-docs-time">{t('cloud_docs.folder_label', 'Folder')}</span>
                    </div>
                    <div class="cloud-docs-row-actions">
                      {folder.role === 'editor' && (() => {
                        const isFolderMenuOpen = openMenu?.kind === 'shared-folder' && openMenu.id === folder.id;
                        const movableTargets = getMovableSharedFolderTargets(folder);
                        return (
                          <div class="cloud-docs-menu-wrap">
                            <button
                              type="button"
                              class="cloud-docs-icon-btn"
                              data-testid={`shared-cloud-folder-more-${folder.id}`}
                              aria-expanded={isFolderMenuOpen}
                              aria-label={t('cloud_docs.actions.more', 'More actions')}
                              onClick={() => {
                                setContextMenu(null);
                                setOpenMenu(isFolderMenuOpen ? null : { kind: 'shared-folder', id: folder.id });
                              }}
                            >
                              <MoreVertIcon />
                            </button>
                            {isFolderMenuOpen && (
                              <div class="cloud-docs-popover-menu" data-testid="cloud-docs-row-menu" role="menu">
                                <button
                                  type="button"
                                  class="cloud-docs-popover-item"
                                  data-testid={`rename-shared-cloud-folder-${folder.id}`}
                                  onClick={() => {
                                    setOpenMenu(null);
                                    setRenamingTarget({ kind: 'folder', id: folder.id, value: folder.name, shared: true });
                                  }}
                                >
                                  {t('cloud_docs.actions.rename', 'Rename')}
                                </button>
                                {movableTargets.length > 0 && (
                                  <button
                                    type="button"
                                    class="cloud-docs-popover-item"
                                    data-testid={`move-shared-cloud-folder-${folder.id}`}
                                    onClick={() => {
                                      setOpenMenu(null);
                                      setMovingTarget({ kind: 'shared-folder', id: folder.id });
                                      setMovingFolderTargetId(resolveInitialSharedMoveTargetId(folder.parentId, movableTargets));
                                    }}
                                  >
                                    {t('cloud_docs.actions.move', 'Move')}
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  </div>
                  );
                })}
                {visibleSharedDocs.map((doc) => {
                  const visibleFolderEval = doc.folderId && sharedFolderMap.has(doc.folderId)
                    ? evaluateCloudDocFolderSkillChain(
                        doc.folderId,
                        sharedFolderMap,
                        (f) => !f.parentId || !sharedFolderMap.has(f.parentId),
                      )
                    : null;
                  const ancestorExcluded = Boolean(doc.aiAncestorExcluded) || Boolean(visibleFolderEval?.excluded);
                  const sharedFolderEval = visibleFolderEval
                    ? { ...visibleFolderEval, excluded: ancestorExcluded, indexed: !ancestorExcluded && visibleFolderEval.indexed }
                    : ancestorExcluded
                      ? { excluded: true, indexed: false, folderPath: '' }
                      : null;
                  const sharedDocIndexed = isCloudDocSkillDocIncluded(doc, sharedFolderEval);
                  const isDocMenuOpen = openMenu?.kind === 'shared-doc' && openMenu.id === doc.id;
                  const sameOwnerFolders = doc.role === 'editor'
                    ? editableSharedFolders.filter((f) => f.userId === doc.userId)
                    : [];
                  return (
                  <div
                    key={doc.id}
                    class={`cloud-docs-row${viewMode === 'grid' ? ' is-card' : ''}`}
                    data-testid={`shared-cloud-doc-row-${doc.id}`}
                    onContextMenu={(e) => openContextMenu(e as unknown as MouseEvent, { kind: 'shared-doc', doc })}
                  >
                    <button
                      type="button"
                      class="cloud-docs-row-main"
                      onClick={() => handleOpenSharedCloudDoc(doc)}
                    >
                      <span class="cloud-docs-row-icon"><DocKindIcon name={doc.name} size={viewMode === 'grid' ? 28 : 22} /></span>
                      <CloudDocRowMeta doc={doc} />
                    </button>
                    <div class="cloud-docs-row-col is-details">
                      <span class="cloud-docs-badge is-cloud">
                        {doc.role === 'editor'
                          ? t('cloud_docs.share.role_editor', 'Editor')
                          : t('cloud_docs.share.role_viewer', 'Viewer')}
                      </span>
                      {sharedDocIndexed && (
                        <span class="cloud-docs-badge is-ai" data-testid={`shared-cloud-doc-ai-badge-${doc.id}`}>
                          {t('cloud_docs.ai_index.badge', 'AI Skill')}
                        </span>
                      )}
                      <span>{doc.ownerName}</span>
                      {doc.sharedTeamName && (
                        <span class="cloud-docs-team-chip">
                          <PrincipalIcon mode="team" />
                          <span>{doc.sharedTeamName}</span>
                        </span>
                      )}
                    </div>
                    <div class="cloud-docs-row-col is-metric">
                      <span>{formatBytes(doc.sizeBytes)}</span>
                    </div>
                    <div class="cloud-docs-row-actions">
                      <button
                        type="button"
                        class="cloud-docs-icon-btn"
                        data-testid={`quote-shared-doc-${doc.id}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => handleQuoteTarget({
                          kind: 'cloud_doc',
                          docId: doc.id,
                          name: doc.name,
                          mimeType: doc.mimeType,
                        })}
                        title={t('cloud_docs.actions.quote', 'Quote')}
                        aria-label={t('cloud_docs.actions.quote', 'Quote')}
                      >
                        <QuoteIcon />
                      </button>
                      {doc.allowDownload && (
                        <button
                          type="button"
                          class="cloud-docs-icon-btn"
                          data-testid={`download-shared-doc-${doc.id}`}
                          onClick={() => void handleDownloadCloudDoc(doc.id, doc.name)}
                          title={t('cloud_docs.actions.download', 'Download')}
                          aria-label={t('cloud_docs.actions.download', 'Download')}
                        >
                          <DownloadIcon />
                        </button>
                      )}
                      {doc.role === 'editor' && (
                        <div class="cloud-docs-menu-wrap">
                          <button
                            type="button"
                            class="cloud-docs-icon-btn"
                            data-testid={`shared-cloud-doc-more-${doc.id}`}
                            aria-expanded={isDocMenuOpen}
                            aria-label={t('cloud_docs.actions.more', 'More actions')}
                            onClick={() => {
                              setContextMenu(null);
                              setOpenMenu(isDocMenuOpen ? null : { kind: 'shared-doc', id: doc.id });
                            }}
                          >
                            <MoreVertIcon />
                          </button>
                          {isDocMenuOpen && (
                            <div class="cloud-docs-popover-menu" data-testid="cloud-docs-row-menu" role="menu">
                              <button
                                type="button"
                                class="cloud-docs-popover-item"
                                data-testid={`rename-shared-cloud-doc-${doc.id}`}
                                onClick={() => {
                                  setOpenMenu(null);
                                  setRenamingTarget({
                                    kind: 'doc',
                                    id: doc.id,
                                    value: doc.name,
                                    aiSummary: doc.aiSummary ?? '',
                                    initialAiSummary: doc.aiSummary ?? '',
                                    shared: true,
                                  });
                                }}
                              >
                                {t('cloud_docs.actions.rename', 'Rename')}
                              </button>
                              {sameOwnerFolders.length > 0 && (
                                <button
                                  type="button"
                                  class="cloud-docs-popover-item"
                                  data-testid={`move-shared-cloud-doc-${doc.id}`}
                                  onClick={() => {
                                    setOpenMenu(null);
                                    setMovingTarget({ kind: 'shared-doc', id: doc.id });
                                    setMovingFolderTargetId(resolveInitialSharedMoveTargetId(doc.folderId, sameOwnerFolders));
                                  }}
                                >
                                  {t('cloud_docs.actions.move', 'Move')}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </>
        ) : visibleFolders.length === 0 && visibleDocs.length === 0 ? (
          <div class="cloud-docs-empty" data-testid="cloud-docs-my-docs-empty">
            <div class="cloud-docs-empty-icon"><CloudDocsGlyphIcon size={36} /></div>
            <p>{t('cloud_docs.empty.my_docs', 'This folder is empty. Create a blank Office document or upload one to get started.')}</p>
          </div>
        ) : (
          <div class={listContainerClass} data-testid="cloud-docs-my-docs-list">
            {viewMode === 'list' && (
              <div class="cloud-docs-list-head" aria-hidden="true">
                <span>{t('cloud_docs.columns.name', 'Name')}</span>
                <span>{t('cloud_docs.columns.modified', 'Modified')}</span>
                <span>{t('cloud_docs.columns.size', 'Size')}</span>
                <span>{t('cloud_docs.columns.actions', 'Actions')}</span>
              </div>
            )}
            {visibleFolders.map((folder) => {
              const isMenuOpen = openMenu?.kind === 'folder' && openMenu.id === folder.id;
              const folderMode = normalizeCloudDocAiIndexMode(folder.aiIndexMode);
              const folderEval = evaluateCloudDocFolderSkillChain(folder.id, folderMap, (f) => !f.parentId);
              return (
                <div
                  key={folder.id}
                  class={`cloud-docs-row${viewMode === 'grid' ? ' is-card' : ''}`}
                  data-testid={`cloud-folder-row-${folder.id}`}
                  onContextMenu={(e) => openContextMenu(e as unknown as MouseEvent, { kind: 'folder', folder })}
                >
                  <button
                    type="button"
                    class="cloud-docs-row-main"
                    onClick={() => setCurrentFolderId(folder.id)}
                  >
                    <span class="cloud-docs-row-icon"><FolderSvgIcon size={viewMode === 'grid' ? 28 : 22} /></span>
                    <div class="cloud-docs-row-meta">
                      <div class="cloud-docs-row-title" title={folder.name}>{folder.name}</div>
                    </div>
                  </button>
                  <div class="cloud-docs-row-col is-details">
                    {folderEval.indexed && (
                      <span class="cloud-docs-badge is-ai" data-testid={`cloud-folder-ai-badge-${folder.id}`}>
                        {t('cloud_docs.ai_index.badge', 'AI Skill')}
                      </span>
                    )}
                    {folderMode === 'exclude' && (
                      <span class="cloud-docs-badge is-muted" data-testid={`cloud-folder-ai-excluded-badge-${folder.id}`}>
                        {t('cloud_docs.ai_index.excluded_badge', 'AI Excluded')}
                      </span>
                    )}
                    <span class="cloud-docs-time">{formatTime(folder.updatedAt) || t('cloud_docs.folder_label', 'Folder')}</span>
                  </div>
                  <div class="cloud-docs-row-col is-metric">
                    <span class="cloud-docs-time">{t('cloud_docs.folder_label', 'Folder')}</span>
                  </div>
                  <div class="cloud-docs-row-actions">
                    <button
                      type="button"
                      class="cloud-docs-icon-btn"
                      data-testid={`share-cloud-folder-${folder.id}`}
                      onClick={() => void openShareDialog('folder', folder.id, folder.name)}
                      title={t('cloud_docs.actions.share', 'Share')}
                      aria-label={t('cloud_docs.actions.share', 'Share')}
                    >
                      <ShareIcon />
                    </button>
                    <div class="cloud-docs-menu-wrap">
                      <button
                        type="button"
                        class="cloud-docs-icon-btn"
                        data-testid={`cloud-folder-more-${folder.id}`}
                        aria-expanded={isMenuOpen}
                        aria-label={t('cloud_docs.actions.more', 'More actions')}
                        onClick={() => {
                          setContextMenu(null);
                          setOpenMenu(isMenuOpen ? null : { kind: 'folder', id: folder.id });
                        }}
                      >
                        <MoreVertIcon />
                      </button>
                      {isMenuOpen && (
                        <div class="cloud-docs-popover-menu" data-testid="cloud-docs-row-menu" role="menu">
                          <button
                            type="button"
                            class="cloud-docs-popover-item"
                            data-testid={`ai-index-cloud-folder-${folder.id}`}
                            onClick={() => void handleToggleFolderAiIndex(folder)}
                          >
                            {getAiIndexToggleLabel(folderMode, getFolderAutoIndexed(folder))}
                          </button>
                          <button
                            type="button"
                            class="cloud-docs-popover-item"
                            data-testid={`generate-summaries-cloud-folder-${folder.id}`}
                            disabled={busy || generatingFolderId !== null}
                            onClick={() => void handleGenerateFolderSummaries(folder.id)}
                          >
                            {t('cloud_docs.ai_summary.generate_folder', 'Generate / Update Folder Summaries')}
                          </button>
                          <button
                            type="button"
                            class="cloud-docs-popover-item"
                            data-testid={`rename-cloud-folder-${folder.id}`}
                            onClick={() => {
                              setOpenMenu(null);
                              setRenamingTarget({ kind: 'folder', id: folder.id, value: folder.name });
                            }}
                          >
                            {t('cloud_docs.actions.rename', 'Rename')}
                          </button>
                          <button
                            type="button"
                            class="cloud-docs-popover-item is-danger"
                            data-testid={`delete-cloud-folder-${folder.id}`}
                            onClick={() => {
                              setOpenMenu(null);
                              setConfirmDelete({ kind: 'folder', id: folder.id, name: folder.name });
                            }}
                          >
                            {t('common.delete', 'Delete')}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {visibleDocs.map((doc) => {
              const isMenuOpen = openMenu?.kind === 'doc' && openMenu.id === doc.id;
              const docMode = normalizeCloudDocAiIndexMode(doc.aiIndexMode);
              const folderEval = evaluateCloudDocFolderSkillChain(doc.folderId, folderMap, (f) => !f.parentId);
              const docAutoIndexed = isCloudDocSkillDocAutoMatched(doc, folderEval);
              const docIndexed = isCloudDocSkillDocIncluded(doc, folderEval);
              return (
                <div
                  key={doc.id}
                  class={`cloud-docs-row${viewMode === 'grid' ? ' is-card' : ''}`}
                  data-testid={`cloud-doc-row-${doc.id}`}
                  onContextMenu={(e) => openContextMenu(e as unknown as MouseEvent, { kind: 'doc', doc })}
                >
                  <button
                    type="button"
                    class="cloud-docs-row-main"
                    onClick={() => handleOpenCloudDoc(doc)}
                  >
                    <span class="cloud-docs-row-icon"><DocKindIcon name={doc.name} size={viewMode === 'grid' ? 28 : 22} /></span>
                    <CloudDocRowMeta doc={doc} />
                  </button>
                  <div class="cloud-docs-row-col is-details">
                    {docIndexed && (
                      <span class="cloud-docs-badge is-ai" data-testid={`cloud-doc-ai-badge-${doc.id}`}>
                        {t('cloud_docs.ai_index.badge', 'AI Skill')}
                      </span>
                    )}
                    {docMode === 'exclude' && (
                      <span class="cloud-docs-badge is-muted" data-testid={`cloud-doc-ai-excluded-badge-${doc.id}`}>
                        {t('cloud_docs.ai_index.excluded_badge', 'AI Excluded')}
                      </span>
                    )}
                    <span class="cloud-docs-time">{formatTime(doc.updatedAt)}</span>
                  </div>
                  <div class="cloud-docs-row-col is-metric">
                    <span>{formatBytes(doc.sizeBytes)}</span>
                  </div>
                  <div class="cloud-docs-row-actions">
                    <button
                      type="button"
                      class="cloud-docs-icon-btn"
                      data-testid={`quote-cloud-doc-${doc.id}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleQuoteTarget({
                        kind: 'cloud_doc',
                        docId: doc.id,
                        name: doc.name,
                        mimeType: doc.mimeType,
                      })}
                      title={t('cloud_docs.actions.quote', 'Quote')}
                      aria-label={t('cloud_docs.actions.quote', 'Quote')}
                    >
                      <QuoteIcon />
                    </button>
                    <button
                      type="button"
                      class="cloud-docs-icon-btn"
                      data-testid={`download-cloud-doc-${doc.id}`}
                      onClick={() => void handleDownloadCloudDoc(doc.id, doc.name)}
                      title={t('cloud_docs.actions.download', 'Download')}
                      aria-label={t('cloud_docs.actions.download', 'Download')}
                    >
                      <DownloadIcon />
                    </button>
                    <button
                      type="button"
                      class="cloud-docs-icon-btn"
                      data-testid={`share-cloud-doc-${doc.id}`}
                      onClick={() => void openShareDialog('doc', doc.id, doc.name)}
                      title={t('cloud_docs.actions.share', 'Share')}
                      aria-label={t('cloud_docs.actions.share', 'Share')}
                    >
                      <ShareIcon />
                    </button>
                    <div class="cloud-docs-menu-wrap">
                      <button
                        type="button"
                        class="cloud-docs-icon-btn"
                        data-testid={`cloud-doc-more-${doc.id}`}
                        aria-expanded={isMenuOpen}
                        aria-label={t('cloud_docs.actions.more', 'More actions')}
                        onClick={() => {
                          setContextMenu(null);
                          setOpenMenu(isMenuOpen ? null : { kind: 'doc', id: doc.id });
                        }}
                      >
                        <MoreVertIcon />
                      </button>
                      {isMenuOpen && (
                        <div class="cloud-docs-popover-menu" data-testid="cloud-docs-row-menu" role="menu">
                          <button
                            type="button"
                            class="cloud-docs-popover-item"
                            data-testid={`ai-index-cloud-doc-${doc.id}`}
                            onClick={() => void handleToggleDocAiIndex(doc)}
                          >
                            {getAiIndexToggleLabel(docMode, docAutoIndexed)}
                          </button>
                          <button
                            type="button"
                            class="cloud-docs-popover-item"
                            data-testid={`generate-summary-cloud-doc-${doc.id}`}
                            disabled={busy || generatingDocIds.has(doc.id)}
                            onClick={() => void handleGenerateDocSummary(doc.id)}
                          >
                            {t('cloud_docs.ai_summary.generate_doc', 'Generate / Update AI Summary')}
                          </button>
                          <button
                            type="button"
                            class="cloud-docs-popover-item"
                            data-testid={`rename-cloud-doc-${doc.id}`}
                            onClick={() => {
                              setOpenMenu(null);
                              setRenamingTarget({
                                kind: 'doc',
                                id: doc.id,
                                value: doc.name,
                                aiSummary: doc.aiSummary ?? '',
                                initialAiSummary: doc.aiSummary ?? '',
                              });
                            }}
                          >
                            {t('cloud_docs.actions.rename', 'Rename')}
                          </button>
                          <button
                            type="button"
                            class="cloud-docs-popover-item"
                            data-testid={`move-cloud-doc-${doc.id}`}
                            onClick={() => {
                              setOpenMenu(null);
                              setMovingTarget({ kind: 'doc', id: doc.id });
                              setMovingFolderTargetId(doc.folderId ?? '');
                            }}
                          >
                            {t('cloud_docs.actions.move', 'Move')}
                          </button>
                          <button
                            type="button"
                            class="cloud-docs-popover-item is-danger"
                            data-testid={`delete-cloud-doc-${doc.id}`}
                            onClick={() => {
                              setOpenMenu(null);
                              setConfirmDelete({ kind: 'doc', id: doc.id, name: doc.name });
                            }}
                          >
                            {t('common.delete', 'Delete')}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      </>
      {previewStageNodes}
      {mainChat && !standalone && isMobileViewport && (
        <CloudDocsMainChatFloat
          mainChat={mainChat}
          activePreviewQuote={null}
          onOpenDoc={handleOpenDocFromMiniChat}
          onRemoteDesktopClick={onRemoteDesktopClick}
          heightStorageKey={CLOUD_DOCS_MINI_CHAT_HEIGHT_STORAGE_KEY}
        />
      )}
      <>
      {!isAccountScopeTransitionPending && renderContextMenu()}
      {!isAccountScopeTransitionPending && renderShareModal()}
      </>
    </div>
  );
}
