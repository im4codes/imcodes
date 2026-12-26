import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  COMPUTER_USE_MAX_ARGUMENT_BYTES,
  COMPUTER_USE_MAX_TIMEOUT_MS,
  COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS,
  computerUseDocs,
} from '../../shared/computer-use.js';
import { createProgram } from '../../src/cli.js';
import { formatShellSession1CommandTokens, runMachineRcuCli } from '../../src/cli/machine-rcu.js';
import { MachineControlPlaneError, type MachineListItem } from '../../src/daemon/machine-exec-client.js';
import { createDaemonMachineToolDeps } from '../../src/daemon/machine-mcp-deps.js';
import type { ComputerUseToolResult } from '../../src/daemon/memory-mcp-tools.js';

function makeCapture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    stdout: (text: string) => { out.push(text); },
    stderr: (text: string) => { err.push(text); },
  };
}

describe('imcodes rcu CLI (machine-rcu)', () => {
  it('supports help flags and errors cleanly on missing args', async () => {
    const capHelp = makeCapture();
    expect(await runMachineRcuCli(['--help'], { ...capHelp })).toBe(0);
    expect(capHelp.out.join('')).toContain('Usage:');
    expect(capHelp.out.join('')).toContain('shell_session1');
    expect(capHelp.err.join('')).toBe('');

    const capMissing = makeCapture();
    expect(await runMachineRcuCli([], { ...capMissing })).toBe(1);
    expect(capMissing.err.join('')).toContain('missing command arguments');
  });

  it('prints docs for default overview, explicit topic, --json, and rejects invalid topic', async () => {
    const capDefault = makeCapture();
    expect(await runMachineRcuCli(['docs'], { ...capDefault })).toBe(0);
    expect(capDefault.out.join('').trim()).toBe(computerUseDocs('overview'));

    const capTopic = makeCapture();
    expect(await runMachineRcuCli(['docs', 'windows'], { ...capTopic })).toBe(0);
    expect(capTopic.out.join('').trim()).toBe(computerUseDocs('windows'));

    const capJson = makeCapture();
    expect(await runMachineRcuCli(['docs', 'safety', '--json'], { ...capJson })).toBe(0);
    const parsed = JSON.parse(capJson.out.join(''));
    expect(parsed).toEqual({ ok: true, topic: 'safety', text: computerUseDocs('safety') });

    const capInvalid = makeCapture();
    expect(await runMachineRcuCli(['docs', 'nonexistent'], { ...capInvalid })).toBe(1);
    expect(capInvalid.err.join('')).toContain('unknown docs topic "nonexistent"');
  });

  it('dispatches generic tool calls with --args, --args-file, --timeout, and preserves base64 only in --json', async () => {
    const largeImage = 'A'.repeat(4000);
    const computerUseCall = vi.fn(async (): Promise<ComputerUseToolResult> => ({
      outcome: 'completed',
      result: {
        correlationId: 'cid-1',
        ok: true,
        tool: 'screenshot',
        durationMs: 12,
        content: [
          { type: 'image', data: largeImage, mimeType: 'image/png' },
        ],
      },
    }));

    const capHuman = makeCapture();
    const codeHuman = await runMachineRcuCli(
      ['7392041865', 'screenshot', '--args', '{"includeImage":true}', '--timeout', '15000'],
      {
        ...capHuman,
        loadSharedMachineAuthority: async () => null,
        createDaemonMachineToolDeps: () => ({ computerUseCall }),
      },
    );
    expect(codeHuman).toBe(0);
    expect(computerUseCall).toHaveBeenCalledWith({
      machine: '7392041865',
      tool: 'screenshot',
      arguments: { includeImage: true },
      timeoutMs: 15000,
    });
    expect(capHuman.out.join('')).toContain('<base64 image omitted: 4000 bytes>');
    expect(capHuman.out.join('')).not.toContain(largeImage);

    const capJson = makeCapture();
    const codeJson = await runMachineRcuCli(
      ['7392041865', 'screenshot', '--args-file', '/tmp/args.json', '--json'],
      {
        ...capJson,
        loadSharedMachineAuthority: async () => null,
        readFile: async () => '{"app":"Finder"}',
        createDaemonMachineToolDeps: () => ({ computerUseCall }),
      },
    );
    expect(codeJson).toBe(0);
    expect(computerUseCall).toHaveBeenLastCalledWith({
      machine: '7392041865',
      tool: 'screenshot',
      arguments: { app: 'Finder' },
    });
    const parsedJson = JSON.parse(capJson.out.join(''));
    expect(parsedJson.ok).toBe(true);
    expect(parsedJson.result.content[0].data).toBe(largeImage);
  });

  it('rejects unknown tools, bad/oversized args, conflicting flags, and out-of-range timeouts before dispatch', async () => {
    const computerUseCall = vi.fn();
    const deps = {
      loadSharedMachineAuthority: async () => null,
      createDaemonMachineToolDeps: () => ({ computerUseCall }),
    };

    const cases: string[][] = [
      ['7392041865', 'not_a_real_tool'],
      ['7392041865', 'list_apps', '--args', 'not-json'],
      ['7392041865', 'list_apps', '--args', '[1,2,3]'],
      ['7392041865', 'list_apps', '--args', JSON.stringify({ pad: 'x'.repeat(COMPUTER_USE_MAX_ARGUMENT_BYTES) })],
      ['7392041865', 'list_apps', '--args', '{}', '--args-file', '/tmp/a.json'],
      ['7392041865', 'list_apps', '--timeout', '500'],
      ['7392041865', 'list_apps', '--timeout', String(COMPUTER_USE_MAX_TIMEOUT_MS + 1)],
      ['7392041865', 'list_apps', '--timeout', 'abc'],
      ['7392041865', 'list_apps', '--', 'echo', 'hi'],
      ['7392041865', 'list_apps', '--stdin'],
      ['7392041865', 'shell_session1', '--stdin', '--', 'echo', 'hi'],
      ['7392041865', 'shell_session1', '--args', '{"command":"echo 1"}', '--', 'echo', '2'],
      ['7392041865', 'shell_session1', '--timeout', String(COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS + 1)],
    ];

    for (const argv of cases) {
      const cap = makeCapture();
      const code = await runMachineRcuCli(argv, { ...cap, ...deps });
      expect(code, argv.join(' ')).toBe(1);
      expect(cap.err.join('').length, argv.join(' ')).toBeGreaterThan(0);
    }
    expect(computerUseCall).not.toHaveBeenCalled();
  });

  it('supports shell_session1 positional shortcut, shell-session1 alias, --stdin, and exit code propagation', async () => {
    const computerUseCall = vi.fn(async (input): Promise<ComputerUseToolResult> => ({
      outcome: 'completed',
      result: {
        correlationId: 'cid-sh',
        ok: true,
        tool: input.tool,
        durationMs: 5,
        content: [{
          type: 'text',
          text: JSON.stringify({
            exitCode: 7,
            stdout: 'hello out\n',
            stderr: 'warn err\n',
            timedOut: false,
            truncated: false,
          }),
        }],
      },
    }));

    const capPos = makeCapture();
    const codePos = await runMachineRcuCli(
      ['7392041865', 'shell_session1', '--timeout', '300000', '--', 'echo', 'hi'],
      {
        ...capPos,
        loadSharedMachineAuthority: async () => null,
        createDaemonMachineToolDeps: () => ({ computerUseCall }),
      },
    );
    expect(codePos).toBe(7);
    expect(computerUseCall).toHaveBeenCalledWith({
      machine: '7392041865',
      tool: 'shell_session1',
      arguments: { command: "'echo' 'hi'" },
      timeoutMs: 300000,
    });
    expect(capPos.out.join('')).toBe('hello out\n');
    expect(capPos.err.join('')).toBe('warn err\n');

    const capAlias = makeCapture();
    const codeAlias = await runMachineRcuCli(
      ['7392041865', 'shell-session1', '--stdin'],
      {
        ...capAlias,
        stdin: 'whoami\n',
        loadSharedMachineAuthority: async () => null,
        createDaemonMachineToolDeps: () => ({ computerUseCall }),
      },
    );
    expect(codeAlias).toBe(7);
    expect(computerUseCall).toHaveBeenLastCalledWith({
      machine: '7392041865',
      tool: 'shell_session1',
      arguments: { command: 'whoami\n' },
    });
  });

  it('preserves multi-token argument boundaries on POSIX (incl. spaces, empty string, quotes) and keeps single-token/stdin verbatim', async () => {
    const computerUseCall = vi.fn(async (input): Promise<ComputerUseToolResult> => ({
      outcome: 'completed',
      result: {
        correlationId: 'cid-args',
        ok: true,
        tool: input.tool,
        durationMs: 2,
        content: [{
          type: 'text',
          text: JSON.stringify({ exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false }),
        }],
      },
    }));

    // Multi-token positional call through runMachineRcuCli
    const capMulti = makeCapture();
    const codeMulti = await runMachineRcuCli(
      ['7392041865', 'shell_session1', '--', 'printf', '%s', 'two words', '', "it's $HOME"],
      {
        ...capMulti,
        loadSharedMachineAuthority: async () => null,
        createDaemonMachineToolDeps: () => ({ computerUseCall }),
      },
    );
    expect(codeMulti).toBe(0);
    const posixCmd = (computerUseCall.mock.calls[0]?.[0]?.arguments as { command: string }).command;
    expect(posixCmd).toBe("'printf' '%s' 'two words' '' 'it'\\''s $HOME'");

    // Counterexample executed in real sh -lc: proves argv boundaries survive intact
    if (process.platform !== 'win32') {
      const probeCmd = formatShellSession1CommandTokens(
        ['printf', '%s\\0', 'two words', '', "it's $HOME"],
        'sh',
      );
      const out = execFileSync('sh', ['-lc', probeCmd], { encoding: 'utf8' });
      expect(out.split('\0').slice(0, -1)).toEqual(['two words', '', "it's $HOME"]);
    }

    // Single raw command string stays verbatim (no extra quoting)
    const capSingle = makeCapture();
    const codeSingle = await runMachineRcuCli(
      ['7392041865', 'shell_session1', '--', 'echo a | wc -c'],
      {
        ...capSingle,
        loadSharedMachineAuthority: async () => null,
        createDaemonMachineToolDeps: () => ({ computerUseCall }),
      },
    );
    expect(codeSingle).toBe(0);
    expect(computerUseCall).toHaveBeenLastCalledWith({
      machine: '7392041865',
      tool: 'shell_session1',
      arguments: { command: 'echo a | wc -c' },
    });

    // Stdin stays verbatim
    const capStdin = makeCapture();
    const codeStdin = await runMachineRcuCli(
      ['7392041865', 'shell_session1', '--stdin'],
      {
        ...capStdin,
        stdin: 'printf "%s\\n" "two words"\n',
        loadSharedMachineAuthority: async () => null,
        createDaemonMachineToolDeps: () => ({ computerUseCall }),
      },
    );
    expect(codeStdin).toBe(0);
    expect(computerUseCall).toHaveBeenLastCalledWith({
      machine: '7392041865',
      tool: 'shell_session1',
      arguments: { command: 'printf "%s\\n" "two words"\n' },
    });
  });

  it('selects PowerShell quoting for Windows targets (nodeId, marker, refName, local) and fails closed on listMachines error', async () => {
    const winMachine: MachineListItem = {
      serverId: 'srv-win',
      nodeId: '7392041865',
      refName: 'win-office',
      displayName: 'Win Office',
      os: 'win',
      online: true,
      execEnabled: true,
    };
    const computerUseCall = vi.fn(async (input): Promise<ComputerUseToolResult> => ({
      outcome: 'completed',
      result: {
        correlationId: 'cid-win',
        ok: true,
        tool: input.tool,
        durationMs: 2,
        content: [{
          type: 'text',
          text: JSON.stringify({ exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false }),
        }],
      },
    }));
    const listMachines = vi.fn(async () => [winMachine]);
    const creds = { serverUrl: 'https://im.example', serverId: 'srv-src', token: 'tok-1' };

    for (const target of ['7392041865', '^^(7392041865)', 'win-office']) {
      const cap = makeCapture();
      const code = await runMachineRcuCli(
        [target, 'shell_session1', '--', 'Write-Output', 'two words', '', 'a"b', 'C:\\dir\\', 'a\\"b', "it's ok", '$env:PATH', '%TEMP%', 'a\u2019b'],
        {
          ...cap,
          loadCredential: async () => creds,
          loadSharedMachineAuthority: async () => null,
          listMachines,
          createDaemonMachineToolDeps: () => ({ computerUseCall }),
        },
      );
      expect(code, target).toBe(0);
      const sentCmd = (computerUseCall.mock.calls.at(-1)?.[0]?.arguments as { command: string }).command;
      expect(sentCmd).toBe(
        formatShellSession1CommandTokens(
          ['Write-Output', 'two words', '', 'a"b', 'C:\\dir\\', 'a\\"b', "it's ok", '$env:PATH', '%TEMP%', 'a\u2019b'],
          'powershell',
        ),
      );
      // Native executables go through ProcessStartInfo with CommandLineToArgvW quoting (preserves "" in PS 5.1)
      // and inherit stdout/stderr pipes directly (no ReadToEndAsync buffering that defeats truncation or hides pre-timeout output).
      expect(sentCmd).toContain("$__r.CommandType -eq 'Application'");
      expect(sentCmd).toContain('Diagnostics.Process');
      expect(sentCmd).not.toContain('ReadToEndAsync');
      expect(sentCmd).not.toContain('RedirectStandardOutput');
      expect(sentCmd).not.toContain('RedirectStandardError');
      expect(sentCmd).toContain(`$__s.Arguments='"two words" "" "a\\"b" "C:\\dir\\\\" "a\\\\\\"b" "it''s ok" "$env:PATH" "%TEMP%" "a\u2019\u2019b"'`);
      // Cmdlets/functions/scripts fall back to `& $__c @__a`
      expect(sentCmd).toContain(`$__a=@('two words','','a"b','C:\\dir\\','a\\"b','it''s ok','$env:PATH','%TEMP%','a\u2019\u2019b')`);
      expect(sentCmd).toContain('else{& $__c @__a}');
    }

    // Single raw PowerShell command string stays verbatim
    const capSingleWin = makeCapture();
    const codeSingleWin = await runMachineRcuCli(
      ['7392041865', 'shell_session1', '--', 'Get-Date; hostname'],
      {
        ...capSingleWin,
        loadCredential: async () => creds,
        loadSharedMachineAuthority: async () => null,
        listMachines,
        createDaemonMachineToolDeps: () => ({ computerUseCall }),
      },
    );
    expect(codeSingleWin).toBe(0);
    expect(computerUseCall).toHaveBeenLastCalledWith({
      machine: '7392041865',
      tool: 'shell_session1',
      arguments: { command: 'Get-Date; hostname' },
    });

    // Local target follows local platform without calling listMachines
    listMachines.mockClear();
    const capLocalWin = makeCapture();
    expect(await runMachineRcuCli(
      ['local', 'shell_session1', '--', 'Write-Output', 'two words', ''],
      {
        ...capLocalWin,
        platform: 'win32',
        loadSharedMachineAuthority: async () => null,
        listMachines,
        createDaemonMachineToolDeps: () => ({ computerUseCall }),
      },
    )).toBe(0);
    expect(listMachines).not.toHaveBeenCalled();
    expect(computerUseCall).toHaveBeenLastCalledWith({
      machine: 'local',
      tool: 'shell_session1',
      arguments: { command: formatShellSession1CommandTokens(['Write-Output', 'two words', ''], 'powershell') },
    });

    // Control-plane error during target OS lookup fails closed without dispatching
    computerUseCall.mockClear();
    const capErr = makeCapture();
    const codeErr = await runMachineRcuCli(
      ['7392041865', 'shell_session1', '--', 'echo', 'two words'],
      {
        ...capErr,
        loadCredential: async () => creds,
        loadSharedMachineAuthority: async () => null,
        listMachines: async () => {
          throw new MachineControlPlaneError('http_status', 'machines lookup failed (503)', { status: 503 });
        },
        createDaemonMachineToolDeps: () => ({ computerUseCall }),
      },
    );
    expect(codeErr).toBe(1);
    expect(capErr.err.join('')).toContain('machines lookup failed (503)');
    expect(computerUseCall).not.toHaveBeenCalled();
  });

  it('maps timedOut -> 124, dispatched_no_result -> 125, and not_dispatched/tool_error -> 1', async () => {
    const scenarios: Array<{ tool?: string; result: ComputerUseToolResult; expectedCode: number; expectedErr: string }> = [
      {
        result: {
          outcome: 'tool_error',
          result: { correlationId: 'c-to', ok: false, tool: 'list_apps', content: [], durationMs: 1000, timedOut: true, error: 'timed out waiting for node' },
        },
        expectedCode: 124,
        expectedErr: 'timed out waiting for node',
      },
      {
        tool: 'shell_session1',
        result: {
          outcome: 'completed',
          result: {
            correlationId: 'c-sh-to',
            ok: false,
            tool: 'shell_session1',
            content: [{ type: 'text', text: JSON.stringify({ exitCode: null, stdout: '', stderr: '', timedOut: true, error: 'shell_session1_timeout', truncated: false }) }],
            durationMs: 1000,
            timedOut: true,
            error: 'shell_session1_timeout',
          },
        },
        expectedCode: 124,
        expectedErr: 'shell_session1_timeout',
      },
      {
        result: { outcome: 'dispatched_no_result' },
        expectedCode: 125,
        expectedErr: 'indeterminate',
      },
      {
        result: { outcome: 'not_dispatched', reason: 'exec_disabled', error: 'machine control is disabled' },
        expectedCode: 1,
        expectedErr: 'machine control is disabled',
      },
      {
        result: { outcome: 'tool_error', result: { correlationId: 'c1', ok: false, tool: 'list_apps', content: [], durationMs: 1, error: 'boom' } },
        expectedCode: 1,
        expectedErr: 'boom',
      },
    ];

    for (const scenario of scenarios) {
      const toolName = scenario.tool ?? 'list_apps';
      const cap = makeCapture();
      const code = await runMachineRcuCli(['7392041865', toolName], {
        ...cap,
        loadSharedMachineAuthority: async () => null,
        createDaemonMachineToolDeps: () => ({
          computerUseCall: async () => scenario.result,
        }),
      });
      expect(code).toBe(scenario.expectedCode);
      expect(cap.err.join('')).toContain(scenario.expectedErr);

      const capJson = makeCapture();
      const codeJson = await runMachineRcuCli(['7392041865', toolName, '--json'], {
        ...capJson,
        loadSharedMachineAuthority: async () => null,
        createDaemonMachineToolDeps: () => ({
          computerUseCall: async () => scenario.result,
        }),
      });
      expect(codeJson).toBe(scenario.expectedCode);
      const parsed = JSON.parse(capJson.out.join(''));
      expect(parsed.ok).toBe(false);
      expect(parsed.outcome).toBe(scenario.result.outcome);
    }
  });

  it('fails closed on incomplete managed-session context even when --home is supplied', async () => {
    const computerUseCall = vi.fn();
    const cap = makeCapture();
    const code = await runMachineRcuCli(
      ['7392041865', 'list_apps', '--home', '/tmp/custom-imcodes-home'],
      {
        ...cap,
        env: { IMCODES_SESSION: 'deck_proj_brain' },
        readFile: async () => JSON.stringify({
          serverId: 'srv-1',
          token: 'tok-1',
          workerUrl: 'https://example.test',
        }),
        createDaemonMachineToolDeps: (overrides) => createDaemonMachineToolDeps({
          ...overrides,
          computerUseCall,
          listMachines: async () => [],
        }),
      },
    );
    expect(code).toBe(1);
    expect(cap.err.join('')).toContain('shared_machine_authority_incomplete_session_context');
    expect(computerUseCall).not.toHaveBeenCalled();
  });

  it('blocks local computer use on participant turns even when machine=local', async () => {
    const localComputerUseCall = vi.fn(async () => ({
      outcome: 'completed' as const,
      result: { correlationId: 'local-1', ok: true, tool: 'list_apps' as const, content: [], durationMs: 1 },
    }));
    const listMachines = vi.fn(async () => []);
    const cap = makeCapture();
    const code = await runMachineRcuCli(['local', 'list_apps'], {
      ...cap,
      loadCredential: async () => ({
        serverId: 'srv-owner',
        token: 'tok-owner',
        serverUrl: 'https://example.test',
      }),
      loadSharedMachineAuthority: async () => 'participant.token.sig',
      participantTurnRequired: async () => true,
      isOwnerTurnAuthority: async () => false,
      localComputerUseCall,
      createDaemonMachineToolDeps: (overrides) => createDaemonMachineToolDeps({
        ...overrides,
        listMachines,
      }),
    });
    expect(code).toBe(1);
    expect(localComputerUseCall).not.toHaveBeenCalled();
    expect(listMachines).toHaveBeenCalledTimes(1);
    expect(cap.err.join('')).toContain('no controllable machine named "local"');
  });

  it('registers rcu and computer-use alias on createProgram() with flag passthrough', async () => {
    const prevExitCode = process.exitCode;
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const program = createProgram();
      process.exitCode = undefined;
      await program.parseAsync(['node', 'imcodes', 'rcu', 'docs', 'overview', '--json']);
      expect(process.exitCode).toBe(0);
      const rcuOut = writeSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(JSON.parse(rcuOut)).toMatchObject({ ok: true, topic: 'overview' });

      writeSpy.mockClear();
      process.exitCode = undefined;
      await program.parseAsync(['node', 'imcodes', 'computer-use', 'docs', 'tools', '--json']);
      expect(process.exitCode).toBe(0);
      const aliasOut = writeSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(JSON.parse(aliasOut)).toMatchObject({ ok: true, topic: 'tools' });

      writeSpy.mockClear();
      const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      process.exitCode = undefined;
      await program.parseAsync(['node', 'imcodes', 'rcu', 'docs', 'invalid_topic']);
      expect(process.exitCode).toBe(1);
      expect(errSpy.mock.calls.map((c) => String(c[0])).join('')).toContain('invalid_topic');
      errSpy.mockRestore();
    } finally {
      writeSpy.mockRestore();
      process.exitCode = prevExitCode;
    }
  });
});
