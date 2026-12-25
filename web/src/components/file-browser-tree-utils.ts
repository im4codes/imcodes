/**
 * Pure tree, path, git-rollup, and drag-and-drop helpers for FileBrowser.
 * Supports Unix `/`, Windows `\`, drive roots (`C:\`), `~`, and `:session-root:` paths.
 */

export type DirGitStatusKind = 'modified' | 'deleted' | 'added' | 'untracked';
export type FsPathStyle = 'posix' | 'windows';

export const WINDOWS_DRIVE_ABSOLUTE_RE = /^[A-Za-z]:[/\\]/;
export const WINDOWS_UNC_RE = /^\\\\[^\\/]+\\[^\\/]+(?:[\\/]|$)/;
export const WINDOWS_UNC_FORWARD_RE = /^\/\/[^\\/]+\/[^\\/]+(?:\/|$)/;
export const WINDOWS_UNC_ROOT_RE = /^(\\\\[^\\/]+\\[^\\/]+)(?:[\\/](.*))?$/;
export const WINDOWS_UNC_FORWARD_ROOT_RE = /^(\/\/[^\\/]+\/[^\\/]+)(?:\/(.*))?$/;

/** True for either backslash (`\\server\share`) or forward-slash (`//server/share`) UNC paths. */
export function isAnyUncPath(p: string): boolean {
  return WINDOWS_UNC_RE.test(p) || WINDOWS_UNC_FORWARD_RE.test(p);
}

/** Detect path style strictly from its root prefix (never from embedded `\` in POSIX names). */
export function detectRootPathStyle(p: string): FsPathStyle | null {
  if (WINDOWS_UNC_RE.test(p) || WINDOWS_DRIVE_ABSOLUTE_RE.test(p) || p.startsWith('~\\')) {
    return 'windows';
  }
  if (p.startsWith('/') || p === '~' || p.startsWith('~/')) {
    return 'posix';
  }
  return null;
}

function isWindowsStylePath(p: string, styleHint?: FsPathStyle): boolean {
  const detected = detectRootPathStyle(p);
  if (detected) return detected === 'windows';
  if (styleHint) return styleHint === 'windows';
  return p.startsWith('\\');
}

/** Symmetric path-style resolution for two-operand comparisons (preserving POSIX literal `\`). */
function resolveComparisonStyle(a: string, b: string, styleHint?: FsPathStyle): FsPathStyle {
  if (styleHint === 'windows') return 'windows';
  const sa = detectRootPathStyle(a);
  const sb = detectRootPathStyle(b);
  if (sa === 'windows' && (sb === 'windows' || sb === null || isAnyUncPath(b))) return 'windows';
  if (sb === 'windows' && (sa === 'windows' || sa === null || isAnyUncPath(a))) return 'windows';
  if (!sa && !sb && (a.startsWith('\\') || b.startsWith('\\'))) return 'windows';
  return 'posix';
}

export interface TreeNavNode {
  id: string;
  name: string;
  isDir: boolean;
  hidden?: boolean;
  children?: TreeNavNode[];
}

export interface VisibleTreeEntry {
  node: TreeNavNode;
  depth: number;
  parentId: string | null;
}

const DIR_GIT_SEVERITY: Record<DirGitStatusKind, number> = {
  modified: 4,
  deleted: 3,
  added: 2,
  untracked: 1,
};

/**
 * Strip trailing directory separators except Unix `/` and Windows drive roots (`C:\`, `C:/`).
 * For POSIX paths, literal trailing `\` characters are preserved verbatim.
 */
export function normalizeFsPath(p: string, styleHint?: FsPathStyle): string {
  if (!p) return p;
  if (!isWindowsStylePath(p, styleHint)) {
    if (p === '/' || p === '~') return p;
    const trimmed = p.replace(/\/+$/, '');
    if (!trimmed) return '/';
    return trimmed;
  }
  if (p === '/' || p === '\\') return p;
  if (/^[A-Za-z]:[/\\]$/.test(p)) return p;
  const trimmed = p.replace(/[/\\]+$/, '');
  if (!trimmed) return p.startsWith('\\') ? '\\' : '/';
  if (/^[A-Za-z]:$/.test(trimmed)) return trimmed + (p.includes('\\') ? '\\' : '/');
  return trimmed;
}

/** Determine the string's native separator (`\` or `/`), never treating literal POSIX `\` as a separator. */
export function getPathSeparator(p: string, styleHint?: FsPathStyle): '/' | '\\' {
  const detected = detectRootPathStyle(p);
  if (detected === 'posix' || (styleHint === 'posix' && detected !== 'windows')) return '/';
  return p.includes('\\') ? '\\' : '/';
}

