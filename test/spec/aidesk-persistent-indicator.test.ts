import { describe, expect, it } from 'vitest';
import { AIDESK_PRODUCT_NAME } from '../../shared/aidesk-product.js';
import { REMOTE_DESKTOP_LOCAL_WORKER_MSG } from '../../shared/remote-desktop-local-management.js';
import { readSourceAsync } from '../helpers/read-source.js';

describe('aiDesk persistent local affordance', () => {
  it('binds native surfaces to the shared product name', async () => {
    const header = await readSourceAsync('native/remote-desktop-common/aidesk_product_name.h');
    expect(header).toContain(`"${AIDESK_PRODUCT_NAME}"`);
  });

  it('binds the service-owned pause frame across TypeScript and native workers', async () => {
    const header = await readSourceAsync('native/remote-desktop-common/local_management_types.h');
    expect(header).toContain(`"${REMOTE_DESKTOP_LOCAL_WORKER_MSG.ACCESS_STATE}"`);
  });
  it('keeps Windows visible at zero viewers, never auto-expands on connect, and animates a tiny robot on input', async () => {
    const source = await readSourceAsync('native/windows-remote-desktop/local_indicator.cc');
    const refresh = source.slice(source.indexOf('void LocalIndicator::RefreshWindow()'), source.indexOf('void LocalIndicator::AnchorToCorner'));
    const updateBlock = source.slice(source.indexOf('case kUpdateMessage:'), source.indexOf('case kActivityMessage:'));
    expect(refresh).not.toContain('SW_HIDE');
    expect(refresh).toContain('SW_SHOWNOACTIVATE');
    expect(source).toContain('controllers > 0 ? RGB(244, 80, 112)');
    expect(source).toContain('viewers > 0 ? RGB(242, 169, 59)');
    expect(source).toContain('UpdateAccessPaused');
    expect(source).toContain('paused ? RGB(129, 139, 151)');
    expect(source).toContain('LocalIndicatorBadgeText');
    expect(source).toContain('kAutoCollapseTimer');
    expect(updateBlock).not.toContain('SetCollapsed(false');
    expect(updateBlock).not.toContain('SetTimer(window, kAutoCollapseTimer');
    expect(source.match(/SetTimer\(window, kAutoCollapseTimer,/gu)).toHaveLength(1);
    expect(source).toContain('SetCollapsed(false, false)');
    expect(source).toContain('SetCollapsed(true, true)');
    expect(source).toContain('if (result != ERROR_SUCCESS) return true;');
    expect(source).toContain('kActivityTimer');
    expect(source).toContain('KillTimer(window, kActivityTimer)');
    expect(source).toContain('NotifyInputActivityOnUiThread(window)');
    expect(source).toContain('DrawTinyRobot(');
    expect(source).toContain('LocalIndicatorEdge::kRight');
  });

  it('starts Linux with an idle edge corner, never auto-expands on connect, and animates input activity', async () => {
    const main = await readSourceAsync('native/linux-remote-desktop/linux_remote_desktop_worker_main.cc');
    const source = await readSourceAsync('native/linux-remote-desktop/linux_x11_backend.cc');
    const adapters = await readSourceAsync('native/linux-remote-desktop/linux_platform_adapters.cc');
    const showBlock = source.slice(source.indexOf('bool X11DisclosureAdapter::Show('), source.indexOf('void X11DisclosureAdapter::Hide()'));
    expect(main).toContain('adapters->disclosure().Show(0, 0)');
    expect(source).toContain('kIdleDisclosureWidth = 54');
    expect(source).toContain('(void)Show(0, 0)');
    expect(showBlock).not.toContain('collapsed_ = false');
    expect(source).toContain('kDisclosureViewingBackground');
    expect(source).toContain('kDisclosureIdleBackground');
    expect(source).toContain('SetAccessPaused');
    expect(source).toContain('access_paused_.load()');
    expect(source).toContain('LocalIndicatorBadgeText(viewers)');
    expect(source).toContain('LocalIndicatorCollapsedWidth(');
    expect(source).toContain('DrawX11TinyRobot(');
    expect(source).toContain('NotifyActivity');
    expect(adapters).toContain('SetActivityCallback');
    expect(source).toContain('XCheckWindowEvent');
    expect(source).toContain('collapse_deadline_ms_');
    expect(source).toContain('collapsed_ = !collapsed');
    expect(source).toContain('LocalIndicatorEdge::kRight');
  });

  it('shows only the user-facing macOS role in Dock and renders a robot tray icon when controlling', async () => {
    const app = await readSourceAsync('native/macos-remote-desktop/aidesk_agent_main.mm');
    const build = await readSourceAsync('scripts/build-aidesk-app.mjs');
    expect(app).toContain('NSApplicationActivationPolicyRegular');
    expect(app).toMatch(/if \(ui_role\) \{\s*\[NSApplication sharedApplication\];\s*\[NSApp setActivationPolicy:NSApplicationActivationPolicyRegular\];/u);
    expect(app).toContain('--aidesk-background');
    expect(app).toContain('applicationShouldHandleReopen');
    expect(app).toContain('initWithString:@"■"');
    expect(app).toContain('HTTPShouldSetCookies = YES');
    expect(app).toContain('dockTile].badgeLabel');
    expect(app).toContain('LocalIndicatorBadgeText(viewers)');
    expect(app).toContain('IMCodesMenuBarRobotImage');
    expect(build).toContain("['LSUIElement', true]");
  });

  it('keeps compact badges, tiny robot animation timing, and edge-direction arrows shared across platforms', async () => {
    const shared = await readSourceAsync('native/remote-desktop-common/local_indicator_visuals.h');
    const mac = await readSourceAsync('native/macos-remote-desktop/macos_local_disclosure.mm');
    const macMain = await readSourceAsync('native/macos-remote-desktop/macos_remote_desktop_disclosure_main.mm');
    const macWorker = await readSourceAsync('native/macos-remote-desktop/macos_remote_desktop_worker_main.mm');
    const macSession = await readSourceAsync('native/macos-remote-desktop/macos_remote_desktop_session.mm');
    const macShow = mac.slice(mac.indexOf('bool Show(std::uint32_t viewers,'), mac.indexOf('void NotifyInputActivity()'));
    expect(shared).toContain('kLocalIndicatorBadgeLimit = 9;');
    expect(shared).toContain('kLocalIndicatorIdleWidth = 54;');
    expect(shared).toContain('kLocalIndicatorActiveWidth = 76;');
    expect(shared).toContain('kLocalIndicatorActivityWindowMs = 1500;');
    expect(shared).toContain('kLocalIndicatorActivityTickMs = 180;');
    expect(shared).toContain('kLocalIndicatorActivityFrames = 4;');
    expect(shared).toContain('LocalIndicatorActivityActive(');
    expect(shared).toContain('LocalIndicatorActivityFrame(');
    expect(shared).toContain('LocalIndicatorCollapsedWidth(');
    expect(shared).toContain('if (connections == 0) return {}');
    expect(shared).toContain('return "9+"');
    expect(shared).toContain("case LocalIndicatorEdge::kRight:\n      return '<'");
    expect(shared).toContain("case LocalIndicatorEdge::kLeft:\n      return '>'");
    expect(shared).toContain("case LocalIndicatorEdge::kTop:\n      return 'v'");
    expect(shared).toContain("case LocalIndicatorEdge::kBottom:\n      return '^'");
    expect(mac).toContain('LocalIndicatorBadgeText(self.viewers)');
    expect(macShow).not.toContain('applyCollapsed:NO');
    expect(macShow).not.toContain('scheduleAutoCollapse');
    expect(mac).toContain('savedCollapsed != nil');
    expect(mac).toContain('[owner scheduleAutoCollapse]');
    expect(mac).toContain('[owner applyCollapsed:NO persist:NO]');
    expect(mac).toContain('[owner applyCollapsed:YES persist:YES]');
    expect(mac).toContain('recordInputActivity');
    expect(mac).toContain('[_activityTimer invalidate]');
    expect(mac).toContain('IMCodesDrawTinyRobot(');
    expect(macMain).toContain('SIGUSR1');
    expect(macMain).toContain('adapter.NotifyInputActivity()');
    expect(macWorker).toContain('disclosure_->NotifyInputActivity()');
    expect(macSession).toContain('NotifyInputActivityIfApplied');
    // The compact view reserves disjoint x-ranges for the chevron, robot, and bubble.
    expect(mac).toContain('NSMakeRect(4.0, 7.0, 18.0, 24.0)');
    expect(mac).toContain('NSMakeRect(22.0, 8.0, 22.0, 22.0)');
    expect(mac).toContain('NSMakeRect(47.0, 7.0, 25.0, 24.0)');
  });
});
