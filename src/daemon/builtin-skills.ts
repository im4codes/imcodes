import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { parseDocument } from 'yaml';
import {
  AGENT_SKILL_FILE_NAME,
  AGENT_SKILLS_DIRECTORY_SEGMENTS,
  BUILTIN_SKILL_NAMES,
} from '../../shared/agent-skills.js';
import { ENROLLMENT_OSES, enrollmentOsFromNodePlatform } from '../../shared/remote-exec.js';
import { imcodesStateDirForHome } from '../util/imcodes-state-dir.js';
import logger from '../util/logger.js';

export { BUILTIN_SKILL_NAMES };

export const BUILTIN_SKILL_MARKER_KEY = 'x-imcodes-builtin' as const;
export const BUILTIN_SKILL_VERSION_KEY = 'x-imcodes-builtin-version' as const;
export const SEEDED_DEFAULT_SKILLS_FILENAME = 'seeded-default-skills.json' as const;
export const IMCODES_DISABLE_DEFAULT_SKILLS_ENV = 'IMCODES_DISABLE_DEFAULT_SKILLS' as const;

const WIN_ENROLLMENT_OS = enrollmentOsFromNodePlatform('win32');
const MAC_ENROLLMENT_OS = enrollmentOsFromNodePlatform('darwin');
const LINUX_ENROLLMENT_OS = enrollmentOsFromNodePlatform('linux');
const LIST_MACHINES_OS_VALUES = ENROLLMENT_OSES.join(', ');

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

type ReadSeededStateResult =
  | { status: 'missing'; state: SeededDefaultSkillsState }
  | { status: 'ok'; state: SeededDefaultSkillsState }
  | { status: 'error'; error: string };

interface CreatedSkillRollbackEntry {
  name: string;
  skillDir: string;
  dirCreated: boolean;
  skillFile: string;
  content: string;
}

