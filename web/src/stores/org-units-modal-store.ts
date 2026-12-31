/**
 * Lightweight external store controlling the OrgUnitsManagerModal and OrgQuickInitModal
 * so neither modal's open/close state lives inside App() root useState.
 */
import { useEffect, useState } from 'preact/hooks';
import { registerAuthScopedCleanup } from './auth-scope.js';

export interface OrgUnitsModalState {
  managerOpen: boolean;
  managerInitialUnitId: string | null;
  quickInitOpen: boolean;
  opcHubOpen: boolean;
}

const CLOSED_STATE: OrgUnitsModalState = Object.freeze({
  managerOpen: false,
  managerInitialUnitId: null,
  quickInitOpen: false,
  opcHubOpen: false,
});

let state: OrgUnitsModalState = CLOSED_STATE;
const listeners = new Set<() => void>();
let cleanupRegistered = false;

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function ensureCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    if (state === CLOSED_STATE) return;
    state = CLOSED_STATE;
    emit();
  });
}

export function openOrgUnitsManager(initialUnitId?: string | null): void {
  ensureCleanup();
  state = {
    managerOpen: true,
    managerInitialUnitId: initialUnitId ?? null,
    quickInitOpen: false,
    opcHubOpen: false,
  };
  emit();
}

export function openOrgQuickInit(): void {
  ensureCleanup();
  state = {
    managerOpen: false,
    managerInitialUnitId: null,
    quickInitOpen: true,
    opcHubOpen: false,
  };
  emit();
}

export function openOpcHub(): void {
  ensureCleanup();
  state = {
    managerOpen: false,
    managerInitialUnitId: null,
    quickInitOpen: false,
    opcHubOpen: true,
  };
  emit();
}

export function closeOrgUnitsModals(): void {
  if (state === CLOSED_STATE) return;
  state = CLOSED_STATE;
  emit();
}

export function useOrgUnitsModalState(): OrgUnitsModalState {
  const [snap, setSnap] = useState<OrgUnitsModalState>(() => state);
  useEffect(() => {
    ensureCleanup();
    setSnap(state);
    const listener = () => setSnap(state);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return snap;
}
