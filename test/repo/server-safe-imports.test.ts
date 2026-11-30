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

describe('server Dockerfile build boundary', () => {
  it('symlinks server node_modules to root during server build and cleans up afterwards', () => {
    const dockerfile = readFileSync(join(process.cwd(), 'server', 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(
      /RUN ln -s \/app\/server\/node_modules \/app\/node_modules[\s\S]*cd server && npm run build[\s\S]*rm \/app\/node_modules/
    );
  });

  it('ensures third-party packages imported by shared/ are declared in server/package.json', () => {
    const serverPkg = JSON.parse(
      readFileSync(join(process.cwd(), 'server', 'package.json'), 'utf8')
    );
    const deps = new Set([
      ...Object.keys(serverPkg.dependencies || {}),
      ...Object.keys(serverPkg.devDependencies || {}),
    ]);
    const dir = join(process.cwd(), 'shared');
    const missing: string[] = [];
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
      const source = readFileSync(join(dir, file), 'utf8');
      for (const match of source.matchAll(
        /(?:import|export)\s+(?:type\s+)?(?:[\w*\s{},]*\s+from\s+)?['"]([^'"]+)['"]/g
      )) {
        const spec = match[1]!;
        if (spec.startsWith('.') || isBuiltin(spec)) continue;
        const pkg = spec.startsWith('@')
          ? spec.split('/').slice(0, 2).join('/')
          : spec.split('/')[0]!;
        if (!deps.has(pkg)) {
          missing.push(`${file}: ${spec} (package ${pkg} missing in server/package.json)`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
