import AudioToolbox
import AVFoundation
import CoreAudio
import CoreMedia
import Foundation
import IOKit
import Metal
import Qwen3ASR

private let outputLock = NSLock()

func emitJson(_ dict: [String: Any]) {
    outputLock.lock()
    defer { outputLock.unlock() }
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
       let str = String(data: data, encoding: .utf8) {
        print(str)
        fflush(stdout)
    }
}

func currentArch() -> String {
    #if arch(arm64)
    return "arm64"
    #elseif arch(x86_64)
    return "x86_64"
    #else
    return "unknown"
    #endif
}

func hasAvailableMetallib() -> Bool {
    let fm = FileManager.default
    var searchDirs: [URL] = []
    if let execURL = Bundle.main.executableURL?.resolvingSymlinksInPath() {
        searchDirs.append(execURL.deletingLastPathComponent())
    }
    if let arg0 = CommandLine.arguments.first, !arg0.isEmpty {
        let argURL = URL(fileURLWithPath: arg0).resolvingSymlinksInPath()
        searchDirs.append(argURL.deletingLastPathComponent())
    }
    for dir in searchDirs {
        let candidates = [
            dir.appendingPathComponent("mlx.metallib"),
            dir.appendingPathComponent("Resources/mlx.metallib"),
            dir.appendingPathComponent("default.metallib"),
            dir.appendingPathComponent("Resources/default.metallib"),
            dir.appendingPathComponent("mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib"),
        ]
        if candidates.contains(where: { fm.isReadableFile(atPath: $0.path) }) {
            return true
        }
    }
    return false
}

func probePayload() -> [String: Any] {
    #if arch(arm64)
    let device = MTLCreateSystemDefaultDevice()
    let hasDevice = device != nil
    let hasMetallib = hasAvailableMetallib()
    return [
        "mlxSupported": hasDevice && hasMetallib,
        "metalSupported": hasDevice,
        "metallibAvailable": hasMetallib,
        "arch": currentArch(),
        "metalDevice": device?.name as Any? ?? NSNull(),
    ]
    #else
    return [
        "mlxSupported": false,
        "metalSupported": false,
        "metallibAvailable": false,
        "arch": currentArch(),
        "metalDevice": NSNull(),
    ]
    #endif
}

func requestMicIfNeeded() -> AVAuthorizationStatus {
    let current = AVCaptureDevice.authorizationStatus(for: .audio)
    if current != .notDetermined {
        return current
    }
    let sem = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .audio) { _ in
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + .seconds(30))
    return AVCaptureDevice.authorizationStatus(for: .audio)
}

private func audioDeviceTransportType(_ deviceID: AudioDeviceID) -> UInt32? {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyTransportType,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var transport: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    let status = AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &transport)
    return status == noErr ? transport : nil
}

private func physicalTransportPriority(_ transport: UInt32) -> Int? {
    switch transport {
    case kAudioDeviceTransportTypeBuiltIn:
        return 0
    case kAudioDeviceTransportTypeUSB:
        return 1
    case kAudioDeviceTransportTypeThunderbolt:
        return 2
    case kAudioDeviceTransportTypeDisplayPort:
        return 3
    case kAudioDeviceTransportTypeHDMI:
        return 4
    case kAudioDeviceTransportTypePCI:
        return 5
    case kAudioDeviceTransportTypeFireWire:
        return 6
    case kAudioDeviceTransportTypeAVB:
        return 7
    default:
        return nil
    }
}

private func isAudioDeviceAlive(_ deviceID: AudioDeviceID) -> Bool {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyDeviceIsAlive,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var alive: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    let status = AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &alive)
    return status == noErr && alive != 0
}

private func audioDeviceInputChannelCount(_ deviceID: AudioDeviceID) -> Int {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: kAudioDevicePropertyScopeInput,
        mElement: kAudioObjectPropertyElementMain
    )
    var dataSize: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(deviceID, &addr, 0, nil, &dataSize) == noErr,
          dataSize >= UInt32(MemoryLayout<AudioBufferList>.size) else {
        return 0
    }
    let raw = UnsafeMutableRawPointer.allocate(
        byteCount: Int(dataSize),
        alignment: MemoryLayout<AudioBufferList>.alignment
    )
    defer { raw.deallocate() }
    var size = dataSize
    guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, raw) == noErr else {
        return 0
    }
    let abl = raw.assumingMemoryBound(to: AudioBufferList.self)
    return UnsafeMutableAudioBufferListPointer(abl).reduce(0) { $0 + Int($1.mNumberChannels) }
}

func isMacBookClamshellClosed() -> Bool {
    guard let matching = IOServiceMatching("IOPMrootDomain") else {
        return false
    }
    let service = IOServiceGetMatchingService(kIOMainPortDefault, matching)
    guard service != IO_OBJECT_NULL else {
        return false
    }
    defer { IOObjectRelease(service) }
    guard let prop = IORegistryEntryCreateCFProperty(
        service,
        "AppleClamshellState" as CFString,
        kCFAllocatorDefault,
        0
    ) else {
        return false
    }
    return (prop.takeRetainedValue() as? Bool) == true
}

private func isPhysicalInputDevice(_ deviceID: AudioDeviceID, excludeBuiltIn: Bool = false) -> Int? {
    guard deviceID != kAudioObjectUnknown,
          isAudioDeviceAlive(deviceID),
          audioDeviceInputChannelCount(deviceID) > 0,
          let transport = audioDeviceTransportType(deviceID) else {
        return nil
    }
    if excludeBuiltIn && transport == kAudioDeviceTransportTypeBuiltIn {
        return nil
    }
    return physicalTransportPriority(transport)
}

private func audioDeviceStringProperty(_ deviceID: AudioDeviceID, selector: AudioObjectPropertySelector) -> String? {
    var addr = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let status = AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &value)
    guard status == noErr, let cfStr = value?.takeRetainedValue() else {
        return nil
    }
    return cfStr as String
}

private let transportTypeContinuityCaptureWired: UInt32 = 0x63637764 // 'ccwd'
private let transportTypeContinuityCaptureWireless: UInt32 = 0x6363776C // 'ccwl'
private let transportTypeAirPlay: UInt32 = 0x61697270 // 'airp'

func isRestrictedAudioTransport(_ transport: UInt32?) -> Bool {
    guard let transport else { return false }
    return transport == kAudioDeviceTransportTypeVirtual
        || transport == transportTypeContinuityCaptureWired
        || transport == transportTypeContinuityCaptureWireless
        || transport == transportTypeAirPlay
}

func isContinuityAudioDevice(
    uid: String,
    modelUID: String?,
    transport: UInt32?,
    isPhysical: Bool,
    isContinuityCameraType: Bool = false
) -> Bool {
    if transport == transportTypeContinuityCaptureWired || transport == transportTypeContinuityCaptureWireless {
        return true
    }
    if isContinuityCameraType {
        return true
    }
    if !isPhysical, let model = modelUID?.lowercased() {
        if model.contains("continuity") || model.contains("iphone") || model.contains("ipad") {
            return true
        }
    }
    _ = uid
    return false
}

private func isContinuityCameraCaptureDevice(uid: String) -> Bool {
    if #available(macOS 14.0, *) {
        return AVCaptureDevice(uniqueID: uid)?.deviceType == .continuityCamera
    }
    return false
}

private func transportTypeName(_ transport: UInt32?) -> String {
    guard let transport else { return "other" }
    switch transport {
    case kAudioDeviceTransportTypeBuiltIn:
        return "builtin"
    case kAudioDeviceTransportTypeUSB:
        return "usb"
    case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE:
        return "bluetooth"
    case transportTypeContinuityCaptureWired, transportTypeContinuityCaptureWireless:
        return "continuity"
    case transportTypeAirPlay:
        return "airplay"
    case kAudioDeviceTransportTypeThunderbolt:
        return "thunderbolt"
    case kAudioDeviceTransportTypeDisplayPort:
        return "displayport"
    case kAudioDeviceTransportTypeHDMI:
        return "hdmi"
    case kAudioDeviceTransportTypePCI:
        return "pci"
    case kAudioDeviceTransportTypeFireWire:
        return "firewire"
    case kAudioDeviceTransportTypeAVB:
        return "avb"
    case kAudioDeviceTransportTypeAggregate:
        return "aggregate"
    case kAudioDeviceTransportTypeVirtual:
        return "virtual"
    default:
        return "other"
    }
}

private func allAudioDeviceIDs() -> [AudioDeviceID] {
    let systemObject = AudioObjectID(kAudioObjectSystemObject)
    var devicesAddr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var dataSize: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(systemObject, &devicesAddr, 0, nil, &dataSize) == noErr,
          dataSize > 0 else {
        return []
    }
    let count = Int(dataSize) / MemoryLayout<AudioDeviceID>.stride
    var deviceIDs = [AudioDeviceID](repeating: kAudioObjectUnknown, count: count)
    var mutableSize = dataSize
    guard AudioObjectGetPropertyData(systemObject, &devicesAddr, 0, nil, &mutableSize, &deviceIDs) == noErr else {
        return []
    }
    return deviceIDs
}

private func defaultInputDeviceID() -> AudioDeviceID {
    let systemObject = AudioObjectID(kAudioObjectSystemObject)
    var defaultAddr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var defaultID: AudioDeviceID = kAudioObjectUnknown
    var defaultSize = UInt32(MemoryLayout<AudioDeviceID>.size)
    if AudioObjectGetPropertyData(systemObject, &defaultAddr, 0, nil, &defaultSize, &defaultID) == noErr {
        return defaultID
    }
    return kAudioObjectUnknown
}

func listAliveInputDevices() -> [[String: Any]] {
    let defaultID = defaultInputDeviceID()
    let clamshellClosed = isMacBookClamshellClosed()
    var result: [[String: Any]] = []
    for deviceID in allAudioDeviceIDs() {
        guard deviceID != kAudioObjectUnknown,
              isAudioDeviceAlive(deviceID),
              audioDeviceInputChannelCount(deviceID) > 0,
              let uid = audioDeviceStringProperty(deviceID, selector: kAudioDevicePropertyDeviceUID)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
              !uid.isEmpty else {
            continue
        }
        let name = audioDeviceStringProperty(deviceID, selector: kAudioObjectPropertyName)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let modelUID = audioDeviceStringProperty(deviceID, selector: kAudioDevicePropertyModelUID)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let transport = audioDeviceTransportType(deviceID)
        let isPhysical = transport.flatMap(physicalTransportPriority) != nil
        let isContinuity = isContinuityAudioDevice(
            uid: uid,
            modelUID: modelUID,
            transport: transport,
            isPhysical: isPhysical,
            isContinuityCameraType: isContinuityCameraCaptureDevice(uid: uid)
        )
        let transportName = isContinuity ? "continuity" : transportTypeName(transport)
        result.append([
            "uid": uid,
            "name": (name?.isEmpty == false ? name! : uid),
            "transport": transportName,
            "isDefault": deviceID == defaultID,
            "isPhysical": isPhysical && !isContinuity && !isRestrictedAudioTransport(transport),
            "clamshellClosed": clamshellClosed,
        ])
    }
    return result
}

struct CaptureDeviceCandidate: Equatable {
    let uid: String
    let name: String
    let transport: UInt32?
    let isDefault: Bool
    let isPhysical: Bool
    let isVirtual: Bool
    let isBuiltIn: Bool
    let isContinuity: Bool
    let isAirPlay: Bool

    init(
        uid: String,
        name: String,
        transport: UInt32?,
        isDefault: Bool,
        isPhysical: Bool,
        isVirtual: Bool,
        isBuiltIn: Bool,
        isContinuity: Bool = false,
        isAirPlay: Bool = false
    ) {
        self.uid = uid
        self.name = name
        self.transport = transport
        self.isDefault = isDefault
        self.isPhysical = isPhysical
        self.isVirtual = isVirtual
        self.isBuiltIn = isBuiltIn
        self.isContinuity = isContinuity
        self.isAirPlay = isAirPlay
    }
}

private func isRestrictedAutoOrFallback(_ candidate: CaptureDeviceCandidate) -> Bool {
    return candidate.isVirtual
        || candidate.isContinuity
        || candidate.isAirPlay
        || isRestrictedAudioTransport(candidate.transport)
}

private func isBluetoothTransport(_ transport: UInt32?) -> Bool {
    return transport == kAudioDeviceTransportTypeBluetooth
        || transport == kAudioDeviceTransportTypeBluetoothLE
}

let captureStartupNoBufferWatchdogSeconds: TimeInterval = 2.8
let captureDeviceUnhealthyCooldownSeconds: TimeInterval = 60.0

final class CaptureDeviceHealthTracker {
    private let lock = NSLock()
    private let cooldownSeconds: TimeInterval
    private var unhealthyUntilByUID: [String: Date] = [:]
    private var lastRequestedUID: String?

    init(cooldownSeconds: TimeInterval = captureDeviceUnhealthyCooldownSeconds) {
        self.cooldownSeconds = cooldownSeconds
    }

    func prepareForRequest(requestedUID: String?, now: Date = Date()) -> Set<String> {
        let normalized = requestedUID?.trimmingCharacters(in: .whitespacesAndNewlines)
        let explicitUID: String? = (normalized?.isEmpty == false && normalized!.lowercased() != "auto")
            ? normalized
            : nil
        let key = explicitUID?.lowercased() ?? "auto"
        lock.lock()
        defer { lock.unlock() }
        if let prev = lastRequestedUID, prev != key {
            unhealthyUntilByUID.removeAll()
        }
        lastRequestedUID = key
        unhealthyUntilByUID = unhealthyUntilByUID.filter { $0.value > now }
        var excluded = Set(unhealthyUntilByUID.keys)
        if let explicitUID {
            // Never skip a device explicitly selected by the user because of a prior cooldown.
            excluded = excluded.filter { $0.caseInsensitiveCompare(explicitUID) != .orderedSame }
        }
        return excluded
    }

    func markUnhealthy(uid: String, now: Date = Date()) {
        guard !uid.isEmpty else { return }
        lock.lock()
        unhealthyUntilByUID[uid] = now.addingTimeInterval(cooldownSeconds)
        lock.unlock()
    }

    func clearAll() {
        lock.lock()
        unhealthyUntilByUID.removeAll()
        lock.unlock()
    }
}

func normalizeExplicitDeviceUID(_ requestedUID: String?) -> String? {
    let normalized = requestedUID?.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let normalized, !normalized.isEmpty, normalized.lowercased() != "auto" else {
        return nil
    }
    return normalized
}

func resolveMissingCandidatesMessage(requestedUID: String, devices: [CaptureDeviceCandidate]) -> String {
    let label = devices.first(where: { $0.uid == requestedUID })?.name ?? requestedUID
    return "\(label): requested audio input device unavailable"
}

func formatExhaustedCaptureFailureMessage(
    explicitUID: String?,
    explicitFailureReason: String?,
    lastFailureReason: String?
) -> String {
    let fallback = lastFailureReason?.trimmingCharacters(in: .whitespacesAndNewlines)
    let nonEmptyFallback = (fallback?.isEmpty == false) ? fallback : nil
    if let explicitReason = explicitFailureReason?.trimmingCharacters(in: .whitespacesAndNewlines),
       !explicitReason.isEmpty {
        if let nonEmptyFallback, nonEmptyFallback != explicitReason {
            return "\(explicitReason); fallback failed: \(nonEmptyFallback)"
        }
        return explicitReason
    }
    if let explicitUID = normalizeExplicitDeviceUID(explicitUID) {
        let base = "\(explicitUID): requested audio input device unavailable"
        if let nonEmptyFallback, nonEmptyFallback != base {
            return "\(base); fallback failed: \(nonEmptyFallback)"
        }
        return base
    }
    return nonEmptyFallback ?? "Audio capture session failed to start"
}

