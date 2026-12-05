import { AUTHORIZATION_HEADER, SERVER_ID_HEADER } from './http-header-names.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from './shared-machine-authority.js';

export interface DaemonServerAuthCredentials {
  serverId: string;
  token: string;
  sharedMachineAuthority?: string | null;
}

const CREDENTIAL_HEADERS = new Set([
  AUTHORIZATION_HEADER.toLowerCase(), SERVER_ID_HEADER.toLowerCase(), SHARED_MACHINE_AUTHORITY_HEADER.toLowerCase(),
]);

/**
 * The credential a daemon presents to the server's REST API: `Authorization: Bearer <server token>` plus `X-Server-Id`.
 * The server checks the bearer against that server's stored token hash (revoked tokens and controlled nodes are refused),
 * so the pair is the only way for a daemon to be authenticated. One builder for every daemon -> server HTTP call: a call
 * that sends a serverId alone authenticates nothing.
 */
export function daemonServerAuthHeaders(
  credentials: DaemonServerAuthCredentials,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  return {
    ...(extraHeaders && Object.fromEntries(Object.entries(extraHeaders).filter(([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase())))),
    [AUTHORIZATION_HEADER]: `Bearer ${credentials.token}`,
    [SERVER_ID_HEADER]: credentials.serverId,
    ...(credentials.sharedMachineAuthority
      ? { [SHARED_MACHINE_AUTHORITY_HEADER]: credentials.sharedMachineAuthority }
      : {}),
  };
}
