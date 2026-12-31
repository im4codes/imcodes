import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileSyncMock, execFileOffMainMock } = vi.hoisted(() => ({
  execFileSyncMock: vi.fn(() => {
    throw new Error('Unexpected sync execFileSync during async OpenCode transport resolution');
  }),
  execFileOffMainMock: vi.fn(async () => ({ stdout: 'false\n', stderr: '' })),
}));

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    execFileSync: (...args: unknown[]) => execFileSyncMock(...(args as [])),
  };
});

vi.mock('../../src/util/exec-helper.js', () => ({
  execFileOffMain: (...args: unknown[]) => execFileOffMainMock(...(args as [])),
}));

import { __resetOpenCodeElevationCacheForTests } from '../../src/agent/opencode-cli-path.js';
import {
  resolveOpenCodeCliLaunchPlanAsync,
  resolveOpenCodeTransport,
} from '../../src/agent/providers/opencode-cli.js';

describe('OpenCode async transport & launch plan elevation safety', () => {
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;

  beforeEach(() => {
    vi.clearAllMocks();
    __resetOpenCodeElevationCacheForTests();
    Object.defineProperty(process, 'platform', {
      configurable: true,
      enumerable: true,
      value: 'win32',
    });
  });

  afterEach(() => {
    __resetOpenCodeElevationCacheForTests();
    Object.defineProperty(process, 'platform', originalPlatformDescriptor);
  });

  it('never invokes execFileSync when resolveOpenCodeTransport runs cli_search on Windows without explicit isElevated', async () => {
    await expect(
      resolveOpenCodeTransport({
        hookOverridden: false,
        platform: 'win32',
        env: {
          IMCODES_OPENCODE_TRANSPORT: 'v2-cli',
          PATH: 'C:\\nonexistent-opencode-dir',
          SystemRoot: 'C:\\Windows',
        },
        homeDir: 'C:\\Users\\k',
      }),
    ).rejects.toThrow(/no opencode CLI executable was found/i);

    expect(execFileSyncMock).not.toHaveBeenCalled();
    expect(execFileOffMainMock).toHaveBeenCalledTimes(1);
    const [exe] = execFileOffMainMock.mock.calls[0] as unknown as [string];
    expect(exe.toLowerCase()).toContain('powershell.exe');
  });

  it('honors explicit isElevated without invoking either sync or async privilege probes', async () => {
    const plan = await resolveOpenCodeCliLaunchPlanAsync({
      platform: 'win32',
      env: {
        PATH: 'C:\\nonexistent-opencode-dir',
        SystemRoot: 'C:\\Windows',
      },
      homeDir: 'C:\\Users\\k',
      isElevated: true,
    });
    expect(plan).toBeNull();
    expect(execFileSyncMock).not.toHaveBeenCalled();
    expect(execFileOffMainMock).not.toHaveBeenCalled();
  });
});