func orderCaptureDeviceCandidates(
    _ devices: [CaptureDeviceCandidate],
    requestedUID: String?,
    clamshellClosed: Bool,
    excludingUIDs: Set<String> = []
) -> [CaptureDeviceCandidate] {
    let explicitUID = normalizeExplicitDeviceUID(requestedUID)

    var seen = Set<String>()
    var ordered: [CaptureDeviceCandidate] = []
    func appendUnique(_ candidate: CaptureDeviceCandidate, allowExcluded: Bool = false) {
        guard !candidate.uid.isEmpty,
              allowExcluded || !excludingUIDs.contains(candidate.uid),
              seen.insert(candidate.uid).inserted else {
            return
        }
        ordered.append(candidate)
    }

    let eligibleNonBuiltIn: (CaptureDeviceCandidate) -> Bool = { candidate in
        !clamshellClosed || !candidate.isBuiltIn
    }

    let appendDefaultPhysical = { (skipUID: String?) in
        if let defaultPhysical = devices.first(where: {
            $0.uid != skipUID
                && $0.isDefault
                && $0.isPhysical
                && !isRestrictedAutoOrFallback($0)
                && eligibleNonBuiltIn($0)
                && !excludingUIDs.contains($0.uid)
        }) {
            appendUnique(defaultPhysical)
        }
    }

    let appendOtherExternalPhysical = { (skipUID: String?) in
        let sortedPhysical = devices
            .filter {
                $0.uid != skipUID
                    && !$0.isBuiltIn
                    && $0.isPhysical
                    && !isRestrictedAutoOrFallback($0)
                    && !excludingUIDs.contains($0.uid)
            }
            .sorted { lhs, rhs in
                let lp = lhs.transport.flatMap(physicalTransportPriority) ?? Int.max
                let rp = rhs.transport.flatMap(physicalTransportPriority) ?? Int.max
                if lp != rp { return lp < rp }
                return lhs.uid < rhs.uid
            }
        for candidate in sortedPhysical {
            appendUnique(candidate)
        }
    }

    let appendOpenLidBuiltIn = { (skipUID: String?) in
        if !clamshellClosed {
            for candidate in devices where candidate.uid != skipUID
                && candidate.isBuiltIn
                && !isRestrictedAutoOrFallback(candidate)
                && !excludingUIDs.contains(candidate.uid) {
                appendUnique(candidate)
            }
        }
    }

    // Explicit device selection: always try the requested device first (never skipped by
    // cooldown, even if Continuity/AirPlay/Bluetooth/Virtual/clamshell-BuiltIn), and only
    // fall back to other healthy local physical microphones.
    if let explicitUID {
        if let requested = devices.first(where: { $0.uid == explicitUID }) {
            appendUnique(requested, allowExcluded: true)
        }
        appendDefaultPhysical(explicitUID)
        appendOtherExternalPhysical(explicitUID)
        appendOpenLidBuiltIn(explicitUID)
        return ordered
    }

    // Auto selection order:
    // 1. OS default healthy physical microphone
    appendDefaultPhysical(nil)

    // 2. Other healthy external local physical microphones (transport priority)
    appendOtherExternalPhysical(nil)

    // 3. OS default healthy Bluetooth headset mic only (never non-default Bluetooth, Continuity, AirPlay, or Virtual)
    if let defaultBluetooth = devices.first(where: {
        $0.isDefault
            && isBluetoothTransport($0.transport)
            && !isRestrictedAutoOrFallback($0)
            && eligibleNonBuiltIn($0)
            && !excludingUIDs.contains($0.uid)
    }) {
        appendUnique(defaultBluetooth)
    }

    // 4. Open-lid built-in mic fallback
    appendOpenLidBuiltIn(nil)

    return ordered
}

func listCaptureDeviceCandidates() -> [CaptureDeviceCandidate] {
    let defaultID = defaultInputDeviceID()
    var result: [CaptureDeviceCandidate] = []
    for deviceID in allAudioDeviceIDs() {
        guard deviceID != kAudioObjectUnknown,
              isAudioDeviceAlive(deviceID),
              audioDeviceInputChannelCount(deviceID) > 0,
              let uid = audioDeviceStringProperty(deviceID, selector: kAudioDevicePropertyDeviceUID)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
              !uid.isEmpty else {
            continue
        }
        let name = audioDeviceStringProperty(deviceID, selector: kAudioObjectPropertyName)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let modelUID = audioDeviceStringProperty(deviceID, selector: kAudioDevicePropertyModelUID)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let transport = audioDeviceTransportType(deviceID)
        let isPhysical = transport.flatMap(physicalTransportPriority) != nil
        let isVirtual = transport == kAudioDeviceTransportTypeVirtual
        let isBuiltIn = transport == kAudioDeviceTransportTypeBuiltIn
        let isAirPlay = transport == transportTypeAirPlay
        let isContinuity = isContinuityAudioDevice(
            uid: uid,
            modelUID: modelUID,
            transport: transport,
            isPhysical: isPhysical,
            isContinuityCameraType: isContinuityCameraCaptureDevice(uid: uid)
        )
        result.append(CaptureDeviceCandidate(
            uid: uid,
            name: (name?.isEmpty == false ? name! : uid),
            transport: transport,
            isDefault: deviceID == defaultID,
            isPhysical: isPhysical && !isContinuity && !isAirPlay && !isVirtual,
            isVirtual: isVirtual,
            isBuiltIn: isBuiltIn,
            isContinuity: isContinuity,
            isAirPlay: isAirPlay
        ))
    }
    return result
}

func resolveCaptureDeviceCandidates(
    deviceUID: String?,
    clamshellClosed: Bool = isMacBookClamshellClosed(),
    excludingUIDs: Set<String> = []
) -> [AVCaptureDevice] {
    let ordered = orderCaptureDeviceCandidates(
        listCaptureDeviceCandidates(),
        requestedUID: deviceUID,
        clamshellClosed: clamshellClosed,
        excludingUIDs: excludingUIDs
    )
    var devices: [AVCaptureDevice] = []
    var seenUIDs = Set<String>()
    for candidate in ordered {
        if let matched = AVCaptureDevice(uniqueID: candidate.uid),
           seenUIDs.insert(matched.uniqueID).inserted {
            devices.append(matched)
        }
    }
    return devices
}

func resolveCaptureDevice(deviceUID: String?, clamshellClosed: Bool = isMacBookClamshellClosed()) -> AVCaptureDevice? {
    return resolveCaptureDeviceCandidates(deviceUID: deviceUID, clamshellClosed: clamshellClosed).first
}

func resolveInputDeviceID(deviceUID: String?, clamshellClosed: Bool = isMacBookClamshellClosed()) -> AudioDeviceID? {
    if let raw = deviceUID?.trimmingCharacters(in: .whitespacesAndNewlines),
       !raw.isEmpty,
       raw.lowercased() != "auto" {
        for deviceID in allAudioDeviceIDs() {
            guard deviceID != kAudioObjectUnknown,
                  isAudioDeviceAlive(deviceID),
                  audioDeviceInputChannelCount(deviceID) > 0,
                  let uid = audioDeviceStringProperty(deviceID, selector: kAudioDevicePropertyDeviceUID),
                  uid == raw else {
                continue
            }
            return deviceID
        }
    }
    return selectPreferredPhysicalInputDeviceID(clamshellClosed: clamshellClosed)
}

func selectPreferredPhysicalInputDeviceID(clamshellClosed: Bool = isMacBookClamshellClosed()) -> AudioDeviceID? {
    let defaultID = defaultInputDeviceID()
    if isPhysicalInputDevice(defaultID, excludeBuiltIn: clamshellClosed) != nil {
        return defaultID
    }

    var best: (id: AudioDeviceID, priority: Int)?
    for deviceID in allAudioDeviceIDs() {
        guard let priority = isPhysicalInputDevice(deviceID, excludeBuiltIn: clamshellClosed) else { continue }
        if best == nil || priority < best!.priority {
            best = (deviceID, priority)
        }
    }
    if let best {
        return best.id
    }
    if clamshellClosed,
       defaultID != kAudioObjectUnknown,
       isAudioDeviceAlive(defaultID),
       audioDeviceInputChannelCount(defaultID) > 0,
       isBluetoothTransport(audioDeviceTransportType(defaultID)) {
        let defaultUID = audioDeviceStringProperty(defaultID, selector: kAudioDevicePropertyDeviceUID) ?? ""
        let defaultModelUID = audioDeviceStringProperty(defaultID, selector: kAudioDevicePropertyModelUID)
        if !isContinuityAudioDevice(
            uid: defaultUID,
            modelUID: defaultModelUID,
            transport: audioDeviceTransportType(defaultID),
            isPhysical: false,
            isContinuityCameraType: isContinuityCameraCaptureDevice(uid: defaultUID)
        ) {
            return defaultID
        }
    }
    return nil
}

func joinTranscriptSegments(_ committed: String, _ active: String) -> String {
    let lhs = committed.trimmingCharacters(in: .whitespacesAndNewlines)
    let rhs = active.trimmingCharacters(in: .whitespacesAndNewlines)
    if lhs.isEmpty { return rhs }
    if rhs.isEmpty { return lhs }
    let lastScalar = lhs.unicodeScalars.last
    let firstScalar = rhs.unicodeScalars.first
    let needsSpace: Bool = {
        guard let l = lastScalar, let r = firstScalar else { return false }
        let asciiWord: (UnicodeScalar) -> Bool = { s in
            (s.value >= 0x30 && s.value <= 0x39)
                || (s.value >= 0x41 && s.value <= 0x5A)
                || (s.value >= 0x61 && s.value <= 0x7A)
        }
        return asciiWord(l) && asciiWord(r)
    }()
    return needsSpace ? "\(lhs) \(rhs)" : "\(lhs)\(rhs)"
}

func sanitizeAsrRepetitionLoop(_ text: String) -> String {
    let trimmedInput = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedInput.isEmpty { return "" }
    var chars = Array(text)
    if chars.count < 8 { return text }

    func isAsciiDigit(_ ch: Character) -> Bool {
        guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
        return scalar.value >= 0x30 && scalar.value <= 0x39
    }

    func collapse(period: Int) -> Bool {
        let n = chars.count
        guard n >= period * 2 else { return false }
        var removeRanges: [(Int, Int)] = []
        if period == 1 {
            var runStart = 0
            for i in 1...n {
                if i < n && chars[i] == chars[runStart] { continue }
                let runLen = i - runStart
                let threshold = isAsciiDigit(chars[runStart]) ? 16 : 8
                if runLen >= threshold {
                    removeRanges.append((runStart, i))
                }
                runStart = i
            }
        } else {
            let minMatchLen = period * 4
            var matchLen = 0
            if period <= n {
                for i in period...n {
                    if i < n && chars[i] == chars[i - period] {
                        matchLen += 1
                        continue
                    }
                    if matchLen >= minMatchLen {
                        let runEnd = i
                        let runStart = runEnd - matchLen - period
                        let first = chars[runStart]
                        let isUniform = (1..<period).allSatisfy { chars[runStart + $0] == first }
                        if !isUniform {
                            if let last = removeRanges.last, runStart < last.1 {
                                if runEnd > last.1 {
                                    removeRanges[removeRanges.count - 1].1 = runEnd
                                }
                            } else {
                                removeRanges.append((runStart, runEnd))
                            }
                        }
                    }
                    matchLen = 0
                }
            }
        }
        if removeRanges.isEmpty { return false }
        var out: [Character] = []
        out.reserveCapacity(n)
        var cursor = 0
        for (start, end) in removeRanges {
            if cursor < start {
                out.append(contentsOf: chars[cursor..<start])
            }
            cursor = end
        }
        if cursor < n {
            out.append(contentsOf: chars[cursor..<n])
        }
        chars = out
        return true
    }

    var removedAny = false
    for _ in 0..<2 {
        var changedInRound = false
        if collapse(period: 1) {
            changedInRound = true
            removedAny = true
        }
        for period in 2...24 {
            if chars.count < period * 5 { break }
            if collapse(period: period) {
                changedInRound = true
                removedAny = true
            }
        }
        if !changedInRound { break }
    }

    if !removedAny { return text }
    let cleaned = String(chars).trimmingCharacters(in: .whitespacesAndNewlines)
    if cleaned.isEmpty { return "" }
    let hasMeaningful = cleaned.contains { $0.isLetter || $0.isNumber }
    return hasMeaningful ? cleaned : ""
}

private func readHotwords(from modelDir: URL) -> [String] {
    ((try? String(contentsOf: modelDir.appendingPathComponent("hotwords.txt"), encoding: .utf8)) ?? "")
        .split(whereSeparator: \.isNewline)
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
}

private func mergeSessionHotwords(base: [String], requestHotwords: Any?) -> (context: String?, filterTerms: [String]) {
    var terms: [String] = []
    var seen = Set<String>()
    var totalChars = 0

    func appendTerm(_ raw: String) {
        guard terms.count < 60 else { return }
        let stripped = raw.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }
        let cleaned = String(String.UnicodeScalarView(stripped))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        let bounded = cleaned.count > 64 ? String(cleaned.prefix(64)).trimmingCharacters(in: .whitespacesAndNewlines) : cleaned
        guard !bounded.isEmpty else { return }
        let key = bounded.lowercased()
        guard !seen.contains(key) else { return }
        let sepLen = terms.isEmpty ? 0 : 2
        guard totalChars + sepLen + bounded.count <= 1000 else { return }
        seen.insert(key)
        terms.append(bounded)
        totalChars += sepLen + bounded.count
    }

    if let rawString = requestHotwords as? String {
        for part in rawString.split(whereSeparator: { $0 == "," || $0 == "\n" || $0 == "\r" }) {
            appendTerm(String(part))
        }
    } else if let rawArray = requestHotwords as? [Any] {
        for item in rawArray {
            if let text = item as? String {
                appendTerm(text)
            }
        }
    }

    // Preserve legacy static hotwords.txt verbatim when no valid per-request hotwords are provided.
    if terms.isEmpty {
        return (base.isEmpty ? nil : base.joined(separator: ", "), base)
    }

    for part in base {
        appendTerm(part)
    }

    return (terms.isEmpty ? nil : terms.joined(separator: ", "), terms)
}

private func checkMlxRuntimeAvailable() -> Bool {
    #if !arch(arm64)
    emitJson(["type": "error", "code": "mlx_unsupported", "message": "Qwen3-ASR requires Apple Silicon"])
    return false
    #else
    guard MTLCreateSystemDefaultDevice() != nil else {
        emitJson(["type": "error", "code": "mlx_unsupported", "message": "Metal GPU device unavailable"])
        return false
    }
    guard hasAvailableMetallib() else {
        emitJson(["type": "error", "code": "mlx_unsupported", "message": "MLX Metal shader library (mlx.metallib) not found"])
        return false
    }
    return true
    #endif
}

private func loadMlxModel(modelDir: URL, variant: String, onQueue decodeQueue: DispatchQueue) -> Qwen3ASRModel? {
    let modelId = variant == "1.7b"
        ? "aufklarer/Qwen3-ASR-1.7B-MLX-4bit"
        : "aufklarer/Qwen3-ASR-0.6B-MLX-4bit"
    var loadedModel: Qwen3ASRModel?
    var loadError: Error?
    let loadSem = DispatchSemaphore(value: 0)
    emitJson(["type": "loading", "variant": variant])
    decodeQueue.async {
        do {
            loadedModel = try Qwen3ASRModel.loadLocal(from: modelDir, modelId: modelId)
        } catch {
            loadError = error
        }
        loadSem.signal()
    }
    loadSem.wait()

    guard let model = loadedModel else {
        emitJson([
            "type": "error",
            "code": "model_load_failed",
            "message": loadError?.localizedDescription ?? "Failed to load Qwen3-ASR model",
        ])
        return nil
    }
    return model
}

private final class CaptureAudioDelegate: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate {
    private let onSampleBuffer: (CMSampleBuffer) -> Void

    init(onSampleBuffer: @escaping (CMSampleBuffer) -> Void) {
        self.onSampleBuffer = onSampleBuffer
    }

    func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        onSampleBuffer(sampleBuffer)
    }
}

// MARK: - Segmented Decode Engine (Pure Foundation)

