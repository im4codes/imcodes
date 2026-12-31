/**
 * Canonical rules for optional platform-native SDK subpackages omitted from the
 * standalone `daemon-runtime` bundle while preserved in root `package.json` for
 * standard `npm install`.
 *
 * Pure erasable TypeScript so Node 24+ `.mjs` build scripts and TypeScript/Vitest
 * suites share one source of truth with zero duplicated string constants.
 */

/**
 * Maximum accepted size (bytes) for a standalone `daemon-runtime-*.manifest.json`
 * across both build/publish verification (`scripts/daemon-runtime-artifacts.mjs`)
 * and server artifact catalog loading (`controlled-node-artifact-catalog.ts`).
 */
export const DAEMON_RUNTIME_MANIFEST_MAX_BYTES = 32 * 1024 * 1024;

export const DAEMON_RUNTIME_EXCLUDED_PLATFORM_SDK_SCOPED_BASES = [
  '@anthropic-ai/claude-agent-sdk',
  '@microsoft/copilot-sdk',
] as const;

/**
 * Optional peer packages kept in root `devDependencies` (to suppress automatic
 * postinstall binary downloads during standard `npm install` / CI) whose pure
 * ESM JS runtime IS included in standalone `daemon-runtime` bundles after
 * pruning unused worker/bundled binary subdirectories.
 */
export const DAEMON_RUNTIME_INCLUDED_OPTIONAL_PEER_PACKAGES = [
  '@qoder-ai/qoder-agent-sdk',
] as const;

const DAEMON_RUNTIME_INCLUDED_OPTIONAL_PEER_PACKAGE_SET = new Set<string>(
  DAEMON_RUNTIME_INCLUDED_OPTIONAL_PEER_PACKAGES,
);

/**
 * Subdirectories stripped from staged `@qoder-ai/qoder-agent-sdk` inside
 * `daemon-runtime` so the ~78 MB unused worker runtime, unsigned bundled CLI
 * binaries, and install scripts are never shipped.
 */
export const DAEMON_RUNTIME_QODER_PRUNED_SUBDIRS = [
  'dist/_worker',
  'dist/_bundled',
  'scripts',
] as const;

/**
 * Returns `true` iff `packageName` is explicitly allowed into standalone
 * `daemon-runtime` despite being marked `dev` / `devOptional` in `package-lock.json`.
 */
export function isIncludedDaemonRuntimeOptionalPeerPackage(packageName: string): boolean {
  return DAEMON_RUNTIME_INCLUDED_OPTIONAL_PEER_PACKAGE_SET.has(packageName);
}

/**
 * Matches only platform-native binary subpackage suffixes such as:
 * - `darwin-arm64`, `darwin-x64`
 * - `linux-arm64`, `linux-arm64-musl`, `linux-x64`, `linux-x64-musl`
 * - `linuxmusl-arm64`, `linuxmusl-x64`
 * - `win32-arm64`, `win32-x64`
 */
export const DAEMON_RUNTIME_EXCLUDED_PLATFORM_SUFFIX_RE =
  /^(?:darwin|linux(?:musl)?|win32)-(?:arm64|x64|ia32|arm)(?:-musl)?$/;

/**
 * Returns `true` iff `packageName` is an optional platform-native binary
 * subpackage of `@anthropic-ai/claude-agent-sdk` or `@microsoft/copilot-sdk`.
 * Preserves the base JS SDK packages, `@anthropic-ai/sdk`,
 * `@anthropic-ai/tokenizer`, `@opencode/*`, `@opencode-ai/*`, and `@opentui/*`.
 */
export function isExcludedDaemonRuntimePlatformSdkPackage(packageName: string): boolean {
  for (const base of DAEMON_RUNTIME_EXCLUDED_PLATFORM_SDK_SCOPED_BASES) {
    const prefix = `${base}-`;
    if (packageName.startsWith(prefix)) {
      const suffix = packageName.slice(prefix.length);
      return DAEMON_RUNTIME_EXCLUDED_PLATFORM_SUFFIX_RE.test(suffix);
    }
  }
  return false;
}

/**
 * Filter excluded platform-native SDK subpackages out of an `optionalDependencies`
 * map for staged `daemon-runtime` `package.json` manifests.
 */
export function filterDaemonRuntimeOptionalDependencies<T extends Record<string, string>>(
  optionalDependencies: T | undefined | null,
): Record<string, string> | undefined {
  if (!optionalDependencies || typeof optionalDependencies !== 'object' || Array.isArray(optionalDependencies)) {
    return undefined;
  }
  const filtered: Record<string, string> = {};
  for (const [name, spec] of Object.entries(optionalDependencies)) {
    if (!isExcludedDaemonRuntimePlatformSdkPackage(name)) {
      filtered[name] = spec;
    }
  }
  return filtered;
}
