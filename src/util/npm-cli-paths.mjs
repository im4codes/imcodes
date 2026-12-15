import { existsSync, realpathSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';

export function getEnvCaseInsensitive(env, targetKey) {
  if (!env || typeof env !== 'object') return undefined;
  const exact = env[targetKey];
  if (typeof exact === 'string' && exact.trim().length > 0) return exact;
  const upper = targetKey.toUpperCase();
  if (upper !== targetKey) {
    const upperVal = env[upper];
    if (typeof upperVal === 'string' && upperVal.trim().length > 0) return upperVal;
  }
  const lower = targetKey.toLowerCase();
  if (lower !== targetKey && lower !== upper) {
    const lowerVal = env[lower];
    if (typeof lowerVal === 'string' && lowerVal.trim().length > 0) return lowerVal;
  }
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.trim().length > 0) return v;
  }
  return undefined;
}

export function resolveCommandOnPath(commandName, env = process.env) {
  if (!commandName || isAbsolute(commandName)) return commandName;
  const pathValue = getEnvCaseInsensitive(env, 'PATH') ?? '';
  const pathDelim = pathValue.includes(';') && !pathValue.includes(':') ? ';' : delimiter;
  const candidateNames = [commandName];
  if (
    (process.platform === 'win32' || pathDelim === ';')
    && !/\.(cmd|bat|exe|com)$/iu.test(commandName)
  ) {
    candidateNames.push(`${commandName}.cmd`, `${commandName}.exe`, `${commandName}.bat`);
  }
  for (const dir of pathValue.split(pathDelim).filter(Boolean)) {
    for (const candidateName of candidateNames) {
      const candidate = join(dir, candidateName);
      if (existsSync(candidate)) return candidate;
    }
  }
  return commandName;
}

function resolveBundledNpmTreeCliJs(cliFileName, commandName, nodeExecPath = process.execPath, env = process.env) {
  const candidates = [];
  const npmExecPath = env?.npm_execpath;
  if (
    typeof npmExecPath === 'string'
    && isAbsolute(npmExecPath)
    && basename(npmExecPath).toLowerCase() === cliFileName
  ) {
    candidates.push(npmExecPath);
  }
  const roots = [dirname(nodeExecPath)];
  try {
    const resolvedRealNode = realpathSync(nodeExecPath);
    const realRoot = dirname(resolvedRealNode);
    if (!roots.includes(realRoot)) roots.push(realRoot);
  } catch {
    // Non-existent synthetic test path: rely on dirname(nodeExecPath).
  }
  const resolvedCommand = commandName ? resolveCommandOnPath(commandName, env) : '';
  if (resolvedCommand && isAbsolute(resolvedCommand)) {
    roots.unshift(dirname(resolvedCommand));
  }
  for (const root of roots) {
    candidates.push(
      join(root, 'node_modules', 'npm', 'bin', cliFileName),
      join(root, '..', 'lib', 'node_modules', 'npm', 'bin', cliFileName),
    );
  }
  for (const candidate of new Set(candidates)) {
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

export function resolveNpmCliJs(npmCommand, nodeExecPath = process.execPath, env = process.env) {
  return resolveBundledNpmTreeCliJs('npm-cli.js', npmCommand, nodeExecPath, env);
}

export function resolveNpxCliJs(
  npxCommand = process.platform === 'win32' ? 'npx.cmd' : 'npx',
  nodeExecPath = process.execPath,
  env = process.env,
) {
  return resolveBundledNpmTreeCliJs('npx-cli.js', npxCommand, nodeExecPath, env);
}
