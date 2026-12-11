import { defineConfig } from 'vitest/config';
import {
  createDaemonTestProject,
  DAEMON_POOL_OPTIONS,
  DAEMON_TEST_EXCLUDE,
  DAEMON_TEST_INCLUDE,
  MACOS_REMOTE_DESKTOP_SPEC_GLOB,
} from './vitest.config.js';

// Standing Vitest config for decomposing macOS CI into general daemon tests and
// heavy native-compiling macOS remote-desktop spec tests without changing the
// default root `vitest.config.ts` projects (npm test / coverage / root checks).
export default defineConfig({
  test: {
    poolOptions: DAEMON_POOL_OPTIONS,
    projects: [
      createDaemonTestProject({
        name: 'daemon-macos-core',
        include: DAEMON_TEST_INCLUDE,
        exclude: [...DAEMON_TEST_EXCLUDE, MACOS_REMOTE_DESKTOP_SPEC_GLOB],
      }),
      createDaemonTestProject({
        name: 'daemon-macos-remote-desktop',
        include: [MACOS_REMOTE_DESKTOP_SPEC_GLOB],
        exclude: DAEMON_TEST_EXCLUDE,
      }),
    ],
  },
});
