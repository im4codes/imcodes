/**
 * Step 3.5 of the POSIX upgrade script (the launch chain): on macOS it must hand the decision to the package it just installed, so a
 * launch agent never ends up starting a script, and a package too old for the helper still gets node + its entry. The REAL generated
 * function runs in bash against a fake HOME with `uname` and `plutil` shimmed.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPosixUpgradeScript } from '../../src/util/posix-upgrade-script.js';

const describeUnix = process.platform === 'win32' ? describe.skip : describe;
let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'upgrade-launch-chain-'))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function generated(plist: string): string {
  return buildPosixUpgradeScript({
    logFile: join(root, 'upgrade.log'), scriptDir: root, statusFile: join(root, 'status.json'), registryArg: '',
    pkgSpec: 'imcodes@2.0.0', targetVer: '2.0.0', currentVer: '1.0.0', oldDaemonPid: null, restartCmd: 'true',
    launchAgentPath: plist, cleanupAfterSec: 3600, stateDir: join(root, 'state'), nodeBin: '/usr/bin/node', nodeDir: '/usr/bin',
    atomicInstallerPath: join(root, 'staged-package-install.mjs'),
  });
}

function functionBody(text: string): string {
  const ownershipStart = text.indexOf('owned_systemd_launch_chain() {');
  const ownershipEnd = text.indexOf('repair_recovery_timer() {', ownershipStart);
  const repairStart = text.indexOf('repair_macos_launch_agent() {');
  const repairEnd = text.indexOf('\nrepair_cli_wrappers() {', repairStart);
  const start = text.indexOf('regenerate_launch_chain() {');
  const end = text.indexOf('\nregenerate_launch_chain\n');
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return text.slice(ownershipStart, ownershipEnd) + "\n" + text.slice(repairStart, repairEnd) + "\n" + text.slice(start, end);
}

let runs = 0;
/**
 * The node the generated script is told to use. The stand-in helper is a JavaScript file the script RUNS with it, so it has to be a real
 * node on whatever machine this runs on (a Mac has no /usr/local/bin/node; a runner may keep node anywhere) and the tmp directory is
 * realpath'd (macOS tmpdir is /var -> /private/var) so the paths the script prints are the ones compared.
 */
const NODE_UNDER_TEST = process.execPath;

function runChain(options: { os: 'Darwin' | 'Linux'; withCli: boolean; withLauncher?: boolean; node?: string }): { calls: string[]; plist: string; unit: string } {
  const node = options.node ?? NODE_UNDER_TEST;
  runs += 1;
  const base = join(root, `run${runs}`);
  mkdirSync(base, { recursive: true });
  const global = join(base, 'global');
  const pkg = join(global, 'imcodes');
  mkdirSync(join(pkg, 'dist', 'src', 'util'), { recursive: true });
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(join(pkg, 'dist', 'src', 'index.js'), '');
  if (options.withLauncher !== false) writeFileSync(join(pkg, 'bin', 'imcodes-launch.sh'), '#!/usr/bin/env bash\n');
  const calls = join(base, 'calls.log');
  const cli = join(pkg, 'dist', 'src', 'util', 'macos-launch-agent-cli.js');
  if (options.withCli) writeFileSync(cli, `require('fs').appendFileSync(${JSON.stringify(calls)}, 'cli ' + process.argv.slice(2).join(' ') + '\\n');\n`);
  const home = join(base, 'home');
  const plist = join(home, 'Library', 'LaunchAgents', 'imcodes.daemon.plist');
  const unit = join(home, '.config', 'systemd', 'user', 'imcodes.service');
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
  mkdirSync(join(home, '.config', 'systemd', 'user'), { recursive: true });
  writeFileSync(plist, 'PLIST-ORIGINAL');
  writeFileSync(unit, '[Unit]\nDescription=IM.codes Daemon\n[Service]\nExecStart=/old/node /old/imcodes/dist/src/index.js start\n');
  const shims = join(base, 'shims');
  mkdirSync(shims, { recursive: true });
  const shim = (name: string, body: string): void => { writeFileSync(join(shims, name), `#!/bin/sh\n${body}\n`); chmodSync(join(shims, name), 0o755); };
  shim('uname', `echo ${options.os}`);
  shim('plutil', `echo "plutil $*" >> ${JSON.stringify(calls)}`);
  shim('systemctl', 'exit 0');
  const body = functionBody(generated(plist));
  const run = spawnSync('/bin/bash', ['-c', `LOG="$1"; SKIP_LAUNCH_CHAIN=0
log() { echo "$*" >> "$LOG"; }
NODE="$3"
GLOBAL_ROOT="$2"
NEW_IMCODES_SCRIPT="$GLOBAL_ROOT/imcodes/dist/src/index.js"
NEW_LAUNCHER="$GLOBAL_ROOT/imcodes/bin/imcodes-launch.sh"
NEW_LAUNCH_AGENT_CLI="$GLOBAL_ROOT/imcodes/dist/src/util/macos-launch-agent-cli.js"
${body}
regenerate_launch_chain`, 'bash', join(base, 'chain.log'), global, node], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, PATH: `${shims}:${process.env.PATH}` },
  });
  expect(run.status).toBe(0);
  return {
    calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [],
    plist: readFileSync(plist, 'utf8'),
    unit: readFileSync(unit, 'utf8'),
  };
}

describeUnix('upgrade script step 3.5', () => {
  it('runs the helper with whatever node it was given, wherever that lives (not only /usr/local/bin/node), including a path with a space', () => {
    const odd = join(root, 'odd dir');
    mkdirSync(odd, { recursive: true });
    const wrapper = join(odd, 'node');
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    const result = runChain({ os: 'Darwin', withCli: true, node: wrapper });
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toContain(`--node ${wrapper} `);
  });

  it('macOS with a package that ships the helper: the helper decides (regenerate mode, this package\'s entry, this node); no plutil, no script', () => {
    const result = runChain({ os: 'Darwin', withCli: true });
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toMatch(/^cli ensure --plist .*\/Library\/LaunchAgents\/imcodes\.daemon\.plist --entry .*\/imcodes\/dist\/src\/index\.js --node \S+ --mode regenerate --preserve-healthy$/u);
    expect(result.plist).toBe('PLIST-ORIGINAL');
  });

  it('macOS with a package too old for the helper: node + its entry, never the shell supervisor, even though that package ships one', () => {
    const result = runChain({ os: 'Darwin', withCli: false, withLauncher: true });
    expect(result.calls.filter(call => call.includes('plutil -replace'))).toHaveLength(1);
    expect(result.calls.at(-1)).toContain('plutil -replace ProgramArguments -json');
    expect(result.calls.at(-1)).toContain(NODE_UNDER_TEST);
    expect(result.calls.at(-1)).toContain('/dist/src/index.js');
    expect(result.calls.at(-1)).not.toContain('imcodes-launch.sh');
  });

  it('Linux is unchanged: the systemd ExecStart still points at the shell supervisor when the package ships it, node + entry when not', () => {
    const withLauncher = runChain({ os: 'Linux', withCli: true }).unit;
    expect(withLauncher).toMatch(/ExecStart=.*\/imcodes\/bin\/imcodes-launch\.sh start --foreground/u);
    expect(withLauncher).toContain('OOMPolicy=continue');
    const direct = runChain({ os: 'Linux', withCli: true, withLauncher: false }).unit;
    expect(direct).toContain(`ExecStart=${NODE_UNDER_TEST} `);
    expect(direct).toMatch(/\/dist\/src\/index\.js start --foreground/u);
    expect(direct).toContain('OOMPolicy=continue');
  });
});
