import edgeTargets from '../shared/controlled-node-edge-targets.json' with { type: 'json' };

export { edgeTargets as CONTROLLED_NODE_EDGE_TARGETS };

/**
 * Resolve host build/copy target for `scripts/build-edge-node.mjs` and `scripts/copy-edge-helper.mjs`.
 * Preserves baseline Windows (`win32` -> `WIN_X64`, including Windows ARM64) and macOS (`darwin` -> `MACOS`)
 * defaults, resolves Linux by supported `nodeArches` (`x64`, `arm64`, `arm`/`armv7`), and returns `null` for
 * unsupported platforms/architectures so callers fail closed instead of misclassifying them as `linux-x64`.
 */
export function resolveEdgeScriptHostTarget(platform = process.platform, arch = process.arch) {
  if (platform === edgeTargets.MACOS.nodePlatform) return edgeTargets.MACOS;
  if (platform === edgeTargets.WIN_X64.nodePlatform) return edgeTargets.WIN_X64;
  if (platform === edgeTargets.LINUX_X64.nodePlatform) {
    return Object.values(edgeTargets).find(
      (entry) => entry.nodePlatform === edgeTargets.LINUX_X64.nodePlatform && entry.nodeArches.includes(arch),
    ) ?? null;
  }
  return null;
}

/**
 * Real-platform execution check for built `imcodes-edge` artifacts (`--version` smoke check).
 */
export function canHostExecuteEdgeTarget(spec, platform = process.platform, arch = process.arch) {
  if (!spec) return false;
  if (spec.os === edgeTargets.MACOS.os) return platform === edgeTargets.MACOS.nodePlatform;
  if (spec.os === edgeTargets.WIN_X64.os) {
    return platform === edgeTargets.WIN_X64.nodePlatform
      && (arch === edgeTargets.WIN_X64.arch || arch === edgeTargets.LINUX_ARM64.arch);
  }
  if (spec.os === edgeTargets.LINUX_X64.os) {
    const linuxHost = resolveEdgeScriptHostTarget(platform, arch);
    return Boolean(linuxHost && linuxHost.os === edgeTargets.LINUX_X64.os && linuxHost.arch === spec.arch);
  }
  return false;
}