private let kSpeechEnergyPeakThreshold: Float = 0.015
private let kSpeechEnergyWindowRmsThreshold: Float = 0.005

private func scanSpeechEnergyRange(
    _ samples: ArraySlice<Float>,
    sampleRate: Int,
    stopOnFirst: Bool
) -> (first: Int, last: Int)? {
    let count = samples.count
    guard count > 0 else { return nil }
    let rate = sampleRate > 0 ? sampleRate : 16_000
    let windowSamples = max(1, Int((Double(rate) * 0.05).rounded()))
    let rmsSqThreshold = Double(kSpeechEnergyWindowRmsThreshold) * Double(kSpeechEnergyWindowRmsThreshold)

    let base = samples.startIndex
    var firstIdx: Int? = nil
    var lastIdx = -1
    var firstAboveRmsThresh: Int? = nil
    var lastAboveRmsThresh = -1
    var windowSumSq = 0.0
    let rmsSampleThresh = Float(kSpeechEnergyWindowRmsThreshold)

    for offset in 0..<count {
        let s = samples[base + offset]
        let absS = abs(s)
        if absS >= rmsSampleThresh {
            if firstAboveRmsThresh == nil { firstAboveRmsThresh = offset }
            lastAboveRmsThresh = offset
        }
        if absS >= kSpeechEnergyPeakThreshold {
            if firstIdx == nil { firstIdx = offset }
            lastIdx = offset
            if stopOnFirst {
                return (firstIdx!, lastIdx)
            }
        }
        let d = Double(s)
        windowSumSq += d * d
        if offset >= windowSamples {
            let old = Double(samples[base + offset - windowSamples])
            windowSumSq -= old * old
            if windowSumSq < 0 { windowSumSq = 0 }
        }
        if offset + 1 >= windowSamples && (windowSumSq / Double(windowSamples)) >= rmsSqThreshold {
            let winStart = offset - windowSamples + 1
            if firstIdx == nil {
                if let firstAbove = firstAboveRmsThresh, firstAbove >= winStart {
                    firstIdx = firstAbove
                } else {
                    var tightened = winStart
                    for j in winStart...offset where abs(samples[base + j]) >= rmsSampleThresh {
                        tightened = j
                        break
                    }
                    firstIdx = tightened
                }
            }
            if lastAboveRmsThresh >= winStart && lastAboveRmsThresh > lastIdx {
                lastIdx = lastAboveRmsThresh
            }
            if stopOnFirst {
                return (firstIdx!, max(firstIdx!, lastIdx))
            }
        }
    }
    if count < windowSamples && (windowSumSq / Double(count)) >= rmsSqThreshold {
        if firstIdx == nil { firstIdx = firstAboveRmsThresh ?? 0 }
        if lastAboveRmsThresh > lastIdx {
            lastIdx = lastAboveRmsThresh
        } else if lastIdx < 0 {
            lastIdx = count - 1
        }
        return (firstIdx!, max(firstIdx!, lastIdx))
    }
    if let firstIdx, lastIdx >= firstIdx {
        return (firstIdx, lastIdx)
    }
    return nil
}

func hasSpeechEnergy(_ samples: [Float], sampleRate: Int = 16_000) -> Bool {
    return scanSpeechEnergyRange(samples[...], sampleRate: sampleRate, stopOnFirst: true) != nil
}

func trimSilenceEdgesWithRange(
    _ samples: [Float],
    sampleRate: Int = 16_000,
    padMs: Int = 250
) -> (samples: [Float], range: Range<Int>)? {
    let count = samples.count
    guard count > 0, let bounds = scanSpeechEnergyRange(samples[...], sampleRate: sampleRate, stopOnFirst: false) else {
        return nil
    }
    let rate = sampleRate > 0 ? sampleRate : 16_000
    let padSamples = max(0, Int((Double(rate) * Double(max(0, padMs)) / 1000.0).rounded()))
    let start = max(0, bounds.first - padSamples)
    let end = min(count, bounds.last + 1 + padSamples)
    if start == 0 && end == count {
        return (samples, 0..<count)
    }
    return (Array(samples[start..<end]), start..<end)
}

func trimSilenceEdges(_ samples: [Float], sampleRate: Int = 16_000, padMs: Int = 250) -> [Float] {
    return trimSilenceEdgesWithRange(samples, sampleRate: sampleRate, padMs: padMs)?.samples ?? []
}

func trimTrailingSilence(
    _ samples: [Float],
    fixedStart: Int,
    sampleRate: Int = 16_000,
    padMs: Int = 250
) -> [Float] {
    let count = samples.count
    let clampedStart = max(0, min(fixedStart, count))
    guard clampedStart < count,
          let bounds = scanSpeechEnergyRange(samples[clampedStart..<count], sampleRate: sampleRate, stopOnFirst: false) else {
        return []
    }
    let rate = sampleRate > 0 ? sampleRate : 16_000
    let padSamples = max(0, Int((Double(rate) * Double(max(0, padMs)) / 1000.0).rounded()))
    let end = min(count, clampedStart + bounds.last + 1 + padSamples)
    guard clampedStart < end else { return [] }
    if clampedStart == 0 && end == count {
        return samples
    }
    return Array(samples[clampedStart..<end])
}

private func isSupportedHotwordSymbol(_ ch: Character) -> Bool {
    switch ch {
    case "~", "`", "+", "=", "|", "<", ">", "$", "¥", "€", "£", "°", "^", "\u{2026}", "\u{2022}", "\u{00B7}":
        return true
    default:
        return false
    }
}

private func isHotwordHallucinationSeparator(_ ch: Character) -> Bool {
    return ch.isWhitespace || ch.isPunctuation || isSupportedHotwordSymbol(ch)
}

private func isHotwordSentenceEndChar(_ ch: Character) -> Bool {
    switch ch {
    case ".", "!", "?", "。", "！", "？", "\n", "\r", "\r\n", ";", "；":
        return true
    default:
        return false
    }
}

private func isHotwordWeakTrailingSepChar(_ ch: Character) -> Bool {
    if ch.isWhitespace { return true }
    switch ch {
    case ",", "，", "、", ":", "：", "-", "—", "–", "·", "•":
        return true
    default:
        return false
    }
}

private func isHotwordIntraWordPunctChar(_ ch: Character) -> Bool {
    switch ch {
    case ".", "-", "_", "'", "/", "+":
        return true
    default:
        return false
    }
}

private func isAsciiAlnumOrUnderscore(_ ch: Character) -> Bool {
    guard let s = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
    return (s.value >= 0x30 && s.value <= 0x39)
        || (s.value >= 0x41 && s.value <= 0x5A)
        || (s.value >= 0x61 && s.value <= 0x7A)
        || s.value == 0x5F
}

private func normalizeHotwordMatchCharacters(_ raw: String) -> [Character] {
    let nfkc = raw.precomposedStringWithCompatibilityMapping.lowercased()
    var out: [Character] = []
    out.reserveCapacity(nfkc.count)
    for ch in nfkc {
        switch ch {
        case "\u{2010}", "\u{2011}", "\u{2012}", "\u{2013}", "\u{2014}", "\u{2015}", "\u{2212}", "\u{FE58}", "\u{FE63}":
            out.append("-")
        case "\u{2018}", "\u{2019}", "\u{201A}", "\u{201B}":
            out.append("'")
        case "\u{201C}", "\u{201D}", "\u{201E}", "\u{201F}":
            out.append("\"")
        case "\u{FF61}":
            out.append(".")
        default:
            out.append(ch)
        }
    }
    return out
}

private struct SwiftNormalizedClusterMap {
    let chars: [Character]
    let normToRawIndex: [String.Index]
    let clusterStart: [Int]
    let isSep: [Bool]
    let isSentenceEnd: [Bool]
    let isWeakTrailingSep: [Bool]
    let isIntraWordPunct: [Bool]
    let isAsciiAlnum: [Bool]
}

private func buildSwiftNormalizedClusterMap(_ text: String) -> SwiftNormalizedClusterMap {
    var chars: [Character] = []
    var normToRawIndex: [String.Index] = []
    var clusterStart: [Int] = []
    var isSep: [Bool] = []
    var isSentenceEnd: [Bool] = []
    var isWeakTrailingSep: [Bool] = []
    var isIntraWordPunct: [Bool] = []
    var isAsciiAlnum: [Bool] = []

    var rawIdx = text.startIndex
    while rawIdx < text.endIndex {
        let nextIdx = text.index(after: rawIdx)
        let normSlice = normalizeHotwordMatchCharacters(String(text[rawIdx..<nextIdx]))
        if !normSlice.isEmpty {
            let cStart = chars.count
            for ch in normSlice {
                chars.append(ch)
                normToRawIndex.append(rawIdx)
                clusterStart.append(cStart)
                isSep.append(isHotwordHallucinationSeparator(ch))
                isSentenceEnd.append(isHotwordSentenceEndChar(ch))
                isWeakTrailingSep.append(isHotwordWeakTrailingSepChar(ch))
                isIntraWordPunct.append(isHotwordIntraWordPunctChar(ch))
                isAsciiAlnum.append(isAsciiAlnumOrUnderscore(ch))
            }
        }
        rawIdx = nextIdx
    }
    normToRawIndex.append(text.endIndex)
    clusterStart.append(chars.count)

    return SwiftNormalizedClusterMap(
        chars: chars,
        normToRawIndex: normToRawIndex,
        clusterStart: clusterStart,
        isSep: isSep,
        isSentenceEnd: isSentenceEnd,
        isWeakTrailingSep: isWeakTrailingSep,
        isIntraWordPunct: isIntraWordPunct,
        isAsciiAlnum: isAsciiAlnum
    )
}

private final class HotwordTrieNode {
    var children: [Character: HotwordTrieNode] = [:]
    var termId: Int = -1
}

private struct SwiftDistinct3State {
    var t1: Int = -1
    var t2: Int = -1
    var count: Int = 0
}

private func advanceSwiftDistinct3(_ state: SwiftDistinct3State, termId: Int) -> SwiftDistinct3State {
    if state.count >= 3 { return state }
    if state.count == 0 { return SwiftDistinct3State(t1: termId, t2: -1, count: 1) }
    if state.count == 1 {
        return state.t1 == termId ? state : SwiftDistinct3State(t1: state.t1, t2: termId, count: 2)
    }
    if termId == state.t1 || termId == state.t2 { return state }
    return SwiftDistinct3State(t1: state.t1, t2: state.t2, count: 3)
}

private func hasValidSwiftLeadingSep(_ map: SwiftNormalizedClusterMap, pos: Int) -> Bool {
    guard map.isAsciiAlnum[pos] else { return true }
    var sepScan = pos
    while sepScan > 0 {
        let c = map.clusterStart[sepScan - 1]
        if !map.isSep[c] { break }
        for k in c..<sepScan where !map.isIntraWordPunct[k] {
            return true
        }
        sepScan = c
    }
    return false
}

private func isValidSwiftTrailingLeftBoundary(
    _ map: SwiftNormalizedClusterMap,
    p: Int,
    termStartsAscii: Bool
) -> (valid: Bool, sentEnd: Bool) {
    var sepScan = p
    var sentEnd = false
    var hasRealSep = false
    while sepScan > 0 {
        let c = map.clusterStart[sepScan - 1]
        if !map.isSep[c] { break }
        for k in c..<sepScan {
            if map.isSentenceEnd[k] { sentEnd = true }
            if !map.isIntraWordPunct[k] { hasRealSep = true }
        }
        sepScan = c
    }
    let hasSepBefore = sepScan < p
    let beforeSepAscii = sepScan > 0 ? map.isAsciiAlnum[sepScan - 1] : false
    let valid = hasSepBefore
        ? !(termStartsAscii && !hasRealSep && beforeSepAscii)
        : (termStartsAscii && !beforeSepAscii)
    return (valid, sentEnd)
}

private let swiftRuleASingleCrossedEnd = 1
private let swiftRuleASingleClean = 2
private let swiftRuleAQualCrossedEnd = 3
private let swiftRuleAQualInternal = 4

private func advanceSwiftRuleA(_ prevState: Int) -> Int {
    if prevState == swiftRuleASingleClean || prevState >= swiftRuleAQualCrossedEnd {
        return swiftRuleAQualInternal
    }
    return swiftRuleAQualCrossedEnd
}

private func findSwiftLeadingRuleACut(
    map: SwiftNormalizedClusterMap,
    root: HotwordTrieNode,
    termEndsAscii: [Bool]
) -> Int {
    let chars = map.chars
    let n = chars.count
    guard n > 0 else { return 0 }

    var completedSep = [Bool](repeating: false, count: n + 1)
    var pendingCrossEndSep = [Bool](repeating: false, count: n + 1)
    var sepRun = [[Int: Int]?](repeating: nil, count: n + 1)
    var immediateSame: [[Int: Int]?]? = nil
    completedSep[0] = true
    var bestCut = 0

    func recordRun(_ arr: inout [[Int: Int]?], _ pos: Int, _ tid: Int, _ st: Int) {
        var m = arr[pos] ?? [:]
        if st > (m[tid] ?? 0) {
            m[tid] = st
            arr[pos] = m
        }
    }

    for pos in 0..<n {
        let canStartFresh = completedSep[pos]
        let isPendingCrossEnd = pendingCrossEndSep[pos]
        let runMap = sepRun[pos]
        let immMap = immediateSame?[pos] ?? nil
        sepRun[pos] = nil
        immediateSame?[pos] = nil
        if !canStartFresh && !isPendingCrossEnd && runMap == nil && immMap == nil { continue }

        if pos > 0
            && pos == map.clusterStart[pos]
            && !map.isSep[pos]
            && canStartFresh
            && hasValidSwiftLeadingSep(map, pos: pos) {
            bestCut = pos
        }

        if map.isSep[pos] {
            let nextPos = pos + 1
            let isSentEnd = map.isSentenceEnd[pos]
            if canStartFresh || (isPendingCrossEnd && isSentEnd) {
                completedSep[nextPos] = true
            } else if isPendingCrossEnd {
                pendingCrossEndSep[nextPos] = true
            }
            func stepMap(_ src: [Int: Int]?) {
                guard let src else { return }
                for (tid, st) in src {
                    if st == swiftRuleAQualInternal {
                        completedSep[nextPos] = true
                        if !isSentEnd { recordRun(&sepRun, nextPos, tid, st) }
                    } else if st == swiftRuleAQualCrossedEnd {
                        if isSentEnd {
                            completedSep[nextPos] = true
                        } else {
                            pendingCrossEndSep[nextPos] = true
                            recordRun(&sepRun, nextPos, tid, st)
                        }
                    } else {
                        let nextSt = isSentEnd ? swiftRuleASingleCrossedEnd : st
                        recordRun(&sepRun, nextPos, tid, nextSt)
                    }
                }
            }
            stepMap(runMap)
            stepMap(immMap)
        }

        if pos != map.clusterStart[pos] { continue }

        var node: HotwordTrieNode? = root
        for p in pos..<n {
            node = node?.children[chars[p]]
            guard let cur = node else { break }
            let termId = cur.termId
            if termId < 0 { continue }

            let endPos = p + 1
            if endPos < n && endPos != map.clusterStart[endPos] { continue }

            var nextState = canStartFresh ? swiftRuleASingleClean : 0
            if let prevRun = runMap?[termId], prevRun > 0 {
                nextState = max(nextState, advanceSwiftRuleA(prevRun))
            }
            if let prevImm = immMap?[termId], prevImm > 0 {
                nextState = max(nextState, advanceSwiftRuleA(prevImm))
            }
            if nextState == 0 { continue }

            if !termEndsAscii[termId] || endPos == n {
                recordRun(&sepRun, endPos, termId, nextState)
            } else {
                if immediateSame == nil {
                    immediateSame = [[Int: Int]?](repeating: nil, count: n + 1)
                }
                recordRun(&immediateSame!, endPos, termId, nextState)
            }
        }
    }

    return bestCut
}

