import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { parseDocument } from 'yaml';
import {
  AGENT_SKILL_FILE_NAME,
  AGENT_SKILLS_DIRECTORY_SEGMENTS,
} from '../../shared/agent-skills.js';
import { imcodesStateDirForHome } from '../util/imcodes-state-dir.js';
import logger from '../util/logger.js';

export const BUILTIN_SKILL_NAMES = {
  REMOTE_HOST_TOOLS: 'remote-host-tools',
  EGO_BROWSER: 'ego-browser',
} as const;

export const BUILTIN_SKILL_MARKER_KEY = 'x-imcodes-builtin' as const;
export const BUILTIN_SKILL_VERSION_KEY = 'x-imcodes-builtin-version' as const;
export const SEEDED_DEFAULT_SKILLS_FILENAME = 'seeded-default-skills.json' as const;
export const IMCODES_DISABLE_DEFAULT_SKILLS_ENV = 'IMCODES_DISABLE_DEFAULT_SKILLS' as const;

export interface BuiltinSkillDefinition {
  readonly name: string;
  readonly version: number;
  readonly platforms?: readonly NodeJS.Platform[];
  readonly markdown: string;
}

export interface EnsureDefaultBuiltinSkillsOptions {
  homeDir?: string;
  stateDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  allowInTest?: boolean;
}

export interface EnsureDefaultBuiltinSkillsResult {
  seeded: string[];
  updated: string[];
  skipped: string[];
  errors: Array<{ name: string; error: string }>;
}

interface SeededSkillRecord {
  version: number;
  seededAt: string;
}

interface SeededDefaultSkillsState {
  version: 1;
  skills: Record<string, SeededSkillRecord>;
}

const REMOTE_HOST_TOOLS_MARKDOWN = `---
name: remote-host-tools
description: Run local or remote host-bound CLIs and desktop/GUI browser tools (ego-browser, agent-browser, playwright-cli, xcodebuild/xcrun, Windows/macOS tools) across managed IM.codes machines.
category: automation
${BUILTIN_SKILL_MARKER_KEY}: ${BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS}
${BUILTIN_SKILL_VERSION_KEY}: "1"
---
# Remote Host Tools

Use this specification whenever a task depends on a host-bound CLI, OS-specific toolchain, logged-in desktop browser, or GUI utility—either on the current machine or on a remote Windows/macOS/Linux controlled node.

## Covered Tool Classes

- **Desktop / logged-in browser automation**: \`ego-browser\`
- **Headless browser & web CLIs**: \`agent-browser\`, \`playwright-cli\`
- **Platform build & device toolchains**: \`xcodebuild\`, \`xcrun\`, Windows/macOS native CLI tools

## 1. Detect Local vs. Remote Target

1. Check locally first (\`command -v <tool>\` on POSIX, \`Get-Command <tool>\` on Windows PowerShell) when the current machine already matches the required OS and session context.
2. When the current environment lacks the tool or OS (for example, a headless Linux agent needing macOS/Windows desktop or Xcode tooling), call \`list_machines\` to select an online target machine with the matching \`os\`.

## 2. Choose the Right Execution Channel

- **Logged-in desktop, GUI, or interactive browser tools** (such as \`ego-browser\`, tools needing the active user's desktop window session, Keychain/DPAPI, or signed-in browser profile):
  - Use \`computer_use_call\` with \`tool: "shell_session1"\` so the command executes in the logged-in desktop session.
  - If \`computer_use_call\` or \`computer_use_docs\` is not yet loaded in your callable schema, inspect \`computer_use_docs\` first per MCP instructions.
  - Do **not** use \`exec_remote\` for interactive desktop/GUI commands—\`exec_remote\` runs in Session 0 / SYSTEM without access to the user's active desktop session.
- **Headless or system-level CLIs** (such as \`playwright-cli\`, \`agent-browser\`, \`xcodebuild\`, \`xcrun\`, build/test/diagnostic CLIs):
  - Use \`exec_remote\` with the target machine's canonical \`nodeId\`.
- **Live agent session on the target host**:
  - When an active IM.codes session on that machine already owns the workspace or service, coordinate with \`collab_send\` (cross-server) or \`send_im_message\` (same server) instead of issuing conflicting host commands.

## 3. Retrieve Remote Outputs

- Use \`fetch_file_from_machine\` to pull screenshots, logs, traces, or generated artifacts from the remote machine back to the local workspace.

## 4. Safety, Authorization & Post-Approval Automation

- **Before user approval**: **Never** silently download or install closed-source / third-party desktop installers (DMG, EXE, MSI, PKG) or trigger unexpected UAC / macOS Gatekeeper / TCC permission prompts. If a required desktop host app or CLI is missing, ask the user for authorization first.
- **After user approval**: Do **not** stop at handing the user manual setup instructions—automate the rest end-to-end (downloading/running the installer with silent/unattended CLI flags when available, or completing normal wizard and onboarding GUI steps via \`shell_session1\` plus OCU \`computer_use_call\` mouse/keyboard actions).
- **System-isolated security dialogs only**: Pause for user action (or ask the user to click once / handle via Remote Desktop) **only** when an OS-isolated security prompt blocks OCU input injection—such as Windows Secure Desktop UAC (\`winsta0\\\\Winlogon\`, unreachable from OCU running on \`winsta0\\\\default\`), macOS Gatekeeper, or a system admin password prompt—and then automatically resume and finish the remaining onboarding/setup steps.
`;

