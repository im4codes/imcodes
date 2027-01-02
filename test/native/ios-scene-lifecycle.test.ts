import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import capacitorConfig from '../../web/capacitor.config.js';
import { runNativeOrThrow } from '../spec/support/native-exec.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const IOS_APP_ROOT = join(REPO_ROOT, 'web/ios/App');
const APP_DIR = join(IOS_APP_ROOT, 'App');

const DISALLOWED_PRIVATE_API_PATTERN =
  /NSClassFromString|NSSelectorFromString|\bSelector\s*\(|\bperform\s*\(|value\(forKey:|_UI|_WK/;

function isUrlRequestHeaderSetValueArgs(topLevelArgs: string): boolean {
  return /^\s*\S[^,]*,\s*forHTTPHeaderField\s*:\s*\S[^,]*$/u.test(topLevelArgs);
}

/**
 * Inspect top-level argument labels for each `setValue(...)` invocation so
 * nested calls like `obj.setValue(makeValue(), forKey: "y")` cannot hide
 * behind inner parentheses while `URLRequest.setValue(_:forHTTPHeaderField:)`
 * remains permitted.
 */
function hasDisallowedPrivateApiUsage(source: string): boolean {
  if (DISALLOWED_PRIVATE_API_PATTERN.test(source)) {
    return true;
  }

  const callPattern = /\bsetValue\s*\(/gu;
  for (const match of source.matchAll(callPattern)) {
    let i = (match.index ?? 0) + match[0].length;
    let parenDepth = 1;
    let bracketDepth = 0;
    let braceDepth = 0;
    let inString = false;
    const interpolationDepths: number[] = [];
    let topLevelArgs = '';

    while (i < source.length && parenDepth > 0) {
      const ch = source[i];
      if (inString) {
        if (ch === '\\' && source[i + 1] === '(') {
          interpolationDepths.push(parenDepth);
          parenDepth += 1;
          inString = false;
          i += 2;
          continue;
        }
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '"') {
          inString = false;
          if (parenDepth === 1 && bracketDepth === 0 && braceDepth === 0) {
            topLevelArgs += '"';
          }
        }
        i += 1;
        continue;
      }

      if (ch === '"') {
        inString = true;
        if (parenDepth === 1 && bracketDepth === 0 && braceDepth === 0) {
          topLevelArgs += '"';
        }
        i += 1;
        continue;
      }

      if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')') {
        if (
          interpolationDepths.length > 0 &&
          parenDepth === interpolationDepths[interpolationDepths.length - 1] + 1
        ) {
          interpolationDepths.pop();
          parenDepth -= 1;
          inString = true;
          i += 1;
          continue;
        }
        parenDepth -= 1;
        if (parenDepth === 0) break;
      } else if (ch === '[') {
        bracketDepth += 1;
      } else if (ch === ']' && bracketDepth > 0) {
        bracketDepth -= 1;
      } else if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}' && braceDepth > 0) {
        braceDepth -= 1;
      } else if (parenDepth === 1 && bracketDepth === 0 && braceDepth === 0) {
        topLevelArgs += ch;
      }

      i += 1;
    }

    if (parenDepth !== 0 || !isUrlRequestHeaderSetValueArgs(topLevelArgs)) {
      return true;
    }
  }

  return false;
}

