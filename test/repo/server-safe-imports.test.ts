import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join } from 'node:path';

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
  const lnIdx = serverBuildInst.args.indexOf('ln -s /app/server/node_modules /app/node_modules');
  const buildIdx = serverBuildInst.args.indexOf('cd server && npm run build');
  const rmIdx = serverBuildInst.args.search(/rm\s+(-f\s+)?\/app\/node_modules/);

  if (lnIdx === -1) {
    throw new Error('Server build RUN instruction must create /app/node_modules symlink');
  }
  if (rmIdx === -1) {
    throw new Error('Server build RUN instruction must remove /app/node_modules symlink in the same RUN');
  }
  if (!(lnIdx < buildIdx && buildIdx < rmIdx)) {
    throw new Error('Server build RUN instruction must execute ln -s, build, and rm in sequential order');
  }

  const webCopyIdx = instructions.findIndex(
    (inst, idx) => idx > serverBuildIdx && inst.instruction === 'COPY' && inst.args.includes('web/ ./web/')
  );
  if (webCopyIdx === -1) {
    throw new Error('COPY web/ ./web/ must follow the server build instruction');
  }
  const webBuildIdx = instructions.findIndex(
    (inst, idx) => idx > webCopyIdx && inst.instruction === 'RUN' && inst.args.includes('cd web && npm run build')
  );
  if (webBuildIdx === -1) {
    throw new Error('RUN cd web && npm run build must follow COPY web/ ./web/');
  }
}

export function findMissingSharedExternalDependencies(
  serverPkg: { dependencies?: Record<string, string> },
  sharedDir: string
): string[] {
  // Runtime installation in Dockerfile stage 2 uses `npm ci --omit=dev`, so any
  // non-builtin third-party dependency imported in shared/ must be in serverPkg.dependencies.
  const deps = new Set(Object.keys(serverPkg.dependencies || {}));
  const missing: string[] = [];
  for (const file of readdirSync(sharedDir).filter((name) => name.endsWith('.ts'))) {
    const source = readFileSync(join(sharedDir, file), 'utf8');
    for (const match of source.matchAll(
      /(?:import|export)\s+(?:type\s+)?(?:[\w*\s{},]*\s+from\s+)?['"]([^'"]+)['"]/g
    )) {
      const spec = match[1]!;
      if (spec.startsWith('.') || isBuiltin(spec)) continue;
      const pkg = spec.startsWith('@')
        ? spec.split('/').slice(0, 2).join('/')
        : spec.split('/')[0]!;
      if (!deps.has(pkg)) {
        missing.push(`${file}: ${spec} (package ${pkg} missing in server/package.json dependencies)`);
      }
    }
  }
  return missing;
}

describe('server Dockerfile build boundary', () => {
  it('symlinks server node_modules to root during server build and cleans up in the same RUN before web build', () => {
    const dockerfile = readFileSync(join(process.cwd(), 'server', 'Dockerfile'), 'utf8');
    expect(() => verifyServerDockerfileBuildBoundary(dockerfile)).not.toThrow();
  });

  it('rejects counterexamples where symlink cleanup is split into separate RUN or moved after web build', () => {
    const dockerfile = readFileSync(join(process.cwd(), 'server', 'Dockerfile'), 'utf8');
    // Counterexample 1: cleanup split into separate RUN after web build
    const splitLateCleanup = dockerfile.replace(
      /RUN ln -s [^\n]+\n && cd server[^\n]+\n && rm [^\n]+/,
      'RUN ln -s /app/server/node_modules /app/node_modules && cd server && npm run build\nRUN cd web && npm run build\nRUN rm /app/node_modules'
    );
    expect(() => verifyServerDockerfileBuildBoundary(splitLateCleanup)).toThrow(
      'Server build RUN instruction must remove /app/node_modules symlink in the same RUN'
    );

    // Counterexample 2: cleanup omitted entirely
    const omittedCleanup = dockerfile.replace(
      /RUN ln -s [^\n]+\n && cd server[^\n]+\n && rm [^\n]+/,
      'RUN ln -s /app/server/node_modules /app/node_modules && cd server && npm run build'
    );
    expect(() => verifyServerDockerfileBuildBoundary(omittedCleanup)).toThrow(
      'Server build RUN instruction must remove /app/node_modules symlink in the same RUN'
    );
  });

  it('ensures third-party packages imported by shared/ are declared in server/package.json runtime dependencies', () => {
    const serverPkg = JSON.parse(
      readFileSync(join(process.cwd(), 'server', 'package.json'), 'utf8')
    );
    const sharedDir = join(process.cwd(), 'shared');
    const missing = findMissingSharedExternalDependencies(serverPkg, sharedDir);
    expect(missing).toEqual([]);
  });

  it('rejects counterexample where shared dependency is only in devDependencies', () => {
    const serverPkg = JSON.parse(
      readFileSync(join(process.cwd(), 'server', 'package.json'), 'utf8')
    );
    const devDepsOnlyPkg = {
      ...serverPkg,
      dependencies: { ...serverPkg.dependencies },
      devDependencies: { ...serverPkg.devDependencies, zod: serverPkg.dependencies?.zod },
    };
    delete devDepsOnlyPkg.dependencies.zod;

    const sharedDir = join(process.cwd(), 'shared');
    const missing = findMissingSharedExternalDependencies(devDepsOnlyPkg, sharedDir);
    expect(missing).toEqual(
      expect.arrayContaining([
        expect.stringContaining('cloud-doc-ops-schema.ts: zod (package zod missing in server/package.json dependencies)'),
      ])
    );
  });
});
