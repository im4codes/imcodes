import UIKit
import Capacitor
import Security
import StreamingSpeechPlugin
import UserNotifications
import WebKit
import os.log
#if canImport(IMCodesProKit)
import IMCodesProKit
#endif
#if canImport(ImcodesProPlugin)
import ImcodesProPlugin
#endif

final class IMCodesBridgeViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        AppDelegate.shared?.prepareWebViewBeforeInitialLoad(bridge?.webView)
    }
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate, UNUserNotificationCenterDelegate {

    static weak var shared: AppDelegate?
    var window: UIWindow?
    private var shouldResetOtaBasePathOnAttach = false
    private var didRegisterLocalPlugins = false
    private var configuredWebViewId: ObjectIdentifier?
    private weak var warmRestoreUserScriptWebView: WKWebView?
    private var launchedAsWarmRestore: Bool?
    private var webContentNavigationProxy: WebContentNavigationProxy?
    private let webContentCrashTracker = WebContentTerminationTracker()
    private var keyboardObserverTokens: [NSObjectProtocol] = []
    private var windowBoundsObservation: NSKeyValueObservation?
    private var webViewScrollOffsetObservation: NSKeyValueObservation?
    private var isResettingWebViewScrollOffset = false
    private var observedWindowId: ObjectIdentifier?
    private var lastKeyboardScreenFrame: CGRect?
    private var lastMacBottomInsetPt: Double = 0
    private var resumeSnapshotState = ResumeSnapshotBridgeState()
    private var resumeSnapshotCoverView: ResumeSnapshotCoverView?
    private var resumeSnapshotTimeoutWorkItem: DispatchWorkItem?
    private var backgroundTrimTaskState = BackgroundTrimTaskState()
    private var backgroundTrimTimeoutWorkItem: DispatchWorkItem?
    private var awaitingContentAfterTermination = false
    private static let backgroundTrimTimeoutSeconds: TimeInterval = 2.5
    private static let resumeSnapshotTimeoutSeconds: TimeInterval = 1.2
    private static let resumeSnapshotPostTerminationTimeoutSeconds: TimeInterval = 4.0
    private static let resumeSnapshotFadeOutSeconds: TimeInterval = 0.08
    // #080d16 (--chrome-bg) — prevents light/black host flashes during transitions on both iPhone and Mac.
    private static let macHostBackgroundColor = UIColor(red: 8.0 / 255.0, green: 13.0 / 255.0, blue: 22.0 / 255.0, alpha: 1.0)

    override init() {
        super.init()
        Self.shared = self
        shouldResetOtaBasePathOnAttach = Self.reconcileCachedOtaBundles()
    }

    deinit {
        for token in keyboardObserverTokens {
            NotificationCenter.default.removeObserver(token)
        }
        windowBoundsObservation?.invalidate()
        webViewScrollOffsetObservation?.invalidate()
        resumeSnapshotTimeoutWorkItem?.cancel()
        backgroundTrimTimeoutWorkItem?.cancel()
        endBackgroundTrimTask()
        resumeSnapshotCoverView?.releaseSnapshotBacking()
    }

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        Self.shared = self
        UserDefaults.standard.register(defaults: ["WebAutomaticTextReplacementEnabled": false])
        // Set notification delegate so push notifications display in foreground
        UNUserNotificationCenter.current().delegate = self
        Self.registerInteractiveNotificationCategories()

        WatchBridge.shared.activate()

        ShareReceiverPlugin.shared.drainInboxFilesIfNeeded()
        if let launchURL = launchOptions?[.url] as? URL, launchURL.isFileURL {
            _ = ShareReceiverPlugin.shared.handleIncomingFileURL(launchURL)
        }

        if let window {
            attachSceneWindow(window)
        }
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
    }

    func attachSceneWindow(_ sceneWindow: UIWindow?) {
        if let sceneWindow {
            self.window = sceneWindow
        }
        if shouldResetOtaBasePathOnAttach,
           let builtinPublic = Bundle.main.resourceURL?.appendingPathComponent("public"),
           let vc = window?.rootViewController as? CAPBridgeViewController {
            vc.setServerBasePath(path: builtinPublic.path)
            shouldResetOtaBasePathOnAttach = false
        }

        self.configureMacHostAppearance()
        self.registerLocalPluginsIfNeeded()
        self.ensureNotificationCenterDelegate()
        self.configureProLifecycleCallbacks()
        #if canImport(IMCodesProKit)
        IMCodesProLifecycle.shared.didBecomeActive(window: window)
        #endif
        ShareReceiverPlugin.shared.drainInboxFilesIfNeeded()

        // Register local Capacitor plugins after the bridge initializes
        DispatchQueue.main.async {
            self.configureMacHostAppearance()
            self.registerLocalPluginsIfNeeded()
            self.ensureNotificationCenterDelegate()
            ShareReceiverPlugin.shared.flushToWebView()
        }
    }

    private func currentCapacitorNotificationRouter() -> NotificationRouter? {
        return (window?.rootViewController as? CAPBridgeViewController)?.bridge?.notificationRouter
    }

    private func ensureNotificationCenterDelegate() {
        let center = UNUserNotificationCenter.current()
        if center.delegate !== self {
            center.delegate = self
        }
    }

    private func forwardCapacitorWillPresent(_ notification: UNNotification) -> UNNotificationPresentationOptions? {
        guard let router = currentCapacitorNotificationRouter() else { return nil }
        if notification.request.trigger?.isKind(of: UNPushNotificationTrigger.self) == true {
            return router.pushNotificationHandler?.willPresent(notification: notification)
        }
        return router.localNotificationHandler?.willPresent(notification: notification)
    }

    private func forwardCapacitorDidReceive(_ response: UNNotificationResponse) {
        guard let router = currentCapacitorNotificationRouter() else { return }
        if response.notification.request.trigger?.isKind(of: UNPushNotificationTrigger.self) == true {
            router.pushNotificationHandler?.didReceive(response: response)
        } else {
            router.localNotificationHandler?.didReceive(response: response)
        }
    }

    static func resolveForegroundPresentationOptions(
        proHandled: Bool,
        capacitorOptions: UNNotificationPresentationOptions?
    ) -> UNNotificationPresentationOptions {
        if proHandled {
            return [.sound, .badge]
        }
        return capacitorOptions ?? [.banner, .sound, .badge]
    }

    // Show push notifications even when app is in foreground
    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        if Self.isShareInboxNotification(notification.request) {
            self.handleShareInboxNotification()
        }
        let capacitorOptions = self.forwardCapacitorWillPresent(notification)
        var proHandled = false
        #if canImport(IMCodesProKit)
        let content = notification.request.content
        proHandled = ProLiveActivityManager.shared.handleForegroundPushPresentation(
            title: content.title,
            subtitle: content.subtitle,
            body: content.body,
            categoryIdentifier: content.categoryIdentifier,
            userInfo: content.userInfo
        )
        #endif
        completionHandler(Self.resolveForegroundPresentationOptions(
            proHandled: proHandled,
            capacitorOptions: capacitorOptions
        ))
    }

    // Drain SharedInbox and flush to WebView when user taps a local share notification banner
    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        if response.actionIdentifier == Self.approveRecommendedActionId
            || response.actionIdentifier == Self.directReplyActionId {
            Self.handleInteractiveAskQuestionResponse(response, completionHandler: completionHandler)
            return
        }
        if MobileAssistantActionExecutor.handleNotificationResponse(response, completionHandler: completionHandler) {
            return
        }
        if response.actionIdentifier == Self.voiceReplyActionId {
            let userInfo = response.notification.request.content.userInfo
            let serverId = (userInfo["serverId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let session = (userInfo["session"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            self.registerLocalPluginsIfNeeded()
            ShareReceiverPlugin.shared.drainInboxFilesIfNeeded()
            ShareReceiverPlugin.shared.flushToWebView()
            #if canImport(IMCodesProKit)
            DispatchQueue.main.async {
                IMCodesProLifecycle.shared.dispatchVoiceReply(
                    serverId: serverId.isEmpty ? nil : serverId,
                    sessionName: session.isEmpty ? nil : session
                )
            }
            #endif
            completionHandler()
            return
        }
        if response.actionIdentifier == Self.viewQuestionActionId {
            self.registerLocalPluginsIfNeeded()
            ShareReceiverPlugin.shared.drainInboxFilesIfNeeded()
            ShareReceiverPlugin.shared.flushToWebView()
            self.forwardCapacitorDidReceive(response)
            completionHandler()
            return
        }
        if Self.isShareInboxNotification(response.notification.request) {
            self.handleShareInboxNotification()
        } else {
            self.registerLocalPluginsIfNeeded()
            ShareReceiverPlugin.shared.drainInboxFilesIfNeeded()
            ShareReceiverPlugin.shared.flushToWebView()
            self.forwardCapacitorDidReceive(response)
        }
        completionHandler()
    }

    static func isShareInboxNotification(_ request: UNNotificationRequest) -> Bool {
        if request.identifier.hasPrefix("imcodes.share.") {
            return true
        }
        if let type = request.content.userInfo["type"] as? String, type == "share-inbox" {
            return true
        }
        return false
    }

    private func handleShareInboxNotification() {
        self.registerLocalPluginsIfNeeded()
        ShareReceiverPlugin.shared.drainInboxFilesIfNeeded()
        ShareReceiverPlugin.shared.flushToWebView()
        DispatchQueue.main.async {
            self.registerLocalPluginsIfNeeded()
            ShareReceiverPlugin.shared.drainInboxFilesIfNeeded()
            ShareReceiverPlugin.shared.flushToWebView()
        }
    }

    func applicationWillResignActive(_ application: UIApplication) {
        handleSceneWillResignActive()
    }

    func handleSceneWillResignActive() {
        if Self.currentMacHostFlags().isMacDesktop {
            lastKeyboardScreenFrame = nil
            publishMacBottomInset(0)
        }
        #if canImport(IMCodesProKit)
        IMCodesProLifecycle.shared.willResignActive(window: window)
        #endif
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
        handleSceneDidEnterBackground()
    }

    private func endBackgroundTrimTask(expectedGeneration: UInt64? = nil) {
        guard let taskId = backgroundTrimTaskState.end(expectedGeneration: expectedGeneration) else {
            return
        }
        backgroundTrimTimeoutWorkItem?.cancel()
        backgroundTrimTimeoutWorkItem = nil
        if taskId != .invalid {
            UIApplication.shared.endBackgroundTask(taskId)
        }
    }

    func handleSceneDidEnterBackground() {
        Self.recordBackgroundEnterForWarmLaunch()
        self.captureResumeSnapshotIfNeeded()
        let isMacDesktop = Self.currentMacHostFlags().isMacDesktop
        let trimGeneration: UInt64?
        if !isMacDesktop {
            endBackgroundTrimTask()
            let generation = backgroundTrimTaskState.nextGeneration()
            trimGeneration = generation
            let taskId = UIApplication.shared.beginBackgroundTask(withName: "imcodes.backgroundTrim") { [weak self] in
                DispatchQueue.main.async {
                    self?.endBackgroundTrimTask(expectedGeneration: generation)
                }
            }
            backgroundTrimTaskState.bind(generation: generation, taskId: taskId)
            let timeoutItem = DispatchWorkItem { [weak self] in
                self?.endBackgroundTrimTask(expectedGeneration: generation)
            }
            backgroundTrimTimeoutWorkItem = timeoutItem
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.backgroundTrimTimeoutSeconds, execute: timeoutItem)
        } else {
            trimGeneration = nil
        }
        // Routine app switching only triggers lightweight background trimming so returning
        // to the foreground keeps active/recent chats warm instead of wiping caches.
        guard let vc = window?.rootViewController as? CAPBridgeViewController,
              let webView = vc.bridge?.webView else {
            if !isMacDesktop {
                URLCache.shared.removeAllCachedResponses()
                endBackgroundTrimTask(expectedGeneration: trimGeneration)
            }
            return
        }
        let finishBackgroundCleanup = { [weak self] in
            if !isMacDesktop {
                URLCache.shared.removeAllCachedResponses()
                WKWebsiteDataStore.default().removeData(
                    ofTypes: [WKWebsiteDataTypeMemoryCache],
                    modifiedSince: .distantPast
                ) { [weak self] in
                    DispatchQueue.main.async {
                        self?.endBackgroundTrimTask(expectedGeneration: trimGeneration)
                    }
                }
            }
        }
        webView.evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('imcodes:background-trim'));"
        ) { _, _ in
            DispatchQueue.main.async {
                finishBackgroundCleanup()
            }
        }
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        handleSceneWillEnterForeground()
    }

    func handleSceneWillEnterForeground(window sceneWindow: UIWindow? = nil) {
        endBackgroundTrimTask()
        if let sceneWindow, self.window !== sceneWindow {
            attachSceneWindow(sceneWindow)
        }
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
        self.configureMacHostAppearance()
        #if canImport(IMCodesProKit)
        IMCodesProLifecycle.shared.willEnterForeground(window: window)
        #endif
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        handleSceneDidBecomeActive()
    }

    func handleSceneDidBecomeActive(window sceneWindow: UIWindow? = nil) {
        _ = resolveLaunchedAsWarmRestore()
        Self.clearBackgroundEnterForActiveSession()
        if let sceneWindow, self.window !== sceneWindow {
            attachSceneWindow(sceneWindow)
        }
        // Clear badge count on app icon
        if #available(iOS 16.0, *) {
            UNUserNotificationCenter.current().setBadgeCount(0)
        } else {
            UIApplication.shared.applicationIconBadgeNumber = 0
        }

        WatchBridge.shared.activate()

        self.configureMacHostAppearance()
        let isMacDesktop = Self.currentMacHostFlags().isMacDesktop
        self.registerLocalPluginsIfNeeded(refreshHostSignalIfConfigured: isMacDesktop)
        self.ensureNotificationCenterDelegate()
        self.configureProLifecycleCallbacks()
        #if canImport(IMCodesProKit)
        IMCodesProLifecycle.shared.didBecomeActive(window: window)
        #endif
        ShareReceiverPlugin.shared.drainInboxFilesIfNeeded()
        self.scheduleResumeSnapshotDismissalOnFirstPaint()

        DispatchQueue.main.async {
            self.configureMacHostAppearance()
            self.ensureNotificationCenterDelegate()
            ShareReceiverPlugin.shared.flushToWebView()
            MobileAssistantActionExecutor.flushPendingActionIfActive()
            self.resetBadgeOnServer()
        }
    }

    func handleSceneGeometryDidUpdate(window sceneWindow: UIWindow? = nil) {
        if let sceneWindow, self.window !== sceneWindow {
            attachSceneWindow(sceneWindow)
        }
        self.configureMacHostAppearance()
        if let cover = self.resumeSnapshotCoverView {
            let currentSize = self.currentBridgeWebView()?.bounds.size ?? self.window?.bounds.size ?? .zero
            if ResumeSnapshotBridgePolicy.shouldClearOnGeometryChange(
                coverWidth: Double(cover.bounds.width),
                coverHeight: Double(cover.bounds.height),
                currentWidth: Double(currentSize.width),
                currentHeight: Double(currentSize.height),
                isMacDesktop: Self.currentMacHostFlags().isMacDesktop
            ) {
                self.clearResumeSnapshotCover(reason: .geometryChange)
            }
        }
        self.recomputeAndPublishMacBottomInset()
        if let webView = self.currentBridgeWebView() {
            self.refreshMacHostSignal(webView)
        }
    }

    private func resetBadgeOnServer() {
        // Use JS bridge function that calls apiFetch with correct baseUrl + Bearer token.
        // Relative URLs resolve to capacitor://localhost in WKWebView, not the server.
        guard let vc = window?.rootViewController as? CAPBridgeViewController,
              let bridge = vc.bridge else { return }

        bridge.webView?.evaluateJavaScript("window.__imcodesResetBadge?.()")
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
        Self.recordCleanTerminationForWarmLaunch()
    }

    func applicationDidReceiveMemoryWarning(_ application: UIApplication) {
        handleMemoryWarning()
    }

    private func handleMemoryWarning() {
        self.clearResumeSnapshotCover(reason: .memoryWarning)
        URLCache.shared.removeAllCachedResponses()
        WKWebsiteDataStore.default().removeData(
            ofTypes: [WKWebsiteDataTypeMemoryCache],
            modifiedSince: .distantPast
        ) {}
        guard let vc = window?.rootViewController as? CAPBridgeViewController,
              let webView = vc.bridge?.webView else { return }
        webView.evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));",
            completionHandler: nil
        )
    }

    // ── Push Notifications ──────────────────────────────────────────────────
    static let askAnswerResolvedNotificationName = Notification.Name("imcodes.askAnswerResolved")
    static let askAnswerResolvedPushType = "ask.answer.resolved"
    static let askQuestionPushType = "ask.question"
    static let questionEventIdField = "questionEventId"
    static let questionEventIdHashField = "questionEventIdHash"
    static let askQuestionEventIdMaxBytes = 512

    static func matchesDeliveredAskNotification(
        deliveredUserInfo: [AnyHashable: Any],
        serverId: String,
        session: String,
        toolUseId: String,
        eventId: String,
        expectedUserId: String,
        expectedOrigin: String = "",
        eventIdHash: String = ""
    ) -> Bool {
        guard (deliveredUserInfo["type"] as? String) == Self.askQuestionPushType else {
            return false
        }
        let deliveredServerId = (deliveredUserInfo["serverId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let deliveredSession = (deliveredUserInfo["session"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard deliveredServerId == serverId, deliveredSession == session else { return false }

        let deliveredUserId = (deliveredUserInfo["userId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !expectedUserId.isEmpty && !deliveredUserId.isEmpty && deliveredUserId != expectedUserId {
            return false
        }

        let rawDeliveredOrigin = (deliveredUserInfo["serverOrigin"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !expectedOrigin.isEmpty && !rawDeliveredOrigin.isEmpty {
            guard let deliveredOrigin = NotificationReplyAuthStore.normalizeServerUrl(rawDeliveredOrigin),
                  deliveredOrigin == expectedOrigin else {
                return false
            }
        }

        let deliveredToolUseId = (deliveredUserInfo["toolUseId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !toolUseId.isEmpty && !deliveredToolUseId.isEmpty && deliveredToolUseId != toolUseId {
            return false
        }
        let matchesTool = !toolUseId.isEmpty && !deliveredToolUseId.isEmpty && deliveredToolUseId == toolUseId

        let deliveredQuestionEventId = (deliveredUserInfo[Self.questionEventIdField] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let deliveredQuestionEventIdHash = (deliveredUserInfo[Self.questionEventIdHashField] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let deliveredLegacyEventId = (deliveredUserInfo["eventId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        let matchesEvent: Bool
        if !deliveredQuestionEventId.isEmpty || !deliveredQuestionEventIdHash.isEmpty {
            if !eventId.isEmpty && !deliveredQuestionEventId.isEmpty && deliveredQuestionEventId != eventId {
                return false
            }
            if !eventIdHash.isEmpty && !deliveredQuestionEventIdHash.isEmpty && deliveredQuestionEventIdHash != eventIdHash {
                return false
            }
            if !deliveredQuestionEventIdHash.isEmpty && deliveredQuestionEventId.isEmpty && !eventId.isEmpty && eventIdHash.isEmpty && eventId.utf8.count <= Self.askQuestionEventIdMaxBytes {
                return false
            }
            if !eventIdHash.isEmpty && eventId.isEmpty && !deliveredQuestionEventId.isEmpty && deliveredQuestionEventIdHash.isEmpty && deliveredQuestionEventId.utf8.count <= Self.askQuestionEventIdMaxBytes {
                return false
            }
            matchesEvent = (!eventId.isEmpty && !deliveredQuestionEventId.isEmpty && deliveredQuestionEventId == eventId)
                || (!eventIdHash.isEmpty && !deliveredQuestionEventIdHash.isEmpty && deliveredQuestionEventIdHash == eventIdHash)
        } else if matchesTool {
            // Legacy delivered payload has no explicit original questionEventId; do not let
            // an injected delivery dedup `eventId` reject a valid `toolUseId` match.
            matchesEvent = false
        } else {
            if !eventId.isEmpty && !deliveredLegacyEventId.isEmpty && deliveredLegacyEventId != eventId {
                return false
            }
            matchesEvent = !eventId.isEmpty && !deliveredLegacyEventId.isEmpty && deliveredLegacyEventId == eventId
        }
        return matchesTool || matchesEvent
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
    }

    public typealias BackgroundPushHandler = (
        _ userInfo: [AnyHashable: Any],
        _ credentials: (serverUrl: String, apiKey: String, userId: String)?,
        _ completion: @escaping (UIBackgroundFetchResult) -> Void
    ) -> Bool

    private static var backgroundPushHandlers: [String: BackgroundPushHandler] = [:]

    /// Register a generic silent background push handler keyed by payload `type`.
    public static func registerBackgroundPushHandler(type: String, handler: @escaping BackgroundPushHandler) {
        let trimmed = type.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        replyStateLock.lock()
        backgroundPushHandlers[trimmed] = handler
        replyStateLock.unlock()
    }

    private static func backgroundPushHandler(for type: String) -> BackgroundPushHandler? {
        replyStateLock.lock()
        let handler = backgroundPushHandlers[type]
        replyStateLock.unlock()
        return handler
    }

    /// Read stored background credentials (serverUrl, apiKey, userId) if available.
    public static func currentBackgroundAuthCredentials() -> (serverUrl: String, apiKey: String, userId: String)? {
        guard let creds = NotificationReplyAuthStore.load() else { return nil }
        return (serverUrl: creds.serverUrl, apiKey: creds.apiKey, userId: creds.userId)
    }

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        if let rawType = userInfo["type"] as? String {
            let pushType = rawType.trimmingCharacters(in: .whitespacesAndNewlines)
            if !pushType.isEmpty, let customHandler = Self.backgroundPushHandler(for: pushType) {
                let payloadUserId = (userInfo["userId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let rawOrigin = (userInfo["serverOrigin"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let payloadOrigin = NotificationReplyAuthStore.normalizeServerUrl(rawOrigin.isEmpty ? nil : rawOrigin)
                if !rawOrigin.isEmpty && payloadOrigin == nil {
                    completionHandler(.noData)
                    return
                }
                let storedCreds = NotificationReplyAuthStore.load()
                if let creds = storedCreds {
                    if !payloadUserId.isEmpty && payloadUserId != creds.userId {
                        completionHandler(.noData)
                        return
                    }
                    if !rawOrigin.isEmpty && payloadOrigin != creds.serverUrl {
                        completionHandler(.noData)
                        return
                    }
                }
                let credTuple = storedCreds.map { (serverUrl: $0.serverUrl, apiKey: $0.apiKey, userId: $0.userId) }
                if customHandler(userInfo, credTuple, completionHandler) {
                    return
                }
                if pushType != Self.askAnswerResolvedPushType {
                    completionHandler(.noData)
                    return
                }
            }
        }

        guard (userInfo["type"] as? String) == Self.askAnswerResolvedPushType else {
            completionHandler(.noData)
            return
        }
        let serverId = (userInfo["serverId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let session = (userInfo["session"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let toolUseId = (userInfo["toolUseId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let questionEventId = (userInfo[Self.questionEventIdField] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let legacyEventId = (userInfo["eventId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let eventId = !questionEventId.isEmpty ? questionEventId : legacyEventId
        let eventIdHash = (userInfo[Self.questionEventIdHashField] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !serverId.isEmpty, !session.isEmpty, (!toolUseId.isEmpty || !eventId.isEmpty || !eventIdHash.isEmpty) else {
            completionHandler(.noData)
            return
        }

        let payloadUserId = (userInfo["userId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawOrigin = (userInfo["serverOrigin"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let payloadOrigin = NotificationReplyAuthStore.normalizeServerUrl(rawOrigin.isEmpty ? nil : rawOrigin)
        if !rawOrigin.isEmpty && payloadOrigin == nil {
            completionHandler(.noData)
            return
        }
        var effectiveExpectedUserId = payloadUserId
        var effectiveExpectedOrigin = payloadOrigin ?? ""
        if let creds = NotificationReplyAuthStore.load() {
            if !payloadUserId.isEmpty && payloadUserId != creds.userId {
                completionHandler(.noData)
                return
            }
            if !rawOrigin.isEmpty && payloadOrigin != creds.serverUrl {
                completionHandler(.noData)
                return
            }
            if effectiveExpectedUserId.isEmpty {
                effectiveExpectedUserId = creds.userId
            }
            if effectiveExpectedOrigin.isEmpty {
                effectiveExpectedOrigin = creds.serverUrl
            }
        }

        var sanitizedInfo: [String: Any] = [
            "serverId": serverId,
            "session": session,
        ]
        if !toolUseId.isEmpty { sanitizedInfo["toolUseId"] = toolUseId }
        if !eventId.isEmpty { sanitizedInfo["eventId"] = eventId }
        if !eventIdHash.isEmpty { sanitizedInfo[Self.questionEventIdHashField] = eventIdHash }
        if !payloadUserId.isEmpty { sanitizedInfo["userId"] = payloadUserId }
        if let payloadOrigin { sanitizedInfo["serverOrigin"] = payloadOrigin }
        if let resolvedAt = userInfo["resolvedAt"] as? NSNumber {
            sanitizedInfo["resolvedAt"] = resolvedAt.doubleValue
        }

        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { notifications in
            let matchingIds = notifications
                .filter { notification in
                    Self.matchesDeliveredAskNotification(
                        deliveredUserInfo: notification.request.content.userInfo,
                        serverId: serverId,
                        session: session,
                        toolUseId: toolUseId,
                        eventId: eventId,
                        expectedUserId: effectiveExpectedUserId,
                        expectedOrigin: effectiveExpectedOrigin,
                        eventIdHash: eventIdHash
                    )
                }
                .map { $0.request.identifier }
            if !matchingIds.isEmpty {
                center.removeDeliveredNotifications(withIdentifiers: matchingIds)
            }
            DispatchQueue.main.async {
                NotificationCenter.default.post(
                    name: Self.askAnswerResolvedNotificationName,
                    object: nil,
                    userInfo: sanitizedInfo
                )
                completionHandler(.newData)
            }
        }
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        return handleOpenURL(url, options: options)
    }

    func handleOpenURL(_ url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        self.registerLocalPluginsIfNeeded()
        if url.isFileURL {
            let handled = ShareReceiverPlugin.shared.handleIncomingFileURL(url)
            ShareReceiverPlugin.shared.drainInboxFilesIfNeeded()
            return handled
        }
        if url.scheme?.lowercased() == "imcodes", url.host?.lowercased() == "share-inbox" {
            ShareReceiverPlugin.shared.drainInboxFilesIfNeeded()
            ShareReceiverPlugin.shared.flushToWebView()
            return true
        }
        #if canImport(IMCodesProKit)
        if IMCodesProLifecycle.shared.handleOpenURL(url) {
            return true
        }
        #endif
        // Called when the app was launched with a url. Feel free to add additional processing here,
        // but if you want the App API to support tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(UIApplication.shared, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return handleContinueUserActivity(userActivity, restorationHandler: restorationHandler)
    }

    func handleContinueUserActivity(_ userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        #if canImport(IMCodesProKit)
        if IMCodesProLifecycle.shared.handleContinueUserActivity(userActivity) {
            return true
        }
        #endif
        // Called when the app was launched with an activity, including Universal Links.
        // Feel free to add additional processing here, but if you want the App API to support
        // tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: userActivity, restorationHandler: restorationHandler)
    }

    func application(
        _ application: UIApplication,
        handleEventsForBackgroundURLSession identifier: String,
        completionHandler: @escaping () -> Void
    ) {
        if IosSpeechModelDownloader.handleBackgroundSessionEvents(
            identifier: identifier,
            completionHandler: completionHandler
        ) {
            return
        }
        completionHandler()
    }

    func prepareWebViewBeforeInitialLoad(_ webView: WKWebView?) {
        self.registerLocalPluginsIfNeeded(refreshHostSignalIfConfigured: false)
        if let webView, resolveLaunchedAsWarmRestore() {
            WebContentNavigationProxy.installWarmRestoreUserScriptIfNeeded(
                on: webView,
                installedWebView: &warmRestoreUserScriptWebView
            )
        }
    }

    private func resolveLaunchedAsWarmRestore() -> Bool {
        if let cached = launchedAsWarmRestore {
            return cached
        }
        let resolved = Self.peekLaunchedAsWarmRestore()
        launchedAsWarmRestore = resolved
        return resolved
    }

    private static let lastBackgroundAtDefaultsKey = "imcodes_last_background_at"
    private static let cleanTerminatedDefaultsKey = "imcodes_clean_terminated"

    static func recordBackgroundEnterForWarmLaunch(
        defaults: UserDefaults = .standard,
        now: TimeInterval = Date().timeIntervalSince1970
    ) {
        defaults.set(now, forKey: lastBackgroundAtDefaultsKey)
        defaults.set(false, forKey: cleanTerminatedDefaultsKey)
    }

    static func clearBackgroundEnterForActiveSession(defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: lastBackgroundAtDefaultsKey)
        defaults.set(false, forKey: cleanTerminatedDefaultsKey)
    }

    static func recordCleanTerminationForWarmLaunch(defaults: UserDefaults = .standard) {
        defaults.set(true, forKey: cleanTerminatedDefaultsKey)
        defaults.removeObject(forKey: lastBackgroundAtDefaultsKey)
    }

    static func peekLaunchedAsWarmRestore(
        defaults: UserDefaults = .standard,
        now: TimeInterval = Date().timeIntervalSince1970
    ) -> Bool {
        let lastBackgroundAt = defaults.object(forKey: lastBackgroundAtDefaultsKey) as? Double
        let cleanTerminated = defaults.bool(forKey: cleanTerminatedDefaultsKey)
        return WarmLaunchDetectionPolicy.isWarmRestoreLaunch(
            lastBackgroundAt: lastBackgroundAt,
            cleanTerminated: cleanTerminated,
            now: now
        )
    }

    private func registerLocalPluginsIfNeeded(refreshHostSignalIfConfigured: Bool = true) {
        guard let vc = window?.rootViewController as? CAPBridgeViewController,
              let bridge = vc.bridge else {
            return
        }

        ensureNotificationCenterDelegate()
        configureProLifecycleCallbacks()

        if !didRegisterLocalPlugins {
            bridge.registerPluginInstance(AuthSessionPlugin())
            bridge.registerPluginInstance(WatchBridgePlugin())
            bridge.registerPluginInstance(PushReplyAuthPlugin())
            bridge.registerPluginInstance(ShareReceiverPlugin.shared)
            bridge.registerPluginInstance(FileTransferKeepAlivePlugin())
            bridge.registerPluginInstance(LocalTcpTunnelPlugin())
            bridge.registerPluginInstance(NativePasteControlPlugin())
            bridge.registerPluginInstance(NativeQrScannerPlugin())
            bridge.registerPluginInstance(ProximityPresencePlugin())
            if bridge.plugin(withName: "StreamingSpeech") == nil {
                bridge.registerPluginInstance(StreamingSpeechPlugin())
            }
            #if canImport(ImcodesProPlugin)
            if bridge.plugin(withName: "ImcodesPro") == nil {
                bridge.registerPluginInstance(ImcodesProPlugin())
            }
            #endif
            didRegisterLocalPlugins = true
        }

        if let webView = bridge.webView {
            let webViewId = ObjectIdentifier(webView)
            if configuredWebViewId != webViewId {
                self.clearResumeSnapshotCover(reason: .webViewChanged)
                configureInputChrome(webView)
                if resolveLaunchedAsWarmRestore() {
                    WebContentNavigationProxy.installWarmRestoreUserScriptIfNeeded(
                        on: webView,
                        installedWebView: &warmRestoreUserScriptWebView
                    )
                }
                configuredWebViewId = webViewId
            } else if ResumeSnapshotBridgePolicy.shouldInjectHostSignalOnBecomeActive(
                isMacDesktop: Self.currentMacHostFlags().isMacDesktop,
                alreadyConfiguredForCurrentWebView: !refreshHostSignalIfConfigured
            ) {
                refreshMacHostSignal(webView)
            }
            ensureWebContentNavigationProxy(for: webView)
        }
    }

    private func ensureWebContentNavigationProxy(for webView: WKWebView) {
        if let proxy = webContentNavigationProxy, webView.navigationDelegate === proxy {
            return
        }
        let existingDelegate: WKNavigationDelegate?
        if let existingProxy = webView.navigationDelegate as? WebContentNavigationProxy {
            existingDelegate = existingProxy.wrappedDelegate
        } else {
            existingDelegate = webView.navigationDelegate
        }
        let proxy = WebContentNavigationProxy(
            wrapping: existingDelegate,
            tracker: webContentCrashTracker,
            isWarmRestoreScriptInstalled: { [weak self] targetWebView in
                self?.warmRestoreUserScriptWebView === targetWebView
            },
            onWarmRestoreScriptInstalled: { [weak self] targetWebView in
                self?.warmRestoreUserScriptWebView = targetWebView
            },
            onProcessTerminated: { [weak self] in
                let notifyAndLog = {
                    // Post synchronously on main so StreamingSpeechPlugin aborts any in-flight
                    // capture and invalidates queued inference before webView.reload() starts.
                    NotificationCenter.default.post(
                        name: StreamingSpeechPlugin.webContentProcessDidTerminateNotification,
                        object: nil
                    )
                    let isBackgrounded = UIApplication.shared.applicationState == .background
                    if let footprintMB = Self.currentPhysicalFootprintMB() {
                        os_log(
                            "WKWebContent terminated; app phys_footprint=%.1f MB backgrounded=%{public}@",
                            type: .error,
                            footprintMB,
                            isBackgrounded ? "true" : "false"
                        )
                    } else {
                        os_log(
                            "WKWebContent terminated; app phys_footprint=unavailable backgrounded=%{public}@",
                            type: .error,
                            isBackgrounded ? "true" : "false"
                        )
                    }
                    guard let self else { return }
                    if ResumeSnapshotBridgePolicy.shouldClearCoverOnProcessTermination(isBackgrounded: isBackgrounded) {
                        self.awaitingContentAfterTermination = false
                        self.clearResumeSnapshotCover(reason: .webProcessTerminated)
                    } else {
                        self.awaitingContentAfterTermination = true
                    }
                }
                if Thread.isMainThread {
                    notifyAndLog()
                } else {
                    DispatchQueue.main.sync(execute: notifyAndLog)
                }
            }
        )
        webContentNavigationProxy = proxy
        webView.navigationDelegate = proxy
    }

    private func configureProLifecycleCallbacks() {
        #if canImport(IMCodesProKit)
        IMCodesProLifecycle.shared.onApproveInteractiveQuestion = { request, completion in
            Self.submitInteractiveAskAnswer(
                serverId: request.serverId,
                session: request.sessionName,
                toolUseId: request.toolUseId,
                notifUserId: request.userId,
                notifServerOrigin: request.serverOrigin,
                replyAuth: request.replyAuth,
                answer: request.answer,
                title: request.notificationTitle,
                removeNotificationIdentifier: nil,
                postErrorNotification: false,
                completion: completion
            )
        }
        #endif
    }

    static func isMacDesktopHost(isiOSAppOnMac: Bool, isMacCatalyst: Bool) -> Bool {
        isiOSAppOnMac || isMacCatalyst
    }

    static func shouldApplyDesignedForIpadPageZoom(
        isiOSAppOnMac: Bool,
        isMacCatalyst: Bool,
        isMacIdiom: Bool
    ) -> Bool {
        isiOSAppOnMac || (isMacCatalyst && !isMacIdiom)
    }

    private static func currentMacHostFlags() -> (isMacDesktop: Bool, needsDesignedForIpadPageZoom: Bool) {
        let isiOSAppOnMac: Bool
        if #available(iOS 14.0, *) {
            isiOSAppOnMac = ProcessInfo.processInfo.isiOSAppOnMac
        } else {
            isiOSAppOnMac = false
        }
        #if targetEnvironment(macCatalyst)
        let isMacCatalyst = true
        #else
        let isMacCatalyst = false
        #endif
        let isMacIdiom: Bool
        if #available(iOS 14.0, *) {
            isMacIdiom = UIDevice.current.userInterfaceIdiom == .mac
        } else {
            isMacIdiom = false
        }
        return (
            isMacDesktop: isMacDesktopHost(isiOSAppOnMac: isiOSAppOnMac, isMacCatalyst: isMacCatalyst),
            needsDesignedForIpadPageZoom: shouldApplyDesignedForIpadPageZoom(
                isiOSAppOnMac: isiOSAppOnMac,
                isMacCatalyst: isMacCatalyst,
                isMacIdiom: isMacIdiom
            )
        )
    }

    private func configureMacHostAppearance(webView: WKWebView? = nil) {
        let bg: UIColor = Self.currentMacHostFlags().isMacDesktop
            ? Self.macHostBackgroundColor
            : UIColor { traits in
                traits.userInterfaceStyle == .dark
                    ? Self.macHostBackgroundColor
                    : UIColor(red: 248 / 255, green: 250 / 255, blue: 252 / 255, alpha: 1)
            }
        window?.backgroundColor = bg
        if let rootVC = window?.rootViewController {
            rootVC.view.backgroundColor = bg
        }
        let targetWebView = webView ?? (window?.rootViewController as? CAPBridgeViewController)?.bridge?.webView
        if let targetWebView {
            targetWebView.backgroundColor = bg
            targetWebView.scrollView.backgroundColor = bg
            if #available(iOS 15.0, *) {
                targetWebView.underPageBackgroundColor = bg
            }
        }
    }

    private func captureResumeSnapshotIfNeeded() {
        let isMacDesktop = Self.currentMacHostFlags().isMacDesktop
        guard let vc = window?.rootViewController as? CAPBridgeViewController,
              let webView = vc.bridge?.webView else {
            clearResumeSnapshotCover(reason: .webViewChanged)
            return
        }
        let bounds = webView.bounds
        let webViewKey = ObjectIdentifier(webView).hashValue
        guard let captureResult = resumeSnapshotState.beginOrRetainCapture(
            webViewKey: webViewKey,
            width: Double(bounds.width),
            height: Double(bounds.height),
            isMacDesktop: isMacDesktop
        ) else {
            clearResumeSnapshotCover(reason: isMacDesktop ? .macHost : .geometryChange)
            return
        }
        resumeSnapshotTimeoutWorkItem?.cancel()
        resumeSnapshotTimeoutWorkItem = nil

        if captureResult.reuseExisting, let existingCover = resumeSnapshotCoverView {
            existingCover.layer.removeAllAnimations()
            existingCover.alpha = 1.0
            if existingCover.superview !== vc.view {
                vc.view.insertSubview(existingCover, aboveSubview: webView)
            }
            return
        }

        removeCoverViewImmediately()

        let screenScale = Double(vc.view.window?.screen.scale ?? UIScreen.main.scale)
        let cappedScale = CGFloat(ResumeSnapshotBridgePolicy.cappedSnapshotScale(screenScale))
        let format = UIGraphicsImageRendererFormat()
        format.scale = cappedScale
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(bounds: bounds, format: format)
        var drawComplete = false
        let snapshot = renderer.image { _ in
            drawComplete = webView.drawHierarchy(in: bounds, afterScreenUpdates: false)
        }
        let cgImage = snapshot.cgImage
        guard ResumeSnapshotBridgePolicy.shouldInstallCapturedSnapshot(
            drawComplete: drawComplete,
            hasCGImage: cgImage != nil
        ), let cgImage else {
            clearResumeSnapshotCover(reason: .geometryChange)
            return
        }

        // Convert frame into vc.view coordinates and place immediately above webView inside
        // rootViewController.view so window-level Pro Privacy Lock stays above this cover,
        // and use zero UIImageView subviews so Pro launch splash lookup never replaces it with SplashPro.
        let coverFrame = webView.superview === vc.view
            ? webView.frame
            : webView.convert(bounds, to: vc.view)
        let coverView = ResumeSnapshotCoverView(frame: coverFrame, cgImage: cgImage, scale: cappedScale)
        vc.view.insertSubview(coverView, aboveSubview: webView)
        resumeSnapshotCoverView = coverView
    }

    private func scheduleResumeSnapshotDismissalOnFirstPaint() {
        guard resumeSnapshotState.hasActiveCover, resumeSnapshotCoverView != nil else { return }
        let generation = resumeSnapshotState.activeGeneration
        let waitForReloadContent = awaitingContentAfterTermination
        let timeoutSeconds = ResumeSnapshotBridgePolicy.dismissTimeoutSeconds(
            awaitingContentAfterTermination: waitForReloadContent,
            baseTimeout: Self.resumeSnapshotTimeoutSeconds,
            reloadTimeout: Self.resumeSnapshotPostTerminationTimeoutSeconds
        )

        resumeSnapshotTimeoutWorkItem?.cancel()
        let timeoutItem = DispatchWorkItem { [weak self] in
            self?.awaitingContentAfterTermination = false
            self?.dismissResumeSnapshotCoverIfCurrent(generation: generation, reason: .timeout, animated: true)
        }
        resumeSnapshotTimeoutWorkItem = timeoutItem
        DispatchQueue.main.asyncAfter(deadline: .now() + timeoutSeconds, execute: timeoutItem)

        guard let webView = currentBridgeWebView() else {
            awaitingContentAfterTermination = false
            dismissResumeSnapshotCoverIfCurrent(generation: generation, reason: .webViewChanged, animated: false)
            return
        }

        if #available(iOS 14.0, *) {
            let probeScript = waitForReloadContent
                ? """
                return await new Promise(function(resolve){
                  var deadline = Date.now() + 3600;
                  function isVisibleEl(el){
                    if (!el) return false;
                    var r = el.getBoundingClientRect();
                    if (r.width <= 0 || r.height <= 0) return false;
                    var cs = getComputedStyle(el);
                    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
                  }
                  function ready(){
                    if (window.__imcodesFirstContentReady === true) return true;
                    var candidates = document.querySelectorAll('.chat-virtual-item, [data-chat-empty="true"], .session-list .session-item, .dashboard-page .server-card, .global-task-card, .server-setup-card, .login-card, .login-container input, .auth-screen input');
                    for (var i = 0; i < candidates.length; i++) {
                      if (isVisibleEl(candidates[i])) return true;
                    }
                    return false;
                  }
                  function finish(){
                    requestAnimationFrame(function(){ requestAnimationFrame(function(){ resolve(true); }); });
                  }
                  function check(){
                    if (ready()) { finish(); return; }
                    if (Date.now() >= deadline) { resolve(false); return; }
                    requestAnimationFrame(check);
                  }
                  check();
                });
                """
                : "return await new Promise(function(resolve){ requestAnimationFrame(function(){ requestAnimationFrame(function(){ resolve(true); }); }); });"
            webView.callAsyncJavaScript(
                probeScript,
                arguments: [:],
                in: nil,
                in: .page
            ) { [weak self] result in
                let probe: ResumeSnapshotPaintProbeResult
                switch result {
                case .success(let value):
                    probe = .success((value as? Bool) == true)
                case .failure:
                    probe = .failure
                }
                DispatchQueue.main.async {
                    guard let self else { return }
                    guard ResumeSnapshotBridgePolicy.shouldDismissOnPaintProbe(
                        probe,
                        activeGeneration: self.resumeSnapshotState.activeGeneration,
                        expectedGeneration: generation,
                        hasActiveCover: self.resumeSnapshotState.hasActiveCover
                    ) else {
                        return
                    }
                    self.awaitingContentAfterTermination = false
                    self.dismissResumeSnapshotCoverIfCurrent(generation: generation, reason: .painted, animated: true)
                }
            }
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                self?.awaitingContentAfterTermination = false
                self?.dismissResumeSnapshotCoverIfCurrent(generation: generation, reason: .painted, animated: true)
            }
        }
    }

    private func dismissResumeSnapshotCoverIfCurrent(
        generation: UInt64,
        reason: ResumeSnapshotClearReason,
        animated: Bool
    ) {
        guard resumeSnapshotState.dismissIfCurrent(generation: generation, reason: reason) else { return }
        resumeSnapshotTimeoutWorkItem?.cancel()
        resumeSnapshotTimeoutWorkItem = nil
        guard let coverView = resumeSnapshotCoverView else { return }
        if !animated {
            removeCoverViewImmediately()
            return
        }
        UIView.animate(
            withDuration: Self.resumeSnapshotFadeOutSeconds,
            delay: 0,
            options: [.beginFromCurrentState, .allowUserInteraction],
            animations: {
                coverView.alpha = 0
            },
            completion: { [weak self, weak coverView] _ in
                coverView?.releaseSnapshotBacking()
                coverView?.removeFromSuperview()
                if self?.resumeSnapshotCoverView === coverView {
                    self?.resumeSnapshotCoverView = nil
                }
            }
        )
    }

    private func clearResumeSnapshotCover(reason: ResumeSnapshotClearReason) {
        _ = resumeSnapshotState.forceClear(reason: reason)
        awaitingContentAfterTermination = false
        resumeSnapshotTimeoutWorkItem?.cancel()
        resumeSnapshotTimeoutWorkItem = nil
        removeCoverViewImmediately()
    }

    private func removeCoverViewImmediately() {
        guard let coverView = resumeSnapshotCoverView else { return }
        coverView.layer.removeAllAnimations()
        coverView.releaseSnapshotBacking()
        coverView.removeFromSuperview()
        resumeSnapshotCoverView = nil
    }

    /// Removes the leading/trailing shortcuts-bar button groups -- the
    /// Previous/Next field-navigation chevrons and Done/checkmark button
    /// WebKit draws above the keyboard for any focused text field -- from
    /// every text field in the app's single WKWebView. `UITextInputAssistantItem`
    /// is the Apple-documented, native-only extension point for that bar;
    /// there is no equivalent web/JS API, so this cannot be done from `web/`
    /// itself. This used to run only for the iOS-app-on-Mac idiom, but the
    /// exact same bar shows up identically on a real iPhone/iPad, so it now
    /// always runs.
    private func buildNativeHostSignalScript() -> String {
        let hostFlags = Self.currentMacHostFlags()
        let pageZoomApplied = false
        let scaleMode: String
        if !hostFlags.isMacDesktop {
            scaleMode = "none"
        } else if hostFlags.needsDesignedForIpadPageZoom {
            scaleMode = "designed-for-ipad"
        } else {
            scaleMode = "native-1x"
        }

        var scripts: [String] = []
        if let builtinPublic = Bundle.main.resourceURL?.appendingPathComponent("public"),
           let manifest = Self.readBuildManifest(in: builtinPublic),
           let payloadData = try? JSONSerialization.data(withJSONObject: [
               "buildId": manifest.buildId,
               "buildTime": manifest.buildTime,
               "edition": manifest.edition
           ]),
           let payloadJson = String(data: payloadData, encoding: .utf8) {
            scripts.append("window.__IMCODES_NATIVE_BUILD_INFO__ = \(payloadJson);")
        }
        let hostPayload: [String: Any] = [
            "isMacDesktop": hostFlags.isMacDesktop,
            "pageZoomApplied": pageZoomApplied,
            "scaleMode": scaleMode
        ]
        if let hostData = try? JSONSerialization.data(withJSONObject: hostPayload),
           let hostJson = String(data: hostData, encoding: .utf8) {
            scripts.append("""
            (function(){
              var next = \(hostJson);
              var prev = window.__IMCODES_NATIVE_HOST__;
              window.__IMCODES_NATIVE_HOST__ = next;
              if (!prev || prev.isMacDesktop !== next.isMacDesktop || prev.pageZoomApplied !== next.pageZoomApplied || prev.scaleMode !== next.scaleMode) {
                window.dispatchEvent(new CustomEvent('imcodes:native-host'));
              }
            })();
            """)
        }
        if hostFlags.isMacDesktop {
            scripts.append(Self.buildMacBottomInsetScript(insetPoints: lastMacBottomInsetPt))
        }
        return scripts.joined(separator: "\n")
    }

    private func refreshMacHostSignal(_ webView: WKWebView) {
        self.configureMacHostAppearance(webView: webView)
        self.observeMacWindowBoundsIfNeeded()
        Self.ensureInputChromeSuppressedIfNeeded(for: webView)
        let signalScript = buildNativeHostSignalScript()
        if !signalScript.isEmpty {
            webView.evaluateJavaScript(signalScript, completionHandler: nil)
        }
    }

    private func configureInputChrome(_ webView: WKWebView?) {
        self.configureMacHostAppearance(webView: webView)
        self.installInputChromeObserversIfNeeded()
        self.observeMacWindowBoundsIfNeeded()
        let signalScript = buildNativeHostSignalScript()
        if !signalScript.isEmpty {
            let userScript = WKUserScript(source: signalScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            webView?.configuration.userContentController.addUserScript(userScript)
            webView?.evaluateJavaScript(signalScript, completionHandler: nil)
        }
        guard #available(iOS 14.0, *) else { return }
        Self.ensureInputChromeSuppressedIfNeeded(for: webView)
        webView?.scrollView.keyboardDismissMode = .interactive
        self.configureOuterScrollViewLock(for: webView)
    }

    static func shouldLockOuterWebViewScroll(isMacDesktop: Bool) -> Bool {
        !isMacDesktop
    }

    /// Constrains the root `WKWebView.scrollView` against vertical bounce/rubber-banding and
    /// clamps programmatic/residual pan offsets back to `.zero` on iPhone/iPad without disabling
    /// `isScrollEnabled` (preserving `keyboardDismissMode = .interactive`) or replacing
    /// `scrollView.delegate` (owned by WKWebView/Capacitor), keeping Mac hosts unaffected.
    private func configureOuterScrollViewLock(for webView: WKWebView?) {
        guard let webView else { return }
        guard Self.shouldLockOuterWebViewScroll(isMacDesktop: Self.currentMacHostFlags().isMacDesktop) else {
            webViewScrollOffsetObservation?.invalidate()
            webViewScrollOffsetObservation = nil
            return
        }
        let scrollView = webView.scrollView
        scrollView.bounces = false
        scrollView.alwaysBounceVertical = false
        scrollView.alwaysBounceHorizontal = false
        scrollView.contentInsetAdjustmentBehavior = .never
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            scrollView.topEdgeEffect.isHidden = true
            scrollView.bottomEdgeEffect.isHidden = true
            scrollView.leftEdgeEffect.isHidden = true
            scrollView.rightEdgeEffect.isHidden = true
        }
        #endif
        if abs(scrollView.contentOffset.x) > 0.5 || abs(scrollView.contentOffset.y) > 0.5 {
            isResettingWebViewScrollOffset = true
            scrollView.contentOffset = .zero
            isResettingWebViewScrollOffset = false
        }
        webViewScrollOffsetObservation?.invalidate()
        webViewScrollOffsetObservation = scrollView.observe(\.contentOffset, options: [.new]) { [weak self, weak scrollView] _, _ in
            guard let self, let scrollView, !self.isResettingWebViewScrollOffset else { return }
            guard Self.shouldLockOuterWebViewScroll(isMacDesktop: Self.currentMacHostFlags().isMacDesktop) else { return }
            guard abs(scrollView.contentOffset.x) > 0.5 || abs(scrollView.contentOffset.y) > 0.5 else { return }
            let reset = {
                guard !self.isResettingWebViewScrollOffset else { return }
                self.isResettingWebViewScrollOffset = true
                defer { self.isResettingWebViewScrollOffset = false }
                scrollView.contentOffset = .zero
            }
            if Thread.isMainThread {
                reset()
            } else {
                DispatchQueue.main.async(execute: reset)
            }
        }
    }

    private final class MacEmptyInputAccessoryView: UIView {
        override var intrinsicContentSize: CGSize {
            CGSize(width: UIView.noIntrinsicMetric, height: 0)
        }
    }

    private static var macSuppressedInputClassIds = Set<ObjectIdentifier>()
    private static var macInputAccessoryAssocKey: UInt8 = 0
    private static var suppressedInputChromeWebViewAssocKey: UInt8 = 0

    private static func isInputChromeSuppressed(for webView: WKWebView) -> Bool {
        objc_getAssociatedObject(webView, &suppressedInputChromeWebViewAssocKey) != nil
    }

    /// Runs the one-time `WKWebView` input-chrome suppression sweep and marks `webView` so
    /// subsequent keyboard frame/show/textDidBeginEditing notifications return in O(1) without
    /// traversing hundreds of `WKCompositingView` subviews.
    private static func ensureInputChromeSuppressedIfNeeded(for webView: WKWebView?) {
        guard #available(iOS 14.0, *), let webView else { return }
        if isInputChromeSuppressed(for: webView) {
            return
        }
        clearInputAssistantItems(for: webView)
        installMacEmptyInputAccessoryIfNeeded(for: webView)
    }

    /// Suppresses WebKit's `WKContentView.inputAccessoryView` and `UITextInputAssistantItem`
    /// groups across all iOS/iPadOS/Mac-Designed-for-iPad targets using strictly public UIKit APIs.
    /// - Under `isiOSAppOnMac`, returns a zero-height hidden `MacEmptyInputAccessoryView` so UIKit does
    ///   not raise a bottom bar when `inputAccessoryView` is `nil`.
    /// - On real iPhone/iPad, returns `nil` so WebKit's `⌃ ⌄ ✓` form navigation toolbar above the
    ///   keyboard stays hidden while keeping the native keyboard and predictive text intact.
    static func installMacEmptyInputAccessoryIfNeeded(for webView: WKWebView?) {
        guard #available(iOS 14.0, *), let webView else { return }
        let accSel = #selector(getter: UIResponder.inputAccessoryView)
        let asstSel = #selector(getter: UIResponder.inputAssistantItem)
        guard let baseAccMethod = class_getInstanceMethod(UIView.self, accSel) else { return }
        let baseAccImp = method_getImplementation(baseAccMethod)

        var firstResponderSubview: UIView?
        var didPatchAnyClass = false
        var foundInputAccessoryClass = false
        var visited = Set<ObjectIdentifier>()
        var stack: [UIView] = webView.scrollView.subviews
        while let current = stack.popLast() {
            guard visited.insert(ObjectIdentifier(current)).inserted else { continue }
            if current.isFirstResponder {
                firstResponderSubview = current
            }
            let cls: AnyClass = type(of: current)
            let clsId = ObjectIdentifier(cls)
            if cls !== UIView.self && macSuppressedInputClassIds.contains(clsId) {
                foundInputAccessoryClass = true
            } else if cls !== UIView.self,
                      let accMethod = class_getInstanceMethod(cls, accSel),
                      method_getImplementation(accMethod) != baseAccImp {
                macSuppressedInputClassIds.insert(clsId)
                didPatchAnyClass = true
                foundInputAccessoryClass = true

                let accBlock: @convention(block) (AnyObject) -> UIView? = { responder in
                    guard ProcessInfo.processInfo.isiOSAppOnMac else {
                        return nil
                    }
                    if let existing = objc_getAssociatedObject(responder, &macInputAccessoryAssocKey) as? UIView {
                        return existing
                    }
                    let view = MacEmptyInputAccessoryView(frame: .zero)
                    view.isHidden = true
                    view.isUserInteractionEnabled = false
                    view.backgroundColor = .clear
                    objc_setAssociatedObject(responder, &macInputAccessoryAssocKey, view, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
                    return view
                }
                class_replaceMethod(
                    cls,
                    accSel,
                    imp_implementationWithBlock(accBlock),
                    method_getTypeEncoding(accMethod)
                )

                if let asstMethod = class_getInstanceMethod(cls, asstSel) {
                    let origImp = method_getImplementation(asstMethod)
                    typealias AsstFn = @convention(c) (AnyObject, Selector) -> UITextInputAssistantItem
                    let origFn = unsafeBitCast(origImp, to: AsstFn.self)
                    let asstBlock: @convention(block) (AnyObject) -> UITextInputAssistantItem = { responder in
                        let item = origFn(responder, asstSel)
                        if !item.leadingBarButtonGroups.isEmpty {
                            item.leadingBarButtonGroups = []
                        }
                        if !item.trailingBarButtonGroups.isEmpty {
                            item.trailingBarButtonGroups = []
                        }
                        if !item.allowsHidingShortcuts {
                            item.allowsHidingShortcuts = true
                        }
                        return item
                    }
                    class_replaceMethod(
                        cls,
                        asstSel,
                        imp_implementationWithBlock(asstBlock),
                        method_getTypeEncoding(asstMethod)
                    )
                }
            }
            stack.append(contentsOf: current.subviews)
        }

        if foundInputAccessoryClass {
            objc_setAssociatedObject(
                webView,
                &suppressedInputChromeWebViewAssocKey,
                NSNumber(value: true),
                .OBJC_ASSOCIATION_RETAIN_NONATOMIC
            )
        }

        if didPatchAnyClass {
            clearInputAssistantItems(for: webView)
            firstResponderSubview?.reloadInputViews()
        }
    }

    /// Recursively clears `UITextInputAssistantItem` shortcut bar button groups across
    /// `WKWebView`, its `scrollView`, and all descendant subviews (including `WKContentView`,
    /// which becomes the actual first responder when HTML inputs focus) using public UIKit APIs only.
    static func clearInputAssistantItems(for webView: WKWebView?) {
        guard #available(iOS 14.0, *), let webView else { return }
        var visited = Set<ObjectIdentifier>()
        var stack: [UIView] = [webView, webView.scrollView]
        while let current = stack.popLast() {
            let viewId = ObjectIdentifier(current)
            guard visited.insert(viewId).inserted else { continue }
            let assistant = current.inputAssistantItem
            if !assistant.leadingBarButtonGroups.isEmpty {
                assistant.leadingBarButtonGroups = []
            }
            if !assistant.trailingBarButtonGroups.isEmpty {
                assistant.trailingBarButtonGroups = []
            }
            if !assistant.allowsHidingShortcuts {
                assistant.allowsHidingShortcuts = true
            }
            stack.append(contentsOf: current.subviews)
        }
    }

    /// Computes bottom-docked keyboard / input-assistant overlap in `rootVC.view` points on Mac.
    /// Detached floating IME candidate popups (not touching the bottom edge or narrow width) return `0`.
    static func computeMacBottomOverlapPoints(
        viewBounds: CGRect,
        convertedKeyboardFrame: CGRect,
        bottomEdgeTolerance: CGFloat = 2.0
    ) -> CGFloat {
        guard !viewBounds.isNull, !viewBounds.isInfinite,
              viewBounds.width > 0, viewBounds.height > 0,
              !convertedKeyboardFrame.isNull, !convertedKeyboardFrame.isInfinite,
              convertedKeyboardFrame.width > 0, convertedKeyboardFrame.height > 0 else {
            return 0
        }
        let intersection = viewBounds.intersection(convertedKeyboardFrame)
        guard !intersection.isNull, !intersection.isEmpty,
              intersection.width > 0, intersection.height > 0 else {
            return 0
        }
        guard intersection.maxY >= viewBounds.maxY - bottomEdgeTolerance else {
            return 0
        }
        guard intersection.width >= viewBounds.width * 0.5 else {
            return 0
        }
        let overlap = max(0, viewBounds.maxY - intersection.minY)
        guard overlap >= 1.0, overlap < viewBounds.height * 0.8 else {
            return 0
        }
        return (overlap * 100).rounded() / 100
    }

    static func buildMacBottomInsetScript(insetPoints: Double) -> String {
        let sanitized = insetPoints.isFinite && insetPoints > 0
            ? (insetPoints * 100).rounded() / 100
            : 0
        let formatted = String(format: "%.2f", sanitized)
        return """
        (function(){
          var next = Number(\(formatted));
          var prev = typeof window.__IMCODES_MAC_BOTTOM_INSET__ === 'number' ? window.__IMCODES_MAC_BOTTOM_INSET__ : -1;
          window.__IMCODES_MAC_BOTTOM_INSET__ = next;
          if (Math.abs(prev - next) > 0.01) {
            window.dispatchEvent(new CustomEvent('imcodes:mac-bottom-inset', { detail: { inset: next } }));
          }
        })();
        """
    }

    private func currentBridgeWebView() -> WKWebView? {
        (window?.rootViewController as? CAPBridgeViewController)?.bridge?.webView
    }

    private func publishMacBottomInset(_ insetPoints: Double) {
        let sanitized = insetPoints.isFinite && insetPoints > 0
            ? (insetPoints * 100).rounded() / 100
            : 0
        lastMacBottomInsetPt = sanitized
        guard Self.currentMacHostFlags().isMacDesktop,
              let webView = currentBridgeWebView() else {
            return
        }
        let script = Self.buildMacBottomInsetScript(insetPoints: sanitized)
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private func observeMacWindowBoundsIfNeeded() {
        guard Self.currentMacHostFlags().isMacDesktop,
              let win = window else {
            return
        }
        let winId = ObjectIdentifier(win)
        guard observedWindowId != winId else { return }
        observedWindowId = winId
        windowBoundsObservation?.invalidate()
        windowBoundsObservation = win.observe(\.bounds, options: [.old, .new]) { [weak self] _, change in
            guard change.oldValue?.size != change.newValue?.size else { return }
            DispatchQueue.main.async {
                self?.recomputeAndPublishMacBottomInset()
            }
        }
    }

    private func recomputeAndPublishMacBottomInset() {
        guard Self.currentMacHostFlags().isMacDesktop else { return }
        guard let rootView = window?.rootViewController?.view,
              let win = rootView.window ?? window,
              let screenFrame = lastKeyboardScreenFrame else {
            publishMacBottomInset(0)
            return
        }
        let convertedFrame = rootView.convert(screenFrame, from: win.screen.coordinateSpace)
        let overlapPt = Double(Self.computeMacBottomOverlapPoints(
            viewBounds: rootView.bounds,
            convertedKeyboardFrame: convertedFrame
        ))
        if overlapPt <= 0 {
            lastKeyboardScreenFrame = nil
        }
        publishMacBottomInset(overlapPt)
    }

    private func handleMacKeyboardFrameNotification(_ notification: Notification) {
        guard Self.currentMacHostFlags().isMacDesktop else { return }
        guard let frameValue = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue else {
            return
        }
        lastKeyboardScreenFrame = frameValue.cgRectValue
        recomputeAndPublishMacBottomInset()
    }

    private func installInputChromeObserversIfNeeded() {
        guard keyboardObserverTokens.isEmpty else { return }
        let center = NotificationCenter.default

        let willShow = center.addObserver(
            forName: UIResponder.keyboardWillShowNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let self else { return }
            let webView = self.currentBridgeWebView()
            Self.ensureInputChromeSuppressedIfNeeded(for: webView)
            if let webView, !Self.isInputChromeSuppressed(for: webView) {
                DispatchQueue.main.async { [weak self] in
                    Self.ensureInputChromeSuppressedIfNeeded(for: self?.currentBridgeWebView())
                }
            }
            self.handleMacKeyboardFrameNotification(notification)
        }

        let willChange = center.addObserver(
            forName: UIResponder.keyboardWillChangeFrameNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let self else { return }
            Self.ensureInputChromeSuppressedIfNeeded(for: self.currentBridgeWebView())
            self.handleMacKeyboardFrameNotification(notification)
        }

        let didChange = center.addObserver(
            forName: UIResponder.keyboardDidChangeFrameNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let self else { return }
            Self.ensureInputChromeSuppressedIfNeeded(for: self.currentBridgeWebView())
            self.handleMacKeyboardFrameNotification(notification)
        }

        let willHide = center.addObserver(
            forName: UIResponder.keyboardWillHideNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            self.lastKeyboardScreenFrame = nil
            self.publishMacBottomInset(0)
        }

        let didHide = center.addObserver(
            forName: UIResponder.keyboardDidHideNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            self.lastKeyboardScreenFrame = nil
            self.publishMacBottomInset(0)
        }

        let textFieldBegin = center.addObserver(
            forName: UITextField.textDidBeginEditingNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Self.ensureInputChromeSuppressedIfNeeded(for: self?.currentBridgeWebView())
        }

        let textViewBegin = center.addObserver(
            forName: UITextView.textDidBeginEditingNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Self.ensureInputChromeSuppressedIfNeeded(for: self?.currentBridgeWebView())
        }

        keyboardObserverTokens = [
            willShow,
            willChange,
            didChange,
            willHide,
            didHide,
            textFieldBegin,
            textViewBegin
        ]
    }

    private static func nativeModifierName(for keyCode: UIKeyboardHIDUsage) -> String? {
        switch keyCode {
        case .keyboardLeftControl, .keyboardRightControl:
            return "ctrl"
        case .keyboardLeftAlt, .keyboardRightAlt:
            return "alt"
        case .keyboardLeftShift, .keyboardRightShift:
            return "shift"
        case .keyboardLeftGUI, .keyboardRightGUI:
            return "meta"
        default:
            return nil
        }
    }

    private func forwardNativeModifierPresses(_ presses: Set<UIPress>, phase: String) {
        guard Self.currentMacHostFlags().isMacDesktop else { return }
        guard let webView = (window?.rootViewController as? CAPBridgeViewController)?.bridge?.webView else { return }
        for press in presses {
            guard let key = press.key else { continue }
            var detail: [String: Any] = [
                "source": "native",
                "phase": phase
            ]
            if let modifier = Self.nativeModifierName(for: key.keyCode) {
                detail["modifier"] = modifier
            } else if phase == "down" {
                detail["phase"] = "other"
            } else {
                continue
            }
            guard let data = try? JSONSerialization.data(withJSONObject: detail),
                  let json = String(data: data, encoding: .utf8) else {
                continue
            }
            let script = "window.dispatchEvent(new CustomEvent('imcodes:native-modifier-press', { detail: \(json) }));"
            webView.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        forwardNativeModifierPresses(presses, phase: "down")
        super.pressesBegan(presses, with: event)
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        forwardNativeModifierPresses(presses, phase: "up")
        super.pressesEnded(presses, with: event)
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        forwardNativeModifierPresses(presses, phase: "cancel")
        super.pressesCancelled(presses, with: event)
    }

    enum ResumeSnapshotClearReason: String, Equatable {
        case painted
        case timeout
        case memoryWarning
        case geometryChange
        case webProcessTerminated
        case webViewChanged
        case macHost
    }

    enum ResumeSnapshotPaintProbeResult: Equatable {
        case success(Bool)
        case failure
    }

    struct ResumeSnapshotBridgePolicy {
        static func shouldCaptureSnapshot(isMacDesktop: Bool, width: Double, height: Double) -> Bool {
            !isMacDesktop && width.isFinite && height.isFinite && width > 1 && height > 1
        }

        static func shouldInstallCapturedSnapshot(drawComplete: Bool, hasCGImage: Bool) -> Bool {
            drawComplete && hasCGImage
        }

        static func shouldDismissOnPaintProbe(
            _ probe: ResumeSnapshotPaintProbeResult,
            activeGeneration: UInt64,
            expectedGeneration: UInt64,
            hasActiveCover: Bool
        ) -> Bool {
            guard hasActiveCover, activeGeneration != 0, activeGeneration == expectedGeneration else {
                return false
            }
            switch probe {
            case .success(let confirmed):
                return confirmed
            case .failure:
                return false
            }
        }

        static func cappedSnapshotScale(_ screenScale: Double) -> Double {
            min(max(screenScale.isFinite ? screenScale : 1.0, 1.0), 2.0)
        }

        static func shouldInjectHostSignalOnBecomeActive(
            isMacDesktop: Bool,
            alreadyConfiguredForCurrentWebView: Bool
        ) -> Bool {
            isMacDesktop || !alreadyConfiguredForCurrentWebView
        }

        static func shouldClearOnGeometryChange(
            coverWidth: Double,
            coverHeight: Double,
            currentWidth: Double,
            currentHeight: Double,
            isMacDesktop: Bool
        ) -> Bool {
            isMacDesktop || abs(coverWidth - currentWidth) > 0.5 || abs(coverHeight - currentHeight) > 0.5
        }

        static func shouldClearCoverOnProcessTermination(isBackgrounded: Bool) -> Bool {
            !isBackgrounded
        }

        static func dismissTimeoutSeconds(
            awaitingContentAfterTermination: Bool,
            baseTimeout: TimeInterval,
            reloadTimeout: TimeInterval
        ) -> TimeInterval {
            awaitingContentAfterTermination ? reloadTimeout : baseTimeout
        }

        static func isReloadContentReady(
            explicitFirstContentReady: Bool,
            hasVisibleContentNode: Bool,
            hasShellOnly: Bool
        ) -> Bool {
            if explicitFirstContentReady { return true }
            if hasVisibleContentNode { return true }
            // An empty shell container alone (.chat-view / .session-pane) is NOT ready.
            return false && hasShellOnly
        }
    }

    final class BackgroundTrimTaskState {
        private var currentGeneration: UInt64 = 0
        private var activeTaskId: UIBackgroundTaskIdentifier = .invalid

        var generation: UInt64 { currentGeneration }
        var taskId: UIBackgroundTaskIdentifier { activeTaskId }

        func nextGeneration() -> UInt64 {
            currentGeneration &+= 1
            return currentGeneration
        }

        func bind(generation: UInt64, taskId: UIBackgroundTaskIdentifier) {
            guard generation == currentGeneration else { return }
            activeTaskId = taskId
        }

        func end(expectedGeneration: UInt64? = nil) -> UIBackgroundTaskIdentifier? {
            if let expected = expectedGeneration, expected != currentGeneration {
                return nil
            }
            guard activeTaskId != .invalid else { return nil }
            let id = activeTaskId
            activeTaskId = .invalid
            return id
        }
    }

    final class ResumeSnapshotBridgeState {
        private(set) var activeGeneration: UInt64 = 0
        private(set) var hasActiveCover: Bool = false
        private(set) var activeWebViewKey: Int?
        private(set) var activeWidth: Double = 0
        private(set) var activeHeight: Double = 0
        private(set) var lastClearReason: ResumeSnapshotClearReason?

        func beginOrRetainCapture(
            webViewKey: Int,
            width: Double,
            height: Double,
            isMacDesktop: Bool
        ) -> (generation: UInt64, reuseExisting: Bool)? {
            guard ResumeSnapshotBridgePolicy.shouldCaptureSnapshot(
                isMacDesktop: isMacDesktop,
                width: width,
                height: height
            ) else {
                _ = forceClear(reason: isMacDesktop ? .macHost : .geometryChange)
                return nil
            }
            if hasActiveCover,
               activeWebViewKey == webViewKey,
               !ResumeSnapshotBridgePolicy.shouldClearOnGeometryChange(
                   coverWidth: activeWidth,
                   coverHeight: activeHeight,
                   currentWidth: width,
                   currentHeight: height,
                   isMacDesktop: false
               ) {
                activeGeneration &+= 1
                return (generation: activeGeneration, reuseExisting: true)
            }
            activeGeneration &+= 1
            hasActiveCover = true
            activeWebViewKey = webViewKey
            activeWidth = width
            activeHeight = height
            lastClearReason = nil
            return (generation: activeGeneration, reuseExisting: false)
        }

        func isCurrent(generation: UInt64) -> Bool {
            hasActiveCover && generation == activeGeneration
        }

        func dismissIfCurrent(
            generation: UInt64,
            reason: ResumeSnapshotClearReason = .painted
        ) -> Bool {
            guard isCurrent(generation: generation) else { return false }
            hasActiveCover = false
            activeWebViewKey = nil
            activeWidth = 0
            activeHeight = 0
            lastClearReason = reason
            return true
        }

        func dismissOnPaintProbeIfCurrent(
            generation: UInt64,
            probe: ResumeSnapshotPaintProbeResult
        ) -> Bool {
            guard ResumeSnapshotBridgePolicy.shouldDismissOnPaintProbe(
                probe,
                activeGeneration: activeGeneration,
                expectedGeneration: generation,
                hasActiveCover: hasActiveCover
            ) else {
                return false
            }
            return dismissIfCurrent(generation: generation, reason: .painted)
        }

        @discardableResult
        func forceClear(reason: ResumeSnapshotClearReason) -> Bool {
            let hadCover = hasActiveCover
            activeGeneration &+= 1
            hasActiveCover = false
            activeWebViewKey = nil
            activeWidth = 0
            activeHeight = 0
            lastClearReason = reason
            return hadCover
        }
    }

    final class WebContentTerminationTracker {
        private var timestamps: [TimeInterval] = []
        private let windowSeconds: TimeInterval
        private let maxReloadsInWindow: Int

        init(windowSeconds: TimeInterval = 10.0, maxReloadsInWindow: Int = 2) {
            self.windowSeconds = windowSeconds
            self.maxReloadsInWindow = maxReloadsInWindow
        }

        func shouldReloadAfterTermination(at now: TimeInterval = Date().timeIntervalSince1970) -> Bool {
            timestamps = timestamps.filter { now - $0 <= windowSeconds }
            timestamps.append(now)
            return timestamps.count <= maxReloadsInWindow
        }
    }

    private final class ResumeSnapshotCoverView: UIView {
        init(frame: CGRect, cgImage: CGImage, scale: CGFloat) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            isOpaque = true
            backgroundColor = AppDelegate.macHostBackgroundColor
            autoresizingMask = [.flexibleWidth, .flexibleHeight]
            clipsToBounds = true
            layer.contents = cgImage
            layer.contentsScale = scale
            layer.contentsGravity = .resizeAspectFill
            layer.masksToBounds = true
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        func releaseSnapshotBacking() {
            layer.contents = nil
        }
    }

    struct WarmLaunchDetectionPolicy {
        static let defaultMaxBackgroundAgeSeconds: TimeInterval = 12 * 60 * 60

        static func isWarmRestoreLaunch(
            lastBackgroundAt: TimeInterval?,
            cleanTerminated: Bool,
            now: TimeInterval,
            maxAgeSeconds: TimeInterval = defaultMaxBackgroundAgeSeconds
        ) -> Bool {
            guard !cleanTerminated else { return false }
            guard let lastBackgroundAt, lastBackgroundAt > 0 else { return false }
            let elapsed = now - lastBackgroundAt
            return elapsed >= 0 && elapsed <= maxAgeSeconds
        }
    }

    private final class WebContentNavigationProxy: NSObject, WKNavigationDelegate {
        private static let warmRestoreScriptSource = "window.__imcodesSplashWarmRestore = true;"

        weak var wrappedDelegate: WKNavigationDelegate?
        private let tracker: WebContentTerminationTracker
        private let isWarmRestoreScriptInstalled: ((WKWebView) -> Bool)?
        private let onWarmRestoreScriptInstalled: ((WKWebView) -> Void)?
        private let onProcessTerminated: (() -> Void)?
        private weak var warmRestoreScriptWebView: WKWebView?

        init(
            wrapping delegate: WKNavigationDelegate?,
            tracker: WebContentTerminationTracker,
            isWarmRestoreScriptInstalled: ((WKWebView) -> Bool)? = nil,
            onWarmRestoreScriptInstalled: ((WKWebView) -> Void)? = nil,
            onProcessTerminated: (() -> Void)? = nil
        ) {
            self.wrappedDelegate = delegate
            self.tracker = tracker
            self.isWarmRestoreScriptInstalled = isWarmRestoreScriptInstalled
            self.onWarmRestoreScriptInstalled = onWarmRestoreScriptInstalled
            self.onProcessTerminated = onProcessTerminated
            super.init()
        }

        static func installWarmRestoreUserScriptIfNeeded(
            on webView: WKWebView,
            installedWebView: inout WKWebView?
        ) {
            guard installedWebView !== webView else { return }
            installedWebView = webView
            let userScript = WKUserScript(
                source: warmRestoreScriptSource,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            webView.configuration.userContentController.addUserScript(userScript)
        }

        override func responds(to aSelector: Selector!) -> Bool {
            if aSelector == #selector(WKNavigationDelegate.webViewWebContentProcessDidTerminate(_:)) {
                return true
            }
            if super.responds(to: aSelector) {
                return true
            }
            return wrappedDelegate?.responds(to: aSelector) ?? false
        }

        override func forwardingTarget(for aSelector: Selector!) -> Any? {
            if let wrappedDelegate, wrappedDelegate.responds(to: aSelector) {
                return wrappedDelegate
            }
            return super.forwardingTarget(for: aSelector)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            onProcessTerminated?()
            WKWebsiteDataStore.default().removeData(
                ofTypes: [WKWebsiteDataTypeMemoryCache],
                modifiedSince: .distantPast
            ) {}
            guard tracker.shouldReloadAfterTermination() else {
                os_log("WKWebContent terminated repeatedly; skipping auto-reload to avoid crash loop", type: .error)
                return
            }
            if isWarmRestoreScriptInstalled?(webView) != true {
                Self.installWarmRestoreUserScriptIfNeeded(on: webView, installedWebView: &warmRestoreScriptWebView)
                onWarmRestoreScriptInstalled?(webView)
            }
            if let wrappedDelegate,
               wrappedDelegate.responds(to: #selector(WKNavigationDelegate.webViewWebContentProcessDidTerminate(_:))) {
                wrappedDelegate.webViewWebContentProcessDidTerminate?(webView)
            } else {
                webView.reload()
            }
        }
    }

    private static func currentPhysicalFootprintMB() -> Double? {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.stride / MemoryLayout<integer_t>.stride)
        let result = withUnsafeMutablePointer(to: &info) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { rebound in
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), rebound, &count)
            }
        }
        guard result == KERN_SUCCESS else { return nil }
        return Double(info.phys_footprint) / 1_048_576.0
    }

    private static let nativeBundledBuildIdKey = "imcodes_native_bundled_build_id"
    private static let nativeBundledBuildTimeKey = "imcodes_native_bundled_build_time"
    private static let capgoServerBasePathKey = "serverBasePath"
    private static let capgoFallbackVersionKey = "pastVersion"
    private static let capgoNextVersionKey = "nextVersion"
    private static let capgoLastFailedBundleKey = "CapacitorUpdater.lastFailedBundle"
    private static let capgoLatestNativeBuildKey = "LatestNativeBuildVersion"
    private static let capacitorOtaVersionPrefsKey = "CapacitorStorage.deck_ota_version"
    private static let capgoSnapshotsSubpath = "NoCloud/ionic_built_snapshots"

    struct BuildManifestInfo {
        let buildId: String
        let buildTime: String
        let timestamp: Date
        let edition: String
    }

    static func parseIso8601Date(_ raw: String) -> Date? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: trimmed) {
            return date
        }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: trimmed)
    }

    static func readBuildManifest(in directoryURL: URL?, fileManager: FileManager = .default) -> BuildManifestInfo? {
        guard let directoryURL = directoryURL else { return nil }
        let manifestURL = directoryURL.appendingPathComponent("app-build.json")
        guard fileManager.fileExists(atPath: manifestURL.path),
              let data = try? Data(contentsOf: manifestURL),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        let rawTime = (json["buildTime"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            ?? (json["builtAt"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            ?? ""
        guard let timestamp = parseIso8601Date(rawTime) else {
            return nil
        }
        let edition: String
        if let rawEditionValue = json["edition"] {
            guard let editionString = rawEditionValue as? String,
                  editionString == "public" || editionString == "enterprise" else {
                return nil
            }
            edition = editionString
        } else {
            edition = "public"
        }
        let buildId = (json["buildId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return BuildManifestInfo(buildId: buildId, buildTime: rawTime, timestamp: timestamp, edition: edition)
    }

    @discardableResult
    static func reconcileCachedOtaBundles(
        defaults: UserDefaults = .standard,
        fileManager: FileManager = .default,
        builtinPublicURL: URL? = Bundle.main.resourceURL?.appendingPathComponent("public"),
        libraryURL: URL? = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask).first,
        nativeBuildVersion: String = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "0"
    ) -> Bool {
        guard let builtinManifest = readBuildManifest(in: builtinPublicURL, fileManager: fileManager),
              let libraryURL = libraryURL else {
            return false
        }

        let snapshotsDir = libraryURL.appendingPathComponent(capgoSnapshotsSubpath)

        func isCompatibleAndNewerOtaBundle(_ bundleId: String) -> Bool {
            let trimmed = bundleId.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty || trimmed == "builtin" || trimmed == "unknown" {
                return false
            }
            let bundleDir = snapshotsDir.appendingPathComponent(trimmed)
            let indexURL = bundleDir.appendingPathComponent("index.html")
            guard fileManager.fileExists(atPath: indexURL.path),
                  let otaManifest = readBuildManifest(in: bundleDir, fileManager: fileManager) else {
                return false
            }
            // Allow valid cross-edition OTA bundles (e.g. enterprise bundle on public app shell)
            // even when the app's public builtin has a newer buildTime; enforce timestamp ordering
            // within the same edition so App Store upgrades purge older same-edition snapshots.
            if otaManifest.edition != builtinManifest.edition {
                return true
            }
            return otaManifest.timestamp > builtinManifest.timestamp
        }

        func recordRejectedBundleVersionIfPresent(_ bundleId: String) {
            guard let infoData = defaults.data(forKey: "\(bundleId)_info"),
                  let infoJson = try? JSONSerialization.jsonObject(with: infoData) as? [String: Any],
                  let versionStr = (infoJson["version"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let versionNum = Int(versionStr),
                  versionNum > 0 else {
                return
            }
            let currentStored = Int(defaults.string(forKey: capacitorOtaVersionPrefsKey) ?? "0") ?? 0
            if versionNum > currentStored {
                defaults.set(String(versionNum), forKey: capacitorOtaVersionPrefsKey)
            }
        }

        var didReset = false

        let serverBasePath = defaults.string(forKey: capgoServerBasePathKey) ?? ""
        if !serverBasePath.isEmpty {
            let activeId = URL(fileURLWithPath: serverBasePath).lastPathComponent
            if !isCompatibleAndNewerOtaBundle(activeId) {
                recordRejectedBundleVersionIfPresent(activeId)
                defaults.set("", forKey: capgoServerBasePathKey)
                defaults.set("builtin", forKey: capgoFallbackVersionKey)
                defaults.removeObject(forKey: capgoNextVersionKey)
                defaults.removeObject(forKey: capgoLastFailedBundleKey)
                didReset = true
            }
        }

        if let pastVersion = defaults.string(forKey: capgoFallbackVersionKey),
           !pastVersion.isEmpty,
           pastVersion != "builtin",
           !isCompatibleAndNewerOtaBundle(pastVersion) {
            recordRejectedBundleVersionIfPresent(pastVersion)
            defaults.set("builtin", forKey: capgoFallbackVersionKey)
            didReset = true
        }

        if let nextVersion = defaults.string(forKey: capgoNextVersionKey),
           !nextVersion.isEmpty,
           !isCompatibleAndNewerOtaBundle(nextVersion) {
            recordRejectedBundleVersionIfPresent(nextVersion)
            defaults.removeObject(forKey: capgoNextVersionKey)
            didReset = true
        }

        if fileManager.fileExists(atPath: snapshotsDir.path),
           let entries = try? fileManager.contentsOfDirectory(at: snapshotsDir, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) {
            for entryURL in entries {
                let isDir = (try? entryURL.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                guard isDir else { continue }
                let bundleId = entryURL.lastPathComponent
                if !isCompatibleAndNewerOtaBundle(bundleId) {
                    recordRejectedBundleVersionIfPresent(bundleId)
                    try? fileManager.removeItem(at: entryURL)
                    defaults.removeObject(forKey: "\(bundleId)_info")
                    didReset = true
                }
            }
        }

        defaults.set(builtinManifest.buildId, forKey: nativeBundledBuildIdKey)
        defaults.set(builtinManifest.buildTime, forKey: nativeBundledBuildTimeKey)
        if !nativeBuildVersion.isEmpty && nativeBuildVersion != "0" {
            defaults.set(nativeBuildVersion, forKey: capgoLatestNativeBuildKey)
        }
        defaults.synchronize()
        return didReset
    }

    // ── Interactive Notification Actions (iOS Lock Screen & Apple Watch) ─────

    static let askQuestionCategoryId = "IMCODES_ASK_QUESTION"
    static let askQuestionReplyOnlyCategoryId = "IMCODES_ASK_QUESTION_REPLY"
    static let approveRecommendedActionId = "IMCODES_APPROVE_RECOMMENDED"
    static let viewQuestionActionId = "IMCODES_VIEW_QUESTION"
    static let voiceReplyActionId = "IMCODES_VOICE_REPLY"
    static let directReplyActionId = "IMCODES_DIRECT_REPLY"
    private static let pushReplyLogger = Logger(subsystem: "com.im.codes", category: "PushReply")
    private static let replyStateLock = NSLock()
    private static var activeReplyAuthGeneration: UInt64 = 1
    private static var activeAskAnswerTasks = [ObjectIdentifier: URLSessionDataTask]()

    static func currentReplyAuthGeneration() -> UInt64 {
        replyStateLock.lock()
        defer { replyStateLock.unlock() }
        return activeReplyAuthGeneration
    }

    static func invalidatePendingInteractiveRepliesAndNotifications(clearDelivered: Bool) {
        replyStateLock.lock()
        let tasks = drainAndAdvanceGenerationLocked()
        replyStateLock.unlock()

        for task in tasks {
            task.cancel()
        }
        if clearDelivered {
            let center = UNUserNotificationCenter.current()
            center.removeAllDeliveredNotifications()
            center.removeAllPendingNotificationRequests()
        }
    }

    /// Caller must hold `replyStateLock`.
    fileprivate static func drainAndAdvanceGenerationLocked() -> [URLSessionDataTask] {
        activeReplyAuthGeneration &+= 1
        let tasks = Array(activeAskAnswerTasks.values)
        activeAskAnswerTasks.removeAll()
        return tasks
    }

    fileprivate static func withReplyStateLock<T>(_ body: () -> T) -> T {
        replyStateLock.lock()
        defer { replyStateLock.unlock() }
        return body()
    }

    private static func unregisterActiveAskTask(_ task: URLSessionDataTask) {
        replyStateLock.lock()
        activeAskAnswerTasks.removeValue(forKey: ObjectIdentifier(task))
        replyStateLock.unlock()
    }

    private static func originString(for url: URL) -> String? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }
        var origin = "\(scheme)://\(host)"
        if let port = components.port {
            let isDefaultPort = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
            if !isDefaultPort {
                origin += ":\(port)"
            }
        }
        return origin
    }

    private static func localizedNotificationActionStrings() -> (approve: String, viewQuestion: String, voiceReply: String, reply: String, send: String, placeholder: String, failedTitle: String, failedBody: String) {
        let lang = (Locale.preferredLanguages.first ?? "en").lowercased()
        if lang.hasPrefix("zh-hant") || lang.hasPrefix("zh-tw") || lang.hasPrefix("zh-hk") || lang.hasPrefix("zh-mo") {
            return ("批准推薦", "完整問題", "語音回覆", "回覆", "傳送", "輸入回覆...", "回覆發送失敗", "請打開應用後重試。")
        }
        if lang.hasPrefix("zh") {
            return ("批准推荐", "完整问题", "语音回复", "回复", "发送", "输入回复...", "回复发送失败", "请打开应用后重试。")
        }
        if lang.hasPrefix("ja") {
            return ("Approve Recommended", "全文", "Voice Reply", "Reply", "Send", "Type a reply...", "Reply Failed", "Open IM.codes to retry.")
        }
        if lang.hasPrefix("ko") {
            return ("Approve Recommended", "전체 질문", "Voice Reply", "Reply", "Send", "Type a reply...", "Reply Failed", "Open IM.codes to retry.")
        }
        if lang.hasPrefix("es") {
            return ("Approve Recommended", "Pregunta completa", "Voice Reply", "Reply", "Send", "Type a reply...", "Reply Failed", "Open IM.codes to retry.")
        }
        if lang.hasPrefix("ru") {
            return ("Approve Recommended", "Полный вопрос", "Voice Reply", "Reply", "Send", "Type a reply...", "Reply Failed", "Open IM.codes to retry.")
        }
        return ("Approve Recommended", "Full Question", "Voice Reply", "Reply", "Send", "Type a reply...", "Reply Failed", "Open IM.codes to retry.")
    }

    static func registerInteractiveNotificationCategories() {
        let strings = localizedNotificationActionStrings()
        let approveAction = UNNotificationAction(
            identifier: approveRecommendedActionId,
            title: strings.approve,
            options: [.authenticationRequired]
        )
        let viewQuestionAction = UNNotificationAction(
            identifier: viewQuestionActionId,
            title: strings.viewQuestion,
            options: [.foreground]
        )
        let voiceReplyAction = UNNotificationAction(
            identifier: voiceReplyActionId,
            title: strings.voiceReply,
            options: [.foreground]
        )
        let replyAction = UNTextInputNotificationAction(
            identifier: directReplyActionId,
            title: strings.reply,
            options: [.authenticationRequired],
            textInputButtonTitle: strings.send,
            textInputPlaceholder: strings.placeholder
        )
        let askCategory = UNNotificationCategory(
            identifier: askQuestionCategoryId,
            actions: [approveAction, viewQuestionAction, voiceReplyAction, replyAction],
            intentIdentifiers: [],
            options: []
        )
        let askReplyOnlyCategory = UNNotificationCategory(
            identifier: askQuestionReplyOnlyCategoryId,
            actions: [viewQuestionAction, voiceReplyAction, replyAction],
            intentIdentifiers: [],
            options: []
        )
        UNUserNotificationCenter.current().setNotificationCategories([askCategory, askReplyOnlyCategory])
    }

    private static func handleInteractiveAskQuestionResponse(
        _ response: UNNotificationResponse,
        completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        let serverId = (userInfo["serverId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let session = (userInfo["session"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let toolUseId = (userInfo["toolUseId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let notifUserId = (userInfo["userId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let notifServerOrigin = (userInfo["serverOrigin"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let replyAuth = (userInfo["replyAuth"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        let answer: String
        if response.actionIdentifier == approveRecommendedActionId {
            answer = (userInfo["recommendedAnswer"] as? String) ?? ""
        } else if let textResponse = response as? UNTextInputNotificationResponse {
            answer = textResponse.userText.trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            answer = ""
        }

        let deliveredId = response.notification.request.identifier
        let contentTitle = response.notification.request.content.title
        submitInteractiveAskAnswer(
            serverId: serverId,
            session: session,
            toolUseId: toolUseId,
            notifUserId: notifUserId,
            notifServerOrigin: notifServerOrigin,
            replyAuth: replyAuth,
            answer: answer,
            title: contentTitle,
            removeNotificationIdentifier: deliveredId,
            postErrorNotification: true
        ) { _ in
            completionHandler()
        }
    }

    static func submitInteractiveAskAnswer(
        serverId rawServerId: String,
        session rawSession: String,
        toolUseId rawToolUseId: String,
        notifUserId rawNotifUserId: String,
        notifServerOrigin rawNotifServerOrigin: String,
        replyAuth rawReplyAuth: String,
        answer rawAnswer: String,
        title: String,
        removeNotificationIdentifier: String? = nil,
        postErrorNotification: Bool = false,
        completion: @escaping @Sendable (Bool) -> Void
    ) {
        let serverId = rawServerId.trimmingCharacters(in: .whitespacesAndNewlines)
        let session = rawSession.trimmingCharacters(in: .whitespacesAndNewlines)
        let toolUseId = rawToolUseId.trimmingCharacters(in: .whitespacesAndNewlines)
        let notifUserId = rawNotifUserId.trimmingCharacters(in: .whitespacesAndNewlines)
        let notifServerOrigin = rawNotifServerOrigin.trimmingCharacters(in: .whitespacesAndNewlines)
        let replyAuth = rawReplyAuth.trimmingCharacters(in: .whitespacesAndNewlines)
        let answer = rawAnswer.trimmingCharacters(in: .whitespacesAndNewlines)

        let (capturedGeneration, initialCreds): (UInt64, NotificationReplyCredentials?) = withReplyStateLock {
            (activeReplyAuthGeneration, NotificationReplyAuthStore.loadLocked())
        }
        guard !serverId.isEmpty,
              !session.isEmpty,
              !toolUseId.isEmpty,
              !notifUserId.isEmpty,
              !notifServerOrigin.isEmpty,
              !replyAuth.isEmpty,
              !answer.isEmpty,
              let creds = initialCreds,
              creds.userId == notifUserId,
              let baseURL = URL(string: creds.serverUrl),
              let activeOrigin = originString(for: baseURL),
              let notifOriginUrl = URL(string: notifServerOrigin),
              let normalizedNotifOrigin = originString(for: notifOriginUrl),
              normalizedNotifOrigin == activeOrigin else {
            if postErrorNotification {
                postBackgroundAskAnswerErrorNotification(title: title, serverId: serverId, session: session)
            }
            DispatchQueue.main.async {
                completion(false)
            }
            return
        }

        let endpoint = baseURL
            .appendingPathComponent("api")
            .appendingPathComponent("server")
            .appendingPathComponent(serverId)
            .appendingPathComponent("session")
            .appendingPathComponent("ask-answer")

        let payload: [String: Any] = [
            "sessionName": session,
            "answer": answer,
            "toolUseId": toolUseId,
            "commandId": UUID().uuidString,
            "expectedUserId": creds.userId,
            "expectedServerOrigin": activeOrigin,
            "replyAuth": replyAuth,
        ]
        guard let bodyData = try? JSONSerialization.data(withJSONObject: payload) else {
            if postErrorNotification {
                postBackgroundAskAnswerErrorNotification(title: title, serverId: serverId, session: session)
            }
            DispatchQueue.main.async {
                completion(false)
            }
            return
        }

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(creds.apiKey)", forHTTPHeaderField: "Authorization")
        request.setValue(creds.userId, forHTTPHeaderField: "x-imcodes-expected-user-id")
        request.httpBody = bodyData

        final class FinishState: @unchecked Sendable {
            let lock = NSLock()
            var didFinish = false
            var bgTaskId: UIBackgroundTaskIdentifier = .invalid
        }
        let finishState = FinishState()
        var dataTask: URLSessionDataTask?

        let finishOnce: @Sendable (Bool) -> Void = { confirmed in
            finishState.lock.lock()
            if finishState.didFinish {
                finishState.lock.unlock()
                return
            }
            finishState.didFinish = true
            let taskToEnd = finishState.bgTaskId
            finishState.bgTaskId = .invalid
            finishState.lock.unlock()

            DispatchQueue.main.async {
                completion(confirmed)
                if taskToEnd != .invalid {
                    UIApplication.shared.endBackgroundTask(taskToEnd)
                }
            }
        }

        let startedBgTaskId = UIApplication.shared.beginBackgroundTask(withName: "IMCodesAskAnswer") {
            let taskToCancel: URLSessionDataTask? = withReplyStateLock { dataTask }
            taskToCancel?.cancel()
            finishOnce(false)
        }
        finishState.lock.lock()
        if finishState.didFinish {
            finishState.lock.unlock()
            if startedBgTaskId != .invalid {
                DispatchQueue.main.async {
                    UIApplication.shared.endBackgroundTask(startedBgTaskId)
                }
            }
        } else {
            finishState.bgTaskId = startedBgTaskId
            finishState.lock.unlock()
        }

        // Atomically verify generation & credential match + register + start task inside replyStateLock
        // so logout / account-switch invalidation can never miss a task about to start.
        replyStateLock.lock()
        guard activeReplyAuthGeneration == capturedGeneration,
              let liveCreds = NotificationReplyAuthStore.loadLocked(),
              liveCreds.userId == notifUserId,
              let liveBaseURL = URL(string: liveCreds.serverUrl),
              originString(for: liveBaseURL) == activeOrigin else {
            replyStateLock.unlock()
            finishOnce(false)
            return
        }

        var createdTask: URLSessionDataTask?
        createdTask = URLSession.shared.dataTask(with: request) { data, httpResp, err in
            if let finishedTask = createdTask {
                Self.unregisterActiveAskTask(finishedTask)
            }
            let statusCode = (httpResp as? HTTPURLResponse)?.statusCode ?? 0
            let authStillValid = Self.currentReplyAuthGeneration() == capturedGeneration
            var isConfirmed = false
            if authStillValid, err == nil, (200...299).contains(statusCode), let data,
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let ok = json["ok"] as? Bool,
               ok == true {
                isConfirmed = true
            }
            if isConfirmed {
                if let deliveredId = removeNotificationIdentifier, !deliveredId.isEmpty {
                    UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [deliveredId])
                }
            } else if postErrorNotification && authStillValid && (err as NSError?)?.code != NSURLErrorCancelled {
                Self.pushReplyLogger.error("Background ask-answer failed: status=\(statusCode) err=\(err?.localizedDescription ?? "none")")
                Self.postBackgroundAskAnswerErrorNotification(
                    title: title,
                    serverId: serverId,
                    session: session
                )
            }
            finishOnce(isConfirmed)
        }
        if let createdTask {
            dataTask = createdTask
            activeAskAnswerTasks[ObjectIdentifier(createdTask)] = createdTask
            createdTask.resume()
            replyStateLock.unlock()
        } else {
            replyStateLock.unlock()
            finishOnce(false)
        }
    }

    private static func postBackgroundAskAnswerErrorNotification(title: String, serverId: String, session: String) {
        let strings = localizedNotificationActionStrings()
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? strings.failedTitle : "\(title) · \(strings.failedTitle)"
        content.body = strings.failedBody
        content.sound = .default
        var info: [String: String] = [:]
        if !serverId.isEmpty { info["serverId"] = serverId }
        if !session.isEmpty { info["session"] = session }
        content.userInfo = info
        let req = UNNotificationRequest(
            identifier: "imcodes.ask_answer_err.\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
    }

}

struct NotificationReplyCredentials: Codable {
    let serverUrl: String
    let apiKey: String
    let userId: String
}

enum NotificationReplyAuthStore {
    private static let service = "com.im.codes.push-reply-auth"
    private static let account = "active-account"

    static func normalizeServerUrl(_ raw: String?) -> String? {
        guard let raw else { return nil }
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty,
              components.user == nil,
              components.password == nil else {
            return nil
        }
        if scheme == "https" {
            return trimmed
        }
        #if DEBUG
        if scheme == "http" && (host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]") {
            return trimmed
        }
        #endif
        return nil
    }

    @discardableResult
    static func save(serverUrl: String, apiKey: String, userId: String) -> Bool {
        guard let normalizedUrl = normalizeServerUrl(serverUrl) else { return false }
        let trimmedKey = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedUserId = userId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedKey.isEmpty,
              !trimmedUserId.isEmpty,
              let data = try? JSONEncoder().encode(NotificationReplyCredentials(serverUrl: normalizedUrl, apiKey: trimmedKey, userId: trimmedUserId)) else {
            return false
        }

        var cancelledTasks: [URLSessionDataTask] = []
        var switchedAccountOrServer = false
        let saved: Bool = AppDelegate.withReplyStateLock {
            if let existing = loadLocked(), existing.userId != trimmedUserId || existing.serverUrl != normalizedUrl {
                switchedAccountOrServer = true
                cancelledTasks = AppDelegate.drainAndAdvanceGenerationLocked()
            }

            let baseQuery: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
            ]
            SecItemDelete(baseQuery as CFDictionary)

            var addQuery = baseQuery
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            return SecItemAdd(addQuery as CFDictionary, nil) == errSecSuccess
        }

        for task in cancelledTasks {
            task.cancel()
        }
        if switchedAccountOrServer {
            let center = UNUserNotificationCenter.current()
            center.removeAllDeliveredNotifications()
            center.removeAllPendingNotificationRequests()
        }
        return saved
    }

    static func load() -> NotificationReplyCredentials? {
        return AppDelegate.withReplyStateLock { loadLocked() }
    }

    /// Caller must hold `AppDelegate.replyStateLock`.
    fileprivate static func loadLocked() -> NotificationReplyCredentials? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess,
              let data = result as? Data,
              let creds = try? JSONDecoder().decode(NotificationReplyCredentials.self, from: data),
              let normalizedUrl = normalizeServerUrl(creds.serverUrl),
              !creds.apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !creds.userId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        return NotificationReplyCredentials(
            serverUrl: normalizedUrl,
            apiKey: creds.apiKey.trimmingCharacters(in: .whitespacesAndNewlines),
            userId: creds.userId.trimmingCharacters(in: .whitespacesAndNewlines)
        )
    }

    static func clear() {
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let cancelledTasks: [URLSessionDataTask] = AppDelegate.withReplyStateLock {
            SecItemDelete(baseQuery as CFDictionary)
            return AppDelegate.drainAndAdvanceGenerationLocked()
        }
        for task in cancelledTasks {
            task.cancel()
        }
        let center = UNUserNotificationCenter.current()
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
    }
}

@objc(PushReplyAuthPlugin)
public class PushReplyAuthPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PushReplyAuthPlugin"
    public let jsName = "PushReplyAuth"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "syncAuth", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearAuth", returnType: CAPPluginReturnPromise),
    ]

    @objc func syncAuth(_ call: CAPPluginCall) {
        let serverUrl = call.getString("serverUrl") ?? ""
        let apiKey = call.getString("apiKey") ?? ""
        let userId = call.getString("userId") ?? ""
        let ok = NotificationReplyAuthStore.save(serverUrl: serverUrl, apiKey: apiKey, userId: userId)
        call.resolve(["ok": ok])
    }

    @objc func clearAuth(_ call: CAPPluginCall) {
        NotificationReplyAuthStore.clear()
        call.resolve(["ok": true])
    }
}
