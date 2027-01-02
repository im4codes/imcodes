export type IdentityDiffLineKind = 'same' | 'added' | 'removed';

export interface IdentityDiffLine {
  kind: IdentityDiffLineKind;
  text: string;
}

export interface IdentityDiffResult {
  lines: IdentityDiffLine[];
  unchanged: boolean;
  truncated: boolean;
}

const MAX_LCS_CELLS = 200_000;
const MAX_FALLBACK_LINES_PER_SIDE = 120;
const MAX_TOTAL_OUTPUT_LINES = 500;

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n?/gu, '\n').split('\n');
}

/**
 * Bounded line diff comparing `currentText` (removed) with `targetText` (added).
 * Common prefix/suffix lines are trimmed first so small edits in large documents
 * still produce exact diffs without quadratic blow-up.
 */
export function computeIdentityLineDiff(currentText: string, targetText: string): IdentityDiffResult {
  const normCurrent = currentText.replace(/\r\n?/gu, '\n');
  const normTarget = targetText.replace(/\r\n?/gu, '\n');
  if (normCurrent === normTarget) {
    const lines = splitLines(normTarget).map((text): IdentityDiffLine => ({ kind: 'same', text }));
    return {
      lines: lines.slice(0, MAX_TOTAL_OUTPUT_LINES),
      unchanged: true,
      truncated: lines.length > MAX_TOTAL_OUTPUT_LINES,
    };
  }

  const a = splitLines(normCurrent);
  const b = splitLines(normTarget);

  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen
    && a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const midA = a.slice(prefixLen, a.length - suffixLen);
  const midB = b.slice(prefixLen, b.length - suffixLen);

  const prefixLines: IdentityDiffLine[] = a.slice(0, prefixLen).map((text) => ({ kind: 'same', text }));
  const suffixLines: IdentityDiffLine[] = a.slice(a.length - suffixLen).map((text) => ({ kind: 'same', text }));

  let middleLines: IdentityDiffLine[] = [];
  let truncated = false;

  if (midA.length * midB.length <= MAX_LCS_CELLS) {
    const m = midA.length;
    const n = midB.length;
    const cols = n + 1;
    const dp = new Uint32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * cols + j]!;
          const right = dp[i * cols + (j + 1)]!;
          dp[i * cols + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        middleLines.push({ kind: 'same', text: midA[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        middleLines.push({ kind: 'removed', text: midA[i]! });
        i += 1;
      } else {
        middleLines.push({ kind: 'added', text: midB[j]! });
        j += 1;
      }
    }
    while (i < m) {
      middleLines.push({ kind: 'removed', text: midA[i]! });
      i += 1;
    }
    while (j < n) {
      middleLines.push({ kind: 'added', text: midB[j]! });
      j += 1;
    }
  } else {
    truncated = true;
    for (const line of midA.slice(0, MAX_FALLBACK_LINES_PER_SIDE)) {
      middleLines.push({ kind: 'removed', text: line });
    }
    for (const line of midB.slice(0, MAX_FALLBACK_LINES_PER_SIDE)) {
      middleLines.push({ kind: 'added', text: line });
    }
  }

  // Keep a small context window around changed middle lines when there are large unchanged borders.
  const ctxPrefix = prefixLines.length > 3 ? prefixLines.slice(-3) : prefixLines;
  const ctxSuffix = suffixLines.length > 3 ? suffixLines.slice(0, 3) : suffixLines;
  const combined = [...ctxPrefix, ...middleLines, ...ctxSuffix];
  if (combined.length > MAX_TOTAL_OUTPUT_LINES) {
    truncated = true;
    return {
      lines: combined.slice(0, MAX_TOTAL_OUTPUT_LINES),
      unchanged: false,
      truncated: true,
    };
  }
  return { lines: combined, unchanged: false, truncated };
}
