import type { Plugin } from 'esbuild';

export const NODE_MODULE_BROWSER_STUB_SOURCE = 'export const createRequire = () => () => ({});';

/**
 * Stub `node:module` referenced inside dead `ENVIRONMENT_IS_NODE` branches
 * (such as `libopus-wasm`'s dynamic `import("node:module")`) when bundling
 * `web/src` modules with esbuild for browser tests.
 */
export function nodeBuiltinBrowserStubPlugin(): Plugin {
  return {
    name: 'node-builtin-browser-stub',
    setup(build) {
      build.onResolve({ filter: /^node:module$/ }, () => ({
        path: 'node-module-stub',
        namespace: 'node-builtin-browser-stub',
      }));
      build.onLoad({ filter: /^node-module-stub$/, namespace: 'node-builtin-browser-stub' }, () => ({
        contents: NODE_MODULE_BROWSER_STUB_SOURCE,
        loader: 'js',
      }));
    },
  };
}

/**
 * Plain-JS plugin expression returning the same `node:module` browser stub for
 * tests that execute esbuild inside a clean Node subprocess (`node -e`).
 */
export function getNodeBuiltinBrowserStubSubprocessSource(): string {
  return `({
    name: 'node-builtin-browser-stub',
    setup(build) {
      build.onResolve({ filter: /^node:module$/ }, () => ({
        path: 'node-module-stub',
        namespace: 'node-builtin-browser-stub',
      }));
      build.onLoad({ filter: /^node-module-stub$/, namespace: 'node-builtin-browser-stub' }, () => ({
        contents: ${JSON.stringify(NODE_MODULE_BROWSER_STUB_SOURCE)},
        loader: 'js',
      }));
    },
  })`;
}
