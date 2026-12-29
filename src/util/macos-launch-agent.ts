/**
 * The macOS launch agent of the daemon: render it, and bring an existing one to the launch target that Full Disk Access can reach.
 * The decision itself is shared/macos-daemon-launch.ts; this file does the reading and writing.
 */
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import { userInfo } from 'node:os';
import { resolvePosixDaemonServicePaths } from './posix-daemon-service.js';
import {
  MACOS_DAEMON_LAUNCH,
  MACOS_LAUNCH_MIGRATION_MODE,
  MACOS_LAUNCH_PROGRAM_KIND,
  classifyMacosLaunchProgram,
  macosLaunchNeedsMigration,
  parsePlistProgramArguments,
  planMacosDaemonLaunch,
  renderPlistProgramArgumentItems,
  replacePlistProgramArguments,
  xmlEscapeText,
  type MacosDaemonLaunchFacts,
  type MacosExistingLaunch,
  type MacosLaunchMigrationMode,
} from '../../shared/macos-daemon-launch.js';
import { findDaemonPackageRoot } from './launch-target.js';

function realOrSelf(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/** Inspect binary as well as XML plists without converting the original file. */
function readLaunchAgentXml(path: string): string {
  const text = readFileSync(path, 'utf8');
  if (!text.startsWith('bplist')) return text;
  return execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', path], { encoding: 'utf8', timeout: 3000 });
}

function extractPlistStringValue(xml: string, key: string): string | undefined {
  return new RegExp('<key>\\s*' + key + '\\s*</key>\\s*<string>([^<]*)</string>').exec(xml)?.[1]
    ?.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/**
 * Inspect top-level keys of the plist root `<dict>` only, skipping XML comments
 * and processing instructions so `<!-- </dict> -->` or commented-out keys never
 * confuse depth tracking or key detection.
 */
function inspectRootPlistDict(xml: string): {
  closingIndex: number;
  keys: Map<string, string>;
} | null {
  const tokenRe = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<dict\s*\/>|<dict\b[^>]*>|<\/dict>|<key>([\s\S]*?)<\/key>|<true\s*\/>|<false\s*\/>|<string>[\s\S]*?<\/string>|<integer>[\s\S]*?<\/integer>|<real>[\s\S]*?<\/real>|<array\b[^>]*>|<\/array>|<array\s*\/>/gu;
  let depth = 0;
  let rootOpened = false;
  let pendingKey: string | undefined;
  const keys = new Map<string, string>();
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(xml)) !== null) {
    const token = match[0];
    if (token.startsWith('<!--') || token.startsWith('<?') || token.startsWith('<!DOCTYPE')) {
      continue;
    }
    if (token === '<dict/>' || /^<dict\s*\/>$/u.test(token)) {
      if (depth === 1 && pendingKey !== undefined) {
        keys.set(pendingKey, 'dict');
        pendingKey = undefined;
      }
      continue;
    }
    if (/^<dict\b/u.test(token)) {
      if (depth === 1 && pendingKey !== undefined) {
        keys.set(pendingKey, 'dict');
        pendingKey = undefined;
      }
      depth++;
      rootOpened = true;
      continue;
    }
    if (token === '</dict>') {
      if (depth === 1 && rootOpened) {
        return { closingIndex: match.index, keys };
      }
      if (depth > 0) depth--;
      continue;
    }
    if (depth !== 1) continue;
    if (token.startsWith('<key>')) {
      pendingKey = match[1]!.trim();
    } else if (pendingKey !== undefined) {
      keys.set(pendingKey, token);
      pendingKey = undefined;
    }
  }
  return null;
}

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/gu, '');
}

