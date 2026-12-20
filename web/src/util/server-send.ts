/**
 * Compose-time server-reference hint attach for `session.send`.
 *
 * Mirrors `machine-send.ts`: keeps `::(<serverId>)-(<serverName>)` literal in
 * the visible message while sending an optional out-of-band `resolvedServers`
 * hint map when at least one marker matches a loaded server. Ordinary sends
 * without server markers stay byte-identical (empty spread object).
 */
import {
  SERVER_SEND_FIELD,
  buildResolvedServers,
  type SendServerResolution,
  type ServerReferenceItem,
} from '@shared/server-reference.js';

export interface ServerSendExtra {
  [SERVER_SEND_FIELD]?: SendServerResolution;
  [k: string]: unknown;
}

/**
 * Build the `resolvedServers` send-extra for `bodyText` against `serverList`.
 * Returns an empty object when no marker resolves so ordinary sends omit the field.
 */
export function buildServerSendExtra(
  bodyText: string,
  serverList: readonly ServerReferenceItem[],
): ServerSendExtra {
  const resolved = buildResolvedServers(bodyText, serverList);
  if (Object.keys(resolved).length === 0) return {};
  return { [SERVER_SEND_FIELD]: resolved };
}
