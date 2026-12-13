import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { dirname, isAbsolute, join, resolve } from 'path';
import yaml, { isMap, isPair, isScalar } from 'yaml';
import { PROJECT_ROOT } from './util/project-root.js';
import { resolveImcodesHome } from './util/windows-daemon-lock.js';
import { IMCODES_STATE_DIR_NAME, imcodesStateDir } from './util/imcodes-state-dir.js';
import { assertNotRealImcodesPathInTests } from './util/test-home-guard.js';
import { isDaemonAutoUpgradeDisabledByEnv } from '../shared/daemon-upgrade.js';

const DEFAULT_CONFIG_PATH = join(PROJECT_ROOT, 'config', 'default.yaml');
function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(imcodesStateDir(env), 'config.yaml');
}

export interface Config {
  daemon: {
    pollInterval: number;
    signalCheckInterval: number;
    streamFps: number;
    streamIdleFps: number;
    maxRestarts: number;
    restartWindow: number;
    heartbeatInterval: number;
    reconnectBase: number;
    reconnectMax: number;
    /** When false, the daemon refuses server-driven auto-upgrades (manual
     *  upgrades and explicitly confirmed server upgrades still work). The
     *  shipped default is true; installations can opt out explicitly. */
    autoUpgrade: boolean;
    /** Optional custom base directory for daemon git worktrees. */
    worktreesRoot?: string;
  };
  agents: {
    defaultType: string;
    supportedTypes: string[];
  };
  sessions: {
    storePath: string;
    signalDir: string;
  };
  projects: {
    storePath: string;
  };
  autofix: {
    defaultCoder: string;
    defaultAuditor: string;
    maxDiscussionRounds: number;
    autoMerge: boolean;
  };
  tracker: {
    type: 'github' | 'gitlab';
    apiUrl: string;
    tokenEnv: string;
    repo: string;
    projectId: string;
    baseBranch: string;
  };
  memory: {
    claudeMemUrl: string;
    mem0Url?: string;
    embeddingMode?: string;
  };
  cf?: {
    workerUrl?: string;
    apiKey?: string;
    credentialsPath: string;
  };
  log: {
    level: string;
    pretty: boolean;
  };
}

/** Expand ${ENV_VAR} and ${ENV_VAR:-default} patterns in string values */
function expandEnvVars(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (_, expr) => {
    const [name, fallback] = expr.split(':-');
    return process.env[name.trim()] ?? fallback ?? '';
  });
}

function expandConfig(obj: unknown): unknown {
  if (typeof obj === 'string') return expandEnvVars(obj);
  if (Array.isArray(obj)) return obj.map(expandConfig);
  if (obj && typeof obj === 'object') {
    return Object.fromEntries(
      Object.entries(obj as Record<string, unknown>).map(([k, v]) => [k, expandConfig(v)]),
    );
  }
  return obj;
}

function expandPaths(obj: unknown): unknown {
  // `~/.imcodes/...` names the state directory, which IMCODES_HOME relocates.
  const stateDirPrefix = `~/${IMCODES_STATE_DIR_NAME}`;
  if (typeof obj === 'string' && (obj === stateDirPrefix || obj.startsWith(`${stateDirPrefix}/`))) {
    return join(imcodesStateDir(), obj.slice(stateDirPrefix.length));
  }
  if (typeof obj === 'string' && obj.startsWith('~/')) {
    return join(homedir(), obj.slice(2));
  }
  if (Array.isArray(obj)) return obj.map(expandPaths);
  if (obj && typeof obj === 'object') {
    return Object.fromEntries(
      Object.entries(obj as Record<string, unknown>).map(([k, v]) => [k, expandPaths(v)]),
    );
  }
  return obj;
}

function deepMerge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const result = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && result[k] && typeof result[k] === 'object') {
      result[k] = deepMerge(result[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      result[k] = v;
    }
  }
  return result;
}

