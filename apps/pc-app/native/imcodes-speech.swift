import ApplicationServices
import AudioToolbox
import AVFoundation
import Cocoa
import CoreAudio
import CoreGraphics
import CoreMedia
import Foundation
import IOKit
import QuartzCore
import Speech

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

func mapMicStatus(_ status: AVAuthorizationStatus) -> String {
  switch status {
  case .authorized:
    return "authorized"
  case .denied:
    return "denied"
  case .restricted:
    return "restricted"
  case .notDetermined:
    return "not-determined"
  @unknown default:
    return "denied"
  }
}

func mapSpeechStatus(_ status: SFSpeechRecognizerAuthorizationStatus) -> String {
  switch status {
  case .authorized:
    return "authorized"
  case .denied:
    return "denied"
  case .restricted:
    return "restricted"
  case .notDetermined:
    return "not-determined"
  @unknown default:
    return "denied"
  }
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

func requestSpeechIfNeeded() -> SFSpeechRecognizerAuthorizationStatus {
  let current = SFSpeechRecognizer.authorizationStatus()
  if current != .notDetermined {
    return current
  }
  let sem = DispatchSemaphore(value: 0)
  var latest = current
  SFSpeechRecognizer.requestAuthorization { status in
    latest = status
    sem.signal()
  }
  _ = sem.wait(timeout: .now() + .seconds(30))
  return latest
}

func currentStatusPayload() -> [String: Any] {
  let mic = mapMicStatus(AVCaptureDevice.authorizationStatus(for: .audio))
  let speech = mapSpeechStatus(SFSpeechRecognizer.authorizationStatus())
  let available = SFSpeechRecognizer()?.isAvailable ?? false
  return [
    "mic": mic,
    "speech": speech,
    "speechAvailable": available,
  ]
}

private func resolveSupportedRecognizer(for rawTag: String, supported: Set<Locale>) -> SFSpeechRecognizer? {
  let normalized = rawTag.trimmingCharacters(in: .whitespacesAndNewlines)
    .replacingOccurrences(of: "_", with: "-")
  guard !normalized.isEmpty else { return nil }

  func makeMatched(_ identifier: String) -> SFSpeechRecognizer? {
    let targetLower = identifier.replacingOccurrences(of: "_", with: "-").lowercased()
    if !supported.isEmpty {
      if let exact = supported.first(where: {
        $0.identifier.replacingOccurrences(of: "_", with: "-").lowercased() == targetLower
      }) {
        return SFSpeechRecognizer(locale: exact)
      }
      return nil
    }
    return SFSpeechRecognizer(locale: Locale(identifier: identifier))
  }

  if let exact = makeMatched(normalized) {
    return exact
  }

  let lower = normalized.lowercased()
  if lower == "zh-hans" || lower.hasPrefix("zh-hans-") {
    for candidate in ["zh-CN", "zh-SG"] {
      if let r = makeMatched(candidate) { return r }
    }
  } else if lower == "zh-hant" || lower.hasPrefix("zh-hant-") {
    for candidate in ["zh-TW", "zh-HK", "zh-MO"] {
      if let r = makeMatched(candidate) { return r }
    }
  }

  let baseLang = lower.split(separator: "-", maxSplits: 1).first.map(String.init) ?? lower
  if !supported.isEmpty {
    if baseLang == "zh" {
      for candidate in ["zh-CN", "zh-TW", "zh-HK"] {
        if let r = makeMatched(candidate) { return r }
      }
    }
    let prefix = baseLang + "-"
    if let prefixed = supported
      .sorted(by: { $0.identifier < $1.identifier })
      .first(where: {
        let idLower = $0.identifier.replacingOccurrences(of: "_", with: "-").lowercased()
        return idLower == baseLang || idLower.hasPrefix(prefix)
      }) {
      return SFSpeechRecognizer(locale: prefixed)
    }
  }

  return SFSpeechRecognizer(locale: Locale(identifier: normalized))
}

func resolveRecognizer(localeTag: String?) -> SFSpeechRecognizer? {
  let supported = SFSpeechRecognizer.supportedLocales()
  if let raw = localeTag?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
    if let resolved = resolveSupportedRecognizer(for: raw, supported: supported) {
      return resolved
    }
  }
  if let current = resolveSupportedRecognizer(for: Locale.current.identifier, supported: supported) {
    return current
  }
  return SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer()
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

final class SpeechSession {
  private let captureQueue = DispatchQueue(label: "com.imcodes.speech.capture", qos: .userInteractive)
  private let captureLifecycleQueue = DispatchQueue(label: "com.imcodes.speech.capture-lifecycle", qos: .userInitiated)
  private let runtimeErrorQueue: OperationQueue = {
    let queue = OperationQueue()
    queue.name = "com.imcodes.speech.runtime-error"
    queue.maxConcurrentOperationCount = 1
    queue.qualityOfService = .userInitiated
    return queue
  }()
  private var captureSession: AVCaptureSession?
  private var captureOutput: AVCaptureAudioDataOutput?
  private var captureDelegate: CaptureAudioDelegate?
  private var captureRuntimeObserver: NSObjectProtocol?
  private let recognitionQueue: OperationQueue = {
    let queue = OperationQueue()
    queue.name = "com.imcodes.speech.recognition"
    queue.maxConcurrentOperationCount = 1
    queue.qualityOfService = .userInitiated
    return queue
  }()
  private var recognizer: SFSpeechRecognizer?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private let lock = NSLock()
  private var stopped = false
  private var aborted = false
  private var finishClaimed = false
  private var outputFlushed = false
  private var loggedFirstResult = false
  private var loggedTaskError = false
  private var didEmitStart = false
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
  private var exitCode: Int32 = 0
  private var lastLevelEmit = Date.distantPast
  private var latestText = ""

  private func isFinished() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return outputFlushed
  }

  func run(localeTag: String?, deviceUID: String?, prefillPcmFile: String? = nil) -> Int32 {
    defer {
      if let prefillPcmFile, !prefillPcmFile.isEmpty {
        try? FileManager.default.removeItem(atPath: prefillPcmFile)
      }
    }
    let prefillBuffer = prefillPcmFile.flatMap { path -> AVAudioPCMBuffer? in
      let data = readBoundedPcm16LeFile(atPath: path, maxBytes: maxPrefillPcmBytes)
      return makeFloatPcmBuffer(fromPcm16Le: data, maxBytes: maxPrefillPcmBytes)
    }

    let micStatus = requestMicIfNeeded()
    if micStatus != .authorized {
      emitJson([
        "type": "error",
        "code": "permission_denied",
        "target": "mic",
        "mic": mapMicStatus(micStatus),
        "speech": mapSpeechStatus(SFSpeechRecognizer.authorizationStatus()),
      ])
      return 1
    }

    let speechStatus = requestSpeechIfNeeded()
    if speechStatus != .authorized {
      emitJson([
        "type": "error",
        "code": "permission_denied",
        "target": "speech",
        "mic": mapMicStatus(micStatus),
        "speech": mapSpeechStatus(speechStatus),
      ])
      return 1
    }

    guard let recognizer = resolveRecognizer(localeTag: localeTag), recognizer.isAvailable else {
      fputs("[imcodes-speech] recognizer unavailable locale=\(localeTag ?? "default")\n", stderr)
      emitJson([
        "type": "error",
        "code": "speech_unavailable",
      ])
      return 1
    }
    recognizer.queue = recognitionQueue
    self.recognizer = recognizer
    fputs("[imcodes-speech] recognizer locale=\(recognizer.locale.identifier) requested=\(localeTag ?? "default") available=\(recognizer.isAvailable)\n", stderr)

    let closed = isMacBookClamshellClosed()
    let explicitUID = normalizeExplicitDeviceUID(deviceUID)
    let candidates = resolveCaptureDeviceCandidates(deviceUID: deviceUID, clamshellClosed: closed)
    guard !candidates.isEmpty else {
      if let explicitUID {
        emitJson([
          "type": "error",
          "code": "audio_engine_failed",
          "message": resolveMissingCandidatesMessage(requestedUID: explicitUID, devices: listCaptureDeviceCandidates()),
        ])
      } else {
        emitJson([
          "type": "error",
          "code": "no_audio_input",
        ])
      }
      return 1
    }

    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    if #available(macOS 13.0, *) {
      req.addsPunctuation = true
    }
    if let prefillBuffer {
      fputs("[imcodes-speech] appending prefill PCM frames=\(prefillBuffer.frameLength)\n", stderr)
      req.append(prefillBuffer)
    }

    lock.lock()
    request = req
    requestedDeviceUID = deviceUID
    clamshellClosed = closed
    remainingCandidates = candidates
    triedDeviceUIDs = []
    lastStartFailureReason = nil
    explicitFailureReason = nil
    lock.unlock()

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      while let line = readLine(strippingNewline: true) {
        if line == "stop" || line == "abort" {
          self?.stop(abort: line == "abort")
          return
        }
      }
      self?.stop(abort: false)
    }

    captureLifecycleQueue.async { [weak self] in
      self?.startNextCaptureCandidate(previousFailedUID: nil, previousReason: nil)
    }

    // Pump RunLoop.main without busy-spinning so Speech/Audio XPC callbacks can service RunLoop.main if needed.
    let keepAliveTimer = Timer(timeInterval: 0.25, repeats: true) { _ in }
    RunLoop.main.add(keepAliveTimer, forMode: .default)
    defer { keepAliveTimer.invalidate() }
    while !isFinished() {
      RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.25))
    }
    lock.lock()
    let code = exitCode
    lock.unlock()
    return code
  }

  private func cancelStartupWatchdogLocked() {
    startupWatchdogWorkItem?.cancel()
    startupWatchdogWorkItem = nil
  }

  private func startRecognitionTaskIfNeeded(req: SFSpeechAudioBufferRecognitionRequest) {
    lock.lock()
    if didEmitStart || stopped || aborted || finishClaimed {
      lock.unlock()
      return
    }
    didEmitStart = true
    let activeRecognizer = recognizer
    lock.unlock()

    if let activeRecognizer {
      let recognitionTask = activeRecognizer.recognitionTask(with: req) { [weak self] result, error in
        guard let self = self else { return }
        if let result = result {
          let text = result.bestTranscription.formattedString
          self.lock.lock()
          if self.aborted || self.finishClaimed {
            self.lock.unlock()
            return
          }
          let shouldLogFirst = !self.loggedFirstResult
          if shouldLogFirst {
            self.loggedFirstResult = true
          }
          self.latestText = text
          emitJson([
            "type": "result",
            "text": text,
            "isFinal": result.isFinal,
          ])
          self.lock.unlock()
          if shouldLogFirst {
            fputs("[imcodes-speech] recognition callback delivered first result (isFinal=\(result.isFinal), len=\(text.count))\n", stderr)
          }
          if result.isFinal {
            self.finish(emitEnd: true)
            return
          }
        }
        if let error = error {
          let nsErr = error as NSError
          self.lock.lock()
          let wasStopped = self.stopped
          let wasAborted = self.aborted || self.finishClaimed
          let shouldLogError = !self.loggedTaskError
          if shouldLogError {
            self.loggedTaskError = true
          }
          let isNoSpeechOrCancelled = (nsErr.domain == "kAFAssistantErrorDomain" && (nsErr.code == 1110 || nsErr.code == 216 || nsErr.code == 203))
          if !wasAborted && !wasStopped && !isNoSpeechOrCancelled {
            emitJson([
              "type": "error",
              "code": "recognition_failed",
              "message": error.localizedDescription,
            ])
          }
          self.lock.unlock()
          if shouldLogError {
            fputs("[imcodes-speech] recognition callback error: domain=\(nsErr.domain) code=\(nsErr.code) msg=\(nsErr.localizedDescription)\n", stderr)
          }
          self.finish(emitEnd: true)
        }
      }
      lock.lock()
      if stopped || aborted || finishClaimed {
        lock.unlock()
        recognitionTask.cancel()
        return
      }
      task = recognitionTask
      emitJson(["type": "start"])
      lock.unlock()
      return
    }

    lock.lock()
    if !stopped && !aborted && !finishClaimed {
      emitJson(["type": "start"])
    }
    lock.unlock()
  }

  private func startNextCaptureCandidate(previousFailedUID: String?, previousReason: String?) {
    lock.lock()
    if stopped || aborted || finishClaimed {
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
    let req = request
    let reqUID = requestedDeviceUID
    let clamshellClosed = self.clamshellClosed
    let failureMsg = formatExhaustedCaptureFailureMessage(
      explicitUID: reqUID,
      explicitFailureReason: explicitFailureReason,
      lastFailureReason: previousReason ?? lastStartFailureReason
    )
    let alreadyStarted = didEmitStart
    guard let captureDevice = nextDevice, let req else {
      stopped = true
      exitCode = 1
      let activeTask = task
      cancelStartupWatchdogLocked()
      lock.unlock()
      emitJson([
        "type": "error",
        "code": "audio_engine_failed",
        "message": failureMsg,
      ])
      req?.endAudio()
      activeTask?.cancel()
      finish(emitEnd: true)
      return
    }
    captureAttempt &+= 1
    let attempt = captureAttempt
    gotFirstSampleBufferForAttempt = false
    cancelStartupWatchdogLocked()
    lock.unlock()

    if let previousFailedUID {
      fputs("[imcodes-speech] capture device fallback from=\"\(previousFailedUID)\" to=\"\(captureDevice.uniqueID)\" reason=\"\(previousReason ?? "startup_failed")\"\n", stderr)
    }
    fputs("[imcodes-speech] capture device name=\"\(captureDevice.localizedName)\" uid=\"\(captureDevice.uniqueID)\" requested=\"\(reqUID ?? "auto")\" clamshellClosed=\(clamshellClosed) attempt=\(attempt)\n", stderr)

    let session = AVCaptureSession()
    let failedUID = captureDevice.uniqueID
    let failedName = captureDevice.localizedName
    let deviceInput: AVCaptureDeviceInput
    do {
      deviceInput = try AVCaptureDeviceInput(device: captureDevice)
    } catch {
      let msg = "\(failedName): \(error.localizedDescription)"
      fputs("[imcodes-speech] AVCaptureDeviceInput failed uid=\"\(failedUID)\": \(msg)\n", stderr)
      lock.lock()
      recordCandidateFailureLocked(uid: failedUID, reason: msg)
      lock.unlock()
      startNextCaptureCandidate(previousFailedUID: failedUID, previousReason: msg)
      return
    }

    let audioOutput = AVCaptureAudioDataOutput()
    audioOutput.audioSettings = [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVSampleRateKey: 16_000.0,
      AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 32,
      AVLinearPCMIsFloatKey: true,
      AVLinearPCMIsNonInterleaved: true,
      AVLinearPCMIsBigEndianKey: false,
    ]
    let delegate = CaptureAudioDelegate { [weak self] sampleBuffer in
      self?.appendCaptureSampleBuffer(sampleBuffer, request: req, attempt: attempt)
    }
    audioOutput.setSampleBufferDelegate(delegate, queue: captureQueue)

    session.beginConfiguration()
    guard session.canAddInput(deviceInput), session.canAddOutput(audioOutput) else {
      session.commitConfiguration()
      audioOutput.setSampleBufferDelegate(nil, queue: nil)
      let msg = "\(failedName): Capture input/output rejected"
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
      fputs("[imcodes-speech] AVCaptureSession runtime error uid=\"\(failedUID)\": \(msg)\n", stderr)
      self?.handleCaptureRuntimeError(attempt: attempt, deviceUID: failedUID, message: msg)
    }

    lock.lock()
    if attempt != captureAttempt || stopped || aborted || finishClaimed {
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
    let invalidated = (attempt != captureAttempt || stopped || aborted || finishClaimed)
    let isRunning = session.isRunning
    let gotFirst = gotFirstSampleBufferForAttempt
    lock.unlock()

    if invalidated {
      teardownCaptureSessionIfMatches(session: session)
      return
    }
    guard isRunning else {
      let msg = "\(failedName): Audio capture session failed to start"
      fputs("[imcodes-speech] AVCaptureSession failed to start uid=\"\(failedUID)\"\n", stderr)
      teardownCaptureSessionIfMatches(session: session)
      lock.lock()
      recordCandidateFailureLocked(uid: failedUID, reason: msg)
      lock.unlock()
      startNextCaptureCandidate(previousFailedUID: failedUID, previousReason: msg)
      return
    }

    if !alreadyStarted {
      startRecognitionTaskIfNeeded(req: req)
    }

    if !gotFirst {
      let watchdog = DispatchWorkItem { [weak self] in
        self?.handleCaptureAttemptFailure(attempt: attempt, deviceUID: failedUID, reason: "\(failedName): no_audio_buffers_timeout")
      }
      lock.lock()
      if attempt == captureAttempt && !stopped && !aborted && !finishClaimed && !gotFirstSampleBufferForAttempt {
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
    guard attempt == captureAttempt, !stopped, !aborted, !finishClaimed, !gotFirstSampleBufferForAttempt else {
      lock.unlock()
      return
    }
    cancelStartupWatchdogLocked()
    captureAttempt &+= 1
    recordCandidateFailureLocked(uid: deviceUID, reason: reason)
    let stillInStart = inStartRunning
    lock.unlock()

    if !stillInStart {
      teardownCaptureSession()
    }
    captureLifecycleQueue.async { [weak self] in
      self?.startNextCaptureCandidate(previousFailedUID: deviceUID, previousReason: reason)
    }
  }

  private func appendCaptureSampleBuffer(
    _ sampleBuffer: CMSampleBuffer,
    request req: SFSpeechAudioBufferRecognitionRequest,
    attempt: UInt64
  ) {
    guard CMSampleBufferDataIsReady(sampleBuffer),
          let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer) else {
      return
    }
    let numFrames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sampleBuffer))
    guard numFrames > 0 else { return }

    lock.lock()
    let active = !stopped && !aborted && !finishClaimed && attempt == captureAttempt
    if active && !gotFirstSampleBufferForAttempt {
      gotFirstSampleBufferForAttempt = true
      cancelStartupWatchdogLocked()
    }
    lock.unlock()
    guard active else { return }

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

    let audioFormat = AVAudioFormat(cmAudioFormatDescription: formatDesc)
    guard let pcmBuffer = AVAudioPCMBuffer(pcmFormat: audioFormat, frameCapacity: numFrames) else {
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

    req.append(pcmBuffer)
    maybeEmitLevel(buffer: pcmBuffer, attempt: attempt)
  }

  private func handleCaptureRuntimeError(attempt: UInt64, deviceUID: String, message: String) {
    lock.lock()
    guard attempt == captureAttempt, !stopped, !aborted, !finishClaimed else {
      lock.unlock()
      return
    }
    let beforeFirstBuffer = !gotFirstSampleBufferForAttempt
    if !beforeFirstBuffer {
      stopped = true
      aborted = true
      cancelStartupWatchdogLocked()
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

    request?.endAudio()
    task?.cancel()
    finish(emitEnd: true)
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
    lock.unlock()

    teardownLocalCaptureSession(session: session, output: output, observer: observer)
  }

  private func maybeEmitLevel(buffer: AVAudioPCMBuffer, attempt: UInt64) {
    let now = Date()
    let frameLength = Int(buffer.frameLength)
    if frameLength <= 0 { return }
    var sum: Double = 0
    if let channelData = buffer.floatChannelData?[0] {
      for i in 0..<frameLength {
        let s = Double(channelData[i])
        sum += s * s
      }
    } else if let int16Data = buffer.int16ChannelData?[0] {
      let scale = Double(Int16.max)
      for i in 0..<frameLength {
        let s = Double(int16Data[i]) / scale
        sum += s * s
      }
    } else if let int32Data = buffer.int32ChannelData?[0] {
      let scale = Double(Int32.max)
      for i in 0..<frameLength {
        let s = Double(int32Data[i]) / scale
        sum += s * s
      }
    } else {
      return
    }
    let rms = sqrt(sum / Double(frameLength))
    let normalized = min(1.0, rms * 4.0)
    lock.lock()
    if !stopped && !aborted && !finishClaimed && attempt == captureAttempt && now.timeIntervalSince(lastLevelEmit) >= 0.09 {
      lastLevelEmit = now
      emitJson(["type": "level", "value": normalized])
    }
    lock.unlock()
  }

  func stop(abort: Bool) {
    lock.lock()
    if stopped && (!abort || aborted) {
      lock.unlock()
      return
    }
    stopped = true
    if abort {
      aborted = true
    }
    captureAttempt &+= 1
    cancelStartupWatchdogLocked()
    let stillInStart = inStartRunning
    let hadStarted = didEmitStart
    let activeReq = request
    let activeTask = task
    lock.unlock()

    if !stillInStart {
      captureLifecycleQueue.async { [weak self] in
        self?.teardownCaptureSession()
      }
    }
    activeReq?.endAudio()

    if abort || !hadStarted {
      activeTask?.cancel()
      finish(emitEnd: true)
      return
    }

    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(1500)) { [weak self] in
      self?.finish(emitEnd: true)
    }
  }

  private func finish(emitEnd: Bool) {
    lock.lock()
    if finishClaimed {
      lock.unlock()
      return
    }
    finishClaimed = true
    captureAttempt &+= 1
    cancelStartupWatchdogLocked()
    let stillInStart = inStartRunning
    if emitEnd {
      emitJson(["type": "end"])
    }
    outputFlushed = true
    lock.unlock()

    if !stillInStart {
      captureLifecycleQueue.async { [weak self] in
        self?.teardownCaptureSession()
      }
    }
    CFRunLoopStop(CFRunLoopGetMain())
  }
}

// MARK: - Global Single/Double-Tap Shift Hotkey Monitor

final class ShiftDoubleTapDetector {
  private let tapWindowSeconds: TimeInterval = 0.28
  private let maxHoldSeconds: TimeInterval = 0.60
  private let debounceSeconds: TimeInterval = 0.25

  private let lock = NSLock()
  private let onEmit: (String) -> Void

  private var shiftDown = false
  private var shiftDownAt: Date?
  private var otherKeyPressed = false
  private var lastTapUpAt: Date?
  private var secondTapDownWasInWindow = false
  private var lastDoubleTapEmitAt = Date.distantPast
  private var pendingSingleTapWork: DispatchWorkItem?

  init(onEmit: @escaping (String) -> Void) {
    self.onEmit = onEmit
  }

  private func cancelPendingSingleTapLocked() {
    pendingSingleTapWork?.cancel()
    pendingSingleTapWork = nil
  }

  func handleFlagsChanged(flags: NSEvent.ModifierFlags, keyCode: UInt16) {
    lock.lock()
    defer { lock.unlock() }

    // Only clean Shift taps (no Control/Command/Option/Fn mixed in)
    let extraModifiers: NSEvent.ModifierFlags = [.control, .command, .option, .function]
    if !flags.intersection(extraModifiers).isEmpty {
      otherKeyPressed = true
      lastTapUpAt = nil
      secondTapDownWasInWindow = false
      cancelPendingSingleTapLocked()
    }

    let isShiftNow = flags.contains(.shift)
    let now = Date()

    if !shiftDown && isShiftNow && (keyCode == 56 || keyCode == 60 || flags.contains(.shift)) {
      shiftDown = true
      shiftDownAt = now
      otherKeyPressed = !flags.intersection(extraModifiers).isEmpty
      if !otherKeyPressed, let prevUp = lastTapUpAt, now.timeIntervalSince(prevUp) <= tapWindowSeconds {
        secondTapDownWasInWindow = true
      } else {
        secondTapDownWasInWindow = false
        lastTapUpAt = nil
      }
      cancelPendingSingleTapLocked()
      return
    }

    if shiftDown && !isShiftNow {
      shiftDown = false
      let heldDuration = shiftDownAt.map { now.timeIntervalSince($0) } ?? (maxHoldSeconds + 1)
      shiftDownAt = nil
      let wasCleanTap = !otherKeyPressed && heldDuration <= maxHoldSeconds
      let wasSecondTap = secondTapDownWasInWindow
      otherKeyPressed = false
      secondTapDownWasInWindow = false

      if !wasCleanTap {
        lastTapUpAt = nil
        return
      }

      if wasSecondTap {
        lastTapUpAt = nil
        if now.timeIntervalSince(lastDoubleTapEmitAt) >= debounceSeconds {
          lastDoubleTapEmitAt = now
          onEmit("double_tap")
        }
        return
      }

      lastTapUpAt = now
      let work = DispatchWorkItem { [weak self] in
        guard let self else { return }
        self.lock.lock()
        guard self.pendingSingleTapWork != nil, !self.shiftDown else {
          self.lock.unlock()
          return
        }
        self.pendingSingleTapWork = nil
        self.lastTapUpAt = nil
        self.secondTapDownWasInWindow = false
        self.lock.unlock()
        self.onEmit("single_tap")
      }
      pendingSingleTapWork = work
      DispatchQueue.main.asyncAfter(deadline: .now() + tapWindowSeconds, execute: work)
    }
  }

  func handleKeyDown() {
    lock.lock()
    defer { lock.unlock() }
    cancelPendingSingleTapLocked()
    if shiftDown || lastTapUpAt != nil {
      otherKeyPressed = true
      lastTapUpAt = nil
      secondTapDownWasInWindow = false
    }
  }
}

private enum DictationKeyDisposition {
  case passThrough
  case consumed
}

private final class HotkeyTapCoordinator {
  private let lock = NSLock()
  private var dictationActive = false
  private var heldKeys = [Int64: DictationKeyDisposition]()
  let detector: ShiftDoubleTapDetector
  let parentPid: pid_t
  var eventTap: CFMachPort?

  init(detector: ShiftDoubleTapDetector, parentPid: pid_t = getppid()) {
    self.detector = detector
    self.parentPid = parentPid
  }

  func setDictationActive(_ active: Bool) {
    lock.lock()
    dictationActive = active
    lock.unlock()
  }

  func isDictationActive() -> Bool {
    lock.lock()
    let active = dictationActive
    lock.unlock()
    return active
  }

  func decideTargetKey(
    isKeyDown: Bool,
    isKeyUp: Bool,
    keyCode: Int64,
    isAutoRepeat: Bool,
    hasDisallowedModifiers: Bool,
    foregroundAppHandled: Bool = false
  ) -> (consume: Bool, emitType: String?, cancelShiftTap: Bool) {
    lock.lock()
    defer { lock.unlock() }

    if isKeyUp {
      let existing = heldKeys.removeValue(forKey: keyCode)
      return (existing == .consumed, nil, false)
    }

    if isKeyDown {
      if isAutoRepeat || heldKeys[keyCode] != nil {
        let existing = heldKeys[keyCode] ?? .passThrough
        if heldKeys[keyCode] == nil {
          heldKeys[keyCode] = .passThrough
        }
        if existing == .consumed {
          return (true, nil, false)
        }
        return (false, nil, !isAutoRepeat)
      }

      if dictationActive && !hasDisallowedModifiers && !foregroundAppHandled {
        heldKeys[keyCode] = .consumed
        let emitType: String?
        if keyCode == 49 {
          emitType = "confirm_space"
        } else if keyCode == 48 {
          emitType = "tab_press"
        } else if keyCode == 53 {
          emitType = "cancel_esc"
        } else {
          emitType = nil
        }
        return (true, emitType, true)
      }

      heldKeys[keyCode] = .passThrough
      return (false, nil, true)
    }

    return (false, nil, false)
  }
}

private func cgFlagsToNsModifierFlags(_ flags: CGEventFlags) -> NSEvent.ModifierFlags {
  var ns: NSEvent.ModifierFlags = []
  if flags.contains(.maskShift) { ns.insert(.shift) }
  if flags.contains(.maskCommand) { ns.insert(.command) }
  if flags.contains(.maskControl) { ns.insert(.control) }
  if flags.contains(.maskAlternate) { ns.insert(.option) }
  return ns
}

private let hotkeyTapCallback: CGEventTapCallBack = { _, type, event, userInfo in
  guard let userInfo else {
    return Unmanaged.passUnretained(event)
  }
  let coordinator = Unmanaged<HotkeyTapCoordinator>.fromOpaque(userInfo).takeUnretainedValue()

  if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
    if let tap = coordinator.eventTap {
      CGEvent.tapEnable(tap: tap, enable: true)
    }
    return Unmanaged.passUnretained(event)
  }

  let tabKeyCode: Int64 = 48
  let spaceKeyCode: Int64 = 49
  let escKeyCode: Int64 = 53
  let disallowedModifiers: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate, .maskShift]

  switch type {
  case .flagsChanged:
    let keyCode = UInt16(truncatingIfNeeded: event.getIntegerValueField(.keyboardEventKeycode))
    coordinator.detector.handleFlagsChanged(flags: cgFlagsToNsModifierFlags(event.flags), keyCode: keyCode)
    return Unmanaged.passUnretained(event)
  case .keyDown, .keyUp:
    let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
    let isTargetKey = (keyCode == spaceKeyCode || keyCode == tabKeyCode || keyCode == escKeyCode)
    if !isTargetKey {
      if type == .keyDown {
        coordinator.detector.handleKeyDown()
      }
      return Unmanaged.passUnretained(event)
    }
    let isAutoRepeat = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
    let hasDisallowedModifiers = !event.flags.intersection(disallowedModifiers).isEmpty
    // Hand IM.codes foreground windows exclusively to Chromium before-input-event so IME composition
    // and shortcut recording are respected without duplicating events.
    let foregroundAppHandled =
      type == .keyDown
      && !isAutoRepeat
      && NSWorkspace.shared.frontmostApplication?.processIdentifier == coordinator.parentPid
    let decision = coordinator.decideTargetKey(
      isKeyDown: type == .keyDown,
      isKeyUp: type == .keyUp,
      keyCode: keyCode,
      isAutoRepeat: isAutoRepeat,
      hasDisallowedModifiers: hasDisallowedModifiers,
      foregroundAppHandled: foregroundAppHandled
    )
    if decision.cancelShiftTap {
      coordinator.detector.handleKeyDown()
    }
    if let emitType = decision.emitType {
      emitJson(["type": emitType])
    }
    return decision.consume ? nil : Unmanaged.passUnretained(event)
  default:
    return Unmanaged.passUnretained(event)
  }
}

