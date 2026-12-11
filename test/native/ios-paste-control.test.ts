import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const AUTH_PLUGIN_PATH = join(REPO_ROOT, 'web/ios/App/App/AuthSessionPlugin.swift');
const APP_DELEGATE_PATH = join(REPO_ROOT, 'web/ios/App/App/AppDelegate.swift');

describe('iOS NativePasteControlPlugin contract', () => {
  it('defines @available(iOS 16.0, *) UIPasteControl overlay with scope/tap guards, bounded sequential loading, and AppDelegate registration', () => {
    const pluginSrc = readFileSync(AUTH_PLUGIN_PATH, 'utf8');
    const appDelegateSrc = readFileSync(APP_DELEGATE_PATH, 'utf8');

    expect(pluginSrc).toContain('@objc(NativePasteControlPlugin)');
    expect(pluginSrc).toContain('public let jsName = "NativePasteControl"');
    expect(pluginSrc).toContain('CAPPluginMethod(name: "isSupported"');
    expect(pluginSrc).toContain('CAPPluginMethod(name: "syncOverlay"');
    expect(pluginSrc).toContain('CAPPluginMethod(name: "hideOverlay"');
    expect(pluginSrc).toContain('@available(iOS 16.0, *)');
    expect(pluginSrc).toContain('UIPasteControl');
    expect(pluginSrc).toContain('config.displayMode = .iconOnly');
    expect(pluginSrc).toContain('override func canPaste(_ itemProviders: [NSItemProvider]) -> Bool');
    expect(pluginSrc).toContain('override func paste(itemProviders: [NSItemProvider])');
    expect(pluginSrc).toContain('notifyListeners("nativePaste"');
    expect(pluginSrc).toContain('public static let maxPasteBytes = 50 * 1024 * 1024');
    expect(pluginSrc).toContain('scopeEpoch');
    expect(pluginSrc).toContain('pasteSeq');
    expect(pluginSrc).toContain('invalidatePendingTaps()');
    expect(pluginSrc).toContain('scanTextAt(');
    expect(pluginSrc).toContain('scanMediaAt(');
    expect(pluginSrc).toContain('CGImageSourceCreateThumbnailAtIndex');
    expect(pluginSrc).toContain('UIApplication.willResignActiveNotification');
    expect(pluginSrc).toContain('UIApplication.didEnterBackgroundNotification');

    expect(appDelegateSrc).toContain('bridge.registerPluginInstance(NativePasteControlPlugin())');
  });
});
