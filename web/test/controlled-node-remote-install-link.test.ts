import { CONTROLLED_NODE_ABI_EDGE, CONTROLLED_NODE_ABI_GLIBC217, CONTROLLED_NODE_ABI_MODERN, CONTROLLED_NODE_ABI_PROFILE_FIELD } from '../../shared/controlled-node-abi.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.fn();
vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    getApiBaseUrl: () => 'https://im.example.test',
  };
});

import {
  buildControlledNodeBootstrapUrl,
  listControlledNodeRemoteInstallLinks,
  mintControlledNodeExecutableTicket,
  mintControlledNodeInstallCommand,
  mintControlledNodeRemoteInstallLink,
  revokeControlledNodeRemoteInstallLink,
} from '../src/api/machines.js';
import { configureExpectedUserId } from '../src/api.js';
import {
  CONTROLLED_NODE_TICKET_DELIVERY,
  CONTROLLED_NODE_TICKET_TTL_MS,
} from '../../shared/controlled-node-artifacts.js';

const VALID_SHA256 = 'a'.repeat(64);
const NOW = 1_800_000_000_000;

function ticketResponse(extra: Record<string, unknown> = {}) {
  return {
    version: 2,
    ticket: 'raw-ticket-value',
    ticketId: 'ticket-1',
    os: 'win',
    arch: 'x64',
    abiProfile: CONTROLLED_NODE_ABI_EDGE,
    filename: 'imcodes-edge.exe',
    sizeBytes: 81_471_184,
    sha256: VALID_SHA256,
    expiresAt: NOW + CONTROLLED_NODE_TICKET_TTL_MS[CONTROLLED_NODE_TICKET_DELIVERY.BROWSER],
    ownerUserId: 'user-rock',
    ...extra,
  };
}

function sentBody(index = 0): Record<string, unknown> {
  return JSON.parse(String((apiFetch.mock.calls[index]?.[1] as { body: string }).body));
}

/** The most recent request, for assertions made after several mints. */
function lastSentBody(): Record<string, unknown> {
  return sentBody(apiFetch.mock.calls.length - 1);
}

beforeEach(() => { configureExpectedUserId('user-rock'); });
afterEach(() => { configureExpectedUserId(null); vi.clearAllMocks(); });

/** The Desk every mint in this file selects; asserted to reach the request body. */
const TEST_DESK_ID = 'desk-test-1';

describe('controlled-node remote install link', () => {
  it('asks the server for a remote-link ticket and returns a pasteable URL', async () => {
    apiFetch.mockResolvedValueOnce(ticketResponse({
      delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      expiresAt: null,
    }));
    const link = await mintControlledNodeRemoteInstallLink({ os: 'win', arch: 'x64' }, TEST_DESK_ID);

    expect(sentBody().delivery).toBe(CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK);
    expect(link.ticketId).toBe('ticket-1');
    expect(link.expiresAt).toBeNull();
    expect(link.url).toBe(buildControlledNodeBootstrapUrl('raw-ticket-value', CONTROLLED_NODE_ABI_EDGE));
  });

  it('carries the secret in the fragment, never in the request line', async () => {
    apiFetch.mockResolvedValueOnce(ticketResponse({
      delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
    }));
    const { url } = await mintControlledNodeRemoteInstallLink({ os: 'win', arch: 'x64' }, TEST_DESK_ID);
    const parsed = new URL(url);
    // A query string would reach the server, and from there access logs and
    // Referer headers. The fragment never leaves the browser.
    expect(parsed.search).toBe('');
    expect(parsed.hash).toContain('raw-ticket-value');
    expect(`${parsed.origin}${parsed.pathname}`).not.toContain('raw-ticket-value');
  });

  it('omits group when unselected and forwards optional teamId when specified across all deliveries and revoke', async () => {
    apiFetch.mockResolvedValueOnce(ticketResponse());
    await mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' });
    expect(sentBody()).not.toHaveProperty('teamId');

    apiFetch.mockResolvedValueOnce(ticketResponse({
      delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      expiresAt: null,
    }));
    await mintControlledNodeRemoteInstallLink({ os: 'win', arch: 'x64' });
    expect(lastSentBody()).not.toHaveProperty('teamId');

    apiFetch.mockResolvedValueOnce(ticketResponse({
      delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
      installCommand: 'curl -fsSL https://example.test/i | sh',
    }));
    await mintControlledNodeInstallCommand({ os: 'win', arch: 'x64' });
    expect(lastSentBody()).not.toHaveProperty('teamId');

    apiFetch.mockResolvedValueOnce(ticketResponse());
    await mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, undefined, undefined, 'grp-1');
    expect(lastSentBody().teamId).toBe('grp-1');

    apiFetch.mockResolvedValueOnce(ticketResponse({
      delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      expiresAt: null,
    }));
    await mintControlledNodeRemoteInstallLink({ os: 'win', arch: 'x64' }, undefined, 'grp-2');
    expect(lastSentBody().teamId).toBe('grp-2');

    apiFetch.mockResolvedValueOnce(ticketResponse({
      delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
      installCommand: 'curl -fsSL https://example.test/i | sh',
    }));
    await mintControlledNodeInstallCommand({ os: 'win', arch: 'x64' }, undefined, 'grp-3');
    expect(lastSentBody().teamId).toBe('grp-3');

    apiFetch.mockResolvedValueOnce({ revoked: true, count: 1 });
    await revokeControlledNodeRemoteInstallLink({ os: 'win', arch: 'x64' }, undefined, 'grp-2');
    expect(lastSentBody().teamId).toBe('grp-2');
  });
  it('omits the delivery key entirely for the default, so older servers still mint', async () => {
    // The server body schema is strict; sending `delivery: 'browser'` to a
    // deployment that predates the field would be rejected outright.
    apiFetch.mockResolvedValueOnce(ticketResponse());
    await mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID);
    expect(Object.hasOwn(sentBody(), 'delivery')).toBe(false);
  });

  it('treats a response with no delivery as the short browser window', async () => {
    apiFetch.mockResolvedValueOnce(ticketResponse());
    const ticket = await mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID);
    expect(ticket.delivery).toBe(CONTROLLED_NODE_TICKET_DELIVERY.BROWSER);
  });

  it('does not let an unrecognized delivery widen the reported lifetime', async () => {
    apiFetch.mockResolvedValueOnce(ticketResponse({ delivery: 'forever' }));
    const ticket = await mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID);
    expect(ticket.delivery).toBe(CONTROLLED_NODE_TICKET_DELIVERY.BROWSER);
  });

  it('accepts a null expiry only for an explicitly stable remote link', async () => {
    apiFetch.mockResolvedValueOnce(ticketResponse({ expiresAt: null }));
    await expect(mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID))
      .rejects.toThrow('invalid_ticket_response');

    apiFetch.mockResolvedValueOnce(ticketResponse({
      delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      expiresAt: null,
    }));
    await expect(mintControlledNodeRemoteInstallLink({ os: 'win', arch: 'x64' }, TEST_DESK_ID))
      .resolves.toMatchObject({ expiresAt: null });
  });

  it('revokes only the exact remote-link binding through the owner-authenticated API', async () => {
    apiFetch.mockResolvedValueOnce({ revoked: true });
    await expect(revokeControlledNodeRemoteInstallLink(
      { os: 'win', arch: 'x64' }, 'host-7',
    )).resolves.toBe(true);
    expect(apiFetch).toHaveBeenCalledWith('/api/enroll/v2/ticket', expect.objectContaining({
      method: 'DELETE',
      body: JSON.stringify({
        version: 2, os: 'win', arch: 'x64', delivery: 'remote_link', hostServerId: 'host-7',
      }),
    }));

    apiFetch.mockResolvedValueOnce({ revoked: true });
    await expect(revokeControlledNodeRemoteInstallLink(
      { os: 'win', arch: 'x64' }, undefined, undefined, '11111111-1111-4111-8111-111111111111',
    )).resolves.toBe(true);
    expect(lastSentBody()).toEqual({
      version: 2,
      os: 'win',
      arch: 'x64',
      delivery: 'remote_link',
      ticketId: '11111111-1111-4111-8111-111111111111',
    });

    apiFetch.mockResolvedValueOnce({
      links: [{
        ticketId: '11111111-1111-4111-8111-111111111111',
        os: 'win',
        arch: 'x64',
        abiProfile: 'modern',
        hostServerId: null,
        targetTeamId: null,
        teamName: null,
        teamStatus: 'deleted',
        createdAt: 1700000000000,
      }],
    });
    const links = await listControlledNodeRemoteInstallLinks();
    expect(links).toHaveLength(1);
    expect(links[0]?.teamStatus).toBe('deleted');
  });
});

