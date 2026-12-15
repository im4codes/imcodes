import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import {
  AGENT_SKILL_FILE_NAME,
  AGENT_SKILL_OP_PHASE,
  AGENT_SKILLS_ACTION,
  AGENT_SKILLS_CLI_PACKAGE,
  AGENT_SKILLS_ERROR,
  AGENT_SKILLS_LIMITS,
  AGENT_SKILLS_LOCK_FILE_SEGMENTS,
  AGENT_SKILLS_MSG,
  AGENT_SKILLS_PROJECT_LOCK_FILE,
  AGENT_SKILLS_PROJECT_ROOT_SEGMENTS,
  AGENT_SKILLS_USER_ROOT_SEGMENTS,
  PROJECT_AGENT_SKILL_DISPLAY_ROOTS,
  USER_AGENT_SKILL_DISPLAY_ROOTS,
  isAgentSkillBinName,
  isAgentSkillName,
  readAgentSkillsRunRequest,
  type AgentSkillActiveOp,
  type AgentSkillEntry,
  type AgentSkillOpPhase,
  type AgentSkillsAction,
  type AgentSkillsError,
  type AgentSkillsRunRequest,
} from '../../shared/agent-skills.js';
import {
  deduplicateAgentSkills,
  isTopLevelAgentSkillEntry,
  parseAgentSkillMarkers,
  parseAgentSkillReference,
  resolveAgentSkillReference,
} from '../../shared/agent-skill-references.js';
import { resolveNpmCliJs } from '../util/npm-cli-paths.mjs';
import { killProcessTree } from '../util/kill-process-tree.js';
import { getSkillRegistryManagementSnapshot } from '../context/skill-registry.js';
import { assertSafeRegistryPayloadPathSync } from '../context/managed-skill-path.js';
import type { SkillLayer } from '../../shared/skill-store.js';
import {
  INSTALLER_MIRROR_NPM_REGISTRY,
  INSTALLER_PROBE_URL,
} from '../../shared/installer-contract.js';
import {
  hasExplicitNpmRegistryEnv,
  NPM_REGISTRY_ENV_KEYS,
  OFFICIAL_NPM_REGISTRY,
  readExplicitNpmRegistry,
  resolveConfiguredNpmRegistryOverride,
} from '../../shared/npm-registry.js';
import { readEnvCaseInsensitive, type ProxyTransportHooks } from '../node/cli-install-helpers.js';
import {
  runAgentSkillsNative,
  type HostLookupFn,
  type HttpsRequestFn,
  type NativeFsOps,
} from './agent-skills-native.js';

/** A SKILL.md larger than this is not read for its description. */
const MAX_SKILL_FILE_BYTES = 256 * 1024;

const SKILL_CONTENT_START = '[skill:';

async function validateRegistryPayloadPath(
  path: string,
  layer: SkillLayer,
  context: { homeDir: string; projectDir?: string },
): Promise<{ candidatePath: string; realPath: string } | undefined> {
  try {
    let candidatePath = path;
    if ((await stat(path)).isDirectory()) {
      candidatePath = join(path, AGENT_SKILL_FILE_NAME);
    }
    const asserted = assertSafeRegistryPayloadPathSync({
      path: candidatePath,
      layer,
      homeDir: context.homeDir,
      projectDir: context.projectDir,
      maxBytes: MAX_SKILL_FILE_BYTES,
    });
    return { candidatePath, realPath: asserted.realPath };
  } catch {
    return undefined;
  }
}

export interface AgentSkillExpansion {
  text: string;
  unresolved: string[];
  expanded: string[];
}

export { resolveAgentSkillReference };

function firstString(record: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
}

function firstNestedString(record: Record<string, unknown>, outerKey: string, innerKey: string, max: number): string | undefined {
  const outer = record[outerKey];
  if (!outer || typeof outer !== 'object' || Array.isArray(outer)) return undefined;
  return firstString(outer as Record<string, unknown>, innerKey, max);
}

function cleanMarkdownHeading(raw: string): string {
  let s = raw.trim();
  s = s.replace(/\s+#+$/u, '').trim();
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1').trim();
  if (s.length >= 2 && s.startsWith('`') && s.endsWith('`')) {
    s = s.slice(1, -1).trim();
  }
  return s.replace(/\s+/gu, ' ').trim();
}

function extractFirstMarkdownH1(body: string, skillName?: string): string | undefined {
  let inFence = false;
  let fenceChar = '';
  let fenceLength = 0;
  for (const line of body.split(/\r?\n/u)) {
    const fenceMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const markerChar = marker[0]!;
      const rest = fenceMatch[2] ?? '';
      if (!inFence) {
        if (markerChar === '`' && rest.includes('`')) {
          continue;
        }
        inFence = true;
        fenceChar = markerChar;
        fenceLength = marker.length;
      } else if (markerChar === fenceChar && marker.length >= fenceLength && rest.trim() === '') {
        inFence = false;
        fenceChar = '';
        fenceLength = 0;
      }
      continue;
    }
    if (inFence) continue;
    const h1 = /^#\s+(.+)$/u.exec(line);
    if (!h1) continue;
    const cleaned = cleanMarkdownHeading(h1[1]!);
    if (!cleaned) continue;
    if (skillName) {
      const cmp = cleaned.replace(/^\/+/u, '').toLocaleLowerCase();
      if (cmp === skillName.trim().toLocaleLowerCase()) return undefined;
    }
    return cleaned.slice(0, AGENT_SKILLS_LIMITS.TITLE_CHARS);
  }
  return undefined;
}

function normalizeFrontMatterTitle(raw: string | undefined, skillName?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = cleanMarkdownHeading(raw);
  if (!cleaned) return undefined;
  if (skillName && cleaned.replace(/^\/+/u, '').toLocaleLowerCase() === skillName.trim().toLocaleLowerCase()) {
    return undefined;
  }
  return cleaned.slice(0, AGENT_SKILLS_LIMITS.TITLE_CHARS);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isAgentSkillBinName) : [];
}

/** `requires.bins` under `metadata`, or under OpenClaw's `metadata.openclaw`. */
function requiredBins(frontMatter: Record<string, unknown>): string[] {
  const metadata = frontMatter.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return [];
  const record = metadata as Record<string, unknown>;
  const openclaw = record.openclaw && typeof record.openclaw === 'object' ? record.openclaw as Record<string, unknown> : {};
  const requires = (candidate: unknown) => (candidate && typeof candidate === 'object'
    ? stringList((candidate as Record<string, unknown>).bins)
    : []);
  return [...new Set([...requires(record.requires), ...requires(openclaw.requires)])];
}

/**
 * The description and required commands from a SKILL.md frontmatter.
 * Third-party skills carry keys of their own, so only these are read and
 * nothing else about the file is judged here: the agents that load it decide
 * what it means.
 */
