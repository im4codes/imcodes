import { defineConfig } from 'vitest/config';
import { WEB_FAKE_TIMERS } from './vitest.fake-timers.js';
import { resolveEnterpriseWebEntry } from './enterprise-alias.js';
import path from 'path';

export default defineConfig({
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, '../shared'),
      '@enterprise': resolveEnterpriseWebEntry(__dirname),
    },
  },
  esbuild: { jsx: 'automatic', jsxImportSource: 'preact', jsxDev: false },
  test: {
    name: 'web-unit',
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
    exclude: ['**/node_modules/**', 'test/components/**'],
    environment: 'jsdom',
    fakeTimers: { ...WEB_FAKE_TIMERS },
    globals: false,
    setupFiles: ['./test/setup-jsdom-storage.ts'],
    poolOptions: { forks: { execArgv: ['--max-old-space-size=6144'] } },
  },
});
