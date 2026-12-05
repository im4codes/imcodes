import { describe, expect, it } from 'vitest';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';

const credentials = { serverId: 'bound-server', token: 'daemon-token' };

describe('daemon server auth headers', () => {
  it('emits both credential headers without inventing turn authority', () => {
    const expected = { Authorization: 'Bearer daemon-token', 'X-Server-Id': 'bound-server' };
    expect(daemonServerAuthHeaders(credentials)).toEqual(expected);
    expect(daemonServerAuthHeaders({ ...credentials, sharedMachineAuthority: null })).toEqual(expected);
    expect(daemonServerAuthHeaders({ ...credentials, sharedMachineAuthority: '' })).toEqual(expected);
  });

  it('adds explicit turn authority and ordinary request headers', () => {
    expect(daemonServerAuthHeaders({ ...credentials, sharedMachineAuthority: 'owner-grant' }, {
      'Content-Type': 'application/json',
    })).toEqual({
      Authorization: 'Bearer daemon-token',
      'X-Server-Id': 'bound-server',
      [SHARED_MACHINE_AUTHORITY_HEADER]: 'owner-grant',
      'Content-Type': 'application/json',
    });
  });

  it('reserves credential headers regardless of the casing in the extra headers', () => {
    expect(daemonServerAuthHeaders(credentials, {
      authorization: 'other',
      'X-SERVER-ID': 'other',
      [SHARED_MACHINE_AUTHORITY_HEADER.toUpperCase()]: 'other',
      Accept: 'application/json',
    })).toEqual({
      Authorization: 'Bearer daemon-token',
      'X-Server-Id': 'bound-server',
      Accept: 'application/json',
    });
  });
});
