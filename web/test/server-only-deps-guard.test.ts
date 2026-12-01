/**
 * Guard ensuring `web/test/` files that import server modules never transitively pull in
 * unmocked `server/node_modules`-only dependencies (which are absent in CI `Web Tests (Unit)`).
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path, { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const REPO_ROOT = resolve(__dirname, '../..');
const SERVER_ONLY_BASELINE = new Set([
  '@hono/node-server',
  '@simplewebauthn/server',
  'node-cron',
  'pg',
  'proxy-addr',
  '@testcontainers/postgresql',
  'testcontainers',
]);

export function isWithinDirectory(
  parentDir: string,
  childPath: string,
  pathApi: Pick<typeof path, 'relative' | 'isAbsolute'> = path,
): boolean {
  const rel = pathApi.relative(parentDir, childPath);
  return rel !== '' && !rel.startsWith('..') && !pathApi.isAbsolute(rel);
}

function collectPackageNames(pkgJsonPath: string): Set<string> {
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
}

function getServerOnlyPackages(): Set<string> {
  const rootAndWeb = new Set([
    ...collectPackageNames(join(REPO_ROOT, 'package.json')),
    ...collectPackageNames(join(REPO_ROOT, 'web', 'package.json')),
  ]);
  const serverDeps = collectPackageNames(join(REPO_ROOT, 'server', 'package.json'));
  const result = new Set(SERVER_ONLY_BASELINE);
  for (const pkg of serverDeps) {
    if (rootAndWeb.has(pkg)) continue;
    const inRootOrWeb =
      existsSync(join(REPO_ROOT, 'node_modules', pkg))
      || existsSync(join(REPO_ROOT, 'web', 'node_modules', pkg));
    if (!inRootOrWeb) result.add(pkg);
  }
  return result;
}

const resolvedTargetCache = new Map<string, string | null>();

function resolveTsTarget(fromFile: string, spec: string): string | null {
  const key = `${fromFile}\0${spec}`;
  if (resolvedTargetCache.has(key)) return resolvedTargetCache.get(key) ?? null;
  const base = resolve(dirname(fromFile), spec);
  const candidates = [
    base.endsWith('.js') ? `${base.slice(0, -3)}.ts` : base,
    base.endsWith('.js') ? `${base.slice(0, -3)}.tsx` : `${base}.ts`,
    `${base}.tsx`,
    join(base, 'index.ts'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      resolvedTargetCache.set(key, candidate);
      return candidate;
    }
  }
  resolvedTargetCache.set(key, null);
  return null;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

const moduleImportsCache = new Map<string, string[]>();
const testEntrypointsCache = new Map<
  string,
  { serverEntries: readonly string[]; mockedFiles: ReadonlySet<string> }
>();

export function hasServerPathReference(source: string): boolean {
  return /\.{1,2}(?:\\{1,2}|\/)server(?:[\\/]|['"`])/.test(source);
}

function extractTestServerEntrypointsAndMocks(testFile: string): {
  serverEntries: readonly string[];
  mockedFiles: ReadonlySet<string>;
} {
  const cached = testEntrypointsCache.get(testFile);
  if (cached) return cached;
  const source = readFileSync(testFile, 'utf8');
  if (!hasServerPathReference(source)) {
    const empty = { serverEntries: [], mockedFiles: new Set<string>() };
    testEntrypointsCache.set(testFile, empty);
    return empty;
  }
  const scriptKind = testFile.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(testFile, source, ts.ScriptTarget.Latest, false, scriptKind);
  const serverEntries: string[] = [];
  const mockedFiles = new Set<string>();
  const serverDir = join(REPO_ROOT, 'server');

  const recordEntry = (spec: string) => {
    if (!spec.startsWith('.')) return;
    const target = resolveTsTarget(testFile, spec);
    if (target && isWithinDirectory(serverDir, target)) serverEntries.push(target);
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (!node.importClause?.isTypeOnly) recordEntry(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (!node.isTypeOnly) recordEntry(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const arg = node.arguments[0]!;
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynamicImport || isRequireCall) && ts.isStringLiteralLike(arg)) {
        recordEntry(arg.text);
      } else if (
        ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && node.expression.expression.text === 'vi'
        && (node.expression.name.text === 'mock' || node.expression.name.text === 'doMock')
        && ts.isStringLiteralLike(arg)
      ) {
        const mocked = resolveTsTarget(testFile, arg.text);
        if (mocked) mockedFiles.add(mocked);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  const result = { serverEntries, mockedFiles };
  testEntrypointsCache.set(testFile, result);
  return result;
}

function extractModuleImports(filePath: string): string[] {
  const cached = moduleImportsCache.get(filePath);
  if (cached) return cached;
  const source = readFileSync(filePath, 'utf8');
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, scriptKind);
  const specs: string[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (!node.importClause?.isTypeOnly) specs.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (!node.isTypeOnly) specs.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
      && ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      specs.push(node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const arg = node.arguments[0]!;
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynamicImport || isRequireCall) && ts.isStringLiteralLike(arg)) {
        specs.push(arg.text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  moduleImportsCache.set(filePath, specs);
  return specs;
}

export function findUnmockedServerOnlyDependencies(
  testFile: string,
  serverOnlyPackages: Set<string>,
  overrideMockedFiles?: Set<string>,
): string[] {
  const { serverEntries, mockedFiles } = extractTestServerEntrypointsAndMocks(testFile);
  if (serverEntries.length === 0) return [];
  const activeMocks = overrideMockedFiles ?? mockedFiles;
  const visited = new Set<string>();
  const stack = [...serverEntries];
  const offenders: string[] = [];

  while (stack.length > 0) {
    const file = stack.pop()!;
    if (visited.has(file) || activeMocks.has(file)) continue;
    visited.add(file);

    for (const spec of extractModuleImports(file)) {
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const next = resolveTsTarget(file, spec);
        if (next && !visited.has(next) && !activeMocks.has(next)) stack.push(next);
        continue;
      }
      if (isBuiltin(spec)) continue;
      const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!;
      if (serverOnlyPackages.has(pkg)) {
        offenders.push(`${relative(REPO_ROOT, testFile)} -> ${relative(REPO_ROOT, file)}: ${spec}`);
      }
    }
  }
  return offenders;
}

describe('web/test server-only dependency isolation', () => {
  it('ensures no web/test file transitively pulls unmocked server-only packages without server/node_modules', () => {
    const serverOnlyPackages = getServerOnlyPackages();
    const offenders: string[] = [];
    for (const file of walkFiles(join(REPO_ROOT, 'web', 'test'))) {
      offenders.push(...findUnmockedServerOnlyDependencies(file, serverOnlyPackages));
    }
    expect(offenders).toEqual([]);
  }, 30_000);

  it('rejects counterexample where multi-account-round3-p0 imports push/auth routes without mocking pg-bearing server modules', () => {
    const serverOnlyPackages = getServerOnlyPackages();
    const targetTest = join(REPO_ROOT, 'web', 'test', 'multi-account-round3-p0.test.tsx');
    const offenders = findUnmockedServerOnlyDependencies(targetTest, serverOnlyPackages, new Set());
    expect(offenders.some((entry) => entry.includes('account-watch.ts: pg'))).toBe(true);
    expect(offenders.some((entry) => entry.includes('global-task-hub.ts: pg'))).toBe(true);
  }, 30_000);

  it('recognizes server directory containment across POSIX and Windows path separators', () => {
    expect(isWithinDirectory('C:\\repo\\server', 'C:\\repo\\server\\src\\routes\\auth.ts', path.win32)).toBe(true);
    expect(isWithinDirectory('C:\\repo\\server', 'C:\\repo\\server-extra\\auth.ts', path.win32)).toBe(false);
    expect(isWithinDirectory('/repo/server', '/repo/server/src/routes/auth.ts', path.posix)).toBe(true);
    expect(isWithinDirectory('/repo/server', '/repo/server-extra/auth.ts', path.posix)).toBe(false);
    expect(hasServerPathReference("import { a } from '../../server/src/a.js';")).toBe(true);
    expect(hasServerPathReference("import { a } from '..\\\\..\\\\server\\\\src\\\\a.js';")).toBe(true);
    expect(hasServerPathReference("await import('../server/src/a.js');")).toBe(true);
    expect(hasServerPathReference("require('../../server/src/a.js');")).toBe(true);
    expect(hasServerPathReference("vi.mock('../../server/src/a.js');")).toBe(true);
    expect(hasServerPathReference("vi.doMock('..\\\\server\\\\src\\\\a.js');")).toBe(true);
    expect(hasServerPathReference("import { serverSessionStorageKey } from '../src/server-tab-state.js';")).toBe(false);
  });
});
