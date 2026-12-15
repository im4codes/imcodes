/**
 * Deterministic, collision-avoiding per-server accent palette for Aggregated Workbench server badges.
 *
 * Colors are restrained mineral/metallic editorial tones with wide perceptual separation
 * (zero harsh primary reds/greens and zero near-duplicate pinks):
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
  { id: 'cobalt', rgb: '100, 158, 226', badgeFg: '#b6d4f8', activeFg: '#e2effd' },
  { id: 'champagne', rgb: '212, 174, 112', badgeFg: '#ebd2a6', activeFg: '#f8ecd6' },
  { id: 'amethyst', rgb: '164, 138, 224', badgeFg: '#cec0f4', activeFg: '#ebe4fc' },
  { id: 'aegean', rgb: '90, 174, 184', badgeFg: '#a8dbe2', activeFg: '#daf1f4' },
  { id: 'copper', rgb: '204, 134, 106', badgeFg: '#e6b9a6', activeFg: '#f6e1d7' },
  { id: 'sage', rgb: '128, 168, 152', badgeFg: '#b2cfc3', activeFg: '#dfece6' },
  { id: 'plum', rgb: '188, 134, 176', badgeFg: '#ddb7d5', activeFg: '#f2e0ee' },
  { id: 'titanium', rgb: '160, 172, 190', badgeFg: '#ccd4e0', activeFg: '#eaeef4' },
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