func runHotkeyCommand() -> Int32 {
  let app = NSApplication.shared
  app.setActivationPolicy(.prohibited)

  let detector = ShiftDoubleTapDetector { eventType in
    emitJson(["type": eventType])
  }
  let coordinator = HotkeyTapCoordinator(detector: detector)

  var globalMonitor: Any?
  var localMonitor: Any?
  var tapSource: CFRunLoopSource?

  let mask: CGEventMask =
    (1 << CGEventType.flagsChanged.rawValue)
    | (1 << CGEventType.keyDown.rawValue)
    | (1 << CGEventType.keyUp.rawValue)
  let selfPtr = Unmanaged.passUnretained(coordinator).toOpaque()
  if let tap = CGEvent.tapCreate(
    tap: .cgSessionEventTap,
    place: .headInsertEventTap,
    options: .defaultTap,
    eventsOfInterest: mask,
    callback: hotkeyTapCallback,
    userInfo: selfPtr
  ) {
    coordinator.eventTap = tap
    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    tapSource = source
    if let source {
      CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
    }
    CGEvent.tapEnable(tap: tap, enable: true)
  } else {
    // Graceful read-only fallback when Accessibility is not yet granted.
    let tabKeyCode: UInt16 = 48
    let spaceKeyCode: UInt16 = 49
    let escKeyCode: UInt16 = 53
    let disallowedNsModifiers: NSEvent.ModifierFlags = [.command, .control, .option, .shift]

    let processEvent: (NSEvent) -> Void = { event in
      switch event.type {
      case .flagsChanged:
        detector.handleFlagsChanged(flags: event.modifierFlags, keyCode: event.keyCode)
      case .keyDown:
        detector.handleKeyDown()
        let keyCode = event.keyCode
        let isTargetKey = (keyCode == spaceKeyCode || keyCode == tabKeyCode || keyCode == escKeyCode)
        if isTargetKey,
           coordinator.isDictationActive(),
           !event.isARepeat,
           event.modifierFlags.intersection(disallowedNsModifiers).isEmpty,
           NSWorkspace.shared.frontmostApplication?.processIdentifier != coordinator.parentPid {
          if keyCode == spaceKeyCode {
            emitJson(["type": "confirm_space"])
          } else if keyCode == tabKeyCode {
            emitJson(["type": "tab_press"])
          } else if keyCode == escKeyCode {
            emitJson(["type": "cancel_esc"])
          }
        }
      default:
        break
      }
    }

    globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.flagsChanged, .keyDown]) { event in
      processEvent(event)
    }
    localMonitor = NSEvent.addLocalMonitorForEvents(matching: [.flagsChanged, .keyDown]) { event in
      processEvent(event)
      return event
    }
  }

  signal(SIGTERM, SIG_IGN)
  signal(SIGINT, SIG_IGN)
  let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
  termSrc.setEventHandler { NSApp.terminate(nil) }
  termSrc.resume()
  let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
  intSrc.setEventHandler { NSApp.terminate(nil) }
  intSrc.resume()

  DispatchQueue.global(qos: .utility).async {
    while let line = readLine(strippingNewline: true) {
      let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty { continue }
      if trimmed == "shutdown" { break }
      guard let data = trimmed.data(using: .utf8),
            let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
            let cmd = obj["cmd"] as? String else {
        continue
      }
      if cmd == "shutdown" { break }
      if cmd == "dictation_state" {
        let active = (obj["active"] as? Bool) ?? false
        coordinator.setDictationActive(active)
      }
    }
    DispatchQueue.main.async {
      NSApp.terminate(nil)
    }
  }

  app.run()

  if let tap = coordinator.eventTap {
    CGEvent.tapEnable(tap: tap, enable: false)
    CFMachPortInvalidate(tap)
  }
  if let tapSource {
    CFRunLoopRemoveSource(CFRunLoopGetCurrent(), tapSource, .commonModes)
  }
  if let globalMonitor { NSEvent.removeMonitor(globalMonitor) }
  if let localMonitor { NSEvent.removeMonitor(localMonitor) }
  return 0
}

