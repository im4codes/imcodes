/**
 * Shared controllable-machine data hook (web), mirroring `useAliases`.
 *
 * Fetches the caller's controllable machines via `/api/machines` and exposes
 * them across every machine surface (inline `^` autocomplete, @ picker) from a
 * single shared resource. Read-only (no CRUD): a machine is enrolled/revoked
 * elsewhere, not created from the composer.
 *
 * Filtering by `q` is an in-memory NFC, case-insensitive substring match over refName + display
 * name, keeping keystroke filtering instant against the already-loaded list.
 */
import { useMemo } from 'preact/hooks';
import { matchesMachineQuery } from '../machine-grouping.js';
import { createSharedResource } from '../stores/shared-resource.js';
import { listControllableMachines, type MachineListItem } from '../api/machines.js';

export { matchesMachineQuery } from '../machine-grouping.js';

// Does NOT swallow errors — the send path blocks a marker-bearing send when the
// machine list is not successfully loaded (fail-closed), so a rejected fetch
// must surface as `error`, not an empty list.
const machineResource = createSharedResource<MachineListItem[]>({
  fetcher: (): Promise<MachineListItem[]> => listControllableMachines(),
});

/** Filter a machine list in memory by NFC, case-insensitive query or copied `^^(id)-(name)` tag. */
export function filterMachines(list: readonly MachineListItem[], q?: string): MachineListItem[] {
  const trimmed = (q ?? '').trim();
  if (!trimmed) return [...list];
  return list.filter((m) => matchesMachineQuery(m, trimmed));
}

export interface UseMachinesResult {
  machines: MachineListItem[];
  /** In-memory filtered view over refName + displayName for the provided query. */
  filtered: MachineListItem[];
  loaded: boolean;
  loading: boolean;
  error: unknown | null;
  stale: boolean;
  refetch: () => Promise<MachineListItem[] | null>;
}

const EMPTY_MACHINES: MachineListItem[] = [];

/** Shared machine data (read-only). Pass an optional `query` for a filtered view. */
export function useMachines(query?: string): UseMachinesResult {
  const snapshot = machineResource.use();
  const machines = snapshot.value ?? EMPTY_MACHINES;
  const filtered = useMemo(() => filterMachines(machines, query), [machines, query]);
  return {
    machines,
    filtered,
    loaded: snapshot.loaded,
    loading: snapshot.loading,
    error: snapshot.error,
    stale: snapshot.stale,
    refetch: machineResource.reload,
  };
}

/** Read the current shared controllable-machine snapshot without subscribing. */
export function peekMachinesSnapshot(): { machines: MachineListItem[]; loaded: boolean } {
  const snapshot = machineResource.peek();
  return {
    machines: snapshot.value ?? [],
    loaded: snapshot.loaded,
  };
}

/** Reload shared controllable-machine data into the shared cache. */
export function reloadMachines(): Promise<MachineListItem[] | null> {
  return machineResource.reload();
}

/** Test-only: dispose the shared machine resource between test cases. */
export function __resetMachinesForTests(): void {
  machineResource.disposeForTests();
}