async function readFrontMatter(
  skillDirectory: string,
  skillName?: string,
): Promise<{ description: string; bins: string[]; title?: string; author?: string }> {
  const none = { description: '', bins: [] };
  try {
    const path = join(skillDirectory, AGENT_SKILL_FILE_NAME);
    const facts = await stat(path);
    if (!facts.isFile() || facts.size > MAX_SKILL_FILE_BYTES) return none;
    const text = await readFile(path, 'utf8');
    const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
    let record: Record<string, unknown> = {};
    let body = text;
    if (match) {
      body = text.slice(match[0].length);
      const value = parseDocument(match[1], { prettyErrors: false }).toJS({ maxAliasCount: 0 }) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        record = value as Record<string, unknown>;
      }
    }
    const fmTitle = firstString(record, 'title', AGENT_SKILLS_LIMITS.TITLE_CHARS)
      ?? firstString(record, 'displayName', AGENT_SKILLS_LIMITS.TITLE_CHARS)
      ?? firstNestedString(record, 'metadata', 'title', AGENT_SKILLS_LIMITS.TITLE_CHARS);
    const title = normalizeFrontMatterTitle(fmTitle, skillName) ?? extractFirstMarkdownH1(body, skillName);
    const author = firstString(record, 'author', AGENT_SKILLS_LIMITS.AUTHOR_CHARS)
      ?? firstNestedString(record, 'metadata', 'author', AGENT_SKILLS_LIMITS.AUTHOR_CHARS);
    return {
      description: firstString(record, 'description', AGENT_SKILLS_LIMITS.DESCRIPTION_CHARS) ?? '',
      bins: requiredBins(record),
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
    };
  } catch {
    return none;
  }
}

/** Whether `name` is a command on this daemon's PATH (PATHEXT on Windows). */
export async function hasCommand(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const extensions = platform === 'win32'
    ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)]
    : [''];
  for (const directory of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      try {
        await access(join(directory, `${name}${extension}`), platform === 'win32' ? constants.F_OK : constants.X_OK);
        return true;
      } catch {
        // not here
      }
    }
  }
  return false;
}

async function readLockFile(lockPath: string): Promise<Record<string, Record<string, unknown>>> {
  try {
    const value = JSON.parse(await readFile(lockPath, 'utf8')) as unknown;
    const skills = (value as { skills?: unknown } | null)?.skills;
    return skills && typeof skills === 'object' && !Array.isArray(skills)
      ? skills as Record<string, Record<string, unknown>>
      : {};
  } catch {
    return {};
  }
}

function isUnderDir(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function isExternalAgentDisplayPath(displayPath: string | undefined): boolean {
  if (!displayPath) return false;
  const normalized = displayPath.trim().replace(/\\/gu, '/');
  for (const root of USER_AGENT_SKILL_DISPLAY_ROOTS) {
    if (root === '~/.imcodes/skills') continue;
    if (normalized === root || normalized.startsWith(`${root}/`)) return true;
  }
  for (const root of PROJECT_AGENT_SKILL_DISPLAY_ROOTS) {
    if (root === '.imc/skills') continue;
    if (normalized === root || normalized.startsWith(`${root}/`)) return true;
  }
  return false;
}

interface AgentSkillExpandTarget {
  path: string;
  layer: SkillLayer;
}

interface AgentSkillScanResult {
  skills: AgentSkillEntry[];
  targetByEntry: WeakMap<AgentSkillEntry, AgentSkillExpandTarget>;
}

/**
 * Every skill across project and user agent skill directories (plus IM.codes
 * registry entries): a directory (or symlink/junction resolving inside
 * homeDir/projectDir) holding a SKILL.md that resolves inside that skill
 * directory. Pure offline filesystem scan (never spawns `npx`).
 */
async function listAgentSkillsInternal(
  homeDir: string,
  context: { projectDir?: string },
  topLevelOnly: boolean,
): Promise<AgentSkillScanResult> {
  const resolvedHome = resolve(homeDir);
  const realHome = await realpath(resolvedHome).catch(() => resolvedHome);
  const userLockPromise = readLockFile(join(homeDir, ...AGENT_SKILLS_LOCK_FILE_SEGMENTS));

  const projectDir = context.projectDir?.trim() ? resolve(context.projectDir.trim()) : undefined;
  const realProjectPromise = projectDir ? realpath(projectDir).catch(() => projectDir) : Promise.resolve(undefined);
  const projectLockPromise = projectDir ? readLockFile(join(projectDir, AGENT_SKILLS_PROJECT_LOCK_FILE)) : Promise.resolve({});

  const [userLock, realProject, projectLock] = await Promise.all([userLockPromise, realProjectPromise, projectLockPromise]);

  const commandCache = new Map<string, Promise<boolean>>();
  const checkCommand = (bin: string): Promise<boolean> => {
    let pending = commandCache.get(bin);
    if (!pending) {
      pending = hasCommand(bin);
      commandCache.set(bin, pending);
    }
    return pending;
  };

  const skills: AgentSkillEntry[] = [];
  const targetByEntry = new WeakMap<AgentSkillEntry, AgentSkillExpandTarget>();
  const seenRealDirs = new Set<string>();
  const seenRealFiles = new Set<string>();
  const seenScopeNames = new Set<string>();

  interface ScanRootSpec {
    scope: 'project' | 'user';
    layer: 'project_escape_hatch' | 'user_default';
    rootPath: string;
    realScopeRoot: string;
    displayPrefix: string;
    lock: Record<string, Record<string, unknown>>;
  }

  const scanSpecs: ScanRootSpec[] = [];
  if (projectDir && realProject) {
    for (const segments of AGENT_SKILLS_PROJECT_ROOT_SEGMENTS) {
      scanSpecs.push({
        scope: 'project',
        layer: 'project_escape_hatch',
        rootPath: join(projectDir, ...segments),
        realScopeRoot: realProject,
        displayPrefix: `${segments[0]}/${segments[1]}`,
        lock: projectLock,
      });
    }
  }
  for (const segments of AGENT_SKILLS_USER_ROOT_SEGMENTS) {
    scanSpecs.push({
      scope: 'user',
      layer: 'user_default',
      rootPath: join(resolvedHome, ...segments),
      realScopeRoot: realHome,
      displayPrefix: `~/${segments[0]}/${segments[1]}`,
      lock: userLock,
    });
  }

  // Read all candidate root directory listings concurrently for <20ms cold latency.
  const rootListings = await Promise.all(
    scanSpecs.map(async (spec) => {
      try {
        return await readdir(spec.rootPath);
      } catch {
        return [] as string[];
      }
    }),
  );

  for (let i = 0; i < scanSpecs.length; i++) {
    if (skills.length >= AGENT_SKILLS_LIMITS.SKILLS) break;
    const spec = scanSpecs[i]!;
    const names = rootListings[i]!.sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (skills.length >= AGENT_SKILLS_LIMITS.SKILLS) break;
      if (name.startsWith('.') || !isAgentSkillName(name)) continue;
      const scopeNameKey = `${spec.scope}\u0000${name.toLocaleLowerCase()}`;
      if (seenScopeNames.has(scopeNameKey)) continue;

      const directory = join(spec.rootPath, name);
      const skillFile = join(directory, AGENT_SKILL_FILE_NAME);
      let realDir: string;
      let realSkillFile: string;
      try {
        if (!(await stat(directory)).isDirectory()) continue;
        realDir = await realpath(directory);
        if (!isUnderDir(realDir, spec.realScopeRoot)) continue;
        if (seenRealDirs.has(realDir)) continue;
        if (!(await stat(skillFile)).isFile()) continue;
        realSkillFile = await realpath(skillFile);
        if (dirname(realSkillFile) !== realDir) continue;
        if (seenRealFiles.has(realSkillFile)) continue;
      } catch {
        continue;
      }

      const locked = spec.lock[name] ?? {};
      const frontMatter = await readFrontMatter(realDir, name);
      const missingBins: string[] = [];
      for (const bin of frontMatter.bins) {
        if (!(await checkCommand(bin))) missingBins.push(bin);
      }

      const entry: AgentSkillEntry = {
        name,
        description: frontMatter.description,
        ...(frontMatter.title ? { title: frontMatter.title } : {}),
        ...(frontMatter.author ? { author: frontMatter.author } : {}),
        layer: spec.layer,
        displayPath: `${spec.displayPrefix}/${name}`,
        uri: `skill://${spec.layer}/${encodeURIComponent(name)}`,
        ...(missingBins.length > 0 ? { missingBins } : {}),
        ...(firstString(locked, 'source', AGENT_SKILLS_LIMITS.SOURCE_CHARS) ? { source: firstString(locked, 'source', AGENT_SKILLS_LIMITS.SOURCE_CHARS) } : {}),
        ...(firstString(locked, 'sourceUrl', AGENT_SKILLS_LIMITS.SOURCE_CHARS) ? { sourceUrl: firstString(locked, 'sourceUrl', AGENT_SKILLS_LIMITS.SOURCE_CHARS) } : {}),
        ...(firstString(locked, 'installedAt', 40) ? { installedAt: firstString(locked, 'installedAt', 40) } : {}),
        ...(firstString(locked, 'updatedAt', 40) ? { updatedAt: firstString(locked, 'updatedAt', 40) } : {}),
      };
      seenScopeNames.add(scopeNameKey);
      seenRealDirs.add(realDir);
      seenRealFiles.add(realSkillFile);
      targetByEntry.set(entry, { path: skillFile, layer: spec.layer });
      skills.push(entry);
    }
  }

  try {
    const snapshot = getSkillRegistryManagementSnapshot({ projectDir: context.projectDir, homeDir });
    for (const entry of snapshot.entries) {
      // The picker is device-local: registry metadata without a validated local
      // payload inside scope must not be offered as an installable/expandable skill.
      if (!entry.path) continue;
      const payload = await validateRegistryPayloadPath(entry.path, entry.layer, {
        homeDir: resolvedHome,
        projectDir,
      });
      if (!payload) continue;
      if (seenRealFiles.has(payload.realPath)) continue;
      const name = entry.metadata.name?.trim() || entry.key;
      if (!name || skills.length >= AGENT_SKILLS_LIMITS.SKILLS * 2) break;
      const entryScope = entry.layer === 'project_escape_hatch' ? 'project' : 'user';
      const scopeNameKey = `${entryScope}\u0000${name.toLocaleLowerCase()}`;
      if (isExternalAgentDisplayPath(entry.displayPath) && seenScopeNames.has(scopeNameKey)) continue;

      const listed = { name, description: entry.metadata.description ?? '', layer: entry.layer, displayPath: entry.displayPath, uri: entry.uri } satisfies AgentSkillEntry;
      if (topLevelOnly && !isTopLevelAgentSkillEntry(listed)) continue;
      seenRealFiles.add(payload.realPath);
      targetByEntry.set(listed, { path: payload.candidatePath, layer: entry.layer });
      skills.push(listed);
    }
  } catch { /* registry is optional; local skills remain available */ }
  return { skills, targetByEntry };
}

