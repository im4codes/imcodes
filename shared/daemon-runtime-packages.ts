/**
 * Canonical rules for optional platform-native SDK subpackages omitted from the
 * standalone `daemon-runtime` bundle while preserved in root `package.json` for
 * standard `npm install`.
 *
 * Pure erasable TypeScript so Node 24+ `.mjs` build scripts and TypeScript/Vitest
 * suites share one source of truth with zero duplicated string constants.
 */

export const DAEMON_RUNTIME_EXCLUDED_PLATFORM_SDK_SCOPED_BASES = [
  '@anthropic-ai/claude-agent-sdk',
  '@microsoft/copilot-sdk',
] as const;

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
