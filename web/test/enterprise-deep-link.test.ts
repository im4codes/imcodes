import { describe, expect, it, vi } from 'vitest';
import type { EnterpriseConsoleProps, EnterpriseWebPlugin, OpenRemoteDesktopOptions } from '../src/enterprise/contract.js';
import {
  readAppHashState,
  resolveInitialAppRouteState,
  shouldAutoOpenEnterpriseConsole,
  writeHashStateIfAllowed,
} from '../src/enterprise/deep-link.js';

describe('enterprise deep-link hooks and neutral plugin contract', () => {
  it('supports neutral shouldAutoOpenConsole and onOpenRemoteDesktop contract fields', () => {
    const onOpenRemoteDesktop = vi.fn((_targetId: string, _options?: OpenRemoteDesktopOptions) => {});
    const props: EnterpriseConsoleProps = {
      onBack: () => {},
      me: {} as EnterpriseConsoleProps['me'],
      onOpenRemoteDesktop,
    };
    props.onOpenRemoteDesktop?.('1234567890', { displayId: 'ext_secondary' });
    expect(onOpenRemoteDesktop).toHaveBeenCalledWith('1234567890', { displayId: 'ext_secondary' });

    const plugin: EnterpriseWebPlugin = {
      enabled: true,
      shouldAutoOpenConsole: (loc) => loc.hash.startsWith('#/plugin-console'),
    };
    expect(plugin.shouldAutoOpenConsole?.({ hash: '#/plugin-console?item=1', search: '', pathname: '/' })).toBe(true);
    expect(plugin.shouldAutoOpenConsole?.({ hash: '#/srv-1/ses-1', search: '', pathname: '/' })).toBe(false);
  });

  it('returns false when plugin is disabled, missing predicate, or throws', () => {
    const loc = { hash: '#/plugin-console?code=abc', search: '?mode=embed', pathname: '/' };
    expect(shouldAutoOpenEnterpriseConsole({ enabled: false, shouldAutoOpenConsole: () => true }, loc)).toBe(false);
    expect(shouldAutoOpenEnterpriseConsole({ enabled: true }, loc)).toBe(false);
    expect(shouldAutoOpenEnterpriseConsole({
      enabled: true,
      shouldAutoOpenConsole: () => { throw new Error('boom'); },
    }, loc)).toBe(false);
    expect(shouldAutoOpenEnterpriseConsole({
      enabled: true,
      shouldAutoOpenConsole: (l) => l.hash.startsWith('#/plugin-console'),
    }, null)).toBe(false);
  });

  it('preserves deep-link hash across unauthenticated mount, auth cleanup, and post-login until cleared', () => {
    const plugin: Pick<EnterpriseWebPlugin, 'enabled' | 'shouldAutoOpenConsole'> = {
      enabled: true,
      shouldAutoOpenConsole: (l) => l.hash.startsWith('#/plugin-console'),
    };
    const deepLink = { hash: '#/plugin-console?ticket=t1', search: '?lang=en', pathname: '/' };
    const normalLoc = { hash: '', search: '', pathname: '/' };
    const readRaw = vi.fn(() => ({ serverId: 'plugin-console', sessionName: null, sharedEntryId: null }));
    const resolveRaw = vi.fn(() => ({ serverId: 'last-server', sessionName: 'deck_main', sharedEntryId: null }));
    const writeRaw = vi.fn();

    // Active deep link suppresses route parsing & hash clearing writes.
    expect(readAppHashState(plugin, readRaw, deepLink)).toEqual({
      serverId: null,
      sessionName: null,
      sharedEntryId: null,
    });
    expect(resolveInitialAppRouteState(plugin, resolveRaw, deepLink)).toEqual({
      serverId: null,
      sessionName: null,
      sharedEntryId: null,
    });
    expect(readRaw).not.toHaveBeenCalled();
    expect(resolveRaw).not.toHaveBeenCalled();
    expect(writeHashStateIfAllowed(plugin, null, null, null, writeRaw, deepLink)).toBe(false);
    expect(writeHashStateIfAllowed(plugin, 'srv-1', 'ses-1', null, writeRaw, deepLink)).toBe(false);
    expect(writeRaw).not.toHaveBeenCalled();

    // Once the plugin clears the URL, normal route reading and hash syncing resume cleanly.
    expect(readAppHashState(plugin, readRaw, normalLoc)).toEqual({
      serverId: 'plugin-console',
      sessionName: null,
      sharedEntryId: null,
    });
    expect(resolveInitialAppRouteState(plugin, resolveRaw, normalLoc)).toEqual({
      serverId: 'last-server',
      sessionName: 'deck_main',
      sharedEntryId: null,
    });
    expect(writeHashStateIfAllowed(plugin, 'srv-1', 'ses-1', null, writeRaw, normalLoc)).toBe(true);
    expect(writeRaw).toHaveBeenCalledWith('srv-1', 'ses-1', null);
  });
});
