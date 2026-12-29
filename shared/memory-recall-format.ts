import type { ProcessedContextClass, ProcessedContextProjectionStatus } from './context-types.js';
import { stripNonWhitespaceControlChars } from './text-sanitize.js';
import {
  CLOUD_SKILL_DOCS_INDEX_FOLD_TOP_DOCS,
  CLOUD_SKILL_DOCS_INDEX_MAX_CHARS,
  CLOUD_SKILL_DOCS_INDEX_MAX_ITEMS,
  type CloudSkillDocIndexFolderSummary,
  type CloudSkillDocIndexItem,
  type CloudSkillDocIndexResponse,
  formatCloudDocCitation,
  sanitizeCloudDocAiSummary,
} from './cloud-docs.js';

export interface RelatedPastWorkRenderableItem {
  projectId: string;
  summary: string;
  /** Compact handle (e.g. `proj:k3m7q2xw9pz4a`) the agent can redeem via
   *  get_memory_sources when a summary alone isn't enough. Omitted for records
   *  that aren't addressable (raw events). */
  ref?: string;
  projectionClass?: ProcessedContextClass;
  hitCount?: number;
  lastUsedAt?: number;
  status?: ProcessedContextProjectionStatus;
  relevanceScore?: number;
}

export const RELATED_PAST_WORK_HEADER = '[Related past work]';
export const STARTUP_PROJECT_MEMORY_HEADER = '# Recent project memory (reference only)';
export const STARTUP_SKILL_INDEX_HEADER = '# Available skills (read on demand)';
export const STARTUP_CLOUD_SKILL_DOCS_HEADER = '# Cloud skill documents (read on demand)';

const MARKDOWN_HEADING = /^\s{0,3}#{1,6}\s+/;

/**
 * Condense a stored summary into one injected line.
 *
 * Taking `split('\n')[0]` verbatim produced lines that were nothing but a
 * markdown heading — a whole recall block reading `- [recent] ## Problem` tells
 * the agent nothing about whether the memory is relevant. Keep the heading as a
 * label and pull the first real content line up next to it, so the line reads
 * `Problem: uploads fail when the disk is full`.
 */
export function formatRelatedPastWorkSummary(summary: string, maxLength = 200): string {
  const cleaned = stripNonWhitespaceControlChars(summary);
  const lines = cleaned.split('\n').map((line) => line.trim()).filter(Boolean);
  const firstLine = lines[0];
  if (!firstLine) return '';
  let label = '';
  let rest = lines;
  if (MARKDOWN_HEADING.test(firstLine)) {
    label = firstLine.replace(MARKDOWN_HEADING, '').replace(/\s*:\s*$/, '');
    rest = lines.slice(1);
  }
  const body = rest.find((line) => !MARKDOWN_HEADING.test(line)) ?? '';
  const text = label && body ? `${label}: ${body}` : (body || label || firstLine);
  return text.slice(0, maxLength);
}

/** `(proj:abc…) ` prefix, or '' when the record has no redeemable handle. */
function formatRefPrefix(ref: string | undefined): string {
  return ref ? `(${ref}) ` : '';
}

export function formatRelatedPastWorkLine(item: Pick<RelatedPastWorkRenderableItem, 'projectId' | 'summary' | 'ref'>): string {
  return `- [${item.projectId}] ${formatRefPrefix(item.ref)}${formatRelatedPastWorkSummary(item.summary)}`;
}

export function buildRelatedPastWorkText(items: ReadonlyArray<Pick<RelatedPastWorkRenderableItem, 'projectId' | 'summary' | 'ref'>>): string {
  return `${RELATED_PAST_WORK_HEADER}\n<related-past-work advisory="true">\n${items.map((item) => formatRelatedPastWorkLine(item)).join('\n')}\n</related-past-work>`;
}

export function buildStartupProjectMemoryText(items: ReadonlyArray<Pick<RelatedPastWorkRenderableItem, 'summary' | 'projectionClass' | 'ref'>>): string {
  const lines = items.map((item) => {
    const label = item.projectionClass === 'durable_memory_candidate' ? 'important' : 'recent';
    return `- [${label}] ${formatRefPrefix(item.ref)}${formatRelatedPastWorkSummary(item.summary, 300)}`;
  });
  return `${STARTUP_PROJECT_MEMORY_HEADER}\n<recent-project-memory advisory="true">\n${lines.join('\n')}\n</recent-project-memory>`;
}

