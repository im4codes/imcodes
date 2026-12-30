import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LocalAutomationProximityErrorCode } from './shared-local-automation.js';

const OSASCRIPT = '/usr/bin/osascript';
const PKEXEC = '/usr/bin/pkexec';

export type LocalAutomationGrantRunner = (
  edgeBin: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ ok: true; stdout: string } | { ok: false; error: LocalAutomationProximityErrorCode }>;

function escapeAppleScriptString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function quoteSh(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function quotePsSingle(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function resolveLocalAutomationBinaryPath({
  explicitPath,
  env = process.env,
  platform = process.platform,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? null,
}: {
  explicitPath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  resourcesPath?: string | null;
} = {}): string | null {
  const exeName = platform === 'win32' ? 'imcodes-local-automation.exe' : 'imcodes-local-automation';
  const candidates: string[] = [];
  if (explicitPath?.trim()) candidates.push(explicitPath.trim());
  if (env.IMCODES_LOCAL_AUTOMATION_BIN?.trim()) candidates.push(env.IMCODES_LOCAL_AUTOMATION_BIN.trim());
  if (resourcesPath?.trim()) {
    candidates.push(path.join(resourcesPath.trim(), exeName));
  }
  candidates.push(
    path.resolve(process.cwd(), 'target', 'release', exeName),
    path.resolve(process.cwd(), 'target', 'debug', exeName),
  );
  return candidates.find((c) => existsSync(c)) ?? null;
}

export function resolveVisionOcrBinaryPath({
  explicitPath,
  env = process.env,
  platform = process.platform,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? null,
}: {
  explicitPath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  resourcesPath?: string | null;
} = {}): string | null {
  if (platform !== 'darwin') return null;
  const candidates: string[] = [];
  if (explicitPath?.trim()) candidates.push(explicitPath.trim());
  if (env.IMCODES_VISION_OCR_BIN?.trim()) candidates.push(env.IMCODES_VISION_OCR_BIN.trim());
  if (resourcesPath?.trim()) {
    candidates.push(path.join(resourcesPath.trim(), 'imcodes-vision-ocr'));
  }
  return candidates.find((c) => existsSync(c)) ?? null;
}

export function resolveEdgeBinaryPath({
  explicitPath,
  env = process.env,
  platform = process.platform,
  existsFn = existsSync,
}: {
  explicitPath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  existsFn?: (p: string) => boolean;
} = {}): string | null {
  const candidates: string[] = [];
  if (explicitPath?.trim()) candidates.push(explicitPath.trim());
  if (env.IMCODES_EDGE_BIN?.trim()) candidates.push(env.IMCODES_EDGE_BIN.trim());
  if (platform === 'darwin') {
    candidates.push(
      '/Library/Application Support/imcodes-node/IM.codes Node.app/Contents/MacOS/imcodes-node-macos',
      '/Library/Application Support/imcodes-node/imcodes-node-macos',
      '/Library/Application Support/imcodes-node/imcodes-edge',
      '/usr/local/bin/imcodes-node-macos',
      '/usr/local/bin/imcodes-edge',
      '/opt/homebrew/bin/imcodes-edge',
    );
  } else if (platform === 'win32') {
    const programFiles = env.ProgramFiles?.trim() || 'C:\\Program Files';
    const programData = env.ProgramData?.trim() || 'C:\\ProgramData';
    candidates.push(
      path.join(programFiles, 'IM.codes', 'node', 'imcodes-edge.exe'),
      path.join(programFiles, 'IM.codes', 'node', 'imcodes-node.exe'),
      path.join(programData, 'IM.codes', 'node', 'imcodes-edge.exe'),
      path.join(programData, 'imcodes-node', 'imcodes-node.exe'),
      path.join(programData, 'IM.codes', 'imcodes-edge.exe'),
    );
  } else if (platform === 'linux') {
    candidates.push(
      '/usr/local/bin/imcodes-edge',
      '/opt/imcodes-node/imcodes-edge',
      '/var/lib/imcodes-node/imcodes-node',
    );
  }
  return candidates.find((c) => existsFn(c)) ?? null;
}

export function resolveEdgeStateDir({
  explicitStateDir,
  env = process.env,
  platform = process.platform,
  isRoot = typeof process.getuid === 'function' && process.getuid() === 0,
  existsFn = existsSync,
}: {
  explicitStateDir?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  isRoot?: boolean;
  existsFn?: (p: string) => boolean;
} = {}): string | null {
  if (explicitStateDir?.trim()) return explicitStateDir.trim();
  if (env.IMCODES_EDGE_STATE_DIR?.trim()) return env.IMCODES_EDGE_STATE_DIR.trim();

  const hasMarker = (dir: string): boolean => (
    existsFn(path.join(dir, 'credential.json'))
    || existsFn(path.join(dir, 'public-identity.json'))
  );

  if (platform === 'win32') {
    const programData = env.ProgramData?.trim() || 'C:\\ProgramData';
    const rustDefault = path.join(programData, 'IM.codes', 'node');
    const legacyDir = path.join(programData, 'imcodes-node');
    if (hasMarker(rustDefault)) return rustDefault;
    if (hasMarker(legacyDir)) return legacyDir;
    return null;
  }

  const rootDefault = '/etc/imcodes/node';
  const legacyDir = platform === 'darwin'
    ? '/Library/Application Support/imcodes-node'
    : '/var/lib/imcodes-node';
  const candidates: string[] = [];
  if (isRoot) {
    candidates.push(rootDefault);
  } else {
    candidates.push(rootDefault);
    if (env.HOME?.trim()) {
      candidates.push(path.join(env.HOME.trim(), '.imcodes', 'node'));
    }
  }
  candidates.push(legacyDir);

  return candidates.find((dir) => hasMarker(dir)) ?? null;
}

function execFileAsync(file: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout ?? ''));
      },
    );
  });
}

