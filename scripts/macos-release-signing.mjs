// macOS release signing for CI: import a Developer ID identity into a throwaway
// keychain, notarize, staple, and prove the material is gone afterwards.
//
// Mirrors the Windows release-signing flow (import -> sign -> verify -> assert
// cleanup) rather than inventing a second set of conventions. The parts that
// decide something are pure functions so they can be tested without an Apple
// account; the shell calls around them stay thin on purpose.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { macosArtifactCanCarryNotarizationTicket } from '../src/node/macos-apple-trust.mjs';

export const DEFAULT_MACOS_RELEASE_KEYCHAIN_FILENAME = 'imcodes-macos-release-signing.keychain-db';
export const DEFAULT_KEYCHAIN_LOCK_TIMEOUT_MS = 30_000;
export const DEFAULT_KEYCHAIN_LOCK_POLL_INTERVAL_MS = 25;
export const DEFAULT_KEYCHAIN_LOCK_STALE_OWNER_GRACE_MS = 5_000;

export const MACOS_RELEASE_SIGNING_TOOLS = Object.freeze({
  security: '/usr/bin/security',
  defaults: '/usr/bin/defaults',
  codesign: '/usr/bin/codesign',
  productsign: '/usr/bin/productsign',
  pkgutil: '/usr/sbin/pkgutil',
  xcrun: '/usr/bin/xcrun',
  spctl: '/usr/sbin/spctl',
  ditto: '/usr/bin/ditto',
});

export function isMacosAppleDoubleEntryName(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  return name.startsWith('._') || name === '__MACOSX';
}

/**
 * Matches macOS metadata / AppleDouble entries that pollute app bundles and caches:
 * AppleDouble (`._*`), Finder metadata (`.DS_Store`), and Finder zip wrapper (`__MACOSX`).
 * Deliberately does NOT match legitimate dotfiles such as `.bin`, `.npmignore`, `.env`, `.keep`.
 */
export function isMacosMetadataEntryName(name) {
  return isMacosAppleDoubleEntryName(name) || name === '.DS_Store';
}