private func findSwiftLeadingRuleBCut(
    map: SwiftNormalizedClusterMap,
    root: HotwordTrieNode,
    termStartsAscii: [Bool],
    termEndsAscii: [Bool],
    termFirstChars: [Character]
) -> Int {
    let chars = map.chars
    let n = chars.count
    guard n > 0 else { return 0 }

    var clearedState = [SwiftDistinct3State?](repeating: nil, count: n + 1)
    var clearedFromSep = [Bool](repeating: false, count: n + 1)
    var clearedSepHasEnd = [Bool](repeating: false, count: n + 1)
    var endedAsciiState = [SwiftDistinct3State?](repeating: nil, count: n + 1)
    var sameState = [[Int: SwiftDistinct3State]?](repeating: nil, count: n + 1)

    clearedState[0] = SwiftDistinct3State()
    var bestCut = 0

    func pickBetter(_ a: SwiftDistinct3State?, _ b: SwiftDistinct3State) -> SwiftDistinct3State {
        guard let a else { return b }
        return b.count > a.count ? b : a
    }

    for pos in 0..<n {
        let cSt = clearedState[pos]
        let aSt = endedAsciiState[pos]
        let sMap = sameState[pos]
        sameState[pos] = nil
        if cSt == nil && aSt == nil && sMap == nil { continue }

        var bestOpt = cSt
        if let aSt { bestOpt = pickBetter(bestOpt, aSt) }
        if let sMap {
            for st in sMap.values { bestOpt = pickBetter(bestOpt, st) }
        }
        guard let bestSt = bestOpt else { continue }

        if pos > 0
            && pos == map.clusterStart[pos]
            && !map.isSep[pos]
            && clearedFromSep[pos]
            && clearedSepHasEnd[pos]
            && (cSt?.count ?? 0) >= 3
            && hasValidSwiftLeadingSep(map, pos: pos) {
            bestCut = pos
        }

        if map.isSep[pos] {
            let nextPos = pos + 1
            let propagatedFromCleared = cSt != nil && bestSt.count == cSt!.count
            let nextEnd = (propagatedFromCleared && clearedFromSep[pos] && clearedSepHasEnd[pos]) || map.isSentenceEnd[pos]
            if !(bestSt.count >= 3 && map.isSentenceEnd[pos] && clearedFromSep[pos] && clearedSepHasEnd[pos]) {
                let existing = clearedState[nextPos]
                if existing == nil || bestSt.count > existing!.count || (bestSt.count == existing!.count && nextEnd && !clearedSepHasEnd[nextPos]) {
                    clearedState[nextPos] = bestSt
                    clearedFromSep[nextPos] = true
                    clearedSepHasEnd[nextPos] = nextEnd
                }
            }
        }

        if pos != map.clusterStart[pos] { continue }
        if clearedFromSep[pos] && clearedSepHasEnd[pos] && (cSt?.count ?? 0) >= 3 {
            continue
        }

        var node: HotwordTrieNode? = root
        for p in pos..<n {
            node = node?.children[chars[p]]
            guard let cur = node else { break }
            let termId = cur.termId
            if termId < 0 { continue }

            let endPos = p + 1
            if endPos < n && endPos != map.clusterStart[endPos] { continue }

            var startSt = termStartsAscii[termId] ? cSt : bestSt
            if let sameEntry = sMap?[termId], (startSt == nil || sameEntry.count > startSt!.count) {
                startSt = sameEntry
            }
            guard let s = startSt else { continue }

            let nextSt = advanceSwiftDistinct3(s, termId: termId)
            if !termEndsAscii[termId] || endPos == n {
                clearedState[endPos] = pickBetter(clearedState[endPos], nextSt)
                clearedFromSep[endPos] = false
                clearedSepHasEnd[endPos] = false
            } else {
                endedAsciiState[endPos] = pickBetter(endedAsciiState[endPos], nextSt)
                if termStartsAscii[termId] && chars[endPos] == termFirstChars[termId] {
                    var targetMap = sameState[endPos] ?? [:]
                    targetMap[termId] = pickBetter(targetMap[termId], nextSt)
                    sameState[endPos] = targetMap
                }
            }
        }
    }

    return bestCut
}

private func findSwiftLeadingHallucinationCut(
    map: SwiftNormalizedClusterMap,
    root: HotwordTrieNode,
    termStartsAscii: [Bool],
    termEndsAscii: [Bool],
    termFirstChars: [Character]
) -> Int {
    return max(
        findSwiftLeadingRuleACut(map: map, root: root, termEndsAscii: termEndsAscii),
        findSwiftLeadingRuleBCut(
            map: map,
            root: root,
            termStartsAscii: termStartsAscii,
            termEndsAscii: termEndsAscii,
            termFirstChars: termFirstChars
        )
    )
}

private func findSwiftTrailingRuleACut(
    map: SwiftNormalizedClusterMap,
    revRoot: HotwordTrieNode,
    termStartsAscii: [Bool]
) -> Int {
    let chars = map.chars
    let n = chars.count
    guard n > 0 else { return n }

    var completedSep = [Bool](repeating: false, count: n + 1)
    var pendingCrossEndSep = [Bool](repeating: false, count: n + 1)
    var sepRun = [[Int: Int]?](repeating: nil, count: n + 1)
    var revSame: [[Int: Int]?]? = nil
    completedSep[n] = true
    var bestTermStart = n

    func recordRun(_ arr: inout [[Int: Int]?], _ pos: Int, _ tid: Int, _ st: Int) {
        var m = arr[pos] ?? [:]
        if st > (m[tid] ?? 0) {
            m[tid] = st
            arr[pos] = m
        }
    }

    for pos in stride(from: n, to: 0, by: -1) {
        if pos < n && pos != map.clusterStart[pos] { continue }
        let canEndFresh = completedSep[pos]
        let isPendingCrossEnd = pendingCrossEndSep[pos]
        let runMap = sepRun[pos]
        let immMap = revSame?[pos] ?? nil
        sepRun[pos] = nil
        revSame?[pos] = nil
        if !canEndFresh && !isPendingCrossEnd && runMap == nil && immMap == nil { continue }

        let prevClusterStart = map.clusterStart[pos - 1]
        if map.isSep[prevClusterStart] {
            var sepHasEnd = false
            for k in prevClusterStart..<pos where map.isSentenceEnd[k] {
                sepHasEnd = true
                break
            }
            if canEndFresh || (isPendingCrossEnd && sepHasEnd) {
                completedSep[prevClusterStart] = true
            } else if isPendingCrossEnd {
                pendingCrossEndSep[prevClusterStart] = true
            }
            func stepMap(_ src: [Int: Int]?) {
                guard let src else { return }
                for (tid, st) in src {
                    if st == swiftRuleAQualInternal {
                        completedSep[prevClusterStart] = true
                        if !sepHasEnd { recordRun(&sepRun, prevClusterStart, tid, st) }
                    } else if st == swiftRuleAQualCrossedEnd {
                        if sepHasEnd {
                            completedSep[prevClusterStart] = true
                        } else {
                            pendingCrossEndSep[prevClusterStart] = true
                            recordRun(&sepRun, prevClusterStart, tid, st)
                        }
                    } else {
                        let nextSt = sepHasEnd ? swiftRuleASingleCrossedEnd : st
                        recordRun(&sepRun, prevClusterStart, tid, nextSt)
                    }
                }
            }
            stepMap(runMap)
            stepMap(immMap)
        }

        var revNode: HotwordTrieNode? = revRoot
        for p in stride(from: pos - 1, through: 0, by: -1) {
            revNode = revNode?.children[chars[p]]
            guard let cur = revNode else { break }
            let termId = cur.termId
            if termId < 0 { continue }
            if p != map.clusterStart[p] { continue }

            var nextState = canEndFresh ? swiftRuleASingleClean : 0
            if let prevRun = runMap?[termId], prevRun > 0 {
                nextState = max(nextState, advanceSwiftRuleA(prevRun))
            }
            if let prevImm = immMap?[termId], prevImm > 0 {
                nextState = max(nextState, advanceSwiftRuleA(prevImm))
            }
            if nextState == 0 { continue }

            if !termStartsAscii[termId] || p == 0 {
                recordRun(&sepRun, p, termId, nextState)
            } else {
                if revSame == nil {
                    revSame = [[Int: Int]?](repeating: nil, count: n + 1)
                }
                recordRun(&revSame!, p, termId, nextState)
            }

            if nextState >= swiftRuleAQualCrossedEnd && p > 0 {
                let (valid, sentEnd) = isValidSwiftTrailingLeftBoundary(map, p: p, termStartsAscii: termStartsAscii[termId])
                let allowsCut = nextState == swiftRuleAQualInternal || sentEnd
                if valid && allowsCut && p < bestTermStart {
                    bestTermStart = p
                }
            }
        }
    }

    return bestTermStart
}

private func findSwiftTrailingRuleBCut(
    map: SwiftNormalizedClusterMap,
    revRoot: HotwordTrieNode,
    termStartsAscii: [Bool],
    termEndsAscii: [Bool],
    termLastChars: [Character]
) -> Int {
    let chars = map.chars
    let n = chars.count
    guard n > 0 else { return n }

    var revCleared = [SwiftDistinct3State?](repeating: nil, count: n + 1)
    var revClearedLocked = [Bool](repeating: false, count: n + 1)
    var revStartedAscii = [SwiftDistinct3State?](repeating: nil, count: n + 1)
    var revSame = [[Int: SwiftDistinct3State]?](repeating: nil, count: n + 1)

    revCleared[n] = SwiftDistinct3State()
    var bestTermStart = n

    func pickBetter(_ a: SwiftDistinct3State?, _ b: SwiftDistinct3State) -> SwiftDistinct3State {
        guard let a else { return b }
        return b.count > a.count ? b : a
    }

    for pos in stride(from: n, to: 0, by: -1) {
        if pos < n && pos != map.clusterStart[pos] { continue }
        let cSt = revCleared[pos]
        let aSt = revStartedAscii[pos]
        let sMap = revSame[pos]
        revSame[pos] = nil
        if cSt == nil && aSt == nil && sMap == nil { continue }

        var bestOpt = cSt
        if let aSt { bestOpt = pickBetter(bestOpt, aSt) }
        if let sMap {
            for st in sMap.values { bestOpt = pickBetter(bestOpt, st) }
        }
        guard let bestSt = bestOpt else { continue }

        let prevClusterStart = map.clusterStart[pos - 1]
        if map.isSep[prevClusterStart] {
            var sepHasEnd = false
            for k in prevClusterStart..<pos where map.isSentenceEnd[k] {
                sepHasEnd = true
                break
            }
            let crossedAfterValid = bestSt.count >= 3 && sepHasEnd
            if !(bestSt.count >= 3 && revClearedLocked[pos]) {
                let existing = revCleared[prevClusterStart]
                if existing == nil || bestSt.count > existing!.count {
                    revCleared[prevClusterStart] = bestSt
                    revClearedLocked[prevClusterStart] = revClearedLocked[pos] || crossedAfterValid
                }
            }
        }

        if revClearedLocked[pos] { continue }

        var revNode: HotwordTrieNode? = revRoot
        for p in stride(from: pos - 1, through: 0, by: -1) {
            revNode = revNode?.children[chars[p]]
            guard let cur = revNode else { break }
            let termId = cur.termId
            if termId < 0 { continue }
            if p != map.clusterStart[p] { continue }

            var rightSt = termEndsAscii[termId] ? cSt : bestSt
            if let sameEntry = sMap?[termId], (rightSt == nil || sameEntry.count > rightSt!.count) {
                rightSt = sameEntry
            }
            guard let r = rightSt else { continue }

            let nextSt = advanceSwiftDistinct3(r, termId: termId)
            if !termStartsAscii[termId] || p == 0 {
                revCleared[p] = pickBetter(revCleared[p], nextSt)
            } else {
                revStartedAscii[p] = pickBetter(revStartedAscii[p], nextSt)
                if termEndsAscii[termId] && p > 0 && chars[p - 1] == termLastChars[termId] {
                    var targetMap = revSame[p] ?? [:]
                    targetMap[termId] = pickBetter(targetMap[termId], nextSt)
                    revSame[p] = targetMap
                }
            }

            if nextSt.count >= 3 && p > 0 {
                let (valid, sentEnd) = isValidSwiftTrailingLeftBoundary(map, p: p, termStartsAscii: termStartsAscii[termId])
                if valid && sentEnd && p < bestTermStart {
                    bestTermStart = p
                }
            }
        }
    }

    return bestTermStart
}

private func findSwiftTrailingHallucinationCut(
    map: SwiftNormalizedClusterMap,
    revRoot: HotwordTrieNode,
    termStartsAscii: [Bool],
    termEndsAscii: [Bool],
    termLastChars: [Character]
) -> Int {
    let n = map.chars.count
    guard n > 0 else { return n }
    let startA = findSwiftTrailingRuleACut(map: map, revRoot: revRoot, termStartsAscii: termStartsAscii)
    let startB = findSwiftTrailingRuleBCut(
        map: map,
        revRoot: revRoot,
        termStartsAscii: termStartsAscii,
        termEndsAscii: termEndsAscii,
        termLastChars: termLastChars
    )
    let bestTermStart = min(startA, startB)
    guard bestTermStart < n else { return n }
    var cutNorm = bestTermStart
    while cutNorm > 0 {
        let c = map.clusterStart[cutNorm - 1]
        var allWeak = true
        for k in c..<cutNorm where !map.isWeakTrailingSep[k] {
            allWeak = false
            break
        }
        if !allWeak { break }
        cutNorm = c
    }
    return cutNorm
}

func stripVoiceHotwordHallucination(_ text: String, hotwordsContext: String?, allowSingle: Bool = false) -> String {
    guard !text.isEmpty, let hotwordsContext, !hotwordsContext.isEmpty else { return text }
    let splitTerms = hotwordsContext
        .split(whereSeparator: { $0 == "," || $0 == "\n" || $0 == "\r" })
        .map { String($0) }
    return stripVoiceHotwordHallucination(text, hotwordTerms: splitTerms, allowSingle: allowSingle)
}

