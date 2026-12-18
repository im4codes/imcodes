// macOS release signing for CI: import a Developer ID identity into a throwaway
// keychain, notarize, staple, and prove the material is gone afterwards.
//
// Mirrors the Windows release-signing flow (import -> sign -> verify -> assert
// cleanup) rather than inventing a second set of conventions. The parts that
// decide something are pure functions so they can be tested without an Apple
// account; the shell calls around them stay thin on purpose.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { macosArtifactCanCarryNotarizationTicket } from '../src/node/macos-apple-trust.mjs';

export const MACOS_RELEASE_SIGNING_TOOLS = Object.freeze({
  security: '/usr/bin/security',
  codesign: '/usr/bin/codesign',
  productsign: '/usr/bin/productsign',
  pkgutil: '/usr/sbin/pkgutil',
  xcrun: '/usr/bin/xcrun',
  spctl: '/usr/sbin/spctl',
  ditto: '/usr/bin/ditto',
});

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
    throw new Error(`notarization was not accepted: status=${String(status)} submissionId=${submissionId}`);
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
export function assertSigningMaterialRemoved(input) {
  const { keychainListOutput, remainingPaths, searchListUpdateError } = input;
  const leftovers = [];
  if (Array.isArray(remainingPaths) && remainingPaths.length > 0) {
    leftovers.push(...remainingPaths);
  }
  const keychainPath = input.keychainPath;
  if (typeof keychainPath === 'string' && keychainPath.length > 0
    && String(keychainListOutput ?? '').includes(keychainPath)) {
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

function run(tool, args, options = {}) {
  return execFileSync(tool, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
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
  const { pkcs12Base64, pkcs12Password, keychainPath, keychainPassword, teamId, runCommand = run } = input;
  const pkcs12Path = `${keychainPath}.p12`;
  writeFileSync(pkcs12Path, Buffer.from(pkcs12Base64, 'base64'), { mode: 0o600 });
  try {
    if (!existsSync(keychainPath)) {
      runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['create-keychain', '-p', keychainPassword, keychainPath]);
    }
    runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['set-keychain-settings', '-lut', '21600', keychainPath]);
    runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['unlock-keychain', '-p', keychainPassword, keychainPath]);
    runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, [
      'import', pkcs12Path,
      '-k', keychainPath,
      '-P', pkcs12Password,
      '-T', MACOS_RELEASE_SIGNING_TOOLS.codesign,
      '-T', MACOS_RELEASE_SIGNING_TOOLS.productsign,
      '-f', 'pkcs12',
    ]);
    runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, [
      'set-key-partition-list',
      '-S', 'apple-tool:,apple:',
      '-s', '-k', keychainPassword, keychainPath,
    ]);
    const existing = parseKeychainSearchList(
      runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['list-keychains', '-d', 'user']),
    );
    const filteredExisting = existing.filter((entry) => entry !== keychainPath);
    runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['list-keychains', '-d', 'user', '-s', keychainPath, ...filteredExisting]);
    const certificateType = input.certificateType ?? 'application';
    const findIdentityArgs = buildSecurityFindIdentityArgs(keychainPath, certificateType);
    const found = runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, findIdentityArgs);
    return selectDeveloperIdSigningIdentity(found, {
      teamId,
      certificateType,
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

export function notarizeExecutable(input) {
  const { artifactPath } = input;
  assertExecutableNotStaplable(artifactPath);
  const submission = submitForNotarization(input);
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

/**
 * Apple can accept a submission before the ticket is visible to stapler's
 * CloudKit edge. Keep this window bounded, but longer than the 75 seconds that
 * proved insufficient for the DMG in CI. The final value is the maximum sleep;
 * there are seven sleeps and therefore eight total staple attempts.
 */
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

function defaultSleepSeconds(seconds) {
  if (!(seconds > 0)) return;
  if (SLEEP_WAIT_ARRAY) {
    Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, Math.round(seconds * 1000));
    return;
  }
  execFileSync('/bin/sleep', [String(seconds)]);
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
  const argList = Array.isArray(args) ? [...args] : [];
  const isAdHoc = argList.some((arg, index) => (
    ((arg === '--sign' || arg === '-s') && argList[index + 1] === '-')
    || arg === '--sign=-'
    || arg === '-s-'
  ));
  const isVerify = argList.includes('--verify') || argList.includes('-V');
  const hasTimestamp = argList.some(
    (arg) => arg === '--timestamp' || (arg.startsWith('--timestamp=') && arg !== '--timestamp=none'),
  ) && !isAdHoc && !isVerify;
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
  const attempts = input.submissionAttempts ?? 3;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new Error('submissionAttempts must be a positive integer');
  }
  return {
    direct,
    uploadPath,
    attempts,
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
  return NOTARIZATION_TRANSPORT_FAILURE.test(errorText(error));
}

function* notarizationSubmissionSteps(input) {
  const { direct, uploadPath, attempts, dittoArgs, submitArgs } = prepareNotarizationSubmission(input);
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
        return parseNotarizationSubmission(output);
      } catch (error) {
        if (attempt === attempts || !isRetryableNotarizationTransportError(error)) throw error;
        lastError = error;
      }
    }
    throw lastError;
  } finally {
    if (!direct) {
      yield { type: 'cleanup', path: uploadPath };
    }
  }
}

