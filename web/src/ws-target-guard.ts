import { normalizeRelayOrigin } from './multi-relay.js';

export interface WsTargetCheckable {
  targetsServer?: (serverId: string) => boolean;
  getExternalRelayOrigin?: () => string | null;
  getAccountUserId?: () => string | null;
  getExplicitAccountUserId?: () => string | null | undefined;
}

/**
 * Verify that a WsClient instance targets the expected `serverId` and, when
 * explicitly specified, the exact normalized external relay origin (`null`
 * denotes the primary relay).
 *
 * Lightweight unit-test mocks that omit `targetsServer` or
 * `getExternalRelayOrigin` remain accepted so existing test harnesses stay
 * compatible.
 */
export function doesWsMatchTarget(
  ws: WsTargetCheckable | null | undefined,
  serverId: string | null | undefined,
  expectedExternalRelayOrigin?: string | null,
): boolean {
  if (!ws) return false;
  if (serverId && typeof ws.targetsServer === 'function' && ws.targetsServer(serverId) !== true) {
    return false;
  }
  if (expectedExternalRelayOrigin !== undefined && typeof ws.getExternalRelayOrigin === 'function') {
    const expected = expectedExternalRelayOrigin ? normalizeRelayOrigin(expectedExternalRelayOrigin) : null;
    const actualRaw = ws.getExternalRelayOrigin();
    const actual = actualRaw ? normalizeRelayOrigin(actualRaw) : null;
    if (actual !== expected) return false;
  }
  return true;
}

/**
 * Verify that a WsClient instance matches the target host's account scope.
 * `null` / `undefined` / blank denotes the primary account; non-empty values
 * denote a companion account.
 */
export function doesWsMatchAccountScope(
  ws: WsTargetCheckable | null | undefined,
  expectedAccountUserId?: string | null,
): boolean {
  if (!ws) return false;
  const expected = expectedAccountUserId?.trim() || null;
  if (typeof ws.getExplicitAccountUserId === 'function') {
    const explicit = ws.getExplicitAccountUserId();
    if (explicit !== undefined) {
      return (explicit?.trim() || null) === expected;
    }
  }
  if (typeof ws.getAccountUserId === 'function') {
    const actual = ws.getAccountUserId()?.trim() || null;
    return actual === expected;
  }
  return true;
}

/**
 * Verify that a WsClient instance matches a remote-desktop host's serverId,
 * relay origin (primary relay by default), and account scope.
 */
export function doesWsMatchRemoteDesktopHost(
  ws: WsTargetCheckable | null | undefined,
  serverId: string | null | undefined,
  expectedAccountUserId?: string | null,
  expectedExternalRelayOrigin: string | null = null,
): boolean {
  if (!doesWsMatchTarget(ws, serverId, expectedExternalRelayOrigin)) {
    return false;
  }
  return doesWsMatchAccountScope(ws, expectedAccountUserId);
}
