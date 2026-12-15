/**
 * Deterministic, collision-avoiding per-server accent palette for Aggregated Workbench tabs.
 *
 * Colors are hand-tuned jewel tones for dark-glass surfaces:
 * - Same `serverId` always hashes to the same preferred slot (FNV-1a 32-bit).
 * - Distinct `serverId`s present together are allocated canonically sorted by
 *   `(preferredSlot, serverId)` so tab drag-and-drop never swaps server colors,
 *   while guaranteeing distinct colors for up to 12 simultaneous servers.
 */
export interface WorkspaceServerAccentColor {
  readonly id: string;
  readonly rgb: string;
  readonly badgeFg: string;
  readonly activeFg: string;
}

export const WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE: readonly WorkspaceServerAccentColor[] = [
  { id: 'sky', rgb: '56, 189, 248', badgeFg: '#7dd3fc', activeFg: '#e0f2fe' },
  { id: 'indigo', rgb: '129, 140, 248', badgeFg: '#a5b4fc', activeFg: '#e0e7ff' },
  { id: 'violet', rgb: '167, 139, 250', badgeFg: '#c4b5fd', activeFg: '#ede9fe' },
  { id: 'fuchsia', rgb: '232, 121, 249', badgeFg: '#f0abfc', activeFg: '#fae8ff' },
  { id: 'rose', rgb: '251, 113, 133', badgeFg: '#fda4af', activeFg: '#ffe4e6' },
  { id: 'orange', rgb: '251, 146, 60', badgeFg: '#fdba74', activeFg: '#ffedd5' },
  { id: 'amber', rgb: '251, 191, 36', badgeFg: '#fcd34d', activeFg: '#fef3c7' },
  { id: 'lime', rgb: '163, 230, 53', badgeFg: '#bef264', activeFg: '#ecfccb' },
  { id: 'emerald', rgb: '52, 211, 153', badgeFg: '#6ee7b7', activeFg: '#d1fae5' },
  { id: 'teal', rgb: '45, 212, 191', badgeFg: '#5eead4', activeFg: '#ccfbf1' },
  { id: 'blue', rgb: '96, 165, 250', badgeFg: '#93c5fd', activeFg: '#dbeafe' },
  { id: 'pink', rgb: '244, 114, 182', badgeFg: '#f9a8d4', activeFg: '#fce7f3' },
] as const;

// Coprime to palette length (12) so collision probing jumps across contrasting hues.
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