// MARK: - Non-Activating Floating Voice Overlay (NSPanel)

struct OverlayContextMessageItem {
  let role: String
  let roleLabel: String
  let text: String
}

struct OverlayActiveSessionInfo {
  let label: String
  let state: String
  let stateLabel: String
}

struct OverlayHintItem {
  let key: String
  let label: String
}

final class GlobalVoiceOverlayController {
  private let minPanelWidth: CGFloat = 440
  private let maxPanelWidth: CGFloat = 680
  private let maxSplitPanelWidth: CGFloat = 820
  private let splitMinAvailWidth: CGFloat = 520
  private let maxPanelHeightCap: CGFloat = 580
  private let basePanelHeight: CGFloat = 68
  private let footerHeight: CGFloat = 20
  private let headerHeight: CGFloat = 28
  private let textFont = NSFont.systemFont(ofSize: 14.0, weight: .medium)
  private let contextFont = NSFont.systemFont(ofSize: 11.5, weight: .regular)
  private let contextRoleFont = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
  private let hintFont = NSFont.systemFont(ofSize: 10.5, weight: .semibold)
  private let hintKeyFont = NSFont.monospacedSystemFont(ofSize: 10.0, weight: .semibold)
  private let barCount = 16

  private let panel: NSPanel
  private let leftPaneView = NSView()
  private let dividerView = NSView()
  private let rightPaneView = NSView()
  private let recentContextTitleLabel = NSTextField(labelWithString: "")