func stripVoiceHotwordHallucination(_ text: String, hotwordTerms: [String], allowSingle: Bool = false, wholeOnly: Bool = false) -> String {
    guard !text.isEmpty, !hotwordTerms.isEmpty else { return text }

    var seen = Set<[Character]>()
    var normalizedTerms: [[Character]] = []
    for raw in hotwordTerms {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { continue }
        let norm = normalizeHotwordMatchCharacters(trimmed)
        guard !norm.isEmpty, !seen.contains(norm) else { continue }
        seen.insert(norm)
        normalizedTerms.append(norm)
    }
    guard !normalizedTerms.isEmpty else { return text }

    let root = HotwordTrieNode()
    let revRoot = HotwordTrieNode()
    var termStartsAscii = [Bool](repeating: false, count: normalizedTerms.count)
    var termEndsAscii = [Bool](repeating: false, count: normalizedTerms.count)
    var termFirstChars = [Character](repeating: "\0", count: normalizedTerms.count)
    var termLastChars = [Character](repeating: "\0", count: normalizedTerms.count)
    for (termId, norm) in normalizedTerms.enumerated() {
        termStartsAscii[termId] = isAsciiAlnumOrUnderscore(norm[0])
        termEndsAscii[termId] = isAsciiAlnumOrUnderscore(norm[norm.count - 1])
        termFirstChars[termId] = norm[0]
        termLastChars[termId] = norm[norm.count - 1]

        var node = root
        for ch in norm {
            if let child = node.children[ch] {
                node = child
            } else {
                let child = HotwordTrieNode()
                node.children[ch] = child
                node = child
            }
        }
        node.termId = termId

        var revNode = revRoot
        for ch in norm.reversed() {
            if let child = revNode.children[ch] {
                revNode = child
            } else {
                let child = HotwordTrieNode()
                revNode.children[ch] = child
                revNode = child
            }
        }
        revNode.termId = termId
    }

    // Whole-string check normalizes the entire text via NFKC directly to preserve cross-codepoint Hangul/combining composition.
    let chars = normalizeHotwordMatchCharacters(text)
    let n = chars.count
    guard n > 0 else { return text }

    let inf = 0x3FFF_FFFF
    var cleared = [Int](repeating: inf, count: n + 1)
    var endedAscii = [Int](repeating: inf, count: n + 1)
    var sameTermStates: [[Int: Int]?]? = nil
    cleared[0] = 0

    for pos in 0..<n {
        let cCount = cleared[pos]
        let aCount = endedAscii[pos]
        let sameMap = sameTermStates?[pos] ?? nil
        sameTermStates?[pos] = nil
        if cCount == inf && aCount == inf && sameMap == nil { continue }
        let bestAtPos = min(cCount, aCount)

        if isHotwordHallucinationSeparator(chars[pos]) {
            var sepMin = bestAtPos
            if let sameMap {
                for cost in sameMap.values where cost < sepMin {
                    sepMin = cost
                }
            }
            if sepMin < cleared[pos + 1] {
                cleared[pos + 1] = sepMin
            }
        }

        var node: HotwordTrieNode? = root
        for p in pos..<n {
            node = node?.children[chars[p]]
            guard let cur = node else { break }
            let termId = cur.termId
            if termId < 0 { continue }

            var startCost = termStartsAscii[termId] ? cCount : bestAtPos
            if let sameCost = sameMap?[termId], sameCost < startCost {
                startCost = sameCost
            }
            if startCost >= inf { continue }

            let endPos = p + 1
            let nextCost = startCost + 1
            if !termEndsAscii[termId] || endPos == n {
                if nextCost < cleared[endPos] {
                    cleared[endPos] = nextCost
                }
            } else {
                if nextCost < endedAscii[endPos] {
                    endedAscii[endPos] = nextCost
                }
                if termStartsAscii[termId] && chars[endPos] == termFirstChars[termId] {
                    if sameTermStates == nil {
                        sameTermStates = [[Int: Int]?](repeating: nil, count: n + 1)
                    }
                    var targetMap = sameTermStates![endPos] ?? [:]
                    if let prev = targetMap[termId] {
                        if nextCost < prev { targetMap[termId] = nextCost }
                    } else {
                        targetMap[termId] = nextCost
                    }
                    sameTermStates![endPos] = targetMap
                }
            }
        }
    }

    let minMatches = min(cleared[n], endedAscii[n])
    if minMatches < inf {
        if minMatches >= 2 { return "" }
        if allowSingle && minMatches == 1 { return "" }
        return text
    }
    if wholeOnly { return text }

    var current = text
    let wholeMap = buildSwiftNormalizedClusterMap(current)
    let leadCutNorm = findSwiftLeadingHallucinationCut(
        map: wholeMap,
        root: root,
        termStartsAscii: termStartsAscii,
        termEndsAscii: termEndsAscii,
        termFirstChars: termFirstChars
    )
    if leadCutNorm > 0 && leadCutNorm < wholeMap.chars.count {
        current = String(current[wholeMap.normToRawIndex[leadCutNorm]...])
    }
    guard !current.isEmpty else { return "" }

    let tailMap = leadCutNorm > 0 ? buildSwiftNormalizedClusterMap(current) : wholeMap
    let tailCutNorm = findSwiftTrailingHallucinationCut(
        map: tailMap,
        revRoot: revRoot,
        termStartsAscii: termStartsAscii,
        termEndsAscii: termEndsAscii,
        termLastChars: termLastChars
    )
    if tailCutNorm < tailMap.chars.count {
        current = String(current[..<tailMap.normToRawIndex[tailCutNorm]])
    }
    return current
}

struct QwenSegmentedDecodeResult {
    let text: String
    let tokens: [Int32]
}

final class QwenSegmentedDecodeEngine {
    typealias DecodeFn = (
        _ audio: [Float],
        _ prefixTokens: [Int32],
        _ checkCancellation: () throws -> Void
    ) throws -> QwenSegmentedDecodeResult?

    typealias RollbackPrefixFn = (
        _ tokens: [Int32],
        _ rollbackCount: Int,
        _ expectLanguageHeader: Bool
    ) -> [Int32]

    private let initialStrideSamples: Int
    private let strideSamples: Int
    private let maxSegmentSamples: Int
    private let rollbackTokenCount: Int
    private let expectLanguageHeader: Bool
    private let hotwordTerms: [String]
    private let decodeFn: DecodeFn
    private let rollbackPrefixFn: RollbackPrefixFn
    private let emitJsonFn: ([String: Any]) -> Void
    private let onLoopFinishedFn: () -> Void

    private let lock = NSLock()
    private let workSignal = DispatchSemaphore(value: 0)

    private var pendingSamples: [Float] = []
    private var activeSegment: [Float] = []
    private var lastDecodedCount = 0
    private var committedText = ""
    private var committedHasTrustedRealText = false
    private var committedPendingSingleHotword = false
    private var activeText = ""
    private var activeTrustedRealText = ""
    private var activePendingSingleHotword = false
    private var retractedSegmentSingleHotword = false
    private var pendingRetractionFinal = false
    private var confirmedTokens: [Int32] = []
    private var activeSegmentTrimStart: Int? = nil
    private var lastEmittedText = ""
    private var stopRequested = false
    private var producerFinished = false
    private var aborted = false

    init(
        initialStrideSamples: Int = 12_800,
        strideSamples: Int = 16_000,
        maxSegmentSamples: Int = 216_000,
        rollbackTokenCount: Int = 5,
        expectLanguageHeader: Bool,
        hotwordTerms: [String] = [],
        decodeFn: @escaping DecodeFn,
        rollbackPrefixFn: @escaping RollbackPrefixFn,
        emitJsonFn: @escaping ([String: Any]) -> Void,
        onLoopFinishedFn: @escaping () -> Void = {}
    ) {
        self.initialStrideSamples = initialStrideSamples
        self.strideSamples = strideSamples
        self.maxSegmentSamples = maxSegmentSamples
        self.rollbackTokenCount = rollbackTokenCount
        self.expectLanguageHeader = expectLanguageHeader
        self.hotwordTerms = hotwordTerms
        self.decodeFn = decodeFn
        self.rollbackPrefixFn = rollbackPrefixFn
        self.emitJsonFn = emitJsonFn
        self.onLoopFinishedFn = onLoopFinishedFn
    }

    func preload(_ initial: [Float]) {
        guard !initial.isEmpty else { return }
        lock.lock()
        let active = !producerFinished && !aborted
        if active {
            pendingSamples.append(contentsOf: initial)
        }
        lock.unlock()
        if active {
            workSignal.signal()
        }
    }

    @discardableResult
    func enqueue(_ samples: [Float]) -> Bool {
        guard !samples.isEmpty else { return false }
        lock.lock()
        let active = !producerFinished && !aborted
        if active {
            pendingSamples.append(contentsOf: samples)
        }
        let shouldWake = active && !pendingSamples.isEmpty
        lock.unlock()
        if shouldWake {
            workSignal.signal()
        }
        return active
    }

    func canAcceptCaptureSamples() -> Bool {
        lock.lock()
        let active = !producerFinished && !aborted
        lock.unlock()
        return active
    }

    func markProducerFinished() {
        lock.lock()
        producerFinished = true
        lock.unlock()
        workSignal.signal()
    }

    func requestStop(abort: Bool, producerAlsoFinished: Bool) {
        lock.lock()
        stopRequested = true
        if abort {
            aborted = true
            producerFinished = true
        } else if producerAlsoFinished {
            producerFinished = true
        }
        lock.unlock()
        workSignal.signal()
    }

    private func isAbortedNow() -> Bool {
        lock.lock()
        let cancel = aborted
        lock.unlock()
        return cancel
    }

    @discardableResult
    private func emitJsonIfNotAborted(_ payload: [String: Any]) -> Bool {
        lock.lock()
        let cancel = aborted
        if !cancel {
            emitJsonFn(payload)
        }
        lock.unlock()
        return !cancel
    }

    private func emitFinalFromCurrentState() {
        if !lastEmittedText.isEmpty || !committedText.isEmpty || pendingRetractionFinal || retractedSegmentSingleHotword || !activeText.isEmpty {
            let dropRetractedCommitted = !hotwordTerms.isEmpty
                && committedPendingSingleHotword
                && !committedHasTrustedRealText
                && (retractedSegmentSingleHotword || pendingRetractionFinal)
            let baseCommitted = dropRetractedCommitted ? "" : committedText
            let rawFinalCombined = !baseCommitted.isEmpty && !activeText.isEmpty
                ? joinTranscriptSegments(baseCommitted, activeText)
                : (!activeText.isEmpty
                    ? activeText
                    : (!lastEmittedText.isEmpty && !dropRetractedCommitted ? lastEmittedText : baseCommitted))
            let guardedCombined = hotwordTerms.isEmpty
                ? rawFinalCombined
                : stripVoiceHotwordHallucination(
                    rawFinalCombined,
                    hotwordTerms: hotwordTerms,
                    allowSingle: false,
                    wholeOnly: true
                )
            let finalCombined: String
            if !hotwordTerms.isEmpty
                && (retractedSegmentSingleHotword || pendingRetractionFinal)
                && !committedHasTrustedRealText
                && activeTrustedRealText.isEmpty {
                finalCombined = ""
            } else if !hotwordTerms.isEmpty && guardedCombined.isEmpty && !rawFinalCombined.isEmpty && committedHasTrustedRealText {
                finalCombined = committedText
            } else {
                finalCombined = guardedCombined
            }
            pendingRetractionFinal = false
            retractedSegmentSingleHotword = false
            lastEmittedText = finalCombined
            _ = emitJsonIfNotAborted([
                "type": "result",
                "text": finalCombined,
                "isFinal": true,
            ])
        }
    }

