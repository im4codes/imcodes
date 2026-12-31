import { createRequire } from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

export type TerminalBackend = 'tmux' | 'wezterm' | 'conpty' | 'none';

export const NO_TERMINAL_MULTIPLEXER_ERROR =
  'No terminal multiplexer found. Install tmux (Linux/macOS), or set $IMCODES_MUX. SDK/transport sessions do not require tmux.';

const MACOS_HOMEBREW_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'] as const;
const SYSTEM_TERMINFO_DIR = '/usr/share/terminfo';
const MACOS_APP_RESOURCES_BIN_SUFFIX = path.join('Applications', 'IM.codes.app', 'Contents', 'Resources', 'bin');

export interface DetectBackendOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  moduleUrl?: string;
  execPath?: string;
  homeDir?: string;
  hasCommand?: (cmd: string, env: NodeJS.ProcessEnv) => boolean;
  hasExecutable?: (filePath: string) => boolean;
  isDirectory?: (dirPath: string) => boolean;
  resolveNodePty?: () => void;
  requireMultiplexer?: boolean;
}

function defaultHasCommand(cmd: string, env: NodeJS.ProcessEnv): boolean {
  const rawPath = env.PATH;
  if (!rawPath) return false;
  for (const part of rawPath.split(path.delimiter)) {
    const dir = part === '' ? '.' : part;
    if (defaultHasExecutable(path.join(dir, cmd))) {
      return true;
    }
  }
  return false;
}

