import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { AIDESK_UI_LOG } from '../../shared/aidesk-ui-log.js';
import { CONTROLLED_NODE_INSTALL_SUBCOMMAND } from '../../shared/controlled-node-install.js';
import { LOCAL_PANEL_TIMING } from '../../shared/local-panel-window.js';

export const NODE_CLI_USAGE = [
  'usage: imcodes-node                              run controlled-node service or installer',
  `       imcodes-node ${CONTROLLED_NODE_INSTALL_SUBCOMMAND} --enroll-stdin         enroll controlled node from stdin JSON`,
  '       imcodes-node set-server-url <origin>      manage alternate server addresses',
  '       imcodes-node port-forward <args...>       manage port-forward identity and trust',
  '       imcodes-node bind <args...>               forward bind to bundled daemon-runtime (when packaged)',
  '       imcodes-node --version                    print version',
  '       imcodes-node --help                       show this help',
].join('\n');

const KNOWN_NODE_SUBCOMMANDS = new Set<string>([
  '--version',
  '--help',
  '-h',
  '--computer-use-helper',
  '--health-watchdog',
  'set-server-url',
  'port-forward',
  LOCAL_PANEL_TIMING.CLI_FLAG,
  AIDESK_UI_LOG.CLI_FLAG,
  '--open-local-panel',
  CONTROLLED_NODE_INSTALL_SUBCOMMAND,
]);

export interface BundledDaemonRuntimeTarget {
  nodePath: string;
  entryPath: string;
}

export interface NodeCliPrecheckResult {
  handled: boolean;
  exitCode: number;
  forwardToDaemonRuntime?: BundledDaemonRuntimeTarget & { args: string[] };
}

/**
 * Locate a sibling `daemon-runtime/` next to a packaged top-level `resources/imcodes[.exe]`
 * binary so `bind` commands executed via the top-level resource path forward to the full
 * daemon CLI instead of failing or entering the controlled-node installer.
 */
export function resolveSiblingDaemonRuntime(options: {
  execPath?: string;
  argv1?: string;
  platform?: NodeJS.Platform;
  existsSync?: (filePath: string) => boolean;
  realpathSync?: (filePath: string) => string;
} = {}): BundledDaemonRuntimeTarget | null {
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const checkExists = options.existsSync ?? existsSync;
  const checkRealpath = options.realpathSync ?? realpathSync;

  const candidateDirs: string[] = [];
  const addExecDirCandidates = (filePath: string | undefined) => {
    if (!filePath) return;
    const rawDir = dirname(filePath);
    if (!candidateDirs.includes(rawDir)) candidateDirs.push(rawDir);
    try {
      const realDir = dirname(checkRealpath(filePath));
      if (!candidateDirs.includes(realDir)) candidateDirs.push(realDir);
    } catch {
      // Ignore unresolvable execPath/argv1.
    }
  };

  addExecDirCandidates(execPath);
  if (/^node(?:\.exe)?$/iu.test(basename(execPath)) && options.argv1) {
    addExecDirCandidates(options.argv1);
  }

  for (const baseDir of candidateDirs) {
    const runtimeDir = join(baseDir, 'daemon-runtime');
    const entryPath = join(runtimeDir, 'package', 'dist', 'src', 'index.js');
    if (!checkExists(entryPath)) continue;
    const nodeCandidates = platform === 'win32'
      ? [join(runtimeDir, 'node.exe'), join(runtimeDir, 'bin', 'node.exe')]
      : [join(runtimeDir, 'bin', 'node')];
    for (const nodePath of nodeCandidates) {
      if (checkExists(nodePath)) {
        return { nodePath, entryPath };
      }
    }
  }
  return null;
}

/**
 * Guard `imcodes-node` against treating unsupported CLI subcommands (such as standalone
 * `bind` without bundled `daemon-runtime`, or typos) as an installer launch entering `pending_setup`.
 */
export function handleUnsupportedNodeSubcommand(
  argv: readonly string[],
  io: {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
  },
  options: {
    execPath?: string;
    argv1?: string;
    platform?: NodeJS.Platform;
    existsSync?: (filePath: string) => boolean;
    realpathSync?: (filePath: string) => string;
    runtimeTarget?: BundledDaemonRuntimeTarget | null;
  } = {},
): NodeCliPrecheckResult {
  const subcommand = argv[2];
  if (subcommand === undefined) {
    return { handled: false, exitCode: 0 };
  }
  if (subcommand === '--help' || subcommand === '-h') {
    io.stdout(`${NODE_CLI_USAGE}\n`);
    return { handled: true, exitCode: 0 };
  }
  if (subcommand === 'bind') {
    const runtimeTarget = options.runtimeTarget !== undefined
      ? options.runtimeTarget
      : resolveSiblingDaemonRuntime({
          execPath: options.execPath,
          argv1: options.argv1 ?? argv[1],
          platform: options.platform,
          existsSync: options.existsSync,
          realpathSync: options.realpathSync,
        });
    if (runtimeTarget) {
      return {
        handled: true,
        exitCode: 0,
        forwardToDaemonRuntime: {
          ...runtimeTarget,
          args: argv.slice(2),
        },
      };
    }
    io.stderr(
      'imcodes-node: "bind" is a Coding Daemon command and is not supported by the standalone controlled-node executable; '
      + 'use the bundled daemon CLI (resources/daemon-runtime/bin/imcodes or bin/imcodes.cmd) or "imcodes bind".\n',
    );
    return { handled: true, exitCode: 2 };
  }
  if (!KNOWN_NODE_SUBCOMMANDS.has(subcommand)) {
    io.stderr(`imcodes-node: unknown command "${subcommand}"\n${NODE_CLI_USAGE}\n`);
    return { handled: true, exitCode: 2 };
  }
  return { handled: false, exitCode: 0 };
}