    func runLoop() {
        var skipNextWait = false
        while true {
            if !skipNextWait {
                _ = workSignal.wait(timeout: .now() + .milliseconds(250))
            }
            skipNextWait = false

            lock.lock()
            let isAborted = aborted
            let isStop = stopRequested
            let isProducerFinished = producerFinished
            if !pendingSamples.isEmpty {
                let remainingSpace = max(0, maxSegmentSamples - activeSegment.count)
                if pendingSamples.count > remainingSpace && remainingSpace > 0 {
                    activeSegment.append(contentsOf: pendingSamples.prefix(remainingSpace))
                    pendingSamples.removeFirst(remainingSpace)
                } else if remainingSpace > 0 {
                    activeSegment.append(contentsOf: pendingSamples)
                    pendingSamples.removeAll(keepingCapacity: true)
                }
            }
            let hasRemainingPending = !pendingSamples.isEmpty
            let currentLen = activeSegment.count
            let decodedCountSnapshot = lastDecodedCount
            let newCount = currentLen - decodedCountSnapshot
            lock.unlock()

            if isAborted {
                break
            }

            let isFinalPass = isStop && isProducerFinished && !hasRemainingPending
            if isFinalPass && newCount == 0 {
                emitFinalFromCurrentState()
                break
            }

            let threshold = decodedCountSnapshot == 0 ? initialStrideSamples : strideSamples
            if (isFinalPass && currentLen > 0) || newCount >= threshold || (currentLen >= maxSegmentSamples && hasRemainingPending) {
                let audioCopy: [Float]
                let prefixCopy: [Int32]
                let prevDecodedCount: Int
                lock.lock()
                audioCopy = activeSegment
                prefixCopy = confirmedTokens
                prevDecodedCount = lastDecodedCount
                lastDecodedCount = currentLen
                lock.unlock()

                let hasTrustedText = !activeTrustedRealText.isEmpty || (hotwordTerms.isEmpty && !activeText.isEmpty)
                let hasPriorActiveState = !activeText.isEmpty || !activeTrustedRealText.isEmpty || retractedSegmentSingleHotword || pendingRetractionFinal
                let speechBounds = scanSpeechEnergyRange(audioCopy[...], sampleRate: 16_000, stopOnFirst: false)
                let hasNewSpeech: Bool = {
                    guard let speechBounds else { return false }
                    return prevDecodedCount == 0 || speechBounds.last >= prevDecodedCount
                }()
                let onlyTrailingSilence = (speechBounds != nil) && !hasNewSpeech && hasPriorActiveState

                if onlyTrailingSilence {
                    // New samples contain only trailing silence; keep prior active/committed text without re-decoding.
                    if isFinalPass {
                        emitFinalFromCurrentState()
                        break
                    }
                } else {
                    let decodeAudio: [Float]
                    if speechBounds == nil {
                        decodeAudio = []
                        activeSegmentTrimStart = nil
                    } else if !prefixCopy.isEmpty {
                        let fixedStart = activeSegmentTrimStart ?? 0
                        decodeAudio = trimTrailingSilence(audioCopy, fixedStart: fixedStart)
                    } else if let trimmed = trimSilenceEdgesWithRange(audioCopy) {
                        decodeAudio = trimmed.samples
                        activeSegmentTrimStart = trimmed.range.lowerBound
                    } else {
                        decodeAudio = []
                        activeSegmentTrimStart = nil
                    }

                    if decodeAudio.isEmpty && (!hasTrustedText || isFinalPass) {
                        // Pure silence / faint noise floor: skip ASR decode so hotwords context cannot hallucinate.
                        if isFinalPass && (!lastEmittedText.isEmpty || !committedText.isEmpty || pendingRetractionFinal || activePendingSingleHotword) {
                            let finalCombined: String
                            if hotwordTerms.isEmpty {
                                finalCombined = !lastEmittedText.isEmpty ? lastEmittedText : committedText
                            } else {
                                finalCombined = (!lastEmittedText.isEmpty && !activePendingSingleHotword) ? lastEmittedText : committedText
                            }
                            pendingRetractionFinal = false
                            activePendingSingleHotword = false
                            lastEmittedText = finalCombined
                            _ = emitJsonIfNotAborted([
                                "type": "result",
                                "text": finalCombined,
                                "isFinal": true,
                            ])
                        }
                    } else if !decodeAudio.isEmpty {
                        var decodedResult: QwenSegmentedDecodeResult? = nil
                        var decodeFailed = false
                        do {
                            decodedResult = try decodeFn(
                                decodeAudio,
                                prefixCopy,
                                { [weak self] in
                                    guard let self else { throw CancellationError() }
                                    if self.isAbortedNow() { throw CancellationError() }
                                }
                            )
                        } catch is CancellationError {
                            break
                        } catch {
                            decodeFailed = true
                            fputs("[QwenSegmentedDecodeEngine] decode failed (isFinal=\(isFinalPass) samples=\(decodeAudio.count)): \(type(of: error)) \(error.localizedDescription)\n", stderr)
                            fflush(stderr)
                            if isFinalPass {
                                if !lastEmittedText.isEmpty || !committedText.isEmpty {
                                    let rawFinal = !lastEmittedText.isEmpty ? lastEmittedText : committedText
                                    let sanitizedFinal = hotwordTerms.isEmpty
                                        ? rawFinal
                                        : stripVoiceHotwordHallucination(rawFinal, hotwordTerms: hotwordTerms, allowSingle: false, wholeOnly: true)
                                    pendingRetractionFinal = false
                                    _ = emitJsonIfNotAborted([
                                        "type": "result",
                                        "text": sanitizedFinal,
                                        "isFinal": true,
                                    ])
                                } else {
                                    _ = emitJsonIfNotAborted([
                                        "type": "error",
                                        "code": "helper_error",
                                        "message": "Speech decoding failed",
                                    ])
                                }
                            }
                        }
                        if !decodeFailed, let result = decodedResult {
                        if isAbortedNow() {
                            break
                        }
                        let rawText = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
                        let hasHotwords = !hotwordTerms.isEmpty
                        if !hasHotwords {
                            let previousActiveText = activeText
                            let text = sanitizeAsrRepetitionLoop(rawText)
                            let hitRepetitionLoop = text != rawText
                            if isFinalPass && text.isEmpty && !previousActiveText.isEmpty {
                                activeText = previousActiveText
                            } else {
                                activeText = text
                            }
                            if hitRepetitionLoop {
                                confirmedTokens = []
                                activeSegmentTrimStart = nil
                            } else if !isFinalPass {
                                confirmedTokens = rollbackPrefixFn(
                                    result.tokens,
                                    rollbackTokenCount,
                                    expectLanguageHeader
                                )
                            }
                            var combined = joinTranscriptSegments(committedText, activeText)
                            if isFinalPass && combined.isEmpty && !lastEmittedText.isEmpty && !hitRepetitionLoop {
                                combined = lastEmittedText
                            }
                            if !combined.isEmpty && (combined != lastEmittedText || isFinalPass) {
                                lastEmittedText = combined
                                if !emitJsonIfNotAborted([
                                    "type": "result",
                                    "text": combined,
                                    "isFinal": isFinalPass,
                                ]) {
                                    break
                                }
                            }
                        } else {
                        let preHallucination = stripVoiceHotwordHallucination(
                            rawText,
                            hotwordTerms: hotwordTerms,
                            allowSingle: false
                        )
                        let afterRepetition = sanitizeAsrRepetitionLoop(preHallucination)
                        let text = stripVoiceHotwordHallucination(
                            afterRepetition,
                            hotwordTerms: hotwordTerms,
                            allowSingle: false
                        )
                        let hitHotwordHallucination = !rawText.isEmpty && text.isEmpty && (preHallucination.isEmpty || !afterRepetition.isEmpty)
                        let hitAnyGuard = text != rawText
                        let hasRealNonHotword = !text.isEmpty && !stripVoiceHotwordHallucination(
                            text,
                            hotwordTerms: hotwordTerms,
                            allowSingle: true
                        ).isEmpty
                        let hadRetractedSingleHotword = pendingRetractionFinal || retractedSegmentSingleHotword
                        let blockedRetractedSingleHotword =
                            hadRetractedSingleHotword
                            && !hasRealNonHotword
                            && activeTrustedRealText.isEmpty
                        let blockedTrustedOverwriteSingleHotword =
                            isFinalPass
                            && !text.isEmpty
                            && !hasRealNonHotword
                            && !activeTrustedRealText.isEmpty

                        if hitHotwordHallucination
                            || blockedRetractedSingleHotword
                            || blockedTrustedOverwriteSingleHotword
                            || (text.isEmpty && (activePendingSingleHotword || !activeTrustedRealText.isEmpty)) {
                            confirmedTokens = []
                            activeSegmentTrimStart = nil
                            let dropRetractedCommitted =
                                committedPendingSingleHotword
                                && !committedHasTrustedRealText
                                && (retractedSegmentSingleHotword || pendingRetractionFinal || activePendingSingleHotword)
                            let trustedCommitted = dropRetractedCommitted ? "" : committedText
                            if !activeTrustedRealText.isEmpty {
                                activeText = activeTrustedRealText
                                let combined = joinTranscriptSegments(trustedCommitted, activeText)
                                if !combined.isEmpty && (combined != lastEmittedText || isFinalPass) {
                                    lastEmittedText = combined
                                    pendingRetractionFinal = false
                                    retractedSegmentSingleHotword = false
                                    if !emitJsonIfNotAborted([
                                        "type": "result",
                                        "text": combined,
                                        "isFinal": isFinalPass,
                                    ]) {
                                        break
                                    }
                                }
                            } else if !trustedCommitted.isEmpty {
                                activeText = ""
                                if activePendingSingleHotword {
                                    retractedSegmentSingleHotword = true
                                }
                                activePendingSingleHotword = false
                                if isFinalPass {
                                    retractedSegmentSingleHotword = false
                                }
                                if trustedCommitted != lastEmittedText || isFinalPass {
                                    lastEmittedText = trustedCommitted
                                    pendingRetractionFinal = false
                                    if !emitJsonIfNotAborted([
                                        "type": "result",
                                        "text": trustedCommitted,
                                        "isFinal": isFinalPass,
                                    ]) {
                                        break
                                    }
                                }
                            } else if activePendingSingleHotword || blockedRetractedSingleHotword || blockedTrustedOverwriteSingleHotword {
                                activeText = ""
                                if activePendingSingleHotword {
                                    retractedSegmentSingleHotword = true
                                }
                                activePendingSingleHotword = false
                                if isFinalPass {
                                    retractedSegmentSingleHotword = false
                                }
                                if !lastEmittedText.isEmpty || (isFinalPass && (pendingRetractionFinal || blockedRetractedSingleHotword)) {
                                    lastEmittedText = ""
                                    pendingRetractionFinal = !isFinalPass
                                    if !emitJsonIfNotAborted([
                                        "type": "result",
                                        "text": "",
                                        "isFinal": isFinalPass,
                                    ]) {
                                        break
                                    }
                                }
                            } else {
                                activeText = ""
                            }
                        } else {
                            activeText = text
                            if !text.isEmpty {
                                if hasRealNonHotword {
                                    activeTrustedRealText = text
                                    activePendingSingleHotword = false
                                    retractedSegmentSingleHotword = false
                                    if !committedText.isEmpty {
                                        committedHasTrustedRealText = true
                                        committedPendingSingleHotword = false
                                    }
                                } else if activeTrustedRealText.isEmpty {
                                    activePendingSingleHotword = true
                                }
                            }
                            if hitAnyGuard {
                                confirmedTokens = []
                                activeSegmentTrimStart = nil
                            } else if !isFinalPass {
                                confirmedTokens = rollbackPrefixFn(
                                    result.tokens,
                                    rollbackTokenCount,
                                    expectLanguageHeader
                                )
                            }
                            let rawCombined = joinTranscriptSegments(committedText, activeText)
                            let combined = stripVoiceHotwordHallucination(
                                rawCombined,
                                hotwordTerms: hotwordTerms,
                                allowSingle: false,
                                wholeOnly: true
                            )
                            if !rawCombined.isEmpty && combined.isEmpty {
                                // Cross-segment concatenation formed a pure repeated-hotword hallucination:
                                // retract instead of emitting "IM.codes IM.codes".
                                activeText = ""
                                activePendingSingleHotword = false
                                confirmedTokens = []
                                activeSegmentTrimStart = nil
                                if !committedHasTrustedRealText {
                                    committedText = ""
                                    committedPendingSingleHotword = false
                                }
                                retractedSegmentSingleHotword = true
                                if !lastEmittedText.isEmpty || isFinalPass {
                                    lastEmittedText = ""
                                    pendingRetractionFinal = !isFinalPass
                                    if !emitJsonIfNotAborted([
                                        "type": "result",
                                        "text": "",
                                        "isFinal": isFinalPass,
                                    ]) {
                                        break
                                    }
                                }
                            } else {
                                if !combined.isEmpty && (combined != lastEmittedText || isFinalPass) {
                                    lastEmittedText = combined
                                    pendingRetractionFinal = false
                                    if isFinalPass && hasRealNonHotword {
                                        retractedSegmentSingleHotword = false
                                    }
                                    if !emitJsonIfNotAborted([
                                        "type": "result",
                                        "text": combined,
                                        "isFinal": isFinalPass,
                                    ]) {
                                        break
                                    }
                                }
                            }
                        }
                        }
                        }
                    } else {
                    if isAbortedNow() {
                        break
                    }
                    if isFinalPass && (!lastEmittedText.isEmpty || !committedText.isEmpty || pendingRetractionFinal) {
                        let rawFinal = !lastEmittedText.isEmpty ? lastEmittedText : committedText
                        let sanitizedFinal = hotwordTerms.isEmpty
                            ? rawFinal
                            : stripVoiceHotwordHallucination(rawFinal, hotwordTerms: hotwordTerms, allowSingle: false, wholeOnly: true)
                        let finalCombined = (retractedSegmentSingleHotword && !committedHasTrustedRealText && !sanitizedFinal.isEmpty && stripVoiceHotwordHallucination(sanitizedFinal, hotwordTerms: hotwordTerms, allowSingle: true).isEmpty)
                            ? ""
                            : sanitizedFinal
                        pendingRetractionFinal = false
                        _ = emitJsonIfNotAborted([
                            "type": "result",
                            "text": finalCombined,
                            "isFinal": true,
                        ])
                    }
                }
                } // end !onlyTrailingSilence

                if !isFinalPass && currentLen >= maxSegmentSamples {
                    let nextCommitted = hotwordTerms.isEmpty
                        ? joinTranscriptSegments(committedText, activeText)
                        : stripVoiceHotwordHallucination(
                            joinTranscriptSegments(committedText, activeText),
                            hotwordTerms: hotwordTerms,
                            allowSingle: false,
                            wholeOnly: true
                        )
                    if !activeTrustedRealText.isEmpty || (hotwordTerms.isEmpty && !activeText.isEmpty) {
                        committedHasTrustedRealText = true
                        committedPendingSingleHotword = false
                    } else if !hotwordTerms.isEmpty && !committedHasTrustedRealText && !nextCommitted.isEmpty {
                        committedPendingSingleHotword = true
                    } else if nextCommitted.isEmpty && !committedHasTrustedRealText {
                        committedHasTrustedRealText = false
                        committedPendingSingleHotword = false
                    }
                    committedText = nextCommitted
                    activeText = ""
                    activeTrustedRealText = ""
                    activePendingSingleHotword = false
                    confirmedTokens = []
                    activeSegmentTrimStart = nil
                    lock.lock()
                    activeSegment.removeAll(keepingCapacity: true)
                    lastDecodedCount = 0
                    lock.unlock()
                }
            }

            if isFinalPass {
                break
            }
            if hasRemainingPending || (isStop && isProducerFinished) {
                skipNextWait = true
            }
        }

        onLoopFinishedFn()
    }
}

// MARK: - End Segmented Decode Engine

final class QwenStreamingSession {
    private let sampleRate = 16_000
    private let maxSegmentSamples = 216_000 // 13.5s bounded segment
    private let rollbackTokenCount = 5

    private let model: Qwen3ASRModel
    private let hotwordsContext: String?
    private let hotwordTerms: [String]
    private let decodeQueue: DispatchQueue
    private let unloadOnFinish: Bool
    private let healthTracker: CaptureDeviceHealthTracker?
    private let captureQueue = DispatchQueue(label: "com.imcodes.pc-app.qwen3asr.capture", qos: .userInteractive)
    private let captureLifecycleQueue = DispatchQueue(label: "com.imcodes.pc-app.qwen3asr.capture-lifecycle", qos: .userInitiated)
    private let runtimeErrorQueue: OperationQueue = {
        let queue = OperationQueue()
        queue.name = "com.imcodes.pc-app.qwen3asr.runtime-error"
        queue.maxConcurrentOperationCount = 1
        queue.qualityOfService = .userInitiated
        return queue
    }()
    private var captureSession: AVCaptureSession?
    private var captureOutput: AVCaptureAudioDataOutput?
    private var captureDelegate: CaptureAudioDelegate?
    private var captureRuntimeObserver: NSObjectProtocol?
    private var fallbackConverter: AVAudioConverter?
    private var fallbackInputSignature: String?
    private var pcmMode = false
    private let lock = NSLock()
    private let doneSemaphore = DispatchSemaphore(value: 0)

    private var lastLevelEmit = Date.distantPast
    private var stopRequested = false
    private var aborted = false
    private var finished = false
    private var didEmitStart = false
    private var startedWorker = false
    private var startFailed = false
    private var inStartRunning = false
    private var captureAttempt: UInt64 = 0
    private var gotFirstSampleBufferForAttempt = false
    private var startupWatchdogWorkItem: DispatchWorkItem?
    private var remainingCandidates: [AVCaptureDevice] = []
    private var triedDeviceUIDs: Set<String> = []
    private var lastStartFailureReason: String?
    private var explicitFailureReason: String?
    private var requestedDeviceUID: String?
    private var clamshellClosed = false
    private var emitEndOnStartFailure = true
    private var onFinishCallback: (() -> Void)?
    private var decodeEngine: QwenSegmentedDecodeEngine?

    var didFailToStart: Bool {
        lock.lock()
        defer { lock.unlock() }
        return startFailed
    }

    init(
        model: Qwen3ASRModel,
        hotwordsContext: String?,
        hotwordTerms: [String],
        decodeQueue: DispatchQueue,
        unloadOnFinish: Bool,
        healthTracker: CaptureDeviceHealthTracker? = nil
    ) {
        self.model = model
        self.hotwordsContext = hotwordsContext
        self.hotwordTerms = hotwordTerms
        self.decodeQueue = decodeQueue
        self.unloadOnFinish = unloadOnFinish
        self.healthTracker = healthTracker
    }

    private func cancelStartupWatchdogLocked() {
        startupWatchdogWorkItem?.cancel()
        startupWatchdogWorkItem = nil
    }

