#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.join(scriptDir, '..');
export const DEFAULT_BASELINE_PATH = path.join(scriptDir, 'max-lines-ratchet-baseline.json');

export const DEFAULT_LIMITS = Object.freeze({
  production: 1500,
  test: 2000,
});

export const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.rs',
  '.css',
]);

export const EXCLUDED_PREFIXES = [
  'docs/',
  'openspec/',
  'landing/',
  'web/ios/',
  'web/android/',
  'dist/',
  'node_modules/',
  'target/',
];

const EXCLUDED_SEGMENTS = ['/dist/', '/node_modules/', '/target/'];

export function normalizePosixPath(filePath) {
  return String(filePath).replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
}

/** Normalize a Git repo-relative path without rewriting literal backslashes on POSIX. */
function normalizeRepoPath(filePath) {
  return String(filePath).replace(/^(?:\.\/|\/)+/, '');
}

export function isExcludedPath(filePath) {
  const rel = normalizeRepoPath(filePath);
  if (EXCLUDED_PREFIXES.some((prefix) => rel.startsWith(prefix))) return true;
  return EXCLUDED_SEGMENTS.some((seg) => rel.includes(seg));
}

export function isSourceFile(filePath) {
  const rel = normalizeRepoPath(filePath);
  if (!rel || isExcludedPath(rel)) return false;
  return SOURCE_EXTENSIONS.has(path.posix.extname(rel).toLowerCase());
}

export function isTestFile(filePath) {
  const rel = normalizeRepoPath(filePath);
  return /\.(?:test|spec)\.[^/]+$/i.test(rel)
    || /(?:^|\/)(?:test|tests|__tests__)\//.test(rel)
    || /(?:^|\/)tests\.rs$/i.test(rel);
}

/** Deterministic UTF-8 line count matching `wc -l` for trailing-newline files. */
export function countLines(content) {
  if (content.length === 0) return 0;
  const trimmed = content.endsWith('\r\n')
    ? content.slice(0, -2)
    : content.endsWith('\n')
      ? content.slice(0, -1)
      : content;
  return trimmed.split(/\r?\n/).length;
}

function comparePosixPaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortObjectKeys(record) {
  const sorted = {};
  for (const key of Object.keys(record).sort(comparePosixPaths)) {
    sorted[key] = record[key];
  }
  return sorted;
}

function normalizeLimits(rawLimits) {
  const production = Number.isInteger(rawLimits?.production) && rawLimits.production > 0
    ? rawLimits.production
    : DEFAULT_LIMITS.production;
  const test = Number.isInteger(rawLimits?.test) && rawLimits.test > 0
    ? rawLimits.test
    : DEFAULT_LIMITS.test;
  return { production, test };
}

export function listTrackedFiles(rootDir = DEFAULT_REPO_ROOT) {
  const raw = execFileSync('git', ['ls-files', '-z'], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return raw
    .split('\0')
    .filter(Boolean)
    .map(normalizeRepoPath);
}

export function readBaseline(baselinePath = DEFAULT_BASELINE_PATH) {
  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const limits = normalizeLimits(parsed?.defaultLimits);
  const rawFiles = parsed?.files && typeof parsed.files === 'object' ? parsed.files : {};
  const files = {};
  for (const [key, value] of Object.entries(rawFiles)) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`Invalid baseline line limit for "${key}": ${String(value)}`);
    }
    files[normalizeRepoPath(key)] = value;
  }
  return { defaultLimits: limits, files: sortObjectKeys(files) };
}