describe('iOS UIScene lifecycle migration for iPhone Duo / foldables', () => {
  it('declares UIApplicationSceneManifest in Info.plist with single-scene resizable Main storyboard config', () => {
    const plist = readFileSync(join(APP_DIR, 'Info.plist'), 'utf8');
    expect(plist).toContain('<key>UIApplicationSceneManifest</key>');
    expect(plist).toContain('<key>UIApplicationSupportsMultipleScenes</key>');
    expect(plist).toMatch(/<key>UIApplicationSupportsMultipleScenes<\/key>\s*<false\/>/);
    expect(plist).toContain('<key>UIWindowSceneSessionRoleApplication</key>');
    expect(plist).toContain('<string>Default Configuration</string>');
    expect(plist).toContain('<string>$(PRODUCT_MODULE_NAME).SceneDelegate</string>');
    expect(plist).toContain('<string>Main</string>');
    // Must stay resizable for live fold/unfold and Split View transitions
    expect(plist).not.toMatch(/<key>UIRequiresFullScreen<\/key>\s*<true\/>/);
  });

  it('implements SceneDelegate.swift forwarding lifecycle, URL/activity handoff, and geometry updates to AppDelegate', () => {
    const sceneDelegatePath = join(APP_DIR, 'SceneDelegate.swift');
    expect(existsSync(sceneDelegatePath)).toBe(true);
    const source = readFileSync(sceneDelegatePath, 'utf8');

    expect(source).toContain('class SceneDelegate: UIResponder, UIWindowSceneDelegate');
    expect(source).toContain('func scene(');
    expect(source).toContain('willConnectTo session: UISceneSession');
    expect(source).toContain('func sceneDidBecomeActive(_ scene: UIScene)');
    expect(source).toContain('func sceneWillResignActive(_ scene: UIScene)');
    expect(source).toContain('func sceneWillEnterForeground(_ scene: UIScene)');
    expect(source).toContain('openURLContexts URLContexts: Set<UIOpenURLContext>');
    expect(source).toContain('continue userActivity: NSUserActivity');
    expect(source).toContain('windowScene(');
    expect(source).toContain('didUpdate previousCoordinateSpace: UICoordinateSpace');
    expect(source).toContain('AppDelegate.shared?.attachSceneWindow(window)');
    expect(source).toContain('AppDelegate.shared?.handleSceneDidBecomeActive(window: window)');
    expect(source).toContain('AppDelegate.shared?.handleSceneWillEnterForeground(window: window)');
    expect(source).toContain('AppDelegate.shared?.handleSceneWillResignActive()');
    expect(source).toContain('AppDelegate.shared?.handleSceneGeometryDidUpdate(window: window)');
    expect(source).toContain('AppDelegate.shared?.handleOpenURL(context.url)');
    expect(source).toContain('AppDelegate.shared?.handleContinueUserActivity(');
  });

  it('wires AppDelegate.swift scene configuration/handlers cleanly and registers SceneDelegate.swift in project.pbxproj', () => {
    const appDelegate = readFileSync(join(APP_DIR, 'AppDelegate.swift'), 'utf8');
    expect(appDelegate).toContain('static weak var shared: AppDelegate?');
    expect(appDelegate).toContain('configurationForConnecting connectingSceneSession: UISceneSession');
    expect(appDelegate).toContain('func attachSceneWindow(_ sceneWindow: UIWindow?)');
    expect(appDelegate).toContain('func handleSceneDidBecomeActive(window sceneWindow: UIWindow? = nil)');
    expect(appDelegate).toContain('func handleSceneWillEnterForeground(window sceneWindow: UIWindow? = nil)');
    expect(appDelegate).toContain('func handleSceneWillResignActive()');
    expect(appDelegate).toContain('func handleSceneGeometryDidUpdate(window sceneWindow: UIWindow? = nil)');
    expect(appDelegate).toContain('func handleOpenURL(_ url: URL');
    expect(appDelegate).toContain('func handleContinueUserActivity(_ userActivity: NSUserActivity');
    expect(appDelegate).toContain('if bridge.plugin(withName: "StreamingSpeech") == nil');
    expect(appDelegate).toContain('bridge.registerPluginInstance(StreamingSpeechPlugin())');
    expect(hasDisallowedPrivateApiUsage(appDelegate)).toBe(false);
    expect(hasDisallowedPrivateApiUsage('obj.setValue(x, forKey: "y")')).toBe(true);
    expect(hasDisallowedPrivateApiUsage('obj.setValue(x, forKeyPath: "a.b")')).toBe(true);
    expect(hasDisallowedPrivateApiUsage('obj.setValue(makeValue(), forKey: "y")')).toBe(true);
    expect(hasDisallowedPrivateApiUsage('obj.setValue(NSNumber(value: 1), forKeyPath: "a.b")')).toBe(true);
    expect(hasDisallowedPrivateApiUsage('obj.setValue(foo(a, forHTTPHeaderField: "trap"), forKey: "y")')).toBe(true);
    expect(hasDisallowedPrivateApiUsage('request.setValue("a", forHTTPHeaderField: "X"); obj.setValue(makeValue(), forKey: "y")')).toBe(true);
    expect(hasDisallowedPrivateApiUsage('request.setValue("application/json", forHTTPHeaderField: "Content-Type")')).toBe(false);
    expect(hasDisallowedPrivateApiUsage('request.setValue("Bearer \\(creds.apiKey)", forHTTPHeaderField: "Authorization")')).toBe(false);
    expect(hasDisallowedPrivateApiUsage('request.setValue("v)1", forHTTPHeaderField: "X-Test")')).toBe(false);

    const pbxproj = readFileSync(join(IOS_APP_ROOT, 'App.xcodeproj/project.pbxproj'), 'utf8');
    expect(pbxproj).toContain('/* SceneDelegate.swift */');
    expect(pbxproj).toContain('/* SceneDelegate.swift in Sources */');
    expect(pbxproj.match(/MARKETING_VERSION = 1\.5;/g)).toHaveLength(10);
  });

  it('prevents Capacitor NotificationRouter from taking over UNUserNotificationCenterDelegate while preserving AppDelegate forwarding', () => {
    expect(capacitorConfig.ios?.handleApplicationNotifications).toBe(false);

    const syncedCapConfigPath = join(APP_DIR, 'capacitor.config.json');
    if (existsSync(syncedCapConfigPath)) {
      const synced = JSON.parse(readFileSync(syncedCapConfigPath, 'utf8')) as {
        ios?: { handleApplicationNotifications?: boolean };
      };
      expect(synced.ios?.handleApplicationNotifications).toBe(false);
    }

    const appDelegate = readFileSync(join(APP_DIR, 'AppDelegate.swift'), 'utf8');
    expect(appDelegate).toContain('UNUserNotificationCenter.current().delegate = self');
    expect(appDelegate).toContain('private func ensureNotificationCenterDelegate()');
    expect(appDelegate).toContain('private func currentCapacitorNotificationRouter() -> NotificationRouter?');
    expect(appDelegate).toContain('private func forwardCapacitorWillPresent(_ notification: UNNotification)');
    expect(appDelegate).toContain('private func forwardCapacitorDidReceive(_ response: UNNotificationResponse)');
    expect(appDelegate).toContain('router.pushNotificationHandler?.willPresent(notification: notification)');
    expect(appDelegate).toContain('router.localNotificationHandler?.willPresent(notification: notification)');
    expect(appDelegate).toContain('router.pushNotificationHandler?.didReceive(response: response)');
    expect(appDelegate).toContain('router.localNotificationHandler?.didReceive(response: response)');
    expect(appDelegate).toContain('ProLiveActivityManager.shared.handleForegroundPushPresentation(');
    expect(appDelegate).toContain('categoryIdentifier: content.categoryIdentifier');
    expect(appDelegate).toContain('static let viewQuestionActionId = "IMCODES_VIEW_QUESTION"');
    expect(appDelegate).toContain('static let voiceReplyActionId = "IMCODES_VOICE_REPLY"');
    expect(appDelegate).toContain('actions: [approveAction, viewQuestionAction, voiceReplyAction, replyAction]');
    expect(appDelegate).toContain('actions: [viewQuestionAction, voiceReplyAction, replyAction]');
    expect(appDelegate).toContain('IMCodesProLifecycle.shared.dispatchVoiceReply(');
    expect(appDelegate).toContain('IMCodesProLifecycle.shared.onApproveInteractiveQuestion =');
    expect(appDelegate).toContain('static func submitInteractiveAskAnswer(');
    // All IMCodesProLifecycle references must stay strictly inside #if canImport(IMCodesProKit)
    const unguardedMatches = appDelegate
      .split('\n')
      .reduce<{ depth: number; unguarded: string[] }>((acc, line) => {
        const trimmed = line.trim();
        if (/^#if\s+canImport\(IMCodesProKit\)/.test(trimmed)) acc.depth += 1;
        else if (trimmed.startsWith('#endif') && acc.depth > 0) acc.depth -= 1;
        else if (trimmed.includes('IMCodesProLifecycle') && acc.depth === 0) acc.unguarded.push(trimmed);
        return acc;
      }, { depth: 0, unguarded: [] });
    expect(unguardedMatches.unguarded).toEqual([]);
  });

  it('typechecks SceneDelegate.swift + AppDelegate.swift together on macOS Catalyst SDK', async () => {
    if (process.platform !== 'darwin') return;
    const tmpDir = mkdtempSync(join(tmpdir(), 'imcodes-scene-swift-'));
    try {
      const sdkPath = (await runNativeOrThrow('xcrun', ['--sdk', 'macosx', '--show-sdk-path'])).trim();
      const stubFile = join(tmpDir, 'Stubs.swift');
      const appDelegateFile = join(tmpDir, 'AppDelegate.swift');
      const sceneDelegateFile = join(tmpDir, 'SceneDelegate.swift');

      writeFileSync(stubFile, `
import UIKit
import WebKit
import Foundation
import UserNotifications

open class CAPBridgePlugin: NSObject {}
public typealias CAPPlugin = CAPBridgePlugin
public let CAPPluginReturnPromise = "promise"
public struct CAPPluginMethod {
    public let name: String
    public let returnType: String
    public init(name: String, returnType: String) {
        self.name = name
        self.returnType = returnType
    }
}
public protocol CAPBridgedPlugin {
    var identifier: String { get }
    var jsName: String { get }
    var pluginMethods: [CAPPluginMethod] { get }
}
public class CAPPluginCall: NSObject {
    public func getString(_ key: String) -> String? { nil }
    public func getBool(_ key: String) -> Bool? { nil }
    public func resolve(_ data: [String: Any] = [:]) {}
    public func reject(_ message: String) {}
}
@objc(CAPNotificationHandlerProtocol) public protocol NotificationHandlerProtocol {
    func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions
    func didReceive(response: UNNotificationResponse)
}
@objc(CAPNotificationRouter) public class NotificationRouter: NSObject, UNUserNotificationCenterDelegate {
    public weak var pushNotificationHandler: NotificationHandlerProtocol?
    public weak var localNotificationHandler: NotificationHandlerProtocol?
}
public protocol CAPBridgeProtocol: AnyObject {
    var webView: WKWebView? { get }
    var notificationRouter: NotificationRouter { get }
    func plugin(withName: String) -> CAPPlugin?
    func registerPluginInstance(_ plugin: CAPBridgePlugin)
}
open class CAPBridgeViewController: UIViewController {
    open var bridge: CAPBridgeProtocol?
    open func capacitorDidLoad() {}
    open func setServerBasePath(path: String) {}
}
class ApplicationDelegateProxy {
    static let shared = ApplicationDelegateProxy()
    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool { true }
    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool { true }
}
extension Notification.Name {
    static let capacitorDidRegisterForRemoteNotifications = Notification.Name("capacitorDidRegisterForRemoteNotifications")
    static let capacitorDidFailToRegisterForRemoteNotifications = Notification.Name("capacitorDidFailToRegisterForRemoteNotifications")
}
class WatchBridge { static let shared = WatchBridge(); func activate() {} }
class ShareReceiverPlugin: CAPBridgePlugin {
    static let shared = ShareReceiverPlugin()
    func drainInboxFilesIfNeeded() {}
    func handleIncomingFileURL(_ url: URL) -> Bool { true }
    func flushToWebView() {}
}
class AuthSessionPlugin: CAPBridgePlugin {}
class WatchBridgePlugin: CAPBridgePlugin {}
class FileTransferKeepAlivePlugin: CAPBridgePlugin {}
class LocalTcpTunnelPlugin: CAPBridgePlugin {}
class NativePasteControlPlugin: CAPBridgePlugin {}
class NativeQrScannerPlugin: CAPBridgePlugin {}
class ProximityPresencePlugin: CAPBridgePlugin {}
class StreamingSpeechPlugin: CAPBridgePlugin {
    static let webContentProcessDidTerminateNotification = Notification.Name("imcodes.webViewWebContentProcessDidTerminate")
}
class IosSpeechModelDownloader {
    static func handleBackgroundSessionEvents(identifier: String, completionHandler: @escaping () -> Void) -> Bool { false }
}
enum MobileAssistantActionExecutor {
    static func handleNotificationResponse(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool { false }
    static func flushPendingActionIfActive() {}
}
`);

      const appDelegateSrc = readFileSync(join(APP_DIR, 'AppDelegate.swift'), 'utf8')
        .split('\n')
        .filter((line) => {
          const trimmed = line.trim();
          return trimmed !== 'import Capacitor' && trimmed !== 'import StreamingSpeechPlugin' && trimmed !== '@UIApplicationMain';
        })
        .join('\n');
      writeFileSync(appDelegateFile, appDelegateSrc);
      writeFileSync(sceneDelegateFile, readFileSync(join(APP_DIR, 'SceneDelegate.swift'), 'utf8'));

      await runNativeOrThrow('xcrun', [
        '--sdk', 'macosx',
        'swiftc',
        '-typecheck',
        '-target', 'arm64-apple-ios16.0-macabi',
        '-F', `${sdkPath}/System/iOSSupport/System/Library/Frameworks`,
        stubFile,
        appDelegateFile,
        sceneDelegateFile,
      ]);

      const simSdkPath = (await runNativeOrThrow('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path'])).trim();
      await runNativeOrThrow('xcrun', [
        '--sdk', 'iphonesimulator',
        'swiftc',
        '-typecheck',
        '-sdk', simSdkPath,
        '-target', 'arm64-apple-ios16.0-simulator',
        stubFile,
        appDelegateFile,
        sceneDelegateFile,
      ]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
