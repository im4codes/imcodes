#!/usr/bin/env node
/**
 * Build, sign, notarize and describe one architecture's macOS remote-desktop
 * component set.
 *
 * This is the step that was missing: `macos-remote-desktop-build.mjs` produced
 * a plan that only tests and the release guard ever read, and nothing executed
 * it. The components are compiled by `build-worker-from-sdk.sh` against the
 * published libwebrtc SDK, signed one file at a time with their own
 * entitlements, notarized one file at a time, verified with the same guards
 * the daemon applies on a user's Mac, and finally described by a manifest
 * the shared strict validator accepts.
 *
 * Notarization is injected rather than called directly, for a reason that is
 * not testability theatre: it needs an Apple notary key that exists only as a
 * CI secret, and a driver that could not be exercised without one would be a
 * driver nobody runs until release day.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MACOS_REMOTE_DESKTOP_BUILD_COMPONENT_ORDER,
  buildMacosRemoteDesktopBuildPlan,
  buildMacosRemoteDesktopManifest,
  verifyBuiltMacosRemoteDesktopComponent,
} from './macos-remote-desktop-build.mjs';
import {
  appendCodesignKeychainArgs,
  notarizeExecutableAsync,
  runCodesignWithTimestampRetry,
} from './macos-release-signing.mjs';
import { isModuleEntry } from './module-entry.mjs';
// From the packaging module, not the TypeScript originals: this runs as
// `node scripts/build-macos-remote-desktop-release.mjs` on a build machine,
// where a .ts import does not resolve. A test asserts the two agree.
import {
  REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME,
  REMOTE_DESKTOP_PROTOCOL_VERSION,
  REMOTE_DESKTOP_WORKER_IPC_VERSION,
} from './remote-desktop-worker-artifacts.mjs';

const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

function run(file, args, options = {}) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    ...options,
  });
}

/**
 * Compile the components, then publish only the components.
 *
 * The build leaves its object files, response files and compile list beside
 * the executables. A release directory must contain EXACTLY the manifest and
 * the components it names -- `assertExactComponentSetEntries` refuses anything
 * else, and rightly: an extra file ships alongside signed artifacts while
 * nothing describes or verifies it. So the build gets a scratch directory of
 * its own, which also keeps its intermediates available for debugging, and the
 * named executables are copied out into the clean one.
 */
export function compileComponents(input, dependencies = {}) {
  const { sdkRoot, artifactRoot, arch, jobs, hostToolchainRoot, fileNames } = input;
  const execute = dependencies.run ?? run;
  const work = dependencies.workDirectory ?? mkdtempSync(join(tmpdir(), 'imcodes-macos-rd-build-'));
  execute('/bin/bash', [
    join(repositoryRoot, 'native', 'macos-remote-desktop', 'build-worker-from-sdk.sh'),
    '--sdk-root', sdkRoot,
    '--artifact-root', work,
    '--target-cpu', arch,
    ...(hostToolchainRoot ? ['--host-toolchain-root', resolve(hostToolchainRoot)] : []),
    ...(jobs === undefined ? [] : ['--jobs', String(jobs)]),
  ], { stdio: ['ignore', 'inherit', 'inherit'] });
  for (const fileName of fileNames) {
    const built = join(work, fileName);
    if (!existsSync(built)) throw new Error(`build produced no ${fileName}`);
    copyFileSync(built, join(artifactRoot, fileName));
    // Preserved explicitly: a component that arrives without its executable
    // bit is signed and verified perfectly and then cannot be launched.
    chmodSync(join(artifactRoot, fileName), 0o755);
  }
  return work;
}

/**
 * Sign one component with its own entitlements.
 *
 * The plan owns the argument list, including the `--identifier` that pins the
 * signature to this component's bundle identifier: two components signed with
 * the same identifier would each satisfy the other's designated requirement.
 */