describe('ABI-scoped browser tickets', () => {
  const selection = { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_GLIBC217 } as const;
  it('retains compat in the mint and secret fragment', async () => {
    apiFetch.mockResolvedValueOnce(ticketResponse({ ...selection, delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK }));
    const link = await mintControlledNodeRemoteInstallLink(selection);
    expect(sentBody()[CONTROLLED_NODE_ABI_PROFILE_FIELD]).toBe(CONTROLLED_NODE_ABI_GLIBC217);
    expect(new URL(link.url).hash).toContain(`${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_GLIBC217}`);
    expect(new URL(link.url).search).toBe('');
  });
  it('refuses an older server dropping the requested profile', async () => {
    apiFetch.mockResolvedValueOnce(ticketResponse({ os: 'linux', arch: 'x64' }));
    await expect(mintControlledNodeExecutableTicket(selection)).rejects.toThrow('invalid_ticket_response');
  });

  it('mints and revokes remote install links for linux arm64 edge', async () => {
    const edgeSelection = { os: 'linux', arch: 'arm64', abiProfile: CONTROLLED_NODE_ABI_EDGE } as const;
    apiFetch.mockResolvedValueOnce(ticketResponse({ ...edgeSelection, delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK }));
    const link = await mintControlledNodeRemoteInstallLink(edgeSelection);
    expect(sentBody()[CONTROLLED_NODE_ABI_PROFILE_FIELD]).toBe(CONTROLLED_NODE_ABI_EDGE);
    expect(new URL(link.url).hash).toContain(`${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_EDGE}`);

    apiFetch.mockResolvedValueOnce({ revoked: true });
    expect(await revokeControlledNodeRemoteInstallLink(edgeSelection)).toBe(true);
    expect(sentBody()[CONTROLLED_NODE_ABI_PROFILE_FIELD]).toBe(CONTROLLED_NODE_ABI_EDGE);
  });

  it('defaults omitted abiProfile requests to edge and forwards explicit modern abiProfile', async () => {
    apiFetch.mockResolvedValueOnce(ticketResponse());
    await mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID);
    expect(lastSentBody()[CONTROLLED_NODE_ABI_PROFILE_FIELD]).toBe(CONTROLLED_NODE_ABI_EDGE);

    apiFetch.mockResolvedValueOnce(ticketResponse({
      abiProfile: undefined,
      filename: 'imcodes-node.exe',
    }));
    const modernTicket = await mintControlledNodeExecutableTicket(
      { os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_MODERN },
      TEST_DESK_ID,
    );
    expect(lastSentBody()[CONTROLLED_NODE_ABI_PROFILE_FIELD]).toBe(CONTROLLED_NODE_ABI_MODERN);
    expect(modernTicket.abiProfile).toBeUndefined();
  });
});
