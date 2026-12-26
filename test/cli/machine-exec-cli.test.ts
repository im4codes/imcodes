import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatRemoteCommandForShell, runMachineExecCli, runMachinesCli, type MachineExecCliDeps } from '../../src/cli/machine-exec.js';
import { createProgram } from '../../src/cli.js';
import { createDaemonMachineToolDeps, loadDaemonCredential } from '../../src/daemon/machine-mcp-deps.js';
import { MachineControlPlaneError } from '../../src/daemon/machine-exec-client.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { NODE_ROLE, REMOTE_EXEC_MAX_TIMEOUT_MS, REMOTE_EXEC_MIN_TIMEOUT_MS } from '../../shared/remote-exec.js';
import { SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON } from '../../shared/shared-machine-authority.js';
import { MACHINE_CONTROL_MODE } from '../../shared/controlled-node-capabilities.js';

function makeIo(stdinText = '') {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    stdout: (chunk: string) => { out.push(chunk); },
    stderr: (chunk: string) => { err.push(chunk); },
    readStdin: async () => stdinText,
  };
}

function makeFakeDeps(overrides: Partial<MachineExecCliDeps> = {}): MachineExecCliDeps {
  return {
    listMachines: vi.fn(async () => [
      {
        name: '4668926325',
        displayName: 'm3 (mac)',
        os: 'mac' as const,
        online: true,
        execEnabled: true,
        role: NODE_ROLE.CONTROLLED,
        controlMode: MACHINE_CONTROL_MODE.REMOTE_DESKTOP,
      },
      {
        name: '9988776655',
        displayName: 'win-lab',
        os: 'win' as const,
        online: false,
        execEnabled: false,
        role: NODE_ROLE.CONTROLLED,
      },
    ]),
    execRemote: vi.fn(async () => ({
      outcome: 'completed' as const,
      ok: true,
      exitCode: 0,
      stdout: 'ok\n',
      stderr: '',
      durationMs: 12,
    })),
    execRemoteList: vi.fn(async () => ({
      ok: true as const,
      workloads: [{ id: 'imcodes-exec-1', state: 'running' as const, shell: 'sh', pid: 1234, commandPreview: 'sleep 60', tracked: true }],
    })),
    execRemoteStop: vi.fn(async () => ({
      ok: true as const,
      stopped: ['imcodes-exec-1'],
      notFound: [],
    })),
    ...overrides,
  };
}