export function signComponent(component, executablePath, dependencies = {}) {
  const entitlementsPath = join(
    repositoryRoot, 'native', 'macos-remote-desktop', component.entitlementsFile,
  );
  const [tool, ...args] = component.codesign;
  // Matched against `entitlementsFile`, the repository-relative PATH. The
  // plan's `entitlements` field is the parsed plist -- an object -- so
  // comparing against it never matches and codesign is handed a relative path
  // that resolves only when the process happens to be running inside
  // native/macos-remote-desktop.
  const resolved = args.map((argument) => (
    argument === component.entitlementsFile ? entitlementsPath : argument
  ));
  if (!resolved.includes(entitlementsPath)) {
    throw new Error(`codesign arguments for ${component.kind} carry no entitlements path to resolve`);
  }
  const keychainPath = Object.prototype.hasOwnProperty.call(dependencies, 'keychainPath')
    ? dependencies.keychainPath
    : (dependencies.env?.IMCODES_MACOS_KEYCHAIN_PATH ?? process.env.IMCODES_MACOS_KEYCHAIN_PATH);
  return runCodesignWithTimestampRetry(
    tool,
    appendCodesignKeychainArgs([...resolved, executablePath], keychainPath),
    {},
    { ...dependencies, keychainPath: keychainPath ?? '' },
  );
}

/**
 * Notarize each component on its own.
 *
 * Per component rather than one archive of the set, because the record this
 * produces binds a ticket to BYTES: `notarizeExecutable` hashes the artifact
 * it was given. Submitting a zip of all four would record that zip's hash four
 * times -- a number describing none of the components it was attached to.
 *
 * The zipping that Apple's submission format requires is the helper's job, not
 * this one's: `notarytool` accepts only .zip, .pkg and .dmg, so a bare
 * executable is packed for the trip and the ticket record still describes the
 * executable.
 */
export async function notarizeComponents(input, dependencies = {}) {
  const notarize = dependencies.notarize ?? notarizeExecutableAsync;
  const { artifactRoot, components, notaryCredentials } = input;
  // Wait for every started submission (and its `.notarize.zip` `finally` cleanup)
  // to settle before propagating any failure so the CLI cannot exit early with
  // orphaned child processes or temporary archives.
  const settled = await Promise.allSettled(
    components.map(async (component) => [
      component.kind,
      await notarize({
        artifactPath: join(artifactRoot, component.fileName),
        ...notaryCredentials,
      }),
    ]),
  );
  const firstRejection = settled.find((result) => result.status === 'rejected');
  if (firstRejection) {
    throw firstRejection.reason;
  }
  return Object.fromEntries(settled.map((result) => result.value));
}

/**
 * Run a verification tool and report BOTH streams plus its exit status.
 *
 * `spawnSync`, not `execFileSync`, because the guards read output that only
 * exists on stderr: `codesign --display --verbose=4` prints Identifier,
 * TeamIdentifier and the CodeDirectory flags there and leaves stdout empty.
 * An adapter returning stdout alone therefore reported a correctly hardened
 * binary as "not signed with the Hardened Runtime" -- it had simply discarded
 * the stream that said so.
 *
 * `commandText` also refuses a result with no numeric `status`. A non-zero
 * exit is returned rather than thrown, so the guard that asked is the one that
 * names which check failed.
 */
