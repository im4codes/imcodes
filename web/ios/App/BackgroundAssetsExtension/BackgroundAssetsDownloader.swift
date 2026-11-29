import BackgroundAssets
import ExtensionFoundation
import Foundation
import Network
import StoreKit

@main
struct BackgroundAssetsDownloader: StoreDownloaderExtension {
    static let speechAssetPackID = "com.im.codes.speech.qwen3-asr-0.6b-mlx-4bit"
    static let minimumAvailableDiskBytes: Int64 = 1_500_000_000
    static let networkProbeTimeout: DispatchTimeInterval = .milliseconds(1500)

    fileprivate final class ProbeState: @unchecked Sendable {
        private let lock = NSLock()
        private var finished = false
        private var eligible = false
        let semaphore = DispatchSemaphore(value: 0)

        func completeIfFirst(eligible value: Bool) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard !finished else { return false }
            finished = true
            eligible = value
            semaphore.signal()
            return true
        }

        func markTimedOut() {
            lock.lock()
            defer { lock.unlock() }
            finished = true
            eligible = false
        }

        var result: Bool {
            lock.lock()
            defer { lock.unlock() }
            return eligible
        }
    }

    static func awaitNetworkProbe(
        timeout: DispatchTimeInterval = networkProbeTimeout,
        start: (@Sendable @escaping (_ eligible: Bool) -> Void) -> Void,
        cancel: () -> Void
    ) -> Bool {
        let state = ProbeState()
        defer { cancel() }

        start { eligible in
            _ = state.completeIfFirst(eligible: eligible)
        }

        guard state.semaphore.wait(timeout: .now() + timeout) == .success else {
            state.markTimedOut()
            return false
        }
        return state.result
    }

    static func isTargetAssetPack(_ assetPackID: String) -> Bool {
        assetPackID == speechAssetPackID
    }

    static func isNetworkPathEligible(_ path: NWPath) -> Bool {
        path.status == .satisfied
            && path.usesInterfaceType(.wifi)
            && !path.isExpensive
            && !path.isConstrained
    }

    static func hasSufficientDiskSpace(
        homeDirectoryPath: String = NSHomeDirectory(),
        minimumBytes: Int64 = minimumAvailableDiskBytes
    ) -> Bool {
        let homeURL = URL(fileURLWithPath: homeDirectoryPath, isDirectory: true)
        guard let values = try? homeURL.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]),
              let available = values.volumeAvailableCapacityForImportantUsage else {
            return false
        }
        return available >= minimumBytes
    }

    static func isUnmeteredWifiConnected(timeout: DispatchTimeInterval = networkProbeTimeout) -> Bool {
        let monitor = NWPathMonitor()
        let queue = DispatchQueue(label: "com.im.codes.ba.wifi-probe")
        return awaitNetworkProbe(
            timeout: timeout,
            start: { complete in
                monitor.pathUpdateHandler = { path in
                    complete(Self.isNetworkPathEligible(path))
                }
                monitor.start(queue: queue)
            },
            cancel: {
                monitor.cancel()
            }
        )
    }

    func shouldDownload(_ assetPack: AssetPack) -> Bool {
        guard Self.isTargetAssetPack(assetPack.id) else {
            return false
        }
        guard Self.hasSufficientDiskSpace() else {
            return false
        }
        guard Self.isUnmeteredWifiConnected() else {
            return false
        }
        return true
    }
}