function submitForNotarization(input) {
  const steps = notarizationSubmissionSteps(input);
  let next = steps.next();
  while (!next.done) {
    const step = next.value;
    if (step.type === 'cleanup') {
      const uploadPath = step.path;
      rmSync(uploadPath, { force: true });
      next = steps.next();
    } else {
      try {
        next = steps.next(run(step.tool, step.args));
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
  const steps = notarizationSubmissionSteps(input);
  let next = steps.next();
  while (!next.done) {
    const step = next.value;
    if (step.type === 'cleanup') {
      await remove(step.path);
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

export function notarizeAndStaple(input) {
  const { artifactPath } = input;
  const submission = submitForNotarization(input);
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
  const { keychainPath, extraPaths = [], runCommand = run } = input;
  try {
    runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['delete-keychain', keychainPath]);
  } catch {
    // Already gone, or never created: the assertion below is the real gate.
  }
  const remainingPaths = [keychainPath, `${keychainPath}.p12`, ...extraPaths]
    .filter((path) => {
      try {
        readFileSync(path);
        return true;
      } catch {
        return false;
      }
    });
  for (const path of remainingPaths) rmSync(path, { force: true });
  const stillPresent = remainingPaths.filter((path) => {
    try {
      readFileSync(path);
      return true;
    } catch {
      return false;
    }
  });
  const listed = parseKeychainSearchList(
    runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['list-keychains', '-d', 'user']),
  );
  let searchListUpdateError;
  if (listed.some((entry) => entry === keychainPath)) {
    const remainingKeychains = listed.filter((entry) => entry !== keychainPath);
    try {
      runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['list-keychains', '-d', 'user', '-s', ...remainingKeychains]);
    } catch (error) {
      searchListUpdateError = error;
    }
  }
  assertSigningMaterialRemoved({
    keychainPath,
    keychainListOutput: runCommand(MACOS_RELEASE_SIGNING_TOOLS.security, ['list-keychains', '-d', 'user']),
    remainingPaths: stillPresent,
    searchListUpdateError,
  });
}

/** Sign a macOS .pkg installer with Developer ID Installer and verify its signature. */
export function signInstallerPackage(input) {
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
  try {
    run(MACOS_RELEASE_SIGNING_TOOLS.productsign, args);
    const sigCheck = run(MACOS_RELEASE_SIGNING_TOOLS.pkgutil, ['--check-signature', stagedOut]);
    if (!sigCheck.includes('signed by a developer certificate')) {
      throw new Error(`pkgutil --check-signature did not verify developer signature for ${stagedOut}`);
    }
    renameSync(stagedOut, targetOut);
    return { pkgPath: targetOut, signatureReport: sigCheck.trim() };
  } catch (err) {
    rmSync(stagedOut, { force: true });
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
  const keychainPath = join(runnerTemp, 'imcodes-macos-release-signing.keychain-db');

  if (mode === 'import') {
    const identity = importSigningIdentity({
      pkcs12Base64: requireEnv('IMCODES_MACOS_SIGNING_P12_BASE64'),
      pkcs12Password: requireEnv('IMCODES_MACOS_SIGNING_P12_PASSWORD'),
      keychainPassword: requireEnv('IMCODES_MACOS_KEYCHAIN_PASSWORD'),
      teamId: requireEnv('IMCODES_MACOS_TEAM_ID'),
      keychainPath,
    });
    process.stdout.write(`${JSON.stringify(identity)}\n`);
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
    process.stdout.write(`${JSON.stringify(identity)}\n`);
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
