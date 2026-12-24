import Capacitor
import Foundation
import Network
import UIKit

/// Native Capacitor L4 TCP loopback tunnel plugin for iOS.
/// Binds a loopback-only NWListener on 127.0.0.1 (trying optional sticky preferredPorts
/// before falling back to ephemeral port 0) and multiplexes raw TCP connections over a
/// binary WebSocket matching shared/local-tcp-tunnel.ts:
///   [op: u8][connId: u32be][payload...]
@objc(LocalTcpTunnelPlugin)
public class LocalTcpTunnelPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LocalTcpTunnelPlugin"
    public let jsName = "LocalTcpTunnel"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "closeAll", returnType: CAPPluginReturnPromise)
    ]

    private static let maxTunnels = 8
    private static let eventTunnelClosed = "tunnelClosed"

    private let lock = NSLock()
    private var tunnels: [String: LocalTcpTunnelSession] = [:]
    private var destroyed = false
    private var isBackgrounded = false
    private var terminateObserver: NSObjectProtocol?
    private var backgroundObserver: NSObjectProtocol?
    private var foregroundObserver: NSObjectProtocol?
    private var activeObserver: NSObjectProtocol?

    public override func load() {
        super.load()
        if Thread.isMainThread && UIApplication.shared.applicationState == .background {
            lock.lock()
            isBackgrounded = true
            lock.unlock()
        }
        terminateObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willTerminateNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.handleAppTerminating()
        }
        backgroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.handleDidEnterBackground()
        }
        foregroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.handleWillEnterForeground()
        }
        activeObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.handleWillEnterForeground()
        }
    }

    deinit {
        if let observer = terminateObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        if let observer = backgroundObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        if let observer = foregroundObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        if let observer = activeObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        lock.lock()
        destroyed = true
        lock.unlock()
        closeAllInternal(reason: "plugin_deinit", notifyUnexpected: false)
    }

    private func handleAppTerminating() {
        lock.lock()
        destroyed = true
        lock.unlock()
        closeAllInternal(reason: "app_terminating", notifyUnexpected: false)
    }

    private func handleDidEnterBackground() {
        closeAllInternal(reason: "app_backgrounded", notifyUnexpected: true, markBackgrounded: true)
    }

    private func handleWillEnterForeground() {
        lock.lock()
        isBackgrounded = false
        lock.unlock()
    }

    @objc func open(_ call: CAPPluginCall) {
        let rawWsUrl = call.getString("wsUrl") ?? ""
        guard let validatedUrl = LocalTcpTunnelSession.validateWsUrl(rawWsUrl) else {
            call.reject("Invalid tunnel WebSocket URL", "invalid_tunnel_ws_url")
            return
        }

        let rawPreferredPorts = call.getArray("preferredPorts") ?? []
        let preferredPorts = LocalTcpTunnelSession.sanitizePreferredPorts(rawPreferredPorts)

        let tunnelId = UUID().uuidString.lowercased()
        let session: LocalTcpTunnelSession

        lock.lock()
        if destroyed {
            lock.unlock()
            call.reject("Plugin destroyed", "plugin_destroyed")
            return
        }
        if isBackgrounded {
            lock.unlock()
            call.reject("App is in background", "app_backgrounded")
            return
        }
        if tunnels.count >= Self.maxTunnels {
            lock.unlock()
            call.reject("Too many active tunnels", "tunnel_limit_exceeded")
            return
        }
        session = LocalTcpTunnelSession(
            tunnelId: tunnelId,
            wsUrl: validatedUrl,
            preferredPorts: preferredPorts
        ) { [weak self] closedTunnelId, reason in
            self?.handleUnexpectedTunnelClosed(tunnelId: closedTunnelId, reason: reason)
        }
        tunnels[tunnelId] = session
        lock.unlock()

        session.open { [weak self] result in
            switch result {
            case .success(let localPort):
                guard let self = self else {
                    session.close(reason: "plugin_deallocated", notifyUnexpected: false)
                    call.reject("Plugin deallocated", "plugin_destroyed")
                    return
                }
                self.lock.lock()
                let isDestroyed = self.destroyed
                let isBg = self.isBackgrounded
                let stillTracked = self.tunnels[tunnelId] === session
                if (isDestroyed || isBg) && stillTracked {
                    self.tunnels.removeValue(forKey: tunnelId)
                }
                self.lock.unlock()

                if isDestroyed || isBg || !stillTracked || session.isClosed {
                    let abortReason = isBg ? "app_backgrounded" : "tunnel_aborted"
                    session.close(reason: abortReason, notifyUnexpected: false)
                    call.reject(isBg ? "App is in background" : "Tunnel aborted", abortReason)
                    return
                }

                call.resolve([
                    "tunnelId": tunnelId,
                    "localPort": Int(localPort),
                    "localUrl": "http://127.0.0.1:\(localPort)"
                ])
            case .failure(let error):
                self?.lock.lock()
                if self?.tunnels[tunnelId] === session {
                    self?.tunnels.removeValue(forKey: tunnelId)
                }
                self?.lock.unlock()
                session.close(reason: "open_failed", notifyUnexpected: false)
                call.reject(error.localizedDescription, "tunnel_open_failed")
            }
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        let tunnelId = (call.getString("tunnelId") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !tunnelId.isEmpty else {
            call.resolve(["closed": false])
            return
        }

        lock.lock()
        let session = tunnels.removeValue(forKey: tunnelId)
        lock.unlock()

        guard let session = session else {
            call.resolve(["closed": false])
            return
        }
        session.close(reason: "client_closed", notifyUnexpected: false) {
            call.resolve(["closed": true])
        }
    }

    @objc func closeAll(_ call: CAPPluginCall) {
        closeAllInternal(reason: "close_all", notifyUnexpected: false) {
            call.resolve(["closed": true])
        }
    }

    private func closeAllInternal(
        reason: String,
        notifyUnexpected: Bool,
        markBackgrounded: Bool = false,
        completion: (() -> Void)? = nil
    ) {
        lock.lock()
        if markBackgrounded {
            isBackgrounded = true
        }
        let snapshot = Array(tunnels.values)
        tunnels.removeAll()
        lock.unlock()

        if snapshot.isEmpty {
            completion?()
            return
        }

        let group = DispatchGroup()
        for session in snapshot {
            group.enter()
            session.close(reason: reason, notifyUnexpected: notifyUnexpected) {
                group.leave()
            }
        }
        if let completion = completion {
            group.notify(queue: DispatchQueue.global(qos: .userInitiated), execute: completion)
        }
    }

    private func handleUnexpectedTunnelClosed(tunnelId: String, reason: String) {
        lock.lock()
        let isDestroyed = destroyed
        tunnels.removeValue(forKey: tunnelId)
        lock.unlock()

        guard !isDestroyed else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.bridge != nil else { return }
            self.notifyListeners(Self.eventTunnelClosed, data: [
                "tunnelId": tunnelId,
                "reason": reason
            ])
        }
    }
}

