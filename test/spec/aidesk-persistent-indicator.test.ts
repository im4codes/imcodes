import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
    expect(source).toContain('kPlacementValue');
    expect(source).toContain('LoadPlacementState');
    expect(source).toContain('SavePlacementState');
    expect(source).toContain('LocalIndicatorParseState');
    expect(source).toContain('LocalIndicatorSerializeState');
    expect(source).toContain('LocalIndicatorAnchorCenter(');
    expect(source).toContain('activity_state_.RecordEvent(');
    expect(source).toContain('kActivityTimer');
    expect(source).toContain('KillTimer(window, kActivityTimer)');
    expect(source).toContain('NotifyInputActivityOnUiThread(window)');
    expect(source).toContain('DrawTinyRobot(');
    expect(source).toContain('LocalIndicatorEdge::kRight');
    expect(source).toContain('case WM_LBUTTONDOWN:');
    expect(source).toContain('case WM_MOUSEMOVE:');
    expect(source).toContain('case WM_CAPTURECHANGED:');
    expect(source).toContain('case WM_RBUTTONDOWN:');
    expect(source).toContain('case WM_RBUTTONUP:');
    expect(source).toContain('EventScreenPoint(window, lparam)');
    expect(source).toContain('gesture_.BeginLeft(');
    expect(source).toContain('gesture_.MoveLeft(');
    expect(source).toContain('gesture_.EndLeft(');
    expect(source).toContain('gesture_.BeginRight(');
    expect(source).toContain('gesture_.EndRightAsClick(');
    expect(source).toContain('gesture_.Cancel()');
    expect(source).toContain('SetTucked(true)');
    expect(source).toContain('SetTucked(false)');
    expect(source).toContain('TuckRect(const RECT& client, UINT dpi)');
    expect(source).toContain('common::LocalIndicatorAnchorGeometry(');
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
    expect(loopBlock).toContain('ComputeDisclosureTuckHitRect');
    expect(loopBlock).toContain('IsPointInRect(');
    expect(loopBlock).toContain('PointerMotionMask');
    expect(loopBlock).toContain('ButtonReleaseMask');
    expect(loopBlock).toContain('FocusChangeMask');
    expect(loopBlock).toContain('LeaveWindowMask');
    expect(loopBlock).toContain('StructureNotifyMask');
    expect(loopBlock).toContain('FocusOut');
    expect(loopBlock).toContain('UnmapNotify');
    expect(loopBlock).toContain('NotifyGrab');
    expect(source).toContain('CancelPointerGestureLocked');
    expect(source).toContain('XUngrabPointer');
    expect(loopBlock).toContain('gesture_.BeginLeft');
    expect(loopBlock).toContain('gesture_.MoveLeft');
    expect(loopBlock).toContain('gesture_.EndLeft');
    expect(loopBlock).toContain('MotionNotify');
    expect(loopBlock).toContain('ButtonRelease');
    expect(loopBlock).toContain('Button3');
    expect(source).toContain('(item_count % 4) != 0');
    expect(source).toContain('bytes_after == 0 && nitems >= 4 && (nitems % 4) == 0');
    expect(source).toContain('XGetWindowAttributes(display, root, &root_attrs)');
    expect(adapters).toContain('SetActivityCallback');
    expect(source).toContain('XCheckWindowEvent');
    expect(source).toContain('collapse_deadline_ms_');
    expect(source).toContain('next_collapsed = !collapsed');
    expect(source).toContain('LocalIndicatorEdge::kRight');
    expect(drawBlock).toContain('DrawX11TuckedChevron(');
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
          '#include <climits>',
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
            '  const auto tuck_btn = rd::ComputeDisclosureTuckButtonRect(320, 84);',
            '  const auto tuck_hit = rd::ComputeDisclosureTuckHitRect(320, 84);',
            '  assert(rd::IsPointInRect(btn.x + btn.width / 2, btn.y + btn.height / 2, hit));',
            '  assert(rd::IsPointInRect(tuck_btn.x + tuck_btn.width / 2, tuck_btn.y + tuck_btn.height / 2, tuck_hit));',
            '  assert(!rd::IsPointInRect(btn.x + btn.width / 2, btn.y + btn.height / 2, tuck_hit));',
            '  assert(!rd::IsPointInRect(tuck_btn.x + tuck_btn.width / 2, tuck_btn.y + tuck_btn.height / 2, hit));',
            '  assert(!rd::IsPointInRect(286, 60, hit));',
            '  assert(!rd::IsPointInRect(286, 60, tuck_hit));',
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
            '    const std::string xvfb_state_dir = (argc > 2 && argv[2][0] != \'\\0\') ? argv[2] : "/tmp";',
            '    rd::X11DisclosureAdapter adapter(conn);',
            '    adapter.SetStatePathForTest(xvfb_state_dir + "/adapter.state");',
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
            '    // Live drag, edge-snap, and complete edge-tuck interactions on fresh 800x600 adapter:',
            '    adapter.Hide();',
            '  }',
            '  if (argc > 1 && std::string(argv[1]) == "--live-x11") {',
            '    auto conn2 = rd::X11Connection::Open();',
            '    assert(conn2 != nullptr);',
            '    Display* dpy = static_cast<Display*>(conn2->display());',
            '    const int s = DefaultScreen(dpy);',
            '    const std::string xvfb_state_dir = (argc > 2 && argv[2][0] != \'\\0\') ? argv[2] : "/tmp";',
            '    const std::string drag_state_path = xvfb_state_dir + "/drag_restart.state";',
            '    int persisted_x = 0;',
            '    int persisted_y = 0;',
            '    {',
            '      rd::X11DisclosureAdapter drag_adapter(conn2);',
            '      drag_adapter.SetStatePathForTest(drag_state_path);',
            '      std::atomic<int> drag_open_calls{0};',
            '      drag_adapter.SetOpenManagementHandlerForTest([&] { drag_open_calls.fetch_add(1); });',
            '      assert(drag_adapter.Show(1, 0));',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(150));',
            '      const Window win = FindIndicator(dpy, RootWindow(dpy, s), 76, 38);',
            '      assert(win != 0);',
            '      XWindowAttributes attrs{};',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    const int start_x = attrs.x, start_y = attrs.y;',
            '    // Sub-threshold pointer jitter (< 5px) is a click -> expands cleanly.',
            '    XTestFakeMotionEvent(dpy, -1, start_x + 20, start_y + 15, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeMotionEvent(dpy, -1, start_x + 22, start_y + 16, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 320 && attrs.height == 84);',
            '    // Click collapse back to compact 76x38.',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + btn.x + btn.width / 2, attrs.y + btn.y + btn.height / 2, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 76 && attrs.height == 38);',
            '    // Drag >= 5px near top-left edge -> moves window, does NOT expand or open management.',
            '    const int press_x = attrs.x + 20, press_y = attrs.y + 15;',
            '    XTestFakeMotionEvent(dpy, -1, press_x, press_y, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeMotionEvent(dpy, -1, 30, 22, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(220));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 76 && attrs.height == 38);',
            '    assert(attrs.x < 100 && attrs.y < 100);',
            '    assert(drag_open_calls.load() == 0);',
            '    // Expand from dragged top edge, then click Tuck button -> shrinks flush to top edge (40x10 at y=0).',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + 20, attrs.y + 15, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 320 && attrs.height == 84);',
            '    assert(attrs.x >= 0 && attrs.y >= 0 && attrs.x + attrs.width <= 800 && attrs.y + attrs.height <= 600);',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + tuck_btn.x + tuck_btn.width / 2, attrs.y + tuck_btn.y + tuck_btn.height / 2, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 40 && attrs.height == 10 && attrs.y == 0);',
            '    assert(drag_open_calls.load() == 0);',
            '    // Click tucked sliver -> restores to 76x38 compact.',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + 20, attrs.y + 5, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 76 && attrs.height == 38);',
            '    // Right-click (Button3) compact pill near top edge -> tucks immediately to 40x10 flush edge.',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + 20, attrs.y + 15, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 3, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 3, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 40 && attrs.height == 10 && attrs.y == 0);',
            '    // Coalesced >= 5px release without intermediate MotionNotify must drag, not click/untuck, and leave XTEST Button1 released.',
            '    const int before_coalesced_x = attrs.x;',
            '    const int tuck_press_x = attrs.x + 20, tuck_press_y = attrs.y + 5;',
            '    XButtonEvent coalesced_down{};',
            '    coalesced_down.type = ButtonPress;',
            '    coalesced_down.window = win;',
            '    coalesced_down.root = RootWindow(dpy, s);',
            '    coalesced_down.button = Button1;',
            '    coalesced_down.x = 20;',
            '    coalesced_down.y = 5;',
            '    coalesced_down.x_root = tuck_press_x;',
            '    coalesced_down.y_root = tuck_press_y;',
            '    coalesced_down.same_screen = True;',
            '    XSendEvent(dpy, win, False, ButtonPressMask, reinterpret_cast<XEvent*>(&coalesced_down));',
            '    XButtonEvent coalesced_up{};',
            '    coalesced_up.type = ButtonRelease;',
            '    coalesced_up.window = win;',
            '    coalesced_up.root = RootWindow(dpy, s);',
            '    coalesced_up.button = Button1;',
            '    coalesced_up.x = 32;',
            '    coalesced_up.y = 5;',
            '    coalesced_up.x_root = tuck_press_x + 12;',
            '    coalesced_up.y_root = tuck_press_y;',
            '    coalesced_up.same_screen = True;',
            '    XSendEvent(dpy, win, False, ButtonReleaseMask, reinterpret_cast<XEvent*>(&coalesced_up));',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 40 && attrs.height == 10 && attrs.y == 0);',
            '    assert(attrs.x == before_coalesced_x + 12);',
            '    // Intermediate MotionNotify followed by distinct synthetic release lands at final release point.',
            '    const int before_multi_x = attrs.x;',
            '    XButtonEvent multi_down = coalesced_down;',
            '    multi_down.x_root = attrs.x + 20;',
            '    multi_down.y_root = attrs.y + 5;',
            '    XSendEvent(dpy, win, False, ButtonPressMask, reinterpret_cast<XEvent*>(&multi_down));',
            '    XMotionEvent multi_motion{};',
            '    multi_motion.type = MotionNotify;',
            '    multi_motion.window = win;',
            '    multi_motion.root = RootWindow(dpy, s);',
            '    multi_motion.x = 28;',
            '    multi_motion.y = 5;',
            '    multi_motion.x_root = multi_down.x_root + 8;',
            '    multi_motion.y_root = multi_down.y_root;',
            '    multi_motion.same_screen = True;',
            '    XSendEvent(dpy, win, False, PointerMotionMask, reinterpret_cast<XEvent*>(&multi_motion));',
            '    XButtonEvent multi_up = coalesced_up;',
            '    multi_up.x = 40;',
            '    multi_up.x_root = multi_down.x_root + 20;',
            '    multi_up.y_root = multi_down.y_root;',
            '    XSendEvent(dpy, win, False, ButtonReleaseMask, reinterpret_cast<XEvent*>(&multi_up));',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 40 && attrs.height == 10 && attrs.y == 0);',
            '    assert(attrs.x == before_multi_x + 20);',
            '    // Custom dragged anchor must clamp cleanly when work area / XRandR shrinks while tucked & stay restorable.',
            '    const Atom wa2 = XInternAtom(dpy, "_NET_WORKAREA", False);',
            '    const Atom cur_ws2 = XInternAtom(dpy, "_NET_CURRENT_DESKTOP", False);',
            '    const unsigned long idx0_wa = 0UL;',
            '    const unsigned long shrunk_wa[4] = {0UL, 48UL, 640UL, 480UL};',
            '    XChangeProperty(dpy, RootWindow(dpy, s), cur_ws2, XA_CARDINAL, 32, PropModeReplace, reinterpret_cast<const unsigned char*>(&idx0_wa), 1);',
            '    XChangeProperty(dpy, RootWindow(dpy, s), wa2, XA_CARDINAL, 32, PropModeReplace, reinterpret_cast<const unsigned char*>(shrunk_wa), 4);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(250));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 40 && attrs.height == 10 && attrs.y == 48);',
            '    assert(attrs.x >= 0 && attrs.x + attrs.width <= 640);',
            '    // Restore from tucked after work-area shrink, then expand inside 640x480+48.',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + 20, attrs.y + 5, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 76 && attrs.height == 38 && attrs.y >= 48 && attrs.x + attrs.width <= 640);',
            '    // Expand in shrunk workarea.',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + 20, attrs.y + 15, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 320 && attrs.height == 84 && attrs.y >= 48 && attrs.x + attrs.width <= 640 && attrs.y + attrs.height <= 48 + 480);',
            '    // Collapse back to 76x38 and test FocusOut gesture cancellation mid-drag.',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + btn.x + btn.width / 2, attrs.y + btn.y + btn.height / 2, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 76 && attrs.height == 38);',
            '    const int pre_cancel_x = attrs.x, pre_cancel_y = attrs.y;',
            '    XTestFakeMotionEvent(dpy, -1, pre_cancel_x + 20, pre_cancel_y + 15, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeMotionEvent(dpy, -1, pre_cancel_x + 35, pre_cancel_y + 25, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(150));',
            '    // Simulate focus loss on X11 while pointer drag is active.',
            '    XFocusChangeEvent focus_out{};',
            '    focus_out.type = FocusOut;',
            '    focus_out.window = win;',
            '    focus_out.mode = NotifyNormal;',
            '    focus_out.detail = NotifyPointer;',
            '    XSendEvent(dpy, win, False, FocusChangeMask, reinterpret_cast<XEvent*>(&focus_out));',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(150));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    const int settled_x = attrs.x, settled_y = attrs.y;',
            '    // Subsequent motion & release over indicator must NOT move or click-expand.',
            '    XTestFakeMotionEvent(dpy, -1, settled_x + 20, settled_y + 15, CurrentTime);',
            '    XTestFakeMotionEvent(dpy, -1, settled_x + 50, settled_y + 30, CurrentTime);',
            '    XTestFakeMotionEvent(dpy, -1, settled_x + 20, settled_y + 15, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 76 && attrs.height == 38);',
            '    assert(attrs.x == settled_x && attrs.y == settled_y);',
            '    assert(drag_open_calls.load() == 0);',
            '    // Move near top-right of 640x480+48, then right-click tuck cleanly for exact-position & shrunk-clamping restart assertions.',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + 20, attrs.y + 15, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '    XTestFakeMotionEvent(dpy, -1, 560, 48 + 15, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 76 && attrs.height == 38 && attrs.x == 540 && attrs.y == 48);',
            '    XTestFakeMotionEvent(dpy, -1, attrs.x + 20, attrs.y + 15, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 3, True, CurrentTime);',
            '    XTestFakeButtonEvent(dpy, 3, False, CurrentTime);',
            '    XSync(dpy, False);',
            '    std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '    XGetWindowAttributes(dpy, win, &attrs);',
            '    assert(attrs.width == 40 && attrs.height == 10 && attrs.y == 48);',
            '    persisted_x = attrs.x;',
            '    persisted_y = attrs.y;',
            '    drag_adapter.Hide();',
            '    }',
            '    // 1) Restart on SAME 640x480+48 workarea: exact coordinates & tucked sliver restored.',
            '    int untucked_x = 0;',
            '    int untucked_y = 0;',
            '    {',
            '      rd::X11DisclosureAdapter same_wa_restart(conn2);',
            '      same_wa_restart.SetStatePathForTest(drag_state_path);',
            '      assert(same_wa_restart.Show(1, 0));',
            '      std::this_thread::sleep_for(std::chrono::milliseconds(150));',
            '      const Window restored_win = FindIndicator(dpy, RootWindow(dpy, s), 40, 10);',
            '      assert(restored_win != 0);',
            '      XWindowAttributes restored_attrs{};',
            '      XGetWindowAttributes(dpy, restored_win, &restored_attrs);',
            '      assert(restored_attrs.x == persisted_x && restored_attrs.y == persisted_y);',
            '      // Click tucked sliver to untuck -> persists tucked=false and restores compact 76x38.',
            '      XTestFakeMotionEvent(dpy, -1, restored_attrs.x + 20, restored_attrs.y + 5, CurrentTime);',
            '      XTestFakeButtonEvent(dpy, 1, True, CurrentTime);',
            '      XTestFakeButtonEvent(dpy, 1, False, CurrentTime);',
            '      XSync(dpy, False);',
            '      std::this_thread::sleep_for(std::chrono::milliseconds(200));',
            '      XGetWindowAttributes(dpy, restored_win, &restored_attrs);',
            '      assert(restored_attrs.width == 76 && restored_attrs.height == 38);',
            '      untucked_x = restored_attrs.x;',
            '      untucked_y = restored_attrs.y;',
            '      same_wa_restart.Hide();',
            '    }',
            '    // 2) Restart again after untuck on SAME workarea -> exact compact coordinates restored (not tucked, not default).',
            '    {',
            '      rd::X11DisclosureAdapter untucked_restart(conn2);',
            '      untucked_restart.SetStatePathForTest(drag_state_path);',
            '      assert(untucked_restart.Show(1, 0));',
            '      std::this_thread::sleep_for(std::chrono::milliseconds(150));',
            '      const Window compact_win = FindIndicator(dpy, RootWindow(dpy, s), 76, 38);',
            '      assert(compact_win != 0);',
            '      XWindowAttributes compact_attrs{};',
            '      XGetWindowAttributes(dpy, compact_win, &compact_attrs);',
            '      assert(compact_attrs.x == untucked_x && compact_attrs.y == untucked_y);',
            '      untucked_restart.Hide();',
            '    }',
            '    // 3) Shrink _NET_WORKAREA to 420x300+60 -> saved x > 420 clamps cleanly inside shrunk workarea.',
            '    {',
            '      const Atom wa3 = XInternAtom(dpy, "_NET_WORKAREA", False);',
            '      const unsigned long tighter_wa[4] = {0UL, 60UL, 420UL, 300UL};',
            '      XChangeProperty(dpy, RootWindow(dpy, s), wa3, XA_CARDINAL, 32, PropModeReplace, reinterpret_cast<const unsigned char*>(tighter_wa), 4);',
            '      XSync(dpy, False);',
            '      rd::X11DisclosureAdapter clamped_restart(conn2);',
            '      clamped_restart.SetStatePathForTest(drag_state_path);',
            '      assert(clamped_restart.Show(1, 0));',
            '      std::this_thread::sleep_for(std::chrono::milliseconds(150));',
            '      const Window clamped_win = FindIndicator(dpy, RootWindow(dpy, s), 76, 38);',
            '      assert(clamped_win != 0);',
            '      XWindowAttributes clamped_attrs{};',
            '      XGetWindowAttributes(dpy, clamped_win, &clamped_attrs);',
            '      assert(clamped_attrs.x == 420 - 76 && clamped_attrs.y == 60);',
            '      clamped_restart.Hide();',
            '    }',
            '    // 4) Corrupt state file (including missing dimension field) fails closed to bottom-right compact (54x38).',
            '    {',
            '      const std::string corrupt_path = xvfb_state_dir + "/corrupt.state";',
            '      FILE* cf = std::fopen(corrupt_path.c_str(), "wb");',
            '      assert(cf != nullptr);',
            '      std::fputs("version=1\\nhas_custom_position=1\\nedge=top\\nanchor_x=20\\nanchor_y=60\\ntucked=1\\n", cf);',
            '      std::fclose(cf);',
            '      rd::X11DisclosureAdapter corrupt_restart(conn2);',
            '      corrupt_restart.SetStatePathForTest(corrupt_path);',
            '      assert(corrupt_restart.Show(0, 0));',
            '      std::this_thread::sleep_for(std::chrono::milliseconds(150));',
            '      const Window default_win = FindIndicator(dpy, RootWindow(dpy, s), 54, 38);',
            '      assert(default_win != 0);',
            '      XWindowAttributes def_attrs{};',
            '      XGetWindowAttributes(dpy, default_win, &def_attrs);',
            '      assert(def_attrs.x == 420 - 54 - 14 && def_attrs.y == 60 + 300 - 38 - 14);',
            '      corrupt_restart.Hide();',
            '    }',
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
          const liveRun = await runNative(binPath, ['--live-x11', dir], {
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
    expect(mac).toContain('mouseDragged:');
    expect(mac).toContain('rightMouseDown:');
    expect(mac).toContain('rightMouseUp:');
    expect(mac).toContain('applyTucked:');
    expect(mac).toContain('tuckRect');
    expect(mac).toContain('IMCodesEventScreenPoint');
    expect(mac).toContain('convertPointToScreen:');
    expect(mac).toContain('NSApplicationDidChangeScreenParametersNotification');
    expect(mac).toContain('screenParametersDidChange:');
    expect(mac).toContain('removeScreenParametersObserver');
    expect(mac).toContain('cancelActiveGesture');
    expect(mac).toContain('LocalIndicatorRecordDragAnchor');
    expect(mac).toContain('LocalIndicatorAnchorGeometry');
  });

  it('computes shared drag thresholds, edge snapping, clamping, and flush tucked geometry cleanly', async () => {
    const compiler = process.platform === 'darwin' ? 'clang++' : 'g++';
    const dir = mkdtempSync(resolve(tmpdir(), 'imcodes-indicator-geom-'));
    try {
      const cppPath = resolve(dir, 'geom_test.cc');
      const binPath = resolve(dir, 'geom_test');
      const headerPath = resolve(__dirname, '..', '..', 'native', 'remote-desktop-common', 'local_indicator_visuals.h');
      writeFileSync(
        cppPath,
        [
          '#include <cassert>',
          '#include <climits>',
          `#include "${headerPath}"`,
          'using namespace imcodes::remote_desktop::common;',
          'int main() {',
          '  // 1. Drag threshold: < 5px stays click, >= 5px becomes drag.',
          '  assert(!LocalIndicatorDragExceeded(100, 100, 104, 100));',
          '  assert(!LocalIndicatorDragExceeded(100, 100, 103, 103));',
          '  assert(LocalIndicatorDragExceeded(100, 100, 105, 100));',
          '  assert(LocalIndicatorDragExceeded(100, 100, 103, 104));',
          '  assert(LocalIndicatorDragExceeded(100, 100, 96, 97));',
          '',
          '  // 2. Tucked dimensions match edge orientation.',
          '  const auto right_tab = LocalIndicatorTuckedSize(LocalIndicatorEdge::kRight);',
          '  assert(right_tab.width == 10 && right_tab.height == 40);',
          '  const auto left_tab = LocalIndicatorTuckedSize(LocalIndicatorEdge::kLeft);',
          '  assert(left_tab.width == 10 && left_tab.height == 40);',
          '  const auto top_tab = LocalIndicatorTuckedSize(LocalIndicatorEdge::kTop);',
          '  assert(top_tab.width == 40 && top_tab.height == 10);',
          '  const auto bottom_tab = LocalIndicatorTuckedSize(LocalIndicatorEdge::kBottom);',
          '  assert(bottom_tab.width == 40 && bottom_tab.height == 10);',
          '',
          '  // 3. Nearest edge selection & tie-break across all 4 edges.',
          '  const LocalIndicatorRect work{10, 20, 1280, 760};',
          '  assert(LocalIndicatorNearestEdge(work, {1222, 728, 54, 38}) == LocalIndicatorEdge::kRight);',
          '  assert(LocalIndicatorNearestEdge(work, {14, 300, 54, 38}) == LocalIndicatorEdge::kLeft);',
          '  assert(LocalIndicatorNearestEdge(work, {400, 24, 54, 38}) == LocalIndicatorEdge::kTop);',
          '  assert(LocalIndicatorNearestEdge(work, {400, 738, 54, 38}) == LocalIndicatorEdge::kBottom);',
          '',
          '  // 4. Default anchor (has_custom_position == false) stays pinned bottom-right, and tucks flush right.',
          '  LocalIndicatorAnchorState anchor{};',
          '  const auto def_compact = LocalIndicatorAnchorGeometry(work, 54, 38, LocalIndicatorDisplayMode::kCompact, 14, anchor);',
          '  assert(def_compact.x == 1290 - 54 - 14 && def_compact.y == 780 - 38 - 14);',
          '  const auto def_tucked = LocalIndicatorAnchorGeometry(work, 10, 40, LocalIndicatorDisplayMode::kTucked, 14, anchor);',
          '  assert(def_tucked.x == 1290 - 10 && def_tucked.width == 10 && def_tucked.height == 40);',
          '',
          '  // 5. Drag near Left edge keeps left pinned on expand and tucks flush x = work.x (0px margin).',
          '  LocalIndicatorRecordDragAnchor(anchor, work, {18, 220, 54, 38});',
          '  assert(anchor.has_custom_position && anchor.edge == LocalIndicatorEdge::kLeft);',
          '  const auto left_expanded = LocalIndicatorAnchorGeometry(work, 368, 148, LocalIndicatorDisplayMode::kExpanded, 14, anchor);',
          '  assert(left_expanded.x == 18 && left_expanded.y == 220);',
          '  assert(left_expanded.x + left_expanded.width <= work.x + work.width);',
          '  const auto left_tucked = LocalIndicatorAnchorGeometry(work, 10, 40, LocalIndicatorDisplayMode::kTucked, 14, anchor);',
          '  assert(left_tucked.x == work.x && left_tucked.width == 10 && left_tucked.height == 40);',
          '',
          '  // 6. Drag near Top edge tucks flush y = work.y and expands inward without offscreen overflow.',
          '  LocalIndicatorRecordDragAnchor(anchor, work, {1200, 26, 54, 38});',
          '  assert(anchor.edge == LocalIndicatorEdge::kTop);',
          '  const auto top_expanded = LocalIndicatorAnchorGeometry(work, 320, 84, LocalIndicatorDisplayMode::kExpanded, 14, anchor);',
          '  assert(top_expanded.y == 26 && top_expanded.x + top_expanded.width <= work.x + work.width);',
          '  const auto top_tucked = LocalIndicatorAnchorGeometry(work, 40, 10, LocalIndicatorDisplayMode::kTucked, 14, anchor);',
          '  assert(top_tucked.y == work.y && top_tucked.width == 40 && top_tucked.height == 10);',
          '',
          '  // 7. Activity width resize (54 <-> 76) on Right edge pins right edge inward.',
          '  LocalIndicatorRecordDragAnchor(anchor, work, {1210, 200, 54, 38});',
          '  assert(anchor.edge == LocalIndicatorEdge::kRight);',
          '  const auto active_pill = LocalIndicatorAnchorGeometry(work, 76, 38, LocalIndicatorDisplayMode::kCompact, 14, anchor);',
          '  assert(active_pill.x + active_pill.width == 1210 + 54);',
          '',
          '  // 8. Display shrink clamps dragged custom position safely inside smaller work area.',
          '  const LocalIndicatorRect small_work{0, 0, 800, 600};',
          '  const auto clamped = LocalIndicatorAnchorGeometry(small_work, 320, 84, LocalIndicatorDisplayMode::kExpanded, 14, anchor);',
          '  assert(clamped.x >= 0 && clamped.y >= 0 && clamped.x + clamped.width <= 800 && clamped.y + clamped.height <= 600);',
          '',
          '  // 9. Tiny work area clamps cleanly without underflow.',
          '  const LocalIndicatorRect tiny_work{0, 0, 240, 60};',
          '  const auto tiny_clamped = LocalIndicatorClampOrigin(tiny_work, 368, 148, -20, -10);',
          '  assert(tiny_clamped.x == 0 && tiny_clamped.y == 0 && tiny_clamped.width == 240 && tiny_clamped.height == 60);',
          '',
          '  // 10. Gesture tracker: coalesced >=5px release without MoveLeft is drag; sticky past threshold; Cancel drops release.',
          '  LocalIndicatorGestureTracker g{};',
          '  assert(g.EndLeft(100, 100) == LocalIndicatorGestureTracker::LeftReleaseOutcome::kIgnore);',
          '  g.BeginLeft(100, 100, 900, 600);',
          '  assert(g.EndLeft(104, 100) == LocalIndicatorGestureTracker::LeftReleaseOutcome::kClick);',
          '  g.BeginLeft(100, 100, 900, 600);',
          '  assert(g.EndLeft(105, 100) == LocalIndicatorGestureTracker::LeftReleaseOutcome::kDrag);',
          '  g.BeginLeft(100, 100, 900, 600);',
          '  assert(!g.MoveLeft(103, 102));',
          '  assert(g.MoveLeft(106, 100));',
          '  assert(g.EndLeft(100, 100) == LocalIndicatorGestureTracker::LeftReleaseOutcome::kDrag);',
          '  g.BeginLeft(100, 100, 900, 600);',
          '  assert(g.MoveLeft(120, 100));',
          '  assert(g.Cancel());',
          '  assert(g.EndLeft(100, 100) == LocalIndicatorGestureTracker::LeftReleaseOutcome::kIgnore);',
          '  assert(!g.EndRightAsClick(100, 100));',
          '  g.BeginRight(200, 200);',
          '  assert(!g.EndRightAsClick(206, 200));',
          '  g.BeginRight(200, 200);',
          '  assert(g.EndRightAsClick(202, 201));',
          '',
          '  // 11. Persisted state serialization, strict validation, and work-area-clamped restore.',
          '  const LocalIndicatorEdge edges[] = {LocalIndicatorEdge::kRight, LocalIndicatorEdge::kLeft, LocalIndicatorEdge::kTop, LocalIndicatorEdge::kBottom};',
          '  for (const auto edge : edges) {',
          '    LocalIndicatorPersistedState src{};',
          '    src.has_custom_position = true;',
          '    src.edge = edge;',
          '    src.anchor_x = -120;',
          '    src.anchor_y = 440;',
          '    src.anchor_width = 76;',
          '    src.anchor_height = 38;',
          '    src.tucked = (edge == LocalIndicatorEdge::kLeft || edge == LocalIndicatorEdge::kTop);',
          '    const std::string encoded = LocalIndicatorSerializeState(src);',
          '    LocalIndicatorPersistedState decoded{};',
          '    assert(LocalIndicatorParseState(encoded, &decoded));',
          '    assert(decoded.version == 1 && decoded.has_custom_position && decoded.edge == edge);',
          '    assert(decoded.anchor_x == -120 && decoded.anchor_y == 440);',
          '    assert(decoded.anchor_width == 76 && decoded.anchor_height == 38);',
          '    assert(decoded.tucked == src.tucked);',
          '  }',
          '  // Default-corner tuck (has_custom_position == false, tucked == true) round-trips cleanly.',
          '  {',
          '    LocalIndicatorPersistedState def_tuck{};',
          '    def_tuck.has_custom_position = false;',
          '    def_tuck.edge = LocalIndicatorEdge::kRight;',
          '    def_tuck.tucked = true;',
          '    LocalIndicatorPersistedState parsed{};',
          '    assert(LocalIndicatorParseState(LocalIndicatorSerializeState(def_tuck), &parsed));',
          '    assert(!parsed.has_custom_position && parsed.tucked && parsed.edge == LocalIndicatorEdge::kRight);',
          '    LocalIndicatorAnchorState restored_anchor{};',
          '    bool restored_tucked = false;',
          '    LocalIndicatorApplyPersistedState(parsed, {0, 0, 800, 600}, &restored_anchor, &restored_tucked);',
          '    assert(!restored_anchor.has_custom_position && restored_tucked);',
          '    const auto rect = LocalIndicatorAnchorGeometry({0, 0, 800, 600}, 10, 40, LocalIndicatorDisplayMode::kTucked, 14, restored_anchor);',
          '    assert(rect.x == 790 && rect.width == 10 && rect.height == 40);',
          '  }',
          '  // Malformed, corrupt, unknown edge, bad version, and trailing numeric garbage fail closed.',
          '  {',
          '    LocalIndicatorPersistedState bad{};',
          '    assert(!LocalIndicatorParseState("", &bad));',
          '    assert(!LocalIndicatorParseState("garbage-without-equals\\n", &bad));',
          '    assert(!LocalIndicatorParseState("version=2\\nhas_custom_position=1\\nedge=right\\nanchor_x=0\\nanchor_y=0\\ntucked=0\\n", &bad));',
          '    assert(!LocalIndicatorParseState("version=1\\nhas_custom_position=1\\nedge=center\\nanchor_x=0\\nanchor_y=0\\ntucked=0\\n", &bad));',
          '    assert(!LocalIndicatorParseState("version=1\\nhas_custom_position=1\\nedge=right\\nanchor_x=12px\\nanchor_y=0\\ntucked=0\\n", &bad));',
          '    assert(!LocalIndicatorParseState("version=1\\nhas_custom_position=1\\nedge=right\\nanchor_x=0\\nanchor_y=0\\nanchor_width=0\\ntucked=0\\n", &bad));',
          '    assert(!LocalIndicatorParseState("version=1\\nhas_custom_position=maybe\\nedge=right\\nanchor_x=0\\nanchor_y=0\\nanchor_width=54\\nanchor_height=38\\ntucked=0\\n", &bad));',
          '    assert(!LocalIndicatorParseState("version=1\\nhas_custom_position=1\\nedge=right\\nanchor_x=0\\nanchor_y=0\\nanchor_width=54\\nanchor_height=38\\n", &bad));',
          '    // Missing anchor_width only or anchor_height only must fail closed and reset tucked/custom.',
          '    bad.has_custom_position = true; bad.tucked = true;',
          '    assert(!LocalIndicatorParseState("version=1\\nhas_custom_position=1\\nedge=right\\nanchor_x=10\\nanchor_y=20\\nanchor_height=38\\ntucked=1\\n", &bad));',
          '    assert(!bad.has_custom_position && !bad.tucked);',
          '    bad.has_custom_position = true; bad.tucked = true;',
          '    assert(!LocalIndicatorParseState("version=1\\nhas_custom_position=1\\nedge=right\\nanchor_x=10\\nanchor_y=20\\nanchor_width=54\\ntucked=1\\n", &bad));',
          '    assert(!bad.has_custom_position && !bad.tucked);',
          '    bad.has_custom_position = true; bad.tucked = true;',
          '    assert(!LocalIndicatorParseState("version=1\\nhas_custom_position=1\\nedge=right\\nanchor_x=10\\nanchor_y=20\\ntucked=1\\n", &bad));',
          '    assert(!bad.has_custom_position && !bad.tucked);',
          '    // Duplicate keys and unknown keys fail closed.',
          '    assert(!LocalIndicatorParseState("version=1\\nhas_custom_position=1\\nedge=right\\nanchor_x=0\\nanchor_y=0\\nanchor_width=54\\nanchor_height=38\\ntucked=0\\ntucked=1\\n", &bad));',
          '    assert(!LocalIndicatorParseState("version=1\\nhas_custom_position=1\\nedge=right\\nanchor_x=0\\nanchor_y=0\\nanchor_width=54\\nanchor_height=38\\ntucked=0\\nextra=1\\n", &bad));',
          '    assert(!bad.has_custom_position && !bad.tucked);',
          '  }',
          '  // INT_MIN and INT_MAX extreme coordinates never overflow signed arithmetic in center/clamping/geometry.',
          '  {',
          '    LocalIndicatorAnchorState max_anchor{true, LocalIndicatorEdge::kRight, INT_MAX, INT_MAX, 76, 38};',
          '    const auto max_center = LocalIndicatorAnchorCenter(max_anchor);',
          '    assert(max_center.x == INT_MAX && max_center.y == INT_MAX);',
          '    const auto max_geom = LocalIndicatorAnchorGeometry({0, 0, 800, 600}, 76, 38, LocalIndicatorDisplayMode::kCompact, 14, max_anchor);',
          '    assert(max_geom.x == 800 - 76 && max_geom.y == 600 - 38);',
          '    LocalIndicatorAnchorState min_anchor{true, LocalIndicatorEdge::kLeft, INT_MIN, INT_MIN, 76, 38};',
          '    const auto min_center = LocalIndicatorAnchorCenter(min_anchor);',
          '    assert(min_center.x == INT_MIN + 38 && min_center.y == INT_MIN + 19);',
          '    const auto min_geom = LocalIndicatorAnchorGeometry({10, 20, 800, 600}, 76, 38, LocalIndicatorDisplayMode::kCompact, 14, min_anchor);',
          '    assert(min_geom.x == 10 && min_geom.y == 20);',
          '  }',
          '  // Off-screen persisted anchor clamps cleanly inside shrunk active work area.',
          '  {',
          '    LocalIndicatorPersistedState offscreen{};',
          '    offscreen.has_custom_position = true;',
          '    offscreen.edge = LocalIndicatorEdge::kRight;',
          '    offscreen.anchor_x = 3400;',
          '    offscreen.anchor_y = 2000;',
          '    offscreen.anchor_width = 76;',
          '    offscreen.anchor_height = 38;',
          '    offscreen.tucked = true;',
          '    LocalIndicatorAnchorState clamped_anchor{};',
          '    bool clamped_tucked = false;',
          '    const LocalIndicatorRect small{0, 24, 800, 600};',
          '    LocalIndicatorApplyPersistedState(offscreen, small, &clamped_anchor, &clamped_tucked);',
          '    assert(clamped_tucked && clamped_anchor.has_custom_position);',
          '    assert(clamped_anchor.anchor_x >= 0 && clamped_anchor.anchor_x + 76 <= 800);',
          '    assert(clamped_anchor.anchor_y >= 24 && clamped_anchor.anchor_y + 38 <= 624);',
          '    const auto sliver = LocalIndicatorAnchorGeometry(small, 10, 40, LocalIndicatorDisplayMode::kTucked, 14, clamped_anchor);',
          '    assert(sliver.x == 790 && sliver.y >= 24 && sliver.y + 40 <= 624);',
          '  }',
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
          '#include <climits>',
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
          '#include <climits>',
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

  it.skipIf(spawnSync('which', ['x86_64-w64-mingw32-g++'], { encoding: 'utf8' }).status !== 0)(
    'compiles Windows LocalIndicator under x86_64-w64-mingw32-g++ -std=c++20 -Wall -Wextra -Werror',
    async () => {
      const rootDir = resolve(__dirname, '..', '..');
      const dir = mkdtempSync(resolve(tmpdir(), 'imcodes-win-indicator-'));
      try {
        const incRoot = resolve(dir, 'third_party', 'imcodes_remote_desktop');
        mkdirSync(incRoot, { recursive: true });
        symlinkSync(resolve(rootDir, 'native', 'remote-desktop-common'), resolve(incRoot, 'common'));
        const winDir = resolve(rootDir, 'native', 'windows-remote-desktop');
        for (const name of readdirSync(winDir)) {
          if (name.endsWith('.h')) {
            symlinkSync(resolve(winDir, name), resolve(incRoot, name));
          }
        }
        const objPath = resolve(dir, 'local_indicator.o');
        const compile = await runNative(
          'x86_64-w64-mingw32-g++',
          [
            '-std=c++20',
            '-Wall',
            '-Wextra',
            '-Werror',
            '-DUNICODE',
            '-D_UNICODE',
            `-I${dir}`,
            '-c',
            resolve(winDir, 'local_indicator.cc'),
            '-o',
            objPath,
          ],
          { encoding: 'utf8' },
        );
        expect(compile.status, `${compile.stdout}\n${compile.stderr}`).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    NATIVE_COMPILE_TEST_TIMEOUT_MS,
  );

  it('compiles and validates 7-locale local_indicator_i18n.h formatting and locale tag parsing', async () => {
    const compiler = process.platform === 'darwin' ? 'clang++' : 'g++';
    const dir = mkdtempSync(resolve(tmpdir(), 'imcodes-indicator-i18n-'));
    try {
      const cppPath = resolve(dir, 'i18n_test.cc');
      const binPath = resolve(dir, 'i18n_test');
      const headerPath = resolve(__dirname, '..', '..', 'native', 'remote-desktop-common', 'local_indicator_i18n.h');
      writeFileSync(
        cppPath,
        [
          '#include <cassert>',
          '#include <string>',
          `#include "${headerPath}"`,
          'using namespace imcodes::remote_desktop::common;',
          'int main() {',
          '  assert(ParseLocalIndicatorLocale("zh-CN") == LocalIndicatorLocale::kZhCn);',
          '  assert(ParseLocalIndicatorLocale("zh_CN.UTF-8") == LocalIndicatorLocale::kZhCn);',
          '  assert(ParseLocalIndicatorLocale("zh-Hans") == LocalIndicatorLocale::kZhCn);',
          '  assert(ParseLocalIndicatorLocale("zh-Hans-CN") == LocalIndicatorLocale::kZhCn);',
          '  assert(ParseLocalIndicatorLocale("zh-SG") == LocalIndicatorLocale::kZhCn);',
          '  assert(ParseLocalIndicatorLocale("zh") == LocalIndicatorLocale::kZhCn);',
          '  assert(ParseLocalIndicatorLocale("ZH-cn") == LocalIndicatorLocale::kZhCn);',
          '  assert(ParseLocalIndicatorLocale("zh-TW") == LocalIndicatorLocale::kZhTw);',
          '  assert(ParseLocalIndicatorLocale("zh_TW.UTF-8") == LocalIndicatorLocale::kZhTw);',
          '  assert(ParseLocalIndicatorLocale("zh-Hant") == LocalIndicatorLocale::kZhTw);',
          '  assert(ParseLocalIndicatorLocale("zh-Hant-HK") == LocalIndicatorLocale::kZhTw);',
          '  assert(ParseLocalIndicatorLocale("zh-HK") == LocalIndicatorLocale::kZhTw);',
          '  assert(ParseLocalIndicatorLocale("zh-MO") == LocalIndicatorLocale::kZhTw);',
          '  assert(ParseLocalIndicatorLocale("es-419") == LocalIndicatorLocale::kEs);',
          '  assert(ParseLocalIndicatorLocale("es_MX.UTF-8") == LocalIndicatorLocale::kEs);',
          '  assert(ParseLocalIndicatorLocale("ru-RU") == LocalIndicatorLocale::kRu);',
          '  assert(ParseLocalIndicatorLocale("ja-JP") == LocalIndicatorLocale::kJa);',
          '  assert(ParseLocalIndicatorLocale("ko-KR") == LocalIndicatorLocale::kKo);',
          '  assert(ParseLocalIndicatorLocale("en-US") == LocalIndicatorLocale::kEn);',
          '  assert(ParseLocalIndicatorLocale("") == LocalIndicatorLocale::kEn);',
          '  assert(ParseLocalIndicatorLocale("  ") == LocalIndicatorLocale::kEn);',
          '  assert(ParseLocalIndicatorLocale("C.UTF-8") == LocalIndicatorLocale::kEn);',
          '  assert(ParseLocalIndicatorLocale("est") == LocalIndicatorLocale::kEn);',
          '  assert(ParseLocalIndicatorLocale("fr-FR") == LocalIndicatorLocale::kEn);',
          '',
          '  for (int i = 0; i < 7; ++i) {',
          '    const auto loc = static_cast<LocalIndicatorLocale>(i);',
          '    const auto& s = GetLocalIndicatorStrings(loc);',
          '    assert(std::string(s.surface_name).size() > 0);',
          '    assert(std::string(s.access_paused).size() > 0);',
          '    assert(std::string(s.viewing).size() > 0);',
          '    assert(std::string(s.controlling).size() > 0);',
          '    assert(std::string(s.stop_all).size() > 0);',
          '    assert(std::string(s.confirm_stop_all).size() > 0);',
          '    assert(std::string(s.stopping).size() > 0);',
          '    assert(std::string(s.tooltip_active).size() > 0);',
          '    assert(std::string(s.accessibility_active).size() > 0);',
          '    const std::string heading = FormatLocalIndicatorHeading(loc);',
          '    assert(heading.find(kAiDeskProductName) == 0);',
          '    assert(heading.find(s.surface_name) != std::string::npos);',
          '    const std::string active = FormatLocalIndicatorDetail(loc, false, 2, 1);',
          '    assert(active.find("2 ") == 0);',
          '    assert(active.find(s.viewing) != std::string::npos);',
          '    assert(active.find("1 ") != std::string::npos);',
          '    assert(active.find(s.controlling) != std::string::npos);',
          '    assert(FormatLocalIndicatorDetail(loc, true, 2, 1) == s.access_paused);',
          '    assert(FormatLocalIndicatorStopLabel(loc, false, false) == s.stop_all);',
          '    assert(FormatLocalIndicatorStopLabel(loc, false, true) == s.confirm_stop_all);',
          '    assert(FormatLocalIndicatorStopLabel(loc, true, false) == s.stopping);',
          '    assert(FormatLocalIndicatorStopLabel(loc, true, true) == s.stopping);',
          '    assert(FormatLocalIndicatorTooltip(loc, false, 0, 0) == s.tooltip_active);',
          '    assert(FormatLocalIndicatorTooltip(loc, false, 2, 1).find(s.tooltip_active) == 0);',
          '    assert(FormatLocalIndicatorTooltip(loc, false, 2, 1).find(s.viewing) != std::string::npos);',
          '    assert(FormatLocalIndicatorTooltip(loc, true, 2, 1).find(s.access_paused) != std::string::npos);',
          '    assert(FormatLocalIndicatorAccessibilityLabel(loc, false, 0, 0) == s.accessibility_active);',
          '    assert(FormatLocalIndicatorAccessibilityLabel(loc, false, 2, 1).find(s.accessibility_active) == 0);',
          '    assert(FormatLocalIndicatorAccessibilityLabel(loc, true, 2, 1).find(s.access_paused) != std::string::npos);',
          '    assert(FormatLocalIndicatorViewerCountLabel(loc, 3) == std::string(s.viewing) + ": 3");',
          '    assert(FormatLocalIndicatorControllerCountLabel(loc, 1) == std::string(s.controlling) + ": 1");',
          '  }',
          '  assert(FormatLocalIndicatorHeading(LocalIndicatorLocale::kEn) == "aiDesk.to by IM.codes  \\xC2\\xB7  Remote Desktop");',
          '  assert(FormatLocalIndicatorDetail(LocalIndicatorLocale::kEn, false, 2, 1) == "2 VIEWING  \\xC2\\xB7  1 CONTROLLING");',
          '  assert(FormatLocalIndicatorTooltip(LocalIndicatorLocale::kEn, false, 0, 0) == "aiDesk.to remote desktop is active");',
          '  assert(FormatLocalIndicatorDetail(LocalIndicatorLocale::kZhCn, false, 3, 2).find("\\xE6\\x9F\\xA5\\xE7\\x9C\\x8B") != std::string::npos);',
          '  assert(FormatLocalIndicatorTooltip(LocalIndicatorLocale::kZhCn, false, 1, 0).find("\\xE8\\xBF\\x9C\\xE7\\xA8\\x8B\\xE6\\xA1\\x8C\\xE9\\x9D\\xA2") != std::string::npos);',
          '  assert(FormatLocalIndicatorAccessibilityLabel(LocalIndicatorLocale::kJa, true, 1, 0).find("\\xE4\\xB8\\x80\\xE6\\x99\\x82\\xE5\\x81\\x9C\\xE6\\xAD\\xA2\\xE4\\xB8\\xAD") != std::string::npos);',
          '  assert(FormatLocalIndicatorViewerCountLabel(LocalIndicatorLocale::kKo, 4).find(": 4") != std::string::npos);',
          '  return 0;',
          '}',
        ].join('\n'),
      );
      const compile = await runNative(
        compiler,
        ['-std=c++20', '-Wall', '-Wextra', '-Werror', cppPath, '-o', binPath],
        { encoding: 'utf8' },
      );
      expect(compile.status, `${compile.stdout}\n${compile.stderr}`).toBe(0);
      const run = await runNative(binPath, [], { encoding: 'utf8' });
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const winSource = await readSourceAsync('native/windows-remote-desktop/local_indicator.cc');
    expect(winSource).toContain('class ScopedHandle');
    expect(winSource).toContain('class ScopedImpersonation');
    expect(winSource).toContain('if (RevertToSelf() == FALSE)');
    expect(winSource).toContain('TerminateProcess(GetCurrentProcess(), 17);');
    expect(winSource).toContain('WTSQueryUserToken(');
    expect(winSource).toContain('ImpersonateLoggedOnUser(');
    expect(winSource.match(/RevertToSelf\(\)/g)).toHaveLength(1);
    expect(winSource).toContain('GetUserPreferredUILanguages(');
    expect(winSource).toContain('GetSystemDefaultUILanguage()');
    expect(winSource).toContain('case WM_SETTINGCHANGE:');
    expect(winSource).toContain('WTS_SESSION_UNLOCK');
    expect(winSource).toContain('Microsoft YaHei UI');
    expect(winSource).toContain('Microsoft JhengHei UI');
    expect(winSource).toContain('Yu Gothic UI');
    expect(winSource).toContain('Malgun Gothic');
  }, NATIVE_COMPILE_TEST_TIMEOUT_MS);

  it('propagates local_access_state paused and resumed through macOS worker IPC parsing to disclosure launch args', async () => {
    const compiler = process.platform === 'darwin' ? 'clang++' : 'g++';
    const rootDir = resolve(__dirname, '..', '..');
    const dir = mkdtempSync(resolve(tmpdir(), 'imcodes-mac-paused-ipc-'));
    try {
      const cppPath = resolve(dir, 'paused_ipc_test.cc');
      const binPath = resolve(dir, 'paused_ipc_test');
      const ipcHeader = resolve(rootDir, 'native', 'macos-remote-desktop', 'macos_worker_ipc_client.h');
      const ipcSource = resolve(rootDir, 'native', 'macos-remote-desktop', 'macos_worker_ipc_client.cc');
      const ctrlHeader = resolve(rootDir, 'native', 'macos-remote-desktop', 'macos_disclosure_control.h');
      const ctrlSource = resolve(rootDir, 'native', 'macos-remote-desktop', 'macos_disclosure_control.cc');
      const mgmtHeader = resolve(rootDir, 'native', 'remote-desktop-common', 'local_management_types.h');
      writeFileSync(
        cppPath,
        [
          '#include <cassert>',
          '#include <string>',
          '#include <vector>',
          `#include "${mgmtHeader}"`,
          `#include "${ipcHeader}"`,
          `#include "${ctrlHeader}"`,
          'namespace common = imcodes::remote_desktop::common;',
          'namespace macos = imcodes::remote_desktop::macos;',
          'int main() {',
          '  // 1. Parse paused=true envelope (type first) -> --access-paused emitted.',
          '  macos::HostCommandFrame host_frame;',
          '  const std::string pause_envelope =',
          '      "{\\"type\\":\\"remote_desktop.macos_ipc.host_command\\",\\"ipcVersion\\":1,\\"workerGeneration\\":7,\\"command\\":{\\"type\\":\\"local_access_state\\",\\"paused\\":true}}";',
          '  assert(macos::ParseHostCommandFrame(pause_envelope, 7, &host_frame) == macos::HostFrameOutcome::kAccepted);',
          '  bool paused = false;',
          '  assert(macos::ParseLocalAccessStateCommand(host_frame.command_json, common::kLocalAccessStateType, &paused));',
          '  assert(paused);',
          '  macos::DisclosureLaunchTracker tracker;',
          '  tracker.running = true;',
          '  tracker.current = macos::DisclosureLaunchSpec{7, 2, 1, false};',
          '  assert(tracker.IsUpToDate(7, 2, 1, false, true));',
          '  assert(!tracker.IsUpToDate(7, 2, 1, paused, true));',
          '  const auto paused_args = macos::BuildDisclosureLaunchArgs("/tmp/disc", macos::DisclosureLaunchSpec{7, 2, 1, paused});',
          '  assert((paused_args == std::vector<std::string>{"/tmp/disc", "--generation", "7", "--viewers", "2", "--controllers", "1", "--access-paused"}));',
          '',
          '  // 2. Parse paused=false envelope (serde_json alphabetical key order) -> --access-paused omitted.',
          '  const std::string resume_envelope =',
          '      "{\\"type\\":\\"remote_desktop.macos_ipc.host_command\\",\\"ipcVersion\\":1,\\"workerGeneration\\":7,\\"command\\":{\\"paused\\":false,\\"type\\":\\"local_access_state\\"}}";',
          '  assert(macos::ParseHostCommandFrame(resume_envelope, 7, &host_frame) == macos::HostFrameOutcome::kAccepted);',
          '  assert(macos::ParseLocalAccessStateCommand(host_frame.command_json, common::kLocalAccessStateType, &paused));',
          '  assert(!paused);',
          '  tracker.current = macos::DisclosureLaunchSpec{7, 2, 1, true};',
          '  assert(!tracker.IsUpToDate(7, 2, 1, paused, true));',
          '  const auto resumed_args = macos::BuildDisclosureLaunchArgs("/tmp/disc", macos::DisclosureLaunchSpec{7, 2, 1, paused});',
          '  assert((resumed_args == std::vector<std::string>{"/tmp/disc", "--generation", "7", "--viewers", "2", "--controllers", "1"}));',
          '',
          '  // 3. Reject malformed local_access_state commands.',
          '  assert(!macos::ParseLocalAccessStateCommand("{\\"type\\":\\"local_access_state\\",\\"paused\\":\\"true\\"}", common::kLocalAccessStateType, &paused));',
          '  assert(!macos::ParseLocalAccessStateCommand("{\\"type\\":\\"local_access_state\\"}", common::kLocalAccessStateType, &paused));',
          '  assert(!macos::ParseLocalAccessStateCommand("{\\"type\\":\\"local_access_state\\",\\"paused\\":true,}", common::kLocalAccessStateType, &paused));',
          '  assert(!macos::ParseLocalAccessStateCommand("{\\"type\\":\\"local_access_state\\",\\"paused\\":true,\\"extra\\":1}", common::kLocalAccessStateType, &paused));',
          '  return 0;',
          '}',
        ].join('\n'),
      );
      const compile = await runNative(
        compiler,
        ['-std=c++20', '-Wall', '-Wextra', '-Werror', cppPath, ipcSource, ctrlSource, '-o', binPath],
        { encoding: 'utf8' },
      );
      expect(compile.status, `${compile.stdout}\n${compile.stderr}`).toBe(0);
      const run = await runNative(binPath, [], { encoding: 'utf8' });
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const macWorker = await readSourceAsync('native/macos-remote-desktop/macos_remote_desktop_worker_main.mm');
    expect(macWorker).toContain('ParseLocalAccessStateCommand(');
    expect(macWorker).toContain('kLocalAccessStateType');
    expect(macWorker).toContain('roster->SetAccessPaused(access_paused)');
    expect(macWorker).toContain('BuildDisclosureLaunchArgs(');
    expect(macWorker).toContain('DisclosureLaunchTracker');
  }, NATIVE_COMPILE_TEST_TIMEOUT_MS);
});
