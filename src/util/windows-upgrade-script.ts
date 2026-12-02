import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WINDOWS_UPGRADE_RUNNER_STAGED_FILES } from './windows-upgrade-runner-staged-files.js';
import { encodeVbsAsUtf16 } from './windows-launch-artifacts.js';

/** The filename used by the VBS launcher for the staged runner entrypoint. */
export const WINDOWS_UPGRADE_RUNNER_ENTRY_FILE = 'upgrade.mjs';

/**
 * Copy the Windows upgrade runner and its relative-import closure into the
 * per-upgrade temporary directory.  The returned path is the single source
 * of truth passed to the VBS launcher; callers must not reconstruct it.
 */
export function stageWindowsUpgradeRunner(scriptDir: string, runnerSrc: string): { runnerPath: string } {
  const runnerPath = join(scriptDir, WINDOWS_UPGRADE_RUNNER_ENTRY_FILE);
  const stagedFiles = [
    { relativePath: WINDOWS_UPGRADE_RUNNER_ENTRY_FILE, sourcePath: runnerSrc },
    ...WINDOWS_UPGRADE_RUNNER_STAGED_FILES.map((relativePath) => ({
      relativePath,
      sourcePath: resolve(dirname(runnerSrc), relativePath),
    })),
  ];
  for (const { relativePath, sourcePath } of stagedFiles) {
    const destinationPath = join(scriptDir, relativePath);
    mkdirSync(dirname(destinationPath), { recursive: true });
    writeFileSync(destinationPath, readFileSync(sourcePath));
  }
  return { runnerPath };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** Build a VBS launcher that runs `<nodeExe> <runner.mjs> <args...>`
 *  hidden + detached.  This replaces the historical pattern of
 *  wscript→VBS→batch.cmd by running Node directly — eliminating every
 *  cmd.exe parser quirk we kept hitting (paren-counting in if-blocks,
 *  `timeout /t` requiring a console, `del` silent failures, codepage
 *  issues with non-ASCII paths).  Node's fs APIs use the Windows
 *  wide-char API natively, so paths with Chinese / Cyrillic / etc.
 *  characters round-trip without encoding games.
 *
 *  Encoding: the caller MUST write the result as UTF-16 LE with BOM
 *  (encodeVbsAsUtf16).  wscript parses BOM-less files as the system
 *  codepage, which mangles non-ASCII paths in usernames and %TEMP%.
 *
 *  VBS quoting rules: backslashes are NOT escape characters in VBS,
 *  and `""` inside a string literal is one literal `"`.  So a path
 *  with backslashes embeds verbatim — no doubling, no escaping. */
export function buildWindowsUpgradeRunnerVbs(input: {
  nodeExe: string;
  runnerPath: string;
  args: readonly string[];
  resultFile?: string;
}): string {
  const { nodeExe, runnerPath, args, resultFile } = input;
  // Each command-line token wraps in `""..""`: opens a string, embeds
  // a literal `"`, then the token, then closes with another literal `"`.
  // The OUTER `"` of the WshShell.Run argument is the literal pair we
  // generate at join time.
  const tokens = [nodeExe, runnerPath, ...args].map((s) => `""${s}""`);
  const cmdLine = tokens.join(' ');
  const lines = [
    'On Error Resume Next',
    'Set WshShell = CreateObject("WScript.Shell")',
    'If Err.Number = 0 Then',
    `WshShell.Run "${cmdLine}", 0, False`,
    'End If',
    'If Err.Number <> 0 Then',
  ];
  if (resultFile) {
    const escapedResultFile = resultFile.replaceAll('"', '""');
    lines.push(
      'Err.Clear',
      'Set Fso = CreateObject("Scripting.FileSystemObject")',
      `Set OutFile = Fso.CreateTextFile("${escapedResultFile}", True, False)`,
      'If Err.Number = 0 Then',
      'OutFile.WriteLine "{""status"":""failed"",""error"":""vbs_launch_failed""}"',
      'OutFile.Close',
      'End If',
    );
  }
  lines.push('WScript.Quit 1', 'End If', '');
  return lines.join('\r\n');
}

/** Resolve the absolute path to the bundled JS upgrade runner.
 *
 *  The `.mjs` file ships alongside this `.ts`'s compiled output via
 *  `scripts/copy-worker-bootstraps.mjs` (any `*.mjs` under `src/`
 *  gets copied to `dist/src/` after `tsc`).  Resolving via
 *  import.meta.url means the path works for any npm prefix layout
 *  (default %APPDATA%\npm, nvm, fnm, volta, system).
 *
 *  Caller MUST copy the file into a per-upgrade tmp dir BEFORE
 *  spawning it — otherwise the in-flight `npm install -g` will
 *  overwrite the runner out from under itself when the new version's
 *  files land at the same global path. */
export function resolveWindowsUpgradeRunnerPath(): string {
  // dist/src/util/windows-upgrade-script.js → same dir, .mjs sibling.
  const builtSibling = resolve(__dirname, 'windows-upgrade-runner.mjs');
  if (existsSync(builtSibling)) return builtSibling;
  // Dev fallback: running this file via tsx without a `npm run build`.
  // src/ has the source .mjs, but it's not yet copied to dist/.
  const devSrc = resolve(__dirname, '..', '..', 'src', 'util', 'windows-upgrade-runner.mjs');
  if (existsSync(devSrc)) return devSrc;
  // Last resort — return the expected path even if missing so the
  // caller can fail loudly with a "file not found" instead of a silent
  // wrong-path bug.
  return builtSibling;
}

/** Resolve the npm global prefix that owns a running packaged daemon.
 * A daemon may be installed under an isolated/custom prefix (nvm/fnm/volta,
 * or a test HOME).  npm's ambient `prefix -g` can point at a different
 * installation, so derive the prefix from `<prefix>/node_modules/imcodes/...`.
 */
export function resolveWindowsUpgradePrefix(runnerPath: string): string | null {
  const normalized = runnerPath.replaceAll('\\', '/');
  const marker = '/node_modules/imcodes/';
  const index = normalized.toLowerCase().lastIndexOf(marker);
  if (index <= 0) return null;
  const prefix = normalized.slice(0, index);
  return prefix || null;
}


/**
 * Stage the Windows upgrade runner into `scriptDir` and start it hidden and fully
 * detached (wscript -> node upgrade.mjs), exactly as the daemon's own upgrade does.
 * The daemon and `imcodes upgrade` share this one launcher: whoever asked for the
 * upgrade can exit, or be killed, without touching the install. Throws when the
 * runner cannot be staged (nothing has been started then).
 */
export function launchWindowsUpgrade(input: {
  scriptDir: string;
  logFile: string;
  pkgSpec: string;
  /** Pinned version, or `latest`. */
  targetVer: string;
  /** Registry base, or '-' for npm's ambient default. */
  registryArg: string;
  /** Running version for the `latest` downgrade guard; '' disables it (an explicit CLI request). */
  currentVer: string;
  /** Explicit npm global prefix override (used when bundled daemon-runtime falls back to a legacy npm install). */
  npmPrefix?: string;
  /** Explicit Node executable override matching the fallback legacy install. */
  nodeBin?: string;
  /** Fallback npm pkgSpec (e.g. `imcodes@2026.x.y`) when `pkgSpec` is a local R2 tarball. */
  fallbackPkgSpec?: string;
  /** Optional unpacked size estimate in bytes when installing a local tarball (avoids `npm view`). */
  expectedBytes?: number;
}): { runnerCopy: string; resultFile: string; wscriptChild: ReturnType<typeof spawn> } {
  const nodeExe = input.nodeBin?.trim() || process.execPath;
  const npmBin = join(dirname(nodeExe), 'npm.cmd');
  const trimmedPrefix = input.npmPrefix?.trim() || '';
  const prefixNpmBin = trimmedPrefix ? join(trimmedPrefix, 'npm.cmd') : '';
  const npmCmd = existsSync(npmBin)
    ? npmBin
    : (prefixNpmBin && existsSync(prefixNpmBin) ? prefixNpmBin : 'npm');
  const runnerSrc = resolveWindowsUpgradeRunnerPath();
  const npmPrefix = trimmedPrefix || resolveWindowsUpgradePrefix(runnerSrc);
  // Stage the runner with its complete relative-import closure because npm can
  // replace the installed package while the upgrade is running.
  const runnerCopy = stageWindowsUpgradeRunner(input.scriptDir, runnerSrc).runnerPath;

  // No cleanup timer of our own: a fixed-delay `rmdir` of this directory would delete the runner, its helper
  // and its log while a real install (minutes) is still running. The runner removes the directory itself
  // after a successful run and deliberately keeps it, log included, after a failed one.
  const upgradeVbsPath = join(input.scriptDir, 'upgrade.vbs');
  const runnerArgs = [input.logFile, npmCmd, input.pkgSpec, input.targetVer, input.scriptDir, input.registryArg, input.currentVer, npmPrefix ?? ''];
  if (input.fallbackPkgSpec || input.expectedBytes) {
    runnerArgs.push(
      input.fallbackPkgSpec?.trim() || '',
      input.expectedBytes && Number.isFinite(input.expectedBytes) && input.expectedBytes > 0
        ? String(Math.floor(input.expectedBytes))
        : '',
    );
  }
  const resultFile = join(input.scriptDir, 'upgrade-result.json');
  writeFileSync(upgradeVbsPath, encodeVbsAsUtf16(buildWindowsUpgradeRunnerVbs({
    nodeExe,
    runnerPath: runnerCopy,
    args: runnerArgs,
    resultFile,
  })));

  const wscriptChild = spawn('wscript', [upgradeVbsPath], { detached: true, stdio: 'ignore', windowsHide: true });
  wscriptChild.unref();
  return { runnerCopy, resultFile, wscriptChild };
}
