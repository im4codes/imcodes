import { afterEach, describe, expect, it, vi } from 'vitest';

const originalPlatform = process.platform;

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  vi.doUnmock('node:child_process');
  vi.resetModules();
});

describe('killProcessTree (win32 taskkill windowsHide)', () => {
  it('invokes taskkill with /T /F and windowsHide: true on win32', async () => {
    const execFileMock = vi.fn(
      (
        _file: string,
        _args: string[],
        _options: Record<string, unknown>,
        callback: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        callback(null, '', '');
      },
    );

    vi.resetModules();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:child_process')>();
      return { ...actual, execFile: execFileMock };
    });

    const { killProcessTree } = await import('../../src/util/kill-process-tree.js');
    await killProcessTree(4242, { gracefulMs: 100 });

    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args, opts] = execFileMock.mock.calls[0]!;
    expect(file).toBe('taskkill');
    expect(args).toEqual(['/pid', '4242', '/T', '/F']);
    expect(opts).toMatchObject({ timeout: 5_000, windowsHide: true });
  });
});
