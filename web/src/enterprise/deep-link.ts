import type { HashState } from '../hooks/useHashState.js';
import type { EnterpriseWebPlugin } from './contract.js';

export type EnterpriseLocationLike = Pick<Location, 'hash' | 'search' | 'pathname'>;

const EMPTY_HASH_STATE: HashState = {
  serverId: null,
  sessionName: null,
  sharedEntryId: null,
};

export function readWindowLocationLike(): EnterpriseLocationLike | null {
  if (typeof window === 'undefined' || !window.location) return null;
  return {
    hash: window.location.hash,
    search: window.location.search,
    pathname: window.location.pathname,
  };
}

/**
 * Safely query whether the optional Enterprise Web plugin owns the current URL
 * deep link and wants its console auto-opened while keeping the URL intact.
 */
export function shouldAutoOpenEnterpriseConsole(
  plugin: Pick<EnterpriseWebPlugin, 'enabled' | 'shouldAutoOpenConsole'>,
  location: EnterpriseLocationLike | null | undefined,
): boolean {
  if (!plugin.enabled || typeof plugin.shouldAutoOpenConsole !== 'function' || !location) {
    return false;
  }
  try {
    return Boolean(plugin.shouldAutoOpenConsole(location));
  } catch {
    return false;
  }
}

export function readAppHashState(
  plugin: Pick<EnterpriseWebPlugin, 'enabled' | 'shouldAutoOpenConsole'>,
  readRawHash: () => HashState,
  location: EnterpriseLocationLike | null | undefined = readWindowLocationLike(),
): HashState {
  if (shouldAutoOpenEnterpriseConsole(plugin, location)) {
    return { ...EMPTY_HASH_STATE };
  }
  return readRawHash();
}

export function resolveInitialAppRouteState(
  plugin: Pick<EnterpriseWebPlugin, 'enabled' | 'shouldAutoOpenConsole'>,
  resolveRoute: () => HashState,
  location: EnterpriseLocationLike | null | undefined = readWindowLocationLike(),
): HashState {
  if (shouldAutoOpenEnterpriseConsole(plugin, location)) {
    return { ...EMPTY_HASH_STATE };
  }
  return resolveRoute();
}

export function writeHashStateIfAllowed(
  plugin: Pick<EnterpriseWebPlugin, 'enabled' | 'shouldAutoOpenConsole'>,
  serverId: string | null,
  sessionName: string | null,
  sharedEntryId: string | null,
  writeRawHash: (serverId: string | null, sessionName: string | null, sharedEntryId?: string | null) => void,
  location: EnterpriseLocationLike | null | undefined = readWindowLocationLike(),
): boolean {
  if (shouldAutoOpenEnterpriseConsole(plugin, location)) {
    return false;
  }
  writeRawHash(serverId, sessionName, sharedEntryId);
  return true;
}