function isManagedMacosLaunchAgentXml(
  xml: string,
  expectedLabel?: string,
  expectedExecutable?: string,
  expectedEntryScript?: string,
): boolean {
  const uncommented = stripXmlComments(xml);
  const rootDict = inspectRootPlistDict(uncommented);
  if (!rootDict) return false;
  const label = extractPlistStringValue(uncommented, 'Label');
  if (!label) return false;
  if (expectedLabel !== undefined) {
    if (label !== expectedLabel) return false;
  } else if (label !== 'cc.imcodes.daemon' && label !== 'imcodes.daemon' && !label.startsWith('imcodes.daemon.')) {
    return false;
  }
  const disabledValue = rootDict.keys.get('Disabled');
  if (disabledValue !== undefined && /^<true\s*\/>$/u.test(disabledValue)) return false;
  const args = parsePlistProgramArguments(uncommented);
  if (!args || args.length < 2) return false;
  const configuredProgram = extractPlistStringValue(uncommented, 'Program');
  if (configuredProgram && configuredProgram !== args[0]) return false;

  if (expectedExecutable) {
    // Migration mode: strictly match BOTH the currently running executable AND
    // (for Node installs) the exact running entry script realpath. Sharing a Node
    // binary with another installation MUST NEVER allow hijacking its LaunchAgent.
    const expectedReal = realOrSelf(expectedExecutable);
    const arg0Real = realOrSelf(args[0]!);
    if (arg0Real !== expectedReal) return false;
    if (expectedEntryScript) {
      if (args.length < 3) return false;
      const expectedEntryReal = realOrSelf(expectedEntryScript);
      const arg1Real = realOrSelf(args[1]!);
      if (arg1Real !== expectedEntryReal) return false;
      return args[2] === 'start' && args.includes('--foreground');
    }
    if (isAbsolute(args[0]!) && /^imcodes$/u.test(basename(args[0]!))) {
      return args[1] === 'start' && args.includes('--foreground');
    }
    return false;
  }

  // Non-migration callers keep exact original recognition scope (no standalone binary branch).
  if (args.length < 3) return false;
  const script = basename(args[0]!) === basename(MACOS_DAEMON_LAUNCH.PREFLIGHT_RELATIVE);
  const node = /^node([0-9._-].*)?$/.test(basename(args[0]!)) && readHead(args[0]!) !== '#!';
  const target = realOrSelf(script ? args[0]! : args[1]!);
  if ((!script && !node) || !/\/(?:imcodes|daemon-runtime\/(?:current|releases\/[^/]+)\/package)\/(?:dist\/src\/index\.js|bin\/imcodes-launch\.(?:mjs|sh))$/.test(target)) return false;
  return args[script ? 1 : 2] === 'start' && args.includes('--foreground');
}

/**
 * Identify an existing enrolled launch agent before editing or restarting it.
 * A matching label alone (including a registered job with a missing plist) is
 * not ownership evidence. Never reconstruct a deleted plist from that label.
 */
export function selectManagedMacosLaunchAgent(input: {
  home: string;
  stateDir: string;
  labels?: readonly string[];
  expectedExecutable?: string;
  expectedEntryScript?: string;
  registered?: (label: string, path: string) => boolean;
}): string | undefined {
  const { home, stateDir } = input;
  const service = resolvePosixDaemonServicePaths({
    HOME: home, IMCODES_DEFAULT_HOME: home, IMCODES_HOME: stateDir,
  });
  const dir = join(home, 'Library', 'LaunchAgents');
  const labels = input.labels ?? [service.launchAgentLabel, ...(!service.scoped ? ['cc.imcodes.daemon'] : [])];
  const registered = input.registered ?? ((label: string, path: string) => {
    // Only ask the real account's manager; isolated fixture homes never use it.
    if (process.platform !== 'darwin' || resolve(home) !== resolve(userInfo().homedir)) return false;
    try {
      const domain = 'gui/' + process.getuid?.();
      const disabled = execFileSync('/bin/launchctl', ['print-disabled', domain], { encoding: 'utf8', timeout: 3000 });
      if (disabled.split('\n').some(line => [ '"' + label + '" => true', '"' + label + '" => disabled' ].some(value => line.trim().startsWith(value)))) return false;
      const job = execFileSync('/bin/launchctl', ['print', domain + '/' + label], { encoding: 'utf8', timeout: 3000 });
      return job.split('\n').some(line => line.trim() === 'path = ' + path);
    } catch { return false; }
  });
  const owned: string[] = [];
  for (const label of labels) {
    const path = join(dir, label + '.plist');
    let xml: string;
    try { if (!lstatSync(path).isFile()) continue; xml = readLaunchAgentXml(path); } catch { continue; }
    if (!isManagedMacosLaunchAgentXml(xml, label, input.expectedExecutable, input.expectedEntryScript)) continue;
    const configuredHome = extractPlistStringValue(xml, 'HOME');
    if (configuredHome && realOrSelf(resolve(configuredHome)) !== realOrSelf(resolve(home))) continue;
    const configuredState = extractPlistStringValue(xml, 'IMCODES_HOME');
    if (configuredState ? realOrSelf(resolve(configuredState)) !== realOrSelf(resolve(stateDir)) : service.scoped) continue;
    if (registered(label, path)) owned.push(path);
  }
  // Ambiguous concurrent registrations are not safe to take over.
  return owned.length === 1 ? owned[0] : undefined;
}