  private let logoView = NSImageView()
  private let dotView = NSView()
  private let titleLabel = NSTextField(labelWithString: "")
  private let sessionPillView = NSView()
  private let sessionDotView = NSView()
  private let sessionLabel = NSTextField(labelWithString: "")
  private var barViews: [NSView] = []
  private var barHistory: [Double] = []

  private let contextBoxView = NSView()
  private let contextScrollView = NSScrollView()
  private let contextTextView = NSTextView()
  private let contextFadeMaskLayer = CAGradientLayer()

  private let dictationBoxView = NSView()
  private let dictationCaretView = NSView()
  private let dictationScrollView = NSScrollView()
  private let dictationTextView = NSTextView()

  private let hintBadgesContainer = NSView()
  private let hintLabel = NSTextField(labelWithString: "")

  private var tickCount = 0
  private var loadedIconPath: String?
  private var hasLogo = false

  private static func configureScrollTextContainer(scrollView: NSScrollView, textView: NSTextView) {
    scrollView.drawsBackground = false
    scrollView.hasVerticalScroller = false
    scrollView.hasHorizontalScroller = false
    scrollView.borderType = .noBorder
    scrollView.autohidesScrollers = true

    textView.drawsBackground = false
    textView.isEditable = false
    textView.isSelectable = false
    textView.isHorizontallyResizable = false
    textView.isVerticallyResizable = true
    textView.textContainerInset = .zero
    textView.textContainer?.lineFragmentPadding = 0
    textView.textContainer?.widthTracksTextView = true
    textView.textContainer?.containerSize = NSSize(width: 400, height: CGFloat.greatestFiniteMagnitude)
    scrollView.documentView = textView
  }

  init(initialIconPath: String?) {
    let style: NSWindow.StyleMask = [.borderless, .nonactivatingPanel]
    let p = NSPanel(
      contentRect: NSRect(x: 0, y: 0, width: minPanelWidth, height: basePanelHeight),
      styleMask: style,
      backing: .buffered,
      defer: false
    )
    p.isFloatingPanel = true
    p.becomesKeyOnlyIfNeeded = true
    p.hidesOnDeactivate = false
    p.ignoresMouseEvents = true
    p.isOpaque = false
    p.backgroundColor = .clear
    p.hasShadow = true
    p.level = .popUpMenu
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    self.panel = p

    let container = NSView(frame: NSRect(x: 0, y: 0, width: minPanelWidth, height: basePanelHeight))
    container.wantsLayer = true
    container.layer?.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.95).cgColor
    container.layer?.cornerRadius = 18
    container.layer?.borderWidth = 1
    container.layer?.borderColor = NSColor(calibratedWhite: 1.0, alpha: 0.12).cgColor
    container.layer?.masksToBounds = true
    p.contentView = container

    leftPaneView.wantsLayer = true
    leftPaneView.layer?.backgroundColor = NSColor(calibratedRed: 0.11, green: 0.16, blue: 0.23, alpha: 0.36).cgColor
    container.addSubview(leftPaneView)

    dividerView.wantsLayer = true
    dividerView.layer?.backgroundColor = NSColor(calibratedWhite: 1.0, alpha: 0.08).cgColor
    dividerView.isHidden = true
    container.addSubview(dividerView)

    rightPaneView.wantsLayer = true
    rightPaneView.layer?.backgroundColor = NSColor.clear.cgColor
    rightPaneView.isHidden = true
    container.addSubview(rightPaneView)

    logoView.imageScaling = .scaleProportionallyUpOrDown
    logoView.wantsLayer = true
    logoView.layer?.cornerRadius = 7
    logoView.layer?.masksToBounds = true
    logoView.isHidden = true
    leftPaneView.addSubview(logoView)

    dotView.wantsLayer = true
    dotView.layer?.cornerRadius = 4
    dotView.layer?.backgroundColor = NSColor.systemOrange.cgColor
    leftPaneView.addSubview(dotView)

    titleLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
    titleLabel.textColor = NSColor(calibratedWhite: 0.98, alpha: 1.0)
    titleLabel.lineBreakMode = .byTruncatingTail
    leftPaneView.addSubview(titleLabel)

    sessionPillView.wantsLayer = true
    sessionPillView.layer?.cornerRadius = 11
    sessionPillView.layer?.backgroundColor = NSColor(calibratedRed: 0.12, green: 0.16, blue: 0.24, alpha: 0.92).cgColor
    sessionPillView.layer?.borderWidth = 1
    sessionPillView.layer?.borderColor = NSColor(calibratedWhite: 1.0, alpha: 0.16).cgColor
    leftPaneView.addSubview(sessionPillView)

    sessionDotView.wantsLayer = true
    sessionDotView.layer?.cornerRadius = 3
    sessionDotView.layer?.backgroundColor = NSColor(calibratedWhite: 0.65, alpha: 1.0).cgColor
    sessionPillView.addSubview(sessionDotView)

    sessionLabel.font = NSFont.systemFont(ofSize: 11.0, weight: .medium)
    sessionLabel.textColor = NSColor(calibratedRed: 0.89, green: 0.93, blue: 0.98, alpha: 0.96)
    sessionLabel.lineBreakMode = .byTruncatingTail
    sessionPillView.addSubview(sessionLabel)