/** Return the basename segment of a Unix, Windows, or scoped path. */
export function getPathBasename(p: string, styleHint?: FsPathStyle): string {
  const isWin = isWindowsStylePath(p, styleHint);
  const norm = normalizeFsPath(p, isWin ? 'windows' : 'posix');
  if (norm === '/' || /^[A-Za-z]:[/\\]$/.test(norm)) return norm;
  const parts = norm.split(isWin ? /[/\\]/ : /\//).filter(Boolean);
  return parts.pop() || norm;
}

/**
 * Return parent directory path or null if already at a root (`/`, `C:\`, `C:/`, `\\srv\share`, `~`, `:session-root:`).
 */
export function getParentDirPath(p: string, styleHint?: FsPathStyle): string | null {
  if (!p) return null;
  if (p === '/' || p === '~' || /^:[a-z0-9-]+:$/.test(p) || /^[A-Za-z]:[/\\]?$/.test(p)) {
    return null;
  }
  const isWin = isWindowsStylePath(p, styleHint);
  const normalized = p.replace(isWin ? /[/\\]+$/ : /\/+$/, '');
  if (!normalized) return null;
  if ((isWin || WINDOWS_UNC_FORWARD_RE.test(normalized)) && /^(\\\\|\/\/)[^\\/]+[\\/][^\\/]+$/.test(normalized)) {
    return null;
  }
  const idx = isWin
    ? Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
    : normalized.lastIndexOf('/');
  if (idx < 0) return null;
  const sep = isWin ? (normalized[idx] as '/' | '\\') : '/';
  if (idx === 0) return sep;
  let parent = normalized.slice(0, idx);
  if (isWin && /^[A-Za-z]:$/.test(parent)) parent += sep;
  return parent;
}

/** Build child path preserving parent path's separator style. */
export function buildChildFsPath(parentPath: string, childName: string, styleHint?: FsPathStyle): string {
  const sep = getPathSeparator(parentPath, styleHint);
  return `${parentPath}${parentPath.endsWith(sep) ? '' : sep}${childName}`;
}

/** Validate single file or folder entry name (non-empty, no separators, not `.` or `..`). */
export function isValidEntryName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  return !trimmed.includes('/') && !trimmed.includes('\\');
}

/**
 * Check whether `candidatePath` is identical to or strictly inside `ancestorPath`.
 * Preserves literal `\` on POSIX paths while normalizing `/` vs `\` and drive case on Windows.
 */
export function isPathEqualOrDescendant(candidatePath: string, ancestorPath: string, styleHint?: FsPathStyle): boolean {
  if (!candidatePath || !ancestorPath) return false;
  const style = resolveComparisonStyle(candidatePath, ancestorPath, styleHint);
  if (style === 'windows') {
    const normCandidate = normalizeFsPath(candidatePath, 'windows').replace(/\\/g, '/');
    const normAncestor = normalizeFsPath(ancestorPath, 'windows').replace(/\\/g, '/');
    if (normCandidate === normAncestor) return true;
    if (normAncestor === '/') return normCandidate.startsWith('/');
    if (/^[A-Za-z]:\/$/.test(normAncestor)) {
      return normCandidate.toLowerCase().startsWith(normAncestor.toLowerCase());
    }
    const isWin = /^[A-Za-z]:\//.test(normAncestor) || /^[A-Za-z]:\//.test(normCandidate) || normAncestor.startsWith('//') || normCandidate.startsWith('//');
    if (isWin) {
      return normCandidate.toLowerCase().startsWith(`${normAncestor.toLowerCase()}/`);
    }
    return normCandidate.startsWith(`${normAncestor}/`);
  }
  const normCandidate = normalizeFsPath(candidatePath, 'posix');
  const normAncestor = normalizeFsPath(ancestorPath, 'posix');
  if (normCandidate === normAncestor) return true;
  if (normAncestor === '/') return normCandidate.startsWith('/');
  return normCandidate.startsWith(`${normAncestor}/`);
}

/** Check whether two paths denote the same normalized location (root-style aware and symmetric). */
export function areFsPathsEqual(a: string, b: string, styleHint?: FsPathStyle): boolean {
  if (a === b) return true;
  const style = resolveComparisonStyle(a, b, styleHint);
  if (style === 'windows') {
    const na = normalizeFsPath(a, 'windows').replace(/\\/g, '/');
    const nb = normalizeFsPath(b, 'windows').replace(/\\/g, '/');
    if (/^[A-Za-z]:\//.test(na) || /^[A-Za-z]:\//.test(nb) || na.startsWith('//') || nb.startsWith('//')) {
      return na.toLowerCase() === nb.toLowerCase();
    }
    return na === nb;
  }
  return normalizeFsPath(a, 'posix') === normalizeFsPath(b, 'posix');
}

/** Compute relative path from `rootPath` to `fullPath` when nested under `rootPath`; otherwise `fullPath`. */
export function toRelativeDisplayPath(fullPath: string, rootPath: string, styleHint?: FsPathStyle): string {
  const style = resolveComparisonStyle(fullPath, rootPath, styleHint);
  const normFull = normalizeFsPath(fullPath, style);
  const normRoot = normalizeFsPath(rootPath, style);
  if (!normRoot) return normFull;
  if (areFsPathsEqual(normFull, normRoot, style)) return '.';
  if (!isPathEqualOrDescendant(normFull, normRoot, style)) return normFull;
  if (normRoot === '/' || /^[A-Za-z]:[/\\]$/.test(normRoot)) {
    return normFull.slice(normRoot.length);
  }
  return normFull.slice(normRoot.length + 1);
}