const REMOTE_HOST_TOOLS_MARKDOWN = `---
name: remote-host-tools
description: Run local or remote host-bound CLIs and desktop/GUI browser tools (ego-browser, agent-browser, playwright-cli, xcodebuild/xcrun, Windows/macOS tools) across managed IM.codes machines.
category: automation
${BUILTIN_SKILL_MARKER_KEY}: ${BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS}
${BUILTIN_SKILL_VERSION_KEY}: "4"
---
# Remote Host Tools

Use this specification whenever a task depends on a host-bound CLI, OS-specific toolchain, logged-in desktop browser, or GUI utility—either on the current machine or on a remote Windows/macOS/Linux controlled node.

## Covered Tool Classes

- **Desktop / logged-in browser automation**: \`ego-browser\`
- **Headless browser & web CLIs**: \`agent-browser\`, \`playwright-cli\`
- **Platform build & device toolchains**: \`xcodebuild\`, \`xcrun\`, Windows/macOS native CLI tools

## 1. Detect Local vs. Remote Target

1. Check locally first (\`command -v <tool>\` on POSIX, \`Get-Command <tool>\` on Windows PowerShell) when the current machine already matches the required OS and session context.
2. When the current environment lacks the tool or OS (for example, a headless Linux agent needing macOS/Windows desktop or Xcode tooling), call \`list_machines\` and pick an \`online: true\` node whose \`os\` matches the target (\`os="${WIN_ENROLLMENT_OS}"\` for Windows, \`os="${MAC_ENROLLMENT_OS}"\` for macOS, \`os="${LINUX_ENROLLMENT_OS}"\` for Linux; valid \`os\` values are \`${LIST_MACHINES_OS_VALUES}\`). Use the entry's \`name\` field as the canonical \`nodeId\` (\`machine\` argument).

## 2. Choose the Right Execution Channel

- **Logged-in desktop, GUI, or interactive browser tools** (such as \`ego-browser\`, tools needing the active user's desktop window session, Keychain/DPAPI, or signed-in browser profile):
  - Use \`computer_use_call\` with \`machine: "<nodeId from name>"\` and \`tool: "shell_session1"\` so the command executes in the logged-in desktop session.
  - If \`computer_use_call\` or \`computer_use_docs\` is not yet loaded in your callable schema, inspect \`computer_use_docs\` first per MCP instructions.
  - Do **not** use \`exec_remote\` for interactive desktop/GUI commands—\`exec_remote\` runs in Session 0 / SYSTEM without access to the user's active desktop session.
  - When chaining known GUI or browser steps (such as fill + click + snapshot), prefer \`browser_batch\` (\`returnSnapshotAfter: true\`) or \`action_batch\` (\`returnStateAfter: "app_state"\`) in one \`computer_use_call\` instead of separate round-trips. Never start \`browser_batch\` with \`browser_wait_for(selector)\` on a freshly opened/restarted \`about:blank\` page—call \`browser_open\` / \`browser_navigate\` to load the target URL first (or put \`browser_navigate\` before \`browser_wait_for\` with sufficient \`timeoutMs\`).
- **Headless or system-level CLIs** (such as \`playwright-cli\`, \`agent-browser\`, \`xcodebuild\`, \`xcrun\`, build/test/diagnostic CLIs):
  - Use \`exec_remote\` with \`machine: "<nodeId from name>"\` (the target machine's canonical \`nodeId\`).
- **Live agent session on the target host**:
  - When an active IM.codes session on that machine already owns the workspace or service, coordinate with \`collab_send\` (cross-server) or \`send_im_message\` (same server) instead of issuing conflicting host commands.

## 3. Retrieve Remote Outputs

- Use \`fetch_file_from_machine\` (passing the canonical \`nodeId\` from \`name\`) to pull screenshots, logs, traces, or generated artifacts from the remote machine back to the local workspace.

## 4. Zero-Token CLI & Scripting SDKs (Scripts / cron \`preCheck\`)

For deterministic, repeatable, or scheduled remote automation (0 LLM tokens when no \`triggerOn\` rule matches; requires Host CLI Control \`cli_control_enabled\` or an unshared owner host plus target \`execEnabled\`), use the local CLI (\`imcodes\` or \`$IMCODES_BIN\`) or the auto-injected SDKs:

- **5-command CLI suite**:
  - \`imcodes machines [--offline] [--json]\` — list controllable nodes and canonical \`nodeId\`s.
  - \`imcodes exec <nodeId> [--shell <shell>] [--timeout <ms>] [--json] (--stdin | -- <cmd>)\` — run Session 0 / SYSTEM commands (exit codes: \`0\` ok, remote exit code, \`124\` timeout, \`125\` indeterminate, \`1\` error). Also supports \`--list-workloads\`, \`--stop <workload>\`, \`--stop-all\`.
  - \`imcodes file send <nodeId> <sourcePath> [--home <dir>] [--json]\` & \`imcodes file fetch <nodeId> <remotePath> <destinationPath> [--overwrite] [--home <dir>] [--json]\` — direct P2P or relay transfer.
  - \`imcodes port-forward open <targetNode> <targetPort> [--listen-port <port>] [--listen-node <node>] [--target-host <host>] [--ttl <seconds>] [--transport <mode>] [--label <text>] [--json]\`, \`list [--node <node>] [--json]\`, \`close [<tunnelId> | --all [--node <node>]] [--json]\`.
  - \`imcodes rcu <nodeId> <tool> [--args <json> | --args-file <path>] [--timeout <ms>] [--json]\` (alias: \`imcodes computer-use\`), including \`shell_session1 (--stdin | -- <cmd>)\` for active desktop sessions and \`imcodes rcu docs [topic]\`.
- **Auto-injected SDKs in cron \`preCheck\` (zero install)**:
  - **Python 3.10+** (\`PYTHONPATH\` / \`$IMCODES_PYTHON_SDK\`): \`from imcodes import Imcodes\` — supports \`machines()\`, \`exec(...)\`, \`exec_many(...)\` (parallel), \`exec_list(...)\`, \`exec_stop(...)\`, \`file_send(...)\`, \`file_fetch(...)\`, \`port_forward_open/list/close(...)\`, \`with im.port_forward(...) as tunnel:\` (auto-cleanup), \`rcu(...)\`, \`rcu_shell_session1(...)\`, \`cloud_docs(...)\`, and \`send(...)\`.
  - **TypeScript / JavaScript** (\`imcodes/sdk\` / \`$IMCODES_TS_SDK\`): \`createImcodesClient()\` / \`ImcodesClient\` — supports \`machines()\`, \`exec(...)\`, \`execMany(...)\`, \`execList(...)\`, \`execStop(...)\`, \`fileSend(...)\`, \`fileFetch(...)\`, \`portForwardOpen/List/Close(...)\`, \`withPortForward(...)\`, \`rcu(...)\`, \`rcuShellSession1(...)\`, \`cloudDocs(...)\`, and \`send(...)\`.

## 5. Safety, Authorization & Post-Approval Automation

- **Before user approval**: **Never** silently download or install closed-source / third-party desktop installers (DMG, EXE, MSI, PKG) or trigger unexpected UAC / macOS Gatekeeper / TCC permission prompts. If a required desktop host app or CLI is missing, ask the user for authorization first.
- **After user approval**: Do **not** stop at handing the user manual setup instructions—automate the rest end-to-end (downloading/running the installer with silent/unattended CLI flags when available, completing normal wizard and onboarding GUI steps, and clicking routine in-scope app/browser/OS permission and confirmation dialogs directly via \`shell_session1\` plus OCU \`computer_use_call\` mouse/keyboard actions instead of asking the user to click them).
- **Locked authorized nodes (\`unlock_screen\`)**: On an already-authorized Windows/macOS controlled node, if the desktop is on the lock screen (password unlock required), proactively invoke \`computer_use_call(machine="<nodeId>", tool="unlock_screen", arguments={})\` (or \`imcodes rcu <nodeId> unlock_screen\`) to trigger configured auto-unlock—never ask for or pass plaintext passwords. Server/host gates (owner/group, host CLI control, host "Allow MCP auto-unlock", and target \`autoUnlockConfigured=true\`) still apply; pause for manual unlock only if refused, unconfigured, or unsupported.
- **System-isolated security dialogs only**: Pause for user action (or ask the user to click once / handle via Remote Desktop) **only** when an OS-isolated security prompt blocks OCU input injection—such as Windows Secure Desktop UAC (\`winsta0\\Winlogon\`, unreachable from OCU running on \`winsta0\\default\`), macOS Gatekeeper, or an OS-isolated admin password prompt—or for CAPTCHA/anti-bot gates and destructive/out-of-scope actions, and then automatically resume and finish the remaining onboarding/setup steps.
`;

