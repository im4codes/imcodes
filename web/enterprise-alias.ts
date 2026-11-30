import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import type { EnterpriseEdition } from '../shared/enterprise-contract.js';

const ENTRY_CANDIDATES = ['index.ts', 'index.tsx', 'index.js', 'index.mjs'] as const;

const ISO_8601_BUILD_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function resolveEnterpriseEdition(env: NodeJS.ProcessEnv = process.env): EnterpriseEdition {
  return env.IMCODES_EDITION === 'enterprise' ? 'enterprise' : 'public';
}

export function resolveBuildTime(
  env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
): string {
  const trimmed = env.BUILD_TIME?.trim();
  if (trimmed && ISO_8601_BUILD_TIME_RE.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) {
    return trimmed;
  }
  return now().toISOString();
}

export function resolveEnterpriseWebEntry(
  baseDir: string = path.dirname(new URL(import.meta.url).pathname),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configuredDir = env.IMCODES_ENTERPRISE_WEB_DIR?.trim();
  if (!configuredDir) {
    return path.resolve(baseDir, 'src/enterprise/noop.ts');
  }

  const resolvedDir = path.resolve(configuredDir);
  if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
    throw new Error(`[enterprise-alias] IMCODES_ENTERPRISE_WEB_DIR does not point to a readable directory: "${resolvedDir}"`);
  }

  for (const candidate of ENTRY_CANDIDATES) {
    const entryPath = path.join(resolvedDir, candidate);
    if (existsSync(entryPath) && statSync(entryPath).isFile()) {
      return entryPath;
    }
  }

  throw new Error(
    `[enterprise-alias] IMCODES_ENTERPRISE_WEB_DIR "${resolvedDir}" must contain one of: ${ENTRY_CANDIDATES.join(', ')}`,
  );
}

export function resolveEnterpriseFsAllowDirs(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const dirs = ['..'];
  const configuredDir = env.IMCODES_ENTERPRISE_WEB_DIR?.trim();
  if (configuredDir) {
    dirs.push(path.resolve(configuredDir));
  }
  return dirs;
}