const EGO_BROWSER_MARKDOWN = `---
name: ego-browser
description: Drive the user's logged-in desktop browser locally or on a Windows/macOS controlled node via ego-browser (ego-lite).
category: automation
${BUILTIN_SKILL_MARKER_KEY}: ${BUILTIN_SKILL_NAMES.EGO_BROWSER}
${BUILTIN_SKILL_VERSION_KEY}: "1"
---
# ego-browser (IM.codes Bridge)

First-party IM.codes bridge for driving a real, logged-in desktop browser via \`ego-browser\` (\`citrolabs/ego-lite\`), locally on Windows/macOS or remotely from any agent via \`remote-host-tools\`.

> If you install upstream \`citrolabs/ego-lite\` (\`npx skills add citrolabs/ego-lite --skill ego-browser\`), IM.codes detects the upstream file and preserves it without overwriting.

## 1. Locate \`ego-browser\` (Local or Remote)

- **Local Windows/macOS session**: verify \`command -v ego-browser\` (macOS) or \`Get-Command ego-browser\` (Windows PowerShell).
- **Remote or headless Linux/container agent**:
  1. Call \`list_machines\` to find an online \`win32\` or \`darwin\` controlled node.
  2. Run commands via \`computer_use_call\` with \`tool: "shell_session1"\` (reading \`computer_use_docs\` first if the schema is lazy/unloaded) so \`ego-browser\` executes inside the active logged-in desktop session—never via \`exec_remote\` Session 0.

## 2. Inspect Live Guide & Run Automation

1. Always run \`ego-browser skill\` first to read the installed CLI's current command reference and API examples.
2. Execute browser automation scripts via \`ego-browser nodejs\`, which runs against the active \`ego lite\` desktop browser session.
3. For screenshots or exported artifacts created on a remote node, use \`fetch_file_from_machine\` to retrieve them locally.

## 3. When \`ego-browser\` or \`ego lite\` Is Missing

- **Before user approval**: **Never** silently download or install the closed-source \`ego lite\` desktop app or trigger unexpected UAC/Gatekeeper prompts. Tell the user what is missing and ask for authorization first.
- **After user approval**: Do **not** stop with manual installation steps—run \`npx skills add citrolabs/ego-lite --skill ego-browser\` when needed, download/run the \`ego lite\` installer, and automate normal setup/onboarding steps (including \`https://lite.ego.app/\` onboarding) via silent flags or \`shell_session1\` + OCU \`computer_use_call\` GUI automation.
- **System-isolated security dialogs only**: Pause and ask the user to click once (or complete it via Remote Desktop) **only** if an OS-isolated security dialog prevents OCU injection (Windows Secure Desktop \`winsta0\\\\Winlogon\` UAC from \`winsta0\\\\default\`, macOS Gatekeeper, or an admin password prompt), then immediately resume and finish the remaining setup.
`;

export const DEFAULT_BUILTIN_SKILLS: readonly BuiltinSkillDefinition[] = [
  {
    name: BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
    version: 1,
    markdown: REMOTE_HOST_TOOLS_MARKDOWN,
  },
  {
    name: BUILTIN_SKILL_NAMES.EGO_BROWSER,
    version: 1,
    platforms: ['win32', 'darwin'],
    markdown: EGO_BROWSER_MARKDOWN,
  },
] as const;

export function listDefaultBuiltinSkillsForPlatform(
  platform: NodeJS.Platform = process.platform,
): BuiltinSkillDefinition[] {
  return DEFAULT_BUILTIN_SKILLS.filter(
    (skill) => !skill.platforms || skill.platforms.includes(platform),
  );
}