/** List only the direct skills that the composer should offer. */
export async function listAgentSkills(homeDir: string = homedir(), context: { projectDir?: string } = {}): Promise<AgentSkillEntry[]> {
  return deduplicateAgentSkills((await listAgentSkillsInternal(homeDir, context, true)).skills);
}

/**
 * Expand composer `$$()` references using discovered agent skills and
 * validated registry entries on this daemon. The marker remains in the timeline
 * text; this copy is provider-bound and never logged. Repeated references are
 * removed after the first expansion so retries/queue drains cannot duplicate
 * a skill body in one prompt.
 */
export async function expandAgentSkillReferences(
  text: string,
  homeDir: string = homedir(),
  context: { projectDir?: string } = {},
): Promise<AgentSkillExpansion> {
  const markers = parseAgentSkillMarkers(text);
  if (markers.length === 0) return { text, unresolved: [], expanded: [] };
  // Expansion keeps compatibility with explicit legacy/nested references;
  // only the picker-facing list is narrowed to top-level entries.
  const { skills, targetByEntry } = await listAgentSkillsInternal(homeDir, context, false);
  const dedupedForBareFallback = deduplicateAgentSkills(skills);
  const resolvedHome = resolve(homeDir);
  const resolvedProject = context.projectDir?.trim() ? resolve(context.projectDir.trim()) : undefined;
  const unresolved: string[] = [];
  const expanded: string[] = [];
  const emitted = new Set<string>();
  const pattern = /\$\$\(([^()\r\n]{1,300})\)/gu;
  const result = [] as string[];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    const body = match[1]?.trim() ?? '';
    const reference = parseAgentSkillReference(body);
    if (!reference) continue;
    result.push(text.slice(last, index));
    last = index + match[0].length;
    const skill = resolveAgentSkillReference(reference, skills)
      ?? (!reference.source ? resolveAgentSkillReference(reference, dedupedForBareFallback) : undefined);
    if (!skill) {
      unresolved.push(body);
      result.push(match[0]);
      continue;
    }
    if (emitted.has(body)) continue;
    try {
      const target = targetByEntry.get(skill);
      if (!target) {
        unresolved.push(body);
        result.push(match[0]);
        continue;
      }
      const validated = assertSafeRegistryPayloadPathSync({
        path: target.path,
        layer: target.layer,
        homeDir: resolvedHome,
        projectDir: resolvedProject,
        maxBytes: MAX_SKILL_FILE_BYTES,
      });
      const content = await readFile(validated.realPath, 'utf8');
      if (!content.trim() || Buffer.byteLength(content, 'utf8') > MAX_SKILL_FILE_BYTES) {
        unresolved.push(body);
        result.push(match[0]);
        continue;
      }
      emitted.add(body);
      expanded.push(body);
      result.push(`\n${SKILL_CONTENT_START} ${skill.name}]\n${content.trim()}\n[/skill: ${skill.name}]`);
    } catch {
      unresolved.push(body);
      result.push(match[0]);
    }
  }
  result.push(text.slice(last));
  return { text: result.join(''), unresolved: [...new Set(unresolved)], expanded };
}