export async function defaultRunElevatedGrant(
  edgeBin: string,
  args: readonly string[],
  timeoutMs: number,
  platform: NodeJS.Platform,
  isRoot: boolean,
): Promise<{ ok: true; stdout: string } | { ok: false; error: LocalAutomationProximityErrorCode }> {
  if (isRoot) {
    try {
      const stdout = await execFileAsync(edgeBin, args, timeoutMs);
      return { ok: true, stdout };
    } catch {
      return { ok: false, error: 'grant_failed' };
    }
  }
  if (platform === 'darwin') {
    const shellCmd = [edgeBin, ...args].map(quoteSh).join(' ');
    const script = `do shell script "${escapeAppleScriptString(shellCmd)}" with administrator privileges`;
    try {
      const stdout = await execFileAsync(OSASCRIPT, ['-e', script], timeoutMs);
      return { ok: true, stdout };
    } catch (error) {
      const err = error as { message?: string; stderr?: string; code?: unknown };
      const text = `${err?.stderr ?? ''} ${err?.message ?? ''}`;
      if (/user canceled|-128|cancelled/i.test(text)) {
        return { ok: false, error: 'elevation_declined' };
      }
      if (err?.code === 'ENOENT') return { ok: false, error: 'admin_required' };
      return { ok: false, error: 'grant_failed' };
    }
  }
  if (platform === 'win32') {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'imcodes-prox-grant-'));
    const outFile = path.join(tempDir, 'out.json');
    try {
      const argListPs = args.map(quotePsSingle).join(', ');
      const psScript = [
        `$p = Start-Process -FilePath ${quotePsSingle(edgeBin)} -ArgumentList @(${argListPs}) -Verb RunAs -Wait -PassThru -RedirectStandardOutput ${quotePsSingle(outFile)}`,
        'if ($null -eq $p) { exit 2 }',
        'exit $p.ExitCode',
      ].join('; ');
      await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        timeoutMs,
      );
      if (!existsSync(outFile)) return { ok: false, error: 'grant_failed' };
      const stdout = readFileSync(outFile, 'utf8');
      return { ok: true, stdout };
    } catch (error) {
      const err = error as { message?: string; stderr?: string };
      const text = `${err?.stderr ?? ''} ${err?.message ?? ''}`;
      if (/canceled|cancelled|1223|operation was canceled/i.test(text)) {
        return { ok: false, error: 'elevation_declined' };
      }
      return { ok: false, error: 'grant_failed' };
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (platform === 'linux') {
    try {
      const stdout = await execFileAsync(PKEXEC, [edgeBin, ...args], timeoutMs);
      return { ok: true, stdout };
    } catch (error) {
      const err = error as { code?: unknown; status?: number; stderr?: string; message?: string };
      if (err?.code === 'ENOENT') return { ok: false, error: 'admin_required' };
      if (err?.status === 126 || err?.status === 127 || /dismissed|cancel/i.test(`${err?.stderr ?? ''} ${err?.message ?? ''}`)) {
        return { ok: false, error: 'elevation_declined' };
      }
      return { ok: false, error: 'grant_failed' };
    }
  }
  return { ok: false, error: 'unsupported_platform' };
}

export function mapEdgeProximityError(raw: unknown): LocalAutomationProximityErrorCode {
  switch (String(raw ?? '').trim()) {
    case 'screen_locked':
      return 'screen_locked';
    case 'remote_control_locked':
      return 'remote_control_locked';
    case 'proximity_authorization_required':
      return 'proximity_authorization_required';
    case 'unsupported_platform':
      return 'unsupported_platform';
    case 'auto_unlock_not_configured':
      return 'auto_unlock_not_configured';
    default:
      return 'request_failed';
  }
}