const EGO_BROWSER_MARKDOWN = `---
name: ego-browser
description: Drive the user's logged-in desktop browser locally or on a Windows/macOS controlled node via ego-browser (ego-lite).
category: automation
${BUILTIN_SKILL_MARKER_KEY}: ${BUILTIN_SKILL_NAMES.EGO_BROWSER}
${BUILTIN_SKILL_VERSION_KEY}: "2"
---
# ego-browser (IM.codes Bridge)

First-party IM.codes bridge for driving a real, logged-in desktop browser via \`ego-browser\` (\`citrolabs/ego-lite\`), locally on Windows/macOS or remotely from any agent via \`remote-host-tools\`.

> If you install upstream \`citrolabs/ego-lite\` (\`npx skills add citrolabs/ego-lite --skill ego-browser\`), IM.codes detects the upstream file and preserves it without overwriting.

## 1. Locate \`ego-browser\` (Local or Remote)

- **Local Windows/macOS session**: verify \`command -v ego-browser\` (macOS) or \`Get-Command ego-browser\` (Windows PowerShell).
- **Remote or headless Linux/container agent**:
  1. Call \`list_machines\` to find an \`online: true\` controlled node with \`os\` equal to \`${WIN_ENROLLMENT_OS}\` (Windows) or \`${MAC_ENROLLMENT_OS}\` (macOS)—\`list_machines\` returns \`os\` from \`${LIST_MACHINES_OS_VALUES}\` and returns each node's canonical \`nodeId\` in \`name\`.
  2. Pass that canonical \`nodeId\` (from \`name\`) as \`machine\` to \`computer_use_call\` with \`tool: "shell_session1"\` (reading \`computer_use_docs\` first if the schema is lazy/unloaded) so \`ego-browser\` executes inside the active logged-in desktop session—never via \`exec_remote\` Session 0.

## 2. Inspect Live Guide & Run Automation

1. Always run \`ego-browser skill\` first to read the installed CLI's current command reference and API examples.
2. Execute browser automation scripts via \`ego-browser nodejs\`, which runs against the active \`ego lite\` desktop browser session.
3. For screenshots or exported artifacts created on a remote node, use \`fetch_file_from_machine\` (passing the canonical \`nodeId\` from \`name\`) to retrieve them locally.

## 3. When \`ego-browser\` or \`ego lite\` Is Missing

- **Before user approval**: **Never** silently download or install the closed-source \`ego lite\` desktop app or trigger unexpected UAC/Gatekeeper prompts. Tell the user what is missing and ask for authorization first.
- **After user approval**: Do **not** stop with manual installation steps—run \`npx skills add citrolabs/ego-lite --skill ego-browser\` when needed, download/run the \`ego lite\` installer, and automate normal setup/onboarding steps (including \`https://lite.ego.app/\` onboarding) and routine clickable in-scope app/browser/OS permission and confirmation dialogs via silent flags or \`shell_session1\` + OCU \`computer_use_call\` GUI automation instead of asking the user to click them.
- **Locked authorized nodes (\`unlock_screen\`)**: On an already-authorized Windows/macOS controlled node, if the desktop is locked, proactively call \`computer_use_call(machine="<nodeId>", tool="unlock_screen", arguments={})\` (or \`imcodes rcu <nodeId> unlock_screen\`) to trigger configured auto-unlock—never ask for or pass plaintext passwords. Respect all server/host auto-unlock gates and ask for manual unlock only if refused, unconfigured, or unsupported.
- **System-isolated security dialogs only**: Pause and ask the user to click once (or complete it via Remote Desktop) **only** if an OS-isolated security dialog prevents OCU injection (Windows Secure Desktop \`winsta0\\Winlogon\` UAC from \`winsta0\\default\`, macOS Gatekeeper, or an admin password prompt), or for CAPTCHA/anti-bot gates and destructive/out-of-scope actions, then immediately resume and finish the remaining setup.
`;