let cachedConfig: Config | null = null;
let liveAutoUpgradeCache: { path: string; statKey: string; configDisabled: boolean } | null = null;
let invalidAutoUpgradeStatCache: { path: string; statKey: string } | null = null;
let liveWorktreesRootCache: { path: string; statKey: string; configured: string | null } | null = null;
let invalidWorktreesRootStatCache: { path: string; statKey: string } | null = null;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseConfigMapping(raw: string, configPath: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = yaml.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid YAML in ${configPath}: ${message}`);
  }
  if (parsed === null || parsed === undefined) return {};
  if (!isPlainRecord(parsed)) {
    throw new Error(`Refusing to use ${configPath}: root YAML value must be a mapping`);
  }
  return parsed;
}

/**
 * Parse and validate `config.yaml` root + `daemon` mapping shape and return
 * whether `daemon.autoUpgrade` is configured as enabled (`true` when omitted,
 * empty, or not literally `false`). Shared by CLI status and live daemon sync.
 */
function readConfiguredAutoUpgradeFromYaml(raw: string, configPath: string): boolean {
  const doc = yaml.parseDocument(raw);
  if (doc.errors.length > 0) {
    throw new Error(`Invalid YAML in ${configPath}: ${doc.errors[0]!.message}`);
  }
  const parsed = parseConfigMapping(raw, configPath);
  const daemon = parsed.daemon;
  if (daemon !== undefined && daemon !== null) {
    if (!isPlainRecord(daemon)) {
      throw new Error(`Invalid YAML in ${configPath}: "daemon" must be a mapping`);
    }
    if (daemon.autoUpgrade === false) {
      return false;
    }
  }
  return true;
}

export interface DaemonAutoUpgradeStatus {
  /** Effective state after combining config.yaml and IMCODES_DISABLE_AUTO_UPGRADE. */
  enabled: boolean;
  /** Value configured in user config.yaml (`daemon.autoUpgrade`, defaults to true). */
  configured: boolean;
  /** True when IMCODES_DISABLE_AUTO_UPGRADE overrides config.yaml to off. */
  disabledByEnv: boolean;
  /** Resolved path to user config.yaml. */
  configPath: string;
}

/**
 * Inspect whether daemon automatic upgrades are enabled in user config.yaml and
 * whether `IMCODES_DISABLE_AUTO_UPGRADE` overrides it. Fails on malformed YAML.
 */
export function getDaemonAutoUpgradeStatus(): DaemonAutoUpgradeStatus {
  const configPath = userConfigPath();
  const disabledByEnv = isDaemonAutoUpgradeDisabledByEnv();
  let configured = true;
  try {
    const raw = readFileSync(configPath, 'utf8');
    configured = readConfiguredAutoUpgradeFromYaml(raw, configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  return {
    enabled: configured && !disabledByEnv,
    configured,
    disabledByEnv,
    configPath,
  };
}

/**
 * Atomically update `daemon.autoUpgrade` in user config.yaml while preserving
 * unrelated keys, comments, and existing file permissions (new files default
 * to `0o600`). Refuses malformed or non-mapping YAML files.
 */
function mutateDaemonConfigKey(
  configPath: string,
  key: 'autoUpgrade' | 'worktreesRoot',
  value: boolean | string | undefined,
): void {
  assertNotRealImcodesPathInTests(configPath, 'config.yaml');

  let raw = '';
  let existingMode: number | null = null;
  try {
    raw = readFileSync(configPath, 'utf8');
    existingMode = statSync(configPath).mode & 0o777;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
    if (value === undefined) return;
  }

  const doc = raw.length > 0 ? yaml.parseDocument(raw) : new yaml.Document({});
  if (doc.errors.length > 0) {
    throw new Error(`Invalid YAML in ${configPath}: ${doc.errors[0]!.message}`);
  }
  if (doc.contents === null || doc.contents === undefined) {
    if (value === undefined) return;
    doc.contents = doc.createNode({ daemon: { [key]: value } });
  } else {
    if (!isMap(doc.contents)) {
      throw new Error(`Refusing to modify ${configPath}: root YAML value must be a mapping`);
    }
    const daemonNode = doc.get('daemon', true);
    const isEmptyDaemonScalar = isScalar(daemonNode) && daemonNode.value === null;
    if (daemonNode !== undefined && !isEmptyDaemonScalar && !isMap(daemonNode)) {
      throw new Error(`Refusing to modify ${configPath}: "daemon" must be a YAML mapping`);
    }
    if (value === undefined) {
      if (isMap(daemonNode)) {
        doc.deleteIn(['daemon', key]);
      } else {
        return;
      }
    } else if (isEmptyDaemonScalar) {
      const nextDaemonMap = doc.createNode({ [key]: value });
      if (daemonNode.commentBefore) nextDaemonMap.commentBefore = daemonNode.commentBefore;
      if (daemonNode.spaceBefore) nextDaemonMap.spaceBefore = daemonNode.spaceBefore;
      const daemonPair = doc.contents.items.find(
        (item) => isPair(item) && isScalar(item.key) && item.key.value === 'daemon',
      );
      if (daemonPair && isScalar(daemonPair.key) && daemonNode.comment) {
        daemonPair.key.comment = daemonPair.key.comment
          ? `${daemonPair.key.comment}; ${daemonNode.comment.trimStart()}`
          : daemonNode.comment;
      } else if (daemonNode.comment) {
        nextDaemonMap.commentBefore = nextDaemonMap.commentBefore
          ? `${daemonNode.comment}\n${nextDaemonMap.commentBefore}`
          : daemonNode.comment;
      }
      if (daemonPair) {
        daemonPair.value = nextDaemonMap;
      } else {
        doc.set('daemon', nextDaemonMap);
      }
    } else {
      doc.setIn(['daemon', key], value);
    }
  }

  const nextText = doc.toString();
  const targetMode = existingMode ?? 0o600;
  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, nextText, { encoding: 'utf8', mode: targetMode });
    chmodSync(tmpPath, targetMode);
    renameSync(tmpPath, configPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

export function setDaemonAutoUpgrade(enabled: boolean): DaemonAutoUpgradeStatus {
  const configPath = userConfigPath();
  mutateDaemonConfigKey(configPath, 'autoUpgrade', enabled);

  if (cachedConfig) {
    cachedConfig = {
      ...cachedConfig,
      daemon: {
        ...cachedConfig.daemon,
        autoUpgrade: enabled,
      },
    };
  }
  try {
    const stat = statSync(configPath, { bigint: true });
    liveAutoUpgradeCache = {
      path: configPath,
      statKey: `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      configDisabled: !enabled,
    };
    invalidAutoUpgradeStatCache = null;
  } catch {
    liveAutoUpgradeCache = null;
    invalidAutoUpgradeStatCache = null;
  }

  return getDaemonAutoUpgradeStatus();
}

