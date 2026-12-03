import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { dirname, join } from 'path';
import yaml, { isMap, isScalar } from 'yaml';
import { PROJECT_ROOT } from './util/project-root.js';
import { resolveImcodesHome } from './util/windows-daemon-lock.js';
import { IMCODES_STATE_DIR_NAME, imcodesStateDir } from './util/imcodes-state-dir.js';
import { assertNotRealImcodesPathInTests } from './util/test-home-guard.js';
import { isDaemonAutoUpgradeDisabledByEnv } from '../shared/daemon-upgrade.js';

const DEFAULT_CONFIG_PATH = join(PROJECT_ROOT, 'config', 'default.yaml');
function userConfigPath(): string {
  return join(imcodesStateDir(), 'config.yaml');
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
    const parsed = parseConfigMapping(raw, configPath);
    const daemon = parsed.daemon;
    if (daemon !== undefined && daemon !== null) {
      if (!isPlainRecord(daemon)) {
        throw new Error(`Invalid YAML in ${configPath}: "daemon" must be a mapping`);
      }
      if (daemon.autoUpgrade === false) {
        configured = false;
      }
    }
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
 * unrelated keys and comments. Refuses malformed or non-mapping YAML files.
 */
export function setDaemonAutoUpgrade(enabled: boolean): DaemonAutoUpgradeStatus {
  const configPath = userConfigPath();
  assertNotRealImcodesPathInTests(configPath, 'config.yaml');

  let raw = '';
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const doc = raw.length > 0 ? yaml.parseDocument(raw) : new yaml.Document({});
  if (doc.errors.length > 0) {
    throw new Error(`Invalid YAML in ${configPath}: ${doc.errors[0]!.message}`);
  }
  if (doc.contents === null || doc.contents === undefined) {
    doc.contents = doc.createNode({ daemon: { autoUpgrade: enabled } });
  } else {
    if (!isMap(doc.contents)) {
      throw new Error(`Refusing to modify ${configPath}: root YAML value must be a mapping`);
    }
    const daemonNode = doc.get('daemon', true);
    const isEmptyDaemonScalar = isScalar(daemonNode) && daemonNode.value === null;
    if (daemonNode !== undefined && !isEmptyDaemonScalar && !isMap(daemonNode)) {
      throw new Error(`Refusing to modify ${configPath}: "daemon" must be a YAML mapping`);
    }
    if (isEmptyDaemonScalar) {
      doc.set('daemon', doc.createNode({ autoUpgrade: enabled }));
    } else {
      doc.setIn(['daemon', 'autoUpgrade'], enabled);
    }
  }

  const nextText = doc.toString();
  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, nextText, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, configPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* best-effort cleanup */ }
    throw err;
  }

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
  } catch {
    liveAutoUpgradeCache = null;
  }

  return getDaemonAutoUpgradeStatus();
}

/**
 * Synchronously check whether `daemon.autoUpgrade` is disabled in user
 * config.yaml, caching by file inode/size/nanosecond timestamps so daemon hot
 * paths pick up live CLI toggles without restarting or paying repeated parses.
 */
export function isDaemonAutoUpgradeDisabledByConfigSync(): boolean {
  const configPath = userConfigPath();
  let statKey: string;
  try {
    const stat = statSync(configPath, { bigint: true });
    statKey = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      liveAutoUpgradeCache = null;
      return false;
    }
    return liveAutoUpgradeCache?.path === configPath
      ? liveAutoUpgradeCache.configDisabled
      : getLoadedConfig()?.daemon?.autoUpgrade === false;
  }

  if (liveAutoUpgradeCache && liveAutoUpgradeCache.path === configPath && liveAutoUpgradeCache.statKey === statKey) {
    return liveAutoUpgradeCache.configDisabled;
  }

  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = yaml.parse(raw);
    const daemon = isPlainRecord(parsed) && isPlainRecord(parsed.daemon) ? parsed.daemon : null;
    const configDisabled = daemon?.autoUpgrade === false;
    liveAutoUpgradeCache = { path: configPath, statKey, configDisabled };
    return configDisabled;
  } catch {
    return liveAutoUpgradeCache?.path === configPath
      ? liveAutoUpgradeCache.configDisabled
      : getLoadedConfig()?.daemon?.autoUpgrade === false;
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
}

/**
 * Synchronously return the already-loaded config, or null if loadConfig() has
 * not run yet. Use on hot paths that must not add async file I/O (the daemon
 * loads config once at startup, so it is cached by the time these run).
 */
export function getLoadedConfig(): Config | null {
  return cachedConfig;
}