/** The CLI arguments for one request; the request is already validated. */
export function agentSkillsCliArguments(request: Omit<AgentSkillsRunRequest, 'type' | 'requestId'>): string[] {
  const names = request.names ?? [];
  switch (request.action) {
    case AGENT_SKILLS_ACTION.ADD:
      // Global, every detected agent linked, no prompt: the one install the
      // person asked for, on this machine, for this machine's user.
      return ['add', request.source!, ...names.flatMap((name) => ['--skill', name]), '--global', '--yes'];
    case AGENT_SKILLS_ACTION.UPDATE:
      return ['update', ...names, '--global', '--yes'];
    case AGENT_SKILLS_ACTION.REMOVE:
      return ['remove', ...names, '--global', '--yes'];
  }
  return [];
}

export type AgentSkillsCliRunner = (args: readonly string[]) => Promise<{ ok: boolean; output: string; error?: AgentSkillsError }>;

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, '').replace(/\r/gu, '');
}

function tail(text: string): string {
  const clean = stripAnsi(text).trim();
  return clean.length > AGENT_SKILLS_LIMITS.OUTPUT_CHARS ? clean.slice(-AGENT_SKILLS_LIMITS.OUTPUT_CHARS) : clean;
}

export interface AgentSkillsCliRunnerOptions {
  resolveNpmCli?: typeof resolveNpmCliJs;
  spawnImpl?: typeof spawn;
  env?: NodeJS.ProcessEnv;
  mirrorRegistry?: string;
  timeoutMs?: number;
  nowMs?: () => number;
  probeConnectivity?: (signal: AbortSignal) => Promise<boolean>;
  probeTimeoutMs?: number;
  probeCacheTtlMs?: number;
  fetchImpl?: typeof fetch;
}

const budgetAwareCliRunners = new WeakMap<
  AgentSkillsCliRunner,
  (args: readonly string[], budgetTimeoutMs: number, signal?: AbortSignal) => Promise<{ ok: boolean; output: string; error?: AgentSkillsError }>
>();

function stripRegistryEnvKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'npm_config_registry') continue;
    out[key] = value;
  }
  return out;
}

async function defaultProbeInstallerConnectivity(signal: AbortSignal, fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchFn(INSTALLER_PROBE_URL, {
      method: 'GET',
      redirect: 'manual',
      signal,
    });
    await res.body?.cancel?.().catch(() => {});
    return res.status === 204 || res.ok;
  } catch {
    return false;
  }
}

function isAbortCancelled(signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false;
  if (signal.reason === AGENT_SKILLS_ERROR.CANCELLED) return true;
  if (signal.reason && typeof signal.reason === 'object' && 'errorCode' in signal.reason) {
    return (signal.reason as { errorCode?: unknown }).errorCode === AGENT_SKILLS_ERROR.CANCELLED;
  }
  return false;
}

function runNpmSkillsOnce(
  npmCli: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  spawnFn: typeof spawn,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; output: string; error?: AgentSkillsError }> {
  if (signal?.aborted) {
    return Promise.resolve({
      ok: false,
      output: '',
      error: isAbortCancelled(signal) ? AGENT_SKILLS_ERROR.CANCELLED : AGENT_SKILLS_ERROR.TIMEOUT,
    });
  }
  if (timeoutMs <= 0) {
    return Promise.resolve({ ok: false, output: '', error: AGENT_SKILLS_ERROR.TIMEOUT });
  }
  return new Promise((resolveRun) => {
    const child = spawnFn(process.execPath, [npmCli, 'exec', '--yes', AGENT_SKILLS_CLI_PACKAGE, '--', ...args], {
      cwd: homedir(),
      env: { ...env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', DO_NOT_TRACK: '1', npm_config_update_notifier: 'false', npm_config_fund: 'false' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
      shell: false,
    });
    let output = '';
    const append = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.length > AGENT_SKILLS_LIMITS.OUTPUT_CHARS * 4) output = output.slice(-AGENT_SKILLS_LIMITS.OUTPUT_CHARS * 2);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    let settled = false;
    let terminating = false;
    let closed = false;
    let resolveClosed!: () => void;
    const closePromise = new Promise<void>((resolve) => { resolveClosed = resolve; });
    let timedOut = false;
    let cancelled = false;
    const finish = (res: { ok: boolean; output: string; error?: AgentSkillsError }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolveRun(res);
    };
    const terminateAndFinish = (errorCode: AgentSkillsError) => {
      if (settled || terminating) return;
      terminating = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const hasRealPid = typeof child.pid === 'number' && child.pid > 0;
      if (!hasRealPid) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish({ ok: false, output: tail(output), error: errorCode });
        return;
      }
      void (async () => {
        try {
          await killProcessTree(child, {
            ownsProcessGroup: process.platform !== 'win32',
            gracefulMs: 150,
          });
          if (!closed) {
            let reapTimer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              closePromise,
              new Promise<void>((resolve) => {
                reapTimer = setTimeout(resolve, 2_000);
                reapTimer.unref?.();
              }),
            ]);
            if (reapTimer) clearTimeout(reapTimer);
          }
        } finally {
          finish({ ok: false, output: tail(output), error: errorCode });
        }
      })();
    };
    const onAbort = () => {
      cancelled = isAbortCancelled(signal);
      timedOut = !cancelled;
      terminateAndFinish(cancelled ? AGENT_SKILLS_ERROR.CANCELLED : AGENT_SKILLS_ERROR.TIMEOUT);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      terminateAndFinish(AGENT_SKILLS_ERROR.TIMEOUT);
    }, timeoutMs);
    timer.unref?.();
    child.once('error', () => {
      closed = true;
      resolveClosed();
      if (!terminating) finish({ ok: false, output: tail(output), error: AGENT_SKILLS_ERROR.CLI_UNAVAILABLE });
    });
    child.once('close', (code) => {
      closed = true;
      resolveClosed();
      if (terminating) return;
      if (cancelled) finish({ ok: false, output: tail(output), error: AGENT_SKILLS_ERROR.CANCELLED });
      else if (timedOut) finish({ ok: false, output: tail(output), error: AGENT_SKILLS_ERROR.TIMEOUT });
      else if (code === 0) finish({ ok: true, output: tail(output) });
      else finish({ ok: false, output: tail(output), error: AGENT_SKILLS_ERROR.CLI_FAILED });
    });
  });
}

