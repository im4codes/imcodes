import { resolveLocalParentDir } from '@shared/chat-local-path.js';
import { DELIVERABLE_ITEM_KINDS, type DeliverableItemKind } from '@shared/deliverables.js';
import {
  WINDOWS_DRIVE_ABSOLUTE_RE,
  WINDOWS_UNC_RE,
  WINDOWS_UNC_ROOT_RE,
  WINDOWS_UNC_FORWARD_ROOT_RE,
  detectRootPathStyle,
  isAnyUncPath,
  type FsPathStyle,
} from '../components/file-browser-tree-utils.js';
import { MOBILE_FLOATING_PANEL_Z_OFFSET, resolveMobileFloatingPanelZIndex } from '../window-stack.js';

export interface ResolvedDeliverableRevealPaths {
  resolvedPath: string;
  dir: string;
  highlightPath: string | undefined;
}

const FULL_VIEWPORT_MAXIMIZED_FLOOR = 9990;
const SYSTEM_DIALOG_Z_CEILING = 19960;
const REVEAL_WINDOW_Z_CEILING = 19920;
const REVEAL_WINDOW_LAYER_GAP = 20;
const PREVIEW_OVER_REVEAL_GAP = 20;

type RevealPathStyle = FsPathStyle;

/**
 * Determine path-folding context from the *raw* `baseDir` (before any `'~'` fallback):
 * 1. Explicit POSIX `baseDir` (single-slash `/...` excluding `//`, `'~'`, or `'~/...'`) -> `'posix'`.
 * 2. Explicit Windows/UNC `baseDir` (`C:\...`, `C:/...`, `~\...`, `\\srv\share...`, `//srv/share...`) -> `'windows'`.
 * 3. Missing/empty `baseDir` (`undefined` / `null` / `''`) -> `'windows'` for forward-slash UNC clamping.
 */
function resolveRevealPlatformContext(baseDir: string | null | undefined): RevealPathStyle {
  const trimmed = baseDir?.trim() ?? '';
  if (!trimmed) return 'windows';
  if (
    WINDOWS_UNC_RE.test(trimmed)
    || WINDOWS_UNC_FORWARD_ROOT_RE.test(trimmed)
    || WINDOWS_DRIVE_ABSOLUTE_RE.test(trimmed)
    || trimmed.startsWith('~\\')
  ) {
    return 'windows';
  }
  if ((trimmed.startsWith('/') && !trimmed.startsWith('//')) || trimmed === '~' || trimmed.startsWith('~/')) {
    return 'posix';
  }
  return 'posix';
}

function isAbsoluteLocalPath(path: string): boolean {
  return path.startsWith('/')
    || path === '~'
    || path.startsWith('~/')
    || path.startsWith('~\\')
    || WINDOWS_DRIVE_ABSOLUTE_RE.test(path)
    || WINDOWS_UNC_RE.test(path);
}

/**
 * Fold lexical `.`/`..` and duplicate separators for a filesystem path without any
 * Markdown/URL decoding or trailing-punctuation stripping.
 * In `'windows'` context, forward-slash UNC paths (`//server/share/...`) keep their
 * share root and clamp `..` at `//server/share`.
 * In `'posix'` context, leading `//` uses standard POSIX lexical folding (`//a/../b` -> `/b`)
 * and literal `\` characters inside POSIX filenames remain verbatim.
 */
