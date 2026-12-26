import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_TRANSFER_PATH_MAX_BYTES } from '../../shared/transport/file-transfer.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { SESSION_RESOURCE_OWNER_ENV } from '../../shared/session-resource-lifecycle.js';
import { createProgram } from '../../src/cli.js';
import { runMachineFileCli, type MachineFileCliDeps } from '../../src/cli/machine-file.js';
import * as cloudDocsDeps from '../../src/daemon/cloud-docs-mcp-deps.js';
import type { DaemonMachineToolDepsOverrides } from '../../src/daemon/machine-mcp-deps.js';
import type { MachineToolDeps } from '../../src/daemon/memory-mcp-tools.js';

function makeFakeDeps(
  overrides: Partial<MachineToolDeps> = {},
  cliOverrides: Partial<MachineFileCliDeps> = {},
): {
  deps: MachineFileCliDeps;
  capturedOverrides: DaemonMachineToolDepsOverrides[];
  sendFileToMachine: ReturnType<typeof vi.fn>;
  fetchFileFromMachine: ReturnType<typeof vi.fn>;
} {
  const capturedOverrides: DaemonMachineToolDepsOverrides[] = [];
  const sendFileToMachine = vi.fn<NonNullable<MachineToolDeps['sendFileToMachine']>>().mockResolvedValue({
    ok: true,
    remotePath: '/remote/downloads/a.txt',
    size: 42,
    transport: 'direct',
    attachmentId: 'att-123',
  });
  const fetchFileFromMachine = vi.fn<NonNullable<MachineToolDeps['fetchFileFromMachine']>>().mockResolvedValue({
    ok: true,
    destinationPath: '/tmp/out.txt',
    size: 99,
    transport: 'relay',
    attachmentId: 'att-456',
  });
  const deps: MachineFileCliDeps = {
    loadCredential: vi.fn(async () => ({
      serverUrl: 'https://im.example',
      serverId: 'srv-local',
      token: 'tok-local',
    })),
    createMachineDeps: vi.fn((o: DaemonMachineToolDepsOverrides) => {
      capturedOverrides.push(o);
      return {
        listMachines: vi.fn(async () => []),
        execRemote: vi.fn(),
        sendFileToMachine: overrides.sendFileToMachine ?? sendFileToMachine,
        fetchFileFromMachine: overrides.fetchFileFromMachine ?? fetchFileFromMachine,
      } as unknown as MachineToolDeps;
    }),
    env: {},
    ...cliOverrides,
  };
  return { deps, capturedOverrides, sendFileToMachine, fetchFileFromMachine };
}