/**
 * Create an npm CLI fallback runner (`npm exec --yes skills@<pinned> -- ...`).
 * When no explicit `npm_config_registry` or `IMCODES_NPM_REGISTRY` is configured,
 * probes `INSTALLER_PROBE_URL` (bounded ~1.8s, cached ~5m):
 * - reachable -> official registry first, falling back to `INSTALLER_MIRROR_NPM_REGISTRY`.
 * - unreachable -> `INSTALLER_MIRROR_NPM_REGISTRY` first, falling back to official registry.
 */
export function createAgentSkillsCliRunner(options: AgentSkillsCliRunnerOptions = {}): AgentSkillsCliRunner {
  const resolveNpm = options.resolveNpmCli ?? resolveNpmCliJs;
  const spawnFn = options.spawnImpl ?? spawn;
  const mirrorRegistry = options.mirrorRegistry ?? INSTALLER_MIRROR_NPM_REGISTRY;
  const defaultTimeoutMs = options.timeoutMs ?? AGENT_SKILLS_LIMITS.RUN_TIMEOUT_MS;
  const now = options.nowMs ?? Date.now;
  const probeTimeoutMs = options.probeTimeoutMs ?? AGENT_SKILLS_LIMITS.CLI_PROBE_TIMEOUT_MS;
  const probeCacheTtlMs = options.probeCacheTtlMs ?? AGENT_SKILLS_LIMITS.CLI_PROBE_CACHE_TTL_MS;
  const probeFn = options.probeConnectivity
    ?? ((sig: AbortSignal) => defaultProbeInstallerConnectivity(sig, options.fetchImpl ?? fetch));

  let probeCache: { reachable: boolean; expiresAt: number } | null = null;
  let inFlightProbe: Promise<boolean> | null = null;

  const isOfficialReachable = async (outerSignal?: AbortSignal): Promise<boolean> => {
    const t = now();
    if (probeCache && t < probeCache.expiresAt) {
      return probeCache.reachable;
    }
    if (inFlightProbe) {
      return await inFlightProbe;
    }
    const probeCtrl = new AbortController();
    const onOuter = () => probeCtrl.abort(outerSignal?.reason);
    outerSignal?.addEventListener('abort', onOuter, { once: true });
    const timer = setTimeout(() => probeCtrl.abort(new Error('probe_timeout')), probeTimeoutMs);
    timer.unref?.();
    const pending = Promise.resolve()
      .then(() => probeFn(probeCtrl.signal))
      .then((reachable) => {
        if (!outerSignal?.aborted) {
          probeCache = { reachable: Boolean(reachable), expiresAt: now() + probeCacheTtlMs };
        }
        return Boolean(reachable);
      })
      .catch(() => {
        if (!outerSignal?.aborted) {
          probeCache = { reachable: false, expiresAt: now() + probeCacheTtlMs };
        }
        return false;
      })
      .finally(() => {
        clearTimeout(timer);
        outerSignal?.removeEventListener('abort', onOuter);
        if (inFlightProbe === pending) inFlightProbe = null;
      });
    inFlightProbe = pending;
    return await pending;
  };

  const executeWithBudget = async (
    args: readonly string[],
    budgetTimeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; output: string; error?: AgentSkillsError }> => {
    const npmCli = resolveNpm(undefined);
    if (!npmCli) {
      return { ok: false, output: '', error: AGENT_SKILLS_ERROR.CLI_UNAVAILABLE };
    }
    if (signal?.aborted) {
      return {
        ok: false,
        output: '',
        error: isAbortCancelled(signal) ? AGENT_SKILLS_ERROR.CANCELLED : AGENT_SKILLS_ERROR.TIMEOUT,
      };
    }
    if (budgetTimeoutMs <= 0) {
      return { ok: false, output: '', error: AGENT_SKILLS_ERROR.TIMEOUT };
    }

    const cliDeadline = now() + budgetTimeoutMs;
    const baseEnv = options.env ?? process.env;
    const hasExplicitRegistry = hasExplicitNpmRegistryEnv(baseEnv);
    const explicitValid = readExplicitNpmRegistry(baseEnv);

    if (hasExplicitRegistry) {
      return await runNpmSkillsOnce(npmCli, args, baseEnv, spawnFn, cliDeadline - now(), signal);
    }

    const imcodesOverride = resolveConfiguredNpmRegistryOverride(
      readEnvCaseInsensitive(baseEnv, NPM_REGISTRY_ENV_KEYS.IMCODES_NPM_REGISTRY),
    );
    let primaryRegistry: string | undefined;
    let fallbackRegistry: string;
    if (imcodesOverride) {
      primaryRegistry = imcodesOverride === OFFICIAL_NPM_REGISTRY ? undefined : imcodesOverride;
      fallbackRegistry = imcodesOverride === mirrorRegistry ? OFFICIAL_NPM_REGISTRY : mirrorRegistry;
    } else {
      const reachable = await isOfficialReachable(signal);
      if (signal?.aborted) {
        return {
          ok: false,
          output: '',
          error: isAbortCancelled(signal) ? AGENT_SKILLS_ERROR.CANCELLED : AGENT_SKILLS_ERROR.TIMEOUT,
        };
      }
      if (reachable) {
        primaryRegistry = undefined;
        fallbackRegistry = mirrorRegistry;
      } else {
        primaryRegistry = mirrorRegistry;
        fallbackRegistry = OFFICIAL_NPM_REGISTRY;
      }
    }

    const remainingBeforeFirst = cliDeadline - now();
    if (remainingBeforeFirst <= 0) {
      return { ok: false, output: '', error: AGENT_SKILLS_ERROR.TIMEOUT };
    }
    const firstBudgetMs = explicitValid
      ? remainingBeforeFirst
      : Math.max(1, Math.floor(remainingBeforeFirst / 2));
    const firstEnv = primaryRegistry
      ? { ...stripRegistryEnvKeys(baseEnv), npm_config_registry: primaryRegistry }
      : baseEnv;

    const first = await runNpmSkillsOnce(npmCli, args, firstEnv, spawnFn, firstBudgetMs, signal);
    if (first.ok || first.error === AGENT_SKILLS_ERROR.CLI_UNAVAILABLE || first.error === AGENT_SKILLS_ERROR.CANCELLED) {
      return first;
    }

    const remainingMs = cliDeadline - now();
    if (remainingMs <= 0) {
      return { ok: false, output: first.output, error: AGENT_SKILLS_ERROR.TIMEOUT };
    }

    const fallbackEnv = {
      ...stripRegistryEnvKeys(baseEnv),
      npm_config_registry: fallbackRegistry,
    };
    const retry = await runNpmSkillsOnce(npmCli, args, fallbackEnv, spawnFn, remainingMs, signal);
    if (retry.ok) return retry;
    const mergedOutput = tail([first.output, retry.output].filter(Boolean).join('\n'));
    return {
      ok: false,
      output: mergedOutput,
      error: retry.error ?? first.error ?? AGENT_SKILLS_ERROR.CLI_FAILED,
    };
  };

  const runner: AgentSkillsCliRunner = (args) => executeWithBudget(args, defaultTimeoutMs);
  budgetAwareCliRunners.set(runner, executeWithBudget);
  return runner;
}

