/**
 * Deterministic, collision-avoiding per-server accent palette for Aggregated Workbench server badges.
 *
 * Colors are high-clarity chromatic tones with wide perceptual separation ordered so
 * `+5 mod 8` collision probing alternates sharply across warm/cool hue families
 * (zero neutral grays, zero pure `#ff0000`/`#00ff00`, and zero duplicate pinks/reds):
 * - Same `serverId` always hashes to the same preferred slot (FNV-1a 32-bit).
 * - Distinct `serverId`s present together are allocated canonically sorted by
 *   `(preferredSlot, serverId)` so tab drag-and-drop never swaps server colors,
 *   while guaranteeing distinct colors for up to 8 simultaneous servers.
 */
export interface WorkspaceServerAccentColor {
  readonly id: string;
  readonly rgb: string;
  readonly badgeFg: string;
  readonly activeFg: string;
}

export const WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE: readonly WorkspaceServerAccentColor[] = [
  { id: 'cobalt', rgb: '48, 138, 250', badgeFg: '#f0f7ff', activeFg: '#ffffff' },
  { id: 'jade', rgb: '42, 184, 122', badgeFg: '#effcf5', activeFg: '#ffffff' },
  { id: 'orchid', rgb: '216, 86, 178', badgeFg: '#fdf2fa', activeFg: '#ffffff' },
  { id: 'coral', rgb: '236, 104, 58', badgeFg: '#fff4ef', activeFg: '#ffffff' },
  { id: 'cerulean', rgb: '28, 182, 224', badgeFg: '#eefaff', activeFg: '#ffffff' },
  { id: 'amber', rgb: '226, 162, 34', badgeFg: '#fff9eb', activeFg: '#ffffff' },
  { id: 'teal', rgb: '20, 174, 160', badgeFg: '#edfcf9', activeFg: '#ffffff' },
  { id: 'amethyst', rgb: '160, 96, 246', badgeFg: '#f6f2ff', activeFg: '#ffffff' },
] as const;

// Coprime to palette length (8) so collision probing jumps across contrasting hues.
const COLLISION_PROBE_STRIDE = 5;

/** Deterministic unsigned 32-bit FNV-1a hash for server IDs. */
export function hashWorkspaceServerId(serverId: string): number {
  const normalized = serverId.trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Assign a stable, distinct accent color to each unique `serverId` currently shown
 * in the Aggregated Workbench, independent of tab ordering.
 */
export function resolveWorkspaceAggregateServerColors(
  serverIds: readonly string[],
): Map<string, WorkspaceServerAccentColor> {
  const uniqueIds = Array.from(
    new Set(
      serverIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0),
    ),
  );
  const count = WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE.length;
  const entries = uniqueIds
    .map((serverId) => ({
      serverId,
      preferred: hashWorkspaceServerId(serverId) % count,
    }))
    .sort((a, b) => (a.preferred - b.preferred) || (a.serverId < b.serverId ? -1 : a.serverId > b.serverId ? 1 : 0));

  const used = new Set<number>();
  const result = new Map<string, WorkspaceServerAccentColor>();
  for (const { serverId, preferred } of entries) {
    let chosen = preferred;
    if (used.size < count) {
      for (let step = 0; step < count; step += 1) {
        const candidate = (preferred + step * COLLISION_PROBE_STRIDE) % count;
        if (!used.has(candidate)) {
          chosen = candidate;
          break;
        }
      }
      used.add(chosen);
    } else {
      const overflowIdx = result.size - count;
      chosen = (preferred + (overflowIdx + 1) * COLLISION_PROBE_STRIDE) % count;
    }
    result.set(serverId, WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE[chosen]!);
  }
  return result;
}