function foldLexicalPath(input: string, fallbackStyle: RevealPathStyle = 'posix'): string {
  const trimmed = input.trim();
  if (!trimmed) return trimmed;

  const uncMatch = WINDOWS_UNC_ROOT_RE.exec(trimmed);
  if (uncMatch) {
    const shareRoot = uncMatch[1]!;
    const rest = uncMatch[2] ?? '';
    const parts: string[] = [];
    for (const part of rest.split(/[/\\]+/)) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (parts.length > 0) parts.pop();
        continue;
      }
      parts.push(part);
    }
    return parts.length > 0 ? `${shareRoot}\\${parts.join('\\')}` : shareRoot;
  }

  if (fallbackStyle === 'windows') {
    const uncForwardMatch = WINDOWS_UNC_FORWARD_ROOT_RE.exec(trimmed);
    if (uncForwardMatch) {
      const shareRoot = uncForwardMatch[1]!;
      const rest = uncForwardMatch[2] ?? '';
      const parts: string[] = [];
      for (const part of rest.split(/[/\\]+/)) {
        if (!part || part === '.') continue;
        if (part === '..') {
          if (parts.length > 0) parts.pop();
          continue;
        }
        parts.push(part);
      }
      return parts.length > 0 ? `${shareRoot}/${parts.join('/')}` : shareRoot;
    }
  }

  const isDrive = WINDOWS_DRIVE_ABSOLUTE_RE.test(trimmed);
  const isWindowsHome = trimmed.startsWith('~\\');
  const isPosixAbs = trimmed.startsWith('/');
  const isPosixHome = trimmed === '~' || trimmed.startsWith('~/');
  const style: RevealPathStyle = isDrive || isWindowsHome
    ? 'windows'
    : isPosixAbs || isPosixHome
      ? 'posix'
      : fallbackStyle;

  if (style === 'posix') {
    const prefix = isPosixAbs ? '/' : isPosixHome ? (trimmed === '~' ? '~' : '~/') : '';
    const body = isPosixAbs
      ? trimmed.slice(1)
      : isPosixHome
        ? trimmed.slice(trimmed === '~' ? 1 : 2)
        : trimmed;
    const parts: string[] = [];
    for (const part of body.split(/\/+/)) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (parts.length > 0 && parts[parts.length - 1] !== '..') {
          parts.pop();
        } else if (!prefix) {
          parts.push(part);
        }
        continue;
      }
      parts.push(part);
    }
    if (prefix === '~/') {
      return parts.length > 0 ? `~/${parts.join('/')}` : '~';
    }
    if (prefix === '~') {
      return '~';
    }
    if (prefix === '/') {
      return parts.length > 0 ? `/${parts.join('/')}` : '/';
    }
    return parts.length > 0 ? parts.join('/') : '.';
  }

  const sep = isDrive ? (trimmed.includes('\\') ? '\\' : (trimmed[2] === '/' ? '/' : '\\')) : '\\';
  const prefix = isDrive
    ? `${trimmed.slice(0, 2)}${sep}`
    : isWindowsHome
      ? '~\\'
      : (trimmed.startsWith('\\') || trimmed.startsWith('/') ? sep : '');
  const body = isDrive
    ? trimmed.slice(2)
    : isWindowsHome
      ? trimmed.slice(2)
      : prefix ? trimmed.slice(1) : trimmed;
  const parts: string[] = [];
  for (const part of body.split(/[/\\]+/)) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') {
        parts.pop();
      } else if (!prefix) {
        parts.push(part);
      }
      continue;
    }
    parts.push(part);
  }
  if (isWindowsHome) {
    return parts.length > 0 ? `~\\${parts.join('\\')}` : '~';
  }
  const joined = `${prefix}${parts.join(sep)}`;
  return joined || (prefix || '.');
}

/**
 * Resolve a deliverable's local file or directory path against `baseDir` (projectDir / session workdir)
 * and derive both `dir` and `highlightPath` from that exact same preserved filesystem path.
 */
export function resolveDeliverableRevealPaths(
  rawTargetPath: string,
  kind: DeliverableItemKind,
  baseDir: string | null | undefined,
): ResolvedDeliverableRevealPaths {
  const cleaned = rawTargetPath.trim();
  const root = (baseDir && baseDir.trim()) || '~';
  const platformStyle = resolveRevealPlatformContext(baseDir);
  const rootStyle: RevealPathStyle = detectRootPathStyle(root) ?? 'posix';
  let combined: string;
  let pathStyle: RevealPathStyle;
  if (isAbsoluteLocalPath(cleaned)) {
    pathStyle = platformStyle === 'windows' && isAnyUncPath(cleaned)
      ? 'windows'
      : (detectRootPathStyle(cleaned) ?? platformStyle);
    combined = cleaned;
  } else {
    pathStyle = platformStyle;
    if (rootStyle === 'windows') {
      const cleanRoot = WINDOWS_UNC_RE.test(root)
        ? root.replace(/[\\/]+$/, '')
        : (root.replace(/[/\\]+$/, '') || '\\');
      const sep = WINDOWS_UNC_RE.test(root)
        ? '\\'
        : (WINDOWS_DRIVE_ABSOLUTE_RE.test(root) && !root.includes('\\') && root[2] === '/' ? '/' : '\\');
      const rel = cleaned.replace(/^[/\\]+/, '');
      combined = rel ? `${cleanRoot}${sep}${sep === '\\' ? rel.replace(/\//g, '\\') : rel}` : cleanRoot;
    } else {
      const cleanRoot = root.replace(/\/+$/, '') || '/';
      const rel = cleaned.replace(/^\/+/, '');
      combined = rel ? (cleanRoot === '/' ? `/${rel}` : `${cleanRoot}/${rel}`) : cleanRoot;
    }
  }
  const resolvedPath = foldLexicalPath(combined, pathStyle);
  const foldedRoot = foldLexicalPath(root, platformStyle);
  const isDir = kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR;
  const dir = isDir
    ? resolvedPath
    : resolveLocalParentDir(resolvedPath, foldedRoot);
  return {
    resolvedPath,
    dir,
    highlightPath: isDir ? undefined : resolvedPath,
  };
}