describe('imcodes file CLI', () => {
  it('prints usage with exitCode 0 for --help / -h', async () => {
    const res1 = await runMachineFileCli(['--help']);
    expect(res1.exitCode).toBe(0);
    expect(res1.stdout).toContain('imcodes file send <machine> <sourcePath>');
    expect(res1.stdout).toContain('imcodes file fetch <machine> <remotePath> <destinationPath>');
    expect(res1.stderr).toBe('');

    const res2 = await runMachineFileCli(['send', '-h']);
    expect(res2.exitCode).toBe(0);
    expect(res2.stdout).toContain('--overwrite');
  });

  it('fails closed on missing or unknown subcommand', async () => {
    const missing = await runMachineFileCli([]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain('Missing subcommand');

    const unknown = await runMachineFileCli(['delete', '4668926325', '/tmp/a']);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain('Unknown file subcommand "delete"');

    const unknownJson = await runMachineFileCli(['delete', '--json']);
    expect(unknownJson.exitCode).toBe(1);
    expect(unknownJson.stderr).toBe('');
    expect(JSON.parse(unknownJson.stdout)).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
    });
  });

  it('supports imcodes file send in human and --json mode', async () => {
    const { deps, sendFileToMachine } = makeFakeDeps();
    const human = await runMachineFileCli(['send', '4668926325', '/tmp/a.txt'], deps);
    expect(human.exitCode).toBe(0);
    expect(human.stderr).toBe('');
    expect(human.stdout).toContain('/remote/downloads/a.txt');
    expect(human.stdout).toContain('42');
    expect(human.stdout).toContain('direct');
    expect(human.stdout).toContain('att-123');
    expect(sendFileToMachine).toHaveBeenCalledWith({ machine: '4668926325', sourcePath: '/tmp/a.txt' });

    const json = await runMachineFileCli(['send', '4668926325', '/tmp/a.txt', '--json'], deps);
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe('');
    expect(JSON.parse(json.stdout)).toEqual({
      ok: true,
      machine: '4668926325',
      remotePath: '/remote/downloads/a.txt',
      size: 42,
      transport: 'direct',
      attachmentId: 'att-123',
    });
  });

  it.each([
    [MCP_ERROR_REASONS.EXEC_DISABLED, 'machine control is disabled for "4668926325"'],
    [MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'shared_host_daemon_authority_required'],
    [MCP_ERROR_REASONS.EXEC_OFFLINE, 'machine is offline'],
    [MCP_ERROR_REASONS.VALIDATION_FAILED, 'source file is unavailable'],
  ] as const)('surfaces send failure reason=%s cleanly with exitCode 1', async (reason, error) => {
    const { deps } = makeFakeDeps({
      sendFileToMachine: vi.fn().mockResolvedValue({ ok: false, reason, error }),
    });
    const human = await runMachineFileCli(['send', '4668926325', '/tmp/a.txt'], deps);
    expect(human.exitCode).toBe(1);
    expect(human.stdout).toBe('');
    expect(human.stderr).toContain(error);

    const json = await runMachineFileCli(['send', '4668926325', '/tmp/a.txt', '--json'], deps);
    expect(json.exitCode).toBe(1);
    expect(json.stderr).toBe('');
    expect(JSON.parse(json.stdout)).toEqual({ ok: false, reason, error });
  });

  it('supports imcodes file fetch with default overwrite=false and explicit --overwrite', async () => {
    const { deps, fetchFileFromMachine } = makeFakeDeps();
    const res1 = await runMachineFileCli(['fetch', '4668926325', '/remote/a.txt', '/tmp/out.txt'], deps);
    expect(res1.exitCode).toBe(0);
    expect(res1.stdout).toContain('/tmp/out.txt');
    expect(res1.stdout).toContain('99');
    expect(res1.stdout).toContain('relay');
    expect(res1.stdout).toContain('att-456');
    expect(fetchFileFromMachine).toHaveBeenCalledWith({
      machine: '4668926325',
      sourcePath: '/remote/a.txt',
      destinationPath: '/tmp/out.txt',
      overwrite: false,
    });

    const res2 = await runMachineFileCli(
      ['fetch', '4668926325', '/remote/a.txt', '/tmp/out.txt', '--overwrite', '--json'],
      deps,
    );
    expect(res2.exitCode).toBe(0);
    expect(JSON.parse(res2.stdout)).toEqual({
      ok: true,
      machine: '4668926325',
      destinationPath: '/tmp/out.txt',
      size: 99,
      transport: 'relay',
      attachmentId: 'att-456',
    });
    expect(fetchFileFromMachine).toHaveBeenLastCalledWith({
      machine: '4668926325',
      sourcePath: '/remote/a.txt',
      destinationPath: '/tmp/out.txt',
      overwrite: true,
    });
  });

  it('surfaces fetch destination-exists error cleanly without overwriting', async () => {
    const { deps } = makeFakeDeps({
      fetchFileFromMachine: vi.fn().mockResolvedValue({
        ok: false,
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
        error: 'destination already exists',
      }),
    });
    const res = await runMachineFileCli(['fetch', '4668926325', '/remote/a.txt', '/tmp/out.txt', '--json'], deps);
    expect(res.exitCode).toBe(1);
    expect(JSON.parse(res.stdout)).toEqual({
      ok: false,
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      error: 'destination already exists',
    });
  });

  it('fails closed on missing args, extra args, unknown flags, empty or oversized paths before calling deps', async () => {
    const createMachineDeps = vi.fn();
    const cases: string[][] = [
      ['send', '4668926325'],
      ['send', '4668926325', '/tmp/a.txt', 'extra'],
      ['send', '   ', '/tmp/a.txt'],
      ['send', '4668926325', '   '],
      ['send', '4668926325', `/tmp/${'a'.repeat(FILE_TRANSFER_PATH_MAX_BYTES)}`],
      ['send', '4668926325', '/tmp/a.txt', '--overwrite'],
      ['send', '4668926325', '/tmp/a.txt', '--unknown-flag'],
      ['send', '4668926325', '/tmp/a.txt', '--home'],
      ['send', '4668926325', '/tmp/a.txt', '--home='],
      ['fetch', '4668926325', '/remote/a.txt'],
      ['fetch', '4668926325', '/remote/a.txt', '/tmp/out.txt', 'extra'],
      ['fetch', '4668926325', `/remote/${'r'.repeat(FILE_TRANSFER_PATH_MAX_BYTES)}`, '/tmp/out.txt'],
      ['fetch', '4668926325', '/remote/a.txt', `/tmp/${'d'.repeat(FILE_TRANSFER_PATH_MAX_BYTES)}`],
      ['fetch', '4668926325', '/remote/a.txt', '  '],
    ];

    for (const argv of cases) {
      const res = await runMachineFileCli(argv, { createMachineDeps, env: {} });
      expect(res.exitCode, `argv=${JSON.stringify(argv)}`).toBe(1);
      expect(res.stderr.length, `argv=${JSON.stringify(argv)}`).toBeGreaterThan(0);
    }
    expect(createMachineDeps).not.toHaveBeenCalled();
  });

  it('preserves leading and trailing whitespace in send, fetch, and --home paths and enforces raw byte length', async () => {
    const loadCredential = vi.fn(async () => ({
      serverUrl: 'https://im.example',
      serverId: 'srv-scoped',
      token: 'tok-scoped',
    }));
    const { deps, capturedOverrides, sendFileToMachine, fetchFileFromMachine } = makeFakeDeps({}, { loadCredential });

    const spacedSrc = '/tmp/report name ';
    const sendRes = await runMachineFileCli(
      ['send', '4668926325', spacedSrc, '--home', '/scoped/home ', '--json'],
      deps,
    );
    expect(sendRes.exitCode).toBe(0);
    expect(sendFileToMachine).toHaveBeenCalledWith({
      machine: '4668926325',
      sourcePath: spacedSrc,
    });
    await capturedOverrides[0]!.loadCredential!();
    expect(loadCredential).toHaveBeenLastCalledWith('/scoped/home ');

    const spacedRemote = '/remote/dir/file ';
    const spacedDest = '/tmp/ out.txt ';
    const fetchRes = await runMachineFileCli(
      ['fetch', '4668926325', spacedRemote, spacedDest, '--overwrite', '--home=/scoped/eq ', '--json'],
      deps,
    );
    expect(fetchRes.exitCode).toBe(0);
    expect(fetchFileFromMachine).toHaveBeenCalledWith({
      machine: '4668926325',
      sourcePath: spacedRemote,
      destinationPath: spacedDest,
      overwrite: true,
    });
    await capturedOverrides[1]!.loadCredential!();
    expect(loadCredential).toHaveBeenLastCalledWith('/scoped/eq ');

    // Trimmed length equals FILE_TRANSFER_PATH_MAX_BYTES, but raw length exceeds it by 2 spaces.
    const rawOversized = `/tmp/${'a'.repeat(FILE_TRANSFER_PATH_MAX_BYTES - 5)}  `;
    expect(Buffer.byteLength(rawOversized.trim(), 'utf8')).toBe(FILE_TRANSFER_PATH_MAX_BYTES);
    expect(Buffer.byteLength(rawOversized, 'utf8')).toBe(FILE_TRANSFER_PATH_MAX_BYTES + 2);
    const createMachineDeps = vi.fn();
    for (const argv of [
      ['send', '4668926325', rawOversized],
      ['fetch', '4668926325', rawOversized, '/tmp/out.txt'],
      ['fetch', '4668926325', '/remote/a.txt', rawOversized],
    ]) {
      const res = await runMachineFileCli(argv, { createMachineDeps, env: {} });
      expect(res.exitCode, `argv=${JSON.stringify(argv)}`).toBe(1);
      expect(res.stderr).toContain('exceeds maximum length');
    }
    expect(createMachineDeps).not.toHaveBeenCalled();
  });

  it('default credential loader reads the exact --home and IMCODES_HOME directory with trailing spaces', async () => {
    const root = mkdtempSync(join(tmpdir(), 'imcodes-file-home-'));
    const dirBase = join(root, 'home');
    const dirSpaced = `${dirBase} `;
    mkdirSync(dirBase);
    mkdirSync(dirSpaced);
    writeFileSync(
      join(dirBase, 'server.json'),
      JSON.stringify({ serverId: 'srv-base', token: 'tok-base', workerUrl: 'https://base.example' }),
      'utf8',
    );
    writeFileSync(
      join(dirSpaced, 'server.json'),
      JSON.stringify({ serverId: 'srv-spaced', token: 'tok-spaced', workerUrl: 'https://spaced.example' }),
      'utf8',
    );

    try {
      const seenCreds: Array<{ serverId: string; token: string; serverUrl: string } | null> = [];
      const createMachineDeps = vi.fn((overrides: DaemonMachineToolDepsOverrides) => ({
        listMachines: vi.fn(async () => []),
        execRemote: vi.fn(),
        sendFileToMachine: vi.fn(async () => {
          seenCreds.push(await overrides.loadCredential!());
          return {
            ok: true as const,
            remotePath: '/remote/a.txt',
            size: 1,
            transport: 'direct' as const,
            attachmentId: 'att-space',
          };
        }),
      }) as unknown as MachineToolDeps);

      const resFlag = await runMachineFileCli(
        ['send', '4668926325', '/tmp/a.txt', '--home', dirSpaced, '--json'],
        { createMachineDeps, env: {} },
      );
      expect(resFlag.exitCode).toBe(0);
      expect(seenCreds[0]).toEqual({
        serverId: 'srv-spaced',
        token: 'tok-spaced',
        serverUrl: 'https://spaced.example',
      });

      const resEnv = await runMachineFileCli(
        ['send', '4668926325', '/tmp/a.txt', '--json'],
        { createMachineDeps, env: { IMCODES_HOME: dirSpaced } },
      );
      expect(resEnv.exitCode).toBe(0);
      expect(seenCreds[1]).toEqual({
        serverId: 'srv-spaced',
        token: 'tok-spaced',
        serverUrl: 'https://spaced.example',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes --home to credential loader and fails closed if response omits transport or path', async () => {
    const loadCredential = vi.fn(async () => ({
      serverUrl: 'https://im.example',
      serverId: 'srv-scoped',
      token: 'tok-scoped',
    }));
    const { deps, capturedOverrides } = makeFakeDeps(
      {
        sendFileToMachine: vi.fn().mockResolvedValue({
          ok: true,
          size: 10,
          attachmentId: 'att-x',
          transport: 'direct',
        }),
      },
      { loadCredential },
    );
    const res = await runMachineFileCli(['send', '4668926325', '/tmp/a.txt', '--home', '/scoped/home', '--json'], deps);
    await capturedOverrides[0]!.loadCredential!();
    expect(loadCredential).toHaveBeenCalledWith('/scoped/home');
    expect(res.exitCode).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
    });
  });

  it('fails closed inside a managed session context even when --home is passed (send & fetch)', async () => {
    const listMachines = vi.fn();
    const sendFile = vi.fn();
    const fetchFile = vi.fn();
    const env: NodeJS.ProcessEnv = {
      IMCODES_SESSION: 'deck_test_brain',
      [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: 'inst-only-no-epoch',
    };
    const deps: MachineFileCliDeps = {
      env,
      loadCredential: vi.fn(async () => ({
        serverUrl: 'https://im.example',
        serverId: 'srv-scoped',
        token: 'tok-scoped',
      })),
      createMachineDeps: (overrides) => ({
        listMachines: async () => {
          await overrides.loadSharedMachineAuthority?.();
          return listMachines();
        },
        execRemote: vi.fn(),
        sendFileToMachine: async (input) => {
          await overrides.loadSharedMachineAuthority?.();
          return sendFile(input);
        },
        fetchFileFromMachine: async (input) => {
          await overrides.loadSharedMachineAuthority?.();
          return fetchFile(input);
        },
      } as unknown as MachineToolDeps),
    };

    const sendRes = await runMachineFileCli(['send', '4668926325', '/tmp/a.txt', '--home', '/scoped/home', '--json'], deps);
    expect(sendRes.exitCode).toBe(1);
    expect(JSON.parse(sendRes.stdout)).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      error: expect.stringContaining('shared_machine_authority_incomplete_session_context'),
    });

    const fetchRes = await runMachineFileCli(
      ['fetch', '4668926325', '/remote/a.txt', '/tmp/out.txt', '--home', '/scoped/home', '--json'],
      deps,
    );
    expect(fetchRes.exitCode).toBe(1);
    expect(JSON.parse(fetchRes.stdout)).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      error: expect.stringContaining('shared_machine_authority_incomplete_session_context'),
    });

    expect(listMachines).not.toHaveBeenCalled();
    expect(sendFile).not.toHaveBeenCalled();
    expect(fetchFile).not.toHaveBeenCalled();
  });

  describe('createProgram() integration', () => {
    const savedExitCode = process.exitCode;
    const savedSession = process.env.IMCODES_SESSION;
    const savedInst = process.env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID];
    const savedEpoch = process.env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH];
    let stdoutSpy: ReturnType<typeof vi.spyOn>;
    let stderrSpy: ReturnType<typeof vi.spyOn>;
    let credSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      process.exitCode = undefined;
      delete process.env.IMCODES_SESSION;
      delete process.env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID];
      delete process.env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH];
      stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      credSpy = vi.spyOn(cloudDocsDeps, 'loadCloudDocsDaemonCredential').mockResolvedValue(null);
    });

    afterEach(() => {
      credSpy.mockRestore();
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      process.exitCode = savedExitCode;
      if (savedSession === undefined) delete process.env.IMCODES_SESSION;
      else process.env.IMCODES_SESSION = savedSession;
      if (savedInst === undefined) delete process.env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID];
      else process.env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID] = savedInst;
      if (savedEpoch === undefined) delete process.env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH];
      else process.env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH] = savedEpoch;
    });

    it('routes imcodes file send/fetch through Commander cleanly and sets process.exitCode without throwing', async () => {
      const program = createProgram();
      await expect(
        program.parseAsync(['node', 'imcodes', 'file', 'send', '4668926325', '/tmp/a.txt', '--json']),
      ).resolves.toBe(program);
      expect(process.exitCode).toBe(1);
      const out1 = stdoutSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(JSON.parse(out1)).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED });

      stdoutSpy.mockClear();
      process.exitCode = undefined;
      const program2 = createProgram();
      await expect(
        program2.parseAsync(['node', 'imcodes', 'file', 'fetch', '4668926325', '/remote/a.txt', '/tmp/out.txt', '--overwrite', '--json']),
      ).resolves.toBe(program2);
      expect(process.exitCode).toBe(1);
      const out2 = stdoutSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(JSON.parse(out2)).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
      expect(stderrSpy).not.toHaveBeenCalled();
    });
  });
});
