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

export function hasPathSeparator(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  return trimmed.includes('/') || trimmed.includes('\\') || path.win32.isAbsolute(trimmed);
}

export function expandPlatformCommandNames(rawCommand: string, platform: NodeJS.Platform): string[] {
  const trimmed = rawCommand.trim();
  if (!trimmed) return [];
  if (platform === 'win32' && !/\.(exe|cmd|bat|com)$/i.test(trimmed)) {
    return [`${trimmed}.exe`, `${trimmed}.cmd`, `${trimmed}.bat`, trimmed];
  }
  return [trimmed];
}

export function expandPathBinaryCandidates(
  binaryName: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string[] {
  const trimmed = binaryName.trim();
  if (!trimmed) return [];
  if (platform === 'win32' && /\.(exe|cmd|bat|com)$/i.test(trimmed)) {
    const rawPath = readEnvCaseInsensitive(env, 'PATH') ?? '';
    const pathDirs = rawPath.split(';').map((d) => d.trim()).filter(Boolean);
    return pathDirs.map((dir) => path.win32.join(dir, trimmed));
  }
  return findCommandInEnvPath([trimmed], platform, env);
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

export function resolveProviderBinarySync(opts: {
  override?: string;
  defaultBinary: string;
  platform: NodeJS.Platform;
  buildBareCandidates: (commandName: string) => string[];
  isExecutableFile?: (filePath: string) => boolean;
}): string {
  const trimmed = opts.override?.trim() ?? '';
  if (trimmed) {
    if (hasPathSeparator(trimmed)) {
      return pickFirstExecutableSync(
        expandPlatformCommandNames(trimmed, opts.platform),
        opts.platform,
        opts.isExecutableFile,
      ) ?? trimmed;
    }
    return pickFirstExecutableSync(
      opts.buildBareCandidates(trimmed),
      opts.platform,
      opts.isExecutableFile,
    ) ?? trimmed;
  }
  return pickFirstExecutableSync(
    opts.buildBareCandidates(opts.defaultBinary),
    opts.platform,
    opts.isExecutableFile,
  ) ?? opts.defaultBinary;
}

export async function resolveProviderBinaryAsync(opts: {
  override?: string;
  defaultBinary: string;
  platform: NodeJS.Platform;
  buildBareCandidates: (commandName: string) => string[];
  isExecutableFile?: (filePath: string) => Promise<boolean>;
}): Promise<string | null> {
  const trimmed = opts.override?.trim() ?? '';
  if (trimmed) {
    const candidates = hasPathSeparator(trimmed)
      ? expandPlatformCommandNames(trimmed, opts.platform)
      : opts.buildBareCandidates(trimmed);
    return await pickFirstExecutableAsync(candidates, opts.platform, opts.isExecutableFile);
  }
  return await pickFirstExecutableAsync(
    opts.buildBareCandidates(opts.defaultBinary),
    opts.platform,
    opts.isExecutableFile,
  );
}