export interface DeliverableRevealZIndexInput {
  isMobile: boolean;
  stackZIndex: number;
  cloudDocsOpen?: boolean;
  cloudDocsZIndex?: number;
  cloudDocsFullViewportMaximized?: boolean;
  remoteDesktopOpen?: boolean;
  remoteDesktopZIndex?: number;
  remoteDesktopWallOpen?: boolean;
  remoteDesktopWallZIndex?: number;
  machineTerminalOpen?: boolean;
  machineTerminalZIndex?: number;
  controlledNodesOpen?: boolean;
  controlledNodesZIndex?: number;
  enterpriseOverlayActive?: boolean;
}

/**
 * Compute the z-index for the standalone deliverable file browser window so it always stays
 * above active source overlays (including mobile CloudDocs=8520, RemoteDesktop, and desktop
 * full-viewport maximized windows at 9990) while staying strictly below system modals (20000+).
 */
export function resolveDeliverableFileBrowserZIndex(input: DeliverableRevealZIndexInput): number {
  const base = input.isMobile
    ? resolveMobileFloatingPanelZIndex(input.stackZIndex)
    : input.stackZIndex;
  let floor = base;

  const raiseOver = (open: boolean | undefined, rawZ: number | undefined, fullViewportMax?: boolean) => {
    if (!open || typeof rawZ !== 'number' || !Number.isFinite(rawZ)) return;
    let effective = input.isMobile ? resolveMobileFloatingPanelZIndex(rawZ) : rawZ;
    if (!input.isMobile && fullViewportMax) {
      effective = Math.max(effective, FULL_VIEWPORT_MAXIMIZED_FLOOR);
    }
    floor = Math.max(floor, effective + REVEAL_WINDOW_LAYER_GAP);
  };

  raiseOver(input.cloudDocsOpen, input.cloudDocsZIndex, input.cloudDocsFullViewportMaximized);
  raiseOver(input.remoteDesktopOpen, input.remoteDesktopZIndex, !input.isMobile && Boolean(input.remoteDesktopOpen));
  raiseOver(input.remoteDesktopWallOpen, input.remoteDesktopWallZIndex, !input.isMobile && Boolean(input.remoteDesktopWallOpen));
  raiseOver(input.machineTerminalOpen, input.machineTerminalZIndex);
  raiseOver(input.controlledNodesOpen, input.controlledNodesZIndex);

  if (input.enterpriseOverlayActive) {
    floor = Math.max(floor, 10040);
  }
  return Math.min(REVEAL_WINDOW_Z_CEILING, floor);
}

/** Ensure a file preview opened from the standalone deliverable file browser stays above it. */
export function resolveFilePreviewOverRevealZIndex(
  basePreviewZIndex: number,
  revealWindowZIndex: number,
  revealWindowOpen: boolean,
  isMobile = false,
): number {
  if (!revealWindowOpen) return basePreviewZIndex;
  const targetEffectiveZ = Math.min(SYSTEM_DIALOG_Z_CEILING, revealWindowZIndex + PREVIEW_OVER_REVEAL_GAP);
  if (isMobile) {
    // FloatingPanel adds MOBILE_FLOATING_PANEL_Z_OFFSET (2000) on mobile.
    return Math.max(basePreviewZIndex, targetEffectiveZ - MOBILE_FLOATING_PANEL_Z_OFFSET);
  }
  return Math.max(basePreviewZIndex, targetEffectiveZ);
}