/**
 * The node path to put in the plist: the first `node` on PATH that is the very binary running now. That is a name which survives
 * `brew upgrade node` (/opt/homebrew/bin/node keeps pointing at the new version) -- launchd resolves it on every start -- while the
 * running binary's real path (a versioned Cellar directory) would be gone after `brew cleanup`. Full Disk Access is keyed to the
 * REAL path, which is what `imcodes doctor` prints; this is only the name launchd starts.
 */
export function resolveStableNodePath(execPath: string = process.execPath, pathEnv: string = process.env.PATH ?? ''): string {
  const real = realOrSelf(execPath);
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir.startsWith('/')) continue;
    const candidate = join(dir, 'node');
    if (existsSync(candidate) && realOrSelf(candidate) === real) return candidate;
  }
  return real;
}

function readHead(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(2);
    const read = readSync(fd, buffer, 0, 2, 0);
    return buffer.toString('latin1', 0, read);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* nothing to close */ }
  }
}

export function describeExistingMacosLaunch(programArguments: readonly string[]): MacosExistingLaunch {
  const program = programArguments[0] ?? '';
  const kind = program === ''
    ? MACOS_LAUNCH_PROGRAM_KIND.OTHER
    : classifyMacosLaunchProgram({ exists: existsSync(program), head: readHead(program), basename: basename(program) });
  return { programArguments, kind };
}

export function resolveMacosDaemonLaunchFacts(options: { entry?: string; node?: string; pathEnv?: string } = {}): MacosDaemonLaunchFacts {
  // argv[1] is the npm bin SYMLINK when the CLI was started by name; the package root is found from the real file.
  const entry = realOrSelf(options.entry ?? process.argv[1]!);
  const root = findDaemonPackageRoot(entry);
  const bootstrap = root ? join(root, MACOS_DAEMON_LAUNCH.BOOTSTRAP_RELATIVE) : undefined;
  return {
    node: resolveStableNodePath(options.node ?? process.execPath, options.pathEnv),
    entry,
    ...(bootstrap && existsSync(bootstrap) ? { bootstrap } : {}),
  };
}

/** ProgramArguments for a plist about to be written; `existingXml` (a re-bind) keeps a node binary the user already runs. */
export function planMacosPlistProgramArguments(facts: MacosDaemonLaunchFacts, existingXml?: string): string[] {
  const existingArgs = existingXml === undefined ? undefined : parsePlistProgramArguments(existingXml);
  return planMacosDaemonLaunch(facts, existingArgs ? describeExistingMacosLaunch(existingArgs) : undefined);
}

export interface MacosLaunchAgentPlistInput {
  label: string;
  programArguments: readonly string[];
  logPath: string;
  pathEnv: string;
  home: string;
  /** Environment of a scoped (non-default) state home. */
  scoped?: { stateHome: string; defaultHomeParent: string };
  nodeOptions: string;
}