    for _ in 0..<barCount {
      let bar = NSView(frame: NSRect(x: 0, y: 0, width: 3, height: 4))
      bar.wantsLayer = true
      bar.layer?.cornerRadius = 1.5
      bar.layer?.backgroundColor = NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 0.85).cgColor
      leftPaneView.addSubview(bar)
      barViews.append(bar)
      barHistory.append(0)
    }

    recentContextTitleLabel.font = NSFont.systemFont(ofSize: 10.5, weight: .semibold)
    recentContextTitleLabel.textColor = NSColor(calibratedRed: 0.58, green: 0.64, blue: 0.72, alpha: 0.85)
    recentContextTitleLabel.alignment = .right
    recentContextTitleLabel.lineBreakMode = .byTruncatingTail
    rightPaneView.addSubview(recentContextTitleLabel)

    contextBoxView.wantsLayer = true
    contextBoxView.layer?.cornerRadius = 0
    contextBoxView.layer?.backgroundColor = NSColor.clear.cgColor
    contextBoxView.layer?.borderWidth = 0
    contextBoxView.isHidden = true
    rightPaneView.addSubview(contextBoxView)

    GlobalVoiceOverlayController.configureScrollTextContainer(
      scrollView: contextScrollView,
      textView: contextTextView
    )
    contextBoxView.addSubview(contextScrollView)

    dictationBoxView.wantsLayer = true
    dictationBoxView.layer?.cornerRadius = 12
    dictationBoxView.layer?.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.72).cgColor
    dictationBoxView.layer?.borderWidth = 1
    dictationBoxView.layer?.borderColor = NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 0.36).cgColor
    dictationBoxView.isHidden = true
    leftPaneView.addSubview(dictationBoxView)

    dictationCaretView.wantsLayer = true
    dictationCaretView.layer?.cornerRadius = 1
    dictationCaretView.layer?.backgroundColor = NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 0.95).cgColor
    dictationCaretView.isHidden = true
    dictationBoxView.addSubview(dictationCaretView)

    GlobalVoiceOverlayController.configureScrollTextContainer(
      scrollView: dictationScrollView,
      textView: dictationTextView
    )
    dictationTextView.isRichText = false
    dictationTextView.font = textFont
    dictationTextView.textColor = NSColor(calibratedRed: 0.97, green: 0.98, blue: 1.0, alpha: 0.98)
    dictationScrollView.isHidden = false
    dictationBoxView.addSubview(dictationScrollView)

    leftPaneView.addSubview(hintBadgesContainer)

    hintLabel.font = hintFont
    hintLabel.textColor = NSColor(calibratedRed: 0.58, green: 0.64, blue: 0.72, alpha: 0.95)
    hintLabel.lineBreakMode = .byTruncatingTail
    leftPaneView.addSubview(hintLabel)

    applyIconPath(initialIconPath)
  }

  private func applyIconPath(_ rawPath: String?) {
    let trimmed = rawPath?.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let path = trimmed, !path.isEmpty else { return }
    if loadedIconPath == path { return }
    loadedIconPath = path
    if let img = NSImage(contentsOfFile: path) {
      logoView.image = img
      logoView.isHidden = false
      hasLogo = true
    }
  }

  private func targetScreen() -> NSScreen? {
    let mouseLoc = NSEvent.mouseLocation
    if let hit = NSScreen.screens.first(where: { NSMouseInRect(mouseLoc, $0.frame, false) }) {
      return hit
    }
    return NSScreen.main ?? NSScreen.screens.first
  }

  private func measureAttributedHeight(_ attrStr: NSAttributedString, maxWidth: CGFloat) -> CGFloat {
    if attrStr.length == 0 { return 0 }
    let storage = NSTextStorage(attributedString: attrStr)
    let manager = NSLayoutManager()
    let container = NSTextContainer(size: NSSize(width: max(40.0, maxWidth), height: CGFloat.greatestFiniteMagnitude))
    container.lineFragmentPadding = 0
    manager.addTextContainer(container)
    storage.addLayoutManager(manager)
    _ = manager.glyphRange(for: container)
    return ceil(manager.usedRect(for: container).height)
  }

  private func makeDictationAttributedString(_ text: String) -> NSAttributedString {
    let para = NSMutableParagraphStyle()
    para.lineBreakMode = .byWordWrapping
    para.lineSpacing = 2.5
    return NSAttributedString(
      string: text,
      attributes: [
        .font: textFont,
        .foregroundColor: NSColor(calibratedRed: 0.97, green: 0.98, blue: 1.0, alpha: 0.98),
        .paragraphStyle: para,
      ]
    )
  }

  private func visibleContextMessages(
    messages: [OverlayContextMessageItem],
    previewExpanded: Bool
  ) -> [OverlayContextMessageItem] {
    if previewExpanded {
      return messages
    }
    if let latestAssistant = messages.last(where: { $0.role == "assistant" }) {
      return [latestAssistant]
    }
    return []
  }

  private func makeContextAttributedString(
    shownMessages: [OverlayContextMessageItem],
    previewExpanded: Bool
  ) -> NSAttributedString {
    let result = NSMutableAttributedString()
    let para = NSMutableParagraphStyle()
    para.lineBreakMode = previewExpanded ? .byWordWrapping : .byTruncatingTail
    para.lineSpacing = 2.0
    para.paragraphSpacing = previewExpanded ? 5.0 : 0.0

    for (idx, msg) in shownMessages.enumerated() {
      if idx > 0 {
        result.append(NSAttributedString(string: "\n"))
      }
      if !msg.roleLabel.isEmpty {
        let roleColor = msg.role == "user"
          ? NSColor(calibratedRed: 0.58, green: 0.77, blue: 0.99, alpha: 1.0)
          : NSColor(calibratedRed: 0.43, green: 0.91, blue: 0.72, alpha: 1.0)
        result.append(NSAttributedString(
          string: "\(msg.roleLabel): ",
          attributes: [
            .font: contextRoleFont,
            .foregroundColor: roleColor,
            .paragraphStyle: para,
          ]
        ))
      }
      result.append(NSAttributedString(
        string: msg.text,
        attributes: [
          .font: contextFont,
          .foregroundColor: NSColor(calibratedRed: 0.80, green: 0.84, blue: 0.90, alpha: 0.96),
          .paragraphStyle: para,
        ]
      ))
    }
    return result
  }

  private func colorForSessionState(_ state: String) -> NSColor {
    switch state {
    case "running":
      return NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 1.0)
    case "waiting":
      return NSColor.systemOrange
    case "error":
      return NSColor.systemRed
    case "stopped":
      return NSColor(calibratedRed: 0.39, green: 0.45, blue: 0.55, alpha: 1.0)
    default:
      return NSColor(calibratedRed: 0.20, green: 0.83, blue: 0.60, alpha: 1.0)
    }
  }

  private static func scrollTextViewToBottom(scrollView: NSScrollView, textView: NSTextView, contentWidth: CGFloat) -> CGFloat {
    textView.textContainer?.containerSize = NSSize(width: max(40.0, contentWidth), height: CGFloat.greatestFiniteMagnitude)
    if let manager = textView.layoutManager, let container = textView.textContainer {
      manager.ensureLayout(for: container)
      let usedHeight = ceil(manager.usedRect(for: container).height)
      let targetHeight = max(scrollView.bounds.height, usedHeight)
      textView.frame = NSRect(x: 0, y: 0, width: max(40.0, contentWidth), height: targetHeight)
      let maxOffset = max(0.0, targetHeight - scrollView.contentView.bounds.height)
      scrollView.contentView.scroll(to: NSPoint(x: 0, y: maxOffset))
      scrollView.reflectScrolledClipView(scrollView.contentView)
      return usedHeight
    }
    return 0
  }

  private func updateContextTopFadeMask(viewportHeight: CGFloat, contentHeight: CGFloat) {
    guard viewportHeight > 20.0, contentHeight > viewportHeight + 2.0 else {
      contextBoxView.layer?.mask = nil
      return
    }
    contextFadeMaskLayer.isGeometryFlipped = false
    contextFadeMaskLayer.frame = contextBoxView.bounds
    let fadeStart = max(0.62, 1.0 - (18.0 / Double(viewportHeight)))
    contextFadeMaskLayer.colors = [
      NSColor.black.cgColor,
      NSColor.black.cgColor,
      NSColor(calibratedWhite: 0.0, alpha: 0.28).cgColor,
    ]
    contextFadeMaskLayer.locations = [0.0, NSNumber(value: fadeStart), 1.0]
    contextFadeMaskLayer.startPoint = CGPoint(x: 0.5, y: 0.0)
    contextFadeMaskLayer.endPoint = CGPoint(x: 0.5, y: 1.0)
    contextBoxView.layer?.mask = contextFadeMaskLayer
  }

  private func layoutHintKeycaps(_ hintItems: [OverlayHintItem], maxWidth: CGFloat) -> CGFloat {
    for sub in hintBadgesContainer.subviews {
      sub.removeFromSuperview()
    }
    guard !hintItems.isEmpty, maxWidth > 60 else { return 0 }

    struct MeasuredHintChip {
      let key: String
      let label: String
      let keyW: CGFloat
      let labelW: CGFloat
      let totalW: CGFloat
    }

    let keyAttrs: [NSAttributedString.Key: Any] = [.font: hintKeyFont]
    let lblAttrs: [NSAttributedString.Key: Any] = [.font: hintFont]
    var chips: [MeasuredHintChip] = []
    for item in hintItems {
      let kw = ceil((item.key as NSString).size(withAttributes: keyAttrs).width) + 12.0
      let lw = ceil((item.label as NSString).size(withAttributes: lblAttrs).width) + 4.0
      chips.append(MeasuredHintChip(key: item.key, label: item.label, keyW: kw, labelW: lw, totalW: kw + 4.0 + lw))
    }

    var rows: [[MeasuredHintChip]] = [[]]
    var rowWidth: CGFloat = 0
    for chip in chips {
      let gap: CGFloat = rows[rows.count - 1].isEmpty ? 0.0 : 10.0
      if !rows[rows.count - 1].isEmpty && rowWidth + gap + chip.totalW > maxWidth {
        rows.append([chip])
        rowWidth = chip.totalW
      } else {
        rows[rows.count - 1].append(chip)
        rowWidth += gap + chip.totalW
      }
    }

    let rowH: CGFloat = 18.0
    let rowGap: CGFloat = 4.0
    let totalH = CGFloat(rows.count) * rowH + CGFloat(max(0, rows.count - 1)) * rowGap
    hintBadgesContainer.frame = NSRect(x: 0, y: 0, width: maxWidth, height: totalH)

    for (rowIdx, row) in rows.enumerated() {
      let y = totalH - CGFloat(rowIdx + 1) * rowH - CGFloat(rowIdx) * rowGap
      var x: CGFloat = 0
      for chip in row {
        let capView = NSView(frame: NSRect(x: x, y: y, width: chip.keyW, height: rowH))
        capView.wantsLayer = true
        capView.layer?.cornerRadius = 5
        capView.layer?.backgroundColor = NSColor(calibratedWhite: 1.0, alpha: 0.08).cgColor
        capView.layer?.borderWidth = 1
        capView.layer?.borderColor = NSColor(calibratedWhite: 1.0, alpha: 0.14).cgColor

        let keyField = NSTextField(labelWithString: chip.key)
        keyField.font = hintKeyFont
        keyField.textColor = NSColor(calibratedRed: 0.89, green: 0.91, blue: 0.94, alpha: 0.98)
        keyField.alignment = .center
        keyField.frame = NSRect(x: 0, y: 2, width: chip.keyW, height: 14)
        capView.addSubview(keyField)
        hintBadgesContainer.addSubview(capView)

        let lblField = NSTextField(labelWithString: chip.label)
        lblField.font = hintFont
        lblField.textColor = NSColor(calibratedRed: 0.58, green: 0.64, blue: 0.72, alpha: 0.96)
        lblField.frame = NSRect(x: x + chip.keyW + 4.0, y: y + 1.5, width: chip.labelW, height: 15)
        hintBadgesContainer.addSubview(lblField)

        x += chip.totalW + 10.0
      }
    }
    return totalH
  }

  private func positionSessionPill(in targetParent: NSView, x: CGFloat, y: CGFloat, maxPillWidth: CGFloat) {
    if sessionPillView.superview !== targetParent {
      sessionPillView.removeFromSuperview()
      targetParent.addSubview(sessionPillView)
    }
    let sessionTextWidth = (sessionLabel.stringValue as NSString).size(withAttributes: [.font: sessionLabel.font!]).width
    let labelLeft: CGFloat = 19.0
    let cellPad: CGFloat = 6.0
    let rightPad: CGFloat = 10.0
    let desiredPillWidth = min(maxPillWidth, max(80.0, labelLeft + ceil(sessionTextWidth) + cellPad + rightPad))
    if maxPillWidth >= 60.0 && !sessionLabel.stringValue.isEmpty {
      sessionPillView.isHidden = false
      sessionPillView.frame = NSRect(x: x, y: y, width: desiredPillWidth, height: 22.0)
      sessionDotView.frame = NSRect(x: 8.0, y: 8.0, width: 6.0, height: 6.0)
      sessionLabel.frame = NSRect(
        x: labelLeft,
        y: 3.0,
        width: max(20.0, desiredPillWidth - labelLeft - (rightPad - 2.0)),
        height: 16.0
      )
    } else {
      sessionPillView.isHidden = true
    }
  }

  private func reposition(width: CGFloat, height: CGFloat, in screenFrame: NSRect) {
    let x = round(max(screenFrame.minX + 8, min(screenFrame.midX - width / 2, screenFrame.maxX - width - 8)))
    let y = round(max(screenFrame.minY + 8, min(screenFrame.minY + 28, screenFrame.maxY - height - 8)))
    panel.setFrame(NSRect(x: x, y: y, width: width, height: height), display: true)
    panel.contentView?.frame = NSRect(x: 0, y: 0, width: width, height: height)
  }

  func show(
    state: String,
    title: String,
    text: String,
    level: Double,
    iconPath: String? = nil,
    activeSession: OverlayActiveSessionInfo? = nil,
    noSessionLabel: String = "",
    previewExpanded: Bool = false,
    recentMessages: [OverlayContextMessageItem] = [],
    hintText: String = "",
    recentContextLabel: String = "",
    hintItems: [OverlayHintItem] = []
  ) {
    applyIconPath(iconPath)
    titleLabel.stringValue = title
    let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)

    if state == "loading" {
      dotView.layer?.backgroundColor = NSColor.systemOrange.cgColor
    } else if state == "draining" {
      dotView.layer?.backgroundColor = NSColor.systemYellow.cgColor
    } else {
      dotView.layer?.backgroundColor = NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 1.0).cgColor
    }

    if let activeSession, !activeSession.label.isEmpty {
      sessionDotView.layer?.backgroundColor = colorForSessionState(activeSession.state).cgColor
      sessionLabel.stringValue = activeSession.stateLabel.isEmpty
        ? activeSession.label
        : "\(activeSession.label) · \(activeSession.stateLabel)"
      sessionPillView.layer?.opacity = 1.0
    } else {
      sessionDotView.layer?.backgroundColor = colorForSessionState("stopped").cgColor
      sessionLabel.stringValue = noSessionLabel
      sessionPillView.layer?.opacity = 0.72
    }

    let showBars = (state == "listening")
    if showBars {
      tickCount += 1
      let clamped = max(0.0, min(1.0, level))
      barHistory.removeFirst()
      barHistory.append(clamped)
    } else {
      barHistory = Array(repeating: 0.0, count: barCount)
    }

    let screenFrame = targetScreen()?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let availMaxWidth = max(220.0, screenFrame.width - 48.0)

    let shownMessages = activeSession != nil
      ? visibleContextMessages(messages: recentMessages, previewExpanded: previewExpanded)
      : []
    let hasContext = !shownMessages.isEmpty
    let isSplit = hasContext && availMaxWidth >= splitMinAvailWidth
    let hasText = !trimmedText.isEmpty

    let panelMaxHeight = min(
      maxPanelHeightCap,
      max(basePanelHeight, min(floor(screenFrame.height * 0.65), screenFrame.height - 48.0))
    )

    let useKeycapHints = !hintItems.isEmpty
    let hasHint = useKeycapHints || !hintText.isEmpty

    let contextAttr = hasContext
      ? makeContextAttributedString(shownMessages: shownMessages, previewExpanded: previewExpanded)
      : NSAttributedString()
    let dictationAttr = hasText ? makeDictationAttributedString(trimmedText) : NSAttributedString()

    if isSplit {
      let splitUpperWidth = min(maxSplitPanelWidth, availMaxWidth)
      let ctxFontAttrs: [NSAttributedString.Key: Any] = [.font: contextFont]
      let textAttrs: [NSAttributedString.Key: Any] = [.font: textFont]

      var widestText: CGFloat = 0
      if hasText {
        for line in trimmedText.components(separatedBy: .newlines) {
          let w = (line as NSString).size(withAttributes: textAttrs).width
          if w > widestText { widestText = w }
        }
      }
      var widestCtx: CGFloat = 0
      for msg in shownMessages {
        let lineStr = msg.roleLabel.isEmpty ? msg.text : "\(msg.roleLabel): \(msg.text)"
        let w = (lineStr as NSString).size(withAttributes: ctxFontAttrs).width
        if w > widestCtx { widestCtx = w }
      }

      let leftDesired = min(400.0, max(280.0, ceil(widestText) + 64.0))
      let rightBaseMin: CGFloat = previewExpanded ? (widestText > 320.0 ? 420.0 : 320.0) : 260.0
      let rightDesired = min(420.0, max(rightBaseMin, ceil(widestCtx) + 44.0))
      let desiredTotalWidth = max(min(640.0, splitUpperWidth), leftDesired + rightDesired)
      let currentWidth = min(splitUpperWidth, max(min(540.0, splitUpperWidth), desiredTotalWidth))
      let leftWidth = max(230.0, min(400.0, round(currentWidth * 0.46)))
      let rightWidth = max(230.0, currentWidth - leftWidth - 1.0)
      let leftInnerW = max(140.0, leftWidth - 28.0)
      let rightInnerW = max(140.0, rightWidth - 28.0)

      let effectiveFooterH: CGFloat
      if useKeycapHints {
        effectiveFooterH = layoutHintKeycaps(hintItems, maxWidth: leftInnerW)
        hintLabel.isHidden = true
      } else if hasHint {
        hintBadgesContainer.isHidden = true
        hintLabel.isHidden = false
        hintLabel.stringValue = hintText
        effectiveFooterH = footerHeight
      } else {
        hintBadgesContainer.isHidden = true
        hintLabel.isHidden = true
        effectiveFooterH = 0
      }

      let leftPadTop: CGFloat = 12.0
      let leftPadBottom: CGFloat = 10.0
      let leftFooterSpace: CGFloat = effectiveFooterH > 0 ? (effectiveFooterH + 8.0) : 0.0
      let leftStaticChrome = leftPadTop + headerHeight + 8.0 + 16.0 + leftFooterSpace + leftPadBottom

      let measuredTextH = hasText ? measureAttributedHeight(dictationAttr, maxWidth: max(80.0, leftInnerW - 20.0)) : 20.0
      let desiredLeftHeight = leftStaticChrome + max(22.0, measuredTextH)

      let rightHeaderH: CGFloat = 24.0
      let rightStaticChrome: CGFloat = 12.0 + rightHeaderH + 8.0 + 12.0
      let measuredCtxH = measureAttributedHeight(contextAttr, maxWidth: rightInnerW) + 4.0
      let ctxCap = previewExpanded
        ? max(72.0, min(floor((panelMaxHeight - rightStaticChrome) * 0.85), floor(panelMaxHeight * 0.72)))
        : max(44.0, min(80.0, measuredCtxH))
      let desiredRightHeight = rightStaticChrome + min(ctxCap, measuredCtxH)

      let totalHeight = min(
        panelMaxHeight,
        max(132.0, max(desiredLeftHeight, desiredRightHeight))
      )
      reposition(width: currentWidth, height: totalHeight, in: screenFrame)

      leftPaneView.frame = NSRect(x: 0, y: 0, width: leftWidth, height: totalHeight)
      leftPaneView.layer?.backgroundColor = NSColor(calibratedRed: 0.11, green: 0.16, blue: 0.23, alpha: 0.38).cgColor
      dividerView.isHidden = false
      dividerView.frame = NSRect(x: leftWidth, y: 10.0, width: 1.0, height: max(20.0, totalHeight - 20.0))
      rightPaneView.isHidden = false
      rightPaneView.frame = NSRect(x: leftWidth + 1.0, y: 0, width: rightWidth, height: totalHeight)

      // Left Header
      let topRowY = totalHeight - leftPadTop - headerHeight
      let leftHeaderTextStartX: CGFloat = hasLogo ? 48.0 : 14.0
      if hasLogo {
        logoView.frame = NSRect(x: 14.0, y: topRowY + 1.0, width: 26.0, height: 26.0)
      }
      dotView.frame = NSRect(x: leftHeaderTextStartX, y: topRowY + 10.0, width: 8.0, height: 8.0)
      let barsWidth = showBars ? (CGFloat(barCount) * 5.0 - 2.5) : 0.0
      let barsStartX = leftWidth - 14.0 - barsWidth
      let titleX = leftHeaderTextStartX + 13.0
      let titleGap: CGFloat = showBars ? 6.0 : 0.0
      let titleW = min(max(52.0, barsStartX - titleX - titleGap), max(52.0, (title as NSString).size(withAttributes: [.font: titleLabel.font!]).width + 6.0))
      titleLabel.frame = NSRect(x: titleX, y: topRowY + 5.0, width: titleW, height: 18.0)

      for i in 0..<barCount {
        let bar = barViews[i]
        bar.isHidden = !showBars
        if showBars {
          let sample = barHistory[i]
          let centerDist = abs(Double(i) - Double(barCount - 1) / 2.0) / (Double(barCount - 1) / 2.0)
          let envelope = 1.0 - centerDist * 0.25
          let jitter = sample > 0.01 ? (0.85 + 0.15 * sin(Double(tickCount + i) * 0.9)) : 1.0
          let h = CGFloat(round(4.0 + min(1.0, sample * envelope * jitter) * 18.0))
          let y = topRowY + (headerHeight - h) / 2.0
          bar.frame = NSRect(x: barsStartX + CGFloat(i) * 5.0, y: y, width: 2.5, height: h)
          bar.layer?.opacity = sample > 0.02 ? 1.0 : 0.45
        }
      }

      // Left Footer
      if useKeycapHints {
        hintBadgesContainer.isHidden = false
        hintBadgesContainer.frame = NSRect(x: 14.0, y: leftPadBottom, width: leftInnerW, height: effectiveFooterH)
      } else if hasHint {
        hintLabel.frame = NSRect(x: 14.0, y: leftPadBottom, width: leftInnerW, height: effectiveFooterH)
      }

      // Left Dictation Box
      let boxBottomY = leftPadBottom + leftFooterSpace
      let boxTopY = topRowY - 8.0
      let boxH = max(36.0, boxTopY - boxBottomY)
      let dictInnerW = max(80.0, leftInnerW - 20.0)
      dictationBoxView.isHidden = false
      dictationBoxView.frame = NSRect(x: 14.0, y: boxBottomY, width: leftInnerW, height: boxH)
      dictationScrollView.frame = NSRect(x: 10.0, y: 8.0, width: dictInnerW, height: max(18.0, boxH - 16.0))
      if hasText {
        dictationCaretView.isHidden = true
        dictationTextView.textStorage?.setAttributedString(dictationAttr)
        _ = GlobalVoiceOverlayController.scrollTextViewToBottom(
          scrollView: dictationScrollView,
          textView: dictationTextView,
          contentWidth: dictInnerW
        )
      } else {
        dictationTextView.textStorage?.setAttributedString(NSAttributedString())
        if state == "listening" {
          dictationCaretView.isHidden = false
          dictationCaretView.frame = NSRect(x: 10.0, y: max(8.0, boxH - 24.0), width: 2.0, height: 15.0)
        } else {
          dictationCaretView.isHidden = true
        }
      }

      // Right Header (session pill left + recentContextTitleLabel right)
      let rightTopRowY = totalHeight - 12.0 - 24.0
      let recentW: CGFloat = recentContextLabel.isEmpty
        ? 0.0
        : min(140.0, ceil((recentContextLabel as NSString).size(withAttributes: [.font: recentContextTitleLabel.font!]).width) + 4.0)
      if recentW > 0 {
        recentContextTitleLabel.isHidden = false
        recentContextTitleLabel.stringValue = recentContextLabel
        recentContextTitleLabel.frame = NSRect(x: rightWidth - 14.0 - recentW, y: rightTopRowY + 3.0, width: recentW, height: 16.0)
      } else {
        recentContextTitleLabel.isHidden = true
        recentContextTitleLabel.stringValue = ""
      }
      let maxRightPillW = max(80.0, rightInnerW - (recentW > 0 ? recentW + 8.0 : 0.0))
      positionSessionPill(in: rightPaneView, x: 14.0, y: rightTopRowY + 1.0, maxPillWidth: maxRightPillW)

      // Right Borderless Context Stream with conditional Top Fade
      if contextBoxView.superview !== rightPaneView {
        contextBoxView.removeFromSuperview()
        rightPaneView.addSubview(contextBoxView)
      }
      let ctxH = max(24.0, rightTopRowY - 8.0 - 12.0)
      contextBoxView.isHidden = false
      contextBoxView.layer?.backgroundColor = NSColor.clear.cgColor
      contextBoxView.layer?.borderWidth = 0
      contextBoxView.layer?.cornerRadius = 0
      contextBoxView.frame = NSRect(x: 14.0, y: 12.0, width: rightInnerW, height: ctxH)
      contextScrollView.frame = contextBoxView.bounds
      contextTextView.textStorage?.setAttributedString(contextAttr)
      let usedCtxH = GlobalVoiceOverlayController.scrollTextViewToBottom(
        scrollView: contextScrollView,
        textView: contextTextView,
        contentWidth: rightInnerW
      )
      updateContextTopFadeMask(viewportHeight: ctxH, contentHeight: usedCtxH)

      panel.orderFrontRegardless()
      return
    }

    // Single-column compact fallback (!hasContext or narrow < splitMinAvailWidth)
    let upperWidth = min(maxPanelWidth, availMaxWidth)
    let lowerWidth = min(minPanelWidth, upperWidth)
    let contentLeftX: CGFloat = 14.0
    let headerTextStartX: CGFloat = hasLogo ? 48.0 : 14.0
    let horizontalMargins = contentLeftX * 2.0
    var currentWidth = lowerWidth

    if hasText || hasContext {
      let attrs: [NSAttributedString.Key: Any] = [.font: textFont]
      var widestLine: CGFloat = 0
      if hasText {
        for line in trimmedText.components(separatedBy: .newlines) {
          let w = (line as NSString).size(withAttributes: attrs).width
          if w > widestLine { widestLine = w }
        }
      }
      if hasContext {
        let ctxFontAttrs: [NSAttributedString.Key: Any] = [.font: contextFont]
        for msg in shownMessages {
          let lineStr = msg.roleLabel.isEmpty ? msg.text : "\(msg.roleLabel): \(msg.text)"
          let w = (lineStr as NSString).size(withAttributes: ctxFontAttrs).width
          if w > widestLine { widestLine = w }
        }
      }
      let desiredWidth = ceil(widestLine) + horizontalMargins + 28.0
      currentWidth = min(upperWidth, max(lowerWidth, desiredWidth))
    }

    let bodyWidth = max(140.0, currentWidth - horizontalMargins)
    let effectiveFooterH: CGFloat
    if useKeycapHints {
      effectiveFooterH = layoutHintKeycaps(hintItems, maxWidth: bodyWidth)
      hintLabel.isHidden = true
    } else if hasHint {
      hintBadgesContainer.isHidden = true
      hintLabel.isHidden = false
      hintLabel.stringValue = hintText
      effectiveFooterH = footerHeight
    } else {
      hintBadgesContainer.isHidden = true
      hintLabel.isHidden = true
      effectiveFooterH = 0
    }

    let verticalPadding: CGFloat = 10.0 + 10.0
    let fixedChromeHeight = verticalPadding + headerHeight + (effectiveFooterH > 0 ? (6.0 + effectiveFooterH) : 0.0)
    let availBodyHeight = max(24.0, panelMaxHeight - fixedChromeHeight)

    var contextHeight: CGFloat = 0.0
    if hasContext {
      let innerContextWidth = max(120.0, bodyWidth - 16.0)
      let measuredContext = measureAttributedHeight(contextAttr, maxWidth: innerContextWidth)
      let rawContextHeight = measuredContext + 12.0
      if previewExpanded {
        let expandedCap = max(56.0, min(180.0, floor(availBodyHeight * 0.42)))
        contextHeight = min(expandedCap, rawContextHeight)
      } else {
        contextHeight = min(44.0, max(24.0, rawContextHeight))
      }
    }

    var dictationHeight: CGFloat = 0.0
    if hasText {
      let measuredText = measureAttributedHeight(dictationAttr, maxWidth: max(100.0, bodyWidth - 20.0))
      let ctxGap: CGFloat = hasContext ? 6.0 : 0.0
      let headerGap: CGFloat = 6.0
      let remainingForText = max(24.0, availBodyHeight - headerGap - contextHeight - ctxGap - 14.0)
      dictationHeight = min(remainingForText, max(24.0, measuredText + 16.0))
    }

    var bodyUsedHeight: CGFloat = 0.0
    if hasContext {
      bodyUsedHeight += 6.0 + contextHeight
    }
    if hasText {
      bodyUsedHeight += 6.0 + dictationHeight
    }

    let totalHeight = min(
      panelMaxHeight,
      max(basePanelHeight, fixedChromeHeight + bodyUsedHeight)
    )
    reposition(width: currentWidth, height: totalHeight, in: screenFrame)

    leftPaneView.frame = NSRect(x: 0, y: 0, width: currentWidth, height: totalHeight)
    leftPaneView.layer?.backgroundColor = NSColor.clear.cgColor
    dividerView.isHidden = true
    rightPaneView.isHidden = true
    if contextBoxView.superview !== leftPaneView {
      contextBoxView.removeFromSuperview()
      leftPaneView.addSubview(contextBoxView)
    }

    let topRowY = totalHeight - 10.0 - headerHeight
    if hasLogo {
      logoView.frame = NSRect(x: 14, y: topRowY + 1.0, width: 26, height: 26)
    }
    let hasSession = !sessionLabel.stringValue.isEmpty
    let activeBarCount = showBars ? ((currentWidth < 360.0 && hasSession) ? 10 : barCount) : 0
    let barsWidth = showBars ? (CGFloat(activeBarCount) * 5.0 - 2.5) : 0.0
    let barsStartX: CGFloat = currentWidth - contentLeftX - barsWidth
    let pillRightX: CGFloat = showBars ? (barsStartX - 8.0) : (currentWidth - contentLeftX)
    dotView.frame = NSRect(x: headerTextStartX, y: topRowY + 10.0, width: 8, height: 8)

    let rawTitleW = ceil((title as NSString).size(withAttributes: [.font: titleLabel.font!]).width) + 6.0
    let titleX = headerTextStartX + 13.0
    let sessionTextW = ceil((sessionLabel.stringValue as NSString).size(withAttributes: [.font: sessionLabel.font!]).width)
    let pillDesiredW = hasSession ? max(80.0, 19.0 + sessionTextW + 16.0) : 0.0
    let availHeaderW = max(52.0, pillRightX - titleX - (hasSession ? 8.0 : 0.0))
    let reservedPillW = hasSession ? min(pillDesiredW, 115.0) : 0.0
    let maxTitleForSession = hasSession ? max(48.0, availHeaderW - reservedPillW) : availHeaderW
    let titleWidth = min(max(44.0, rawTitleW), hasSession ? min(max(96.0, rawTitleW), maxTitleForSession) : availHeaderW)
    titleLabel.frame = NSRect(x: titleX, y: topRowY + 5.0, width: titleWidth, height: 18)

    let pillX = titleX + titleWidth + 8.0
    let maxPillWidth = max(0.0, pillRightX - pillX)
    positionSessionPill(in: leftPaneView, x: pillX, y: topRowY + 3.0, maxPillWidth: maxPillWidth)

    for i in 0..<barCount {
      let bar = barViews[i]
      let visible = showBars && i < activeBarCount
      bar.isHidden = !visible
      if visible {
        let sample = barHistory[i]
        let centerDist = abs(Double(i) - Double(activeBarCount - 1) / 2.0) / (Double(max(2, activeBarCount)) - 1.0)
        let envelope = 1.0 - centerDist * 0.25
        let jitter = sample > 0.01 ? (0.85 + 0.15 * sin(Double(tickCount + i) * 0.9)) : 1.0
        let h = CGFloat(round(4.0 + min(1.0, sample * envelope * jitter) * 18.0))
        let y = topRowY + (headerHeight - h) / 2.0
        bar.frame = NSRect(x: barsStartX + CGFloat(i) * 5.0, y: y, width: 2.5, height: h)
        bar.layer?.opacity = sample > 0.02 ? 1.0 : 0.45
      }
    }

    if useKeycapHints {
      hintBadgesContainer.isHidden = false
      hintBadgesContainer.frame = NSRect(x: contentLeftX, y: 8.0, width: bodyWidth, height: effectiveFooterH)
    } else if hasHint {
      hintLabel.frame = NSRect(x: contentLeftX, y: 8.0, width: bodyWidth, height: effectiveFooterH)
    }

    var cursorTopY = topRowY
    recentContextTitleLabel.isHidden = true
    if hasContext {
      cursorTopY -= 6.0
      let ctxY = cursorTopY - contextHeight
      contextBoxView.isHidden = false
      contextBoxView.layer?.backgroundColor = NSColor.clear.cgColor
      contextBoxView.layer?.borderWidth = 0
      contextBoxView.frame = NSRect(x: contentLeftX, y: ctxY, width: bodyWidth, height: contextHeight)
      let innerW = max(120.0, bodyWidth - 8.0)
      let innerH = max(14.0, contextHeight - 4.0)
      contextScrollView.frame = NSRect(x: 4.0, y: 2.0, width: innerW, height: innerH)
      contextTextView.textStorage?.setAttributedString(contextAttr)
      let usedCtxH = GlobalVoiceOverlayController.scrollTextViewToBottom(
        scrollView: contextScrollView,
        textView: contextTextView,
        contentWidth: innerW
      )
      updateContextTopFadeMask(viewportHeight: innerH, contentHeight: usedCtxH)
      cursorTopY = ctxY
    } else {
      contextBoxView.isHidden = true
      contextBoxView.layer?.mask = nil
      contextTextView.textStorage?.setAttributedString(NSAttributedString())
    }

    if hasText {
      cursorTopY -= 6.0
      let minTextY = effectiveFooterH > 0 ? (8.0 + effectiveFooterH + 4.0) : 8.0
      let textY = max(minTextY, cursorTopY - dictationHeight)
      let actualTextH = max(24.0, cursorTopY - textY)
      let innerDictW = max(100.0, bodyWidth - 20.0)
      dictationBoxView.isHidden = false
      dictationBoxView.frame = NSRect(x: contentLeftX, y: textY, width: bodyWidth, height: actualTextH)
      dictationCaretView.isHidden = true
      dictationScrollView.frame = NSRect(x: 10.0, y: 7.0, width: innerDictW, height: max(18.0, actualTextH - 14.0))
      dictationTextView.textStorage?.setAttributedString(dictationAttr)
      _ = GlobalVoiceOverlayController.scrollTextViewToBottom(
        scrollView: dictationScrollView,
        textView: dictationTextView,
        contentWidth: innerDictW
      )
    } else {
      dictationBoxView.isHidden = true
      dictationCaretView.isHidden = true
      dictationTextView.textStorage?.setAttributedString(NSAttributedString())
    }

    panel.orderFrontRegardless()
  }

  func hide() {
    panel.orderOut(nil)
  }
}