private enum TunnelWireOp: UInt8 {
    case open = 0x01
    case opened = 0x02
    case data = 0x03
    case close = 0x04
    case ping = 0x05
    case pong = 0x06

    var isControl: Bool {
        self == .ping || self == .pong
    }
}

private struct ParsedTunnelFrame {
    let op: TunnelWireOp
    let connId: UInt32
    let payload: Data
}

private enum TunnelSessionError: LocalizedError {
    case message(String)

    var errorDescription: String? {
        switch self {
        case .message(let text):
            return text
        }
    }
}

private final class LocalTcpTunnelSession: NSObject {
    static let closeAbort: UInt8 = 0x01
    static let closeDrained: UInt8 = 0x02
    static let headerBytes = 5
    static let maxChunkBytes = 64 * 1024
    static let maxClientFrameBytes = headerBytes + maxChunkBytes
    static let maxStreamsPerSession = 64
    static let maxSocketWriteQueueBytes = 4 * 1024 * 1024
    static let stickyMinPort = 1024
    static let maxPort = 65535
    static let maxPreferredPorts = 16
    static let connectTimeoutSeconds: TimeInterval = 10.0

    static func sanitizePreferredPorts(_ raw: [Any]) -> [UInt16] {
        var result: [UInt16] = []
        var seen = Set<UInt16>()
        for item in raw {
            let number: NSNumber
            if let num = item as? NSNumber {
                number = num
            } else if let intVal = item as? Int {
                number = NSNumber(value: intVal)
            } else {
                continue
            }
            if CFGetTypeID(number) == CFBooleanGetTypeID() {
                continue
            }
            let doubleVal = number.doubleValue
            if !doubleVal.isFinite || floor(doubleVal) != doubleVal {
                continue
            }
            if doubleVal < Double(stickyMinPort) || doubleVal > Double(maxPort) {
                continue
            }
            let port = UInt16(doubleVal)
            if seen.contains(port) {
                continue
            }
            seen.insert(port)
            result.append(port)
            if result.count >= maxPreferredPorts {
                break
            }
        }
        return result
    }
    static let halfCloseDrainTimeoutSeconds: TimeInterval = 30.0
    static let pingIntervalSeconds: TimeInterval = 30.0