export function commandResult(tool, args) {
  const result = spawnSync(tool, [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) throw result.error;
  return {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
    status: typeof result.status === 'number' ? result.status : 1,
  };
}

/**
 * Everything the daemon checks on a user's Mac, run here instead.
 *
 * Returned measurements are what the manifest describes, so the file that is
 * measured is the file that was verified -- not one re-read afterwards.
 */
export async function verifyComponents(plan, artifactRoot, dependencies = {}) {
  const measured = {};
  for (const component of plan.components) {
    const executablePath = join(artifactRoot, component.fileName);
    measured[component.kind] = await verifyBuiltMacosRemoteDesktopComponent(
      plan, component, executablePath, {
        run: dependencies.run ?? commandResult,
        readFile: dependencies.readFile ?? ((path) => readFile(path)),
      },
    );
  }
  return measured;
}

export async function buildMacosRemoteDesktopRelease(input, dependencies = {}) {
  const phase = input.phase ?? 'all';
  if (phase !== 'all' && phase !== 'prepare' && phase !== 'finalize') {
    throw new Error(`unsupported macOS remote-desktop release phase: ${String(phase)}`);
  }
  const runPrepare = phase === 'all' || phase === 'prepare';
  const runFinalize = phase === 'all' || phase === 'finalize';

  const plan = await buildMacosRemoteDesktopBuildPlan({
    arch: input.arch,
    teamId: input.teamId,
    signingIdentity: input.signingIdentity,
    workerVersion: input.workerVersion,
  });
  const artifactRoot = resolve(input.artifactRoot);

  if (runPrepare) {
    await mkdir(artifactRoot, { recursive: true });

    // Awaited, even though the built-in implementation is synchronous: a hook
    // that silently ignores a returned promise runs the next stage against files
    // that do not exist yet, and the failure surfaces as a missing artifact
    // several steps later.
    await (dependencies.compile ?? compileComponents)({
      sdkRoot: resolve(input.sdkRoot),
      artifactRoot,
      arch: input.arch,
      jobs: input.jobs,
      hostToolchainRoot: input.hostToolchainRoot,
      fileNames: plan.components.map((component) => component.fileName),
    });

    for (const component of plan.components) {
      await (dependencies.sign ?? signComponent)(
        component, join(artifactRoot, component.fileName), dependencies,
      );
    }

    if (!runFinalize) {
      return { plan, artifactRoot };
    }
  }

  const evidence = await (dependencies.notarizeAll ?? notarizeComponents)({
    artifactRoot,
    components: plan.components,
    notaryCredentials: input.notaryCredentials,
  }, dependencies);
  for (const kind of MACOS_REMOTE_DESKTOP_BUILD_COMPONENT_ORDER) {
    if (evidence[kind] === undefined) {
      throw new Error(`notarization produced no evidence for ${kind}`);
    }
  }

  // After notarization, because notarizing does not alter the file but the
  // verification must describe the bytes that shipped, and `spctl` can only
  // reach its verdict once Apple has seen them.
  const measured = await (dependencies.verifyAll ?? verifyComponents)(
    plan, artifactRoot, dependencies,
  );
  for (const component of plan.components) {
    if (measured[component.kind] === undefined) {
      throw new Error(`verification produced no measurement for ${component.kind}`);
    }
  }

  const manifest = buildMacosRemoteDesktopManifest(
    plan, measured, evidence, input.toolchain,
    {
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      ipcVersion: REMOTE_DESKTOP_WORKER_IPC_VERSION,
    },
  );
  await writeFile(
    join(artifactRoot, REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  return { plan, manifest, artifactRoot };
}

/**
 * Named up front rather than discovered as an undefined deep inside notarytool.
 *
 * A missing credential otherwise surfaces as an Apple-side rejection minutes
 * into a release build, with a message about the submission rather than about
 * the variable nobody set.
 */
function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main() {
  const [, , ...argv] = process.argv;
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]?.replace(/^--/u, '');
    if (!key || argv[index + 1] === undefined) {
      throw new Error(
        'usage: build-macos-remote-desktop-release.mjs --arch <arm64|x64> --sdk-root DIR '
        + '--artifact-root DIR --worker-version V [--host-toolchain-root DIR] [--jobs N] '
        + '[--phase <all|prepare|finalize>]',
      );
    }
    options[key] = argv[index + 1];
  }
  const phase = options.phase ?? 'all';
  if (phase !== 'all' && phase !== 'prepare' && phase !== 'finalize') {
    throw new Error(`unsupported --phase value: ${String(phase)}`);
  }
  const teamId = requireEnv('IMCODES_MACOS_TEAM_ID');
  const signingIdentity = requireEnv('IMCODES_MACOS_SIGNING_IDENTITY');
  const needsNotary = phase !== 'prepare';
  const result = await buildMacosRemoteDesktopRelease({
    arch: options.arch,
    sdkRoot: options['sdk-root'],
    artifactRoot: options['artifact-root'],
    workerVersion: options['worker-version'],
    hostToolchainRoot: options['host-toolchain-root'],
    jobs: options.jobs === undefined ? undefined : Number(options.jobs),
    phase,
    teamId,
    signingIdentity,
    // The same three names `macos-release-signing.mjs` already requires, so one
    // set of secrets serves the app bundle and the components.
    notaryCredentials: needsNotary ? {
      apiKeyPath: requireEnv('IMCODES_MACOS_NOTARY_KEY_PATH'),
      apiKeyId: requireEnv('IMCODES_MACOS_NOTARY_KEY_ID'),
      apiIssuer: requireEnv('IMCODES_MACOS_NOTARY_ISSUER'),
    } : undefined,
    toolchain: needsNotary
      ? JSON.parse(readFileSync(join(resolve(options['sdk-root']), 'sdk-build.json'), 'utf8')).toolchain
      : undefined,
  });
  process.stdout.write(`${result.artifactRoot}\n`);
}

if (isModuleEntry(import.meta.url)) {
  await main();
}