    private func emitIfActive(_ payload: [String: Any], allowAfterStop: Bool = false) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if aborted || finished || (!allowAfterStop && stopRequested) {
            return false
        }
        emitJson(payload)
        return true
    }

    private func makeDecodeEngine(language: String?) -> QwenSegmentedDecodeEngine {
        let model = self.model
        let hotwordsContext = self.hotwordsContext
        let hotwordTerms = self.hotwordTerms
        let sampleRate = self.sampleRate
        let rollbackTokenCount = self.rollbackTokenCount
        let maxSegmentSamples = self.maxSegmentSamples
        return QwenSegmentedDecodeEngine(
            maxSegmentSamples: maxSegmentSamples,
            rollbackTokenCount: rollbackTokenCount,
            expectLanguageHeader: language == nil,
            hotwordTerms: hotwordTerms,
            decodeFn: { samples, prefixTokens, checkCancellation in
                let options = Qwen3DecodingOptions(
                    maxTokens: 192,
                    language: language,
                    context: hotwordsContext
                )
                let result = try model.transcribeSegmentWithCancellation(
                    audio: samples,
                    sampleRate: sampleRate,
                    options: options,
                    prefixTokens: prefixTokens,
                    checkCancellation: checkCancellation
                )
                return QwenSegmentedDecodeResult(text: result.text, tokens: result.tokens)
            },
            rollbackPrefixFn: { tokens, rollbackCount, expectLangHeader in
                model.safePrefixTokensForRollback(
                    tokens,
                    rollbackCount: rollbackCount,
                    expectLanguageHeader: expectLangHeader
                )
            },
            emitJsonFn: { [weak self] payload in
                _ = self?.emitIfActive(payload, allowAfterStop: true)
            }
        )
    }

    private func failStart(code: String, message: String? = nil, emitEndOnStartFailure: Bool) {
        var payload: [String: Any] = ["type": "error", "code": code]
        if let message {
            payload["message"] = message
        }
        lock.lock()
        if finished || aborted || stopRequested {
            lock.unlock()
            return
        }
        startFailed = true
        let engine = decodeEngine
        let workerRunning = startedWorker
        cancelStartupWatchdogLocked()
        emitJson(payload)
        if !workerRunning && !emitEndOnStartFailure && !finished {
            finished = true
            let cb = onFinishCallback
            onFinishCallback = nil
            lock.unlock()
            cb?()
            doneSemaphore.signal()
            return
        }
        lock.unlock()

        if workerRunning {
            engine?.requestStop(abort: true, producerAlsoFinished: true)
            engine?.markProducerFinished()
            finish()
        } else if emitEndOnStartFailure {
            finish()
        }
    }

    func start(
        localeTag: String?,
        deviceUID: String?,
        emitEndOnStartFailure: Bool,
        initialSamples: [Float] = [],
        onFinish: (() -> Void)? = nil
    ) -> Bool {
        onFinishCallback = onFinish
        let language = Qwen3ASRModel.resolveLanguage(localeTag)
        let engine = makeDecodeEngine(language: language)
        let closed = isMacBookClamshellClosed()
        let explicitUID = normalizeExplicitDeviceUID(deviceUID)
        let cooldownExcluded = healthTracker?.prepareForRequest(requestedUID: deviceUID) ?? []
        var candidates = resolveCaptureDeviceCandidates(
            deviceUID: deviceUID,
            clamshellClosed: closed,
            excludingUIDs: cooldownExcluded
        )
        // Never clear cooldown to resurrect unhealthy fallback mics during an explicit device request.
        if candidates.isEmpty && !cooldownExcluded.isEmpty && explicitUID == nil {
            healthTracker?.clearAll()
            candidates = resolveCaptureDeviceCandidates(
                deviceUID: deviceUID,
                clamshellClosed: closed,
                excludingUIDs: []
            )
        }

        lock.lock()
        decodeEngine = engine
        requestedDeviceUID = deviceUID
        clamshellClosed = closed
        self.emitEndOnStartFailure = emitEndOnStartFailure
        remainingCandidates = candidates
        triedDeviceUIDs = []
        lastStartFailureReason = nil
        explicitFailureReason = nil
        lock.unlock()

        engine.preload(initialSamples)

        guard !candidates.isEmpty else {
            if let explicitUID {
                failStart(
                    code: "audio_engine_failed",
                    message: resolveMissingCandidatesMessage(requestedUID: explicitUID, devices: listCaptureDeviceCandidates()),
                    emitEndOnStartFailure: emitEndOnStartFailure
                )
            } else {
                failStart(code: "no_audio_input", emitEndOnStartFailure: emitEndOnStartFailure)
            }
            return false
        }

        captureLifecycleQueue.async { [weak self] in
            self?.startNextCaptureCandidate(previousFailedUID: nil, previousReason: nil)
        }
        return true
    }

    private func startNextCaptureCandidate(previousFailedUID: String?, previousReason: String?) {
        lock.lock()
        if stopRequested || aborted || finished {
            lock.unlock()
            return
        }
        var nextDevice: AVCaptureDevice?
        while !remainingCandidates.isEmpty {
            let candidate = remainingCandidates.removeFirst()
            if triedDeviceUIDs.insert(candidate.uniqueID).inserted {
                nextDevice = candidate
                break
            }
        }
        let reqUID = requestedDeviceUID
        let clamshellClosed = self.clamshellClosed
        let endOnFail = emitEndOnStartFailure
        let failureMsg = formatExhaustedCaptureFailureMessage(
            explicitUID: reqUID,
            explicitFailureReason: explicitFailureReason,
            lastFailureReason: previousReason ?? lastStartFailureReason
        )
        let alreadyStarted = didEmitStart
        guard let captureDevice = nextDevice else {
            cancelStartupWatchdogLocked()
            lock.unlock()
            failStart(
                code: "audio_engine_failed",
                message: failureMsg,
                emitEndOnStartFailure: endOnFail
            )
            return
        }
        captureAttempt &+= 1
        let attempt = captureAttempt
        gotFirstSampleBufferForAttempt = false
        cancelStartupWatchdogLocked()
        lock.unlock()

        if let previousFailedUID {
            fputs("[imcodes-speech-mlx] capture device fallback from=\"\(previousFailedUID)\" to=\"\(captureDevice.uniqueID)\" reason=\"\(previousReason ?? "startup_failed")\"\n", stderr)
        }
        fputs("[imcodes-speech-mlx] capture device name=\"\(captureDevice.localizedName)\" uid=\"\(captureDevice.uniqueID)\" requested=\"\(reqUID ?? "auto")\" clamshellClosed=\(clamshellClosed) attempt=\(attempt)\n", stderr)

        let session = AVCaptureSession()
        let failedUID = captureDevice.uniqueID
        let failedName = captureDevice.localizedName
        let deviceInput: AVCaptureDeviceInput
        do {
            deviceInput = try AVCaptureDeviceInput(device: captureDevice)
        } catch {
            let msg = "\(failedName): \(error.localizedDescription)"
            fputs("[imcodes-speech-mlx] AVCaptureDeviceInput failed uid=\"\(failedUID)\": \(msg)\n", stderr)
            healthTracker?.markUnhealthy(uid: failedUID)
            lock.lock()
            recordCandidateFailureLocked(uid: failedUID, reason: msg)
            lock.unlock()
            startNextCaptureCandidate(previousFailedUID: failedUID, previousReason: msg)
            return
        }

        let audioOutput = AVCaptureAudioDataOutput()
        audioOutput.audioSettings = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: Double(sampleRate),
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsNonInterleaved: true,
            AVLinearPCMIsBigEndianKey: false,
        ]

        let delegate = CaptureAudioDelegate { [weak self] sampleBuffer in
            self?.appendCaptureSampleBuffer(sampleBuffer, attempt: attempt)
        }
        audioOutput.setSampleBufferDelegate(delegate, queue: captureQueue)

        session.beginConfiguration()
        guard session.canAddInput(deviceInput), session.canAddOutput(audioOutput) else {
            session.commitConfiguration()
            audioOutput.setSampleBufferDelegate(nil, queue: nil)
            let msg = "\(failedName): Capture input/output rejected"
            healthTracker?.markUnhealthy(uid: failedUID)
            lock.lock()
            recordCandidateFailureLocked(uid: failedUID, reason: msg)
            lock.unlock()
            startNextCaptureCandidate(previousFailedUID: failedUID, previousReason: msg)
            return
        }
        session.addInput(deviceInput)
        session.addOutput(audioOutput)
        session.commitConfiguration()

        let observer = NotificationCenter.default.addObserver(
            forName: AVCaptureSession.runtimeErrorNotification,
            object: session,
            queue: runtimeErrorQueue
        ) { [weak self] notification in
            let err = notification.userInfo?[AVCaptureSessionErrorKey] as? NSError
            let msg = "\(failedName): \(err?.localizedDescription ?? "AVCaptureSession runtime error")"
            fputs("[imcodes-speech-mlx] AVCaptureSession runtime error uid=\"\(failedUID)\": \(msg)\n", stderr)
            self?.handleCaptureRuntimeError(attempt: attempt, deviceUID: failedUID, message: msg)
        }

        lock.lock()
        if attempt != captureAttempt || stopRequested || aborted || finished {
            lock.unlock()
            NotificationCenter.default.removeObserver(observer)
            audioOutput.setSampleBufferDelegate(nil, queue: nil)
            teardownLocalCaptureSession(session: session, output: audioOutput, observer: nil)
            return
        }
        captureSession = session
        captureOutput = audioOutput
        captureDelegate = delegate
        captureRuntimeObserver = observer
        inStartRunning = true
        lock.unlock()

        session.startRunning()

        lock.lock()
        inStartRunning = false
        let invalidated = (attempt != captureAttempt || stopRequested || aborted || finished)
        let isRunning = session.isRunning
        let gotFirst = gotFirstSampleBufferForAttempt
        lock.unlock()

        if invalidated {
            teardownCaptureSessionIfMatches(session: session)
            return
        }
        guard isRunning else {
            let msg = "\(failedName): Audio capture session failed to start"
            healthTracker?.markUnhealthy(uid: failedUID)
            teardownCaptureSessionIfMatches(session: session)
            lock.lock()
            recordCandidateFailureLocked(uid: failedUID, reason: msg)
            lock.unlock()
            startNextCaptureCandidate(previousFailedUID: failedUID, previousReason: msg)
            return
        }

        if !alreadyStarted {
            lock.lock()
            let shouldStart = !didEmitStart && !stopRequested && !aborted && !finished
            if shouldStart {
                didEmitStart = true
                startedWorker = true
                emitJson(["type": "start"])
            }
            lock.unlock()
            if shouldStart {
                decodeQueue.async { [weak self] in
                    self?.workerLoop()
                }
            } else {
                teardownCaptureSessionIfMatches(session: session)
                return
            }
        }

        if !gotFirst {
            let watchdog = DispatchWorkItem { [weak self] in
                self?.handleCaptureAttemptFailure(attempt: attempt, deviceUID: failedUID, reason: "\(failedName): no_audio_buffers_timeout")
            }
            lock.lock()
            if attempt == captureAttempt && !stopRequested && !aborted && !finished && !gotFirstSampleBufferForAttempt {
                cancelStartupWatchdogLocked()
                startupWatchdogWorkItem = watchdog
                let delayMs = Int(captureStartupNoBufferWatchdogSeconds * 1000.0)
                lock.unlock()
                DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: watchdog)
            } else {
                lock.unlock()
            }
        }
    }

    private func recordCandidateFailureLocked(uid: String, reason: String) {
        lastStartFailureReason = reason
        if let explicitUID = normalizeExplicitDeviceUID(requestedDeviceUID),
           explicitUID == uid,
           explicitFailureReason == nil {
            explicitFailureReason = reason
        }
    }

    private func handleCaptureAttemptFailure(attempt: UInt64, deviceUID: String, reason: String) {
        lock.lock()
        guard attempt == captureAttempt, !stopRequested, !aborted, !finished, !gotFirstSampleBufferForAttempt else {
            lock.unlock()
            return
        }
        cancelStartupWatchdogLocked()
        captureAttempt &+= 1
        recordCandidateFailureLocked(uid: deviceUID, reason: reason)
        let stillInStart = inStartRunning
        lock.unlock()

        healthTracker?.markUnhealthy(uid: deviceUID)
        if !stillInStart {
            teardownCaptureSession()
        }
        captureLifecycleQueue.async { [weak self] in
            self?.startNextCaptureCandidate(previousFailedUID: deviceUID, previousReason: reason)
        }
    }

    private func handleCaptureRuntimeError(attempt: UInt64, deviceUID: String, message: String) {
        lock.lock()
        guard attempt == captureAttempt, !stopRequested, !aborted, !finished else {
            lock.unlock()
            return
        }
        let beforeFirstBuffer = !gotFirstSampleBufferForAttempt
        if !beforeFirstBuffer {
            captureAttempt &+= 1
            emitJson([
                "type": "error",
                "code": "audio_engine_failed",
                "message": message,
            ])
        }
        lock.unlock()

        if beforeFirstBuffer {
            handleCaptureAttemptFailure(attempt: attempt, deviceUID: deviceUID, reason: message)
            return
        }
        healthTracker?.markUnhealthy(uid: deviceUID)
        stop(abort: true)
    }

    private func teardownLocalCaptureSession(
        session: AVCaptureSession?,
        output: AVCaptureAudioDataOutput?,
        observer: NSObjectProtocol?
    ) {
        if let observer {
            NotificationCenter.default.removeObserver(observer)
        }
        output?.setSampleBufferDelegate(nil, queue: nil)
        if let session {
            if session.isRunning {
                session.stopRunning()
            }
            session.beginConfiguration()
            for input in session.inputs {
                session.removeInput(input)
            }
            for existingOutput in session.outputs {
                session.removeOutput(existingOutput)
            }
            session.commitConfiguration()
        }
    }

    private func teardownCaptureSessionIfMatches(session target: AVCaptureSession) {
        lock.lock()
        if captureSession === target {
            let output = captureOutput
            let observer = captureRuntimeObserver
            captureSession = nil
            captureOutput = nil
            captureDelegate = nil
            captureRuntimeObserver = nil
            fallbackConverter = nil
            fallbackInputSignature = nil
            lock.unlock()
            teardownLocalCaptureSession(session: target, output: output, observer: observer)
        } else {
            lock.unlock()
            teardownLocalCaptureSession(session: target, output: nil, observer: nil)
        }
    }

    private func teardownCaptureSession() {
        lock.lock()
        let session = captureSession
        let output = captureOutput
        let observer = captureRuntimeObserver
        captureSession = nil
        captureOutput = nil
        captureDelegate = nil
        captureRuntimeObserver = nil
        fallbackConverter = nil
        fallbackInputSignature = nil
        lock.unlock()

        teardownLocalCaptureSession(session: session, output: output, observer: observer)
    }

    func startPcm(
        localeTag: String?,
        onFinish: (() -> Void)? = nil
    ) -> Bool {
        pcmMode = true
        onFinishCallback = onFinish
        let language = Qwen3ASRModel.resolveLanguage(localeTag)

        if !pcmMode {
            teardownCaptureSession()
        }
        let engine = makeDecodeEngine(language: language)
        lock.lock()
        decodeEngine = engine
        didEmitStart = true
        startedWorker = true
        lock.unlock()
        emitJson(["type": "start"])

        decodeQueue.async { [weak self] in
            self?.workerLoop()
        }
        return true
    }

    static func decodePcm16Base64(_ base64Data: String) -> [Float] {
        guard let raw = Data(base64Encoded: base64Data, options: [.ignoreUnknownCharacters]),
              raw.count >= 2 else {
            return []
        }
        let sampleCount = raw.count / 2
        var samples = [Float](repeating: 0, count: sampleCount)
        raw.withUnsafeBytes { ptr in
            guard let base = ptr.baseAddress else { return }
            let bytes = base.assumingMemoryBound(to: UInt8.self)
            for i in 0..<sampleCount {
                let lo = UInt16(bytes[i * 2])
                let hi = UInt16(bytes[i * 2 + 1])
                let signed = Int16(bitPattern: lo | (hi << 8))
                samples[i] = Float(signed) / 32768.0
            }
        }
        return samples
    }

    func pushPcm(base64Data: String) {
        let samples = Self.decodePcm16Base64(base64Data)
        guard !samples.isEmpty else { return }
        lock.lock()
        let engine = decodeEngine
        lock.unlock()
        _ = engine?.enqueue(samples)
    }

    func waitForCompletion(timeout: DispatchTime = .distantFuture) {
        _ = doneSemaphore.wait(timeout: timeout)
    }

    private func enqueueCapturedSamples(_ samples: [Float], attempt: UInt64? = nil) {
        let frameCount = samples.count
        guard frameCount > 0 else { return }
        var sumSquares: Float = 0
        for s in samples {
            sumSquares += s * s
        }
        let rms = sqrt(sumSquares / Float(frameCount))
        let levelValue = min(1.0, Double(rms * 4.0))

        let now = Date()
        lock.lock()
        if stopRequested || aborted || finished || (attempt != nil && attempt != captureAttempt) {
            lock.unlock()
            return
        }
        let engine = decodeEngine
        if now.timeIntervalSince(lastLevelEmit) >= 0.09 {
            lastLevelEmit = now
            emitJson(["type": "level", "value": levelValue])
        }
        lock.unlock()

        _ = engine?.enqueue(samples)
    }

    private func appendCaptureSampleBuffer(_ sampleBuffer: CMSampleBuffer, attempt: UInt64) {
        guard CMSampleBufferDataIsReady(sampleBuffer),
              let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc) else {
            return
        }
        let numSamples = CMSampleBufferGetNumSamples(sampleBuffer)
        guard numSamples > 0 else { return }

        lock.lock()
        let active = !stopRequested && !aborted && !finished && attempt == captureAttempt
        if active && !gotFirstSampleBufferForAttempt {
            gotFirstSampleBufferForAttempt = true
            cancelStartupWatchdogLocked()
        }
        lock.unlock()
        guard active else { return }

        let asbd = asbdPtr.pointee
        var neededSize = 0
        CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: &neededSize,
            bufferListOut: nil,
            bufferListSize: 0,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: 0,
            blockBufferOut: nil
        )
        guard neededSize >= MemoryLayout<AudioBufferList>.size else { return }

        let rawABL = UnsafeMutableRawPointer.allocate(
            byteCount: neededSize,
            alignment: MemoryLayout<AudioBufferList>.alignment
        )
        defer { rawABL.deallocate() }
        let ablPtr = rawABL.assumingMemoryBound(to: AudioBufferList.self)
        var blockBuffer: CMBlockBuffer?
        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: ablPtr,
            bufferListSize: neededSize,
            blockBufferAllocator: kCFAllocatorDefault,
            blockBufferMemoryAllocator: kCFAllocatorDefault,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: &blockBuffer
        )
        guard status == noErr else { return }

        let isFloat32 = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0 && asbd.mBitsPerChannel == 32
        let isBigEndian = (asbd.mFormatFlags & kAudioFormatFlagIsBigEndian) != 0
        if isFloat32 && !isBigEndian && asbd.mChannelsPerFrame == 1 && abs(asbd.mSampleRate - Double(sampleRate)) < 1.0 {
            let buffer = ablPtr.pointee.mBuffers
            let sampleCount = Int(buffer.mDataByteSize) / MemoryLayout<Float>.size
            guard sampleCount > 0, let rawData = buffer.mData else { return }
            let floatPtr = rawData.assumingMemoryBound(to: Float.self)
            let samples = Array(UnsafeBufferPointer(start: floatPtr, count: sampleCount))
            enqueueCapturedSamples(samples, attempt: attempt)
            return
        }

        let inputFormat = AVAudioFormat(cmAudioFormatDescription: formatDesc)
        let numFrames = AVAudioFrameCount(numSamples)
        guard numFrames > 0, let pcmBuffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: numFrames) else {
            return
        }
        pcmBuffer.frameLength = numFrames
        let srcList = UnsafeMutableAudioBufferListPointer(ablPtr)
        let dstList = UnsafeMutableAudioBufferListPointer(pcmBuffer.mutableAudioBufferList)
        for idx in 0..<min(srcList.count, dstList.count) {
            if let src = srcList[idx].mData, let dst = dstList[idx].mData {
                let copyBytes = min(Int(srcList[idx].mDataByteSize), Int(dstList[idx].mDataByteSize))
                if copyBytes > 0 {
                    memcpy(dst, src, copyBytes)
                    dstList[idx].mDataByteSize = UInt32(copyBytes)
                }
            }
        }

        guard let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: Double(sampleRate),
            channels: 1,
            interleaved: false
        ) else {
            return
        }
        let sig = "\(asbd.mSampleRate)-\(asbd.mChannelsPerFrame)-\(asbd.mFormatFlags)-\(asbd.mBitsPerChannel)"
        let converter: AVAudioConverter
        if fallbackInputSignature == sig, let existing = fallbackConverter {
            converter = existing
        } else if let created = AVAudioConverter(from: inputFormat, to: targetFormat) {
            fallbackInputSignature = sig
            fallbackConverter = created
            converter = created
        } else {
            return
        }
        appendAudioBuffer(pcmBuffer, converter: converter, targetFormat: targetFormat, attempt: attempt)
    }

    private func appendAudioBuffer(
        _ buffer: AVAudioPCMBuffer,
        converter: AVAudioConverter,
        targetFormat: AVAudioFormat,
        attempt: UInt64
    ) {
        let ratio = targetFormat.sampleRate / max(1.0, buffer.format.sampleRate)
        let capacity = AVAudioFrameCount(max(64, Int(ceil(Double(buffer.frameLength) * ratio)) + 16))
        guard let outBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return }

        var error: NSError?
        var consumed = false
        converter.convert(to: outBuffer, error: &error) { _, outStatus in
            if consumed {
                outStatus.pointee = .noDataNow
                return nil
            }
            consumed = true
            outStatus.pointee = .haveData
            return buffer
        }
        if error != nil { return }
        guard let channelData = outBuffer.floatChannelData?[0] else { return }
        let frameCount = Int(outBuffer.frameLength)
        guard frameCount > 0 else { return }

        let samples = Array(UnsafeBufferPointer(start: channelData, count: frameCount))
        enqueueCapturedSamples(samples, attempt: attempt)
    }

    private func workerLoop() {
        lock.lock()
        let engine = decodeEngine
        lock.unlock()
        engine?.runLoop()

        if unloadOnFinish {
            model.unload()
            Qwen3ASRModel.clearMetalCache()
        }
        finish()
    }

    func stop(abort: Bool) {
        lock.lock()
        if stopRequested && (!abort || aborted) {
            lock.unlock()
            return
        }
        stopRequested = true
        if abort {
            aborted = true
        }
        captureAttempt &+= 1
        cancelStartupWatchdogLocked()
        let stillInStart = inStartRunning
        let workerRunning = startedWorker
        let engine = decodeEngine
        lock.unlock()

        engine?.requestStop(abort: abort, producerAlsoFinished: abort || pcmMode || !workerRunning)
        if !pcmMode && !stillInStart {
            captureLifecycleQueue.async { [weak self] in
                self?.teardownCaptureSession()
            }
        }
        engine?.markProducerFinished()
        if !workerRunning {
            finish()
        }
    }

    private func finish() {
        lock.lock()
        if finished {
            lock.unlock()
            return
        }
        finished = true
        captureAttempt &+= 1
        cancelStartupWatchdogLocked()
        let stillInStart = inStartRunning
        let cb = onFinishCallback
        onFinishCallback = nil
        emitJson(["type": "end"])
        lock.unlock()

        if !pcmMode && !stillInStart {
            captureLifecycleQueue.async { [weak self] in
                self?.teardownCaptureSession()
            }
        }
        cb?()
        doneSemaphore.signal()
    }
}