export function renderStartupManagedSkillsText(
  entries: ReadonlyArray<{ id: string; text: string }>,
): string {
  if (entries.length === 0) return '';
  return [
    STARTUP_SKILL_INDEX_HEADER,
    '<startup-skills-index advisory="true">',
    'Managed entries are bounded metadata only. When a user invokes one, call capability_status with the exact capabilityId and activate:true. If the named Skill is absent from this budgeted catalog, call capability_list with a narrow query first; legacy entries remain read-on-demand hints.',
    ...entries.map((entry) => [
      `- [skill] ${formatRelatedPastWorkSummary(entry.id, 120)}`,
      entry.text,
    ].join('\n')),
    '</startup-skills-index>',
  ].join('\n');
}

const CLOUD_SKILL_DOCS_FOOTER =
  'Read skill bodies on demand via cloud_docs(["read", "<docId>"]). Other docs can be searched via cloud_docs(["list", "--search", "<query>"]).';
const CLOUD_SKILL_DOCS_FOLDED_SOFT_RESERVE_CHARS = 360;

function sanitizePromptPathLabel(raw: string, maxChars = 80): string {
  return raw
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/[<>[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

export function formatCloudSkillDocLine(doc: CloudSkillDocIndexItem): string {
  const safeTitle = sanitizeCloudDocAiSummary(doc.name, 200) || doc.name;
  const citation = formatCloudDocCitation(safeTitle, doc.id);
  const folderLabel = doc.folderPath ? sanitizePromptPathLabel(doc.folderPath, 60) : '';
  const scopeTag = folderLabel
    ? ` [${folderLabel}${doc.shared ? ' (shared)' : ''}]`
    : doc.shared
      ? ' [(shared)]'
      : '';
  const summary = sanitizeCloudDocAiSummary(doc.summary);
  return `- ${citation}${scopeTag}${summary ? `: ${summary}` : ''}`;
}

function renderCloudSkillDocsEnvelope(
  docLines: readonly string[],
  foldedLine: string,
  options?: { replacePrevious?: boolean; visibility?: 'actor_private' | 'shared_common' },
): string {
  const scopeNote = options?.visibility === 'shared_common'
    ? 'Scope note: this shared-session catalog contains ONLY Cloud Docs mutually authorized for all session participants.'
    : undefined;
  const replaceNote = options?.replacePrevious
    ? (docLines.length === 0 && !foldedLine
        ? 'Catalog update: previously injected Cloud Docs AI skill entries are now empty/inactive (unpinned, excluded, or access revoked). Ignore all earlier <cloud-skill-docs> entries from prior turns.'
        : 'Catalog update: this list supersedes any earlier <cloud-skill-docs> catalog in prior turns.')
    : undefined;
  return [
    STARTUP_CLOUD_SKILL_DOCS_HEADER,
    '<cloud-skill-docs advisory="true">',
    ...(scopeNote ? [scopeNote] : []),
    ...(replaceNote ? [replaceNote] : []),
    ...docLines,
    ...(foldedLine ? [foldedLine] : []),
    ...(docLines.length === 0 && !foldedLine ? [] : [CLOUD_SKILL_DOCS_FOOTER]),
    '</cloud-skill-docs>',
  ].join('\n');
}

function fitFoldedFoldersForBudget(
  folders: readonly CloudSkillDocIndexFolderSummary[],
  totalMatched: number,
  maxHintChars: number,
): { keptFolders: CloudSkillDocIndexFolderSummary[]; foldedLine: string } {
  if (folders.length === 0 || maxHintChars <= 0) {
    return { keptFolders: [], foldedLine: '' };
  }
  const prefix = `More skill folders (${totalMatched} matched; expand via cloud_docs(["list", "--folder", "<folderId>"])): `;
  const keptHints: string[] = [];
  const keptFolders: CloudSkillDocIndexFolderSummary[] = [];

  for (let i = 0; i < folders.length; i += 1) {
    const folder = folders[i]!;
    const hint = `${sanitizePromptPathLabel(folder.name, 48) || folder.id} (id=${folder.id}, ${folder.docCount}${folder.shared ? ', shared' : ''})`;
    const omitted = folders.length - (i + 1);
    const suffix = omitted > 0 ? `; +${omitted} more` : '';
    const candidate = `${prefix}${[...keptHints, hint].join('; ')}${suffix}`;
    if (candidate.length <= maxHintChars) {
      keptHints.push(hint);
      keptFolders.push(folder);
      continue;
    }
    break;
  }

  if (keptHints.length === 0) {
    // Minimal bounded folder hint fallback if budget is too tight for prefix + full hint
    const first = folders[0]!;
    const shortHint = `${sanitizePromptPathLabel(first.name, 24) || first.id} (id=${first.id}, ${first.docCount})`;
    const omitted = folders.length - 1;
    const suffix = omitted > 0 ? `; +${omitted} more` : '';
    const minimal = `${prefix}${shortHint}${suffix}`;
    if (minimal.length <= maxHintChars) {
      return { keptFolders: [first], foldedLine: minimal };
    }
    return { keptFolders: [], foldedLine: '' };
  }

  const omitted = folders.length - keptFolders.length;
  const suffix = omitted > 0 ? `; +${omitted} more` : '';
  return {
    keptFolders,
    foldedLine: `${prefix}${keptHints.join('; ')}${suffix}`,
  };
}

export function packCloudSkillDocsIndex<T extends CloudSkillDocIndexItem>(params: {
  candidates: readonly T[];
  buildOverflowFolders: (overflow: readonly T[]) => CloudSkillDocIndexFolderSummary[];
  stripCandidate?: (candidate: T) => CloudSkillDocIndexItem;
  maxItems?: number;
  maxChars?: number;
}): CloudSkillDocIndexResponse {
  const {
    candidates,
    buildOverflowFolders,
    stripCandidate = (c) => c,
    maxItems = CLOUD_SKILL_DOCS_INDEX_MAX_ITEMS,
    maxChars = CLOUD_SKILL_DOCS_INDEX_MAX_CHARS,
  } = params;
  const totalMatched = candidates.length;
  if (totalMatched === 0) {
    return { docs: [], foldedFolders: [], totalMatched: 0, truncated: false };
  }

  if (totalMatched <= maxItems) {
    const allLines = candidates.map(formatCloudSkillDocLine);
    if (renderCloudSkillDocsEnvelope(allLines, '').length <= maxChars) {
      return {
        docs: candidates.map(stripCandidate),
        foldedFolders: [],
        totalMatched,
        truncated: false,
      };
    }
  }

  // Reserve wrapper/footer overhead plus soft room for bounded folded-folder hints when overflow can have folders
  const envelopeOverhead = renderCloudSkillDocsEnvelope([], '').length;
  const hasAnyOverflowFolderCandidate = candidates.slice(1).some((c) => Boolean(c.folderId));
  const softFoldReserve = totalMatched > 1 && hasAnyOverflowFolderCandidate
    ? Math.min(CLOUD_SKILL_DOCS_FOLDED_SOFT_RESERVE_CHARS, Math.max(0, Math.floor((maxChars - envelopeOverhead) * 0.3)))
    : 0;
  const maxKeptWhenTruncated = totalMatched === 1
    ? 1
    : totalMatched > maxItems
      ? Math.min(totalMatched - 1, CLOUD_SKILL_DOCS_INDEX_FOLD_TOP_DOCS)
      : Math.min(totalMatched - 1, Math.max(1, maxItems - 1));
  const maxEnvelopeWithSoftReserve = maxChars - (softFoldReserve > 0 ? softFoldReserve + 1 : 0);

  const keptCandidates: T[] = [];
  const keptLines: string[] = [];

  for (let i = 0; i < maxKeptWhenTruncated; i += 1) {
    const candidate = candidates[i]!;
    const line = formatCloudSkillDocLine(candidate);
    const nextEnvelopeLen = renderCloudSkillDocsEnvelope([...keptLines, line], '').length;
    if (keptLines.length > 0 && nextEnvelopeLen > maxEnvelopeWithSoftReserve) break;
    if (keptLines.length === 0 && nextEnvelopeLen > maxChars) {
      // Extreme single huge line: trim summary so the closing XML tag still fits cleanly.
      const minimalDoc: CloudSkillDocIndexItem = { ...stripCandidate(candidate), summary: '' };
      const minimalLine = formatCloudSkillDocLine(minimalDoc);
      keptCandidates.push({ ...candidate, summary: '' });
      keptLines.push(minimalLine);
      break;
    }
    keptCandidates.push(candidate);
    keptLines.push(line);
  }

  let overflowFolders = buildOverflowFolders(candidates.slice(keptCandidates.length));
  if (overflowFolders.length === 0 && keptCandidates.length < maxKeptWhenTruncated) {
    // No folder hints needed; reclaim the soft fold reserve using exact envelope measurement
    for (let i = keptCandidates.length; i < maxKeptWhenTruncated; i += 1) {
      const candidate = candidates[i]!;
      const line = formatCloudSkillDocLine(candidate);
      if (renderCloudSkillDocsEnvelope([...keptLines, line], '').length > maxChars) break;
      keptCandidates.push(candidate);
      keptLines.push(line);
    }
    overflowFolders = buildOverflowFolders(candidates.slice(keptCandidates.length));
  }

  let remainingForFold = maxChars - renderCloudSkillDocsEnvelope(keptLines, '').length - 1;
  let fitted = fitFoldedFoldersForBudget(overflowFolders, totalMatched, remainingForFold);
  while (overflowFolders.length > 0 && fitted.keptFolders.length === 0 && keptCandidates.length > 1) {
    // Ensure at least one usable folder expansion hint survives if overflow folders exist
    keptCandidates.pop();
    keptLines.pop();
    overflowFolders = buildOverflowFolders(candidates.slice(keptCandidates.length));
    remainingForFold = maxChars - renderCloudSkillDocsEnvelope(keptLines, '').length - 1;
    fitted = fitFoldedFoldersForBudget(overflowFolders, totalMatched, remainingForFold);
  }
  while (keptCandidates.length > 1 && renderCloudSkillDocsEnvelope(keptLines, fitted.foldedLine).length > maxChars) {
    keptCandidates.pop();
    keptLines.pop();
    overflowFolders = buildOverflowFolders(candidates.slice(keptCandidates.length));
    remainingForFold = maxChars - renderCloudSkillDocsEnvelope(keptLines, '').length - 1;
    fitted = fitFoldedFoldersForBudget(overflowFolders, totalMatched, remainingForFold);
  }

  return {
    docs: keptCandidates.map(stripCandidate),
    foldedFolders: fitted.keptFolders,
    totalMatched,
    truncated: keptCandidates.length < totalMatched,
  };
}

export function buildStartupCloudSkillDocsText(
  index: CloudSkillDocIndexResponse,
  options?: { replacePrevious?: boolean },
): string {
  if (!index) return '';
  const replacePrevious = options?.replacePrevious === true;
  const renderOpts = {
    ...(replacePrevious ? { replacePrevious: true } : {}),
    ...(index.visibility ? { visibility: index.visibility } : {}),
  };
  if (index.docs.length === 0 && index.foldedFolders.length === 0) {
    return replacePrevious ? renderCloudSkillDocsEnvelope([], '', renderOpts) : '';
  }

  const kept: string[] = [];
  for (const doc of index.docs) {
    const line = formatCloudSkillDocLine(doc);
    const candidate = renderCloudSkillDocsEnvelope([...kept, line], '', renderOpts);
    if (candidate.length > CLOUD_SKILL_DOCS_INDEX_MAX_CHARS) {
      if (kept.length === 0) {
        const strippedLine = formatCloudSkillDocLine({ ...doc, summary: '' });
        if (renderCloudSkillDocsEnvelope([strippedLine], '', renderOpts).length <= CLOUD_SKILL_DOCS_INDEX_MAX_CHARS) {
          kept.push(strippedLine);
        }
      }
      break;
    }
    kept.push(line);
  }

  let foldedLine = '';
  const hasFoldable = index.foldedFolders.length > 0 && (index.truncated || kept.length === 0);
  if (hasFoldable) {
    const totalMatched = index.totalMatched || index.docs.length;
    let remainingForFold = CLOUD_SKILL_DOCS_INDEX_MAX_CHARS - renderCloudSkillDocsEnvelope(kept, '', renderOpts).length - 1;
    let fitted = fitFoldedFoldersForBudget(index.foldedFolders, totalMatched, remainingForFold);
    while (fitted.keptFolders.length === 0 && kept.length > 1) {
      kept.pop();
      remainingForFold = CLOUD_SKILL_DOCS_INDEX_MAX_CHARS - renderCloudSkillDocsEnvelope(kept, '', renderOpts).length - 1;
      fitted = fitFoldedFoldersForBudget(index.foldedFolders, totalMatched, remainingForFold);
    }
    while (kept.length > 1 && renderCloudSkillDocsEnvelope(kept, fitted.foldedLine, renderOpts).length > CLOUD_SKILL_DOCS_INDEX_MAX_CHARS) {
      kept.pop();
      remainingForFold = CLOUD_SKILL_DOCS_INDEX_MAX_CHARS - renderCloudSkillDocsEnvelope(kept, '', renderOpts).length - 1;
      fitted = fitFoldedFoldersForBudget(index.foldedFolders, totalMatched, remainingForFold);
    }
    foldedLine = fitted.foldedLine;
  }

  const rendered = renderCloudSkillDocsEnvelope(kept, foldedLine, renderOpts);
  if (rendered.length <= CLOUD_SKILL_DOCS_INDEX_MAX_CHARS) return rendered;
  return renderCloudSkillDocsEnvelope(kept, '', renderOpts);
}
