import { normalizeRelayOrigin } from './multi-relay.js';

export interface WsTargetCheckable {
  targetsServer?: (serverId: string) => boolean;
  getExternalRelayOrigin?: () => string | null;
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