export function serializeBaseline(baseline) {
  const normalized = {
    defaultLimits: normalizeLimits(baseline?.defaultLimits),
    files: sortObjectKeys(baseline?.files ?? {}),
  };
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

export function evaluateMaxLinesRatchet({
  rootDir = DEFAULT_REPO_ROOT,
  files = listTrackedFiles(rootDir),
  baseline,
  strict = false,
}) {
  const limits = normalizeLimits(baseline?.defaultLimits);
  const baselineFiles = {};
  for (const [key, val] of Object.entries(baseline?.files ?? {})) {
    baselineFiles[normalizeRepoPath(key)] = val;
  }

  const uniqueFiles = [...new Set(files.map(normalizeRepoPath))].sort(comparePosixPaths);
  const violations = [];
  const prunable = [];
  const seenOnDisk = new Set();
  const observedCounts = new Map();
  let checkedCount = 0;

  for (const rel of uniqueFiles) {
    if (!isSourceFile(rel)) continue;
    let content;
    try {
      content = readFileSync(path.join(rootDir, rel), 'utf8');
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'ENOENT') continue;
      throw err;
    }
    checkedCount += 1;
    seenOnDisk.add(rel);
    const lines = countLines(content);
    observedCounts.set(rel, lines);
    const kind = isTestFile(rel) ? 'test' : 'production';
    const defaultLimit = limits[kind];

    if (Object.hasOwn(baselineFiles, rel)) {
      const cap = baselineFiles[rel];
      if (lines > cap) {
        violations.push({
          type: 'GREW_PAST_BASELINE',
          path: rel,
          kind,
          lines,
          limit: cap,
          defaultLimit,
          delta: lines - cap,
        });
      } else if (lines <= defaultLimit) {
        prunable.push({ path: rel, kind, reason: 'below_limit', lines, previousLimit: cap });
      } else if (lines < cap) {
        prunable.push({ path: rel, kind, reason: 'shrank', lines, previousLimit: cap, nextLimit: lines });
      }
    } else if (lines > defaultLimit) {
      violations.push({
        type: 'NEW_OVER_LIMIT',
        path: rel,
        kind,
        lines,
        limit: defaultLimit,
        defaultLimit,
        delta: lines - defaultLimit,
      });
    }
  }

  for (const [rel, cap] of Object.entries(baselineFiles)) {
    if (!seenOnDisk.has(rel)) {
      prunable.push({
        path: rel,
        kind: isTestFile(rel) ? 'test' : 'production',
        reason: 'removed',
        previousLimit: cap,
      });
    }
  }

  const errors = strict
    ? violations
    : violations.filter((v) => v.type === 'NEW_OVER_LIMIT');
  const warnings = strict
    ? []
    : violations.filter((v) => v.type === 'GREW_PAST_BASELINE');

  return {
    ok: errors.length === 0,
    strict,
    checkedCount,
    baselinedCount: Object.keys(baselineFiles).length,
    violations,
    errors,
    warnings,
    prunable,
    limits,
    observedCounts,
  };
}

export function buildBaseline({
  rootDir = DEFAULT_REPO_ROOT,
  files = listTrackedFiles(rootDir),
  limits = DEFAULT_LIMITS,
} = {}) {
  const normalizedLimits = normalizeLimits(limits);
  const uniqueFiles = [...new Set(files.map(normalizeRepoPath))].sort(comparePosixPaths);
  const entries = {};

  for (const rel of uniqueFiles) {
    if (!isSourceFile(rel)) continue;
    let content;
    try {
      content = readFileSync(path.join(rootDir, rel), 'utf8');
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'ENOENT') continue;
      throw err;
    }
    const lines = countLines(content);
    const kind = isTestFile(rel) ? 'test' : 'production';
    if (lines > normalizedLimits[kind]) {
      entries[rel] = lines;
    }
  }

  return {
    defaultLimits: normalizedLimits,
    files: sortObjectKeys(entries),
  };
}

export function pruneBaseline({
  rootDir = DEFAULT_REPO_ROOT,
  files = listTrackedFiles(rootDir),
  baseline,
  strict = false,
}) {
  const evaluation = evaluateMaxLinesRatchet({ rootDir, files, baseline, strict });
  const currentFiles = baseline?.files ?? {};
  const nextFiles = {};
  let changed = false;

  for (const [rawKey, cap] of Object.entries(currentFiles)) {
    const rel = normalizeRepoPath(rawKey);
    if (!evaluation.observedCounts.has(rel)) {
      changed = true;
      continue;
    }
    const lines = evaluation.observedCounts.get(rel);
    const defaultLimit = evaluation.limits[isTestFile(rel) ? 'test' : 'production'];
    if (lines <= defaultLimit) {
      changed = true;
      continue;
    }
    if (lines < cap) {
      nextFiles[rel] = lines;
      changed = true;
      continue;
    }
    // Never raise a baseline cap, even when a file violated it.
    nextFiles[rel] = cap;
  }

  return {
    ok: evaluation.ok,
    changed,
    nextBaseline: {
      defaultLimits: evaluation.limits,
      files: sortObjectKeys(nextFiles),
    },
    evaluation,
  };
}

