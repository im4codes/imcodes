import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const appSource = readFileSync(resolve(__dirname, '../src/app.tsx'), 'utf8');

describe('remote desktop workspace App integration', () => {
  it('uses one stack root and routes every existing App entry point through one open action', () => {
    expect(appSource).not.toContain('remoteDesktopMachine');
    expect(appSource).not.toContain('DESKTOP_WINDOW_IDS.remoteDesktop(');
    expect(appSource.match(/<RemoteDesktopWorkspace\b/g)).toHaveLength(1);
    expect(appSource).toContain('ensureDesktopWindow(REMOTE_DESKTOP_WORKSPACE_WINDOW_ID');

    const openActionBindings = appSource.match(/(?:onOpenRemoteDesktop|onOpen)=\{openRemoteDesktop\}/g) ?? [];
    expect(openActionBindings.length).toBeGreaterThanOrEqual(6);
  });

  it('puts a remote-desktop button right after the desktop AI Desk dropdown', () => {
    const group = appSource.indexOf('<div class="controlled-nodes-shortcut-group">');
    expect(group).toBeGreaterThan(-1);
    const groupEnd = appSource.indexOf('</div>', appSource.indexOf('<ControlledNodeQuickMenu', group));
    const controlStart = appSource.indexOf('<DaemonRemoteDesktopControl', groupEnd);
    expect(controlStart).toBeGreaterThan(-1);
    expect(appSource.indexOf('<', groupEnd + '</div>'.length)).toBe(controlStart);
    const controlEnd = appSource.indexOf('/>', controlStart);
    expect(controlEnd).toBeGreaterThan(controlStart);
    const next = appSource.slice(controlStart, controlEnd + 2);
    expect(next).toMatch(/<DaemonRemoteDesktopControl[\s\S]*?compact[\s\S]*?onOpen=\{openRemoteDesktop\}/);
  });

  it('clears protected tabs and all manager owners when authentication disappears', () => {
    expect(appSource).toMatch(/if \(auth\) return;[\s\S]*remoteDesktopConnectionManager\.stopAll\(REMOTE_DESKTOP_STOP_ORIGIN\.APP_SIGN_OUT\);[\s\S]*setRemoteDesktopWorkspace\(createRemoteDesktopWorkspaceState\(\)\);/);
    expect(appSource).toContain('removeDesktopWindow(REMOTE_DESKTOP_WORKSPACE_WINDOW_ID);');
  });

  it('lets native foreground recovery revive only manager-owned exhausted connections', () => {
    expect(appSource).toMatch(/installNativeAppResumeRefresh\(true, \(force\) => \{[\s\S]*?ws\.notifyForegrounded\(\);[\s\S]*?ws\.resumeConnection\(force\);[\s\S]*?remoteDesktopConnectionManager\.resumeExhaustedConnections\(\);[\s\S]*?\}, App, \(\) => (?:ws\.notifyBackgrounded\(\)|\{[^}]*ws\.notifyBackgrounded\(\);?[^}]*\})\)/);
  });

  it('hides standalone new-window triggers in the mobile quick menu while preserving them on desktop', () => {
    const desktopGroupStart = appSource.indexOf('<div class="controlled-nodes-shortcut-group">');
    const desktopGroupEnd = appSource.indexOf('</div>', desktopGroupStart);
    const desktopQuickMenu = appSource.slice(desktopGroupStart, desktopGroupEnd);
    expect(desktopQuickMenu).toContain('<ControlledNodeQuickMenu');
    expect(desktopQuickMenu).not.toContain('allowStandaloneWindow={false}');

    const mobileGroupStart = appSource.indexOf('<div class="mobile-remote-desktop-group"');
    const mobileGroupEnd = appSource.indexOf('</div>', mobileGroupStart);
    const mobileQuickMenu = appSource.slice(mobileGroupStart, mobileGroupEnd);
    expect(mobileQuickMenu).toContain('<ControlledNodeQuickMenu');
    expect(mobileQuickMenu).toContain('allowStandaloneWindow={false}');
  });
});
