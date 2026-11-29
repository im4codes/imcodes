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

    private final class ProbeState: @unchecked Sendable {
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

        func timeoutIfPending() {
            _ = completeIfFirst(eligible: false)
        }

        var result: Bool {
            lock.lock()
            defer { lock.unlock() }
            return eligible
        }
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
        let state = ProbeState()

        monitor.pathUpdateHandler = { path in
            if state.completeIfFirst(eligible: Self.isNetworkPathEligible(path)) {
                monitor.cancel()
            }
        }
        monitor.start(queue: queue)

        _ = state.semaphore.wait(timeout: .now() + timeout)
        state.timeoutIfPending()
        monitor.cancel()
        return state.result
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