    private enum WriteItem {
        case data(Data)
        case eof
    }

    private final class StreamEntry {
        let connId: UInt32
        let connection: NWConnection
        var opened = false
        var localReadEnded = false
        var remoteFinReceived = false
        var remoteWriteEnded = false
        var remoteEofQueued = false
        var closed = false
        var writeQueue: [WriteItem] = []
        var writeQueueBytes = 0
        var writerRunning = false
        var connectTimer: DispatchWorkItem?
        var drainDeadlineTimer: DispatchWorkItem?

        init(connId: UInt32, connection: NWConnection) {
            self.connId = connId
            self.connection = connection
        }
    }

    private final class WsDelegateProxy: NSObject, URLSessionWebSocketDelegate, URLSessionTaskDelegate {
        weak var owner: LocalTcpTunnelSession?

        init(owner: LocalTcpTunnelSession) {
            self.owner = owner
        }

        func urlSession(
            _ session: URLSession,
            webSocketTask: URLSessionWebSocketTask,
            didOpenWithProtocol protocol: String?
        ) {
            owner?.handleWsOpened()
        }

        func urlSession(
            _ session: URLSession,
            webSocketTask: URLSessionWebSocketTask,
            didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
            reason: Data?
        ) {
            owner?.handleWsClosed(reason: "tunnel_ws_closed")
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            didCompleteWithError error: Error?
        ) {
            if error != nil {
                owner?.handleWsClosed(reason: "tunnel_ws_error")
            }
        }
    }

    let tunnelId: String
    private let wsUrl: URL
    private let preferredPorts: [UInt16]
    private var candidatePorts: [UInt16] = [0]
    private var candidateIndex = 0
    private let onUnexpectedClosed: (String, String) -> Void
    private let queue: DispatchQueue

    private var listener: NWListener?
    private var urlSession: URLSession?
    private var wsDelegateProxy: WsDelegateProxy?
    private var wsTask: URLSessionWebSocketTask?
    private var pingTimer: DispatchSourceTimer?
    private var openTimeoutItem: DispatchWorkItem?
    private var openCompletion: ((Result<UInt16, Error>) -> Void)?

    private var listenerReady = false
    private var wsReady = false
    private var openedSuccessfully = false
    private let closeFlagLock = NSLock()
    private var _isClosed = false
    private var unexpectedNotified = false
    private var boundPort: UInt16 = 0
    private var nextConnId: UInt32 = 1
    private var streams: [UInt32: StreamEntry] = [:]

    var isClosed: Bool {
        closeFlagLock.lock()
        let val = _isClosed
        closeFlagLock.unlock()
        return val
    }

    private func setClosedFlag() {
        closeFlagLock.lock()
        _isClosed = true
        closeFlagLock.unlock()
    }

    init(
        tunnelId: String,
        wsUrl: URL,
        preferredPorts: [UInt16] = [],
        onUnexpectedClosed: @escaping (String, String) -> Void
    ) {
        self.tunnelId = tunnelId
        self.wsUrl = wsUrl
        self.preferredPorts = preferredPorts
        self.candidatePorts = preferredPorts + [0]
        self.onUnexpectedClosed = onUnexpectedClosed
        self.queue = DispatchQueue(label: "com.im.codes.LocalTcpTunnel.\(tunnelId)")
        super.init()
    }

