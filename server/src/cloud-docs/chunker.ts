/**
 * Format-aware structured chunker for Cloud Docs vector & lexical indexing.
 *
 * Supports:
 * - Markdown (`.md`, `.markdown`): tracks `#`–`####` heading stack outside code fences.
 * - XLSX (`.xlsx`): splits by sheet and row range with sheet header labels.
 * - PPTX (`.pptx`): splits by slide index and title.
 * - DOCX / plain text / code: splits along paragraph/line boundaries with overlap.
 *
 * Enforces strict per-document chunk caps and never splits UTF-16 surrogate pairs.
 */

import {
  CLOUD_DOC_CHUNK_OVERLAP_CHARS,
  CLOUD_DOC_CHUNK_TARGET_CHARS,
  CLOUD_DOC_MAX_CHUNKS_PER_DOC,
} from '../../../shared/cloud-doc-search.js';
import type { CloudDocContentPayload } from '../../../shared/cloud-docs.js';

export type ExtractableCloudDocPayload = Pick<
  CloudDocContentPayload,
  'ext' | 'format' | 'content' | 'truncated' | 'sheets' | 'slides'
>;

export interface StructuredCloudDocChunk {
  chunkIndex: number;
  headingPath: string;
  locationLabel: string;
  text: string;
  charStart: number;
  charEnd: number;
}

export interface ChunkCloudDocResult {
  chunks: StructuredCloudDocChunk[];
  truncated: boolean;
}

export interface ChunkCloudDocOptions {
  targetChars?: number;
  overlapChars?: number;
  maxChunks?: number;
}