const IMCODES_GUIDE_MARKDOWN = `---
name: ${BUILTIN_SKILL_NAMES.IMCODES_GUIDE}
description: Look up exact chapters from the bundled offline 7-language IM.codes user manual on demand when explaining features, setup, configuration, real-world use cases, or troubleshooting.
category: general
${BUILTIN_SKILL_MARKER_KEY}: ${BUILTIN_SKILL_NAMES.IMCODES_GUIDE}
${BUILTIN_SKILL_VERSION_KEY}: "3"
---
# IM.codes Offline User Guide

Use this skill when introducing IM.codes core capabilities (including post-onboarding overviews) or answering how to use, install, configure, apply real-world workflows, or troubleshoot IM.codes. Run \`imcodes guide list --lang <locale>\` first as the authoritative 13-chapter master TOC to locate topics—never invent features from memory—then read only the 1–2 relevant chapters in the user's language and never dump the entire manual verbatim.

## Commands (Offline, Zero Network)

- \`imcodes guide list --lang <locale>\` — authoritative 13-chapter master TOC with all subsections (\`zh-CN\`, \`en\`, \`zh-TW\`, \`ja\`, \`ko\`, \`es\`, \`ru\`)
- \`imcodes guide <1..13> --lang <locale>\` — read one chapter (accepts \`6\`, \`ch06\`, \`ch6-sec\`, \`13\`, or title keyword)
- \`imcodes guide search "<keyword>" --lang <locale>\` — keyword search with snippets and follow-up commands

## 13-Chapter Topic Map

1. Product overview & core concepts
2. Installation & self-hosted deployment
3. Binding worker daemons, starting sessions & multi-machine setup
4. Controlled nodes & Remote Computer Use (RCU)
5. Switching models, BYOK & execution pools
6. Task dispatch, 4-tier identity (15-ver history), OPC 2.0 Chairman's Office & Advisory Council
7. Aggregated workspace, pinning, top-right 🌐 Local Web Preview Bookmarks & Mini-Apps Runtime
8. Built-in 4K Remote Desktop (AIDesk), Desktop Wall & AIKVMbox HID/clipboard
9. Scheduled tasks (Cron, \`preCheck\`) & open automation
10. Cloud Docs, Memory Center (4 Tabs), Important Memory & 3-layer Knowledge Mounts
11. Mobile, iPad, Apple Watch, Personal Super-Assistant & Live Control
12. Troubleshooting, security & license
13. Real-world use cases (official API chat bots, 0-token ops, solo workbench & webhooks)
`;