export interface DaemonWorktreesRootStatus {
  /** Effective worktrees root after env override, config.yaml, and default state dir. */
  effectiveRoot: string;
  /** Validated configured value from `daemon.worktreesRoot` in config.yaml, or null when unset. */
  configured: string | null;
  /** Resolved `IMCODES_WORKTREES_ROOT` environment override, or null when unset. */
  envOverride: string | null;
  /** Default worktrees directory under `imcodesStateDir(env)`. */
  defaultRoot: string;
  /** Precedence source supplying `effectiveRoot`. */
  source: 'env' | 'config' | 'default';
  /** True when `IMCODES_WORKTREES_ROOT` overrides `daemon.worktreesRoot`. */
  overriddenByEnv: boolean;
  /** Resolved path to user config.yaml. */
  configPath: string;
}

/** Expand `~/.imcodes` and `~/` prefixes in a user-supplied path against `env`. */
export function expandUserStatePath(rawPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const trimmed = rawPath.trim();
  const stateDirPrefix = `~/${IMCODES_STATE_DIR_NAME}`;
  if (trimmed === stateDirPrefix || trimmed.startsWith(`${stateDirPrefix}/`)) {
    return join(imcodesStateDir(env), trimmed.slice(stateDirPrefix.length));
  }
  const home = (process.platform === 'win32' ? env.USERPROFILE?.trim() : env.HOME?.trim()) || homedir();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/')) return join(home, trimmed.slice(2));
  return trimmed;
}

