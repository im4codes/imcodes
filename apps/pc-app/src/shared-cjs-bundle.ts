import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules, createRequire, isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface CompileSharedTsOptions {
  sourcePath: string;
  emitDts?: boolean;
  tempPrefix?: string;
}

export interface CompiledSharedTsBundle<T = Record<string, unknown>> {
  cjsContent: string;
  dtsContent?: string;
  loaded: T;
  bundledModules: string[];
  resolvedDependencyCount: number;
}

interface InputFileStamp {
  filePath: string;
  mtimeMs: number;
  size: number;
}

interface CacheEntry {
  stamps: InputFileStamp[];
  result: CompiledSharedTsBundle<unknown>;
}

interface CollectedModule {
  virtualId: string;
  absPath: string;
  isJson: boolean;
  code: string;
}

const BUILTIN_MODULE_NAMES = new Set<string>(builtinModules);

const compiledBundleCache = new Map<string, CacheEntry>();

function isNodeBuiltinSpecifier(specifier: string): boolean {
  if (typeof isBuiltin === 'function') {
    return isBuiltin(specifier);
  }
  return BUILTIN_MODULE_NAMES.has(specifier);
}

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier === '.'
    || specifier === '..'
    || specifier.startsWith('./')
    || specifier.startsWith('../')
  );
}

function isInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function toPosixVirtualId(rootDir: string, absFilePath: string): string {
  const rel = path.relative(rootDir, absFilePath).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel)) {
    throw new Error(`Bundled module escapes temp root: ${absFilePath}`);
  }
  return rel.startsWith('./') ? rel : `./${rel}`;
}

function findCommonAncestorDir(dirs: string[]): string {
  if (dirs.length === 0) {
    throw new Error('Cannot compute common ancestor of empty directory list');
  }
  const splitDirs = dirs.map((dir) => path.resolve(dir).split(path.sep));
  const first = splitDirs[0];
  let sharedLen = first.length;
  for (let i = 1; i < splitDirs.length; i++) {
    const current = splitDirs[i];
    const limit = Math.min(sharedLen, current.length);
    let idx = 0;
    while (idx < limit && first[idx] === current[idx]) {
      idx++;
    }
    sharedLen = idx;
  }
  if (sharedLen === 0) {
    return path.parse(path.resolve(dirs[0])).root;
  }
  return first.slice(0, sharedLen).join(path.sep) || path.parse(path.resolve(dirs[0])).root;
}

function getLocalSourceFiles(program: import('typescript').Program): string[] {
  const files: string[] = [];
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const normalized = path.resolve(sf.fileName);
    if (normalized.split(path.sep).includes('node_modules')) continue;
    files.push(normalized);
  }
  return files;
}

function isCacheEntryFresh(entry: CacheEntry): boolean {
  for (const stamp of entry.stamps) {
    if (!existsSync(stamp.filePath)) return false;
    const st = statSync(stamp.filePath);
    if (st.mtimeMs !== stamp.mtimeMs || st.size !== stamp.size) {
      return false;
    }
  }
  return true;
}

