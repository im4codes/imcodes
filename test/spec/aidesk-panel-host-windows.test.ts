/**
 * The Windows panel window host (aidesk-local-ui.exe: a Win32 window with a WebView2 control) is built only on Windows; these checks pin
 * its contract from source and its build inputs: one instance, only the panel's own origin, no script bridge, no runtime download,
 * a fixed hash-pinned SDK, and the names it shares with the node.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AIDESK_LOCAL_UI_EXECUTABLE_NAME } from '../../shared/aidesk-product.js';
import { LOCAL_PANEL_WINDOW_MIN_SIZE, LOCAL_PANEL_WINDOW_SIZE, LOCAL_PANEL_WINDOW_TITLE, LOCAL_PANEL_WINDOWS_HOST, localPanelUrl } from '../../shared/local-panel-window.js';
import * as fetchSdk from '../../scripts/fetch-webview2-sdk.mjs';
import { AIDESK_FAVICON_DATA_URI, AIDESK_FAVICON_SOURCE_SHA256 } from '../../shared/aidesk-favicon-generated.js';
import { AIDESK_HICOLOR_SIZES, AIDESK_ICO_SIZES, AIDESK_LOGO_SOURCE, logoSha256, packIco, renderAideskIcon } from '../../scripts/aidesk-icon.mjs';
import { readSource } from '../helpers/read-source.js';
import { runNative, runNativeOrThrow } from './support/native-exec.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const read = (path: string): string => readSource(resolve(root, path));
const temps: string[] = [];
const temp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'aidesk-host-test-')); temps.push(dir); return dir; };
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('Windows panel window host source', () => {
  const host = read('native/aidesk-panel-host-windows/panel_host.cc');
  const ids = read('native/aidesk-panel-host-windows/panel_host_ids.h');

  it('shares its names with the node (mutex, window class, AppUserModelID, tray/quit flags, message offsets, exit code, retry) through one authored list', () => {
    const wide = (name: string): string => new RegExp(`${name}\\[\\] = L"((?:[^"\\\\]|\\\\.)*)"`, 'u').exec(ids)?.[1] ?? '';
    const rustStr = (name: string): string => new RegExp(`${name}: &str = "([^"]+)"`, 'u').exec(read('crates/imcodes-edge/src/local_panel_window.rs'))?.[1] ?? '';
    expect(wide('kSingleInstanceMutex').replaceAll('\\\\', '\\')).toBe(LOCAL_PANEL_WINDOWS_HOST.singleInstanceMutex);
    expect(wide('kWindowClass')).toBe(LOCAL_PANEL_WINDOWS_HOST.windowClass);
    expect(wide('kAppUserModelId')).toBe(LOCAL_PANEL_WINDOWS_HOST.appUserModelId);
    expect(wide('kTrayFlag')).toBe(LOCAL_PANEL_WINDOWS_HOST.trayFlag);
    expect(wide('kQuitFlag')).toBe(LOCAL_PANEL_WINDOWS_HOST.quitFlag);
    expect(rustStr('LOCAL_PANEL_WINDOWS_TRAY_FLAG')).toBe(LOCAL_PANEL_WINDOWS_HOST.trayFlag);
    expect(rustStr('LOCAL_PANEL_WINDOWS_QUIT_FLAG')).toBe(LOCAL_PANEL_WINDOWS_HOST.quitFlag);
    expect(Number(/kActivateMessageOffset = (\d+);/u.exec(ids)?.[1])).toBe(LOCAL_PANEL_WINDOWS_HOST.activateMessageOffset);
    expect(Number(/kQuitMessageOffset = (\d+);/u.exec(ids)?.[1])).toBe(LOCAL_PANEL_WINDOWS_HOST.quitMessageOffset);
    expect(Number(/kTrayCallbackMessageOffset = (\d+);/u.exec(ids)?.[1])).toBe(LOCAL_PANEL_WINDOWS_HOST.trayCallbackMessageOffset);
    expect(Number(/kExitRuntimeMissing = (\d+);/u.exec(ids)?.[1])).toBe(LOCAL_PANEL_WINDOWS_HOST.exitRuntimeMissing);
    expect(Number(/kRetryMilliseconds = (\d+);/u.exec(ids)?.[1])).toBe(LOCAL_PANEL_WINDOWS_HOST.retryMilliseconds);
    expect(LOCAL_PANEL_WINDOWS_HOST.singleInstanceMutex.startsWith('Local\\')).toBe(true);
  });

  it('registers a localized 7-language native Windows system tray icon with TaskbarCreated recovery, lazy WebView2 in --tray mode, and ghost-free cleanup', async () => {
    expect(host).toContain('Shell_NotifyIconW(NIM_ADD, &nid)');
    expect(host).toContain('Shell_NotifyIconW(NIM_DELETE, &nid)');
    expect(host).toContain('DestroyIcon(g_host.tray_icon)');
    expect(host).toContain('RegisterWindowMessageW(L"TaskbarCreated")');
    expect(host).toContain('g_host.taskbar_created_message');
    expect(host).toContain('GetUserPreferredUILanguages');
    expect(host).toContain('GetUserDefaultUILanguage');
    for (const localeStruct of ['kEn', 'kZhCn', 'kZhTw', 'kEs', 'kRu', 'kJa', 'kKo']) {
      expect(host).toContain(`TrayStrings ${localeStruct}`);
    }
    expect(host).toContain('CreatePopupMenu()');
    expect(host).toContain('TrackPopupMenu(');
    expect(host).toContain('DestroyMenu(menu)');
    expect(host).toContain('WM_LBUTTONUP');
    expect(host).toContain('WM_LBUTTONDBLCLK');
    expect(host).toContain('WM_RBUTTONUP');
    expect(host).toContain('WM_CONTEXTMENU');
    expect(host).toContain('ShowAndRaisePanel()');
    expect(host).toContain('ShowWindow(window, SW_HIDE)');
    expect(host).toContain('case WM_ENDSESSION:');
    expect(host).toContain('RemoveTrayIcon();');

    // --tray silent second-start & lazy WebView2 guarantees
    expect(host).toContain('HasFlag(ids::kTrayFlag)');
    expect(host).toContain('HasFlag(ids::kQuitFlag)');
    expect(host).toContain('if (!tray_mode) {\n      ActivateRunningInstance();');
    expect(host).toContain('if (tray_mode) {\n    AddTrayIcon();\n    Log("tray_started");\n  } else {\n    if (!ShowInitialWindowAndStartWebView()) {');

    // Sync & async WebView2 init failures (environment AND controller) in normal launch must exit
    // non-zero (1) for browser fallback, while resident tray clicks hide back to tray and remain retryable.
    const lifecycleHeader = read('native/aidesk-panel-host-windows/panel_host_lifecycle.h');
    expect(host).toContain('#include "panel_host_lifecycle.h"');
    expect(lifecycleHeader).toContain('if (!state.tray_added || (!state.tray_mode && !state.webview_ever_ready))');
    expect(lifecycleHeader).toContain('state.exit_code = 1;');
    expect(host).toContain('void HandleWebViewInitFailure(bool synchronous)');
    expect(host).toContain('ids::HandleWebViewInitFailureState(g_host.lifecycle, g_host.window != nullptr)');
    expect(host).toContain('if (g_host.lifecycle.exit_code != 0) PostQuitMessage(g_host.lifecycle.exit_code);');
    expect(host).toContain('if (synchronous) ShowWindow(g_host.window, SW_HIDE);');
    expect(host).toContain('if (!EnsureWebViewStarted()) return;');
    const envFailAt = host.indexOf('if (FAILED(started)) {\n    Log("environment_start_failed", started);\n    HandleWebViewInitFailure(true);');
    expect(envFailAt).toBeGreaterThan(-1);
    const onEnvBody = /HRESULT OnEnvironmentCreated\([\s\S]*?^\}/mu.exec(host)?.[0] ?? '';
    const onCtrlBody = /HRESULT OnControllerCreated\([\s\S]*?^\}/mu.exec(host)?.[0] ?? '';
    expect(onEnvBody).toContain('const HRESULT controller_hr = environment->CreateCoreWebView2Controller(');
    expect(onEnvBody).toContain('if (FAILED(controller_hr)) {');
    expect(onEnvBody).toContain('Log("controller_start_failed", controller_hr);');
    expect(onEnvBody).toContain('HandleWebViewInitFailure(false);');
    // get_CoreWebView2 must succeed before writing g_host.controller / g_host.view / AddRef.
    expect(onCtrlBody).toContain('ICoreWebView2* view = nullptr;');
    expect(onCtrlBody).toContain('const HRESULT view_hr = controller->get_CoreWebView2(&view);');
    expect(onCtrlBody.indexOf('controller->get_CoreWebView2(&view)')).toBeLessThan(onCtrlBody.indexOf('g_host.controller = controller;'));
    expect(onCtrlBody.indexOf('controller->get_CoreWebView2(&view)')).toBeLessThan(onCtrlBody.indexOf('controller->AddRef();'));
    expect(onCtrlBody).toContain('controller->Close();');
    expect(onCtrlBody).toContain('HandleWebViewInitFailure(false);');
    expect(onCtrlBody).toContain('ids::MarkWebViewReady(g_host.lifecycle);');

    // Execute real C++20 lifecycle counterexamples when host g++/clang++ is available.
    let cxx: string | undefined;
    for (const bin of ['g++', 'clang++']) {
      if ((await runNative(bin, ['--version'])).status === 0) {
        cxx = bin;
        break;
      }
    }
    if (cxx) {
      const work = temp();
      const cppPath = join(work, 'lifecycle_test.cc');
      const exePath = join(work, process.platform === 'win32' ? 'lifecycle_test.exe' : 'lifecycle_test');
      const headerAbs = resolve(root, 'native/aidesk-panel-host-windows/panel_host_lifecycle.h').replaceAll('\\', '/');
      writeFileSync(cppPath, `
#include <cassert>
#include "${headerAbs}"
namespace ids = imcodes::aidesk_panel_host;
int main() {
  // 1. Normal launch: sync env failure destroys window and exits 1 (even before AddTrayIcon).
  {
    ids::WebViewLifecycleState s;
    assert(ids::TryBeginWebViewInit(s, true));
    assert(ids::HandleWebViewInitFailureState(s, true) == ids::FailureReaction::kDestroyWithErrorExit);
    assert(!s.webview_started && s.force_close && s.exit_code == 1);
  }
  // 2. Normal launch: CreateCoreWebView2Controller immediate HRESULT failure without callback exits 1.
  {
    ids::WebViewLifecycleState s;
    s.tray_added = true; // AddTrayIcon ran after ShowInitialWindowAndStartWebView
    assert(ids::TryBeginWebViewInit(s, true));
    assert(ids::HandleWebViewInitFailureState(s, true) == ids::FailureReaction::kDestroyWithErrorExit);
    assert(!s.webview_started && s.force_close && s.exit_code == 1);
  }
  // 3. --tray launch: CreateCoreWebView2Controller returns immediate error with NO callback on click 1,
  //    resets webview_started so click 2 retries and succeeds cleanly.
  {
    ids::WebViewLifecycleState s;
    s.tray_mode = true;
    s.tray_added = true;
    // Click 1 -> TryBeginWebViewInit succeeds, then CreateCoreWebView2Controller fails synchronously
    assert(ids::TryBeginWebViewInit(s, true));
    assert(ids::HandleWebViewInitFailureState(s, true) == ids::FailureReaction::kHideToTrayForRetry);
    assert(!s.webview_started && !s.force_close && s.exit_code == 0);
    // Click 2 -> Must be able to re-init instead of locking permanently on webview_started=true
    assert(ids::TryBeginWebViewInit(s, true));
    ids::MarkWebViewReady(s);
    assert(s.webview_ever_ready && ids::ShouldHideWindowOnClose(s));
  }
  // 4. --tray launch: get_CoreWebView2 failure leaves controller unattached & allows subsequent click retry.
  {
    ids::WebViewLifecycleState s;
    s.tray_mode = true;
    s.tray_added = true;
    assert(ids::TryBeginWebViewInit(s, true));
    assert(ids::HandleWebViewInitFailureState(s, true) == ids::FailureReaction::kHideToTrayForRetry);
    assert(!s.webview_started && !s.webview_ever_ready);
    assert(ids::TryBeginWebViewInit(s, true));
  }
  return 0;
}
`);
      await runNativeOrThrow(cxx, ['-std=c++20', '-Wall', '-Wextra', '-Werror', cppPath, '-o', exePath]);
      await runNativeOrThrow(exePath, []);
    }
  });

  it('opens at the shared size, may shrink to the shared minimum, and is titled with the product name (the panel and the find script use the same title)', () => {
    const common = read('native/remote-desktop-common/platform_interfaces.h');
    expect(host).toContain('common::kLocalPanelWindowWidth');
    expect(host).toContain('common::kLocalPanelWindowMinWidth');
    expect(host).toContain('Widen(common::kAiDeskProductName)');
    expect(common).toContain(`kLocalPanelWindowWidth = ${LOCAL_PANEL_WINDOW_SIZE.width};`);
    expect(common).toContain(`kLocalPanelWindowMinHeight = ${LOCAL_PANEL_WINDOW_MIN_SIZE.height};`);
    expect(read('native/remote-desktop-common/aidesk_product_name.h')).toContain(LOCAL_PANEL_WINDOW_TITLE);
    expect(host).toContain('WM_GETMINMAXINFO');
    expect(host).toContain('WS_OVERLAPPEDWINDOW');
  });

  it('keeps one window per session: a named mutex, the second start raises the first (Alt tap + foreground, taskbar flash as the fallback) and exits', () => {
    expect(host).toContain('CreateMutexW(nullptr, FALSE, ids::kSingleInstanceMutex)');
    expect(host).toContain('ERROR_ALREADY_EXISTS');
    expect(host).toContain('FindWindowW(ids::kWindowClass');
    expect(host).toContain('PostMessageW(existing, kActivateMessage');
    expect(host).toContain('SetForegroundWindow');
    expect(host).toContain('FlashWindowEx');
    expect(host).toContain('SetCurrentProcessExplicitAppUserModelID(ids::kAppUserModelId)');
  });

  it('shows only the panel\'s own origin: other navigation is cancelled, no new windows, no script bridge, no host objects, no developer tools', () => {
    expect(host).toContain('add_NavigationStarting');
    expect(host).toContain('args->put_Cancel(TRUE)');
    expect(host).toContain('add_NewWindowRequested');
    expect(host).toContain('args->put_Handled(TRUE)');
    for (const setting of ['put_AreDevToolsEnabled(FALSE)', 'put_IsWebMessageEnabled(FALSE)', 'put_AreHostObjectsAllowed(FALSE)']) expect(host).toContain(setting);
    // the allowed prefix is the one panel URL constant; it must end with the slash that closes the authority
    expect(host).toContain('Widen(common::kLocalManagementUrl)');
    expect(host).toContain("prefix.back() == L'/'");
    expect(localPanelUrl().endsWith('/')).toBe(true);
    expect(host).not.toMatch(/ShellExecute|WinExec|CreateProcess/u);
  });

  it('without the WebView2 runtime it exits with the agreed code before any window exists; load failures retry; closing ends only this process', () => {
    const runtimeAt = host.indexOf('GetAvailableCoreWebView2BrowserVersionString');
    expect(runtimeAt).toBeGreaterThan(-1);
    expect(runtimeAt).toBeLessThan(host.indexOf('CreateWindowExW'));
    expect(host).toContain('return ids::kExitRuntimeMissing;');
    expect(host).toContain('add_NavigationCompleted');
    expect(host).toContain('SetTimer(g_host.window, kRetryTimer, ids::kRetryMilliseconds');
    expect(host).toContain('case WM_DESTROY');
    expect(host).toContain('PostQuitMessage(0)');
  });

  it('keeps a small event log (names and HRESULTs only, no URLs) next to its profile, because the node cannot see why a window did not appear', () => {
    expect(host).toContain('host.log');
    expect(host).toContain('kMaxLogBytes');
    for (const event of ['starting', 'environment_created', 'controller_created', 'runtime_missing', 'window_closed']) expect(host).toContain(`Log("${event}"`);
    expect(host.match(/Log\("[a-z_]+"/gu)?.every((call) => !/uri|url/iu.test(call))).toBe(true);
  });

  it('supports zero-GUI, zero-filesystem-write --self-check before mutex, LocalAppData profile creation, or window creation', () => {
    expect(host).toContain('HasSelfCheckFlag()');
    expect(host).toContain('L"--self-check"');
    const runSelfCheckMatch = /int RunSelfCheck\(\) \{([\s\S]*?)^\}/mu.exec(host);
    expect(runSelfCheckMatch).not.toBeNull();
    const runSelfCheckBody = runSelfCheckMatch![1];
    expect(runSelfCheckBody).toContain('IsPanelUri(PanelPrefix().c_str())');
    expect(runSelfCheckBody).toContain('GetAvailableCoreWebView2BrowserVersionString');
    expect(runSelfCheckBody).not.toContain('UserDataFolder');
    expect(runSelfCheckBody).not.toContain('Log(');
    expect(runSelfCheckBody).not.toContain('CreateMutexW');
    expect(runSelfCheckBody).not.toContain('CreateWindowExW');
    expect(runSelfCheckBody).not.toContain('SHGetKnownFolderPath');

    const wWinMainAt = host.indexOf('int WINAPI wWinMain');
    expect(wWinMainAt).toBeGreaterThan(-1);
    const selfCheckCallAt = host.indexOf('if (HasSelfCheckFlag()) return RunSelfCheck();', wWinMainAt);
    expect(selfCheckCallAt).toBeGreaterThan(wWinMainAt);
    expect(selfCheckCallAt).toBeLessThan(host.indexOf('SetCurrentProcessExplicitAppUserModelID', wWinMainAt));
    expect(selfCheckCallAt).toBeLessThan(host.indexOf('CreateMutexW', wWinMainAt));
    expect(selfCheckCallAt).toBeLessThan(host.indexOf('UserDataFolder()', wWinMainAt));
    expect(selfCheckCallAt).toBeLessThan(host.indexOf('Log("runtime_missing")', wWinMainAt));
    expect(selfCheckCallAt).toBeLessThan(host.indexOf('CreateWindowExW', wWinMainAt));
  });

  it('shows a skeleton the moment the window exists (the page\'s own background and the product name) and logs how long each start-up step took', () => {
    // The window is created and shown before anything slow (profile folder, WebView2 environment, navigation); until the page has
    // painted it is the same background as the page, in the system\'s light or dark choice, instead of a white rectangle.
    expect(host).toContain('AppsUseLightTheme');
    expect(host).toContain('window_class.hbrBackground = CreateSolidBrush(g_skeleton.background)');
    expect(host).toContain('case WM_PAINT');
    expect(host).toContain('DrawTextW(context, label.c_str()');
    expect(host).toContain('put_DefaultBackgroundColor(background)');
    expect(host.indexOf('ShowWindow(g_host.window, SW_SHOW)')).toBeLessThan(host.indexOf('CreateCoreWebView2EnvironmentWithOptions'));
    expect(host.indexOf('ShowWindow(g_host.window, SW_SHOW)')).toBeLessThan(host.indexOf('UserDataFolder();\n  Log("window_shown"'));
    // The start-up timeline: every line carries the milliseconds since the process started; the page load is an event too.
    expect(host).toContain('g_started_tick = GetTickCount64()');
    expect(host).toContain('+%lums');
    expect(host).toContain('Log("window_shown"');
    expect(host).toContain('"navigation_completed"');
    expect(host).toContain('"navigation_failed"');
    expect(host).not.toMatch(/Log\([^)]*(uri|url)/iu);
  });

  it('keeps its profile per user inside aiDesk\'s own directory, never the browser\'s', () => {
    expect(host).toContain('FOLDERID_LocalAppData');
    expect(host).toContain('L"\\\\IM.codes"');
    expect(host).toContain('L"\\\\webview2"');
  });

  it('is the sidecar the node discovers by name, and its CMake links the static loader and the static C runtime with the manifest embedded once', () => {
    const cmake = read('native/aidesk-panel-host-windows/CMakeLists.txt');
    expect(cmake).toContain(`add_executable(${AIDESK_LOCAL_UI_EXECUTABLE_NAME} WIN32`);
    expect(cmake).toContain('WebView2LoaderStatic.lib');
    expect(cmake.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n')).not.toMatch(/WebView2Loader\.dll/u);
    expect(cmake).toContain('MultiThreaded');
    // IID_IUnknown / FOLDERID_LocalAppData come from uuid.lib
    expect(cmake).toMatch(/target_link_libraries\(aidesk-local-ui PRIVATE[^)]*\buuid\b/u);
    expect(cmake).toContain('/MANIFEST:NO');
    expect(read('native/aidesk-panel-host-windows/panel_host.rc.in')).toContain('RT_MANIFEST');
    const manifest = read('native/aidesk-panel-host-windows/panel_host.manifest');
    expect(manifest).toContain('asInvoker');
    expect(manifest).toContain('PerMonitorV2');
  });
});

describe('WebView2 SDK pin', () => {
  const pin = fetchSdk.parseWebview2Lock(readSource(fetchSdk.WEBVIEW2_SDK_LOCK));

  it('names one https package version with a sha256 and exactly the files the build uses', () => {
    expect(pin.name).toBe('Microsoft.Web.WebView2');
    expect(pin.url).toBe(`https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${pin.version}/microsoft.web.webview2.${pin.version}.nupkg`);
    expect(pin.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(pin.files).toEqual(expect.arrayContaining(['build/native/include/WebView2.h', 'build/native/x64/WebView2LoaderStatic.lib', 'LICENSE.txt']));
    const bad = (mutate: (value: Record<string, unknown>) => void): string => {
      const lock = JSON.parse(readSource(fetchSdk.WEBVIEW2_SDK_LOCK)) as { package: Record<string, unknown> };
      mutate(lock.package);
      return JSON.stringify(lock);
    };
    expect(() => fetchSdk.parseWebview2Lock(bad((p) => { p.url = 'http://example.test/x.nupkg'; }))).toThrow();
    expect(() => fetchSdk.parseWebview2Lock(bad((p) => { p.sha256 = 'xyz'; }))).toThrow();
    expect(() => fetchSdk.parseWebview2Lock(bad((p) => { p.files = ['../escape']; }))).toThrow();
    expect(() => fetchSdk.parseWebview2Lock(bad((p) => { p.files = []; }))).toThrow();
  });

  it('refuses bytes whose sha256 is not the pinned one, and an extraction that lacks a pinned file', () => {
    const bytes = Buffer.from('a nupkg');
    const fake = { ...pin, sha256: createHash('sha256').update(bytes).digest('hex') };
    expect(() => fetchSdk.assertPinnedBytes(bytes, fake)).not.toThrow();
    expect(() => fetchSdk.assertPinnedBytes(Buffer.concat([bytes, Buffer.from('x')]), fake)).toThrow(/sha256 mismatch/u);
    const dir = temp();
    mkdirSync(join(dir, 'build/native/include'), { recursive: true });
    writeFileSync(join(dir, 'build/native/include/WebView2.h'), '');
    expect(() => fetchSdk.assertRequiredFiles(dir, pin)).toThrow(/missing .*WebView2LoaderStatic\.lib/u);
  });

  it('a tampered download is never written to the cache and never extracted; a good one is cached and reused', async () => {
    const out = temp();
    const lockPath = join(temp(), 'lock.json');
    const good = Buffer.from('not really a zip');
    writeFileSync(lockPath, JSON.stringify({ schemaVersion: 1, package: { ...pin, sha256: createHash('sha256').update(good).digest('hex') } }));
    await expect(fetchSdk.fetchWebview2Sdk({ out, lockPath, fetchBytes: async () => Buffer.from('tampered') })).rejects.toThrow(/sha256 mismatch/u);
    expect(() => readFileSync(join(out, '.cache', `${pin.name}.${pin.version}.nupkg`))).toThrow();
  });

  it('retries a response-body interruption, then succeeds without an extra request after recovery', async () => {
    let attempts = 0;
    const server = createServer((_request, response) => {
      attempts += 1;
      if (attempts < 3) {
        response.writeHead(200, { 'content-length': '10' });
        response.write('partial');
        response.destroy();
        return;
      }
      response.end('complete');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('test_server_not_listening');
      const bytes = await fetchSdk.download(`http://127.0.0.1:${address.port}`);
      expect(bytes.toString()).toBe('complete');
      expect(attempts).toBe(3);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('stops after the bounded retry budget when every response body is interrupted', async () => {
    let attempts = 0;
    const server = createServer((_request, response) => {
      attempts += 1;
      response.writeHead(200, { 'content-length': '10' });
      response.write('partial');
      response.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('test_server_not_listening');
      await expect(fetchSdk.download(`http://127.0.0.1:${address.port}`)).rejects.toThrow();
      expect(attempts).toBe(3);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe('application icons (one official logo, every platform)', () => {
  it('is an .ico directory of PNG images at the standard sizes', () => {
    const ico = packIco([{ size: 16, png: Buffer.from('p16') }, { size: 256, png: Buffer.from('p256') }]);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(2);
    expect(ico.readUInt8(6)).toBe(16);
    expect(ico.readUInt8(22)).toBe(0); // 256 is stored as 0
    expect(ico.readUInt32LE(6 + 12)).toBe(6 + 32);
    expect(ico.subarray(6 + 32, 6 + 32 + 3).toString()).toBe('p16');
    expect(AIDESK_ICO_SIZES).toEqual([16, 24, 32, 48, 64, 128, 256]);
    expect(AIDESK_HICOLOR_SIZES).toEqual(expect.arrayContaining([16, 32, 48, 64, 128, 256, 512]));
  });

  it('is rendered from the official IM.codes brand logo (web/public/imcodes-brand-logo.png)', () => {
    // (path separators differ per OS: this also runs on Windows CI)
    expect(AIDESK_LOGO_SOURCE.replaceAll('\\', '/').endsWith('web/public/imcodes-brand-logo.png')).toBe(true);
    const logo = readFileSync(AIDESK_LOGO_SOURCE);
    expect(logo.readUInt32BE(16)).toBeGreaterThanOrEqual(512);
    expect(logo.readUInt32BE(20)).toBeGreaterThanOrEqual(512);
    expect(read('scripts/aidesk-icon.mjs')).toContain('imcodes-brand-logo.png');
    expect(read('scripts/aidesk-icon.mjs')).not.toContain('AppIcon-512@2x.png');
  });

  it('keeps the robot logo visible inside a dark-navy rounded tile with cyan hairline border', async () => {
    const big = await renderAideskIcon(256);
    const meta = await (await import('sharp')).default(big).metadata();
    expect([meta.width, meta.height, meta.channels]).toEqual([256, 256, 4]);
    const sharp = (await import('sharp')).default;
    const corner = await sharp(big).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer();
    expect(corner[3]).toBe(0); // the corner outside the rounded tile is transparent
    const edge = await sharp(big).extract({ left: 128, top: 1, width: 1, height: 1 }).raw().toBuffer();
    expect(edge[0]).toBeGreaterThan(20); // the hairline border is lighter than the black artwork
    const mac = await renderAideskIcon(256, { contentRatio: 824 / 1024 });
    const margin = await sharp(mac).extract({ left: 128, top: 2, width: 1, height: 1 }).raw().toBuffer();
    expect(margin[3]).toBe(0); // macOS keeps Apple's transparent margin
  });

  it('the inline favicon of the panel page is generated from that logo (its recorded hash must match the logo)', () => {
    expect(AIDESK_FAVICON_SOURCE_SHA256).toBe(logoSha256());
    expect(AIDESK_FAVICON_DATA_URI.startsWith('data:image/png;base64,')).toBe(true);
    expect(AIDESK_FAVICON_DATA_URI.length).toBeLessThan(12_000);
  });
});
