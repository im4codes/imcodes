/**
 * @vitest-environment node
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  NODE_MODULE_BROWSER_STUB_SOURCE,
  getNodeBuiltinBrowserStubSubprocessSource,
  nodeBuiltinBrowserStubPlugin,
} from './helpers/esbuild-browser-stubs.js';

const testDir = resolve(fileURLToPath(new URL('.', import.meta.url)));

function collectTestFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTestFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

interface EsbuildCallSite {
  kind: 'build' | 'buildSync';
  line: number;
  hasStub: boolean;
}

function findEsbuildCallSites(src: string): EsbuildCallSite[] {
  const calls: EsbuildCallSite[] = [];
  const re = /\b(?:esbuild\.)?(build|buildSync)\s*\(\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(src)) !== null) {
    let i = match.index + match[0].length - 1;
    let depth = 0;
    let inStr: string | null = null;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        if (ch === '\\') { i++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') {
        while (i < src.length && src[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    const line = src.slice(0, match.index).split('\n').length;
    const body = src.slice(match.index, i + 1);
    const hasStub = body.includes('nodeBuiltinBrowserStubPlugin')
      || body.includes('getNodeBuiltinBrowserStubSubprocessSource');
    calls.push({ kind: match[1] as 'build' | 'buildSync', line, hasStub });
  }
  return calls;
}

function findEsbuildStubViolations(rel: string, src: string): {
  duplicateInline: boolean;
  missingCalls: EsbuildCallSite[];
} {
  const duplicateInline = src.includes("'node-module-stub'") || src.includes('"node-module-stub"');
  if (!/esbuild/.test(src)) return { duplicateInline, missingCalls: [] };
  const missingCalls = findEsbuildCallSites(src).filter((call) => !call.hasStub);
  return { duplicateInline, missingCalls };
}

describe('esbuild browser stub helper & guard', () => {
  it('exports the shared node:module stub plugin and matching subprocess snippet', () => {
    const plugin = nodeBuiltinBrowserStubPlugin();
    expect(plugin.name).toBe('node-builtin-browser-stub');

    const resolveHandlers: Array<{ filter: RegExp; cb: (args: { path: string }) => unknown }> = [];
    const loadHandlers: Array<{ filter: RegExp; cb: (args: { path: string }) => unknown }> = [];
    plugin.setup({
      onResolve: (opts, cb) => { resolveHandlers.push({ filter: opts.filter, cb }); },
      onLoad: (opts, cb) => { loadHandlers.push({ filter: opts.filter, cb }); },
    } as never);
    expect(resolveHandlers[0]?.filter.test('node:module')).toBe(true);
    expect(resolveHandlers[0]?.filter.test('react')).toBe(false);
    expect(resolveHandlers[0]?.cb({ path: 'node:module' })).toEqual({
      path: 'node-module-stub',
      namespace: 'node-builtin-browser-stub',
    });
    expect(loadHandlers[0]?.cb({ path: 'node-module-stub' })).toEqual({
      contents: NODE_MODULE_BROWSER_STUB_SOURCE,
      loader: 'js',
    });

    const snippet = getNodeBuiltinBrowserStubSubprocessSource();
    const evalPlugin = (0, eval)(snippet) as ReturnType<typeof nodeBuiltinBrowserStubPlugin>;
    expect(evalPlugin.name).toBe('node-builtin-browser-stub');
  });

  it('flags missing plugins, unstubbed secondary calls in multi-build files, buildSync, and inline duplicates', () => {
    expect(findEsbuildStubViolations('sample.browser.test.ts', `
      const { build } = require('esbuild');
      await build({ bundle: true, platform: 'browser' });
    `).missingCalls).toHaveLength(1);

    expect(findEsbuildStubViolations('multi.browser.test.ts', `
      const { build } = require('esbuild');
      await build({ bundle: true, plugins: [nodeBuiltinBrowserStubPlugin()] });
      await build({ bundle: true, platform: 'browser' });
    `).missingCalls).toEqual([{ kind: 'build', line: 4, hasStub: false }]);

    expect(findEsbuildStubViolations('sync.browser.test.ts', `
      const { buildSync } = require('esbuild');
      buildSync({ bundle: true, platform: 'browser' });
    `).missingCalls).toEqual([{ kind: 'buildSync', line: 3, hasStub: false }]);

    expect(findEsbuildStubViolations('dup.browser.test.ts', `
      const { build } = require('esbuild');
      const p = { path: 'node-module-stub' };
      await build({ bundle: true, plugins: [nodeBuiltinBrowserStubPlugin()] });
    `).duplicateInline).toBe(true);
  });

  it('enforces the shared stub plugin on every esbuild build/buildSync call site across web/test', () => {
    const files = collectTestFiles(testDir);
    const duplicateInline: string[] = [];
    const missingCallSites: string[] = [];

    for (const file of files) {
      const rel = relative(testDir, file).replace(/\\/g, '/');
      if (rel === 'helpers/esbuild-browser-stubs.ts' || rel === 'esbuild-browser-stubs-guard.test.ts') {
        continue;
      }
      const src = readFileSync(file, 'utf8');
      const result = findEsbuildStubViolations(rel, src);
      if (result.duplicateInline) duplicateInline.push(rel);
      for (const call of result.missingCalls) {
        missingCallSites.push(`${rel}:${call.line} (${call.kind})`);
      }
    }

    expect(duplicateInline).toEqual([]);
    expect(missingCallSites).toEqual([]);
  });
});
