/**
 * Local CLI commands for Live Control MiniCPM-o setup and lifecycle control.
 * Reuses `shared/live-control-setup-script.ts` directly (zero script duplication).
 *
 * Subcommands:
 * - `imcodes live-control setup-minicpm [--mirror modelscope|huggingface] [--quant Q4_K_M|Q8_0] [--dir <path>] [--port <port>] [--dry-run] [--json]`
 * - `imcodes live-control status [--dir <path>] [--port <port>] [--json]`
 * - `imcodes live-control start [--dir <path>] [--port <port>] [--json]`
 * - `imcodes live-control stop [--dir <path>] [--port <port>] [--json]`
 * - `imcodes live-control restart [--dir <path>] [--port <port>] [--json]`
 */
import { spawn } from 'node:child_process';
import {
  buildMiniCpmControlScript,
  buildMiniCpmDeployScript,
  buildMiniCpmProbeScript,
  defaultSetupInstallDir,
  normalizeSetupOs,
  parseMiniCpmControlOutput,
  parseMiniCpmDeployOutput,
  parseMiniCpmProbeOutput,
  validateSetupInstallDir,
  validateSetupMirror,
  validateSetupPort,
  validateSetupQuant,
  type LiveControlSetupAction,
  type LiveControlSetupMirror,
  type LiveControlSetupQuant,
} from '../../shared/live-control-setup-script.js';
import { LIVE_CONTROL_P2P_DEFAULT_PORT } from '../../shared/live-control-p2p.js';

export interface LiveControlCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface LiveControlCliDeps {
  platform?: NodeJS.Platform;
  runScript?: (script: string, os: 'darwin' | 'linux' | 'win32') => Promise<{ code: number; stdout: string; stderr: string }>;
}

const USAGE = [
  'Usage: imcodes live-control <command> [options]',
  '',
  'Commands:',
  '  setup-minicpm   Install and launch MiniCPM-o 5.5 in the background',
  '  status          Probe hardware, health, processes, and setup progress',
  '  start           Start the managed MiniCPM-o services',
  '  stop            Stop the managed MiniCPM-o services',
  '  restart         Restart the managed MiniCPM-o services',
  '',
  'Options:',
  '  --mirror <name>  modelscope | huggingface',
  '  --quant <name>   Q4_K_M | Q8_0',
  '  --dir <path>     Install directory (default: ~/.imcodes/minicpm-o)',
  '  --port <port>    Gateway HTTP/WS port (default: 8066)',
  '  --dry-run        Print generated script without executing',
  '  --json           Print structured JSON output',
  '  -h, --help       Show help',
  '',
].join('\n');

function defaultRunScript(
  script: string,
  os: 'darwin' | 'linux' | 'win32',
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const cmd = os === 'win32' ? 'powershell.exe' : 'bash';
    const cmdArgs = os === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-Command', script]
      : ['-c', script];
    const child = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => resolve({ code: 1, stdout, stderr: err.message }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function parseFlags(args: string[]): {
  ok: true;
  flags: {
    mirror?: string;
    quant?: string;
    dir?: string;
    port?: number;
    dryRun: boolean;
    json: boolean;
    help: boolean;
  };
} | { ok: false; error: string } {
  const flags: {
    mirror?: string;
    quant?: string;
    dir?: string;
    port?: number;
    dryRun: boolean;
    json: boolean;
    help: boolean;
  } = { dryRun: false, json: false, help: false };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '--dry-run') {
      flags.dryRun = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--mirror' || arg === '--quant' || arg === '--dir' || arg === '--port') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) {
        return { ok: false, error: `Missing value for ${arg}` };
      }
      i += 1;
      if (arg === '--mirror') flags.mirror = value;
      else if (arg === '--quant') flags.quant = value;
      else if (arg === '--dir') flags.dir = value;
      else if (arg === '--port') {
        const parsedPort = Number(value);
        if (!Number.isInteger(parsedPort)) return { ok: false, error: 'Invalid --port value' };
        flags.port = parsedPort;
      }
    } else {
      return { ok: false, error: `Unknown option: ${arg}` };
    }
  }
  return { ok: true, flags };
}