function collectRequireSpecifiers(
  ts: typeof import('typescript'),
  absFilePath: string,
  code: string,
  entrySourcePath: string,
): string[] {
  const sf = ts.createSourceFile(absFilePath, code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const specifiers: string[] = [];

  const visit = (node: import('typescript').Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'require'
    ) {
      const firstArg = node.arguments[0];
      if (
        node.arguments.length !== 1
        || !firstArg
        || (!ts.isStringLiteral(firstArg) && !ts.isNoSubstitutionTemplateLiteral(firstArg))
      ) {
        throw new Error(
          `Unsupported dynamic require(...) in ${path.basename(absFilePath)} while bundling ${entrySourcePath}`,
        );
      }
      specifiers.push(firstArg.text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return specifiers;
}

function resolveLocalModulePath(
  realTempDir: string,
  fromAbsPath: string,
  specifier: string,
): string | null {
  const base = path.resolve(path.dirname(fromAbsPath), specifier);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.cjs`,
    `${base}.json`,
    path.join(base, 'index.js'),
    path.join(base, 'index.cjs'),
    path.join(base, 'index.json'),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const st = statSync(candidate);
    if (!st.isFile()) continue;
    const realCandidate = realpathSync(candidate);
    if (!isInsideDir(realTempDir, realCandidate)) {
      throw new Error(`Relative require("${specifier}") escaped bundle root while resolving ${fromAbsPath}`);
    }
    return realCandidate;
  }
  return null;
}

function formatJsonModuleExpression(rawJson: string): string {
  // Match Node's native JSON loader (strip optional UTF-8 BOM, validate syntax at build time,
  // and preserve exact raw text so runtime JSON.parse keeps __proto__, -0, and ±Infinity semantics).
  const sanitized = rawJson.charCodeAt(0) === 0xfeff ? rawJson.slice(1) : rawJson;
  JSON.parse(sanitized);
  return `JSON.parse(${JSON.stringify(sanitized)})`;
}

function buildStandaloneCjsBundle(
  entryVirtualId: string,
  modules: Map<string, CollectedModule>,
  hasRelativeEdge: boolean,
): string {
  const sortedIds = [...modules.keys()].sort((a, b) => a.localeCompare(b));
  if (!hasRelativeEdge && sortedIds.length === 1 && sortedIds[0] === entryVirtualId) {
    const only = modules.get(entryVirtualId)!;
    if (only.isJson) {
      return `module.exports = ${formatJsonModuleExpression(only.code)};\n`;
    }
    return only.code;
  }

  const lines: string[] = [
    '"use strict";',
    'const __imcodesPath = require("node:path");',
    'const __imcodesModules = Object.create(null);',
    'const __imcodesCache = Object.create(null);',
    '',
  ];

  for (const id of sortedIds) {
    const mod = modules.get(id)!;
    if (mod.isJson) {
      lines.push(`__imcodesModules[${JSON.stringify(id)}] = function (module) {`);
      lines.push(`  module.exports = ${formatJsonModuleExpression(mod.code)};`);
      lines.push('};');
    } else {
      lines.push(`__imcodesModules[${JSON.stringify(id)}] = function (module, exports, require, __filename, __dirname) {`);
      lines.push(mod.code);
      if (!mod.code.endsWith('\n')) {
        lines.push('');
      }
      lines.push('};');
    }
    lines.push('');
  }

  lines.push(
    'function __imcodesResolve(fromId, specifier) {',
    '  if (specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../")) {',
    '    const baseDir = __imcodesPath.posix.dirname(fromId);',
    '    let joined = __imcodesPath.posix.normalize(__imcodesPath.posix.join(baseDir, specifier));',
    '    if (joined === ".") joined = "./";',
    '    if (!joined.startsWith("./") && !joined.startsWith("../")) joined = "./" + joined;',
    '    const candidates = [',
    '      joined,',
    '      joined + ".js",',
    '      joined + ".cjs",',
    '      joined + ".json",',
    '      __imcodesPath.posix.join(joined, "index.js"),',
    '      __imcodesPath.posix.join(joined, "index.cjs"),',
    '      __imcodesPath.posix.join(joined, "index.json"),',
    '    ];',
    '    for (const candidate of candidates) {',
    '      const normalized = candidate.startsWith("./") ? candidate : "./" + candidate;',
    '      if (Object.prototype.hasOwnProperty.call(__imcodesModules, normalized)) {',
    '        return normalized;',
    '      }',
    '    }',
    '    const err = new Error(`Cannot find bundled module \'${specifier}\' from \'${fromId}\'`);',
    '    err.code = "MODULE_NOT_FOUND";',
    '    throw err;',
    '  }',
    '  return null;',
    '}',
    '',
    'function __imcodesLoad(id) {',
    '  if (Object.prototype.hasOwnProperty.call(__imcodesCache, id)) {',
    '    return __imcodesCache[id].exports;',
    '  }',
    '  const factory = __imcodesModules[id];',
    '  if (!factory) {',
    '    const err = new Error(`Cannot find bundled module \'${id}\'`);',
    '    err.code = "MODULE_NOT_FOUND";',
    '    throw err;',
    '  }',
    '  const mod = { exports: {} };',
    '  __imcodesCache[id] = mod;',
    '  const localRequire = function (specifier) {',
    '    const resolvedId = __imcodesResolve(id, specifier);',
    '    if (resolvedId !== null) {',
    '      return __imcodesLoad(resolvedId);',
    '    }',
    '    return require(specifier);',
    '  };',
    '  const virtualFilename = __imcodesPath.resolve(__dirname, id.slice(2));',
    '  const virtualDirname = __imcodesPath.dirname(virtualFilename);',
    '  factory.call(mod.exports, mod, mod.exports, localRequire, virtualFilename, virtualDirname);',
    '  return mod.exports;',
    '}',
    '',
    `module.exports = __imcodesLoad(${JSON.stringify(entryVirtualId)});`,
    '',
  );

  return lines.join('\n');
}

function loadIsolatedStandaloneCjs<T>(cjsContent: string, tempPrefix: string): T {
  const verifyDir = mkdtempSync(path.join(tmpdir(), `${tempPrefix}verify-`));
  try {
    const pkgPath = path.join(verifyDir, 'package.json');
    const entryPath = path.join(verifyDir, 'standalone.cjs');
    writeFileSync(pkgPath, JSON.stringify({ type: 'commonjs' }), 'utf8');
    writeFileSync(entryPath, cjsContent, 'utf8');
    return createRequire(pkgPath)('./standalone.cjs') as T;
  } finally {
    rmSync(verifyDir, { recursive: true, force: true });
  }
}

/**
 * Compile a `shared/*.ts` entry to a completely self-contained CommonJS artifact,
 * bundling all transitive relative `.js`/`.cjs`/`.json` dependencies using the
 * TypeScript AST and verifying standalone execution in an isolated empty directory.
 */
export function compileSharedTsToStandaloneCjs<T = Record<string, unknown>>(
  options: CompileSharedTsOptions,
): CompiledSharedTsBundle<T> {
  const absSourcePath = path.resolve(options.sourcePath);
  const emitDts = Boolean(options.emitDts);
  const tempPrefix = options.tempPrefix ?? 'imcodes-shared-cjs-';
  const cacheKey = `${absSourcePath}::dts=${emitDts ? '1' : '0'}`;

  const cached = compiledBundleCache.get(cacheKey);
  if (cached && isCacheEntryFresh(cached)) {
    return cached.result as CompiledSharedTsBundle<T>;
  }

  const req = createRequire(import.meta.url);
  const ts = req('typescript') as typeof import('typescript');
  const tempDir = mkdtempSync(path.join(tmpdir(), tempPrefix));
  try {
    const makeCompilerOptions = (rootDir: string): import('typescript').CompilerOptions => ({
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      target: ts.ScriptTarget.ES2022,
      rootDir,
      outDir: tempDir,
      resolveJsonModule: true,
      declaration: emitDts,
      esModuleInterop: true,
      skipLibCheck: true,
    });

    let effectiveRootDir = path.dirname(absSourcePath);
    let program = ts.createProgram([absSourcePath], makeCompilerOptions(effectiveRootDir));
    let localSources = getLocalSourceFiles(program);
    const escapesInitialRoot = localSources.some((file) => !isInsideDir(effectiveRootDir, file));
    if (escapesInitialRoot) {
      effectiveRootDir = findCommonAncestorDir([absSourcePath, ...localSources.map((f) => path.dirname(f))]);
      program = ts.createProgram([absSourcePath], makeCompilerOptions(effectiveRootDir));
      localSources = getLocalSourceFiles(program);
    }

    const emitResult = program.emit();
    const relEntryBase = path.relative(effectiveRootDir, absSourcePath).replace(/\.[^.]+$/u, '');
    const compiledEntry = path.join(tempDir, `${relEntryBase}.js`);
    const compiledDts = path.join(tempDir, `${relEntryBase}.d.ts`);
    if (emitResult.emitSkipped || !existsSync(compiledEntry) || (emitDts && !existsSync(compiledDts))) {
      const diagSummary = emitResult.diagnostics
        .map((diag) => ts.flattenDiagnosticMessageText(diag.messageText, ' '))
        .join('; ');
      throw new Error(`Failed to compile ${absSourcePath}${diagSummary ? `: ${diagSummary}` : ''}`);
    }

    // Ensure every local JSON module referenced by TS is present inside tempDir before bundling.
    for (const sourceFile of localSources) {
      if (!sourceFile.endsWith('.json')) continue;
      if (!isInsideDir(effectiveRootDir, sourceFile)) continue;
      const rel = path.relative(effectiveRootDir, sourceFile);
      const destPath = path.join(tempDir, rel);
      if (!existsSync(destPath)) {
        mkdirSync(path.dirname(destPath), { recursive: true });
        writeFileSync(destPath, readFileSync(sourceFile));
      }
    }

    const realTempDir = realpathSync(tempDir);
    const realEntryPath = realpathSync(compiledEntry);
    const entryVirtualId = toPosixVirtualId(realTempDir, realEntryPath);

    const modules = new Map<string, CollectedModule>();
    const queue: string[] = [realEntryPath];
    let hasRelativeEdge = false;
    while (queue.length > 0) {
      const currentAbsPath = queue.shift()!;
      const virtualId = toPosixVirtualId(realTempDir, currentAbsPath);
      if (modules.has(virtualId)) continue;

      const code = readFileSync(currentAbsPath, 'utf8');
      const isJson = currentAbsPath.endsWith('.json');
      modules.set(virtualId, { virtualId, absPath: currentAbsPath, isJson, code });

      if (isJson) continue;

      const specifiers = collectRequireSpecifiers(ts, currentAbsPath, code, absSourcePath);
      for (const specifier of specifiers) {
        if (isRelativeSpecifier(specifier)) {
          hasRelativeEdge = true;
          const resolvedAbsPath = resolveLocalModulePath(realTempDir, currentAbsPath, specifier);
          if (!resolvedAbsPath) {
            throw new Error(
              `Unresolved relative require("${specifier}") in ${virtualId} while bundling ${absSourcePath}`,
            );
          }
          const depVirtualId = toPosixVirtualId(realTempDir, resolvedAbsPath);
          if (!modules.has(depVirtualId)) {
            queue.push(resolvedAbsPath);
          }
          continue;
        }
        if (isNodeBuiltinSpecifier(specifier)) {
          continue;
        }
        throw new Error(
          `Unsupported external non-builtin require("${specifier}") in ${virtualId} while bundling ${absSourcePath}`,
        );
      }
    }

    const cjsContent = buildStandaloneCjsBundle(entryVirtualId, modules, hasRelativeEdge);
    const dtsContent = emitDts ? readFileSync(compiledDts, 'utf8') : undefined;
    const loaded = loadIsolatedStandaloneCjs<T>(cjsContent, tempPrefix);
    const bundledModules = [...modules.keys()].sort((a, b) => a.localeCompare(b));
    const result: CompiledSharedTsBundle<T> = {
      cjsContent,
      ...(dtsContent !== undefined ? { dtsContent } : {}),
      loaded,
      bundledModules,
      resolvedDependencyCount: Math.max(0, bundledModules.length - 1),
    };

    const stamps: InputFileStamp[] = localSources
      .filter((filePath) => existsSync(filePath))
      .map((filePath) => {
        const st = statSync(filePath);
        return { filePath, mtimeMs: st.mtimeMs, size: st.size };
      });
    compiledBundleCache.set(cacheKey, { stamps, result });
    return result;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function resetSharedCjsBundleCacheForTests(): void {
  compiledBundleCache.clear();
}