describe('imcodes machines / exec CLI', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-machine-cli-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  describe('loadDaemonCredential shared helper', () => {
    it('reads server.json from explicit homeDir and supports serverUrl fallback', async () => {
      writeFileSync(
        join(tempDir, 'server.json'),
        JSON.stringify({ serverId: ' srv-1 ', token: ' tok-1 ', serverUrl: ' https://example.test ' }),
        'utf8',
      );
      await expect(loadDaemonCredential({ homeDir: tempDir, env: {} })).resolves.toEqual({
        serverId: 'srv-1',
        token: 'tok-1',
        serverUrl: 'https://example.test',
      });
    });

    it('returns null when missing or incomplete', async () => {
      await expect(loadDaemonCredential({ homeDir: tempDir, env: {} })).resolves.toBeNull();
      writeFileSync(join(tempDir, 'server.json'), JSON.stringify({ serverId: 'srv-1' }), 'utf8');
      await expect(loadDaemonCredential({ homeDir: tempDir, env: {} })).resolves.toBeNull();
    });
  });

  describe('imcodes machines', () => {
    it('prints aligned table for online machines by default and passes --offline', async () => {
      const deps = makeFakeDeps();
      const io = makeIo();
      const res = await runMachinesCli([], {
        ...io,
        createMachineDeps: () => deps,
      });
      expect(res.exitCode).toBe(0);
      expect(deps.listMachines).toHaveBeenCalledWith({ includeOffline: false });
      const text = io.out.join('');
      expect(text).toContain('NODE_ID');
      expect(text).toContain('4668926325');
      expect(text).toContain('m3 (mac)');
      expect(text).toContain('exec:on');
      expect(text).toContain('exec:off');

      const io2 = makeIo();
      const res2 = await runMachinesCli(['--offline', '--json'], {
        ...io2,
        createMachineDeps: () => deps,
      });
      expect(res2.exitCode).toBe(0);
      expect(deps.listMachines).toHaveBeenLastCalledWith({ includeOffline: true });
      const parsed = JSON.parse(io2.out.join(''));
      expect(parsed.ok).toBe(true);
      expect(parsed.machines).toHaveLength(2);
    });

    it('surfaces unbound and shared_host_daemon_authority_required errors cleanly', async () => {
      const depsUnbound = makeFakeDeps({
        listMachines: vi.fn(async () => {
          throw new MachineControlPlaneError('unbound', 'daemon is not bound to a server');
        }),
      });
      const io1 = makeIo();
      const r1 = await runMachinesCli(['--json'], { ...io1, createMachineDeps: () => depsUnbound });
      expect(r1.exitCode).toBe(1);
      expect(JSON.parse(io1.out.join(''))).toEqual({
        ok: false,
        reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
        error: 'daemon is not bound to a server',
      });

      const depsShared = makeFakeDeps({
        listMachines: vi.fn(async () => {
          throw new MachineControlPlaneError('http_status', 'forbidden', {
            status: 403,
            serverReason: SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON,
          });
        }),
      });
      const io2 = makeIo();
      const r2 = await runMachinesCli([], { ...io2, createMachineDeps: () => depsShared });
      expect(r2.exitCode).toBe(1);
      expect(io2.err.join('')).toContain('no active turn-authority grant on this turn');
    });

    it('rejects unknown flags and extra positional args before calling server (including late --json)', async () => {
      const deps = makeFakeDeps();
      const io = makeIo();
      const res = await runMachinesCli(['--bogus'], { ...io, createMachineDeps: () => deps });
      expect(res.exitCode).toBe(1);
      expect(deps.listMachines).not.toHaveBeenCalled();
      expect(io.err.join('')).toContain('unknown option or argument');

      const ioJson = makeIo();
      const resJson = await runMachinesCli(['--bogus', '--json'], { ...ioJson, createMachineDeps: () => deps });
      expect(resJson.exitCode).toBe(1);
      expect(deps.listMachines).not.toHaveBeenCalled();
      expect(ioJson.err).toEqual([]);
      expect(JSON.parse(ioJson.out.join(''))).toMatchObject({
        ok: false,
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
        error: 'unknown option or argument: --bogus',
      });

      const ioHome = makeIo();
      const resHome = await runMachinesCli(['--home=', '--json'], { ...ioHome, createMachineDeps: () => deps });
      expect(resHome.exitCode).toBe(1);
      expect(JSON.parse(ioHome.out.join(''))).toMatchObject({
        ok: false,
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
        error: 'missing value for --home',
      });
    });
  });

  describe('imcodes exec', () => {
    it('executes remote command, forwards -- flags verbatim, and propagates exit code', async () => {
      const deps = makeFakeDeps({
        execRemote: vi.fn(async () => ({
          outcome: 'completed' as const,
          ok: true,
          exitCode: 42,
          stdout: 'found\n',
          stderr: 'warn\n',
          durationMs: 30,
        })),
      });
      const io = makeIo();
      const res = await runMachineExecCli(
        ['--shell', 'bash', '--timeout=5000', '4668926325', '--', 'grep', '-rn', 'foo', '/etc'],
        { ...io, createMachineDeps: () => deps },
      );
      expect(res.exitCode).toBe(42);
      expect(deps.execRemote).toHaveBeenCalledWith(expect.objectContaining({
        machine: '4668926325',
        command: 'grep -rn foo /etc',
        shell: 'bash',
        timeoutMs: 5000,
      }));
      expect(io.out.join('')).toBe('found\n');
      expect(io.err.join('')).toBe('warn\n');
    });

    it('supports quoted command flags without -- and unquoted command flags after command start', async () => {
      const deps = makeFakeDeps();
      const io1 = makeIo();
      const r1 = await runMachineExecCli(['4668926325', 'ls -la'], { ...io1, createMachineDeps: () => deps });
      expect(r1.exitCode).toBe(0);
      expect(deps.execRemote).toHaveBeenLastCalledWith(expect.objectContaining({ command: 'ls -la' }));

      const io2 = makeIo();
      const r2 = await runMachineExecCli(['4668926325', 'ls', '-la', '/tmp'], { ...io2, createMachineDeps: () => deps });
      expect(r2.exitCode).toBe(0);
      expect(deps.execRemote).toHaveBeenLastCalledWith(expect.objectContaining({ command: 'ls -la /tmp' }));

      // Single-arg script syntax stays verbatim
      const io3 = makeIo();
      const r3 = await runMachineExecCli(['4668926325', 'ls -la | wc -l'], { ...io3, createMachineDeps: () => deps });
      expect(r3.exitCode).toBe(0);
      expect(deps.execRemote).toHaveBeenLastCalledWith(expect.objectContaining({ command: 'ls -la | wc -l' }));
    });

    it('preserves multi-arg argv boundaries (spaces, empty strings, quotes, $) across target shells', async () => {
      const deps = makeFakeDeps();
      const io = makeIo();
      const res = await runMachineExecCli(
        ['4668926325', '--', 'printf', '<%s>\n', 'two words', '', "it's", '$HOME'],
        { ...io, createMachineDeps: () => deps },
      );
      expect(res.exitCode).toBe(0);
      const sentCommand = vi.mocked(deps.execRemote).mock.calls[0]![0].command;
      expect(sentCommand).toBe("printf '<%s>\n' 'two words' '' 'it'\\''s' '$HOME'");

      // Round-trip the exact generated command through real POSIX /bin/sh
      if (process.platform !== 'win32') {
        const realOut = execFileSync('/bin/sh', ['-c', sentCommand], { encoding: 'utf8' });
        expect(realOut).toBe("<two words>\n<>\n<it's>\n<$HOME>\n");
      }

      // End-to-end through createDaemonMachineToolDeps: canonical nodeId AND legacy refName alias
      // resolve target OS in a single listMachines call and format with the exact resolved shell.
      const machinesFixture = [
        {
          serverId: 'srv-win',
          nodeId: '9988776655',
          refName: 'win-alias',
          displayName: 'win-lab',
          os: 'win' as const,
          online: true,
          nodeRole: NODE_ROLE.CONTROLLED,
          execEnabled: true,
        },
        {
          serverId: 'srv-linux',
          nodeId: '1122334455',
          refName: 'linux-alias',
          displayName: 'linux-box',
          os: 'linux' as const,
          online: true,
          nodeRole: NODE_ROLE.CONTROLLED,
          execEnabled: true,
        },
      ];
      for (const targetRef of ['9988776655', 'win-alias']) {
        const listMock = vi.fn(async () => machinesFixture);
        const execMock = vi.fn(async () => ({
          outcome: 'completed' as const,
          ok: true,
          exitCode: 0,
          stdout: 'ok\n',
          stderr: '',
          durationMs: 10,
        }));
        const realDeps = createDaemonMachineToolDeps({
          loadCredential: async () => ({ serverUrl: 'https://srv.test', serverId: 'srv-src', token: 'tok' }),
          listMachines: listMock,
          execRemote: execMock,
        });
        const ioWin = makeIo();
        const rWin = await runMachineExecCli(
          [targetRef, '--', 'C:\\Program Files\\My Tool.exe', 'two words', '', "it's"],
          { ...ioWin, createMachineDeps: () => realDeps },
        );
        expect(rWin.exitCode).toBe(0);
        expect(listMock).toHaveBeenCalledTimes(1);
        expect(execMock).toHaveBeenCalledWith(expect.objectContaining({
          targetServerId: 'srv-win',
          shell: 'powershell',
          command: "& 'C:\\Program Files\\My Tool.exe' 'two words' '' 'it''s'",
        }));
      }

      const linuxListMock = vi.fn(async () => machinesFixture);
      const linuxExecMock = vi.fn(async () => ({
        outcome: 'completed' as const,
        ok: true,
        exitCode: 0,
        stdout: 'ok\n',
        stderr: '',
        durationMs: 10,
      }));
      const linuxRealDeps = createDaemonMachineToolDeps({
        loadCredential: async () => ({ serverUrl: 'https://srv.test', serverId: 'srv-src', token: 'tok' }),
        listMachines: linuxListMock,
        execRemote: linuxExecMock,
      });
      const ioLinux = makeIo();
      const rLinux = await runMachineExecCli(
        ['linux-alias', '--', 'printf', '<%s>\n', 'two words', '', "it's", '$HOME'],
        { ...ioLinux, createMachineDeps: () => linuxRealDeps },
      );
      expect(rLinux.exitCode).toBe(0);
      expect(linuxListMock).toHaveBeenCalledTimes(1);
      expect(linuxExecMock).toHaveBeenCalledWith(expect.objectContaining({
        targetServerId: 'srv-linux',
        shell: 'sh',
        command: "printf '<%s>\n' 'two words' '' 'it'\\''s' '$HOME'",
      }));

      expect(formatRemoteCommandForShell(['echo', 'two words', '', '100%'], 'cmd')).toBe('echo "two words" "" "100%%"');
      expect(formatRemoteCommandForShell(['Write-Output', 'two words', ''], 'powershell')).toBe("Write-Output 'two words' ''");
      expect(formatRemoteCommandForShell(['echo a && echo b'], 'cmd')).toBe('echo a && echo b');
    });

    it('emits JSON for early invalid options when --json appears later in local options, while leaving remote --json verbatim', async () => {
      const invalidWithLateJson: Array<{ argv: string[]; errorContains: string }> = [
        { argv: ['4668926325', '--timeout', 'bad', '--json', '--', 'uname', '-a'], errorContains: 'invalid --timeout' },
        { argv: ['4668926325', '--shell', 'zsh', '--json', 'echo hi'], errorContains: 'invalid --shell' },
        { argv: ['--unknown', '--json', '4668926325', 'echo hi'], errorContains: 'unknown option: --unknown' },
        { argv: ['4668926325', '--home=', '--json', 'uname -a'], errorContains: 'missing value for --home' },
      ];
      for (const tc of invalidWithLateJson) {
        const deps = makeFakeDeps();
        const io = makeIo();
        const r = await runMachineExecCli(tc.argv, { ...io, createMachineDeps: () => deps });
        expect(r.exitCode).toBe(1);
        expect(io.err).toEqual([]);
        const parsed = JSON.parse(io.out.join(''));
        expect(parsed).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
        expect(parsed.error).toContain(tc.errorContains);
        expect(deps.execRemote).not.toHaveBeenCalled();
      }

      // Remote --json after command starts must NOT trigger local JSON mode
      const depsRemote = makeFakeDeps();
      const ioRemoteErr = makeIo();
      const rRemoteErr = await runMachineExecCli(['4668926325', '--shell', 'zsh', 'echo', '--json'], {
        ...ioRemoteErr,
        createMachineDeps: () => depsRemote,
      });
      expect(rRemoteErr.exitCode).toBe(1);
      expect(ioRemoteErr.out).toEqual([]);
      expect(ioRemoteErr.err.join('')).toContain('invalid --shell');

      const ioRemoteOk = makeIo();
      const rRemoteOk = await runMachineExecCli(['4668926325', 'ls', '--json'], {
        ...ioRemoteOk,
        createMachineDeps: () => depsRemote,
      });
      expect(rRemoteOk.exitCode).toBe(0);
      expect(ioRemoteOk.out.join('')).toBe('ok\n');
      expect(depsRemote.execRemote).toHaveBeenCalledWith(expect.objectContaining({ command: 'ls --json' }));
    });

    it('deduplicates streamed stdout/stderr chunks and keeps --json output strictly clean', async () => {
      const deps = makeFakeDeps({
        execRemote: vi.fn(async ({ onOutput }) => {
          onOutput?.({ seq: 0, stream: 'stdout', chunk: 'line1\n' });
          onOutput?.({ seq: 1, stream: 'stderr', chunk: 'err1\n' });
          return {
            outcome: 'completed' as const,
            ok: true,
            exitCode: 0,
            stdout: 'line1\n',
            stderr: 'err1\n',
            durationMs: 20,
          };
        }),
      });
      const ioStream = makeIo();
      const rStream = await runMachineExecCli(['4668926325', 'echo line1'], {
        ...ioStream,
        createMachineDeps: () => deps,
      });
      expect(rStream.exitCode).toBe(0);
      expect(ioStream.out.join('')).toBe('line1\n');
      expect(ioStream.err.join('')).toBe('err1\n');

      const ioJson = makeIo();
      const rJson = await runMachineExecCli(['--json', '4668926325', 'echo line1'], {
        ...ioJson,
        createMachineDeps: () => deps,
      });
      expect(rJson.exitCode).toBe(0);
      expect(ioJson.err).toEqual([]);
      expect(JSON.parse(ioJson.out.join(''))).toMatchObject({
        outcome: 'completed',
        exitCode: 0,
        stdout: 'line1\n',
        stderr: 'err1\n',
      });
    });

    it('reads command from --stdin', async () => {
      const deps = makeFakeDeps();
      const io = makeIo('echo one\necho two\n');
      const res = await runMachineExecCli(['4668926325', '--stdin'], {
        ...io,
        createMachineDeps: () => deps,
      });
      expect(res.exitCode).toBe(0);
      expect(deps.execRemote).toHaveBeenCalledWith(expect.objectContaining({
        machine: '4668926325',
        command: 'echo one\necho two\n',
      }));
    });

    it('maps node_timeout -> 124, dispatched_no_result -> 125, not_dispatched -> 1 (preserving exit code in --json)', async () => {
      const cases = [
        {
          result: { outcome: 'node_timeout' as const, error: 'timed out after 5s' },
          expectedCode: 124,
          stderrMatch: 'timed out',
        },
        {
          result: { outcome: 'dispatched_no_result' as const, diagnostic: 'relay deadline' },
          expectedCode: 125,
          stderrMatch: 'indeterminate result',
        },
        {
          result: { outcome: 'not_dispatched' as const, reason: MCP_ERROR_REASONS.EXEC_DISABLED, error: 'remote exec disabled' },
          expectedCode: 1,
          stderrMatch: 'remote exec disabled',
        },
      ];
      for (const c of cases) {
        const deps = makeFakeDeps({ execRemote: vi.fn(async () => c.result) });
        const io = makeIo();
        const r = await runMachineExecCli(['4668926325', 'uptime'], { ...io, createMachineDeps: () => deps });
        expect(r.exitCode).toBe(c.expectedCode);
        expect(io.err.join('')).toContain(c.stderrMatch);

        const ioJson = makeIo();
        const rJson = await runMachineExecCli(['--json', '4668926325', 'uptime'], { ...ioJson, createMachineDeps: () => deps });
        expect(rJson.exitCode).toBe(c.expectedCode);
        expect(JSON.parse(ioJson.out.join('')).outcome).toBe(c.result.outcome);
      }
    });

    it('handles --list-workloads, --stop, --stop-all and rejects invalid/conflicting flags', async () => {
      const deps = makeFakeDeps();
      const ioList = makeIo();
      expect((await runMachineExecCli(['4668926325', '--list-workloads'], { ...ioList, createMachineDeps: () => deps })).exitCode).toBe(0);
      expect(deps.execRemoteList).toHaveBeenCalledWith({ machine: '4668926325' });
      expect(ioList.out.join('')).toContain('imcodes-exec-1');

      const ioStop = makeIo();
      expect((await runMachineExecCli(['4668926325', '--stop', 'imcodes-exec-1'], { ...ioStop, createMachineDeps: () => deps })).exitCode).toBe(0);
      expect(deps.execRemoteStop).toHaveBeenCalledWith({ machine: '4668926325', workload: 'imcodes-exec-1' });

      const ioStopAll = makeIo();
      expect((await runMachineExecCli(['4668926325', '--stop-all'], { ...ioStopAll, createMachineDeps: () => deps })).exitCode).toBe(0);
      expect(deps.execRemoteStop).toHaveBeenLastCalledWith({ machine: '4668926325', all: true });

      const badCases: string[][] = [
        ['4668926325', '--shell', 'zsh', 'echo hi'],
        ['4668926325', '--timeout', String(REMOTE_EXEC_MIN_TIMEOUT_MS - 1), 'echo hi'],
        ['4668926325', '--timeout', String(REMOTE_EXEC_MAX_TIMEOUT_MS + 1), 'echo hi'],
        ['4668926325', '--timeout', 'abc', 'echo hi'],
        ['4668926325', '--stdin', 'echo hi'],
        ['4668926325', '--list-workloads', '--stop-all'],
        ['4668926325', '--stop', 'w1', '--stop-all'],
        ['4668926325', '--stop', 'w1', 'echo hi'],
        ['4668926325'],
        [],
      ];
      for (const argv of badCases) {
        const d = makeFakeDeps();
        const io = makeIo();
        const r = await runMachineExecCli(argv, { ...io, createMachineDeps: () => d });
        expect(r.exitCode).toBe(1);
        expect(d.execRemote).not.toHaveBeenCalled();
        expect(d.execRemoteList).not.toHaveBeenCalled();
        expect(d.execRemoteStop).not.toHaveBeenCalled();
      }
    });

    it('fails closed inside a managed session context even when --home points to a valid server.json', async () => {
      writeFileSync(
        join(tempDir, 'server.json'),
        JSON.stringify({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://127.0.0.1:1' }),
        'utf8',
      );
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      try {
        const sessionEnv: Record<string, string | undefined> = {
          IMCODES_SESSION: 'deck_proj_brain',
          // Intentionally omit SESSION_RESOURCE_OWNER_ENV instance/epoch fields to simulate incomplete session context
        };
        const io1 = makeIo();
        const r1 = await runMachinesCli(['--home', tempDir, '--json'], {
          ...io1,
          env: sessionEnv,
        });
        expect(r1.exitCode).toBe(1);
        expect(JSON.parse(io1.out.join('')).error).toContain('shared_machine_authority_incomplete_session_context');

        const io2 = makeIo();
        const r2 = await runMachineExecCli(['--home', tempDir, '--json', '4668926325', 'uname -a'], {
          ...io2,
          env: sessionEnv,
        });
        expect(r2.exitCode).toBe(1);
        expect(JSON.parse(io2.out.join('')).error).toContain('shared_machine_authority_incomplete_session_context');
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  describe('createProgram() integration', () => {
    it('registers machines and exec, preserves -- flags, and sets process.exitCode without throwing', async () => {
      const mod = await import('../../src/cli/machine-exec.js');
      const execSpy = vi.spyOn(mod, 'runMachineExecCli').mockResolvedValueOnce({ exitCode: 7 });
      const machinesSpy = vi.spyOn(mod, 'runMachinesCli').mockResolvedValueOnce({ exitCode: 0 });
      try {
        const program = createProgram();
        const names = program.commands.map((c) => c.name());
        expect(names).toEqual(expect.arrayContaining(['machines', 'exec']));

        await expect(
          program.parseAsync(['node', 'imcodes', 'exec', '4668926325', '--', 'ls', '-la', '/tmp']),
        ).resolves.toBeDefined();
        expect(execSpy).toHaveBeenCalledWith(['4668926325', '--', 'ls', '-la', '/tmp']);
        expect(process.exitCode).toBe(7);

        process.exitCode = undefined;
        await expect(
          program.parseAsync(['node', 'imcodes', 'machines', '--offline', '--json']),
        ).resolves.toBeDefined();
        expect(machinesSpy).toHaveBeenCalledWith(['--offline', '--json']);
        expect(process.exitCode).toBeUndefined();
      } finally {
        execSpy.mockRestore();
        machinesSpy.mockRestore();
      }
    });
  });
});