function validateWorktreesRootCandidate(
  rawPath: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { checkExistingOnly?: boolean } = {},
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('daemon.worktreesRoot must not be empty');
  }
  const expanded = expandUserStatePath(trimmed, env);
  if (!isAbsolute(expanded)) {
    throw new Error(`daemon.worktreesRoot must be an absolute path (or ~/...): ${rawPath}`);
  }
  const resolved = resolve(expanded);
  try {
    const stat = lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink worktreesRoot: ${resolved}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`worktreesRoot exists and is not a directory: ${resolved}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
    if (!options.checkExistingOnly) {
      assertNotRealImcodesPathInTests(resolved, 'worktreesRoot');
      mkdirSync(resolved, { recursive: true });
      const created = lstatSync(resolved);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error(`Created worktreesRoot is not a canonical directory: ${resolved}`);
      }
    }
  }
  return resolved;
}

function readConfiguredWorktreesRootFromYaml(
  raw: string,
  configPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const doc = yaml.parseDocument(raw);
  if (doc.errors.length > 0) {
    throw new Error(`Invalid YAML in ${configPath}: ${doc.errors[0]!.message}`);
  }
  const parsed = parseConfigMapping(raw, configPath);
  const daemon = parsed.daemon;
  if (daemon !== undefined && daemon !== null) {
    if (!isPlainRecord(daemon)) {
      throw new Error(`Invalid YAML in ${configPath}: "daemon" must be a mapping`);
    }
    const rawValue = daemon.worktreesRoot;
    if (rawValue === undefined || rawValue === null) return null;
    if (typeof rawValue !== 'string') {
      throw new Error(`Invalid YAML in ${configPath}: "daemon.worktreesRoot" must be a string`);
    }
    if (rawValue.trim().length === 0) return null;
    return validateWorktreesRootCandidate(rawValue, env, { checkExistingOnly: true });
  }
  return null;
}

/**
 * Inspect `daemon.worktreesRoot` in user config.yaml along with `IMCODES_WORKTREES_ROOT`
 * and the default state-directory path. Fails on malformed YAML or invalid root shapes.
 */
export function getWorktreesRootStatus(env: NodeJS.ProcessEnv = process.env): DaemonWorktreesRootStatus {
  const configPath = userConfigPath(env);
  const defaultRoot = resolve(join(imcodesStateDir(env), 'worktrees'));
  const rawEnv = env.IMCODES_WORKTREES_ROOT?.trim();
  const envOverride = rawEnv ? resolve(expandUserStatePath(rawEnv, env)) : null;

  let configured: string | null = null;
  try {
    const raw = readFileSync(configPath, 'utf8');
    configured = readConfiguredWorktreesRootFromYaml(raw, configPath, env);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const effectiveRoot = envOverride ?? configured ?? defaultRoot;
  const source: DaemonWorktreesRootStatus['source'] = envOverride ? 'env' : configured ? 'config' : 'default';
  return {
    effectiveRoot,
    configured,
    envOverride,
    defaultRoot,
    source,
    overriddenByEnv: Boolean(envOverride && configured && envOverride !== configured),
    configPath,
  };
}

/**
 * Atomically set or reset (`null`) `daemon.worktreesRoot` in user config.yaml while
 * preserving unrelated keys, comments, and existing file permissions. When setting a path,
 * ensures a canonical non-symlink directory exists on disk.
 */
export function setDaemonWorktreesRoot(
  targetPath: string | null,
  env: NodeJS.ProcessEnv = process.env,
): DaemonWorktreesRootStatus {
  const configPath = userConfigPath(env);
  const resolvedTarget = targetPath === null ? undefined : validateWorktreesRootCandidate(targetPath, env);
  if (resolvedTarget !== undefined) {
    assertNotRealImcodesPathInTests(resolvedTarget, 'worktreesRoot');
  }

  mutateDaemonConfigKey(configPath, 'worktreesRoot', resolvedTarget);

  if (cachedConfig && configPath === userConfigPath()) {
    const nextDaemon = { ...cachedConfig.daemon };
    if (resolvedTarget === undefined) {
      delete nextDaemon.worktreesRoot;
    } else {
      nextDaemon.worktreesRoot = resolvedTarget;
    }
    cachedConfig = { ...cachedConfig, daemon: nextDaemon };
  }

  try {
    const stat = statSync(configPath, { bigint: true });
    liveWorktreesRootCache = {
      path: configPath,
      statKey: `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      configured: resolvedTarget ?? null,
    };
    invalidWorktreesRootStatCache = null;
  } catch {
    liveWorktreesRootCache = null;
    invalidWorktreesRootStatCache = null;
  }

  return getWorktreesRootStatus(env);
}

/**
 * Synchronously resolve `daemon.worktreesRoot` from `join(imcodesStateDir(env), 'config.yaml')`,
 * cached by file inode/size/nanosecond timestamps so daemon hot paths pick up live CLI edits
 * without restarting. Invalid YAML/shapes preserve the last valid configured path for that file.
 */
