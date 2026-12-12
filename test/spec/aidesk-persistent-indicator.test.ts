import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMMON_GENERATED_HEADER, renderHeader } from '../../scripts/generate-remote-desktop-brand-asset.mjs';
import { AIDESK_PRODUCT_NAME } from '../../shared/aidesk-product.js';
import { REMOTE_DESKTOP_LOCAL_WORKER_MSG } from '../../shared/remote-desktop-local-management.js';
import { readSource, readSourceAsync } from '../helpers/read-source.js';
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

  it('anchors Linux at the bottom-right corner with branded aiDesk.to rendering, serialized Draw/Resize, and activity animation', async () => {
    const main = await readSourceAsync('native/linux-remote-desktop/linux_remote_desktop_worker_main.cc');
    const source = await readSourceAsync('native/linux-remote-desktop/linux_x11_backend.cc');
    const adapters = await readSourceAsync('native/linux-remote-desktop/linux_platform_adapters.cc');
    const showBlock = source.slice(source.indexOf('bool X11DisclosureAdapter::Show('), source.indexOf('void X11DisclosureAdapter::Hide()'));
    const drawBlock = source.slice(source.indexOf('void X11DisclosureAdapter::DrawLocked()'), source.indexOf('void X11DisclosureAdapter::ResizeDisclosureLocked()'));
    const loopBlock = source.slice(source.indexOf('void X11DisclosureAdapter::RedrawLoop()'), source.indexOf('bool X11DisclosureAdapter::Show('));
    expect(main).toContain('adapters->disclosure().Show(0, 0)');
    expect(source).toContain('../remote-desktop-common/brand_logo_generated.h');
    expect(source).toContain('<X11/extensions/shape.h>');
    expect(source).toContain('kDisclosureExpandedWidth = 320');
    expect(source).toContain('kDisclosureExpandedHeight = 84');
    expect(source).toContain('kLocalIndicatorCollapsedHeight');
    expect(source).toContain('kDisclosureMargin = 14');
    expect(source).toContain('_NET_WORKAREA');
    expect(source).toContain('ResolveDisclosureWorkArea');
    expect(source).toContain('ComputeDisclosureGeometry');
    expect(source).toContain('ApplyRoundedShapeLocked');
    expect(source).toContain('XShapeQueryExtension');
    expect(source).toContain('XShapeCombineMask');
    expect(source).toContain('DrawX11BrandLogo');
    expect(source).toContain('kSurfaceR = 5');
    expect(source).toContain('DisclosureRgb{50, 196, 255}');
    expect(source).toContain('DisclosureRgb{242, 169, 59}');
    expect(source).toContain('DisclosureRgb{244, 80, 112}');
    expect(source).toContain('DisclosureRgb{129, 139, 151}');
    expect(source).toContain('common::kAiDeskProductName');
    expect(source).toContain('IDLE - CLICK TO OPEN PANEL');
    expect(source).toContain('REMOTE ACCESS PAUSED');
    expect(drawBlock).not.toContain('"ai"');
    expect(source).not.toContain('\\xE2\\x97\\x8F');
    expect(source).toContain('(void)Show(0, 0)');
    expect(showBlock).not.toContain('collapsed_ = false');
    expect(source).toContain('SetAccessPaused');
    expect(source).toContain('access_paused_.load()');
    expect(source).toContain('LocalIndicatorBadgeText(viewers)');
    expect(source).toContain('LocalIndicatorCollapsedWidth(');
    expect(source).toContain('DrawX11TinyRobot(');
    expect(source).toContain('NotifyActivity');
    expect(source).toContain('activity_state_.RecordEvent(');
    expect(source).toContain('state_mutex_');
    expect(source).toContain('activity_mutex_');
    // DrawLocked must only paint actual_window_width_/height_ and never overwrite them.
    expect(drawBlock).not.toContain('actual_window_width_ =');
    expect(drawBlock).not.toContain('actual_window_height_ =');
    expect(drawBlock).toContain('const int width = actual_window_width_;');
    expect(drawBlock).toContain('const int height = actual_window_height_;');
    expect(drawBlock).toContain('ComputeDisclosureCollapseButtonRect');
    // Expose or workarea change triggers ResizeDisclosureLocked when geometry changed.
    expect(loopBlock).toContain('const X11Rect desired = DesiredGeometryLocked();');
    expect(loopBlock).toContain('ComputeDisclosureCollapseHitRect');
    expect(loopBlock).toContain('IsPointInRect(');
    expect(source).toContain('(item_count % 4) != 0');
    expect(source).toContain('bytes_after == 0 && nitems >= 4 && (nitems % 4) == 0');
    expect(source).toContain('XGetWindowAttributes(display, root, &root_attrs)');
    expect(adapters).toContain('SetActivityCallback');
    expect(source).toContain('XCheckWindowEvent');
    expect(source).toContain('collapse_deadline_ms_');
    expect(source).toContain('next_collapsed = !collapsed');
    expect(source).toContain('LocalIndicatorEdge::kRight');
  });

  it('keeps the shared Linux/common generated brand header synced with the canonical logo', async () => {
    expect(COMMON_GENERATED_HEADER.endsWith('brand_logo_generated.h')).toBe(true);
    expect(readSource(COMMON_GENERATED_HEADER)).toBe(await renderHeader());
  });

  it.skipIf(process.platform !== 'linux' || !existsSync('/usr/include/X11/Xlib.h'))(
    'computes bottom-right _NET_WORKAREA geometry and renders branded X11 surface cleanly on Linux',
    async () => {
      const rootDir = resolve(__dirname, '..', '..');
      const dir = mkdtempSync(resolve(tmpdir(), 'imcodes-linux-disclosure-'));
      let xvfbProc: ReturnType<typeof spawn> | null = null;
      try {
        const cppPath = resolve(dir, 'disclosure_test.cc');
        const binPath = resolve(dir, 'disclosure_test');
        writeFileSync(
          cppPath,
          [
            '#include <cassert>',
            '#include <atomic>',
            '#include <chrono>',
            '#include <cstdio>',
            '#include <thread>',
            '#include <vector>',
            '#include <X11/Xatom.h>',
            '#include <X11/Xlib.h>',
            '#include <X11/Xutil.h>',
            '#include <X11/extensions/Xrandr.h>',
            '#include <X11/extensions/XTest.h>',
            `#include "${resolve(rootDir, 'native/linux-remote-desktop/linux_x11_backend.h')}"`,
            'namespace rd = imcodes::remote_desktop::linux_platform;',
            'static Window FindIndicator(Display* dpy, Window root, int w, int h) {',
            '  Window r = 0, p = 0; Window* c = nullptr; unsigned int n = 0;',
            '  if (XQueryTree(dpy, root, &r, &p, &c, &n) == 0) return 0;',
            '  Window found = 0;',
            '  for (unsigned int i = 0; i < n; ++i) {',
            '    XWindowAttributes a{};',
            '    if (XGetWindowAttributes(dpy, c[i], &a) && a.override_redirect &&',
            '        a.map_state == IsViewable && a.width == w && a.height == h) {',
            '      found = c[i];',
            '    }',
            '  }',
            '  if (c) XFree(c);',
            '  return found;',
            '}',
            'int main(int argc, char** argv) {',
            '  // Boundary checks for _NET_WORKAREA parsing, tiny screens, & collapse hit rect.',
            '  const auto fb = rd::ParseNetWorkarea(nullptr, 0, 0, false, 1920, 1080);',
            '  assert(fb.x == 0 && fb.y == 0 && fb.width == 1920 && fb.height == 1080);',
            '  const unsigned long non_aligned[] = {0, 24, 1920, 1016, 999};',
            '  const auto fb_align = rd::ParseNetWorkarea(non_aligned, 5, 0, true, 1920, 1080);',
            '  assert(fb_align.x == 0 && fb_align.y == 0 && fb_align.width == 1920 && fb_align.height == 1080);',
            '  const unsigned long bad[] = {2000, 0, 500, 500};',
            '  const auto fb2 = rd::ParseNetWorkarea(bad, 4, 0, false, 1920, 1080);',
            '  assert(fb2.width == 1920 && fb2.height == 1080);',
            '  std::vector<unsigned long> ws17(17 * 4, 0UL);',
            '  for (size_t i = 0; i < 17; ++i) {',
            '    ws17[i * 4 + 0] = 0; ws17[i * 4 + 1] = 24;',
            '    ws17[i * 4 + 2] = 1920; ws17[i * 4 + 3] = (i == 16) ? 980UL : 1016UL;',
            '  }',
            '  const auto wa16 = rd::ParseNetWorkarea(ws17.data(), static_cast<unsigned long>(ws17.size()), 16, true, 1920, 1080);',
            '  assert(wa16.x == 0 && wa16.y == 24 && wa16.width == 1920 && wa16.height == 980);',
            '  const auto tiny = rd::ComputeDisclosureGeometry(320, 84, 0, 0, 300, 70, 14);',
            '  assert(tiny.x == 0 && tiny.y == 0 && tiny.width == 300 && tiny.height == 70);',
            '  const auto btn = rd::ComputeDisclosureCollapseButtonRect(320, 84);',
            '  const auto hit = rd::ComputeDisclosureCollapseHitRect(320, 84);',
            '  assert(rd::IsPointInRect(btn.x + btn.width / 2, btn.y + btn.height / 2, hit));',
            '  assert(!rd::IsPointInRect(286, 60, hit));',
            '  if (argc > 1 && std::string(argv[1]) == "--live-x11") {',
            '    auto conn = rd::X11Connection::Open();',
            '    assert(conn != nullptr);',
            '    Display* dpy = static_cast<Display*>(conn->display());',
            '    const int s = DefaultScreen(dpy);',
            '    const int sw = DisplayWidth(dpy, s), sh = DisplayHeight(dpy, s);',
            '    const Atom wa = XInternAtom(dpy, "_NET_WORKAREA", False);',
            '    const Atom cur_ws = XInternAtom(dpy, "_NET_CURRENT_DESKTOP", False);',
            '    std::vector<unsigned long> prop17(17 * 4, 0UL);',
            '    for (size_t i = 0; i < 17; ++i) {',
            '      prop17[i * 4 + 0] = 0UL; prop17[i * 4 + 1] = 24UL;',
            '      prop17[i * 4 + 2] = static_cast<unsigned long>(sw);',
            '      prop17[i * 4 + 3] = (i == 16) ? static_cast<unsigned long>(sh - 100) : static_cast<unsigned long>(sh - 64);',
            '    }',
            '    const unsigned long idx16 = 16UL;',
            '    XChangeProperty(dpy, RootWindow(dpy, s), wa, XA_CARDINAL, 32, PropModeReplace, reinterpret_cast<const unsigned char*>(prop17.data()), 17 * 4);',
            '    XChangeProperty(dpy, RootWindow(dpy, s), cur_ws, XA_CARDINAL, 32, PropModeReplace, reinterpret_cast<const unsigned char*>(&idx16), 1);',
            '    XSync(dpy, False);',
            '    rd::X11DisclosureAdapter adapter(conn);',
            '    std::atomic<int> open_calls{0};',
            '    adapter.SetOpenManagementHandlerForTest([&] { open_calls.fetch_add(1); });',
            '    assert(adapter.Show(0, 0));',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(150));',
            '    const Window win = FindIndicator(dpy, RootWindow(dpy, s), 54, 38);',
            '    assert(win != 0);',
            '    XWindowAttributes attrs{};',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.x == sw - 54 - 14 && attrs.y == 24 + (sh - 100) - 38 - 14);',
            '    if (DefaultDepth(dpy, s) >= 24) {',
            '      XImage* img = XGetImage(dpy, win, 0, 0, 54, 38, AllPlanes, ZPixmap);',
            '      assert(img != nullptr);',
            '      assert((XGetPixel(img, 0, 19) & 0xffffff) == 0x32C4FF);',
            '      assert((XGetPixel(img, 3, 19) & 0xffffff) == 0x05101D);',
            '      XDestroyImage(img);',
            '    }',
            '    // Resident dynamic re-anchor: switch to desktop 0 and shrink workarea height while collapsed.',
            '    const unsigned long idx0 = 0UL;',
            '    prop17[3] = 620UL;',
            '    XChangeProperty(dpy, RootWindow(dpy, s), cur_ws, XA_CARDINAL, 32, PropModeReplace, reinterpret_cast<const unsigned char*>(&idx0), 1);',
            '    XChangeProperty(dpy, RootWindow(dpy, s), wa, XA_CARDINAL, 32, PropModeReplace, reinterpret_cast<const unsigned char*>(prop17.data()), 17 * 4);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(250));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.x == sw - 54 - 14 && attrs.y == 24 + 620 - 38 - 14);',
            '    // Expand collapsed pill.',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + 15, attrs.y + 15, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 320 && attrs.height == 84);',
            '    assert(attrs.x == sw - 320 - 14 && attrs.y == 24 + 620 - 84 - 14);',
            '    // Click right-side body (286, 60) below > button -> must open management, NOT collapse.',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + 286, attrs.y + 60, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 320 && attrs.height == 84);',
            '    assert(open_calls.load() == 1);',
            '    // Click > collapse button center -> collapses back to 54x38 without opening management.',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + btn.x + btn.width / 2, attrs.y + btn.y + btn.height / 2, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 54 && attrs.height == 38);',
            '    assert(open_calls.load() == 1);',
            '    // Delete _NET_WORKAREA and shrink live Xvfb root from 1280x800 to 800x600 via XRandR;',
            '    // resident indicator must re-anchor without DisplayWidth/Height updating on this connection.',
            '    XDeleteProperty(dpy, RootWindow(dpy, s), wa);',
            '    XDeleteProperty(dpy, RootWindow(dpy, s), cur_ws);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.x == sw - 54 - 14 && attrs.y == sh - 38 - 14);',
            '    XRRScreenResources* res = XRRGetScreenResources(dpy, RootWindow(dpy, s));',
            '    assert(res != nullptr);',
            '    for (int ci = 0; ci < res->ncrtc; ++ci) {',
            '      XRRSetCrtcConfig(dpy, res, res->crtcs[ci], CurrentTime, 0, 0, None, RR_Rotate_0, nullptr, 0);',
            '    }',
            '    XRRSetScreenSize(dpy, RootWindow(dpy, s), 800, 600, 211, 158);',
            '    XRRFreeScreenResources(res);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(250));',
            '    XGetWindowAttributes(dpy, RootWindow(dpy, s), &attrs);',
            '    assert(attrs.width == 800 && attrs.height == 600);',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.x == 800 - 54 - 14 && attrs.y == 600 - 38 - 14);',
            '    // Expand on resized 800x600 screen -> anchors to bottom-right of 800x600.',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + 15, attrs.y + 15, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 320 && attrs.height == 84);',
            '    assert(attrs.x == 800 - 320 - 14 && attrs.y == 600 - 84 - 14);',
            '    adapter.Hide();',
            '  }',
            '  return 0;',
            '}',
          ].join('\n'),
        );
        const compile = await runNative(
          'g++',
          [
            '-std=c++20',
            '-Wall',
            '-Wextra',
            '-Werror',
            `-I${rootDir}`,
            cppPath,
            resolve(rootDir, 'native/linux-remote-desktop/linux_x11_backend.cc'),
            resolve(rootDir, 'native/linux-remote-desktop/linux_capability_probe.cc'),
            resolve(rootDir, 'native/remote-desktop-common/value_types.cc'),
            resolve(rootDir, 'native/remote-desktop-common/input_ledger.cc'),
            '-lX11',
            '-lXext',
            '-lXtst',
            '-lXfixes',
            '-lXrandr',
            '-lpthread',
            '-o',
            binPath,
          ],
          { encoding: 'utf8' },
        );
        expect(compile.status, `${compile.stdout}\n${compile.stderr}`).toBe(0);
        const unitRun = await runNative(binPath, [], { encoding: 'utf8' });
        expect(unitRun.status, `${unitRun.stdout}\n${unitRun.stderr}`).toBe(0);

        const hasXvfb = spawnSync('which', ['Xvfb'], { encoding: 'utf8' }).status === 0;
        if (hasXvfb) {
          const displayNum = await new Promise<string>((resolveDisplay, rejectDisplay) => {
            const proc = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], {
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            xvfbProc = proc;
            let buf = '';
            const timer = setTimeout(() => rejectDisplay(new Error('Xvfb startup timed out')), 5000);
            proc.stdout?.on('data', (chunk) => {
              buf += chunk.toString();
              const line = buf.split('\n')[0]?.trim();
              if (line && /^\d+$/.test(line)) {
                clearTimeout(timer);
                resolveDisplay(`:${line}`);
              }
            });
            proc.once('exit', (code) => {
              clearTimeout(timer);
              rejectDisplay(new Error(`Xvfb exited early with ${code}`));
            });
          });
          const liveRun = await runNative(binPath, ['--live-x11'], {
            encoding: 'utf8',
            env: { ...process.env, DISPLAY: displayNum },
          });
          expect(liveRun.status, `${liveRun.stdout}\n${liveRun.stderr}`).toBe(0);
        }
      } finally {
        if (xvfbProc) {
          try {
            xvfbProc.kill('SIGTERM');
          } catch {
            // ignore cleanup errors
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
    NATIVE_COMPILE_TEST_TIMEOUT_MS,
  );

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