/**
 * Run `npm exec --yes skills@<pinned> -- ...` through this daemon's own Node.js
 * and npm: no shell anywhere (on Windows `npx` is a `.cmd`, which would need
 * one), and no dependency on what happens to be first on PATH.
 */
export const runAgentSkillsCli: AgentSkillsCliRunner = createAgentSkillsCliRunner();

async function invokeCliWithRemainingBudget(
  cliRunner: AgentSkillsCliRunner,
  args: readonly string[],
  remainingMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; output: string; error?: AgentSkillsError }> {
  if (signal?.aborted) {
    return {
      ok: false,
      output: 'Skills operation cancelled.',
      error: isAbortCancelled(signal) ? AGENT_SKILLS_ERROR.CANCELLED : AGENT_SKILLS_ERROR.TIMEOUT,
    };
  }
  if (remainingMs <= 0) {
    return { ok: false, output: 'Skills operation timeout budget exhausted.', error: AGENT_SKILLS_ERROR.TIMEOUT };
  }
  const budgetFn = budgetAwareCliRunners.get(cliRunner);
  if (budgetFn) {
    return await budgetFn(args, remainingMs, signal);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      cliRunner(args),
      new Promise<{ ok: boolean; output: string; error?: AgentSkillsError }>((resolveTimeout) => {
        onAbort = () => {
          resolveTimeout({
            ok: false,
            output: isAbortCancelled(signal) ? 'Skills operation cancelled.' : 'Skills operation timed out.',
            error: isAbortCancelled(signal) ? AGENT_SKILLS_ERROR.CANCELLED : AGENT_SKILLS_ERROR.TIMEOUT,
          });
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          resolveTimeout({ ok: false, output: 'Skills operation timed out.', error: AGENT_SKILLS_ERROR.TIMEOUT });
        }, remainingMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

function createAbortableSemaphore(limit: number) {
  let inUse = 0;
  const waiters: Array<{ tryGrant: () => boolean }> = [];
  return {
    isIdle: () => inUse === 0 && waiters.length === 0,
    acquire(signal: AbortSignal): Promise<() => void> {
      if (signal.aborted) {
        return Promise.reject(
          new Error(isAbortCancelled(signal) ? AGENT_SKILLS_ERROR.CANCELLED : AGENT_SKILLS_ERROR.TIMEOUT),
        );
      }
      const makeRelease = () => {
        let released = false;
        return () => {
          if (released) return;
          released = true;
          inUse -= 1;
          while (waiters.length > 0) {
            const next = waiters.shift()!;
            if (next.tryGrant()) break;
          }
        };
      };
      if (inUse < limit) {
        inUse += 1;
        return Promise.resolve(makeRelease());
      }
      return new Promise<() => void>((resolveAcquire, rejectAcquire) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          rejectAcquire(
            new Error(isAbortCancelled(signal) ? AGENT_SKILLS_ERROR.CANCELLED : AGENT_SKILLS_ERROR.TIMEOUT),
          );
        };
        const entry = {
          tryGrant: () => {
            if (settled) return false;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            inUse += 1;
            resolveAcquire(makeRelease());
            return true;
          },
        };
        waiters.push(entry);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

interface InternalActiveOp {
  opId: string;
  action: AgentSkillsAction;
  source?: string;
  names?: string[];
  startedAt: number;
  phase: AgentSkillOpPhase;
  progressPct?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  abortController: AbortController;
  cancelled: boolean;
  nonCancellable: boolean;
  settled: Promise<{ ok: boolean; error?: AgentSkillsError }>;
  resolveSettled: (outcome: { ok: boolean; error?: AgentSkillsError }) => void;
}

export type AgentSkillsRunner = ((request: Omit<AgentSkillsRunRequest, 'type' | 'requestId'>) => Promise<{
  ok: boolean;
  opId?: string;
  error?: AgentSkillsError;
  output?: string;
  skills: AgentSkillEntry[];
}>) & {
  getActiveOps?: () => AgentSkillActiveOp[];
  cancel?: (opId: string) => { ok: boolean; opId: string; error?: AgentSkillsError; output?: string };
};

/**
 * Manage agent-skills add/update/remove on a machine with bounded parallel downloads,
 * per-target deduplication, short lockfile commit serialization, live progress, and cancel.
 */
export function createAgentSkillsRunner(options: {
  homeDir?: string;
  runCli?: AgentSkillsCliRunner;
  runNative?: typeof runAgentSkillsNative;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  httpsRequestImpl?: HttpsRequestFn;
  proxyTransportHooks?: ProxyTransportHooks;
  lookupHost?: HostLookupFn;
  fsOps?: NativeFsOps;
  preferNative?: boolean;
  timeoutMs?: number;
  stallTimeoutMs?: number;
  maxConcurrentDownloads?: number;
  maxActiveOps?: number;
  nowMs?: () => number;
} = {}): AgentSkillsRunner {
  const totalBudgetMs = options.timeoutMs ?? AGENT_SKILLS_LIMITS.RUN_TIMEOUT_MS;
  const maxConcurrentDownloads = Math.max(1, options.maxConcurrentDownloads ?? AGENT_SKILLS_LIMITS.MAX_CONCURRENT_DOWNLOADS);
  const maxActiveOps = Math.max(1, options.maxActiveOps ?? AGENT_SKILLS_LIMITS.MAX_ACTIVE_OPS);
  const now = options.nowMs ?? Date.now;

  const activeOps = new Map<string, InternalActiveOp>();
  const downloadSemaphore = createAbortableSemaphore(maxConcurrentDownloads);
  const commitMutex = createAbortableSemaphore(1);
  const targetMutexes = new Map<string, ReturnType<typeof createAbortableSemaphore>>();

  const acquireTargetLocks = async (keys: readonly string[], signal: AbortSignal): Promise<() => void> => {
    const releases: Array<() => void> = [];
    const uniqueSorted = [...new Set(keys)].sort();
    try {
      for (const key of uniqueSorted) {
        let sem = targetMutexes.get(key);
        if (!sem) {
          sem = createAbortableSemaphore(1);
          targetMutexes.set(key, sem);
        }
        const rel = await sem.acquire(signal);
        releases.push(() => {
          rel();
          const cur = targetMutexes.get(key);
          if (cur && cur.isIdle()) targetMutexes.delete(key);
        });
      }
      return () => {
        for (let i = releases.length - 1; i >= 0; i -= 1) {
          releases[i]!();
        }
      };
    } catch (err) {
      for (let i = releases.length - 1; i >= 0; i -= 1) {
        releases[i]!();
      }
      throw err;
    }
  };

  const withCommitLock = async <T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> => {
    const release = await commitMutex.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const getActiveOps = (): AgentSkillActiveOp[] => Array.from(activeOps.values(), (op) => ({
    opId: op.opId,
    action: op.action,
    ...(op.source ? { source: op.source } : {}),
    ...(op.names && op.names.length > 0 ? { names: [...op.names] } : {}),
    startedAt: op.startedAt,
    phase: op.phase,
    ...(op.progressPct !== undefined ? { progressPct: op.progressPct } : {}),
    ...(op.downloadedBytes !== undefined ? { downloadedBytes: op.downloadedBytes } : {}),
    ...(op.totalBytes !== undefined ? { totalBytes: op.totalBytes } : {}),
  }));

  const cancel = (opId: string): { ok: boolean; opId: string; error?: AgentSkillsError; output?: string } => {
    const op = activeOps.get(opId);
    if (!op) {
      return { ok: true, opId, output: 'No active operation with that opId.' };
    }
    if (op.nonCancellable) {
      return {
        ok: false,
        opId,
        error: AGENT_SKILLS_ERROR.BUSY,
        output: 'Skills operation is committing to disk and cannot be cancelled.',
      };
    }
    op.cancelled = true;
    op.abortController.abort(AGENT_SKILLS_ERROR.CANCELLED);
    return { ok: true, opId, output: 'Cancelling skills operation.' };
  };

  const run: AgentSkillsRunner = async (request) => {
    if (request.action === AGENT_SKILLS_ACTION.CANCEL) {
      const targetOpId = request.opId?.trim();
      if (!targetOpId) {
        return { ok: false, error: AGENT_SKILLS_ERROR.INVALID_REQUEST, skills: await listAgentSkills(options.homeDir) };
      }
      const targetOp = activeOps.get(targetOpId);
      if (!targetOp) {
        return { ok: true, opId: targetOpId, output: 'No active operation with that opId.', skills: await listAgentSkills(options.homeDir) };
      }
      const res = cancel(targetOpId);
      if (!res.ok) {
        return { ...res, skills: await listAgentSkills(options.homeDir) };
      }
      const outcome = await targetOp.settled;
      const cancelledCleanly = outcome.error === AGENT_SKILLS_ERROR.CANCELLED;
      return {
        ok: cancelledCleanly,
        opId: targetOpId,
        ...(cancelledCleanly ? {} : { error: outcome.error ?? AGENT_SKILLS_ERROR.BUSY }),
        output: cancelledCleanly ? 'Cancelled skills operation.' : 'Operation finished before cancellation took effect.',
        skills: await listAgentSkills(options.homeDir),
      };
    }

    const opId = request.opId?.trim() || randomUUID();
    if (activeOps.has(opId)) {
      return { ok: false, opId, error: AGENT_SKILLS_ERROR.INVALID_REQUEST, skills: await listAgentSkills(options.homeDir) };
    }
    if (activeOps.size >= maxActiveOps) {
      return { ok: false, opId, error: AGENT_SKILLS_ERROR.BUSY, skills: await listAgentSkills(options.homeDir) };
    }
    if (totalBudgetMs <= 0) {
      return { ok: false, opId, error: AGENT_SKILLS_ERROR.TIMEOUT, output: 'Skills operation timeout budget exhausted.', skills: await listAgentSkills(options.homeDir) };
    }

    const startedAt = now();
    const deadlineMs = startedAt + totalBudgetMs;
    let resolveSettled!: (outcome: { ok: boolean; error?: AgentSkillsError }) => void;
    const settled = new Promise<{ ok: boolean; error?: AgentSkillsError }>((resolve) => {
      resolveSettled = resolve;
    });
    const op: InternalActiveOp = {
      opId,
      action: request.action,
      ...(request.source ? { source: request.source } : {}),
      ...(request.names && request.names.length > 0 ? { names: [...request.names] } : {}),
      startedAt,
      phase: AGENT_SKILL_OP_PHASE.QUEUED,
      abortController: new AbortController(),
      cancelled: false,
      nonCancellable: false,
      settled,
      resolveSettled,
    };
    activeOps.set(opId, op);
    let opDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const clearDeadlineTimer = () => {
      if (opDeadlineTimer) {
        clearTimeout(opDeadlineTimer);
        opDeadlineTimer = undefined;
      }
    };
    const armDeadlineTimer = () => {
      clearDeadlineTimer();
      if (op.cancelled || op.abortController.signal.aborted || op.nonCancellable) return;
      const remaining = deadlineMs - now();
      if (remaining <= 0) {
        op.abortController.abort(AGENT_SKILLS_ERROR.TIMEOUT);
        return;
      }
      opDeadlineTimer = setTimeout(() => {
        if (!op.nonCancellable) {
          op.abortController.abort(AGENT_SKILLS_ERROR.TIMEOUT);
        }
      }, remaining);
      opDeadlineTimer.unref?.();
    };
    armDeadlineTimer();

    let releaseTargetLocks: (() => void) | null = null;
    let finalOutcome: { ok: boolean; error?: AgentSkillsError } = { ok: false, error: AGENT_SKILLS_ERROR.TIMEOUT };
    let committedNativeOutput = '';
    try {
      const targetKeys = request.action === AGENT_SKILLS_ACTION.ADD
        ? (request.names && request.names.length > 0
          ? request.names.map((n) => `skill:${n}`)
          : [`source:${request.source ?? ''}`])
        : [];
      if (targetKeys.length > 0) {
        releaseTargetLocks = await acquireTargetLocks(targetKeys, op.abortController.signal);
      }

      const useCliDirectly = Boolean(options.runCli) && !options.runNative && !options.preferNative;
      let result: { ok: boolean; output: string; error?: AgentSkillsError };
      if (useCliDirectly) {
        op.phase = AGENT_SKILL_OP_PHASE.CLI_FALLBACK;
        result = await withCommitLock(op.abortController.signal, async () => {
          return await invokeCliWithRemainingBudget(
            options.runCli!,
            agentSkillsCliArguments(request),
            deadlineMs - now(),
            op.abortController.signal,
          );
        });
      } else {
        const nativeRunner = options.runNative ?? runAgentSkillsNative;
        const needsDownloadSlot = request.action === AGENT_SKILLS_ACTION.ADD || request.action === AGENT_SKILLS_ACTION.UPDATE;
        const releaseDownload = needsDownloadSlot ? await downloadSemaphore.acquire(op.abortController.signal) : null;
        let nativeRes: Awaited<ReturnType<typeof runAgentSkillsNative>>;
        try {
          op.phase = request.action === AGENT_SKILLS_ACTION.REMOVE
            ? AGENT_SKILL_OP_PHASE.INSTALLING
            : AGENT_SKILL_OP_PHASE.DOWNLOADING;
          nativeRes = await nativeRunner(request, {
            homeDir: options.homeDir,
            env: options.env,
            fetchImpl: options.fetchImpl,
            httpsRequestImpl: options.httpsRequestImpl,
            proxyTransportHooks: options.proxyTransportHooks,
            lookupHost: options.lookupHost,
            fsOps: options.fsOps,
            timeoutMs: Math.max(0, deadlineMs - now()),
            ...(options.stallTimeoutMs !== undefined ? { stallTimeoutMs: options.stallTimeoutMs } : {}),
            signal: op.abortController.signal,
            runWithCommitLock: (fn) => withCommitLock(op.abortController.signal, fn),
            onBeforeCommit: () => {
              if (op.cancelled || op.abortController.signal.aborted) {
                return false;
              }
              op.nonCancellable = true;
              clearDeadlineTimer();
              return true;
            },
            onAfterCommit: () => {
              op.nonCancellable = false;
              armDeadlineTimer();
            },
            onProgress: (progress) => {
              if (progress.phase) op.phase = progress.phase;
              if (progress.downloadedBytes !== undefined) op.downloadedBytes = progress.downloadedBytes;
              if (progress.totalBytes !== undefined) op.totalBytes = progress.totalBytes;
              if (progress.progressPct !== undefined) op.progressPct = progress.progressPct;
            },
          });
        } finally {
          releaseDownload?.();
        }

        if (nativeRes.fallbackToCli) {
          if (nativeRes.ok && nativeRes.output) {
            committedNativeOutput = nativeRes.output;
          }
          if (op.cancelled || op.abortController.signal.aborted) {
            const isCancelled = op.cancelled || isAbortCancelled(op.abortController.signal);
            const partialMsg = isCancelled
              ? 'Remaining CLI fallback cancelled.'
              : 'Remaining CLI fallback timed out.';
            result = {
              ok: false,
              error: isCancelled ? AGENT_SKILLS_ERROR.CANCELLED : AGENT_SKILLS_ERROR.TIMEOUT,
              output: tail([committedNativeOutput, partialMsg].filter(Boolean).join('\n')),
            };
          } else {
            op.phase = AGENT_SKILL_OP_PHASE.CLI_FALLBACK;
            const cliRequest = nativeRes.fallbackNames && nativeRes.fallbackNames.length > 0 && request.action === AGENT_SKILLS_ACTION.UPDATE
              ? { action: AGENT_SKILLS_ACTION.UPDATE, names: nativeRes.fallbackNames }
              : request;
            const cliRes = await withCommitLock(op.abortController.signal, async () => {
              return await invokeCliWithRemainingBudget(
                options.runCli ?? runAgentSkillsCli,
                agentSkillsCliArguments(cliRequest),
                deadlineMs - now(),
                op.abortController.signal,
              );
            });
            const combinedOut = [committedNativeOutput, cliRes.output].filter(Boolean).join('\n');
            result = {
              ok: cliRes.ok,
              output: tail(combinedOut),
              ...(cliRes.error ? { error: cliRes.error } : {}),
            };
          }
        } else {
          result = nativeRes;
        }
      }
      finalOutcome = { ok: result.ok, ...(result.error ? { error: result.error } : {}) };
      return {
        ok: result.ok,
        opId,
        ...(result.error ? { error: result.error } : {}),
        ...(result.output ? { output: result.output } : {}),
        skills: await listAgentSkills(options.homeDir),
      };
    } catch (err) {
      const isCancelled = op.cancelled || isAbortCancelled(op.abortController.signal)
        || (err instanceof Error && err.message === AGENT_SKILLS_ERROR.CANCELLED);
      const errCode = isCancelled ? AGENT_SKILLS_ERROR.CANCELLED : AGENT_SKILLS_ERROR.TIMEOUT;
      finalOutcome = { ok: false, error: errCode };
      const errText = isCancelled ? 'Skills operation cancelled.' : (err instanceof Error ? err.message : String(err));
      return {
        ok: false,
        opId,
        error: errCode,
        output: tail([committedNativeOutput, errText].filter(Boolean).join('\n')),
        skills: await listAgentSkills(options.homeDir),
      };
    } finally {
      clearDeadlineTimer();
      releaseTargetLocks?.();
      if (activeOps.get(opId) === op) {
        activeOps.delete(opId);
      }
      op.resolveSettled(finalOutcome);
    }
  };

  run.getActiveOps = getActiveOps;
  run.cancel = cancel;
  return run;
}

let agentSkillsRunnerOverrideForTests: AgentSkillsRunner | undefined;

/** Test-only hook to inject isolated native HTTP/DNS transport into `runAgentSkillsOnThisMachine`. */
export function setAgentSkillsRunnerForTests(
  runner: AgentSkillsRunner | undefined,
): void {
  agentSkillsRunnerOverrideForTests = runner;
}

const defaultAgentSkillsRunner = createAgentSkillsRunner();

/**
 * This machine's one runner, shared by the server-routed requests and the
 * agent-facing install tool so bounded concurrency and lockfile commits share state.
 */
export const runAgentSkillsOnThisMachine: AgentSkillsRunner = Object.assign(
  ((request: Omit<AgentSkillsRunRequest, 'type' | 'requestId'>) =>
    (agentSkillsRunnerOverrideForTests ?? defaultAgentSkillsRunner)(request)) as AgentSkillsRunner,
  {
    getActiveOps: () => (agentSkillsRunnerOverrideForTests ?? defaultAgentSkillsRunner).getActiveOps?.() ?? [],
    cancel: (opId: string) =>
      (agentSkillsRunnerOverrideForTests ?? defaultAgentSkillsRunner).cancel?.(opId)
      ?? { ok: true, opId, output: 'No active operation with that opId.' },
  },
);

/**
 * Answer one agent-skills request from the server. The request comes from a
 * browser the server has already authorised for this machine; everything in
 * it is still validated here before anything runs.
 */
export async function handleAgentSkillsCommand(
  cmd: Record<string, unknown>,
  send: (message: Record<string, unknown>) => void,
  run: AgentSkillsRunner = runAgentSkillsOnThisMachine,
): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' && cmd.requestId.length <= 128 ? cmd.requestId : undefined;
  if (!requestId) return;
  if (cmd.type === AGENT_SKILLS_MSG.LIST_REQUEST) {
    const projectDir = typeof cmd.projectDir === 'string' && cmd.projectDir.length < 4096 ? cmd.projectDir : undefined;
    const activeOps = run.getActiveOps?.() ?? [];
    send({
      type: AGENT_SKILLS_MSG.LIST_RESPONSE,
      requestId,
      skills: await listAgentSkills(homedir(), { projectDir }),
      activeOps,
    });
    return;
  }
  if (cmd.type !== AGENT_SKILLS_MSG.RUN_REQUEST) return;
  const request = readAgentSkillsRunRequest(cmd);
  if (!request) {
    send({ type: AGENT_SKILLS_MSG.RUN_RESPONSE, requestId, ok: false, error: AGENT_SKILLS_ERROR.INVALID_REQUEST });
    return;
  }
  send({ type: AGENT_SKILLS_MSG.RUN_RESPONSE, requestId, ...(await run(request)) });
}
