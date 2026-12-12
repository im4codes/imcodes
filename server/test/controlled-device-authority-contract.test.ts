import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { machinesRoutes } from '../src/routes/machines.js';

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

/**
 * Every controlled-device capability family must consume a centralized
 * authority. Operational surfaces use owner/active-Participant authority;
 * management surfaces additionally require owner/admin authority. This is a
 * contract matrix, not a runtime allowlist: implementations remain free to
 * add feature checks after the appropriate authority.
 */
const AUTHORITY_MATRIX = [
  ['command execution', '../src/routes/machine-exec.ts', 'gateMachineAction'],
  ['OCU / Computer Use', '../src/routes/machine-computer-use.ts', 'gateMachineAction'],
  ['file operations and transfers', '../src/routes/file-transfer.ts', 'resolveControlledMachineOperatorAccess'],
  ['status and device actions', '../src/routes/machines.ts', 'resolveControlledMachineManagementAccess'],
  ['controlled-device websocket admission', '../src/security/authorization.ts', 'resolveRemoteDesktopHostAccess'],
  ['remote desktop and control', '../src/ws/remote-desktop-router.ts', 'resolveRemoteDesktopHostAccess'],
] as const;

const MACHINE_ACTION_PATHS = [
  '/:serverId/auto-unlock',
  '/:serverId/display-name',
  '/:serverId/exec-enabled',
  '/:serverId/remark',
  '/:serverId/remote-desktop-permissions',
  '/:serverId/remote-desktop-worker',
  '/:serverId/remote-desktop-worker/refresh',
  '/:serverId/revoke',
  '/:serverId/upgrade',
] as const;

describe('controlled-device centralized authority contract', () => {
  it.each(AUTHORITY_MATRIX)('%s consumes the centralized operator authority', (_family, file, helper) => {
    expect(source(file)).toContain(helper);
  });

  it('has no operational route using the raw controlled-device access lookup', () => {
    for (const [, file] of AUTHORITY_MATRIX) {
      if (file.endsWith('remote-desktop-router.ts')) continue;
      expect(source(file)).not.toMatch(/\bresolveControlledMachineAccess\b/);
    }
  });

  it('binds delegated session authority and exact target at one centralized action boundary', () => {
    const authority = source('../src/share/shared-machine-authority.ts');
    expect(authority).toContain('export async function resolveMachineOperationalAccess');
    expect(authority).toContain('resolveSharedMachineAuthority(db, input)');
    expect(authority).toContain('resolveControlledMachineOperatorAccess(');
    expect(authority).toContain('input.targetServerId');
  });

  it('forces every newly registered device action into the Participant-parity matrix', () => {
    expect([...new Set(machinesRoutes.routes
      .map((route) => `${route.method} ${route.path}`)
      .filter((route) => route.includes('/:serverId/')))]
      .sort()).toEqual([...MACHINE_ACTION_PATHS.map((path) => `POST ${path}`), 'GET /:serverId/exec-audit'].sort());
  });

  it.each(MACHINE_ACTION_PATHS)('%s admits through the centralized authority without a downstream owner predicate', (path) => {
    const routes = source('../src/routes/machines.ts');
    const start = routes.indexOf(`machinesRoutes.post('${path}'`);
    const next = routes.indexOf('machinesRoutes.post(', start + 1);
    const handler = routes.slice(start, next < 0 ? undefined : next);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(handler).toContain('resolveControlledMachineManagementAccess');
    expect(handler).not.toMatch(/servers\.user_id\s*=|\bAND\s+user_id\s*=/);
  });

  it('device management is the OWNER\'s alone: only label routes (display name & remark) may be passed the wider \'rename\' scope', () => {
    const routes = source('../src/routes/machines.ts');
    const calls = [...routes.matchAll(/resolveControlledMachineManagementAccess\(([^;]*);/g)].map((m) => m[1]!);
    // Every management call is owner-only (no scope argument) except the label routes (display-name + remark).
    expect(calls.filter((args) => args.includes("'rename'"))).toHaveLength(2);
    const displayName = routes.slice(routes.indexOf("machinesRoutes.post('/:serverId/display-name'"), routes.indexOf("machinesRoutes.post('/:serverId/remark'"));
    expect(displayName).toContain("'rename'");
    const remark = routes.slice(routes.indexOf("machinesRoutes.post('/:serverId/remark'"), routes.indexOf("machinesRoutes.post('/:serverId/upgrade'"));
    expect(remark).toContain("'rename'");
    const machineAccess = source('../src/share/machine-access.ts');
    // The explicit-share-participant branch of the resolver is gone.
    const resolver = machineAccess.slice(machineAccess.indexOf('export async function resolveControlledMachineManagementAccess'), machineAccess.indexOf('export async function resolveRemoteDesktopHostAccess') > 0 ? machineAccess.indexOf('export async function resolveRemoteDesktopHostAccess') : undefined);
    expect(resolver).not.toContain('server_shares');
    expect(resolver).not.toMatch(/role = 'participant'/);
  });

  it('every execute-class entry point goes through the one gate (admission + audit + rate limit) with an explicit action', () => {
    for (const file of ['../src/routes/machine-exec.ts', '../src/routes/machine-computer-use.ts', '../src/routes/file-transfer.ts']) {
      const text = source(file);
      expect(text, file).toContain('gateMachineAction(');
      expect(text, file).not.toMatch(/\bresolveMachineOperationalAccess\b/);
    }
  });

  it('keeps sharing management outside operator authority', () => {
    const sharing = source('../src/routes/tab-sharing.ts');
    expect(sharing).not.toContain('resolveControlledMachineOperatorAccess');
    expect(sharing).toContain('return server.user_id === userId');
  });

  it('keeps every effective-source resolver on the ranked lateral alias', () => {
    const machineAccess = source('../src/share/machine-access.ts');
    expect(machineAccess).not.toContain('sh.id IS NOT NULL');
    expect(machineAccess).toContain('effective_access.role IS NOT NULL');
  });
});
