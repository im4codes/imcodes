import { normalizeSessionIdentityContent } from './session-identity.js';

const CLOUD_DOC_XML_OPEN_TAG = '<imcodes-cloud-doc-context';
const CLOUD_DOC_XML_CLOSE_TAG = '</imcodes-cloud-doc-context>';
export const CLOUD_DOC_ID_ATTR_RE = /\bdocId\s*=\s*["']([^"']+)["']/i;
const CLOUD_DOC_TOKEN_ID_GLOBAL_RE = /\[CloudDoc:\s*[^\]|]+\|\s*id=([^\]\s]+)\s*\]/gi;
export const PROTECTED_CLOUD_DOC_SECTION_HEADING_RE = /^#{2,6}\s+(?:Protected Cloud Docs|Shared Cloud Docs|Enterprise Cloud Docs)\b/i;
const MARKDOWN_HEADING_RE = /^#{1,6}\s+\S/;
const ORG_IDENTITY_BOUNDARY_RE = /^<\/(?:enterprise_identity|department_identity|org_unit|user)\b|^<!--\s*imcodes-org-identity:end\s*-->/i;
const INDENTED_CONTINUATION_RE = /^[ \t]+\S/;

export function extractCloudDocIdsFromText(text: string): string[] {
  const ids: string[] = [];
  CLOUD_DOC_TOKEN_ID_GLOBAL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CLOUD_DOC_TOKEN_ID_GLOBAL_RE.exec(text)) !== null) {
    const id = match[1]?.trim();
    if (id) ids.push(id);
  }
  return ids;
}

export function splitCloudDocXmlBlocks(
  content: string,
): Array<{ kind: 'text'; text: string } | { kind: 'xml'; block: string; docId: string | null }> {
  const out: Array<{ kind: 'text'; text: string } | { kind: 'xml'; block: string; docId: string | null }> = [];
  const lower = content.toLowerCase();
  let cursor = 0;
  while (cursor < content.length) {
    const openIdx = lower.indexOf(CLOUD_DOC_XML_OPEN_TAG, cursor);
    if (openIdx === -1) {
      out.push({ kind: 'text', text: content.slice(cursor) });
      break;
    }
    const nextChar = content[openIdx + CLOUD_DOC_XML_OPEN_TAG.length];
    if (nextChar !== undefined && !/[\s>]/.test(nextChar)) {
      out.push({ kind: 'text', text: content.slice(cursor, openIdx + CLOUD_DOC_XML_OPEN_TAG.length) });
      cursor = openIdx + CLOUD_DOC_XML_OPEN_TAG.length;
      continue;
    }
    if (openIdx > cursor) {
      out.push({ kind: 'text', text: content.slice(cursor, openIdx) });
    }
    const openEnd = content.indexOf('>', openIdx);
    const closeIdx = lower.indexOf(CLOUD_DOC_XML_CLOSE_TAG, openEnd >= 0 ? openEnd + 1 : openIdx + CLOUD_DOC_XML_OPEN_TAG.length);
    const blockEnd = closeIdx === -1 ? content.length : closeIdx + CLOUD_DOC_XML_CLOSE_TAG.length;
    const block = content.slice(openIdx, blockEnd);
    const attrs = openEnd >= 0 && openEnd < blockEnd ? content.slice(openIdx, openEnd + 1) : '';
    const attrDocId = CLOUD_DOC_ID_ATTR_RE.exec(attrs)?.[1]?.trim() ?? null;
    const tokenDocId = extractCloudDocIdsFromText(block)[0] ?? null;
    out.push({ kind: 'xml', block, docId: attrDocId || tokenDocId });
    cursor = blockEnd;
  }
  return out;
}

function nextNonBlankLine(lines: readonly string[], startIndex: number): string | undefined {
  for (let i = startIndex; i < lines.length; i += 1) {
    if (lines[i]!.trim().length > 0) return lines[i];
  }
  return undefined;
}

/**
 * Strip protected CloudDoc context, sections, and `[CloudDoc: ... | id=...]` entries
 * before persisting a USER-scope identity profile or building a fail-closed default dispatch payload.
 */
export function stripProtectedCloudDocsFromUserIdentity(content: string): {
  stripped: string;
  protectedOverlay: string | null;
} {
  const normalized = content.replace(/\r\n?/g, '\n');
  const capturedBlocks: string[] = [];
  const textSegments: string[] = [];

  for (const part of splitCloudDocXmlBlocks(normalized)) {
    if (part.kind === 'xml') {
      const trimmed = part.block.trim();
      if (trimmed) capturedBlocks.push(trimmed);
      textSegments.push('\n');
    } else {
      textSegments.push(part.text);
    }
  }

  const lines = textSegments.join('').split('\n');
  const keptLines: string[] = [];
  let sectionLines: string[] = [];
  let inProtectedSection = false;
  let seenBodyInSection = false;
  let inProtectedItemContinuation = false;

  const flushCaptured = () => {
    if (sectionLines.length === 0) return;
    const joined = sectionLines.join('\n').trim();
    if (joined) capturedBlocks.push(joined);
    sectionLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (PROTECTED_CLOUD_DOC_SECTION_HEADING_RE.test(trimmed)) {
      flushCaptured();
      inProtectedSection = true;
      seenBodyInSection = false;
      inProtectedItemContinuation = false;
      sectionLines.push(line);
      continue;
    }

    if (inProtectedSection) {
      if (ORG_IDENTITY_BOUNDARY_RE.test(trimmed) || MARKDOWN_HEADING_RE.test(trimmed)) {
        inProtectedSection = false;
        seenBodyInSection = false;
        inProtectedItemContinuation = false;
        flushCaptured();
        keptLines.push(line);
        continue;
      }
      if (trimmed.length === 0) {
        const nextLine = nextNonBlankLine(lines, i + 1);
        const nextTrimmed = nextLine?.trim() ?? '';
        const nextContinuesSection = Boolean(
          nextLine
          && !ORG_IDENTITY_BOUNDARY_RE.test(nextTrimmed)
          && !MARKDOWN_HEADING_RE.test(nextTrimmed)
          && (
            !seenBodyInSection
            || extractCloudDocIdsFromText(nextLine).length > 0
            || INDENTED_CONTINUATION_RE.test(nextLine)
          ),
        );
        if (!nextContinuesSection) {
          inProtectedSection = false;
          seenBodyInSection = false;
          inProtectedItemContinuation = false;
          flushCaptured();
          keptLines.push(line);
          continue;
        }
      } else {
        seenBodyInSection = true;
      }
      sectionLines.push(line);
      continue;
    }

    if (extractCloudDocIdsFromText(line).length > 0) {
      inProtectedItemContinuation = true;
      sectionLines.push(line);
      continue;
    }

    if (
      inProtectedItemContinuation
      && INDENTED_CONTINUATION_RE.test(line)
      && !ORG_IDENTITY_BOUNDARY_RE.test(trimmed)
      && !MARKDOWN_HEADING_RE.test(trimmed)
    ) {
      sectionLines.push(line);
      continue;
    }

    inProtectedItemContinuation = false;
    flushCaptured();
    keptLines.push(line);
  }
  flushCaptured();

  const stripped = normalizeSessionIdentityContent(keptLines.join('\n'));
  const protectedOverlay = capturedBlocks.length > 0 ? capturedBlocks.join('\n\n') : null;
  return { stripped, protectedOverlay };
}
