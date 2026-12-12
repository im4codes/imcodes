import { configDefaults, defineConfig } from 'vitest/config';
import { HARNESS_OWNED_PROBE_FIXTURES } from './vitest.config.js';

// Rust edge controlled-node integration & TS<->Rust interop suites; run in
// `edge-node-tests` / `build-edge-node.yml` where Rust + target toolchains and
// `dist-edge` binaries are prepared.
export default defineConfig({
  test: {
    name: 'integration',
    include: ['test/node/*.integration.test.ts'],
    exclude: [...configDefaults.exclude, HARNESS_OWNED_PROBE_FIXTURES],
    environment: 'node',
    globals: false,
    testTimeout: 30_000,
  },
});