/** Propagate descendant git changes up to every ancestor folder (ignoring `'!!'` gitignored entries). */
export function computeDirGitStatus(
  modifiedFiles: ReadonlyMap<string, string>,
): Map<string, DirGitStatusKind> {
  const result = new Map<string, DirGitStatusKind>();
  for (const [filePath, code] of modifiedFiles) {
    if (code === '!!') continue;
    const status: DirGitStatusKind = code === '??'
      ? 'untracked'
      : code === 'A'
        ? 'added'
        : code === 'D'
          ? 'deleted'
          : 'modified';
    let cur = getParentDirPath(filePath);
    let guard = 0;
    while (cur && guard++ < 64) {
      const existing = result.get(cur);
      if (!existing || DIR_GIT_SEVERITY[status] > DIR_GIT_SEVERITY[existing]) {
        result.set(cur, status);
      }
      cur = getParentDirPath(cur);
    }
  }
  return result;
}

/** Pre-selection range for inline rename: filename stem before extension, or full name for folders/dotfiles. */
export function getRenameSelectionRange(name: string, isDir: boolean): { start: number; end: number } {
  if (isDir) return { start: 0, end: name.length };
  const lastDot = name.lastIndexOf('.');
  if (lastDot > 0) return { start: 0, end: lastDot };
  return { start: 0, end: name.length };
}

/** Guard drag-and-drop move against missing inputs, non-directories, same-parent, self, and descendant drops. */
export function canDropPathIntoDir(sourcePath: string, targetDirPath: string): boolean {
  if (!sourcePath || !targetDirPath) return false;
  if (areFsPathsEqual(sourcePath, targetDirPath)) return false;
  const sourceParent = getParentDirPath(sourcePath);
  if (sourceParent && areFsPathsEqual(sourceParent, targetDirPath)) return false;
  if (isPathEqualOrDescendant(targetDirPath, sourcePath)) return false;
  return true;
}

/** Flatten currently visible tree rows in visual top-to-bottom order for keyboard navigation. */
export function collectVisibleTreeEntries(
  roots: readonly TreeNavNode[],
  expandedPaths: ReadonlySet<string>,
  showHidden: boolean,
  forceExpanded?: ReadonlySet<string>,
): VisibleTreeEntry[] {
  const out: VisibleTreeEntry[] = [];
  const visit = (nodes: readonly TreeNavNode[], depth: number, parentId: string | null) => {
    for (const node of nodes) {
      if (!showHidden && node.hidden) continue;
      out.push({ node, depth, parentId });
      const isExpanded = node.isDir && (expandedPaths.has(node.id) || Boolean(forceExpanded?.has(node.id)));
      if (isExpanded && node.children?.length) {
        visit(node.children, depth + 1, node.id);
      }
    }
  };
  visit(roots, 0, null);
  return out;
}

/** Check whether any path segment (excluding `.` and `..`) starts with `.`. */
export function hasHiddenPathSegment(p: string | null | undefined, styleHint?: FsPathStyle): boolean {
  if (!p) return false;
  const isWin = isWindowsStylePath(p, styleHint);
  const norm = normalizeFsPath(p, isWin ? 'windows' : 'posix');
  return norm.split(isWin ? /[/\\]/ : /\//).some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..');
}

/**
 * Rebase `targetPath` from a requested alias/key `requestedNodeId` (e.g. `~` or `~/sub`)
 * onto the daemon-resolved directory `resolvedParent` (e.g. `/home/alice` or `/home/alice/sub`).
 */
export function rebaseHighlightPath(
  targetPath: string,
  requestedNodeId: string,
  resolvedParent: string,
): string | null {
  if (!targetPath || !requestedNodeId || !resolvedParent) return null;
  const style: FsPathStyle = detectRootPathStyle(resolvedParent)
    ?? detectRootPathStyle(requestedNodeId)
    ?? detectRootPathStyle(targetPath)
    ?? 'posix';
  const normTarget = normalizeFsPath(targetPath, style);
  const normReq = normalizeFsPath(requestedNodeId, style);
  const normResolved = normalizeFsPath(resolvedParent, style);
  if (areFsPathsEqual(normReq, normResolved, style)) return null;
  if (!isPathEqualOrDescendant(normTarget, normReq, style)) return null;
  if (areFsPathsEqual(normTarget, normReq, style)) return normResolved;
  const rel = toRelativeDisplayPath(normTarget, normReq, style);
  if (!rel || rel === '.') return normResolved;
  const sep = style === 'windows' ? getPathSeparator(normResolved, 'windows') : '/';
  let out = normResolved;
  for (const seg of rel.split(style === 'windows' ? /[/\\]/ : /\//).filter(Boolean)) {
    out = buildChildFsPath(out, seg, style);
  }
  return style === 'windows' && sep === '\\' ? out.replace(/\//g, '\\') : out;
}
