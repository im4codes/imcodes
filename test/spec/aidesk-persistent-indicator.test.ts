import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AIDESK_PRODUCT_NAME } from '../../shared/aidesk-product.js';
import { REMOTE_DESKTOP_LOCAL_WORKER_MSG } from '../../shared/remote-desktop-local-management.js';
import { readSourceAsync } from '../helpers/read-source.js';
import { NATIVE_COMPILE_TEST_TIMEOUT_MS, runNative } from './support/native-exec.js';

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
    expect(updateBlock).toContain('if (presented_viewers_ > 0 || presented_controllers_ > 0)');
    expect(updateBlock).toContain('SetCollapsed(true, false);');
    expect(source.slice(source.indexOf('bool ReadCollapsedPreference()'), source.indexOf('void WriteCollapsedPreference('))).not.toContain('RegGetValueW');
    expect(source).toContain('activity_state_.RecordEvent(');
    expect(source).toContain('kActivityTimer');
    expect(source).toContain('KillTimer(window, kActivityTimer)');
    expect(source).toContain('NotifyInputActivityOnUiThread(window)');
    expect(source).toContain('DrawTinyRobot(');
    expect(source).toContain('LocalIndicatorEdge::kRight');
  });

  it('starts Linux with an idle edge corner, never auto-expands on connect, serializes Draw/Resize, and animates input activity', async () => {
    const main = await readSourceAsync('native/linux-remote-desktop/linux_remote_desktop_worker_main.cc');
    const source = await readSourceAsync('native/linux-remote-desktop/linux_x11_backend.cc');
    const adapters = await readSourceAsync('native/linux-remote-desktop/linux_platform_adapters.cc');
    const showBlock = source.slice(source.indexOf('bool X11DisclosureAdapter::Show('), source.indexOf('void X11DisclosureAdapter::Hide()'));
    const drawBlock = source.slice(source.indexOf('void X11DisclosureAdapter::DrawLocked()'), source.indexOf('void X11DisclosureAdapter::ResizeDisclosureLocked()'));
    const loopBlock = source.slice(source.indexOf('void X11DisclosureAdapter::RedrawLoop()'), source.indexOf('bool X11DisclosureAdapter::Show('));
    expect(main).toContain('adapters->disclosure().Show(0, 0)');
    expect(source).toContain('kDisclosureHeight = 34');
    expect(source).toContain('kDisclosureMargin = 0');
    expect(source).toContain('screen_width - width - kDisclosureMargin');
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
    expect(source).toContain('activity_state_.RecordEvent(');
    expect(source).toContain('state_mutex_');
    expect(source).toContain('activity_mutex_');
    // DrawLocked must only paint actual_window_width_ and never overwrite it.
    expect(drawBlock).not.toContain('actual_window_width_ =');
    expect(drawBlock).toContain('const int width = actual_window_width_;');
    // Expose before pending resize must trigger ResizeDisclosureLocked rather than clipping.
    expect(loopBlock).toContain('if (DesiredWidthLocked() != actual_window_width_)');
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
    expect(shared).toContain('LocalIndicatorActivityState');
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
    expect(macShow).not.toContain('boolForKey:kIMCodesIndicatorCollapsedKey');
    expect(macShow).toContain('indicator.collapsed = YES;');
    expect(macShow).toContain('if (viewers == 0 && (previousViewers > 0 || previousControllers > 0))');
    expect(macShow).toContain('[controller_ applyCollapsed:YES persist:NO]');
    expect(mac).toContain('[owner scheduleAutoCollapse]');
    expect(mac).toContain('[owner applyCollapsed:NO persist:NO]');
    expect(mac).toContain('[owner applyCollapsed:YES persist:YES]');
    expect(mac).toContain('recordInputActivity');
    expect(mac).toContain('state.RecordEvent(now)');
    expect(mac).toContain('[_activityTimer invalidate]');
    expect(mac).toContain('IMCodesDrawTinyRobot(');
    const configureAt = macMain.indexOf('macos::ConfigureDisclosureActivitySignal(');
    const startupAt = macMain.indexOf('macos::RunDisclosureStartup(');
    const processAt = macMain.indexOf('macos::RunDisclosureProcessAfterStartup(');
    expect(configureAt).toBeGreaterThanOrEqual(0);
    expect(startupAt).toBeGreaterThan(configureAt);
    expect(processAt).toBeGreaterThan(configureAt);
    expect(macMain).toContain('kUnsafeAbort');
    expect(macMain).toContain('activity_signal_ready');
    expect(macMain).toContain('adapter.NotifyInputActivity()');
    expect(macWorker).toContain('admission_->route_admissible()');
    expect(macWorker).toContain('disclosure_->NotifyInputActivity()');
    expect(macSession).toContain('NotifyInputActivityIfApplied');
    // The compact view reserves disjoint x-ranges for the chevron, robot, and bubble.
    expect(mac).toContain('NSMakeRect(4.0, 7.0, 18.0, 24.0)');
    expect(mac).toContain('NSMakeRect(22.0, 8.0, 22.0, 22.0)');
    expect(mac).toContain('NSMakeRect(47.0, 7.0, 25.0, 24.0)');
  });

  it('advances robot animation frames continuously across rapid <180ms input bursts and stops 1500ms after the last event', async () => {
    const compiler = process.platform === 'darwin' ? 'clang++' : 'g++';
    const dir = mkdtempSync(resolve(tmpdir(), 'imcodes-indicator-burst-'));
    try {
      const cppPath = resolve(dir, 'burst_test.cc');
      const binPath = resolve(dir, 'burst_test');
      const headerPath = resolve(__dirname, '..', '..', 'native', 'remote-desktop-common', 'local_indicator_visuals.h');
      writeFileSync(
        cppPath,
        [
          '#include <cassert>',
          `#include "${headerPath}"`,
          'using namespace imcodes::remote_desktop::common;',
          'int main() {',
          '  LocalIndicatorActivityState state{};',
          '  assert(!state.IsActive(1000));',
          '  assert(state.Frame(1000) == 0);',
          '  // Continuous 60ms input stream: burst phase must advance 0->1->2->3->0, not stall at 0.',
          '  for (std::int64_t t = 1000; t <= 1720; t += 60) {',
          '    state.RecordEvent(t);',
          '    assert(state.IsActive(t));',
          '    if (t == 1000) assert(state.Frame(t) == 0);',
          '    if (t == 1180) assert(state.Frame(t) == 1);',
          '    if (t == 1360) assert(state.Frame(t) == 2);',
          '    if (t == 1540) assert(state.Frame(t) == 3);',
          '    if (t == 1720) assert(state.Frame(t) == 0);',
          '  }',
          '  // Active for <1500ms after last event (1720), then stops cleanly at 3220ms.',
          '  assert(state.IsActive(3219));',
          '  assert(!state.IsActive(3220));',
          '  assert(state.Frame(3220) == 0);',
          '  assert(LocalIndicatorCollapsedWidth(0, 0, state.IsActive(3220)) == 54);',
          '  // Next burst starts a fresh phase from 0.',
          '  state.RecordEvent(5000);',
          '  assert(state.Frame(5000) == 0);',
          '  assert(state.Frame(5180) == 1);',
          '  return 0;',
          '}',
        ].join('\n'),
      );
      const compile = await runNative(compiler, ['-std=c++20', '-Wall', '-Wextra', '-Werror', cppPath, '-o', binPath], { encoding: 'utf8' });
      expect(compile.status, `${compile.stdout}\n${compile.stderr}`).toBe(0);
      const run = await runNative(binPath, [], { encoding: 'utf8' });
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, NATIVE_COMPILE_TEST_TIMEOUT_MS);

  it('safely blocks/ignores SIGUSR1 or fails closed before Ready when activity signal installation fails', async () => {
    const compiler = process.platform === 'darwin' ? 'clang++' : 'g++';
    const dir = mkdtempSync(resolve(tmpdir(), 'imcodes-disclosure-sig-'));
    try {
      const cppPath = resolve(dir, 'sig_test.cc');
      const binPath = resolve(dir, 'sig_test');
      const controlHeader = resolve(__dirname, '..', '..', 'native', 'macos-remote-desktop', 'macos_disclosure_control.h');
      const controlSource = resolve(__dirname, '..', '..', 'native', 'macos-remote-desktop', 'macos_disclosure_control.cc');
      writeFileSync(
        cppPath,
        [
          '#include <cassert>',
          '#include <string>',
          '#include <vector>',
          `#include "${controlHeader}"`,
          'using namespace imcodes::remote_desktop::macos;',
          'int main() {',
          '  // 1. Normal path installs handler strictly before unblocking.',
          '  std::vector<std::string> order;',
          '  assert(ConfigureDisclosureActivitySignal({',
          '    .install_handler = [&] { order.push_back("install"); return true; },',
          '    .set_signal_blocked = [&](bool block) {',
          '      order.push_back(block ? "block" : "unblock");',
          '      return true;',
          '    },',
          '    .ignore_signal = [&] { order.push_back("ignore"); return true; },',
          '  }) == DisclosureActivitySignalMode::kReady);',
          '  assert((order == std::vector<std::string>{"install", "unblock"}));',
          '',
          '  // 2. sigaction failure never unblocks SIGUSR1 and forces block/ignore safely.',
          '  std::vector<std::string> fail_order;',
          '  assert(ConfigureDisclosureActivitySignal({',
          '    .install_handler = [&] { fail_order.push_back("install_fail"); return false; },',
          '    .set_signal_blocked = [&](bool block) {',
          '      fail_order.push_back(block ? "block" : "unblock");',
          '      return block;',
          '    },',
          '    .ignore_signal = [&] { fail_order.push_back("ignore"); return true; },',
          '  }) == DisclosureActivitySignalMode::kSafelyIgnored);',
          '  assert((fail_order == std::vector<std::string>{"install_fail", "block", "ignore"}));',
          '',
          '  // 3. Unblock failure falls back to block/ignore safely.',
          '  assert(ConfigureDisclosureActivitySignal({',
          '    .install_handler = [] { return true; },',
          '    .set_signal_blocked = [](bool block) { return block; },',
          '    .ignore_signal = [] { return true; },',
          '  }) == DisclosureActivitySignalMode::kSafelyIgnored);',
          '',
          '  // 4. Unblockable AND un-ignorable failure refuses Ready (kUnsafeAbort).',
          '  assert(ConfigureDisclosureActivitySignal({',
          '    .install_handler = [] { return false; },',
          '    .set_signal_blocked = [](bool) { return false; },',
          '    .ignore_signal = [] { return false; },',
          '  }) == DisclosureActivitySignalMode::kUnsafeAbort);',
          '  return 0;',
          '}',
        ].join('\n'),
      );
      const compile = await runNative(compiler, ['-std=c++20', '-Wall', '-Wextra', '-Werror', cppPath, controlSource, '-o', binPath], { encoding: 'utf8' });
      expect(compile.status, `${compile.stdout}\n${compile.stderr}`).toBe(0);
      const run = await runNative(binPath, [], { encoding: 'utf8' });
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, NATIVE_COMPILE_TEST_TIMEOUT_MS);
});