func runOverlayCommand(args: [String]) -> Int32 {
  var initialIconPath: String?
  var idx = 1
  while idx < args.count {
    if args[idx] == "--icon", idx + 1 < args.count {
      initialIconPath = args[idx + 1]
      idx += 2
    } else {
      idx += 1
    }
  }

  let app = NSApplication.shared
  app.setActivationPolicy(.prohibited)

  let controller = GlobalVoiceOverlayController(initialIconPath: initialIconPath)

  signal(SIGTERM, SIG_IGN)
  signal(SIGINT, SIG_IGN)
  let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
  termSrc.setEventHandler {
    controller.hide()
    NSApp.terminate(nil)
  }
  termSrc.resume()
  let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
  intSrc.setEventHandler {
    controller.hide()
    NSApp.terminate(nil)
  }
  intSrc.resume()

  DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine(strippingNewline: true) {
      let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty { continue }
      guard let data = trimmed.data(using: .utf8),
            let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
            let cmd = obj["cmd"] as? String else {
        continue
      }
      DispatchQueue.main.async {
        if cmd == "hide" {
          controller.hide()
        } else if cmd == "show" {
          let state = (obj["state"] as? String) ?? "listening"
          let title = (obj["title"] as? String) ?? ""
          let text = (obj["text"] as? String) ?? ""
          let iconPath = obj["iconPath"] as? String
          let level = (obj["level"] as? Double) ?? (obj["level"] as? NSNumber)?.doubleValue ?? 0.0
          let noSessionLabel = (obj["noSessionLabel"] as? String) ?? ""
          let previewExpanded = (obj["previewExpanded"] as? Bool) ?? false
          let hintText = (obj["hintText"] as? String) ?? ""
          let recentContextLabel = (obj["recentContextLabel"] as? String) ?? ""

          var hintItems: [OverlayHintItem] = []
          if let rawHints = obj["hintItems"] as? [[String: Any]] {
            for item in rawHints {
              if let k = item["key"] as? String, !k.isEmpty,
                 let l = item["label"] as? String, !l.isEmpty {
                hintItems.append(OverlayHintItem(key: k, label: l))
              }
            }
          }

          var activeSession: OverlayActiveSessionInfo? = nil
          if let activeObj = obj["activeSession"] as? [String: Any],
             let label = activeObj["label"] as? String, !label.isEmpty {
            activeSession = OverlayActiveSessionInfo(
              label: label,
              state: (activeObj["state"] as? String) ?? "idle",
              stateLabel: (activeObj["stateLabel"] as? String) ?? ""
            )
          }

          var recentMessages: [OverlayContextMessageItem] = []
          if let rawMessages = obj["recentMessages"] as? [[String: Any]] {
            for item in rawMessages {
              let role = (item["role"] as? String) ?? "assistant"
              let roleLabel = ((item["roleLabel"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
              if let msgText = item["text"] as? String, !msgText.isEmpty {
                recentMessages.append(OverlayContextMessageItem(role: role, roleLabel: roleLabel, text: msgText))
              }
            }
          }

          controller.show(
            state: state,
            title: title,
            text: text,
            level: level,
            iconPath: iconPath,
            activeSession: activeSession,
            noSessionLabel: noSessionLabel,
            previewExpanded: previewExpanded,
            recentMessages: recentMessages,
            hintText: hintText,
            recentContextLabel: recentContextLabel,
            hintItems: hintItems
          )
        }
      }
    }
    DispatchQueue.main.async {
      controller.hide()
      NSApp.terminate(nil)
    }
  }

  app.run()
  return 0
}

// MARK: - Accessibility Unicode Paste (16-UniChar Chunks)

func waitForModifierRelease(timeoutSeconds: TimeInterval = 1.5) {
  let deadline = Date().addingTimeInterval(timeoutSeconds)
  while Date() < deadline {
    let leftShift = CGEventSource.keyState(.hidSystemState, key: 56)
    let rightShift = CGEventSource.keyState(.hidSystemState, key: 60)
    let leftCtrl = CGEventSource.keyState(.hidSystemState, key: 59)
    let rightCtrl = CGEventSource.keyState(.hidSystemState, key: 62)
    let flags = CGEventSource.flagsState(.hidSystemState)
    if !leftShift && !rightShift && !leftCtrl && !rightCtrl
      && !flags.contains(.maskShift) && !flags.contains(.maskControl) {
      return
    }
    usleep(10_000)
  }
}

func runPasteCommand(args: [String]) -> Int32 {
  var prompt = false
  var useStdin = false
  var sendEnter = false
  var argText: String?
  var idx = 1
  while idx < args.count {
    if args[idx] == "--prompt" {
      prompt = true
      idx += 1
    } else if args[idx] == "--stdin" {
      useStdin = true
      idx += 1
    } else if args[idx] == "--enter" {
      sendEnter = true
      idx += 1
    } else if args[idx] == "--text", idx + 1 < args.count {
      argText = args[idx + 1]
      idx += 2
    } else {
      idx += 1
    }
  }

  let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: prompt] as CFDictionary
  let trusted = AXIsProcessTrustedWithOptions(options)
  var postTrusted = CGPreflightPostEventAccess()
  if !postTrusted && prompt {
    _ = CGRequestPostEventAccess()
    postTrusted = CGPreflightPostEventAccess()
  }
  if !trusted {
    emitJson(["type": "error", "code": "accessibility_denied"])
    return 1
  }
  if !postTrusted {
    emitJson(["type": "error", "code": "accessibility_denied"])
    return 1
  }

  let text: String
  if let argText {
    text = argText
  } else if useStdin || !isatty(STDIN_FILENO).boolValue {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    text = String(data: data, encoding: .utf8) ?? ""
  } else {
    text = ""
  }

  let utf16 = Array(text.utf16)
  if utf16.isEmpty && !sendEnter {
    emitJson(["type": "ok", "length": 0, "trusted": true])
    return 0
  }

  waitForModifierRelease()

  // Keep the helper alive briefly after posting CGEvents so WindowServer can
  // complete async TCCAccessRequest() against our live Mach connection before exit.
  let pastePostEventSettleMicroseconds: useconds_t = 150_000
  var postedEvent = false
  var offset = 0
  let chunkSize = 16
  while offset < utf16.count {
    let end = min(offset + chunkSize, utf16.count)
    let chunk = Array(utf16[offset..<end])
    if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
       let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
      down.flags = []
      up.flags = []
      chunk.withUnsafeBufferPointer { buf in
        if let base = buf.baseAddress {
          down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: base)
        }
      }
      down.post(tap: .cghidEventTap)
      up.post(tap: .cghidEventTap)
      postedEvent = true
    }
    offset = end
    if offset < utf16.count {
      usleep(2_000)
    }
  }

  if sendEnter {
    if !utf16.isEmpty {
      usleep(2_000)
    }
    if let retDown = CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: true),
       let retUp = CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: false) {
      retDown.flags = []
      retUp.flags = []
      retDown.post(tap: .cghidEventTap)
      retUp.post(tap: .cghidEventTap)
      postedEvent = true
    }
  }

  if postedEvent {
    usleep(pastePostEventSettleMicroseconds)
  }

  emitJson(["type": "ok", "length": utf16.count, "trusted": true])
  return 0
}

