import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, posix, relative } from 'node:path';
import ts from 'typescript';

// src/repo is compiled into the server image (server/Dockerfile COPYs only
// src/repo). An import of daemon code from here (e.g. src/util/exec-helper,
// which pulls in the Windows lock and watchdog .mjs) breaks the server build and
// its module-load check. Keep src/repo on node builtins and its own files.
describe('src/repo stays server-safe', () => {
  it('imports only node builtins, sibling files, or pure shared/ files copied into the server image', () => {
    const dir = join(process.cwd(), 'src', 'repo');
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
      const source = readFileSync(join(dir, file), 'utf8');
      for (const match of source.matchAll(/from\s+'([^']+)'/g)) {
        const spec = match[1]!;
        if (spec.startsWith('node:') || spec.startsWith('./')) continue;
        if (spec.startsWith('../../shared/')) {
          const sharedTarget = join(process.cwd(), spec.slice('../../'.length).replace(/\.js$/, '.ts'));
          const sharedSource = readFileSync(sharedTarget, 'utf8');
          const badSharedImport = [...sharedSource.matchAll(/from\s+['"]([^'"]+)['"]/g)]
            .map((m) => m[1]!)
            .find((dep) => !dep.startsWith('node:') && !dep.startsWith('./'));
          if (!badSharedImport) continue;
          offenders.push(`${file}: ${spec} -> ${badSharedImport}`);
          continue;
        }
        offenders.push(`${file}: ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

interface DockerInstruction {
  instruction: string;
  args: string;
  raw: string;
}

export function parseDockerfileInstructions(dockerfileText: string): DockerInstruction[] {
  const logicalLines: string[] = [];
  const lines = dockerfileText.split('\n');
  let current = '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || trimmed === '') {
      if (!current) continue;
    }
    if (line.endsWith('\\')) {
      current += (current ? ' ' : '') + line.slice(0, -1).trim();
    } else {
      current += (current ? ' ' : '') + line.trim();
      if (current) {
        logicalLines.push(current);
        current = '';
      }
    }
  }
  return logicalLines.map((raw) => {
    const match = raw.match(/^([A-Z]+)\s+(.*)$/);
    return match ? { instruction: match[1]!, args: match[2]!, raw } : { instruction: 'UNKNOWN', args: raw, raw };
  });
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  const tokenRegex = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([^\s]+)/g;
  for (const match of segment.matchAll(tokenRegex)) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return tokens;
}

function hasRootNodeModulesSymlinkInBuilderRun(args: string, stageWorkdir: string): boolean {
  let currentDir = stageWorkdir;
  const segments = args.split(/(?:&&|\|\||;|\||\n)/);
  for (const rawSegment of segments) {
    const tokens = tokenizeShellSegment(rawSegment.trim());
    if (tokens.length === 0) continue;

    if (tokens[0] === 'cd' && tokens[1]) {
      currentDir = posix.resolve(currentDir, tokens[1]);
      continue;
    }

    // Handle commands prefixed by env/command assignments or direct `ln`.
    const cmdIdx = tokens.findIndex((tok) => tok === 'ln');
    if (cmdIdx === -1) continue;

    let isSymbolic = false;
    let targetDirFlag: string | null = null;
    const operands: string[] = [];
    const lnTokens = tokens.slice(cmdIdx + 1);
    for (let i = 0; i < lnTokens.length; i++) {
      const tok = lnTokens[i]!;
      if (tok === '--') {
        operands.push(...lnTokens.slice(i + 1));
        break;
      }
      if (tok === '--symbolic' || (tok.startsWith('-') && !tok.startsWith('--') && tok.includes('s'))) {
        isSymbolic = true;
      }
      if (tok === '-t' || tok === '--target-directory') {
        targetDirFlag = lnTokens[i + 1] ?? null;
        i += 1;
        continue;
      }
      if (tok.startsWith('--target-directory=')) {
        targetDirFlag = tok.slice('--target-directory='.length);
        continue;
      }
      if (tok.startsWith('-')) continue;
      operands.push(tok);
    }
    if (!isSymbolic || operands.length === 0) continue;

    if (targetDirFlag !== null) {
      const resolvedDir = posix.resolve(currentDir, targetDirFlag);
      for (const target of operands) {
        if (posix.resolve(resolvedDir, posix.basename(target)) === '/app/node_modules') {
          return true;
        }
      }
      continue;
    }

    if (operands.length === 1) {
      if (posix.resolve(currentDir, posix.basename(operands[0]!)) === '/app/node_modules') {
        return true;
      }
      continue;
    }

    const [target, linkPath] = operands;
    const resolvedLink = posix.resolve(currentDir, linkPath!);
    if (
      resolvedLink === '/app/node_modules'
      || (resolvedLink === '/app' && posix.basename(target!) === 'node_modules')
    ) {
      return true;
    }
  }
  return false;
}

export function verifyServerDockerfileBuildBoundary(dockerfileText: string): void {
  const instructions = parseDockerfileInstructions(dockerfileText);
  const firstFromIdx = instructions.findIndex((inst) => inst.instruction === 'FROM');
  const nextFromIdx = instructions.findIndex(
    (inst, idx) => idx > Math.max(firstFromIdx, 0) && inst.instruction === 'FROM'
  );
  const builderEnd = nextFromIdx === -1 ? instructions.length : nextFromIdx;
  const builderInstructions = instructions.slice(Math.max(firstFromIdx, 0), builderEnd);

  let builderWorkdir = '/';
  for (const inst of builderInstructions) {
    if (inst.instruction === 'WORKDIR') {
      builderWorkdir = posix.resolve(builderWorkdir, inst.args.trim());
      continue;
    }
    if (inst.instruction === 'RUN') {
      if (inst.args.includes('/app/node_modules') || hasRootNodeModulesSymlinkInBuilderRun(inst.args, builderWorkdir)) {
        throw new Error(
          'Server build RUN instruction must execute `cd server && npm run build` cleanly without /app/node_modules symlinks'
        );
      }
    }
  }

  const serverBuildIdx = builderInstructions.findIndex(
    (inst) => inst.instruction === 'RUN' && inst.args.replace(/\s+/g, ' ').trim() === 'cd server && npm run build'
  );
  if (serverBuildIdx === -1) {
    throw new Error('Missing RUN instruction for cd server && npm run build');
  }

  const webCopyIdx = builderInstructions.findIndex(
    (inst, idx) => idx > serverBuildIdx && inst.instruction === 'COPY' && inst.args.includes('web/ ./web/')
  );
  if (webCopyIdx === -1) {
    throw new Error('COPY web/ ./web/ must follow the server build instruction');
  }
  const webBuildIdx = builderInstructions.findIndex(
    (inst) => inst.instruction === 'RUN' && inst.args.includes('cd web && npm run build')
  );
  if (webBuildIdx === -1 || webBuildIdx <= webCopyIdx) {
    throw new Error('RUN cd web && npm run build must follow COPY web/ ./web/');
  }
}

export function findThirdPartyImportsInSource(source: string, fileLabel: string): string[] {
  const sourceFile = ts.createSourceFile(fileLabel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const offenders: string[] = [];

  const checkSpecifier = (spec: string) => {
    if (spec.startsWith('./') || spec.startsWith('../') || isBuiltin(spec)) return;
    offenders.push(`${fileLabel}: ${spec}`);
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      checkSpecifier(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      checkSpecifier(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
      && ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      checkSpecifier(node.moduleReference.expression.text);
    } else if (
      ts.isImportTypeNode(node)
      && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteralLike(node.argument.literal)
    ) {
      checkSpecifier(node.argument.literal.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const arg = node.arguments[0]!;
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynamicImport || isRequireCall) && ts.isStringLiteralLike(arg)) {
        checkSpecifier(arg.text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return offenders;
}

export function findSharedThirdPartyImports(sharedDir: string): string[] {
  // Root, server, and web tsconfigs include ../shared directly with separate node_modules
  // and no root /app/node_modules in server/Dockerfile. Keep shared/ strictly on node:* builtins
  // and ./ or ../ relative imports so neither server nor web Docker builds fail with TS2307.
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      const source = readFileSync(fullPath, 'utf8');
      offenders.push(...findThirdPartyImportsInSource(source, relative(sharedDir, fullPath)));
    }
  };
  walk(sharedDir);
  return offenders;
}

describe('server Dockerfile build boundary', () => {
  it('runs server build before COPY web and web build without /app/node_modules workarounds', () => {
    const dockerfile = readFileSync(join(process.cwd(), 'server', 'Dockerfile'), 'utf8');
    expect(() => verifyServerDockerfileBuildBoundary(dockerfile)).not.toThrow();
  });

  it('rejects counterexamples that reintroduce /app/node_modules symlinks (absolute or relative) or misorder server/web builds', () => {
    const dockerfile = readFileSync(join(process.cwd(), 'server', 'Dockerfile'), 'utf8');
    const symlinkError =
      'Server build RUN instruction must execute `cd server && npm run build` cleanly without /app/node_modules symlinks';

    const absoluteSymlinkWorkaround = dockerfile.replace(
      'RUN cd server && npm run build',
      'RUN ln -s /app/server/node_modules /app/node_modules && cd server && npm run build && rm /app/node_modules'
    );
    expect(() => verifyServerDockerfileBuildBoundary(absoluteSymlinkWorkaround)).toThrow(symlinkError);

    const relativeSymlinkSeparateRun = dockerfile.replace(
      'RUN cd server && npm run build',
      'RUN ln -s server/node_modules node_modules\nRUN cd server && npm run build'
    );
    expect(() => verifyServerDockerfileBuildBoundary(relativeSymlinkSeparateRun)).toThrow(symlinkError);

    const relativeDotSymlinkSeparateRun = dockerfile.replace(
      'RUN cd server && npm run build',
      'RUN ln -s ./server/node_modules ./node_modules\nRUN cd server && npm run build'
    );
    expect(() => verifyServerDockerfileBuildBoundary(relativeDotSymlinkSeparateRun)).toThrow(symlinkError);

    const webBeforeServer = dockerfile.replace(
      'RUN cd server && npm run build',
      'RUN cd web && npm run build\nRUN cd server && npm run build'
    );
    expect(() => verifyServerDockerfileBuildBoundary(webBeforeServer)).toThrow(
      'RUN cd web && npm run build must follow COPY web/ ./web/'
    );
  });

  it('enforces zero third-party npm package imports under shared/', () => {
    const sharedDir = join(process.cwd(), 'shared');
    expect(findSharedThirdPartyImports(sharedDir)).toEqual([]);
  });

  it('rejects counterexample TypeScript import forms in shared/ for third-party packages while allowing builtins and relative imports', () => {
    const source = [
      "import { z } from 'zod';",
      "import { z as zComment } from /* schema */ 'zod';",
      "import type { ZodType } from 'zod';",
      "export { z as reExportedZ } from 'zod';",
      "type InlineImportType = import('zod').ZodSchema;",
      "const dynWithSpace = () => import ('zod');",
      "import zReq = require('zod');",
      "import { parseDomPath } from './cloud-docs.js';",
      "import { sharedHelper } from '../shared/cloud-docs.js';",
      "import { createHash } from 'node:crypto';",
      "import crypto from 'crypto';",
      "export { zComment, type ZodType, type InlineImportType, dynWithSpace, zReq, parseDomPath, sharedHelper, createHash, crypto };",
    ].join('\n');
    expect(findThirdPartyImportsInSource(source, 'cloud-doc-ops-schema.ts')).toEqual([
      'cloud-doc-ops-schema.ts: zod',
      'cloud-doc-ops-schema.ts: zod',
      'cloud-doc-ops-schema.ts: zod',
      'cloud-doc-ops-schema.ts: zod',
      'cloud-doc-ops-schema.ts: zod',
      'cloud-doc-ops-schema.ts: zod',
      'cloud-doc-ops-schema.ts: zod',
    ]);
  });
});