export const DEFAULT_BUILTIN_SKILLS: readonly BuiltinSkillDefinition[] = [
  {
    name: BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS,
    version: 4,
    markdown: REMOTE_HOST_TOOLS_MARKDOWN,
  },
  {
    name: BUILTIN_SKILL_NAMES.EGO_BROWSER,
    version: 2,
    platforms: ['win32', 'darwin'],
    markdown: EGO_BROWSER_MARKDOWN,
  },
  {
    name: BUILTIN_SKILL_NAMES.IMCODES_GUIDE,
    version: 3,
    markdown: IMCODES_GUIDE_MARKDOWN,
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

function readSeededState(stateFilePath: string, realStateDir: string): ReadSeededStateResult {
  const status = checkPathContainment(stateFilePath, realStateDir, 'file');
  if (status === 'missing') {
    return { status: 'missing', state: { version: 1, skills: {} } };
  }
  if (status === 'unsafe') {
    return { status: 'error', error: 'State file is unsafe or points outside stateDir' };
  }
  try {
    const raw = JSON.parse(readFileSync(stateFilePath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { status: 'error', error: 'Invalid seeded-default-skills.json structure' };
    }
    const obj = raw as Record<string, unknown>;
    const rawSkills = obj.skills;
    if (rawSkills !== undefined && (!rawSkills || typeof rawSkills !== 'object' || Array.isArray(rawSkills))) {
      return { status: 'error', error: 'Invalid seeded-default-skills.json skills map' };
    }
    const skills: Record<string, SeededSkillRecord> = {};
    if (rawSkills && typeof rawSkills === 'object') {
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
    return { status: 'ok', state: { version: 1, skills } };
  } catch (err) {
    return { status: 'error', error: err instanceof Error ? err.message : String(err) };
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

function rollbackCreatedSkills(created: readonly CreatedSkillRollbackEntry[], result: EnsureDefaultBuiltinSkillsResult): void {
  const rolledBackNames = new Set<string>();
  for (const entry of created) {
    try {
      const current = readFileSync(entry.skillFile, 'utf8');
      if (current === entry.content) {
        unlinkSync(entry.skillFile);
        rolledBackNames.add(entry.name);
        if (entry.dirCreated) {
          try {
            rmdirSync(entry.skillDir);
          } catch {
            // Leave directory if non-empty or concurrently modified.
          }
        }
      }
    } catch {
      // Best-effort rollback only; never throw.
    }
  }
  if (rolledBackNames.size > 0) {
    result.seeded = result.seeded.filter((name) => !rolledBackNames.has(name));
  }
}

/**
 * Idempotently seed first-party default user Agent Skills into `~/.agents/skills/<name>/SKILL.md`
 * with first-seed tracking in `<stateDir>/seeded-default-skills.json`.
 *
 * - Distinguishes a missing state file from an unreadable/corrupt state file (logging and skipping new seeding on read error).
 * - Rolls back newly created unchanged skill files if persisting `seeded-default-skills.json` fails.
 * - Backfills missing state records for existing IM.codes-marked skills without overwriting custom or upstream files.
 * - Preserves user removal and rejects symlinks pointing outside `homeDir`.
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
  const stateRead = readSeededState(stateFilePath, realStateDir);
  if (stateRead.status === 'error') {
    logger.warn({ stateFilePath, error: stateRead.error }, 'Skipped seeding built-in skills: failed to read state file');
    result.errors.push({ name: SEEDED_DEFAULT_SKILLS_FILENAME, error: stateRead.error });
    for (const s of skills) result.skipped.push(s.name);
    return result;
  }

  const state = stateRead.state;
  let stateDirty = false;
  const createdForRollback: CreatedSkillRollbackEntry[] = [];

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
          // Backfill missing or lower state record for an existing valid IM.codes-marked file.
          const recorded = state.skills[spec.name]?.version;
          if (typeof recorded !== 'number' || recorded < marker.version) {
            state.skills[spec.name] = {
              version: marker.version,
              seededAt: state.skills[spec.name]?.seededAt || new Date().toISOString(),
            };
            stateDirty = true;
          }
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

      const dirCreated = dirCheck === 'missing';
      mkdirSync(skillDir, { recursive: true });
      writeFileAtomically(skillFile, spec.markdown);
      createdForRollback.push({
        name: spec.name,
        skillDir,
        dirCreated,
        skillFile,
        content: spec.markdown,
      });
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
      rollbackCreatedSkills(createdForRollback, result);
    }
  }

  return result;
}