function isRealDirectoryViaLstat(absPath) {
  try {
    const st = lstatSync(absPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Single shared iterative walker over `rootDir` that never follows symlinks.
 * Safe for 60,000+ entry `.app` bundles, `DT_UNKNOWN` filesystems, and non-directory paths.
 */
function walkMacosMetadataEntries(rootDir, { appleDoubleOnly = false, maxResults = Infinity, onMatch } = {}) {
  if (!rootDir || !existsSync(rootDir) || maxResults <= 0) return [];
  if (!isRealDirectoryViaLstat(rootDir)) return [];
  const matches = appleDoubleOnly ? isMacosAppleDoubleEntryName : isMacosMetadataEntryName;
  const visited = [];
  const stack = [{ absDir: resolve(rootDir), relPrefix: '' }];
  while (stack.length > 0 && visited.length < maxResults) {
    const { absDir, relPrefix } = stack.pop();
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const absPath = join(absDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (matches(entry.name)) {
        onMatch?.(absPath, relPath);
        visited.push(relPath);
        if (visited.length >= maxResults) break;
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() || (!entry.isFile() && isRealDirectoryViaLstat(absPath))) {
        stack.push({ absDir: absPath, relPrefix: relPath });
      }
    }
  }
  return visited.sort();
}

/**
 * Iteratively find macOS metadata entries under `rootDir` without following symlinks.
 */
export function findMacosMetadataFiles(rootDir, { appleDoubleOnly = false, maxResults = 50 } = {}) {
  return walkMacosMetadataEntries(rootDir, { appleDoubleOnly, maxResults });
}

/**
 * Iteratively remove all `._*`, `.DS_Store`, and `__MACOSX` entries under `rootDir`
 * without ever following symlinks or deleting symlink targets.
 */
export function stripMacosMetadataFiles(rootDir) {
  return walkMacosMetadataEntries(rootDir, {
    appleDoubleOnly: false,
    maxResults: Infinity,
    onMatch: (absPath) => {
      rmSync(absPath, { recursive: true, force: true });
    },
  });
}

const NOTARY_FLAG_VALUE_RE = /(^|\s)(--key|--key-id|--issuer)(?:=|\s+)(\S+)/giu;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;

function sanitizeNotaryText(text, secrets = []) {
  let out = redactSecretValues(text, secrets);
  out = out.replace(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(NOTARY_FLAG_VALUE_RE, '$1$2 [REDACTED]');
  return out;
}

function summarizeNotaryLogFailure(logError, secrets = []) {
  const statusLabel = logError?.status ?? logError?.signal ?? logError?.code;
  const stderrText = streamText(logError?.stderr)?.trim();
  const rawMessage = logError instanceof Error ? logError.message : String(logError);
  const strippedMessage = rawMessage.replace(/^Command failed:[^\n]*(?:\n|$)/u, '').trim();
  const detail = stderrText || strippedMessage;
  const safeDetail = sanitizeNotaryText(detail, secrets).replace(/\s+/gu, ' ').trim();
  if (statusLabel !== undefined && safeDetail) {
    return `(${statusLabel}) ${safeDetail}`.slice(0, 300);
  }
  if (safeDetail) return safeDetail.slice(0, 300);
  if (statusLabel !== undefined) return `exit ${statusLabel}`;
  return 'unknown error';
}

/**
 * Format `xcrun notarytool log <submissionId>` output into a bounded, credential-free summary.
 */
export function formatNotarizationLogSummary(rawLog, { maxIssues = 10, maxChars = 4000, redactValues = [] } = {}) {
  const finalize = (text) => {
    const safe = sanitizeNotaryText(text, redactValues).trim();
    if (!safe) return '';
    if (safe.length <= maxChars) return safe;
    return `${safe.slice(0, Math.max(0, maxChars - 16))}... [truncated]`;
  };
  if (rawLog === null || rawLog === undefined) return '';
  let parsed = null;
  if (typeof rawLog === 'object') {
    parsed = rawLog;
  } else {
    const trimmed = String(rawLog).trim();
    if (!trimmed) return '';
    try {
      const candidate = JSON.parse(trimmed);
      if (candidate !== null && typeof candidate === 'object') {
        parsed = candidate;
      } else {
        return finalize(trimmed);
      }
    } catch {
      return finalize(trimmed);
    }
  }

  const lines = [];
  const headerParts = [];
  if (parsed.status !== undefined) headerParts.push(`status=${String(parsed.status)}`);
  if (typeof parsed.statusSummary === 'string' && parsed.statusSummary.trim()) {
    headerParts.push(`summary=${parsed.statusSummary.trim()}`);
  }
  if (headerParts.length > 0) {
    lines.push(`Notary log: ${headerParts.join(' ')}`);
  }
  if (Array.isArray(parsed.issues) && parsed.issues.length > 0) {
    const limit = Math.max(0, maxIssues);
    for (const issue of parsed.issues.slice(0, limit)) {
      if (!issue || typeof issue !== 'object') continue;
      const severity = issue.severity ? `[${String(issue.severity)}]` : '[issue]';
      const arch = issue.architecture ? ` (${String(issue.architecture)})` : '';
      const path = issue.path ? ` ${String(issue.path)}:` : '';
      const message = issue.message ? ` ${String(issue.message)}` : '';
      const docUrl = issue.docUrl ? ` (${String(issue.docUrl)})` : '';
      lines.push(`- ${severity}${arch}${path}${message}${docUrl}`);
    }
    if (parsed.issues.length > limit) {
      lines.push(`... and ${parsed.issues.length - limit} more issue(s)`);
    }
  }
  return finalize(lines.join('\n'));
}

const SHA1_RE = /^[A-F0-9]{40}$/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const IDENTITY_LINE_RE = /^\s*\d+\)\s+([A-F0-9]{40})\s+"([^"]+)"\s*$/gmu;

/**
 * The one identity that may sign a release, or a refusal that says why.
 *
 * `security find-identity` happily lists several certificates, and picking "the
 * first Developer ID" would make a release depend on keychain ordering. Worse,
 * an `Apple Development` certificate signs without complaint and only fails
 * much later at notarization, so it is rejected by name here where the message
 * can still be useful.
 */
export function selectDeveloperIdSigningIdentity(findIdentityOutput, options = {}) {
  const { teamId, certificateType = 'application' } = options;
  if (typeof teamId !== 'string' || !TEAM_ID_RE.test(teamId)) {
    throw new Error('macOS release signing requires a 10-character Apple Team ID');
  }
  const wanted = certificateType === 'installer'
    ? 'Developer ID Installer:'
    : 'Developer ID Application:';
  const identities = [];
  for (const match of String(findIdentityOutput ?? '').matchAll(IDENTITY_LINE_RE)) {
    identities.push({ sha1: match[1], commonName: match[2] });
  }
  if (identities.length === 0) {
    throw new Error('no code-signing identities were found in the signing keychain');
  }

  const developerId = identities.filter((identity) => identity.commonName.startsWith(wanted));
  if (developerId.length === 0) {
    const development = identities.filter((identity) => identity.commonName.startsWith('Apple Development:'));
    if (certificateType === 'application' && development.length > 0) {
      throw new Error(
        'the signing keychain holds an "Apple Development" certificate, not "Developer ID Application". '
        + 'A development certificate signs successfully and is then rejected by notarization, so it cannot '
        + 'produce a release build. Create a Developer ID Application certificate for this team.',
      );
    }
    throw new Error(`no "${wanted.slice(0, -1)}" certificate was found; keychain holds: ${identities.map((i) => i.commonName).join(', ')}`);
  }

  const teamMatched = developerId.filter((identity) => identity.commonName.endsWith(`(${teamId})`));
  if (teamMatched.length === 0) {
    throw new Error(
      `no ${wanted.slice(0, -1)} certificate belongs to team ${teamId}; found: ${developerId.map((i) => i.commonName).join(', ')}`,
    );
  }
  if (teamMatched.length > 1) {
    // Ambiguity is refused, never resolved by ordering: two valid certificates
    // mean the operator has to say which one a release was signed with.
    throw new Error(
      `the signing keychain holds ${teamMatched.length} ${wanted.slice(0, -1)} certificates for team ${teamId}; `
      + `refusing to guess: ${teamMatched.map((i) => `${i.sha1} ${i.commonName}`).join(' | ')}`,
    );
  }

  const [identity] = teamMatched;
  if (!SHA1_RE.test(identity.sha1)) {
    throw new Error(`signing identity fingerprint is not a SHA-1 thumbprint: ${identity.sha1}`);
  }
  return Object.freeze({ ...identity });
}

/**
 * notarytool's JSON, reduced to the two facts a release depends on.
 *
 * Anything other than `Accepted` is a failure even when the command exits 0 --
 * `notarytool submit --wait` reports `Invalid` through its payload, so trusting
 * the exit code alone would ship an unnotarized binary that looks signed.
 */
export function parseNotarizationSubmission(raw) {
  let payload;
  try {
    payload = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new Error('notarytool did not return JSON');
  }
  if (payload === null || typeof payload !== 'object') {
    throw new Error('notarytool returned a non-object submission result');
  }
  const submissionId = payload.id;
  const status = payload.status;
  if (typeof submissionId !== 'string' || submissionId.length === 0) {
    throw new Error('notarytool submission is missing an id');
  }
  if (status !== 'Accepted') {
    const error = new Error(`notarization was not accepted: status=${String(status)} submissionId=${submissionId}`);
    error.submissionId = submissionId;
    error.notaryStatus = status;
    throw error;
  }
  return Object.freeze({ submissionId, status });
}

/**
 * The exact record shape `validMacosNotarization` accepts.
 *
 * Built from observed results only. `stapled`/`stapleValidated` are arguments
 * rather than constants so that a caller cannot claim a stapled ticket it never
 * verified -- the schema requires both to be true, and the honest way to get
 * there is to actually run `stapler validate`.
 */
export function buildNotarizationRecord(input) {
  const { submission, ticketSha256, stapled, stapleValidated } = input;
  if (!submission || typeof submission.submissionId !== 'string') {
    throw new Error('notarization record requires a parsed submission');
  }
  if (typeof ticketSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(ticketSha256)) {
    throw new Error('notarization record requires a lowercase sha256 ticket digest');
  }
  if (stapled !== true || stapleValidated !== true) {
    throw new Error('notarization record refuses to claim an unstapled or unvalidated ticket');
  }
  return Object.freeze({
    status: 'accepted',
    submissionId: submission.submissionId,
    ticketSha256,
    stapled: true,
    stapleValidated: true,
  });
}

/**
 * Cleanup is asserted, not assumed.
 *
 * The Windows job already treats leftover signing material as a build failure;
 * a private key surviving on a runner is the same problem whichever OS leaks it.
 */
export function resolveMacosReleaseKeychainPath(env = process.env) {
  const explicit = typeof env?.IMCODES_MACOS_KEYCHAIN_PATH === 'string'
    ? env.IMCODES_MACOS_KEYCHAIN_PATH.trim()
    : '';
  if (explicit) return explicit;
  const runnerTemp = env?.RUNNER_TEMP ?? env?.TMPDIR ?? '/tmp';
  return join(runnerTemp, DEFAULT_MACOS_RELEASE_KEYCHAIN_FILENAME);
}

export function resolveKeychainSearchListLockDir(options = {}) {
  if (typeof options?.lockDir === 'string' && options.lockDir.trim().length > 0) {
    return options.lockDir.trim();
  }
  const uid = typeof options?.uid === 'number'
    ? options.uid
    : (typeof process.getuid === 'function' ? process.getuid() : 'unknown');
  // Deliberately NOT os.tmpdir(): concurrent CI jobs for the same UID run with
  // different RUNNER_TEMP / TMPDIR directories and MUST share one lock.
  const baseDir = process.platform === 'win32'
    ? (process.env.TEMP ?? process.env.TMP ?? '/tmp')
    : '/tmp';
  return join(baseDir, `imcodes-macos-keychain-search-list-${uid}.lock`);
}

function normalizeKeychainPath(value) {
  const unquoted = String(value ?? '').trim().replace(/^"|"$/gu, '');
  if (!unquoted) return '';
  return resolve(unquoted);
}

function sameKeychainPath(left, right) {
  const a = normalizeKeychainPath(left);
  const b = normalizeKeychainPath(right);
  return Boolean(a && b && a === b);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readLockOwner(ownerPath) {
  try {
    const raw = readFileSync(ownerPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function assertSafeLockDirStat(lockDir) {
  const stat = lstatSync(lockDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`macOS keychain search-list lock path is not a directory: ${lockDir}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`macOS keychain search-list lock is owned by another uid (${stat.uid}): ${lockDir}`);
  }
  return stat;
}

const HOLDER_FILENAME_RE = /^holder\.(\d+)\.[^/]+\.json$/u;

function parseHolderPidFromName(name) {
  const match = HOLDER_FILENAME_RE.exec(name);
  if (!match) return null;
  const pid = Number.parseInt(match[1], 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function unlinkExactFileIgnoringMissing(filePath) {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

function tryRemoveEmptyLockDir(lockDir) {
  try {
    rmdirSync(lockDir);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTEMPTY' || error?.code === 'EBUSY' || error?.code === 'EEXIST') {
      return;
    }
    throw error;
  }
}

function ensureSafeLockDir(lockDir) {
  try {
    mkdirSync(lockDir, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  return assertSafeLockDirStat(lockDir);
}

function inspectAndReclaimStaleLockEntries(lockDir, staleOwnerGraceMs) {
  let entries;
  try {
    entries = readdirSync(lockDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return { liveHolderPid: undefined, shouldWait: false };
    throw error;
  }
  let liveHolderPid;
  let shouldWait = false;
  for (const name of entries) {
    const entryPath = join(lockDir, name);
    let entryStat;
    try {
      entryStat = lstatSync(entryPath);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
      throw new Error(`macOS keychain search-list lock contains unexpected entry: ${entryPath}`);
    }
    const owner = readLockOwner(entryPath);
    const pid = (owner && Number.isInteger(owner.pid) && owner.pid > 0)
      ? owner.pid
      : parseHolderPidFromName(name);
    if (pid !== null) {
      if (isProcessAlive(pid)) {
        liveHolderPid = pid;
        shouldWait = true;
      } else {
        // Unlink ONLY this exact immutable observed entry; never rename or
        // recursively delete the shared lock directory.
        unlinkExactFileIgnoringMissing(entryPath);
      }
      continue;
    }
    if (Date.now() - entryStat.mtimeMs >= staleOwnerGraceMs) {
      unlinkExactFileIgnoringMissing(entryPath);
    } else {
      shouldWait = true;
    }
  }
  if (entries.length > 0 && !shouldWait) {
    tryRemoveEmptyLockDir(lockDir);
  }
  return { liveHolderPid, shouldWait };
}

function publishHolderFileAtomically(lockDir, holderName, payload) {
  const holderPath = join(lockDir, holderName);
  const tempPath = join(dirname(lockDir), `.${basename(lockDir)}.${holderName}.tmp`);
  writeFileSync(tempPath, payload, { mode: 0o600, flag: 'wx' });
  try {
    linkSync(tempPath, holderPath);
  } finally {
    unlinkExactFileIgnoringMissing(tempPath);
  }
  return holderPath;
}

export function withKeychainSearchListLock(fn, options = {}) {
  const lockDir = resolveKeychainSearchListLockDir(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_KEYCHAIN_LOCK_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_KEYCHAIN_LOCK_POLL_INTERVAL_MS;
  const staleOwnerGraceMs = options.staleOwnerGraceMs ?? DEFAULT_KEYCHAIN_LOCK_STALE_OWNER_GRACE_MS;
  const token = `${Date.now()}-${randomBytes(8).toString('hex')}`;
  const holderName = `holder.${process.pid}.${token}.json`;
  const holderPayload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });
  const deadline = Date.now() + timeoutMs;
  let lastHolderPid;
  let holderPath;

  while (!holderPath) {
    try {
      ensureSafeLockDir(lockDir);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    const { liveHolderPid, shouldWait } = inspectAndReclaimStaleLockEntries(lockDir, staleOwnerGraceMs);
    if (liveHolderPid !== undefined) {
      lastHolderPid = liveHolderPid;
    }
    if (!shouldWait) {
      let publishedPath;
      try {
        publishedPath = publishHolderFileAtomically(lockDir, holderName, holderPayload);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      let entries;
      try {
        entries = readdirSync(lockDir);
      } catch (error) {
        unlinkExactFileIgnoringMissing(publishedPath);
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      if (entries.length === 1 && entries[0] === holderName) {
        holderPath = publishedPath;
        break;
      }
      // Lost simultaneous publication race or a stale entry reappeared: unlink
      // ONLY our own holder file, never a sibling's file or the shared dir.
      unlinkExactFileIgnoringMissing(publishedPath);
      tryRemoveEmptyLockDir(lockDir);
    }
    if (Date.now() >= deadline) {
      const holderNote = lastHolderPid ? ` (holder pid=${lastHolderPid})` : '';
      throw new Error(
        `Timed out waiting ${timeoutMs}ms for macOS keychain search-list lock ${lockDir}${holderNote}`,
      );
    }
    const jitterMs = shouldWait ? 0 : (randomBytes(1)[0] % Math.max(2, pollIntervalMs));
    const waitMs = Math.min(Math.max(1, pollIntervalMs + jitterMs), Math.max(1, deadline - Date.now()));
    sleepMs(waitMs);
  }

  try {
    return fn();
  } finally {
    unlinkExactFileIgnoringMissing(holderPath);
    tryRemoveEmptyLockDir(lockDir);
  }
}

export function assertSigningMaterialRemoved(input) {
  const { keychainListOutput, remainingPaths, fileRemovalErrors, searchListUpdateError } = input;
  const leftovers = [];
  if (Array.isArray(remainingPaths) && remainingPaths.length > 0) {
    leftovers.push(...remainingPaths);
  }
  if (Array.isArray(fileRemovalErrors) && fileRemovalErrors.length > 0) {
    leftovers.push(...fileRemovalErrors);
  }
  const keychainPath = input.keychainPath;
  if (typeof keychainPath === 'string' && keychainPath.length > 0
    && parseKeychainSearchList(keychainListOutput).some((entry) => sameKeychainPath(entry, keychainPath))) {
    leftovers.push(keychainPath);
  }
  if (searchListUpdateError) {
    const reason = searchListUpdateError instanceof Error ? searchListUpdateError.message : String(searchListUpdateError);
    leftovers.push(`keychain search-list update failed (${reason})`);
  }
  if (leftovers.length > 0) {
    throw new Error(`macOS release-signing material cleanup was incomplete: ${leftovers.join(', ')}`);
  }
}

async function runAsync(tool, args, options = {}) {
  // Imported lazily so tests that mock `node:child_process` with only sync
  // exports (e.g. `{ execFileSync }`) can still load this module cleanly.
  const { execFile } = await import('node:child_process');
  return new Promise((resolve, reject) => {
    execFile(
      tool,
      args,
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...options },
      (error, stdout, stderr) => {
        if (error) {
          if (error.stdout === undefined) error.stdout = stdout ?? '';
          if (error.stderr === undefined) error.stderr = stderr ?? '';
          reject(error);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''));
      },
    );
  });
}

function redactSecurityArgs(args) {
  const list = Array.isArray(args) ? args.map((item) => String(item)) : [];
  const subcommand = list[0] ?? '';
  const sensitiveFlags = new Set();
  if (subcommand === 'create-keychain' || subcommand === 'unlock-keychain' || subcommand === 'set-keychain-password') {
    sensitiveFlags.add('-p');
  } else if (subcommand === 'import') {
    sensitiveFlags.add('-P');
  } else if (subcommand === 'set-key-partition-list') {
    sensitiveFlags.add('-k');
  }
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (sensitiveFlags.has(arg)) {
      out.push(arg);
      if (i + 1 < list.length) {
        out.push('[REDACTED]');
        i += 1;
      }
      continue;
    }
    let matchedPrefix = false;
    for (const flag of sensitiveFlags) {
      if (arg.startsWith(flag) && arg.length > flag.length) {
        out.push(`${flag}[REDACTED]`);
        matchedPrefix = true;
        break;
      }
    }
    if (!matchedPrefix) out.push(arg);
  }
  return out;
}

function redactSecretValues(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.replaceAll(secret, '[REDACTED]');
    }
  }
  return out;
}

function sanitizeCommandError(error, tool, args, secrets = []) {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const stderr = typeof error?.stderr === 'string'
    ? redactSecretValues(error.stderr, secrets)
    : (Buffer.isBuffer(error?.stderr) ? redactSecretValues(error.stderr.toString('utf8'), secrets) : '');
  const stdout = typeof error?.stdout === 'string'
    ? redactSecretValues(error.stdout, secrets)
    : (Buffer.isBuffer(error?.stdout) ? redactSecretValues(error.stdout.toString('utf8'), secrets) : '');
  let message = redactSecretValues(rawMessage, secrets);
  if (tool === MACOS_RELEASE_SIGNING_TOOLS.security || String(tool).endsWith('/security') || tool === 'security') {
    const safeArgs = redactSecurityArgs(args).join(' ');
    const statusLabel = error?.status ?? error?.signal ?? error?.code ?? 'error';
    const detail = stderr.trim() || stdout.trim();
    if (rawMessage.startsWith('Command failed:')) {
      message = detail
        ? `Command failed: ${tool} ${safeArgs} (${statusLabel}): ${detail}`
        : `Command failed: ${tool} ${safeArgs} (${statusLabel})`;
    }
  }
  const sanitized = new Error(message);
  if (error?.code !== undefined) sanitized.code = error.code;
  if (error?.status !== undefined) sanitized.status = error.status;
  if (error?.signal !== undefined) sanitized.signal = error.signal;
  if (stdout) sanitized.stdout = stdout;
  if (stderr) sanitized.stderr = stderr;
  return sanitized;
}

function run(tool, args, options = {}, meta = {}) {
  try {
    return execFileSync(tool, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
  } catch (error) {
    throw sanitizeCommandError(error, tool, args, meta.secrets);
  }
}

/**
 * Import the release identity into a keychain that exists only for this job.
 *
 * A temporary keychain is not decoration: importing into the login keychain
 * would leave the key behind on a self-hosted runner and would prompt on a
 * hosted one. The partition list is set so codesign can use the key without an
 * interactive unlock, which is the step whose absence produces the notorious
 * "User interaction is not allowed" failure.
 */
/**
 * Build arguments for `security find-identity` according to certificate type.
 * Developer ID Installer certificates are omitted by `-p codesigning` on macOS Keychain.
 */
export function buildSecurityFindIdentityArgs(keychainPath, certificateType = 'application') {
  return certificateType === 'installer'
    ? ['find-identity', '-v', keychainPath]
    : ['find-identity', '-v', '-p', 'codesigning', keychainPath];
}

/** Parse `security list-keychains -d user` output into unquoted keychain paths. */
export function parseKeychainSearchList(output) {
  return String(output ?? '')
    .split('\n')
    .map((line) => line.trim().replace(/^"|"$/gu, ''))
    .filter(Boolean);
}

export function importSigningIdentity(input) {
  const {
    pkcs12Base64,
    pkcs12Password,
    keychainPath,
    keychainPassword,
    teamId,
    runCommand = run,
    lockDir,
    lockTimeoutMs,
    lockPollIntervalMs,
    lockStaleOwnerGraceMs,
  } = input;
  const secrets = [pkcs12Password, keychainPassword].filter((value) => typeof value === 'string' && value.length > 0);
  const runSecurity = (args) => {
    try {
      return runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, args);
    } catch (error) {
      throw sanitizeCommandError(error, MACOS_RELEASE_SIGNING_TOOLS.security, args, secrets);
    }
  };
  const pkcs12Path = `${keychainPath}.p12`;
  writeFileSync(pkcs12Path, Buffer.from(pkcs12Base64, 'base64'), { mode: 0o600 });
  try {
    // Hold the UID-scoped search-list lock across create-keychain through
    // list-keychains update and find-identity because `security create-keychain`
    // can implicitly mutate the user search list on macOS.
    return withKeychainSearchListLock(() => {
      if (!existsSync(keychainPath)) {
        runSecurity(['create-keychain', '-p', keychainPassword, keychainPath]);
      }
      runSecurity(['set-keychain-settings', '-lut', '21600', keychainPath]);
      runSecurity(['unlock-keychain', '-p', keychainPassword, keychainPath]);
      runSecurity([
        'import', pkcs12Path,
        '-k', keychainPath,
        '-P', pkcs12Password,
        '-T', MACOS_RELEASE_SIGNING_TOOLS.codesign,
        '-T', MACOS_RELEASE_SIGNING_TOOLS.productsign,
        '-f', 'pkcs12',
      ]);
      runSecurity([
        'set-key-partition-list',
        '-S', 'apple-tool:,apple:',
        '-s', '-k', keychainPassword, keychainPath,
      ]);
      const existing = parseKeychainSearchList(
        runSecurity(['list-keychains', '-d', 'user']),
      );
      const filteredExisting = existing.filter((entry) => !sameKeychainPath(entry, keychainPath));
      runSecurity(['list-keychains', '-d', 'user', '-s', keychainPath, ...filteredExisting]);
      const certificateType = input.certificateType ?? 'application';
      const findIdentityArgs = buildSecurityFindIdentityArgs(keychainPath, certificateType);
      const found = runSecurity(findIdentityArgs);
      return selectDeveloperIdSigningIdentity(found, {
        teamId,
        certificateType,
      });
    }, {
      lockDir,
      timeoutMs: lockTimeoutMs,
      pollIntervalMs: lockPollIntervalMs,
      staleOwnerGraceMs: lockStaleOwnerGraceMs,
    });
  } finally {
    // The PKCS#12 leaves the disk whether or not the import worked.
    rmSync(pkcs12Path, { force: true });
  }
}

/** Notarize, staple, and prove the ticket is on THIS file. */
/**
 * Can a notarization ticket be attached to this artifact at all?
 *
 * `stapler` writes the ticket into a bundle or container. A bare Mach-O has
 * nowhere to put one -- stapling an executable fails with error 73, and a zip
 * is refused outright ("Stapler is incapable of working with ZIP archive
 * files"). Both were confirmed against a real notarized binary rather than
 * inferred, because the distinction decides whether a release can be verified
 * offline.
 */
export function macosArtifactCanBeSubmittedDirectly(artifactPath) {
  if (typeof artifactPath !== 'string' || artifactPath.length === 0) {
    throw new Error('notarization submission requires an artifact path');
  }
  return /\.(zip|pkg|dmg)$/iu.test(artifactPath.replace(/\/+$/u, ''));
}

export function macosArtifactSupportsStapling(artifactPath) {
  // Delegated, not restated. The daemon applies the same rule when it verifies
  // a shipped component, and two copies of "what can carry a ticket" would
  // drift -- with the weaker copy being the one that decides what ships.
  return macosArtifactCanCarryNotarizationTicket(artifactPath);
}

/**
 * The record for an artifact that was notarized but cannot carry its ticket.
 *
 * Separate from `buildNotarizationRecord`, which refuses to describe an
 * unstapled ticket, because that refusal is right for anything that *could*
 * have been stapled. This one states the weaker fact plainly -- Gatekeeper
 * will check this artifact online on first launch -- and refuses to be used as
 * a way around stapling something staplable.
 */
export function buildUnstapledNotarizationRecord(input) {
  const { submission, ticketSha256, artifactPath } = input;
  if (macosArtifactSupportsStapling(artifactPath)) {
    throw new Error(
      `${artifactPath} can be stapled; refusing to record it as unstapled. `
      + 'Use notarizeAndStaple so the ticket travels with the artifact.',
    );
  }
  if (!submission || typeof submission.submissionId !== 'string') {
    throw new Error('notarization record requires a parsed submission');
  }
  if (typeof ticketSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(ticketSha256)) {
    throw new Error('notarization record requires a lowercase sha256 ticket digest');
  }
  return Object.freeze({
    status: 'accepted',
    submissionId: submission.submissionId,
    ticketSha256,
    stapled: false,
    stapleValidated: false,
    unstapledReason: 'artifact_format_cannot_carry_a_ticket',
  });
}

/**
 * Notarize a bare executable.
 *
 * Apple accepts only containers for submission, so the binary is zipped for the
 * upload and the zip is thrown away afterwards -- the artifact that ships is
 * the executable, whose notarization Apple now records against its own hash.
 */
function assertExecutableNotStaplable(artifactPath) {
  if (macosArtifactSupportsStapling(artifactPath)) {
    throw new Error(`${artifactPath} is a staplable format; use notarizeAndStaple`);
  }
}

export function notarizeExecutable(input, dependencies = {}) {
  const { artifactPath } = input;
  assertExecutableNotStaplable(artifactPath);
  const submission = submitForNotarization(input, dependencies);
  const ticketSha256 = createHash('sha256').update(readFileSync(artifactPath)).digest('hex');
  return buildUnstapledNotarizationRecord({ submission, ticketSha256, artifactPath });
}

/**
 * Non-blocking counterpart to `notarizeExecutable` so independent artifacts
 * can submit and poll `xcrun notarytool submit --wait` concurrently.
 */
export async function notarizeExecutableAsync(input, dependencies = {}) {
  const { artifactPath } = input;
  assertExecutableNotStaplable(artifactPath);
  const read = dependencies.readFile ?? ((path) => readFileSync(path));
  const submission = await submitForNotarizationAsync(input, dependencies);
  const ticketSha256 = createHash('sha256').update(await read(artifactPath)).digest('hex');
  return buildUnstapledNotarizationRecord({ submission, ticketSha256, artifactPath });
}

/**
 * Send one artifact to Apple and wait for the verdict.
 *
 * Two different format questions get confused easily, and they have different
 * answers. What may be SUBMITTED is a .zip, .pkg or .dmg; what may be STAPLED
 * is a .app, .pkg or .dmg. An application bundle sits on one side of each --
 * it has to be zipped to be sent, and the ticket then goes onto the bundle,
 * never onto the zip, which is thrown away. Submitting a .app directly is
 * rejected outright: "must be a zip archive (.zip), flat installer package
 * (.pkg), or UDIF disk image (.dmg)".
 */
/**
 * Failures that are about the network rather than about the artifact.
 *
 * Matched on notarytool's own wording. Anything else -- an authentication
 * failure, a malformed archive, a rejection -- is reported immediately,
 * because retrying it only delays the same answer.
 */
const NOTARIZATION_TRANSPORT_FAILURE =
  /HTTPClientError\.(?:connectTimeout|connectionLost|deadlineExceeded)|NSURLErrorDomain|The request timed out|Could not connect to the server|connection was lost/iu;

const NOTARIZATION_NSURL_AUTH_CODE = /\bcode\s*[:=]\s*-(?:1012|1013)\b/iu;

const NOTARIZATION_AUTH_FAILURE =
  /\bNSURLErrorUser(?:AuthenticationRequired|CancelledAuthentication)\b|\bUser (?:authentication required|cancelled authentication)\b|\bHTTP status(?: code)?\s*[:=]?\s*(?:401|403)\b|\bstatus(?: code)?\s*[:=]\s*(?:401|403)\b|\b(?:401\s+Unauthorized|403\s+Forbidden)\b|\b(?:invalid|missing|expired|revoked|bad|incorrect|unauthorized)\s+(?:credentials?|API\s+key|auth(?:entication)?|issuer|JWT|bearer)\b|\b(?:authentication|authorization)\s+(?:failed|required|error|rejected|denied)\b|\b(?:NOT_AUTHORIZED|INVALID_CREDENTIALS|PERMISSION_DENIED)\b|\bnot\s+authorized\b|\bunauthorized\b|\bforbidden\b/iu;

/**
 * Apple can accept a submission before the ticket is visible to stapler's
 * CloudKit edge. Keep this window bounded, but longer than the 75 seconds that
 * proved insufficient for the DMG in CI. The final value is the maximum sleep;
 * there are seven sleeps and therefore eight total staple attempts.
 */
export const MACOS_NOTARY_SUBMIT_RETRY_DELAYS_SECONDS = Object.freeze([5, 15, 30]);
export const MACOS_STAPLE_RETRY_DELAYS_SECONDS = Object.freeze([5, 10, 20, 30, 45, 60, 60]);
export const MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS = Object.freeze([2, 5, 10, 20]);

const STAPLER_TRANSIENT_FAILURE =
  /HTTPClientError\.(?:connectTimeout|connectionLost|deadlineExceeded)|NSURLErrorDomain|(?:request|operation|connection|network) (?:timed out|was lost)|Could not connect to the server|CloudKit query .* failed|The staple and validate action failed! Error (?:65|73)\b/iu;

const CODESIGN_TIMESTAMP_TRANSIENT_FAILURE =
  /A timestamp was expected but was not found|(?:The )?timestamp (?:service|server|authority) (?:is (?:not |un)available|unavailable|could not be reached|not reachable|failed|returned an error|timed out)|(?:unable to reach|could not connect to|cannot reach|error contacting) (?:the )?timestamp (?:service|server|authority)|(?:could not|unable to|failed to) resolve[^\n]*timestamp|timestamp[^\n]*(?:timed out|time.?out|could not be resolved|unreachable|connection (?:reset|refused|lost|closed))|(?:timed out|time.?out|connection (?:reset|refused|lost|closed))[^\n]*timestamp/iu;

const CODESIGN_PERMANENT_FAILURE =
  /\bno identity found\b|\bThe specified item could not be found in the keychain\b|\bambiguous\b.*\bidentity\b|\bmatches multiple identities\b|\bentitlement(?:s)?\b|\berrSecInternalComponent\b|\b(?:No such file or directory|Operation not permitted|Permission denied|User interaction is not allowed|is already signed|code object is not signed at all|unsealed contents present|bundle format unrecognized|invalid Info\.plist|invalid resource rules|bad option)\b/iu;

function errorText(error) {
  return `${error?.stderr ?? ''}${error?.stdout ?? ''}${error?.message ?? ''}`;
}

function stripCodesignPathPrefix(line) {
  return line.replace(/^\s*(?:\/|\.{1,2}\/|[A-Za-z0-9._-]+\/)[^:\n]*:\s+/u, '');
}

function streamText(value) {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return undefined;
}

function codesignDiagnosticText(error) {
  const stderr = streamText(error?.stderr);
  const stdout = streamText(error?.stdout);
  const hasCapturedStreams = stderr !== undefined || stdout !== undefined;
  const raw = hasCapturedStreams
    ? `${stderr ?? ''}\n${stdout ?? ''}`
    : String(error?.message ?? '');
  return raw
    .split(/\r?\n/u)
    .map(stripCodesignPathPrefix)
    .join('\n')
    .trim();
}

export function isTransientStaplerFailure(error) {
  return STAPLER_TRANSIENT_FAILURE.test(errorText(error));
}

export function isTransientCodesignTimestampFailure(error) {
  const diagnostic = codesignDiagnosticText(error);
  if (!diagnostic || CODESIGN_PERMANENT_FAILURE.test(diagnostic)) {
    return false;
  }
  return CODESIGN_TIMESTAMP_TRANSIENT_FAILURE.test(diagnostic);
}

const SLEEP_WAIT_ARRAY = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepMs(ms) {
  if (!(ms > 0)) return;
  if (SLEEP_WAIT_ARRAY) {
    Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, Math.round(ms));
    return;
  }
  execFileSync('/bin/sleep', [String(ms / 1000)]);
}

function defaultSleepSeconds(seconds) {
  if (!(seconds > 0)) return;
  if (SLEEP_WAIT_ARRAY) {
    Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, Math.round(seconds * 1000));
    return;
  }
  execFileSync('/bin/sleep', [String(seconds)]);
}

async function defaultSleepSecondsAsync(seconds) {
  if (!(seconds > 0)) return;
  await new Promise((resolve) => setTimeout(resolve, Math.round(seconds * 1000)));
}

function inspectCodesignArgs(argList) {
  let isAdHoc = false;
  let isVerify = false;
  let hasKeychain = false;
  let hasTimestamp = false;
  let signInsertIndex = -1;

  for (let index = 0; index < argList.length; index += 1) {
    const arg = argList[index];
    if (arg === '--') break;
    if (arg === '--verify' || arg === '-V') {
      isVerify = true;
    } else if (arg === '--keychain' || arg.startsWith('--keychain=')) {
      hasKeychain = true;
    } else if (arg === '--timestamp' || (arg.startsWith('--timestamp=') && arg !== '--timestamp=none')) {
      hasTimestamp = true;
    } else if (arg === '--sign' || arg === '-s') {
      const identity = argList[index + 1];
      if (identity === '-') {
        isAdHoc = true;
      } else if (typeof identity === 'string' && identity.length > 0 && signInsertIndex === -1) {
        signInsertIndex = index + 2;
      }
      index += 1;
    } else if (arg === '--sign=-' || arg === '-s-') {
      isAdHoc = true;
    } else if (arg.startsWith('--sign=')) {
      if (arg.length > '--sign='.length && signInsertIndex === -1) {
        signInsertIndex = index + 1;
      }
    } else if (arg.startsWith('-s') && !arg.startsWith('--') && arg.length > 2) {
      if (signInsertIndex === -1) {
        signInsertIndex = index + 1;
      }
    }
  }

  return {
    isAdHoc,
    isVerify,
    hasKeychain,
    hasTimestamp: hasTimestamp && !isAdHoc && !isVerify,
    signInsertIndex,
  };
}

/**
 * Append `--keychain <keychainPath>` to real signing `codesign` invocations so
 * concurrent jobs sharing the same macOS UID never depend on the mutable user
 * keychain search list. Never modifies ad-hoc (`--sign -`), `--verify`,
 * already-pinned `--keychain`, or non-signing calls.
 */
export function appendCodesignKeychainArgs(args, keychainPath = process.env.IMCODES_MACOS_KEYCHAIN_PATH) {
  const argList = Array.isArray(args) ? [...args] : [];
  const normalizedKeychain = typeof keychainPath === 'string' ? keychainPath.trim() : '';
  if (!normalizedKeychain) return argList;
  const info = inspectCodesignArgs(argList);
  if (info.isAdHoc || info.isVerify || info.hasKeychain || info.signInsertIndex === -1) {
    return argList;
  }
  argList.splice(info.signInsertIndex, 0, '--keychain', normalizedKeychain);
  return argList;
}

function defaultRunCodesign(tool, args, options = {}) {
  const result = spawnSync(tool, [...args], {
    ...options,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = typeof result.stdout === 'string' ? result.stdout : String(result.stdout ?? '');
  const stderr = typeof result.stderr === 'string' ? result.stderr : String(result.stderr ?? '');
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  if (result.error) {
    result.error.stdout = stdout;
    result.error.stderr = stderr;
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = stderr.trim() || stdout.trim() || `exit status ${result.status ?? result.signal ?? 'unknown'}`;
    const err = new Error(`${tool} ${args.join(' ')} failed (${result.status ?? result.signal}): ${detail}`);
    err.status = result.status;
    err.signal = result.signal;
    err.stdout = stdout;
    err.stderr = stderr;
    throw err;
  }
  return stdout;
}

/**
 * Run `codesign` with bounded retry when `--timestamp` encounters a transient
 * Apple Timestamp Authority error (for example `A timestamp was expected but
 * was not found`). Captures stderr while forwarding streams to CI logs, and
 * fails immediately on non-timestamp errors or invocations without `--timestamp`.
 */
export function runCodesignWithTimestampRetry(tool, args, options = {}, dependencies = {}) {
  const rawArgs = Array.isArray(args) ? [...args] : [];
  const keychainPath = Object.prototype.hasOwnProperty.call(dependencies, 'keychainPath')
    ? dependencies.keychainPath
    : process.env.IMCODES_MACOS_KEYCHAIN_PATH;
  const argList = appendCodesignKeychainArgs(rawArgs, keychainPath);
  const { hasTimestamp } = inspectCodesignArgs(argList);
  const delays = hasTimestamp
    ? (dependencies.retryDelaysSeconds ?? MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS)
    : [];
  const attempts = hasTimestamp ? (dependencies.attempts ?? delays.length + 1) : 1;
  const execute = dependencies.run ?? defaultRunCodesign;
  const sleepSeconds = dependencies.sleep ?? defaultSleepSeconds;
  const hasOptions = options && Object.keys(options).length > 0;

  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return hasOptions ? execute(tool, argList, options) : execute(tool, argList);
    } catch (error) {
      lastError = error;
      if (!hasTimestamp || attempt >= attempts || !isTransientCodesignTimestampFailure(error)) {
        throw error;
      }
      const delay = delays[attempt - 1] ?? delays.at(-1) ?? 0;
      process.stderr.write(`[macOS codesign] transient TSA failure; retry ${attempt + 1}/${attempts} in ${delay}s\n`);
      try {
        if (delay > 0) sleepSeconds(delay);
      } catch {
        // ignore sleep error
      }
    }
  }
  throw lastError;
}

function prepareNotarizationSubmission(input) {
  const { artifactPath, apiKeyPath, apiKeyId, apiIssuer } = input;
  const direct = macosArtifactCanBeSubmittedDirectly(artifactPath);
  const uploadPath = direct ? artifactPath : `${artifactPath}.notarize.zip`;
  const retryDelaysSeconds = input.notarySubmitRetryDelaysSeconds ?? MACOS_NOTARY_SUBMIT_RETRY_DELAYS_SECONDS;
  const attempts = input.submissionAttempts ?? input.attempts ?? (retryDelaysSeconds.length + 1);
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new Error('submissionAttempts must be a positive integer');
  }
  return {
    direct,
    uploadPath,
    attempts,
    retryDelaysSeconds,
    dittoArgs: ['-c', '-k', '--keepParent', artifactPath, uploadPath],
    submitArgs: [
      'notarytool', 'submit', uploadPath,
      '--key', apiKeyPath,
      '--key-id', apiKeyId,
      '--issuer', apiIssuer,
      '--wait',
      '--output-format', 'json',
    ],
  };
}

function isRetryableNotarizationTransportError(error) {
  const text = errorText(error);
  if (NOTARIZATION_AUTH_FAILURE.test(text)) {
    return false;
  }
  if (/\bNSURLErrorDomain\b/iu.test(text) && NOTARIZATION_NSURL_AUTH_CODE.test(text)) {
    return false;
  }
  return NOTARIZATION_TRANSPORT_FAILURE.test(text);
}

function* notarizationSubmissionSteps(input) {
  const { direct, uploadPath, attempts, retryDelaysSeconds, dittoArgs, submitArgs } = prepareNotarizationSubmission(input);
  const { artifactPath, apiKeyPath, apiKeyId, apiIssuer } = input;
  if (!direct && existsSync(artifactPath) && isRealDirectoryViaLstat(artifactPath)) {
    const offending = findMacosMetadataFiles(artifactPath, { appleDoubleOnly: true });
    if (offending.length > 0) {
      throw new Error(
        `Refusing to notarize ${artifactPath}: bundle contains ${offending.length} macOS AppleDouble/metadata `
        + `entr${offending.length === 1 ? 'y' : 'ies'} (ditto -x -k absorbs ._* files and breaks CodeResources): `
        + `${offending.slice(0, 10).join(', ')}`,
      );
    }
  }
  try {
    if (!direct) {
      // `--keepParent` so the archive contains the bundle, not its contents.
      yield { type: 'run', tool: MACOS_RELEASE_SIGNING_TOOLS.ditto, args: dittoArgs };
    }
    // Retried, because the submission crosses the public internet and a single
    // TCP connect timeout otherwise destroys a release that has already spent
    // minutes compiling. Observed exactly that: `HTTPClientError.connectTimeout`
    // on the second of four components, with the same upload succeeding three
    // times in a row immediately afterwards.
    //
    // Bounded and narrow on purpose. Only a TRANSPORT failure is retried: a
    // rejection by Apple is a verdict about the artifact and repeating it would
    // turn a clear "Invalid" into a slow one. And `submit --wait` is safe to
    // repeat -- each attempt is an independent submission with its own id, so a
    // retry cannot corrupt a submission that did in fact arrive.
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const output = yield { type: 'run', tool: MACOS_RELEASE_SIGNING_TOOLS.xcrun, args: submitArgs };
        try {
          return parseNotarizationSubmission(output);
        } catch (parseError) {
          if (parseError && typeof parseError.submissionId === 'string' && parseError.submissionId.length > 0) {
            const notarySecrets = [apiKeyPath, apiKeyId, apiIssuer];
            const logArgs = [
              'notarytool', 'log', parseError.submissionId,
              '--key', apiKeyPath,
              '--key-id', apiKeyId,
              '--issuer', apiIssuer,
            ];
            let summary = '';
            try {
              const rawLog = yield { type: 'log', tool: MACOS_RELEASE_SIGNING_TOOLS.xcrun, args: logArgs };
              summary = formatNotarizationLogSummary(rawLog, { redactValues: notarySecrets });
            } catch (logError) {
              const safeLogMsg = summarizeNotaryLogFailure(logError, notarySecrets);
              process.stderr.write(`[macOS notary] failed to fetch notarytool log for ${parseError.submissionId}: ${safeLogMsg}\n`);
            }
            if (summary) {
              process.stderr.write(`[macOS notary] rejection details for ${parseError.submissionId}:\n${summary}\n`);
              const enriched = new Error(`${parseError.message}\n${summary}`);
              enriched.submissionId = parseError.submissionId;
              enriched.notaryStatus = parseError.notaryStatus;
              throw enriched;
            }
          }
          throw parseError;
        }
      } catch (error) {
        if (attempt === attempts || Boolean(error?.submissionId) || !isRetryableNotarizationTransportError(error)) {
          throw error;
        }
        lastError = error;
        const delay = retryDelaysSeconds[attempt - 1] ?? retryDelaysSeconds.at(-1) ?? 0;
        process.stderr.write(`[macOS notary] transient transport failure; retry ${attempt + 1}/${attempts} in ${delay}s\n`);
        if (delay > 0) {
          yield { type: 'sleep', seconds: delay };
        }
      }
    }
    throw lastError;
  } finally {
    if (!direct) {
      yield { type: 'cleanup', path: uploadPath };
    }
  }
}

function submitForNotarization(input, dependencies = {}) {
  const execSync = dependencies.run ?? run;
  const remove = dependencies.rm ?? ((uploadPath) => rmSync(uploadPath, { force: true }));
  const sleepSeconds = dependencies.sleepSeconds ?? input.sleepSeconds ?? defaultSleepSeconds;
  const steps = notarizationSubmissionSteps(input);
  let next = steps.next();
  while (!next.done) {
    const step = next.value;
    if (step.type === 'cleanup') {
      remove(step.path);
      next = steps.next();
    } else if (step.type === 'sleep') {
      if (step.seconds > 0) {
        try {
          sleepSeconds(step.seconds);
        } catch {
          // ignore sleep error
        }
      }
      next = steps.next();
    } else {
      try {
        next = steps.next(execSync(step.tool, step.args));
      } catch (error) {
        next = steps.throw(error);
      }
    }
  }
  return next.value;
}

async function submitForNotarizationAsync(input, dependencies = {}) {
  const execAsync = dependencies.runAsync ?? runAsync;
  const remove = dependencies.rm ?? ((path) => rmSync(path, { force: true }));
  const sleepAsync = dependencies.sleepAsync ?? input.sleepAsync ?? defaultSleepSecondsAsync;
  const steps = notarizationSubmissionSteps(input);
  let next = steps.next();
  while (!next.done) {
    const step = next.value;
    if (step.type === 'cleanup') {
      await remove(step.path);
      next = steps.next();
    } else if (step.type === 'sleep') {
      if (step.seconds > 0) {
        try {
          await sleepAsync(step.seconds);
        } catch {
          // ignore sleep error
        }
      }
      next = steps.next();
    } else {
      try {
        next = steps.next(await execAsync(step.tool, step.args));
      } catch (error) {
        next = steps.throw(error);
      }
    }
  }
  return next.value;
}

export function notarizeAndStaple(input, dependencies = {}) {
  const { artifactPath } = input;
  const submission = submitForNotarization(input, dependencies);
  // Stapled onto the artifact itself, which for an app is the bundle and not
  // the archive it travelled in.
  // Notarization ticket replication across Apple's CloudKit CDN can take longer
  // than `notarytool --wait` after it reports acceptance. Retry only classified
  // transport/propagation failures; malformed artifacts and other permanent
  // stapler verdicts still fail immediately and can never produce a record.
  const delays = input.stapleRetryDelaysSeconds ?? MACOS_STAPLE_RETRY_DELAYS_SECONDS;
  const attempts = input.stapleAttempts ?? delays.length + 1;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      run(MACOS_RELEASE_SIGNING_TOOLS.xcrun, ['stapler', 'staple', artifactPath]);
      run(MACOS_RELEASE_SIGNING_TOOLS.xcrun, ['stapler', 'validate', artifactPath]);
      lastError = undefined;
      break;
    } catch (error) {
      lastError = error;
      const retryable = isTransientStaplerFailure(error);
      if (!retryable || attempt >= attempts) break;
      if (attempt < attempts) {
        const delay = delays[attempt - 1];
        process.stderr.write(`[macOS stapler] transient failure for ${artifactPath}; retry ${attempt + 1}/${attempts} in ${delay ?? 0}s\n`);
        try {
          if (delay > 0) execFileSync('sleep', [String(delay)]);
        } catch {
          // ignore sleep error
        }
      }
    }
  }
  if (lastError) throw lastError;

  const ticketSha256 = createHash('sha256')
    .update(readFileSync(macosArtifactCanBeSubmittedDirectly(artifactPath)
      ? artifactPath
      : join(artifactPath, 'Contents', 'Info.plist')))
    .digest('hex');
  return buildNotarizationRecord({ submission, ticketSha256, stapled: true, stapleValidated: true });
}

export function resolveCleanupExtraPaths({ runnerTemp, env = process.env } = {}) {
  const defaultNotaryKeyPath = runnerTemp ? join(runnerTemp, 'imcodes-macos-notary.p8') : '';
  return Array.from(new Set([env?.IMCODES_MACOS_NOTARY_KEY_PATH, defaultNotaryKeyPath].filter(Boolean)));
}

/** Delete the throwaway keychain and refuse to finish while anything remains. */
export function removeSigningMaterial(input) {
  const {
    keychainPath,
    extraPaths = [],
    runCommand = run,
    lockDir,
    lockTimeoutMs,
    lockPollIntervalMs,
    lockStaleOwnerGraceMs,
  } = input;
  // Hold the UID-scoped search-list lock across delete-keychain, file cleanup,
  // list-keychains read-modify-write, and the final verification read because
  // `security delete-keychain` can implicitly mutate the user search list.
  withKeychainSearchListLock(() => {
    try {
      runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['delete-keychain', keychainPath]);
    } catch {
      // Already gone, or never created: the assertion below is the real gate.
    }
    const candidatePaths = Array.from(new Set(
      [keychainPath, `${keychainPath}.p12`, ...extraPaths]
        .filter((path) => typeof path === 'string' && path.length > 0),
    ));
    const fileRemovalErrors = [];
    for (const path of candidatePaths) {
      try {
        unlinkSync(path);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          const reason = error?.code ?? (error instanceof Error ? error.message : String(error));
          fileRemovalErrors.push(`unlink failed for ${path} (${reason})`);
        }
      }
    }
    const stillPresent = [];
    for (const path of candidatePaths) {
      try {
        lstatSync(path);
        stillPresent.push(path);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          const reason = error?.code ?? (error instanceof Error ? error.message : String(error));
          fileRemovalErrors.push(`verify failed for ${path} (${reason})`);
        }
      }
    }
    const listed = parseKeychainSearchList(
      runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['list-keychains', '-d', 'user']),
    );
    let searchListUpdateError;
    if (listed.some((entry) => sameKeychainPath(entry, keychainPath))) {
      const remainingKeychains = listed.filter((entry) => !sameKeychainPath(entry, keychainPath));
      try {
        if (remainingKeychains.length > 0) {
          runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['list-keychains', '-d', 'user', '-s', ...remainingKeychains]);
        } else {
          // On macOS, `security list-keychains -d user -s` with zero paths is a no-op;
          // clear DLDBSearchList explicitly when an isolated CI user has no other keychains.
          runCommand(MACOS_RELEASE_SIGNING_TOOLS.defaults, ['write', 'com.apple.security', 'DLDBSearchList', '-array']);
        }
      } catch (error) {
        searchListUpdateError = error;
      }
    }
    assertSigningMaterialRemoved({
      keychainPath,
      keychainListOutput: runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['list-keychains', '-d', 'user']),
      remainingPaths: stillPresent,
      fileRemovalErrors,
      searchListUpdateError,
    });
  }, {
    lockDir,
    timeoutMs: lockTimeoutMs,
    pollIntervalMs: lockPollIntervalMs,
    staleOwnerGraceMs: lockStaleOwnerGraceMs,
  });
}

const PRODUCTSIGN_PERMANENT_FAILURE =
  /\b(?:Could not find appropriate signing identity|The specified item could not be found in the keychain|no identity found|User interaction is not allowed|errSecInternalComponent|No such file or directory|Operation not permitted|Permission denied|unable to (?:write|open|read|create)|cannot (?:open|read|write|create)|error:\s*Cannot read)\b/iu;

function isTransientProductsignTimestampFailure(error) {
  const diagnostic = errorText(error);
  if (!diagnostic || PRODUCTSIGN_PERMANENT_FAILURE.test(diagnostic)) {
    return false;
  }
  return isTransientCodesignTimestampFailure(error);
}

/** Sign a macOS .pkg installer with Developer ID Installer and verify its signature. */
export function signInstallerPackage(input, dependencies = {}) {
  const { pkgPath, identitySha1, outPath, keychainPath } = input;
  if (!pkgPath || !pkgPath.endsWith('.pkg')) {
    throw new Error('signInstallerPackage requires a .pkg artifact path');
  }
  if (!identitySha1) {
    throw new Error('signInstallerPackage requires a signing identity');
  }
  const targetOut = outPath ?? pkgPath;
  const stagedOut = `${targetOut}.signed.tmp.pkg`;
  const args = ['--sign', identitySha1];
  if (keychainPath) args.push('--keychain', keychainPath);
  args.push(pkgPath, stagedOut);
  const execute = dependencies.run ?? run;
  const sleepSeconds = dependencies.sleep ?? defaultSleepSeconds;
  const delays = Array.isArray(dependencies.retryDelaysSeconds)
    ? dependencies.retryDelaysSeconds
    : MACOS_CODESIGN_TIMESTAMP_RETRY_DELAYS_SECONDS;
  const attempts = dependencies.attempts ?? delays.length + 1;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError('signInstallerPackage attempts must be a positive integer');
  }
  const rename = dependencies.rename ?? renameSync;
  const remove = dependencies.rm ?? ((path) => rmSync(path, { force: true }));
  try {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      remove(stagedOut);
      let productsignError;
      try {
        execute(MACOS_RELEASE_SIGNING_TOOLS.productsign, args);
        break;
      } catch (error) {
        productsignError = error;
      }
      if (attempt >= attempts || !isTransientProductsignTimestampFailure(productsignError)) {
        throw productsignError;
      }
      const delay = delays[attempt - 1] ?? delays.at(-1) ?? 0;
      process.stderr.write(`[macOS productsign] transient TSA failure; retry ${attempt + 1}/${attempts} in ${delay}s\n`);
      try {
        if (delay > 0) sleepSeconds(delay);
      } catch {
        // ignore sleep error
      }
    }
    const sigCheck = execute(MACOS_RELEASE_SIGNING_TOOLS.pkgutil, ['--check-signature', stagedOut]);
    if (!sigCheck.includes('signed by a developer certificate')) {
      throw new Error(`pkgutil --check-signature did not verify developer signature for ${stagedOut}`);
    }
    rename(stagedOut, targetOut);
    return { pkgPath: targetOut, signatureReport: sigCheck.trim() };
  } catch (err) {
    remove(stagedOut);
    throw err;
  }
}

function requireEnv(name) {
  const value = process.env[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} is required for macOS release signing`);
  }
  return value;
}

async function main(argv) {
  const mode = argv[0];
  const runnerTemp = process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? '/tmp';
  const keychainPath = resolveMacosReleaseKeychainPath(process.env);

  if (mode === 'import') {
    const identity = importSigningIdentity({
      pkcs12Base64: requireEnv('IMCODES_MACOS_SIGNING_P12_BASE64'),
      pkcs12Password: requireEnv('IMCODES_MACOS_SIGNING_P12_PASSWORD'),
      keychainPassword: requireEnv('IMCODES_MACOS_KEYCHAIN_PASSWORD'),
      teamId: requireEnv('IMCODES_MACOS_TEAM_ID'),
      keychainPath,
    });
    process.stdout.write(`${JSON.stringify({ ...identity, keychainPath })}\n`);
    return;
  }
  if (mode === 'import-installer') {
    const identity = importSigningIdentity({
      pkcs12Base64: process.env.IMCODES_MACOS_INSTALLER_P12_BASE64 || requireEnv('IMCODES_MACOS_SIGNING_P12_BASE64'),
      pkcs12Password: process.env.IMCODES_MACOS_INSTALLER_P12_PASSWORD || requireEnv('IMCODES_MACOS_SIGNING_P12_PASSWORD'),
      keychainPassword: requireEnv('IMCODES_MACOS_KEYCHAIN_PASSWORD'),
      teamId: requireEnv('IMCODES_MACOS_TEAM_ID'),
      keychainPath,
      certificateType: 'installer',
    });
    process.stdout.write(`${JSON.stringify({ ...identity, keychainPath })}\n`);
    return;
  }
  if (mode === 'sign-pkg') {
    const pkgPath = argv[1];
    if (!pkgPath) throw new Error('usage: macos-release-signing.mjs sign-pkg <artifact.pkg>');
    let identitySha1 = process.env.IMCODES_MACOS_INSTALLER_SIGNING_IDENTITY;
    if (!identitySha1) {
      const found = run(MACOS_RELEASE_SIGNING_TOOLS.security, ['find-identity', '-v', keychainPath]);
      identitySha1 = selectDeveloperIdSigningIdentity(found, {
        teamId: requireEnv('IMCODES_MACOS_TEAM_ID'),
        certificateType: 'installer',
      }).sha1;
    }
    const signed = signInstallerPackage({ pkgPath, identitySha1, keychainPath });
    process.stdout.write(`${JSON.stringify(signed)}\n`);
    return;
  }
  if (mode === 'notarize') {
    const artifactPath = argv[1];
    if (!artifactPath) throw new Error('usage: macos-release-signing.mjs notarize <artifact>');
    const credentials = {
      apiKeyPath: requireEnv('IMCODES_MACOS_NOTARY_KEY_PATH'),
      apiKeyId: requireEnv('IMCODES_MACOS_NOTARY_KEY_ID'),
      apiIssuer: requireEnv('IMCODES_MACOS_NOTARY_ISSUER'),
    };
    // The format decides, not the caller: a .app/.dmg/.pkg gets its ticket
    // attached, and a bare executable -- which Apple documents as unable to
    // carry one -- is notarized without pretending it was stapled. Leaving the
    // choice to each call site is how one of them silently stops stapling.
    const record = macosArtifactSupportsStapling(artifactPath)
      ? notarizeAndStaple({ artifactPath, ...credentials })
      : await notarizeExecutableAsync({ artifactPath, ...credentials });
    process.stdout.write(`${JSON.stringify(record)}\n`);
    return;
  }
  if (mode === 'cleanup') {
    removeSigningMaterial({
      keychainPath,
      extraPaths: resolveCleanupExtraPaths({ runnerTemp, env: process.env }),
    });
    return;
  }
  throw new Error('usage: macos-release-signing.mjs <import|notarize|cleanup> [artifact]');
}

if (process.argv[1] && process.argv[1].endsWith('macos-release-signing.mjs')) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