export function getWorktreesRootConfigStatusSync(env: NodeJS.ProcessEnv = process.env): string | null {
  const configPath = userConfigPath(env);
  const fallbackConfigured = (): string | null => {
    if (liveWorktreesRootCache?.path === configPath) return liveWorktreesRootCache.configured;
    if (configPath === userConfigPath() && typeof cachedConfig?.daemon?.worktreesRoot === 'string') {
      try {
        return validateWorktreesRootCandidate(cachedConfig.daemon.worktreesRoot, env, { checkExistingOnly: true });
      } catch {
        return null;
      }
    }
    return null;
  };

  let statKey: string;
  try {
    const stat = statSync(configPath, { bigint: true });
    statKey = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      liveWorktreesRootCache = null;
      invalidWorktreesRootStatCache = null;
      return null;
    }
    return fallbackConfigured();
  }

  if (liveWorktreesRootCache && liveWorktreesRootCache.path === configPath && liveWorktreesRootCache.statKey === statKey) {
    return liveWorktreesRootCache.configured;
  }
  if (invalidWorktreesRootStatCache && invalidWorktreesRootStatCache.path === configPath && invalidWorktreesRootStatCache.statKey === statKey) {
    return fallbackConfigured();
  }

  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch {
    return fallbackConfigured();
  }

  try {
    const configured = readConfiguredWorktreesRootFromYaml(raw, configPath, env);
    liveWorktreesRootCache = { path: configPath, statKey, configured };
    invalidWorktreesRootStatCache = null;
    return configured;
  } catch {
    invalidWorktreesRootStatCache = { path: configPath, statKey };
    return fallbackConfigured();
  }
}

/**
 * Synchronously check whether `daemon.autoUpgrade` is disabled in user
 * config.yaml, caching by file inode/size/nanosecond timestamps so daemon hot
 * paths pick up live CLI toggles without restarting or paying repeated parses.
 * Invalid YAML or invalid config shapes preserve the last valid value (or the
 * startup config cache) instead of silently enabling automatic upgrades.
 */
export function isDaemonAutoUpgradeDisabledByConfigSync(): boolean {
  const configPath = userConfigPath();
  const fallbackDisabled = (): boolean => (
    liveAutoUpgradeCache?.path === configPath
      ? liveAutoUpgradeCache.configDisabled
      : getLoadedConfig()?.daemon?.autoUpgrade === false
  );

  let statKey: string;
  try {
    const stat = statSync(configPath, { bigint: true });
    statKey = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      liveAutoUpgradeCache = null;
      invalidAutoUpgradeStatCache = null;
      return false;
    }
    return fallbackDisabled();
  }

  if (liveAutoUpgradeCache && liveAutoUpgradeCache.path === configPath && liveAutoUpgradeCache.statKey === statKey) {
    return liveAutoUpgradeCache.configDisabled;
  }
  if (invalidAutoUpgradeStatCache && invalidAutoUpgradeStatCache.path === configPath && invalidAutoUpgradeStatCache.statKey === statKey) {
    return fallbackDisabled();
  }

  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch {
    // Transient read failure (e.g. EBUSY/EAGAIN) must not stamp this statKey
    // into the cache; preserve the last valid value and retry on the next check.
    return fallbackDisabled();
  }

  try {
    const configDisabled = !readConfiguredAutoUpgradeFromYaml(raw, configPath);
    liveAutoUpgradeCache = { path: configPath, statKey, configDisabled };
    invalidAutoUpgradeStatCache = null;
    return configDisabled;
  } catch {
    invalidAutoUpgradeStatCache = { path: configPath, statKey };
    return fallbackDisabled();
  }
}

export async function loadConfig(): Promise<Config> {
  if (cachedConfig) return cachedConfig;

  const defaultRaw = await readFile(DEFAULT_CONFIG_PATH, 'utf8');
  let config = yaml.parse(defaultRaw) as Record<string, unknown>;

  // Map server section to cf on defaults before user merge
  if (config.server) {
    const s = config.server as Record<string, unknown>;
    config.cf = {
      workerUrl: s.cfWorkerUrl,
      apiKey: s.cfApiKey ?? s.apiKey,
      credentialsPath: s.credentialsPath ?? join(resolveImcodesHome(), 'server.json'),
    };
    delete config.server;
  }

  try {
    const userRaw = await readFile(userConfigPath(), 'utf8');
    const userConfig = yaml.parse(userRaw) as Record<string, unknown>;
    if (userConfig) config = deepMerge(config, userConfig);
  } catch {
    // No user config — use defaults
  }

  config = expandConfig(config) as Record<string, unknown>;
  config = expandPaths(config) as Record<string, unknown>;

  cachedConfig = config as unknown as Config;
  return cachedConfig;
}

export function resetConfigCache(): void {
  cachedConfig = null;
  liveAutoUpgradeCache = null;
  invalidAutoUpgradeStatCache = null;
  liveWorktreesRootCache = null;
  invalidWorktreesRootStatCache = null;
}

/**
 * Synchronously return the already-loaded config, or null if loadConfig() has
 * not run yet. Use on hot paths that must not add async file I/O (the daemon
 * loads config once at startup, so it is cached by the time these run).
 */
export function getLoadedConfig(): Config | null {
  return cachedConfig;
}
