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

  it('prevents inline node-module-stub duplication and missing shared stub plugin in esbuild browser tests', () => {
    const files = collectTestFiles(testDir);
    const duplicateInline: string[] = [];
    const missingPluginInArray: string[] = [];

    for (const file of files) {
      const rel = relative(testDir, file).replace(/\\/g, '/');
      if (rel === 'helpers/esbuild-browser-stubs.ts' || rel === 'esbuild-browser-stubs-guard.test.ts') {
        continue;
      }
      const src = readFileSync(file, 'utf8');
      if (src.includes("'node-module-stub'") || src.includes('"node-module-stub"')) {
        duplicateInline.push(rel);
      }
      if (!/esbuild/.test(src) || !/\bplugins\s*:/.test(src)) continue;
      if (
        !src.includes('nodeBuiltinBrowserStubPlugin')
        && !src.includes('getNodeBuiltinBrowserStubSubprocessSource')
      ) {
        missingPluginInArray.push(rel);
      }
    }

    expect(duplicateInline).toEqual([]);
    expect(missingPluginInArray).toEqual([]);
  });
});