    deinit {
        openTimeoutItem?.cancel()
        pingTimer?.cancel()
        listener?.stateUpdateHandler = nil
        listener?.newConnectionHandler = nil
        listener?.cancel()
        wsTask?.cancel(with: .normalClosure, reason: nil)
        wsDelegateProxy?.owner = nil
        urlSession?.invalidateAndCancel()
    }

    static func validateWsUrl(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "ws" || scheme == "wss",
              let host = components.host?.trimmingCharacters(in: .whitespacesAndNewlines),
              !host.isEmpty,
              components.user == nil,
              components.password == nil else {
            return nil
        }
        if let port = components.port, port <= 0 || port > 65535 {
            return nil
        }
        return components.url
    }

    static func packFrame(connId: UInt32, op: TunnelWireOp, payload: Data = Data()) -> Data {
        var frame = Data(capacity: headerBytes + payload.count)
        frame.append(op.rawValue)
        frame.append(UInt8((connId >> 24) & 0xFF))
        frame.append(UInt8((connId >> 16) & 0xFF))
        frame.append(UInt8((connId >> 8) & 0xFF))
        frame.append(UInt8(connId & 0xFF))
        if !payload.isEmpty {
            frame.append(payload)
        }
        return frame
    }

    static func parseFrame(_ raw: Data) -> ParsedTunnelFrame? {
        guard raw.count >= headerBytes, raw.count <= maxClientFrameBytes else {
            return nil
        }
        guard let op = TunnelWireOp(rawValue: raw[raw.startIndex]) else {
            return nil
        }
        let b1 = UInt32(raw[raw.index(raw.startIndex, offsetBy: 1)])
        let b2 = UInt32(raw[raw.index(raw.startIndex, offsetBy: 2)])
        let b3 = UInt32(raw[raw.index(raw.startIndex, offsetBy: 3)])
        let b4 = UInt32(raw[raw.index(raw.startIndex, offsetBy: 4)])
        let connId = (b1 << 24) | (b2 << 16) | (b3 << 8) | b4

        if op.isControl ? connId != 0 : connId == 0 {
            return nil
        }

        let payload = raw.subdata(in: (raw.startIndex + headerBytes)..<raw.endIndex)
        switch op {
        case .open, .opened, .ping, .pong:
            guard payload.isEmpty else { return nil }
        case .close:
            if !(payload.isEmpty || (payload.count == 1 && (payload[payload.startIndex] == closeAbort || payload[payload.startIndex] == closeDrained))) {
                return nil
            }
        case .data:
            guard !payload.isEmpty, payload.count <= maxChunkBytes else { return nil }
        }
        return ParsedTunnelFrame(op: op, connId: connId, payload: payload)
    }

    func open(completion: @escaping (Result<UInt16, Error>) -> Void) {
        queue.async { [weak self] in
            guard let self = self else {
                completion(.failure(TunnelSessionError.message("tunnel_deallocated")))
                return
            }
            guard !self._isClosed else {
                completion(.failure(TunnelSessionError.message("tunnel_closed")))
                return
            }

            self.candidatePorts = self.preferredPorts + [0]
            self.candidateIndex = 0
            self.openCompletion = completion

            let timeoutItem = DispatchWorkItem { [weak self] in
                self?.failPendingOpen(TunnelSessionError.message("tunnel_connect_timeout"))
            }
            self.openTimeoutItem = timeoutItem
            self.queue.asyncAfter(deadline: .now() + Self.connectTimeoutSeconds, execute: timeoutItem)

            let proxy = WsDelegateProxy(owner: self)
            let session = URLSession(configuration: .ephemeral, delegate: proxy, delegateQueue: nil)
            let wsTask = session.webSocketTask(with: self.wsUrl)
            wsTask.maximumMessageSize = 1024 * 1024
            self.wsDelegateProxy = proxy
            self.urlSession = session
            self.wsTask = wsTask

            self.startNextCandidateListener()
            wsTask.resume()
            self.receiveNextWsMessage()
        }
    }

