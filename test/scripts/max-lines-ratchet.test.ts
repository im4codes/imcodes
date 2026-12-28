import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BASELINE_PATH,
  DEFAULT_LIMITS,
  buildBaseline,
  countLines,
  evaluateMaxLinesRatchet,
  isExcludedPath,
  isSourceFile,
  isTestFile,
  normalizePosixPath,
  pruneBaseline,
  readBaseline,
  serializeBaseline,
} from '../../scripts/check-max-lines-ratchet.mjs';

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'max-lines-ratchet-'));
  tempDirs.push(dir);
  return dir;
}

function writeLines(root: string, rel: string, lineCount: number, eol = '\n', trailingNewline = true): void {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  const body = Array.from({ length: lineCount }, (_, i) => `const line${i + 1} = ${i + 1};`).join(eol);
  writeFileSync(full, lineCount === 0 ? '' : `${body}${trailingNewline ? eol : ''}`, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('check-max-lines-ratchet', () => {
  it('counts lines consistently across empty, LF, CRLF, and trailing-newline variants', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('\n')).toBe(1);
    expect(countLines('\r\n')).toBe(1);
    expect(countLines('a')).toBe(1);
    expect(countLines('a\n')).toBe(1);
    expect(countLines('a\r\n')).toBe(1);
    expect(countLines('a\nb')).toBe(2);
    expect(countLines('a\nb\n')).toBe(2);
    expect(countLines('a\r\nb\r\n')).toBe(2);
    expect(countLines('a\n\n')).toBe(2);
    expect(countLines('a\r\n\r\n')).toBe(2);
  });

  it('normalizes Windows/POSIX paths, excludes non-code/generated dirs, and classifies test files', () => {
    expect(normalizePosixPath('.\\src\\foo\\bar.ts')).toBe('src/foo/bar.ts');
    expect(normalizePosixPath('/src/foo/bar.ts')).toBe('src/foo/bar.ts');

    expect(isExcludedPath('docs/guide.ts')).toBe(true);
    expect(isExcludedPath('openspec/changes/foo.ts')).toBe(true);
    expect(isExcludedPath('landing/index.js')).toBe(true);
    expect(isExcludedPath('web/ios/App/foo.js')).toBe(true);
    expect(isExcludedPath('web/android/app/foo.js')).toBe(true);
    expect(isExcludedPath('dist/src/index.js')).toBe(true);
    expect(isExcludedPath('server/dist/index.js')).toBe(true);
    expect(isExcludedPath('crates/imcodes-edge/target/debug/out.rs')).toBe(true);

    expect(isSourceFile('src/main.ts')).toBe(true);
    expect(isSourceFile('web/src/app.tsx')).toBe(true);
    expect(isSourceFile('scripts/tool.mjs')).toBe(true);
    expect(isSourceFile('web/src/styles/app.css')).toBe(true);
    expect(isSourceFile('crates/imcodes-edge/src/lib.rs')).toBe(true);
    expect(isSourceFile('docs/oversized.ts')).toBe(false);
    expect(isSourceFile('README.md')).toBe(false);

    expect(isTestFile('src/foo.test.ts')).toBe(true);
    expect(isTestFile('web/src/foo.spec.tsx')).toBe(true);
    expect(isTestFile('test/scripts/bar.ts')).toBe(true);
    expect(isTestFile('web/test/helpers.ts')).toBe(true);
    expect(isTestFile('src/__tests__/helper.ts')).toBe(true);
    expect(isTestFile('crates/imcodes-edge/src/computer_use/tests.rs')).toBe(true);
    expect(isTestFile('src/daemon/command-handler.ts')).toBe(false);

    // Literal backslashes in Git/POSIX repo paths must NOT be rewritten into separators
    expect(isExcludedPath('docs\\not-docs.ts')).toBe(false);
    expect(isExcludedPath('src/a/dist\\not-dist.ts')).toBe(false);
    expect(isSourceFile('docs\\not-docs.ts')).toBe(true);
    expect(isTestFile('src/test\\prod.ts')).toBe(false);
    expect(isTestFile('src/foo\\tests.rs')).toBe(false);
  });

  it('enforces default caps of 1500 for production files and 2000 for test files', () => {
    const root = makeTempRepo();
    writeLines(root, 'src/ok.ts', 1500);
    writeLines(root, 'src/too-big.ts', 1501);
    writeLines(root, 'src/foo.test.ts', 2000);
    writeLines(root, 'src/too-big.test.ts', 2001);
    writeLines(root, 'crates/edge/src/tests.rs', 2001);
    writeLines(root, 'docs/ignored.ts', 3000);
    writeLines(root, 'dist/ignored.js', 3000);
    writeLines(root, 'landing/ignored.js', 3000);
    writeLines(root, 'src/file with spaces.ts', 1501, '\r\n', false);

    const result = evaluateMaxLinesRatchet({
      rootDir: root,
      files: [
        'src/ok.ts',
        'src/too-big.ts',
        'src/foo.test.ts',
        'src/too-big.test.ts',
        'crates/edge/src/tests.rs',
        'docs/ignored.ts',
        'dist/ignored.js',
        'landing/ignored.js',
        'src/file with spaces.ts',
      ],
      baseline: { defaultLimits: DEFAULT_LIMITS, files: {} },
    });

    expect(result.ok).toBe(false);
    expect(result.checkedCount).toBe(6);
    expect(result.violations).toEqual([
      expect.objectContaining({ type: 'NEW_OVER_LIMIT', path: 'crates/edge/src/tests.rs', kind: 'test', lines: 2001, limit: 2000, delta: 1 }),
      expect.objectContaining({ type: 'NEW_OVER_LIMIT', path: 'src/file with spaces.ts', kind: 'production', lines: 1501, limit: 1500, delta: 1 }),
      expect.objectContaining({ type: 'NEW_OVER_LIMIT', path: 'src/too-big.test.ts', kind: 'test', lines: 2001, limit: 2000, delta: 1 }),
      expect.objectContaining({ type: 'NEW_OVER_LIMIT', path: 'src/too-big.ts', kind: 'production', lines: 1501, limit: 1500, delta: 1 }),
    ]);
  });

  it('warns without failing on legacy baseline growth in default mode, and fails under --strict', () => {
    const root = makeTempRepo();
    writeLines(root, 'src/exact.ts', 1800);
    writeLines(root, 'src/grew.ts', 1801);

    const baseline = {
      defaultLimits: DEFAULT_LIMITS,
      files: {
        'src/exact.ts': 1800,
        'src/grew.ts': 1800,
      },
    };

    const defaultResult = evaluateMaxLinesRatchet({
      rootDir: root,
      files: ['src/exact.ts', 'src/grew.ts'],
      baseline,
    });
    expect(defaultResult.ok).toBe(true);
    expect(defaultResult.errors).toEqual([]);
    expect(defaultResult.warnings).toEqual([
      expect.objectContaining({
        type: 'GREW_PAST_BASELINE',
        path: 'src/grew.ts',
        kind: 'production',
        lines: 1801,
        limit: 1800,
        delta: 1,
      }),
    ]);

    const strictResult = evaluateMaxLinesRatchet({
      rootDir: root,
      files: ['src/exact.ts', 'src/grew.ts'],
      baseline,
      strict: true,
    });
    expect(strictResult.ok).toBe(false);
    expect(strictResult.warnings).toEqual([]);
    expect(strictResult.errors).toEqual([
      expect.objectContaining({
        type: 'GREW_PAST_BASELINE',
        path: 'src/grew.ts',
        kind: 'production',
        lines: 1801,
        limit: 1800,
        delta: 1,
      }),
    ]);
  });

  it('prunes only by shrinking or removing entries, never adds or raises, and respects default vs --strict exit status', () => {
    const root = makeTempRepo();
    writeLines(root, 'src/shrank.ts', 1700);
    writeLines(root, 'src/now-small.ts', 1500);
    writeLines(root, 'src/unchanged.ts', 1900);
    writeLines(root, 'src/grew.ts', 2100);

    const baseline = {
      defaultLimits: DEFAULT_LIMITS,
      files: {
        'src/deleted.ts': 1750,
        'src/grew.ts': 2000,
        'src/now-small.ts': 1600,
        'src/shrank.ts': 1850,
        'src/unchanged.ts': 1900,
      },
    };

    // Only legacy growth present: default prune succeeds while tightening and NOT raising grown entry
    const prunedLegacyOnly = pruneBaseline({
      rootDir: root,
      files: ['src/shrank.ts', 'src/now-small.ts', 'src/unchanged.ts', 'src/grew.ts'],
      baseline,
    });
    expect(prunedLegacyOnly.ok).toBe(true);
    expect(prunedLegacyOnly.changed).toBe(true);
    expect(prunedLegacyOnly.evaluation.warnings).toEqual([
      expect.objectContaining({ type: 'GREW_PAST_BASELINE', path: 'src/grew.ts', delta: 100 }),
    ]);
    expect(prunedLegacyOnly.nextBaseline.files).toEqual({
      'src/grew.ts': 2000, // never raised
      'src/shrank.ts': 1700, // tightened
      'src/unchanged.ts': 1900, // preserved
    });

    // Strict prune fails on legacy growth without raising baseline
    const prunedStrict = pruneBaseline({
      rootDir: root,
      files: ['src/shrank.ts', 'src/now-small.ts', 'src/unchanged.ts', 'src/grew.ts'],
      baseline,
      strict: true,
    });
    expect(prunedStrict.ok).toBe(false);
    expect(prunedStrict.nextBaseline.files['src/grew.ts']).toBe(2000);

    // Unbaselined oversized file causes prune to fail and is NEVER added to baseline
    writeLines(root, 'src/new-big.ts', 1600);
    const prunedWithNew = pruneBaseline({
      rootDir: root,
      files: ['src/shrank.ts', 'src/now-small.ts', 'src/unchanged.ts', 'src/grew.ts', 'src/new-big.ts'],
      baseline,
    });
    expect(prunedWithNew.ok).toBe(false);
    expect(prunedWithNew.nextBaseline.files).not.toHaveProperty('src/deleted.ts');
    expect(prunedWithNew.nextBaseline.files).not.toHaveProperty('src/now-small.ts');
    expect(prunedWithNew.nextBaseline.files).not.toHaveProperty('src/new-big.ts');
  });

  it('enforces exit codes via CLI for default warning, --strict failure, and NEW_OVER_LIMIT failure', () => {
    const root = makeTempRepo();
    const scriptsDir = path.join(root, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    copyFileSync(
      path.join(path.dirname(DEFAULT_BASELINE_PATH), 'check-max-lines-ratchet.mjs'),
      path.join(scriptsDir, 'check-max-lines-ratchet.mjs'),
    );
    execFileSync('git', ['init'], { cwd: root });
    writeLines(root, 'src/legacy.ts', 1601);
    writeFileSync(
      path.join(scriptsDir, 'max-lines-ratchet-baseline.json'),
      serializeBaseline({ defaultLimits: DEFAULT_LIMITS, files: { 'src/legacy.ts': 1600 } }),
      'utf8',
    );
    execFileSync('git', ['add', '.'], { cwd: root });

    // Default mode warns on legacy growth and exits 0
    const warnRun = spawnSync(process.execPath, [path.join(scriptsDir, 'check-max-lines-ratchet.mjs')], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(warnRun.status).toBe(0);
    expect(warnRun.stderr).toContain('WARN GREW_PAST_BASELINE src/legacy.ts');
    expect(warnRun.stdout).toContain('1 warning(s)');

    // --strict fails non-zero on legacy growth
    const strictRun = spawnSync(
      process.execPath,
      [path.join(scriptsDir, 'check-max-lines-ratchet.mjs'), '--strict'],
      { cwd: root, encoding: 'utf8' },
    );
    expect(strictRun.status).toBe(1);
    expect(strictRun.stderr).toContain('GREW_PAST_BASELINE src/legacy.ts');

    // New unbaselined oversized file fails non-zero even in default mode
    writeLines(root, 'src/new-huge.ts', 1501);
    execFileSync('git', ['add', 'src/new-huge.ts'], { cwd: root });
    const newRun = spawnSync(process.execPath, [path.join(scriptsDir, 'check-max-lines-ratchet.mjs')], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(newRun.status).toBe(1);
    expect(newRun.stderr).toContain('NEW_OVER_LIMIT src/new-huge.ts');
    expect(newRun.stderr).toContain('WARN GREW_PAST_BASELINE src/legacy.ts');
  });

  it.skipIf(process.platform === 'win32')(
    'preserves literal backslashes in POSIX Git paths across CLI check, classification, baseline, and prune',
    () => {
      const root = makeTempRepo();
      const scriptsDir = path.join(root, 'scripts');
      mkdirSync(scriptsDir, { recursive: true });
      copyFileSync(
        path.join(path.dirname(DEFAULT_BASELINE_PATH), 'check-max-lines-ratchet.mjs'),
        path.join(scriptsDir, 'check-max-lines-ratchet.mjs'),
      );
      execFileSync('git', ['init'], { cwd: root });

      const newBackslash = 'src/new\\backslash.ts';
      const docsPrefixLookalike = 'docs\\not-docs.ts';
      const testDirLookalike = 'src/test\\prod.ts';
      const testsRsLookalike = 'src/foo\\tests.rs';
      const legacyGrown = 'src/legacy\\grown.ts';
      const legacyShrank = 'src/legacy\\shrank.ts';

      writeLines(root, newBackslash, 1501);
      writeLines(root, docsPrefixLookalike, 1501);
      writeLines(root, testDirLookalike, 1501);
      writeLines(root, testsRsLookalike, 1501);
      writeLines(root, legacyGrown, 1601);
      writeLines(root, legacyShrank, 1550);

      const baselinePath = path.join(scriptsDir, 'max-lines-ratchet-baseline.json');
      writeFileSync(
        baselinePath,
        serializeBaseline({
          defaultLimits: DEFAULT_LIMITS,
          files: {
            [legacyGrown]: 1600,
            [legacyShrank]: 1600,
          },
        }),
        'utf8',
      );
      execFileSync('git', ['add', '.'], { cwd: root });

      // CLI default mode must catch all unbaselined literal-backslash files as NEW_OVER_LIMIT (production)
      // and warn on legacy backslash growth without misclassifying or skipping them.
      const checkRun = spawnSync(
        process.execPath,
        [path.join(scriptsDir, 'check-max-lines-ratchet.mjs')],
        { cwd: root, encoding: 'utf8' },
      );
      expect(checkRun.status).toBe(1);
      expect(checkRun.stderr).toContain(`NEW_OVER_LIMIT ${newBackslash} (production): 1501 lines > 1500 limit (+1)`);
      expect(checkRun.stderr).toContain(`NEW_OVER_LIMIT ${docsPrefixLookalike} (production): 1501 lines > 1500 limit (+1)`);
      expect(checkRun.stderr).toContain(`NEW_OVER_LIMIT ${testDirLookalike} (production): 1501 lines > 1500 limit (+1)`);
      expect(checkRun.stderr).toContain(`NEW_OVER_LIMIT ${testsRsLookalike} (production): 1501 lines > 1500 limit (+1)`);
      expect(checkRun.stderr).toContain(`WARN GREW_PAST_BASELINE ${legacyGrown} (production): 1601 lines > 1600 baseline (+1)`);
      expect(checkRun.stderr).toContain('4 error(s), 1 warning(s) across 7 checked files');

      // buildBaseline preserves literal backslash keys verbatim
      const generated = buildBaseline({ rootDir: root });
      expect(generated.files).toEqual({
        [docsPrefixLookalike]: 1501,
        [testsRsLookalike]: 1501,
        [legacyGrown]: 1601,
        [legacyShrank]: 1550,
        [newBackslash]: 1501,
        [testDirLookalike]: 1501,
      });

      // readBaseline + pruneBaseline preserve literal backslash keys, tighten shrank, never raise grown, never add new
      const loaded = readBaseline(baselinePath);
      expect(Object.keys(loaded.files)).toEqual([legacyGrown, legacyShrank]);
      const pruned = pruneBaseline({ rootDir: root, baseline: loaded });
      expect(pruned.ok).toBe(false);
      expect(pruned.nextBaseline.files).toEqual({
        [legacyGrown]: 1600,
        [legacyShrank]: 1550,
      });
    },
  );

  it('builds a sorted baseline via git ls-files -z including paths with spaces', () => {
    const root = makeTempRepo();
    execFileSync('git', ['init'], { cwd: root });
    writeLines(root, 'src/z file.ts', 1502);
    writeLines(root, 'src/a.ts', 1501);
    writeLines(root, 'src/small.ts', 100);
    writeLines(root, 'docs/huge.ts', 3000);
    execFileSync('git', ['add', '.'], { cwd: root });

    const baseline = buildBaseline({ rootDir: root });
    expect(Object.keys(baseline.files)).toEqual(['src/a.ts', 'src/z file.ts']);
    expect(baseline.files).toEqual({
      'src/a.ts': 1501,
      'src/z file.ts': 1502,
    });
    expect(serializeBaseline(baseline)).toMatch(/\n$/);
  });

  it('commits a valid, sorted repository baseline that passes cleanly with zero excluded or under-limit entries', () => {
    const baseline = readBaseline(DEFAULT_BASELINE_PATH);
    expect(baseline.defaultLimits).toEqual(DEFAULT_LIMITS);
    const keys = Object.keys(baseline.files);
    const sortedKeys = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(keys).toEqual(sortedKeys);
    for (const [rel, cap] of Object.entries(baseline.files)) {
      expect(isExcludedPath(rel), `excluded path in baseline: ${rel}`).toBe(false);
      expect(cap, `under-limit entry in baseline: ${rel}`).toBeGreaterThan(
        isTestFile(rel) ? DEFAULT_LIMITS.test : DEFAULT_LIMITS.production,
      );
    }
    const raw = readFileSync(DEFAULT_BASELINE_PATH, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    const evalResult = evaluateMaxLinesRatchet({ baseline });
    // Default mode hard-fails only NEW_OVER_LIMIT errors; legacy GREW_PAST_BASELINE
    // entries are warn-only and --prune is run periodically rather than blocking commits
    // that shrink legacy files.
    expect(evalResult.errors).toEqual([]);
    expect(evalResult.ok).toBe(true);
  });
});