function formatViolation(v, isWarning = false) {
  const prefix = isWarning ? 'WARN ' : '';
  if (v.type === 'NEW_OVER_LIMIT') {
    return `${prefix}NEW_OVER_LIMIT ${v.path} (${v.kind}): ${v.lines} lines > ${v.limit} limit (+${v.delta}). Split into smaller modules.`;
  }
  return `${prefix}GREW_PAST_BASELINE ${v.path} (${v.kind}): ${v.lines} lines > ${v.limit} baseline (+${v.delta}). Extract code into a focused module per AGENTS.md instead of growing this file.`;
}

function main() {
  const args = new Set(process.argv.slice(2));
  const initMode = args.has('--init-baseline');
  const pruneMode = args.has('--prune');
  const strictMode = args.has('--strict');

  if (initMode) {
    const baseline = buildBaseline({ rootDir: DEFAULT_REPO_ROOT });
    writeFileSync(DEFAULT_BASELINE_PATH, serializeBaseline(baseline), 'utf8');
    console.log(
      `max-lines-ratchet: wrote ${Object.keys(baseline.files).length} baselined file(s) to ${normalizePosixPath(path.relative(DEFAULT_REPO_ROOT, DEFAULT_BASELINE_PATH))}.`,
    );
    return;
  }

  const baseline = readBaseline(DEFAULT_BASELINE_PATH);

  if (pruneMode) {
    const { ok, changed, nextBaseline, evaluation } = pruneBaseline({
      rootDir: DEFAULT_REPO_ROOT,
      baseline,
      strict: strictMode,
    });
    if (changed) {
      writeFileSync(DEFAULT_BASELINE_PATH, serializeBaseline(nextBaseline), 'utf8');
      console.log(
        `max-lines-ratchet: pruned baseline (${Object.keys(baseline.files).length} -> ${Object.keys(nextBaseline.files).length} entries).`,
      );
    } else {
      console.log(
        `max-lines-ratchet: baseline already tight (${Object.keys(nextBaseline.files).length} entries).`,
      );
    }
    for (const v of evaluation.warnings) {
      console.warn(formatViolation(v, true));
    }
    if (!ok) {
      for (const v of evaluation.errors) {
        console.error(formatViolation(v, false));
      }
      process.exitCode = 1;
    }
    return;
  }

  const evaluation = evaluateMaxLinesRatchet({
    rootDir: DEFAULT_REPO_ROOT,
    baseline,
    strict: strictMode,
  });
  for (const v of evaluation.warnings) {
    console.warn(formatViolation(v, true));
  }
  if (!evaluation.ok) {
    for (const v of evaluation.errors) {
      console.error(formatViolation(v, false));
    }
    console.error(
      `max-lines-ratchet: FAILED (${evaluation.errors.length} error(s), ${evaluation.warnings.length} warning(s) across ${evaluation.checkedCount} checked files).`,
    );
    process.exitCode = 1;
    return;
  }

  const warnSuffix = evaluation.warnings.length > 0 ? `, ${evaluation.warnings.length} warning(s)` : '';
  console.log(
    `max-lines-ratchet: ok (${evaluation.checkedCount} files checked, ${evaluation.baselinedCount} baselined${warnSuffix}).`,
  );
  if (evaluation.prunable.length > 0) {
    console.log(
      `Tip: ${evaluation.prunable.length} baselined file(s) shrank or were removed. Run "npm run lint:max-lines-ratchet:prune" to tighten the baseline.`,
    );
  }
}

const isDirectExecution = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isDirectExecution) {
  main();
}