const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);
const MARKDOWN_HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*\s*$/;
const CODE_FENCE_RE = /^(`{3,}|~{3,})/;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Adjust an exclusive end offset so it never cuts between a surrogate pair. */
export function safeUtf16End(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index))) {
    return index - 1;
  }
  return index;
}

/** Adjust an inclusive start offset so it never begins on a dangling low surrogate. */
export function safeUtf16Start(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1))) {
    return index + 1;
  }
  return index;
}

function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function pushChunkWithCap(
  out: StructuredCloudDocChunk[],
  maxChunks: number,
  candidate: Omit<StructuredCloudDocChunk, 'chunkIndex'>,
): boolean {
  const trimmed = candidate.text.trim();
  if (!trimmed) return true;
  if (out.length >= maxChunks) return false;
  out.push({
    ...candidate,
    text: trimmed,
    chunkIndex: out.length,
  });
  return true;
}

function findSplitBoundary(text: string, start: number, desiredEnd: number): number {
  const minBoundary = start + Math.floor((desiredEnd - start) * 0.55);
  const slice = text.slice(start, desiredEnd);

  const doubleNewline = slice.lastIndexOf('\n\n');
  if (doubleNewline !== -1 && start + doubleNewline >= minBoundary) {
    return safeUtf16End(text, start + doubleNewline);
  }
  const singleNewline = slice.lastIndexOf('\n');
  if (singleNewline !== -1 && start + singleNewline >= minBoundary) {
    return safeUtf16End(text, start + singleNewline);
  }
  for (const sep of ['。', '！', '？', '；', '. ', '! ', '? ', '; ', ' ']) {
    const idx = slice.lastIndexOf(sep);
    if (idx !== -1 && start + idx + sep.length >= minBoundary) {
      return safeUtf16End(text, start + idx + sep.length);
    }
  }
  return safeUtf16End(text, desiredEnd);
}

function splitWindowedText(
  text: string,
  baseOffset: number,
  targetChars: number,
  overlapChars: number,
  maxNewChunks: number,
): { pieces: Array<{ text: string; charStart: number; charEnd: number }>; truncated: boolean } {
  const pieces: Array<{ text: string; charStart: number; charEnd: number }> = [];
  if (!text.trim() || maxNewChunks <= 0) {
    return { pieces, truncated: text.trim().length > 0 && maxNewChunks <= 0 };
  }

  let cursor = 0;
  let truncated = false;
  const clampedOverlap = Math.max(0, Math.min(overlapChars, Math.floor(targetChars / 2)));

  while (cursor < text.length) {
    cursor = safeUtf16Start(text, cursor);
    while (cursor < text.length && (text[cursor] === '\n' || text[cursor] === ' ' || text[cursor] === '\t')) {
      cursor += 1;
    }
    if (cursor >= text.length) break;

    if (pieces.length >= maxNewChunks) {
      truncated = true;
      break;
    }

    const rawEnd = Math.min(text.length, cursor + targetChars);
    let end = rawEnd === text.length ? text.length : findSplitBoundary(text, cursor, rawEnd);
    if (end <= cursor) {
      end = safeUtf16End(text, rawEnd);
      if (end <= cursor) {
        end = Math.min(text.length, cursor + 2);
      }
    }

    const slice = text.slice(cursor, end).trim();
    if (slice) {
      pieces.push({
        text: slice,
        charStart: baseOffset + cursor,
        charEnd: baseOffset + end,
      });
    }

    if (end >= text.length) break;

    const nextCursor = safeUtf16Start(text, Math.max(cursor + 1, end - clampedOverlap));
    cursor = nextCursor > cursor ? nextCursor : end;
  }

  return { pieces, truncated };
}

function finalizeChunkLocationLabels(chunks: StructuredCloudDocChunk[]): void {
  const total = chunks.length;
  for (let i = 0; i < total; i++) {
    if (!chunks[i]!.locationLabel) {
      chunks[i]!.locationLabel = `Chunk ${i + 1}/${total}`;
    }
  }
}

function chunkMarkdown(
  content: string,
  targetChars: number,
  overlapChars: number,
  maxChunks: number,
): ChunkCloudDocResult {
  const lines = normalizeText(content).split('\n');
  const headingStack: Array<{ level: number; text: string }> = [];

  interface Section {
    headingPath: string;
    lastHeading: string;
    text: string;
    charStart: number;
  }

  const sections: Section[] = [];
  let sectionLines: string[] = [];
  let sectionStartOffset = 0;
  let offset = 0;
  let inCodeFence = false;
  let activeFenceChar = '';

  const currentHeadingPath = () => headingStack.map((h) => h.text).join(' > ');
  const currentLastHeading = () => headingStack.length > 0 ? headingStack[headingStack.length - 1]!.text : '';

  const flushSection = () => {
    const body = sectionLines.join('\n').trim();
    if (body) {
      sections.push({
        headingPath: currentHeadingPath(),
        lastHeading: currentLastHeading(),
        text: body,
        charStart: sectionStartOffset,
      });
    }
    sectionLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineLen = line.length + (i < lines.length - 1 ? 1 : 0);

    const fenceMatch = CODE_FENCE_RE.exec(line.trimStart());
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inCodeFence) {
        inCodeFence = true;
        activeFenceChar = marker;
      } else if (marker === activeFenceChar) {
        inCodeFence = false;
        activeFenceChar = '';
      }
      sectionLines.push(line);
      offset += lineLen;
      continue;
    }

    if (!inCodeFence) {
      const headingMatch = MARKDOWN_HEADING_RE.exec(line);
      if (headingMatch) {
        flushSection();
        const level = headingMatch[1]!.length;
        const headingText = headingMatch[2]!.trim();
        while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
          headingStack.pop();
        }
        headingStack.push({ level, text: headingText });
        sectionStartOffset = offset;
        sectionLines.push(line);
        offset += lineLen;
        continue;
      }
    }

    if (sectionLines.length === 0) {
      sectionStartOffset = offset;
    }
    sectionLines.push(line);
    offset += lineLen;
  }
  flushSection();

  const out: StructuredCloudDocChunk[] = [];
  let truncated = false;

  for (const section of sections) {
    const remaining = maxChunks - out.length;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const split = splitWindowedText(section.text, section.charStart, targetChars, overlapChars, remaining);
    if (split.truncated) truncated = true;
    for (let i = 0; i < split.pieces.length; i++) {
      const piece = split.pieces[i]!;
      const partSuffix = split.pieces.length > 1 ? ` (${i + 1}/${split.pieces.length})` : '';
      const locationLabel = section.lastHeading ? `§ ${section.lastHeading}${partSuffix}` : '';
      if (!pushChunkWithCap(out, maxChunks, {
        headingPath: section.headingPath,
        locationLabel,
        text: piece.text,
        charStart: piece.charStart,
        charEnd: piece.charEnd,
      })) {
        truncated = true;
        break;
      }
    }
  }

  finalizeChunkLocationLabels(out);
  return { chunks: out, truncated };
}

function chunkXlsx(
  sheets: Array<{ name: string; rows: string[][]; rowNumbers?: number[] }>,
  targetChars: number,
  maxChunks: number,
): ChunkCloudDocResult {
  const out: StructuredCloudDocChunk[] = [];
  let truncated = false;
  let globalOffset = 0;

  for (const sheet of sheets) {
    if (out.length >= maxChunks) {
      truncated = true;
      break;
    }
    const sheetName = sheet.name || 'Sheet';
    const headingPath = `Sheet: ${sheetName}`;
    const rows = sheet.rows ?? [];
    if (rows.length === 0) continue;

    const getRowNum = (idx: number): number => {
      const explicit = sheet.rowNumbers?.[idx];
      return typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0
        ? explicit
        : idx + 1;
    };

    const headerCells = rows[0] ?? [];
    const headerLine = headerCells.map((c) => String(c ?? '')).join('\t').trim();

    let firstDataRowNum: number | null = null;
    let lastDataRowNum: number | null = null;
    let buf: string[] = [];
    let bufChars = 0;
    let chunkStart = globalOffset;

    const flushRows = () => {
      if (buf.length === 0 || firstDataRowNum === null || lastDataRowNum === null) return;
      const body = buf.join('\n');
      const locationLabel = firstDataRowNum === lastDataRowNum
        ? `Sheet:${sheetName} R${firstDataRowNum}`
        : `Sheet:${sheetName} R${firstDataRowNum}-${lastDataRowNum}`;
      const ok = pushChunkWithCap(out, maxChunks, {
        headingPath,
        locationLabel,
        text: body,
        charStart: chunkStart,
        charEnd: chunkStart + body.length,
      });
      if (!ok) truncated = true;
      globalOffset += body.length + 1;
      chunkStart = globalOffset;
      buf = [];
      bufChars = 0;
      firstDataRowNum = null;
      lastDataRowNum = null;
    };

    for (let r = 0; r < rows.length; r++) {
      const cells = rows[r] ?? [];
      const rowText = cells.map((c) => String(c ?? '')).join('\t').trim();
      if (!rowText) continue;
      const actualRowNum = getRowNum(r);

      if (buf.length === 0) {
        if (r > 0 && headerLine) {
          buf.push(headerLine);
          bufChars = headerLine.length + 1;
        }
      }

      if (buf.length > 0 && firstDataRowNum !== null && bufChars + rowText.length + 1 > targetChars) {
        flushRows();
        if (out.length >= maxChunks) {
          truncated = true;
          break;
        }
        if (r > 0 && headerLine) {
          buf.push(headerLine);
          bufChars = headerLine.length + 1;
        }
      }

      if (firstDataRowNum === null) firstDataRowNum = actualRowNum;
      lastDataRowNum = actualRowNum;
      buf.push(rowText);
      bufChars += rowText.length + 1;
    }

    if (out.length < maxChunks) {
      flushRows();
    }
  }

  return { chunks: out, truncated };
}

function chunkPptx(
  slides: Array<{ index: number; title?: string; texts: string[] }>,
  targetChars: number,
  overlapChars: number,
  maxChunks: number,
): ChunkCloudDocResult {
  const out: StructuredCloudDocChunk[] = [];
  let truncated = false;
  let globalOffset = 0;

  for (const slide of slides) {
    if (out.length >= maxChunks) {
      truncated = true;
      break;
    }
    const slideIdx = slide.index;
    const title = slide.title?.trim();
    const headingPath = title ? `Slide ${slideIdx}: ${title}` : `Slide ${slideIdx}`;
    const body = (slide.texts ?? []).map((t) => String(t ?? '').trim()).filter(Boolean).join('\n');
    const combined = title && !body.startsWith(title)
      ? (body ? `${title}\n${body}` : title)
      : body;
    if (!combined.trim()) continue;

    const remaining = maxChunks - out.length;
    const split = splitWindowedText(combined, globalOffset, targetChars, overlapChars, remaining);
    if (split.truncated) truncated = true;
    for (let i = 0; i < split.pieces.length; i++) {
      const piece = split.pieces[i]!;
      const partSuffix = split.pieces.length > 1 ? ` (${i + 1}/${split.pieces.length})` : '';
      if (!pushChunkWithCap(out, maxChunks, {
        headingPath,
        locationLabel: `Slide ${slideIdx}${partSuffix}`,
        text: piece.text,
        charStart: piece.charStart,
        charEnd: piece.charEnd,
      })) {
        truncated = true;
        break;
      }
    }
    globalOffset += combined.length + 1;
  }

  return { chunks: out, truncated };
}

function chunkPlainText(
  content: string,
  targetChars: number,
  overlapChars: number,
  maxChunks: number,
): ChunkCloudDocResult {
  const normalized = normalizeText(content);
  if (!normalized.trim()) return { chunks: [], truncated: false };

  const out: StructuredCloudDocChunk[] = [];
  const split = splitWindowedText(normalized, 0, targetChars, overlapChars, maxChunks);
  for (const piece of split.pieces) {
    pushChunkWithCap(out, maxChunks, {
      headingPath: '',
      locationLabel: '',
      text: piece.text,
      charStart: piece.charStart,
      charEnd: piece.charEnd,
    });
  }
  finalizeChunkLocationLabels(out);
  return { chunks: out, truncated: split.truncated };
}

export function chunkCloudDocContent(
  ext: string,
  extracted: ExtractableCloudDocPayload,
  options?: ChunkCloudDocOptions,
): ChunkCloudDocResult {
  const normalizedExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  const targetChars = Math.max(100, options?.targetChars ?? CLOUD_DOC_CHUNK_TARGET_CHARS);
  const overlapChars = Math.max(0, options?.overlapChars ?? CLOUD_DOC_CHUNK_OVERLAP_CHARS);
  const maxChunks = Math.max(1, Math.min(options?.maxChunks ?? CLOUD_DOC_MAX_CHUNKS_PER_DOC, CLOUD_DOC_MAX_CHUNKS_PER_DOC));

  let result: ChunkCloudDocResult;
  if (extracted.format === 'xlsx' && Array.isArray(extracted.sheets) && extracted.sheets.length > 0) {
    result = chunkXlsx(extracted.sheets, targetChars, maxChunks);
  } else if (extracted.format === 'pptx' && Array.isArray(extracted.slides) && extracted.slides.length > 0) {
    result = chunkPptx(extracted.slides, targetChars, overlapChars, maxChunks);
  } else if (MARKDOWN_EXTS.has(normalizedExt)) {
    result = chunkMarkdown(extracted.content, targetChars, overlapChars, maxChunks);
  } else {
    result = chunkPlainText(extracted.content, targetChars, overlapChars, maxChunks);
  }

  return {
    chunks: result.chunks,
    truncated: result.truncated || Boolean(extracted.truncated),
  };
}
