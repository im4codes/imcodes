import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  defaultCheckFileExecutable,
  findCommandInEnvPath,
  getPathModule,
  readEnvCaseInsensitive,
} from '../../node/cli-install-helpers.js';

export interface BinaryResolveDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  isExecutableFile?: (filePath: string) => boolean;
}

export interface BinaryResolveAsyncDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  isExecutableFile?: (filePath: string) => Promise<boolean>;
}

/** Resolve user home directory cleanly across POSIX and Windows env overrides. */
export function resolveProviderUserHome(opts: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
}): string {
  const explicit = opts.homeDir?.trim();
  if (explicit) return explicit;
  if (opts.platform === 'win32') {
    return (
      readEnvCaseInsensitive(opts.env, 'USERPROFILE')?.trim()
      || readEnvCaseInsensitive(opts.env, 'HOME')?.trim()
      || homedir()
    );
  }
  return opts.env.HOME?.trim() || homedir();
}

export function isExecutableFileSync(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function expandPathBinaryCandidates(
  binaryName: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string[] {
  return findCommandInEnvPath([binaryName], platform, env);
}

export function expandExplicitDirsCandidates(
  dirs: readonly string[],
  fileNames: readonly string[],
  platform: NodeJS.Platform,
): string[] {
  const pathMod = getPathModule(platform, dirs[0]);
  const out: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const fileName of fileNames) {
      out.push(pathMod.join(dir, fileName));
    }
  }
  return out;
}

export function resolveExplicitBinaryCandidateSync(
  rawValue: string,
  platform: NodeJS.Platform,
  isExec: (filePath: string) => boolean,
): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  if (platform === 'win32' && !/\.(exe|cmd|bat|com)$/i.test(trimmed)) {
    for (const candidate of [`${trimmed}.exe`, `${trimmed}.cmd`, `${trimmed}.bat`, trimmed]) {
      if (isExec(candidate)) return candidate;
    }
    return trimmed;
  }
  if (isExec(trimmed)) return trimmed;
  return trimmed;
}

export async function resolveExplicitBinaryCandidateAsync(
  rawValue: string,
  platform: NodeJS.Platform,
  isExec: (filePath: string) => Promise<boolean>,
): Promise<string | null> {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const hasSep = trimmed.includes('/') || trimmed.includes('\\') || path.win32.isAbsolute(trimmed);
  if (!hasSep) return null;
  const candidates = platform === 'win32' && !/\.(exe|cmd|bat|com)$/i.test(trimmed)
    ? [`${trimmed}.exe`, `${trimmed}.cmd`, `${trimmed}.bat`, trimmed]
    : [trimmed];
  for (const candidate of candidates) {
    if (await isExec(candidate)) return candidate;
  }
  return null;
}

export function pickFirstExecutableSync(
  candidates: readonly string[],
  platform: NodeJS.Platform,
  isExec?: (filePath: string) => boolean,
): string | null {
  const check = isExec ?? ((filePath: string) => isExecutableFileSync(filePath, platform));
  for (const candidate of candidates) {
    if (check(candidate)) return candidate;
  }
  return null;
}

export async function pickFirstExecutableAsync(
  candidates: readonly string[],
  platform: NodeJS.Platform,
  isExec?: (filePath: string) => Promise<boolean>,
): Promise<string | null> {
  const check = isExec ?? ((filePath: string) => defaultCheckFileExecutable(filePath, platform));
  for (const candidate of candidates) {
    if (await check(candidate)) return candidate;
  }
  return null;
}