function defaultHasExecutable(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultIsDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function prependPathDir(env: NodeJS.ProcessEnv, dir: string): void {
  if (!dir) return;
  const currentPath = env.PATH ?? '';
  const parts = currentPath ? currentPath.split(path.delimiter) : [];
  if (!parts.includes(dir)) {
    env.PATH = currentPath ? `${dir}${path.delimiter}${currentPath}` : dir;
  }
}

function augmentTerminfoDirs(env: NodeJS.ProcessEnv, terminfoDir: string): void {
  if (!terminfoDir) return;
  const raw = env.TERMINFO_DIRS ?? '';
  const parts = raw ? raw.split(path.delimiter).filter(Boolean) : [];
  const next: string[] = [];
  if (!parts.includes(terminfoDir)) {
    next.push(terminfoDir);
  }
  for (const part of parts) {
    if (!next.includes(part)) {
      next.push(part);
    }
  }
  if (!next.includes(SYSTEM_TERMINFO_DIR)) {
    next.push(SYSTEM_TERMINFO_DIR);
  }
  env.TERMINFO_DIRS = next.join(path.delimiter);
}

/**
 * Return ordered macOS PC App bundled `Contents/Resources/bin` candidate directories:
 * 1. Relative to module URL (`Contents/Resources/daemon-runtime/package/dist/src/agent/tmux.js`)
 * 2. Relative to executable (`Contents/Resources/daemon-runtime/bin/node`)
 * 3. `/Applications/IM.codes.app/Contents/Resources/bin`
 * 4. `~/Applications/IM.codes.app/Contents/Resources/bin`
 */
export function resolveBundledMacosTmuxCandidates(options: {
  moduleUrl: string;
  execPath: string;
  homeDir?: string;
}): string[] {
  const candidates: string[] = [];
  const add = (dir: string | undefined) => {
    if (dir && !candidates.includes(dir)) {
      candidates.push(dir);
    }
  };
  try {
    const modulePath = options.moduleUrl.startsWith('file:')
      ? fileURLToPath(options.moduleUrl)
      : options.moduleUrl;
    add(path.resolve(path.dirname(modulePath), '../../../../../bin'));
  } catch {
    // Ignore malformed module URLs.
  }
  if (options.execPath) {
    add(path.resolve(path.dirname(options.execPath), '../../bin'));
  }
  add(`/${MACOS_APP_RESOURCES_BIN_SUFFIX}`);
  if (options.homeDir) {
    add(path.join(options.homeDir, MACOS_APP_RESOURCES_BIN_SUFFIX));
  }
  return candidates;
}

/**
 * Detect the terminal multiplexer backend. Returns `'none'` on mux-free POSIX
 * hosts by default so SDK/transport sessions, MCP workers, daemon startup, and
 * CLI commands never require tmux at module load time.
 *
 * Priority:
 * 1. `$IMCODES_MUX` explicit override
 * 2. `win32` -> `conpty`
 * 3. System `which tmux` on existing `PATH` (untouched if present)
 * 4. Explicit `$IMCODES_TMUX_BIN` executable
 * 5. On `darwin`: Homebrew dirs, then bundled PC App `Contents/Resources/bin` (+ `TERMINFO_DIRS`)
 * 6. System `which wezterm` on existing `PATH`
 * 7. Return `'none'` (or throw `NO_TERMINAL_MULTIPLEXER_ERROR` if `requireMultiplexer` is true)
 */
export function detectBackendWith(options: DetectBackendOptions = {}): TerminalBackend {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const moduleUrl = options.moduleUrl ?? import.meta.url;
  const execPath = options.execPath ?? process.execPath;
  const homeDir = options.homeDir ?? (env.HOME || os.homedir());
  const hasCommand = options.hasCommand ?? defaultHasCommand;
  const hasExecutable = options.hasExecutable ?? defaultHasExecutable;
  const isDirectory = options.isDirectory ?? defaultIsDirectory;
  const resolveNodePty = options.resolveNodePty ?? (() => {
    const req = createRequire(moduleUrl);
    req.resolve('node-pty');
  });

  // 1. Explicit override via env
  const envMux = env.IMCODES_MUX;
  if (envMux === 'tmux' || envMux === 'wezterm') return envMux;
  if (envMux === 'conpty') {
    if (platform !== 'win32' && !env.IMCODES_TEST) {
      throw new Error('IMCODES_MUX=conpty is only supported on Windows');
    }
    return 'conpty';
  }

  // 2. Windows defaults to ConPTY
  if (platform === 'win32') {
    try {
      resolveNodePty();
      return 'conpty';
    } catch {
      throw new Error('node-pty not found. Reinstall imcodes.');
    }
  }

  // 3. Probe for system tmux without mutating PATH or TERMINFO_DIRS when present
  if (hasCommand('tmux', env)) {
    return 'tmux';
  }

  // 4. Explicit IMCODES_TMUX_BIN override
  const explicitTmuxBin = env.IMCODES_TMUX_BIN?.trim();
  if (explicitTmuxBin && hasExecutable(explicitTmuxBin)) {
    prependPathDir(env, path.dirname(explicitTmuxBin));
    return 'tmux';
  }

  // 5. On macOS (launchd / non-login /bin/sh), probe Homebrew then bundled PC App bin dirs
  if (platform === 'darwin') {
    for (const dir of MACOS_HOMEBREW_BIN_DIRS) {
      if (hasExecutable(path.join(dir, 'tmux'))) {
        prependPathDir(env, dir);
        return 'tmux';
      }
    }
    const bundledCandidates = resolveBundledMacosTmuxCandidates({ moduleUrl, execPath, homeDir });
    for (const dir of bundledCandidates) {
      if (hasExecutable(path.join(dir, 'tmux'))) {
        prependPathDir(env, dir);
        const terminfoDir = path.resolve(dir, '../terminfo');
        if (isDirectory(terminfoDir)) {
          augmentTerminfoDirs(env, terminfoDir);
        }
        return 'tmux';
      }
    }
  }

  // 6. Probe for wezterm
  if (hasCommand('wezterm', env)) {
    return 'wezterm';
  }

  // 7. Return 'none' by default so SDK/transport sessions stay tmux-free.
  if (options.requireMultiplexer) {
    throw new Error(NO_TERMINAL_MULTIPLEXER_ERROR);
  }
  return 'none';
}