final class QwenServeRunner {
    private let model: Qwen3ASRModel
    private let hotwords: [String]
    private let decodeQueue: DispatchQueue
    private let stdinQueue = DispatchQueue(label: "com.imcodes.pc-app.qwen3asr.stdin", qos: .userInitiated)
    private let healthTracker = CaptureDeviceHealthTracker()
    private let sessionLock = NSLock()
    private var activeSession: QwenStreamingSession?
    private var prefilledPcm: [Float] = []
    private let maxPrefillSamples = 16_000 * 30
    private var shuttingDown = false
    private var exitDone = false

    init(model: Qwen3ASRModel, hotwords: [String], decodeQueue: DispatchQueue) {
        self.model = model
        self.hotwords = hotwords
        self.decodeQueue = decodeQueue
    }

    private func isShuttingDown() -> Bool {
        sessionLock.lock()
        defer { sessionLock.unlock() }
        return shuttingDown || exitDone
    }

    private func stopActiveSession(abort: Bool, waitTimeout: DispatchTime? = nil) {
        sessionLock.lock()
        let current = activeSession
        sessionLock.unlock()
        guard let current else { return }
        current.stop(abort: abort)
        if let waitTimeout {
            current.waitForCompletion(timeout: waitTimeout)
        }
    }

    func shutdown() {
        sessionLock.lock()
        if shuttingDown {
            sessionLock.unlock()
            return
        }
        shuttingDown = true
        prefilledPcm.removeAll(keepingCapacity: false)
        let current = activeSession
        sessionLock.unlock()

        if let current {
            current.stop(abort: true)
            current.waitForCompletion(timeout: .now() + .milliseconds(250))
        }
        decodeQueue.sync {
            model.unload()
            Qwen3ASRModel.clearMetalCache()
        }
        sessionLock.lock()
        exitDone = true
        sessionLock.unlock()
        CFRunLoopStop(CFRunLoopGetMain())
    }

    private func handleCommandLine(_ line: String) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return }
        guard let data = trimmed.data(using: .utf8),
              let json = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any],
              let cmd = json["cmd"] as? String else {
            return
        }

        switch cmd {
        case "prefill_reset":
            sessionLock.lock()
            prefilledPcm.removeAll(keepingCapacity: false)
            sessionLock.unlock()
        case "prefill_pcm":
            if let b64 = json["data"] as? String {
                let samples = QwenStreamingSession.decodePcm16Base64(b64)
                if !samples.isEmpty {
                    sessionLock.lock()
                    prefilledPcm.append(contentsOf: samples)
                    if prefilledPcm.count > maxPrefillSamples {
                        prefilledPcm.removeFirst(prefilledPcm.count - maxPrefillSamples)
                    }
                    sessionLock.unlock()
                }
            }
        case "start":
            stopActiveSession(abort: true, waitTimeout: .now() + .milliseconds(250))
            sessionLock.lock()
            let initialSamples = prefilledPcm
            prefilledPcm.removeAll(keepingCapacity: false)
            let alreadyShuttingDown = shuttingDown
            sessionLock.unlock()
            if alreadyShuttingDown { return }

            let micStatus = requestMicIfNeeded()
            guard micStatus == .authorized else {
                emitJson(["type": "error", "code": "permission_denied", "target": "mic"])
                emitJson(["type": "end"])
                return
            }
            let localeTag = json["locale"] as? String
            let deviceUID = json["device"] as? String
            let mergedHotwords = mergeSessionHotwords(base: hotwords, requestHotwords: json["hotwords"])
            let session = QwenStreamingSession(
                model: model,
                hotwordsContext: mergedHotwords.context,
                hotwordTerms: mergedHotwords.filterTerms,
                decodeQueue: decodeQueue,
                unloadOnFinish: false,
                healthTracker: healthTracker
            )
            sessionLock.lock()
            if shuttingDown {
                sessionLock.unlock()
                return
            }
            activeSession = session
            sessionLock.unlock()
            _ = session.start(
                localeTag: localeTag,
                deviceUID: deviceUID,
                emitEndOnStartFailure: true,
                initialSamples: initialSamples,
                onFinish: { [weak self, weak session] in
                    guard let self, let session else { return }
                    self.sessionLock.lock()
                    if self.activeSession === session {
                        self.activeSession = nil
                    }
                    self.sessionLock.unlock()
                }
            )
        case "start_pcm":
            sessionLock.lock()
            prefilledPcm.removeAll(keepingCapacity: false)
            sessionLock.unlock()
            stopActiveSession(abort: true, waitTimeout: .now() + .milliseconds(250))
            let localeTag = json["locale"] as? String
            let mergedHotwords = mergeSessionHotwords(base: hotwords, requestHotwords: json["hotwords"])
            let session = QwenStreamingSession(
                model: model,
                hotwordsContext: mergedHotwords.context,
                hotwordTerms: mergedHotwords.filterTerms,
                decodeQueue: decodeQueue,
                unloadOnFinish: false,
                healthTracker: healthTracker
            )
            sessionLock.lock()
            if shuttingDown {
                sessionLock.unlock()
                return
            }
            activeSession = session
            sessionLock.unlock()
            _ = session.startPcm(
                localeTag: localeTag,
                onFinish: { [weak self, weak session] in
                    guard let self, let session else { return }
                    self.sessionLock.lock()
                    if self.activeSession === session {
                        self.activeSession = nil
                    }
                    self.sessionLock.unlock()
                }
            )
        case "pcm":
            sessionLock.lock()
            let current = activeSession
            sessionLock.unlock()
            if let b64 = json["data"] as? String {
                current?.pushPcm(base64Data: b64)
            }
        case "stop":
            stopActiveSession(abort: false, waitTimeout: nil)
        case "abort":
            sessionLock.lock()
            prefilledPcm.removeAll(keepingCapacity: false)
            sessionLock.unlock()
            stopActiveSession(abort: true, waitTimeout: nil)
        case "shutdown":
            shutdown()
        default:
            return
        }
    }

    func run() -> Never {
        stdinQueue.async { [weak self] in
            while let line = readLine(strippingNewline: true) {
                guard let self, !self.isShuttingDown() else { break }
                self.handleCommandLine(line)
            }
            self?.shutdown()
        }

        // Pump RunLoop.main without busy-spinning while stdin/capture run on dedicated queues.
        let keepAliveTimer = Timer(timeInterval: 0.25, repeats: true) { _ in }
        RunLoop.main.add(keepAliveTimer, forMode: .default)
        defer { keepAliveTimer.invalidate() }
        while !isShuttingDown() {
            RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.25))
        }
        // Give shutdown() a brief moment to finish model unload if triggered from signal/stdin.
        let deadline = Date().addingTimeInterval(2.0)
        while Date() < deadline {
            sessionLock.lock()
            let done = exitDone
            sessionLock.unlock()
            if done { break }
            Thread.sleep(forTimeInterval: 0.01)
        }
        exit(0)
    }
}

private func parseModelArgs(_ args: [String]) -> (modelDirPath: String?, variant: String, localeTag: String?, deviceUID: String?) {
    var modelDirPath: String?
    var variant = "0.6b"
    var localeTag: String?
    var deviceUID: String?
    var idx = 1
    while idx < args.count {
        switch args[idx] {
        case "--model-dir":
            if idx + 1 < args.count {
                modelDirPath = args[idx + 1]
                idx += 2
            } else {
                idx += 1
            }
        case "--variant":
            if idx + 1 < args.count {
                variant = args[idx + 1]
                idx += 2
            } else {
                idx += 1
            }
        case "--locale":
            if idx + 1 < args.count {
                localeTag = args[idx + 1]
                idx += 2
            } else {
                idx += 1
            }
        case "--device":
            if idx + 1 < args.count {
                deviceUID = args[idx + 1]
                idx += 2
            } else {
                idx += 1
            }
        default:
            idx += 1
        }
    }
    return (modelDirPath, variant, localeTag, deviceUID)
}

let args = Array(CommandLine.arguments.dropFirst())
let cmd = args.first ?? "probe"

switch cmd {
case "probe":
    emitJson(probePayload())
    exit(0)
case "devices":
    if let data = try? JSONSerialization.data(withJSONObject: listAliveInputDevices(), options: []),
       let str = String(data: data, encoding: .utf8) {
        print(str)
        fflush(stdout)
    } else {
        print("[]")
        fflush(stdout)
    }
    exit(0)
case "listen":
    let parsed = parseModelArgs(args)
    guard let modelDirPath = parsed.modelDirPath, !modelDirPath.isEmpty else {
        emitJson(["type": "error", "code": "missing_model_dir"])
        exit(2)
    }
    guard checkMlxRuntimeAvailable() else {
        exit(1)
    }
    guard requestMicIfNeeded() == .authorized else {
        emitJson(["type": "error", "code": "permission_denied", "target": "mic"])
        exit(1)
    }
    let modelDir = URL(fileURLWithPath: modelDirPath, isDirectory: true)
    let decodeQueue = DispatchQueue(label: "com.imcodes.pc-app.qwen3asr", qos: .userInteractive)
    guard let model = loadMlxModel(modelDir: modelDir, variant: parsed.variant, onQueue: decodeQueue) else {
        exit(1)
    }
    let staticHotwords = readHotwords(from: modelDir)
    let session = QwenStreamingSession(
        model: model,
        hotwordsContext: staticHotwords.isEmpty ? nil : staticHotwords.joined(separator: ", "),
        hotwordTerms: staticHotwords,
        decodeQueue: decodeQueue,
        unloadOnFinish: true
    )
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    termSrc.setEventHandler { session.stop(abort: true) }
    termSrc.resume()
    let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
    intSrc.setEventHandler { session.stop(abort: true) }
    intSrc.resume()
    guard session.start(localeTag: parsed.localeTag, deviceUID: parsed.deviceUID, emitEndOnStartFailure: false) else {
        model.unload()
        Qwen3ASRModel.clearMetalCache()
        exit(1)
    }
    DispatchQueue.global(qos: .userInitiated).async {
        while let line = readLine(strippingNewline: true) {
            if line == "stop" || line == "abort" {
                session.stop(abort: line == "abort")
                return
            }
        }
        session.stop(abort: false)
    }
    session.waitForCompletion()
    if session.didFailToStart {
        model.unload()
        Qwen3ASRModel.clearMetalCache()
        exit(1)
    }
    exit(0)
case "serve":
    let parsed = parseModelArgs(args)
    guard let modelDirPath = parsed.modelDirPath, !modelDirPath.isEmpty else {
        emitJson(["type": "error", "code": "missing_model_dir"])
        exit(2)
    }
    guard checkMlxRuntimeAvailable() else {
        exit(1)
    }
    let modelDir = URL(fileURLWithPath: modelDirPath, isDirectory: true)
    let decodeQueue = DispatchQueue(label: "com.imcodes.pc-app.qwen3asr", qos: .userInteractive)
    guard let model = loadMlxModel(modelDir: modelDir, variant: parsed.variant, onQueue: decodeQueue) else {
        exit(1)
    }
    emitJson(["type": "ready", "variant": parsed.variant])
    let runner = QwenServeRunner(
        model: model,
        hotwords: readHotwords(from: modelDir),
        decodeQueue: decodeQueue
    )
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    termSrc.setEventHandler { runner.shutdown() }
    termSrc.resume()
    let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
    intSrc.setEventHandler { runner.shutdown() }
    intSrc.resume()
    runner.run()
default:
    emitJson(["type": "error", "code": "unknown_command", "command": cmd])
    exit(2)
}