export async function runLiveControlCli(
  argv: string[],
  deps: LiveControlCliDeps = {},
): Promise<LiveControlCliResult> {
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    return { exitCode: 0, stdout: USAGE, stderr: '' };
  }
  const parsed = parseFlags(argv.slice(1));
  if (!parsed.ok) {
    return { exitCode: 2, stdout: '', stderr: `${parsed.error}\n${USAGE}` };
  }
  const { flags } = parsed;
  if (flags.help) {
    return { exitCode: 0, stdout: USAGE, stderr: '' };
  }

  const os = normalizeSetupOs(deps.platform ?? process.platform);
  const portRes = validateSetupPort(flags.port ?? LIVE_CONTROL_P2P_DEFAULT_PORT);
  if (!portRes.ok) return { exitCode: 2, stdout: '', stderr: `${portRes.error}\n` };
  const dirRes = validateSetupInstallDir(flags.dir ?? defaultSetupInstallDir(os), os);
  if (!dirRes.ok) return { exitCode: 2, stdout: '', stderr: `${dirRes.error}\n` };
  const mirrorRes = validateSetupMirror(flags.mirror);
  if (!mirrorRes.ok) return { exitCode: 2, stdout: '', stderr: `${mirrorRes.error}\n` };
  const quantRes = validateSetupQuant(flags.quant);
  if (!quantRes.ok) return { exitCode: 2, stdout: '', stderr: `${quantRes.error}\n` };

  const runner = deps.runScript ?? defaultRunScript;

  if (sub === 'setup-minicpm') {
    const script = buildMiniCpmDeployScript({
      os,
      mirror: mirrorRes.mirror as LiveControlSetupMirror,
      quant: quantRes.quant as LiveControlSetupQuant,
      installDir: dirRes.installDir,
      port: portRes.port,
    });
    if (flags.dryRun) {
      return { exitCode: 0, stdout: `${script}\n`, stderr: '' };
    }
    const execRes = await runner(script, os);
    const deploy = parseMiniCpmDeployOutput(execRes.stdout);
    if (flags.json) {
      return {
        exitCode: execRes.code,
        stdout: `${JSON.stringify(deploy ?? { ok: execRes.code === 0, stdout: execRes.stdout }, null, 2)}\n`,
        stderr: execRes.stderr,
      };
    }
    if (execRes.code !== 0) {
      return { exitCode: execRes.code, stdout: execRes.stdout, stderr: execRes.stderr };
    }
    const msg = deploy?.alreadyRunning
      ? `MiniCPM-o setup already running (pid ${deploy.pid ?? 'unknown'}) in ${deploy.installDir ?? dirRes.installDir}\n`
      : `MiniCPM-o setup launched in background (pid ${deploy?.pid ?? 'unknown'}) in ${deploy?.installDir ?? dirRes.installDir}\n`;
    return { exitCode: 0, stdout: msg, stderr: execRes.stderr };
  }

  if (sub === 'status') {
    const script = buildMiniCpmProbeScript({
      os,
      installDir: dirRes.installDir,
      port: portRes.port,
    });
    if (flags.dryRun) {
      return { exitCode: 0, stdout: `${script}\n`, stderr: '' };
    }
    const execRes = await runner(script, os);
    const probe = parseMiniCpmProbeOutput(execRes.stdout, portRes.port);
    if (flags.json || !probe) {
      return {
        exitCode: execRes.code,
        stdout: `${JSON.stringify(probe ?? { ok: false, stdout: execRes.stdout }, null, 2)}\n`,
        stderr: execRes.stderr,
      };
    }
    const lines = [
      `Host: ${probe.hardware.os}/${probe.hardware.arch}${probe.hardware.cpu ? ` (${probe.hardware.cpu})` : ''}`,
      `Accelerator: ${probe.hardware.accelerator}${probe.hardware.gpu ? ` - ${probe.hardware.gpu}` : ''}`,
      `Health (127.0.0.1:${probe.port}): ${probe.health.ok ? `healthy (workers=${probe.health.availableWorkers ?? probe.health.workers ?? 0})` : 'not running'}`,
      ...(probe.setupState ? [`Setup: ${probe.setupState.phase} (${probe.setupState.percent}%) - ${probe.setupState.message}`] : []),
    ];
    return { exitCode: execRes.code, stdout: `${lines.join('\n')}\n`, stderr: execRes.stderr };
  }

  if (sub === 'start' || sub === 'stop' || sub === 'restart') {
    const script = buildMiniCpmControlScript({
      os,
      action: sub as LiveControlSetupAction,
      installDir: dirRes.installDir,
      port: portRes.port,
    });
    if (flags.dryRun) {
      return { exitCode: 0, stdout: `${script}\n`, stderr: '' };
    }
    const execRes = await runner(script, os);
    const ctrl = parseMiniCpmControlOutput(execRes.stdout);
    const effectiveExit = ctrl && !ctrl.ok ? (execRes.code || 1) : execRes.code;
    if (flags.json) {
      return {
        exitCode: effectiveExit,
        stdout: `${JSON.stringify(ctrl ?? { ok: execRes.code === 0, action: sub }, null, 2)}\n`,
        stderr: execRes.stderr,
      };
    }
    if (ctrl && !ctrl.ok) {
      return {
        exitCode: effectiveExit,
        stdout: '',
        stderr: `${ctrl.error || `MiniCPM-o ${sub} failed`}\n`,
      };
    }
    return {
      exitCode: effectiveExit,
      stdout: `MiniCPM-o ${sub}: ${ctrl?.health.ok ? 'healthy' : 'ok'}\n`,
      stderr: execRes.stderr,
    };
  }

  return { exitCode: 2, stdout: '', stderr: `Unknown live-control command: ${sub}\n${USAGE}` };
}