/** The plist `imcodes bind` writes. */
export function renderMacosLaunchAgentPlist(input: MacosLaunchAgentPlistInput): string {
  const scopedEnv = input.scoped
    ? `    <key>IMCODES_HOME</key>
    <string>${xmlEscapeText(input.scoped.stateHome)}</string>
    <key>IMCODES_DEFAULT_HOME</key>
    <string>${xmlEscapeText(input.scoped.defaultHomeParent)}</string>
`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscapeText(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${renderPlistProgramArgumentItems(input.programArguments)}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscapeText(input.pathEnv)}</string>
    <key>HOME</key>
    <string>${xmlEscapeText(input.home)}</string>
${scopedEnv}
    <!-- See bind-flow.ts.installSystemdService for rationale on these flags
         (V8 lazy-GC + heap-limit OOM cascade observed on production daemons). -->
    <key>NODE_OPTIONS</key>
    <string>${xmlEscapeText(input.nodeOptions)}</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${xmlEscapeText(input.home)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscapeText(input.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscapeText(input.logPath)}</string>
</dict>
</plist>`;
}

export const MACOS_LAUNCH_ENSURE_REASON = {
  NO_PLIST: 'no_plist',
  NO_PROGRAM_ARGUMENTS: 'no_program_arguments',
  /** The program is a script (or a missing file) that is neither our launcher nor a node binary: someone's own wrapper, left alone. */
  CUSTOM_PROGRAM: 'custom_program',
  UNCHANGED: 'unchanged',
  REWRITTEN: 'rewritten',
  WRITE_FAILED: 'write_failed',
} as const;
export type MacosLaunchEnsureReason = typeof MACOS_LAUNCH_ENSURE_REASON[keyof typeof MACOS_LAUNCH_ENSURE_REASON];

export interface MacosLaunchEnsureResult {
  changed: boolean;
  reason: MacosLaunchEnsureReason;
  from?: string[];
  to?: string[];
}

export const MACOS_LAUNCH_BACKUP_SUFFIX = '.pre-launch-target';

const OWN_LAUNCHER = basename(MACOS_DAEMON_LAUNCH.PREFLIGHT_RELATIVE);

/**
 * Bring an existing launch agent to the launch target the generator produces now. Only the ProgramArguments array is replaced; the
 * original is kept once as `<plist>.pre-launch-target`. At daemon start (`startup`) only a plist whose program is our own shell
 * launcher (or a node that no longer exists) is rewritten; a plist that already runs node directly -- including one made by hand --
 * is not touched, and any other script is somebody's own wrapper and is never touched.
 */
export function ensureMacosLaunchAgentTarget(options: {
  plistPath: string;
  mode: MacosLaunchMigrationMode;
  entry?: string;
  node?: string;
  pathEnv?: string;
  preserveHealthy?: boolean;
}): MacosLaunchEnsureResult {
  const { plistPath } = options;
  if (!existsSync(plistPath)) return { changed: false, reason: MACOS_LAUNCH_ENSURE_REASON.NO_PLIST };
  const xml = readLaunchAgentXml(plistPath);
  const args = parsePlistProgramArguments(xml);
  if (!args || args.length === 0) return { changed: false, reason: MACOS_LAUNCH_ENSURE_REASON.NO_PROGRAM_ARGUMENTS };
  const existing = describeExistingMacosLaunch(args);
  const programName = basename(args[0]!);
  const ours = programName === OWN_LAUNCHER || /^node([0-9._-].*)?$/u.test(programName);
  if ((existing.kind === MACOS_LAUNCH_PROGRAM_KIND.SCRIPT || existing.kind === MACOS_LAUNCH_PROGRAM_KIND.MISSING) && !ours) {
    return { changed: false, reason: MACOS_LAUNCH_ENSURE_REASON.CUSTOM_PROGRAM, from: args };
  }
  const facts = resolveMacosDaemonLaunchFacts(options);
  // A healthy direct-node target in this very package is not a reason to
  // change registration at upgrade time (in particular, preserve FDA).
  if (options.preserveHealthy && existing.kind === MACOS_LAUNCH_PROGRAM_KIND.NODE
      && (realOrSelf(args[1] ?? '') === facts.entry || (facts.bootstrap && realOrSelf(args[1] ?? '') === facts.bootstrap))
      && existsSync(args[1]!)) {
    return { changed: false, reason: MACOS_LAUNCH_ENSURE_REASON.UNCHANGED, from: args };
  }
  const planned = planMacosDaemonLaunch(facts, existing);
  if (!macosLaunchNeedsMigration(existing, planned, options.mode)) {
    return { changed: false, reason: MACOS_LAUNCH_ENSURE_REASON.UNCHANGED, from: args };
  }
  const rewritten = replacePlistProgramArguments(xml, planned);
  if (rewritten === undefined) return { changed: false, reason: MACOS_LAUNCH_ENSURE_REASON.NO_PROGRAM_ARGUMENTS };
  try {
    const backup = `${plistPath}${MACOS_LAUNCH_BACKUP_SUFFIX}`;
    if (!existsSync(backup)) copyFileSync(plistPath, backup);
    const temp = `${plistPath}.${process.pid}.tmp`;
    writeFileSync(temp, rewritten, 'utf8');
    renameSync(temp, plistPath);
  } catch {
    return { changed: false, reason: MACOS_LAUNCH_ENSURE_REASON.WRITE_FAILED, from: args, to: planned };
  }
  return { changed: true, reason: MACOS_LAUNCH_ENSURE_REASON.REWRITTEN, from: args, to: planned };
}

/**
 * Backfill missing `<key>KeepAlive</key><true/>` and `<key>RunAtLoad</key><true/>`
 * entries on an existing managed, non-disabled IM.codes LaunchAgent plist.
 * Leaves symlinks, disabled plists, unmanaged/custom plists, and plists that
 * already declare both keys untouched byte-for-byte.
 */
export function ensureMacosLaunchAgentKeepAlive(
  plistPath: string,
): { changed: boolean; reason: 'no_plist' | 'disabled_or_unmanaged' | 'unchanged' | 'rewritten' | 'write_failed'; addedKeys?: string[] } {
  let xml: string;
  try {
    if (!lstatSync(plistPath).isFile()) return { changed: false, reason: 'no_plist' };
    xml = readLaunchAgentXml(plistPath);
  } catch {
    return { changed: false, reason: 'no_plist' };
  }
  if (!isManagedMacosLaunchAgentXml(xml)) {
    return { changed: false, reason: 'disabled_or_unmanaged' };
  }
  const rootDict = inspectRootPlistDict(xml);
  if (!rootDict) {
    return { changed: false, reason: 'disabled_or_unmanaged' };
  }
  const missing: string[] = [];
  if (!rootDict.keys.has('RunAtLoad')) missing.push('RunAtLoad');
  if (!rootDict.keys.has('KeepAlive')) missing.push('KeepAlive');
  if (missing.length === 0) {
    return { changed: false, reason: 'unchanged' };
  }
  const snippet = missing.map((key) => `  <key>${key}</key>\n  <true/>\n`).join('');
  const rewritten = xml.slice(0, rootDict.closingIndex) + snippet + xml.slice(rootDict.closingIndex);
  try {
    const backup = `${plistPath}${MACOS_LAUNCH_BACKUP_SUFFIX}`;
    if (!existsSync(backup)) copyFileSync(plistPath, backup);
    const temp = `${plistPath}.${process.pid}.tmp`;
    writeFileSync(temp, rewritten, 'utf8');
    renameSync(temp, plistPath);
  } catch {
    return { changed: false, reason: 'write_failed', addedKeys: missing };
  }
  return { changed: true, reason: 'rewritten', addedKeys: missing };
}

/**
 * Makes launchd read the plist again. Run by a helper that outlives this job: the unload ends the daemon that asked for it, so the
 * load has to come from another process (its own session, so launchd's process-group cleanup does not take it down).
 */
export function restartMacosLaunchAgentDetached(plistPath: string, spawnFn: typeof spawn = spawn): void {
  const script = 'sleep 2; /bin/launchctl unload "$1" 2>/dev/null; /bin/launchctl load -w "$1" || { sleep 3; /bin/launchctl load -w "$1"; }';
  const child = spawnFn('/bin/sh', ['-c', script, 'imcodes-relaunch', plistPath], { detached: true, stdio: 'ignore' });
  child.unref();
}

export { MACOS_LAUNCH_MIGRATION_MODE };