private let pcmTargetSampleRate: Double = 16_000.0
private let maxPrefillPcmBytes = Int(pcmTargetSampleRate) * 30 * 2 // 30s @ 16kHz Int16LE
private let maxTranscribePcmBytes = Int(pcmTargetSampleRate) * 60 * 2 // 60s @ 16kHz Int16LE
private let transcribePcmTimeoutSeconds: TimeInterval = 15.0

private func readBoundedPcm16Le(from handle: FileHandle, maxBytes: Int) -> Data {
  var buffer = Data()
  let chunkSize = 64 * 1024
  while true {
    let chunk = handle.readData(ofLength: chunkSize)
    if chunk.isEmpty { break }
    buffer.append(chunk)
    if buffer.count > maxBytes {
      // Keep the most recent tail within maxBytes, preserving 2-byte Int16 sample alignment.
      let drop = (buffer.count - maxBytes + 1) & ~1
      if drop > 0 && drop <= buffer.count {
        buffer.removeFirst(drop)
      }
    }
  }
  let alignedCount = buffer.count & ~1
  if alignedCount != buffer.count {
    return Data(buffer.prefix(alignedCount))
  }
  return buffer
}

private func readBoundedPcm16LeFile(atPath path: String, maxBytes: Int) -> Data {
  guard let handle = FileHandle(forReadingAtPath: path) else {
    return Data()
  }
  defer { try? handle.close() }
  if let fileSize = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? NSNumber)?.uint64Value,
     fileSize > UInt64(maxBytes) {
    let seekOffset = fileSize - UInt64(maxBytes)
    let alignedOffset = seekOffset + (seekOffset % 2)
    try? handle.seek(toOffset: alignedOffset)
  }
  return readBoundedPcm16Le(from: handle, maxBytes: maxBytes)
}