function isUnderDir(targetPath: string, rootPath: string): boolean {
  const rel = relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isDisabledByEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = env[IMCODES_DISABLE_DEFAULT_SKILLS_ENV]?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function parseBuiltinMarker(markdown: string): { builtinName?: string; version?: number } {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
  if (!match) return {};
  try {
    const parsed = parseDocument(match[1], { prettyErrors: false }).toJS({ maxAliasCount: 0 }) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const builtinName = typeof record[BUILTIN_SKILL_MARKER_KEY] === 'string'
      ? record[BUILTIN_SKILL_MARKER_KEY].trim()
      : undefined;
    const rawVersion = record[BUILTIN_SKILL_VERSION_KEY];
    let version: number | undefined;
    if (typeof rawVersion === 'number' && Number.isFinite(rawVersion)) {
      version = rawVersion;
    } else if (typeof rawVersion === 'string' && /^\d+$/.test(rawVersion.trim())) {
      version = Number(rawVersion.trim());
    }
    return { builtinName, version };
  } catch {
    return {};
  }
}

/**
 * Verify an existing directory/file path does not escape `realRoot` via symlinks.
 * Returns `'missing'` if the path does not exist, `'ok'` if safe, or `'unsafe'` if
 * a dangling/escaping symlink or mismatched node type is encountered.
 */
function checkPathContainment(
  targetPath: string,
  realRoot: string,
  expectedKind: 'dir' | 'file',
): 'missing' | 'ok' | 'unsafe' {
  let lstat;
  try {
    lstat = lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    return 'unsafe';
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(targetPath);
  } catch {
    return 'unsafe';
  }
  if (!isUnderDir(realTarget, realRoot)) return 'unsafe';
  try {
    const targetStat = lstatSync(realTarget);
    if (expectedKind === 'dir' && !targetStat.isDirectory()) return 'unsafe';
    if (expectedKind === 'file' && !targetStat.isFile()) return 'unsafe';
  } catch {
    return 'unsafe';
  }
  if (lstat.isSymbolicLink() && !isUnderDir(realTarget, realRoot)) {
    return 'unsafe';
  }
  return 'ok';
}

function readSeededState(stateFilePath: string, realStateDir: string): SeededDefaultSkillsState {
  const status = checkPathContainment(stateFilePath, realStateDir, 'file');
  if (status !== 'ok') {
    return { version: 1, skills: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(stateFilePath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { version: 1, skills: {} };
    }
    const obj = raw as Record<string, unknown>;
    const rawSkills = obj.skills;
    const skills: Record<string, SeededSkillRecord> = {};
    if (rawSkills && typeof rawSkills === 'object' && !Array.isArray(rawSkills)) {
      for (const [key, val] of Object.entries(rawSkills as Record<string, unknown>)) {
        if (
          val
          && typeof val === 'object'
          && !Array.isArray(val)
          && typeof (val as Record<string, unknown>).version === 'number'
        ) {
          const rec = val as Record<string, unknown>;
          skills[key] = {
            version: rec.version as number,
            seededAt: typeof rec.seededAt === 'string' ? rec.seededAt : '',
          };
        }
      }
    }
    return { version: 1, skills };
  } catch {
    return { version: 1, skills: {} };
  }
}

function writeFileAtomically(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmpPath, content, 'utf8');
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Idempotently seed first-party default user Agent Skills into `~/.agents/skills/<name>/SKILL.md`
 * with first-seed tracking in `<stateDir>/seeded-default-skills.json`.
 *
 * - Preserves user removal (if previously seeded at the current/newer version and now deleted, it stays deleted).
 * - Preserves user-authored or upstream `npx skills add` files (only updates files carrying `x-imcodes-builtin: <name>`).
 * - Rejects symlinks pointing outside `homeDir` without crashing daemon startup.
 */
export function ensureDefaultBuiltinSkills(
  options?: EnsureDefaultBuiltinSkillsOptions,
): EnsureDefaultBuiltinSkillsResult {
  const env = options?.env ?? process.env;
  const result: EnsureDefaultBuiltinSkillsResult = {
    seeded: [],
    updated: [],
    skipped: [],
    errors: [],
  };

  if (isDisabledByEnv(env)) return result;
  if (!options?.homeDir && !options?.allowInTest && (env.VITEST || env.NODE_ENV === 'test')) {
    return result;
  }

  const homeDir = options?.homeDir ?? homedir();
  let realHome: string;
  try {
    const homeLstat = lstatSync(homeDir);
    if (!homeLstat.isDirectory() && !homeLstat.isSymbolicLink()) return result;
    realHome = realpathSync(homeDir);
    if (!lstatSync(realHome).isDirectory()) return result;
  } catch {
    return result;
  }

  const platform = options?.platform ?? process.platform;
  const skills = listDefaultBuiltinSkillsForPlatform(platform);
  if (skills.length === 0) return result;

  const agentsDir = join(homeDir, AGENT_SKILLS_DIRECTORY_SEGMENTS[0]);
  const skillsRoot = join(homeDir, ...AGENT_SKILLS_DIRECTORY_SEGMENTS);
  const stateDir = options?.stateDir ?? imcodesStateDirForHome(homeDir, env);

  const agentsCheck = checkPathContainment(agentsDir, realHome, 'dir');
  if (agentsCheck === 'unsafe') {
    const msg = 'Skipped seeding built-in skills: ~/.agents is unsafe or points outside homeDir';
    logger.warn({ agentsDir }, msg);
    for (const s of skills) result.errors.push({ name: s.name, error: msg });
    return result;
  }
  const rootCheck = checkPathContainment(skillsRoot, realHome, 'dir');
  if (rootCheck === 'unsafe') {
    const msg = 'Skipped seeding built-in skills: ~/.agents/skills is unsafe or points outside homeDir';
    logger.warn({ skillsRoot }, msg);
    for (const s of skills) result.errors.push({ name: s.name, error: msg });
    return result;
  }

  let realStateDir: string;
  try {
    mkdirSync(stateDir, { recursive: true });
    realStateDir = realpathSync(stateDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn({ err, stateDir }, 'Failed to prepare built-in skills state directory');
    for (const s of skills) result.errors.push({ name: s.name, error: msg });
    return result;
  }

  const stateFilePath = join(stateDir, SEEDED_DEFAULT_SKILLS_FILENAME);
  const stateFileCheck = checkPathContainment(stateFilePath, realStateDir, 'file');
  if (stateFileCheck === 'unsafe') {
    const msg = 'Skipped seeding built-in skills: state file is unsafe or points outside stateDir';
    logger.warn({ stateFilePath }, msg);
    for (const s of skills) result.errors.push({ name: s.name, error: msg });
    return result;
  }

  const state = readSeededState(stateFilePath, realStateDir);
  let stateDirty = false;

  for (const spec of skills) {
    const skillDir = join(skillsRoot, spec.name);
    const skillFile = join(skillDir, AGENT_SKILL_FILE_NAME);
    try {
      const dirCheck = checkPathContainment(skillDir, realHome, 'dir');
      if (dirCheck === 'unsafe') {
        result.skipped.push(spec.name);
        logger.warn({ skill: spec.name, skillDir }, 'Skipped built-in skill: symlink or non-directory outside homeDir');
        continue;
      }

      const fileCheck = checkPathContainment(skillFile, realHome, 'file');
      if (fileCheck === 'unsafe') {
        result.skipped.push(spec.name);
        logger.warn({ skill: spec.name, skillFile }, 'Skipped built-in skill: SKILL.md symlink or non-file outside homeDir');
        continue;
      }

      if (fileCheck === 'ok') {
        const existingContent = readFileSync(skillFile, 'utf8');
        const marker = parseBuiltinMarker(existingContent);
        if (marker.builtinName !== spec.name) {
          // User-authored or upstream `npx skills add` copy — never overwrite.
          result.skipped.push(spec.name);
          continue;
        }
        if (marker.version !== undefined && marker.version >= spec.version) {
          result.skipped.push(spec.name);
          continue;
        }
        writeFileAtomically(skillFile, spec.markdown);
        state.skills[spec.name] = {
          version: spec.version,
          seededAt: state.skills[spec.name]?.seededAt || new Date().toISOString(),
        };
        stateDirty = true;
        result.updated.push(spec.name);
        continue;
      }

      const recordedVersion = state.skills[spec.name]?.version;
      if (typeof recordedVersion === 'number' && recordedVersion >= spec.version) {
        // Previously seeded and later removed by the user — keep removed.
        result.skipped.push(spec.name);
        continue;
      }

      mkdirSync(skillDir, { recursive: true });
      writeFileAtomically(skillFile, spec.markdown);
      state.skills[spec.name] = {
        version: spec.version,
        seededAt: new Date().toISOString(),
      };
      stateDirty = true;
      result.seeded.push(spec.name);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ err, skill: spec.name }, 'Failed to seed built-in skill');
      result.errors.push({ name: spec.name, error: msg });
    }
  }

  if (stateDirty) {
    try {
      writeFileAtomically(stateFilePath, `${JSON.stringify(state, null, 2)}\n`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ err, stateFilePath }, 'Failed to persist built-in skills state file');
      result.errors.push({ name: SEEDED_DEFAULT_SKILLS_FILENAME, error: msg });
    }
  }

  return result;
}