    private func resetListenerStateAndCancel(_ listener: NWListener?) {
        self.listenerReady = false
        self.boundPort = 0
        if let listener = listener {
            listener.stateUpdateHandler = nil
            listener.newConnectionHandler = nil
            listener.cancel()
            if self.listener === listener {
                self.listener = nil
            }
        }
    }

    private func startNextCandidateListener(lastError: Error? = nil) {
        self.listenerReady = false
        self.boundPort = 0
        guard !self._isClosed, !self.openedSuccessfully else {
            return
        }
        guard self.candidateIndex < self.candidatePorts.count else {
            self.failPendingOpen(lastError ?? TunnelSessionError.message("loopback_bind_failed"))
            return
        }

        let candidate = self.candidatePorts[self.candidateIndex]
        self.candidateIndex += 1

        let tcpOptions = NWProtocolTCP.Options()
        tcpOptions.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcpOptions)
        params.allowLocalEndpointReuse = true
        let endpointPort: NWEndpoint.Port = (candidate == 0)
            ? .any
            : (NWEndpoint.Port(rawValue: candidate) ?? .any)
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: endpointPort)

        let listener: NWListener
        do {
            listener = try NWListener(using: params)
        } catch {
            if candidate != 0 && self.candidateIndex < self.candidatePorts.count {
                self.startNextCandidateListener(lastError: error)
            } else {
                self.failPendingOpen(error)
            }
            return
        }

        self.listener = listener

        listener.stateUpdateHandler = { [weak self, weak listener] state in
            guard let self = self, let listener = listener, self.listener === listener else { return }
            switch state {
            case .ready:
                if let port = listener.port?.rawValue, port > 0 {
                    self.boundPort = port
                    self.listenerReady = true
                    self.completePendingOpenIfReady()
                } else if candidate != 0 && self.candidateIndex < self.candidatePorts.count {
                    self.resetListenerStateAndCancel(listener)
                    self.startNextCandidateListener(lastError: TunnelSessionError.message("loopback_port_unavailable"))
                } else {
                    self.failPendingOpen(TunnelSessionError.message("loopback_port_unavailable"))
                }
            case .failed(let error):
                if self.openedSuccessfully {
                    self.closeOnQueue(reason: "loopback_server_error", notifyUnexpected: true)
                } else if candidate != 0 && self.candidateIndex < self.candidatePorts.count {
                    self.resetListenerStateAndCancel(listener)
                    self.startNextCandidateListener(lastError: error)
                } else {
                    self.failPendingOpen(error)
                }
            case .cancelled:
                if self.openedSuccessfully && !self._isClosed {
                    self.closeOnQueue(reason: "loopback_server_closed", notifyUnexpected: true)
                }
            default:
                break
            }
        }

        listener.newConnectionHandler = { [weak self, weak listener] connection in
            guard let self = self, let listener = listener, self.listener === listener else {
                connection.forceCancel()
                return
            }
            self.handleIncomingConnection(connection)
        }

        listener.start(queue: self.queue)
    }

    func close(reason: String, notifyUnexpected: Bool, completion: (() -> Void)? = nil) {
        // Capture self strongly so teardown on `queue` always finishes even after the plugin drops its map reference.
        queue.async {
            self.closeOnQueue(reason: reason, notifyUnexpected: notifyUnexpected)
            if let completion = completion {
                DispatchQueue.global(qos: .userInitiated).async(execute: completion)
            }
        }
    }

    private func completePendingOpenIfReady() {
        guard !self.isClosed, self.listener != nil, self.listenerReady, self.wsReady, self.boundPort > 0 else {
            return
        }
        guard let completion = self.openCompletion else {
            return
        }
        self.openCompletion = nil
        self.openTimeoutItem?.cancel()
        self.openTimeoutItem = nil
        self.openedSuccessfully = true
        let port = self.boundPort
        self.startPingTimer()
        DispatchQueue.global(qos: .userInitiated).async {
            completion(.success(port))
        }
    }

    private func failPendingOpen(_ error: Error) {
        if let completion = self.openCompletion {
            self.openCompletion = nil
            self.closeOnQueue(reason: "tunnel_open_failed", notifyUnexpected: false)
            DispatchQueue.global(qos: .userInitiated).async {
                completion(.failure(error))
            }
        }
    }

    private func handleWsOpened() {
        queue.async { [weak self] in
            guard let self = self, !self._isClosed else { return }
            self.wsReady = true
            self.completePendingOpenIfReady()
        }
    }

    private func handleWsClosed(reason: String) {
        queue.async { [weak self] in
            guard let self = self else { return }
            if self.openedSuccessfully {
                self.closeOnQueue(reason: reason, notifyUnexpected: true)
            } else {
                self.failPendingOpen(TunnelSessionError.message(reason))
            }
        }
    }

    private func startPingTimer() {
        pingTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + Self.pingIntervalSeconds, repeating: Self.pingIntervalSeconds)
        timer.setEventHandler { [weak self] in
            guard let self = self, !self._isClosed, let wsTask = self.wsTask else { return }
            wsTask.sendPing { [weak self] error in
                if error != nil {
                    self?.handleWsClosed(reason: "tunnel_ws_ping_failed")
                }
            }
        }
        pingTimer = timer
        timer.resume()
    }

    private func receiveNextWsMessage() {
        guard let wsTask = self.wsTask else { return }
        wsTask.receive { [weak self] result in
            guard let self = self else { return }
            self.queue.async {
                guard !self._isClosed, self.wsTask === wsTask else { return }
                switch result {
                case .success(let message):
                    switch message {
                    case .data(let data):
                        guard let parsed = Self.parseFrame(data) else {
                            self.closeOnQueue(reason: "invalid_tunnel_frame", notifyUnexpected: true)
                            return
                        }
                        self.handleIncomingFrame(parsed)
                        if !self._isClosed {
                            self.receiveNextWsMessage()
                        }
                    case .string:
                        self.closeOnQueue(reason: "invalid_tunnel_frame", notifyUnexpected: true)
                    @unknown default:
                        self.closeOnQueue(reason: "invalid_tunnel_frame", notifyUnexpected: true)
                    }
                case .failure:
                    self.handleWsClosed(reason: "tunnel_ws_error")
                }
            }
        }
    }

    private func handleIncomingConnection(_ connection: NWConnection) {
        guard !_isClosed, wsReady, streams.count < Self.maxStreamsPerSession,
              let connId = allocateConnId(),
              let wsTask = self.wsTask else {
            connection.forceCancel()
            return
        }

        let entry = StreamEntry(connId: connId, connection: connection)
        streams[connId] = entry

        connection.stateUpdateHandler = { [weak self, weak entry] state in
            guard let self = self, let entry = entry else { return }
            switch state {
            case .failed:
                if !entry.closed && !entry.localReadEnded {
                    self.abortStream(entry, sendRemoteAbort: true)
                }
            case .cancelled:
                if !entry.closed && !entry.localReadEnded {
                    self.abortStream(entry, sendRemoteAbort: true)
                }
            default:
                break
            }
        }

        let connectTimer = DispatchWorkItem { [weak self, weak entry] in
            guard let self = self, let entry = entry else { return }
            if !entry.closed && !entry.opened {
                self.abortStream(entry, sendRemoteAbort: true)
            }
        }
        entry.connectTimer = connectTimer
        queue.asyncAfter(deadline: .now() + Self.connectTimeoutSeconds, execute: connectTimer)

        connection.start(queue: queue)

        let openFrame = Self.packFrame(connId: connId, op: .open)
        wsTask.send(.data(openFrame)) { [weak self, weak entry] error in
            guard let self = self, let entry = entry else { return }
            if error != nil {
                self.queue.async {
                    self.abortStream(entry, sendRemoteAbort: false)
                }
            }
        }
    }

    private func allocateConnId() -> UInt32? {
        for _ in 0..<1024 {
            let candidate = nextConnId
            nextConnId = candidate == UInt32.max ? 1 : candidate &+ 1
            if candidate != 0 && streams[candidate] == nil {
                return candidate
            }
        }
        return nil
    }

    private func handleIncomingFrame(_ parsed: ParsedTunnelFrame) {
        if parsed.op == .ping {
            if !_isClosed, let wsTask = self.wsTask {
                let pongFrame = Self.packFrame(connId: 0, op: .pong)
                wsTask.send(.data(pongFrame)) { _ in }
            }
            return
        }
        if parsed.op == .pong {
            return
        }
        if parsed.op == .open {
            closeOnQueue(reason: "invalid_tunnel_op", notifyUnexpected: true)
            return
        }

        guard let entry = streams[parsed.connId], !entry.closed else {
            return
        }

        switch parsed.op {
        case .opened:
            if !entry.opened {
                entry.opened = true
                entry.connectTimer?.cancel()
                entry.connectTimer = nil
                receiveNextFromConnection(entry)
            }
        case .data:
            guard !entry.remoteFinReceived, !entry.remoteWriteEnded, !entry.remoteEofQueued else { return }
            if entry.writeQueueBytes + parsed.payload.count > Self.maxSocketWriteQueueBytes {
                abortStream(entry, sendRemoteAbort: true)
                return
            }
            entry.writeQueue.append(.data(parsed.payload))
            entry.writeQueueBytes += parsed.payload.count
            if !entry.writerRunning {
                pumpWriteQueue(entry)
            }
        case .close:
            if parsed.payload.count == 1 && parsed.payload[parsed.payload.startIndex] == Self.closeAbort {
                abortStream(entry, sendRemoteAbort: false)
                return
            }
            guard !entry.remoteFinReceived, !entry.remoteWriteEnded, !entry.remoteEofQueued else { return }
            entry.remoteFinReceived = true
            entry.remoteEofQueued = true
            entry.writeQueue.append(.eof)
            enterDrainingStateIfHalfClosed(entry)
            if !entry.closed && !entry.writerRunning {
                pumpWriteQueue(entry)
            }
        case .open, .ping, .pong:
            break
        }
    }

    private func receiveNextFromConnection(_ entry: StreamEntry) {
        guard !_isClosed, !entry.closed, !entry.localReadEnded else { return }
        entry.connection.receive(minimumIncompleteLength: 1, maximumLength: Self.maxChunkBytes) { [weak self, weak entry] data, _, isComplete, error in
            guard let self = self, let entry = entry else { return }
            guard !self._isClosed, !entry.closed else { return }

            if error != nil {
                if !entry.localReadEnded {
                    self.abortStream(entry, sendRemoteAbort: true)
                }
                return
            }

            if let data = data, !data.isEmpty {
                guard let wsTask = self.wsTask else {
                    self.abortStream(entry, sendRemoteAbort: false)
                    return
                }
                let frame = Self.packFrame(connId: entry.connId, op: .data, payload: data)
                wsTask.send(.data(frame)) { [weak self, weak entry] sendError in
                    guard let self = self, let entry = entry else { return }
                    self.queue.async {
                        guard !self._isClosed, !entry.closed else { return }
                        if sendError != nil {
                            self.abortStream(entry, sendRemoteAbort: false)
                            return
                        }
                        if isComplete {
                            self.handleLocalReadCompleted(entry)
                        } else {
                            self.receiveNextFromConnection(entry)
                        }
                    }
                }
                return
            }

            if isComplete {
                self.handleLocalReadCompleted(entry)
            } else {
                self.receiveNextFromConnection(entry)
            }
        }
    }

    private func handleLocalReadCompleted(_ entry: StreamEntry) {
        guard !entry.closed, !entry.localReadEnded else { return }
        entry.localReadEnded = true
        if !_isClosed, let wsTask = self.wsTask {
            let closeFrame = Self.packFrame(connId: entry.connId, op: .close)
            wsTask.send(.data(closeFrame)) { _ in }
        }
        enterDrainingStateIfHalfClosed(entry)
    }

    private func pumpWriteQueue(_ entry: StreamEntry) {
        guard !_isClosed, !entry.closed else {
            entry.writerRunning = false
            return
        }
        guard !entry.writeQueue.isEmpty else {
            entry.writerRunning = false
            enterDrainingStateIfHalfClosed(entry)
            return
        }

        let item = entry.writeQueue.removeFirst()
        entry.writerRunning = true

        switch item {
        case .data(let bytes):
            entry.writeQueueBytes = max(0, entry.writeQueueBytes - bytes.count)
            entry.connection.send(content: bytes, completion: .contentProcessed { [weak self, weak entry] error in
                guard let self = self, let entry = entry else { return }
                self.queue.async {
                    guard !self._isClosed, !entry.closed else {
                        entry.writerRunning = false
                        return
                    }
                    if error != nil {
                        entry.writerRunning = false
                        self.abortStream(entry, sendRemoteAbort: true)
                        return
                    }
                    self.pumpWriteQueue(entry)
                }
            })
        case .eof:
            entry.connection.send(
                content: nil,
                contentContext: .finalMessage,
                isComplete: true,
                completion: .contentProcessed { [weak self, weak entry] _ in
                    guard let self = self, let entry = entry else { return }
                    self.queue.async {
                        entry.remoteWriteEnded = true
                        entry.writerRunning = false
                        self.enterDrainingStateIfHalfClosed(entry)
                    }
                }
            )
        }
    }

    private func enterDrainingStateIfHalfClosed(_ entry: StreamEntry) {
        guard !entry.closed, entry.localReadEnded, entry.remoteFinReceived else {
            return
        }
        if entry.remoteWriteEnded && entry.writeQueue.isEmpty {
            completeCleanStreamClose(entry)
            return
        }
        if entry.drainDeadlineTimer == nil {
            let timer = DispatchWorkItem { [weak self, weak entry] in
                guard let self = self, let entry = entry else { return }
                if !entry.closed {
                    self.abortStream(entry, sendRemoteAbort: true)
                }
            }
            entry.drainDeadlineTimer = timer
            queue.asyncAfter(deadline: .now() + Self.halfCloseDrainTimeoutSeconds, execute: timer)
        }
    }

    private func completeCleanStreamClose(_ entry: StreamEntry) {
        guard !entry.closed else { return }
        entry.closed = true
        entry.connectTimer?.cancel()
        entry.drainDeadlineTimer?.cancel()
        entry.connectTimer = nil
        entry.drainDeadlineTimer = nil
        streams.removeValue(forKey: entry.connId)
        entry.connection.cancel()
    }

    private func abortStream(_ entry: StreamEntry, sendRemoteAbort: Bool) {
        guard !entry.closed else { return }
        entry.closed = true
        entry.connectTimer?.cancel()
        entry.drainDeadlineTimer?.cancel()
        entry.connectTimer = nil
        entry.drainDeadlineTimer = nil
        entry.writeQueue.removeAll()
        entry.writeQueueBytes = 0
        streams.removeValue(forKey: entry.connId)

        if sendRemoteAbort && !_isClosed, let wsTask = self.wsTask {
            let abortFrame = Self.packFrame(
                connId: entry.connId,
                op: .close,
                payload: Data([Self.closeAbort])
            )
            wsTask.send(.data(abortFrame)) { _ in }
        }
        entry.connection.forceCancel()
    }

    private func closeOnQueue(reason: String, notifyUnexpected: Bool) {
        guard !isClosed else { return }
        setClosedFlag()

        openTimeoutItem?.cancel()
        openTimeoutItem = nil
        pingTimer?.cancel()
        pingTimer = nil

        if let pending = openCompletion {
            openCompletion = nil
            DispatchQueue.global(qos: .userInitiated).async {
                pending(.failure(TunnelSessionError.message(reason)))
            }
        }

        let currentStreams = Array(streams.values)
        for entry in currentStreams {
            abortStream(entry, sendRemoteAbort: false)
        }
        streams.removeAll()

        resetListenerStateAndCancel(listener)

        let task = wsTask
        wsTask = nil
        task?.cancel(with: .normalClosure, reason: nil)

        wsDelegateProxy?.owner = nil
        wsDelegateProxy = nil
        let session = urlSession
        urlSession = nil
        session?.invalidateAndCancel()

        if notifyUnexpected && openedSuccessfully && !unexpectedNotified {
            unexpectedNotified = true
            onUnexpectedClosed(tunnelId, reason)
        }
    }
}