private func makeFloatPcmBuffer(
  fromPcm16Le data: Data,
  maxBytes: Int,
  sampleRate: Double = pcmTargetSampleRate
) -> AVAudioPCMBuffer? {
  let usableBytes = min(data.count, maxBytes) & ~1
  let frameCount = usableBytes / 2
  guard frameCount > 0 else { return nil }
  guard let format = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: sampleRate,
    channels: 1,
    interleaved: false
  ),
  let pcmBuffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frameCount)),
  let channelData = pcmBuffer.floatChannelData?[0] else {
    return nil
  }
  pcmBuffer.frameLength = AVAudioFrameCount(frameCount)
  let startOffset = data.count - usableBytes
  data.withUnsafeBytes { rawBuf in
    guard let base = rawBuf.baseAddress else { return }
    let bytes = base.advanced(by: startOffset).assumingMemoryBound(to: UInt8.self)
    for idx in 0..<frameCount {
      let lo = UInt16(bytes[idx * 2])
      let hi = UInt16(bytes[idx * 2 + 1])
      let sample = Int16(bitPattern: lo | (hi << 8))
      channelData[idx] = Float(sample) / 32_768.0
    }
  }
  return pcmBuffer
}

func resolveTranscribeFinalText(finalText: String, latestText: String) -> String {
  return finalText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    ? latestText
    : finalText
}

private func runTranscribePcmCommand(args: [String]) -> Int32 {
  var localeTag: String?
  var idx = 1
  while idx < args.count {
    if args[idx] == "--locale", idx + 1 < args.count {
      localeTag = args[idx + 1]
      idx += 2
    } else {
      idx += 1
    }
  }

  let speechStatus = requestSpeechIfNeeded()
  if speechStatus != .authorized {
    emitJson([
      "type": "error",
      "code": "permission_denied",
      "target": "speech",
      "mic": mapMicStatus(AVCaptureDevice.authorizationStatus(for: .audio)),
      "speech": mapSpeechStatus(speechStatus),
    ])
    return 1
  }

  guard let recognizer = resolveRecognizer(localeTag: localeTag), recognizer.isAvailable else {
    emitJson([
      "type": "error",
      "code": "speech_unavailable",
    ])
    return 1
  }

  let data = readBoundedPcm16Le(from: FileHandle.standardInput, maxBytes: maxTranscribePcmBytes)
  guard let pcmBuffer = makeFloatPcmBuffer(fromPcm16Le: data, maxBytes: maxTranscribePcmBytes) else {
    emitJson(["type": "result", "text": "", "isFinal": true])
    emitJson(["type": "end"])
    return 0
  }

  let req = SFSpeechAudioBufferRecognitionRequest()
  req.shouldReportPartialResults = true
  if #available(macOS 13.0, *) {
    req.addsPunctuation = true
  }

  final class TranscribeSettleState: @unchecked Sendable {
    let lock = NSLock()
    var claimed = false
    var outputFlushed = false
    var latestText = ""
    var task: SFSpeechRecognitionTask?
    var exitCode: Int32 = 0
  }
  let state = TranscribeSettleState()

  let finish: (String?, (String, String)?, Int32) -> Void = { finalText, errPair, code in
    state.lock.lock()
    if state.claimed {
      state.lock.unlock()
      return
    }
    state.claimed = true
    state.exitCode = code
    let task = state.task
    state.task = nil
    state.lock.unlock()

    task?.cancel()
    if let errPair {
      emitJson(["type": "error", "code": errPair.0, "message": errPair.1])
    } else {
      emitJson(["type": "result", "text": finalText ?? "", "isFinal": true])
    }
    emitJson(["type": "end"])
    state.lock.lock()
    state.outputFlushed = true
    state.lock.unlock()
    CFRunLoopStop(CFRunLoopGetMain())
  }

  signal(SIGTERM, SIG_IGN)
  signal(SIGINT, SIG_IGN)
  let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
  termSrc.setEventHandler { finish(nil, ("cancelled", "Cancelled"), 0) }
  termSrc.resume()
  let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
  intSrc.setEventHandler { finish(nil, ("cancelled", "Cancelled"), 0) }
  intSrc.resume()
  defer {
    termSrc.cancel()
    intSrc.cancel()
  }

  let timeoutItem = DispatchWorkItem {
    state.lock.lock()
    let partial = state.latestText.trimmingCharacters(in: .whitespacesAndNewlines)
    state.lock.unlock()
    if !partial.isEmpty {
      finish(partial, nil, 0)
    } else {
      finish(nil, ("recognition_timeout", "Speech recognition timed out"), 1)
    }
  }
  DispatchQueue.main.asyncAfter(deadline: .now() + transcribePcmTimeoutSeconds, execute: timeoutItem)
  defer { timeoutItem.cancel() }

  let task = recognizer.recognitionTask(with: req) { result, error in
    if let result = result {
      let text = result.bestTranscription.formattedString
      state.lock.lock()
      if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        state.latestText = text
      }
      state.lock.unlock()
      if result.isFinal {
        state.lock.lock()
        let finalText = resolveTranscribeFinalText(finalText: text, latestText: state.latestText)
        state.lock.unlock()
        finish(finalText, nil, 0)
        return
      }
    }
    if let error = error {
      let nsErr = error as NSError
      state.lock.lock()
      let partial = state.latestText.trimmingCharacters(in: .whitespacesAndNewlines)
      state.lock.unlock()
      let isNoSpeech = nsErr.domain == "kAFAssistantErrorDomain" && nsErr.code == 1110
      if !partial.isEmpty {
        finish(partial, nil, 0)
      } else if isNoSpeech {
        finish("", nil, 0)
      } else {
        finish(nil, ("recognition_failed", error.localizedDescription), 1)
      }
    }
  }

  state.lock.lock()
  let alreadyDone = state.claimed
  if !alreadyDone {
    state.task = task
  }
  state.lock.unlock()
  if alreadyDone {
    task.cancel()
    while true {
      state.lock.lock()
      let flushed = state.outputFlushed
      let code = state.exitCode
      state.lock.unlock()
      if flushed { return code }
      Thread.sleep(forTimeInterval: 0.005)
    }
  }

  req.append(pcmBuffer)
  req.endAudio()

  let keepAliveTimer = Timer(timeInterval: 0.1, repeats: true) { _ in }
  RunLoop.main.add(keepAliveTimer, forMode: .default)
  defer { keepAliveTimer.invalidate() }
  while true {
    state.lock.lock()
    let flushed = state.outputFlushed
    let code = state.exitCode
    state.lock.unlock()
    if flushed { return code }
    RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.1))
  }
}

private extension Int32 {
  var boolValue: Bool { self != 0 }
}

let args = Array(CommandLine.arguments.dropFirst())
let cmd = args.first ?? "status"

switch cmd {
case "status":
  emitJson(currentStatusPayload())
  exit(0)
case "request":
  _ = requestMicIfNeeded()
  _ = requestSpeechIfNeeded()
  emitJson(currentStatusPayload())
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
case "hotkey":
  exit(runHotkeyCommand())
case "overlay":
  exit(runOverlayCommand(args: args))
case "paste":
  exit(runPasteCommand(args: args))
case "transcribe-pcm":
  exit(runTranscribePcmCommand(args: args))
case "listen":
  var localeTag: String?
  var deviceUID: String?
  var prefillPcmFile: String?
  var idx = 1
  while idx < args.count {
    if args[idx] == "--locale", idx + 1 < args.count {
      localeTag = args[idx + 1]
      idx += 2
    } else if args[idx] == "--device", idx + 1 < args.count {
      deviceUID = args[idx + 1]
      idx += 2
    } else if args[idx] == "--prefill-pcm-file", idx + 1 < args.count {
      prefillPcmFile = args[idx + 1]
      idx += 2
    } else {
      idx += 1
    }
  }
  let session = SpeechSession()
  signal(SIGTERM, SIG_IGN)
  signal(SIGINT, SIG_IGN)
  let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
  termSrc.setEventHandler { session.stop(abort: true) }
  termSrc.resume()
  let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
  intSrc.setEventHandler { session.stop(abort: true) }
  intSrc.resume()
  let code = session.run(localeTag: localeTag, deviceUID: deviceUID, prefillPcmFile: prefillPcmFile)
  exit(code)
default:
  emitJson(["type": "error", "code": "unknown_command", "command": cmd])
  exit(2)
}
