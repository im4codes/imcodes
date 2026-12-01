import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, relative } from 'node:path';

// src/repo is compiled into the server image (server/Dockerfile COPYs only
// src/repo). An import of daemon code from here (e.g. src/util/exec-helper,
// which pulls in the Windows lock and watchdog .mjs) breaks the server build and
// its module-load check. Keep src/repo on node builtins and its own files.
describe('src/repo stays server-safe', () => {
  it('imports only node builtins and sibling files', () => {
    const dir = join(process.cwd(), 'src', 'repo');
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
      const source = readFileSync(join(dir, file), 'utf8');
      for (const match of source.matchAll(/from\s+'([^']+)'/g)) {
        const spec = match[1]!;
        if (spec.startsWith('node:') || spec.startsWith('./')) continue;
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

export function verifyServerDockerfileBuildBoundary(dockerfileText: string): void {
  const instructions = parseDockerfileInstructions(dockerfileText);
  const serverBuildIdx = instructions.findIndex(
    (inst) => inst.instruction === 'RUN' && inst.args.includes('cd server && npm run build')
  );
  if (serverBuildIdx === -1) {
    throw new Error('Missing RUN instruction for cd server && npm run build');
  }
  const serverBuildInst = instructions[serverBuildIdx]!;
  const normalizedArgs = serverBuildInst.args.replace(/\s+/g, ' ').trim();
  if (dockerfileText.includes('/app/node_modules') || normalizedArgs !== 'cd server && npm run build') {
    throw new Error(
      'Server build RUN instruction must execute `cd server && npm run build` cleanly without /app/node_modules symlinks'
    );
  }

  const webCopyIdx = instructions.findIndex(
    (inst, idx) => idx > serverBuildIdx && inst.instruction === 'COPY' && inst.args.includes('web/ ./web/')
  );
  if (webCopyIdx === -1) {
    throw new Error('COPY web/ ./web/ must follow the server build instruction');
  }
  const webBuildIdx = instructions.findIndex(
    (inst) => inst.instruction === 'RUN' && inst.args.includes('cd web && npm run build')
  );
  if (webBuildIdx === -1 || webBuildIdx <= webCopyIdx) {
    throw new Error('RUN cd web && npm run build must follow COPY web/ ./web/');
  }
}

export function findThirdPartyImportsInSource(source: string, fileLabel: string): string[] {
  const offenders: string[] = [];
  for (const match of source.matchAll(
    /(?:import|export)\s+(?:type\s+)?(?:[\w*\s{},]*\s+from\s+)?['"]([^'"]+)['"]/g
  )) {
    const spec = match[1]!;
    if (spec.startsWith('.') || isBuiltin(spec)) continue;
    offenders.push(`${fileLabel}: ${spec}`);
  }
  for (const match of source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const spec = match[1]!;
    if (spec.startsWith('.') || isBuiltin(spec)) continue;
    offenders.push(`${fileLabel}: ${spec}`);
  }
  return offenders;
}

export function findSharedThirdPartyImports(sharedDir: string): string[] {
  // Root, server, and web tsconfigs include ../shared directly with separate node_modules
  // and no root /app/node_modules in server/Dockerfile. Keep shared/ strictly on node:* builtins
  // and relative imports so neither server nor web Docker builds fail with TS2307.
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

  it('rejects counterexamples that reintroduce /app/node_modules symlinks or misorder server/web builds', () => {
    const dockerfile = readFileSync(join(process.cwd(), 'server', 'Dockerfile'), 'utf8');
    const expectedError =
      'Server build RUN instruction must execute `cd server && npm run build` cleanly without /app/node_modules symlinks';

    const symlinkWorkaround = dockerfile.replace(
      'RUN cd server && npm run build',
      'RUN ln -s /app/server/node_modules /app/node_modules && cd server && npm run build && rm /app/node_modules'
    );
    expect(() => verifyServerDockerfileBuildBoundary(symlinkWorkaround)).toThrow(expectedError);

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

  it('rejects counterexample source in shared/ that imports a third-party package like zod', () => {
    const source = [
      "import { z } from 'zod';",
      "import { parseDomPath } from './cloud-docs.js';",
      "import { createHash } from 'node:crypto';",
      "import crypto from 'crypto';",
      "export const schema = z.string();",
      "export { parseDomPath, createHash, crypto };",
    ].join('\n');
    expect(findThirdPartyImportsInSource(source, 'cloud-doc-ops-schema.ts')).toEqual([
      'cloud-doc-ops-schema.ts: zod',
    ]);
  });
});
