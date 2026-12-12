import ApplicationServices
import AudioToolbox
import AVFoundation
import Cocoa
import CoreAudio
import CoreGraphics
import CoreMedia
import Foundation
import IOKit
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

private func transportTypeName(_ transport: UInt32?) -> String {
  guard let transport else { return "other" }
  switch transport {
  case kAudioDeviceTransportTypeBuiltIn:
    return "builtin"
  case kAudioDeviceTransportTypeUSB:
    return "usb"
  case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE:
    return "bluetooth"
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
    let transport = audioDeviceTransportType(deviceID)
    let isPhysical = transport.flatMap(physicalTransportPriority) != nil
    result.append([
      "uid": uid,
      "name": (name?.isEmpty == false ? name! : uid),
      "transport": transportTypeName(transport),
      "isDefault": deviceID == defaultID,
      "isPhysical": isPhysical,
    ])
  }
  return result
}

func resolveCaptureDevice(deviceUID: String?, clamshellClosed: Bool = isMacBookClamshellClosed()) -> AVCaptureDevice? {
  if let targetInputID = resolveInputDeviceID(deviceUID: deviceUID, clamshellClosed: clamshellClosed),
     let uid = audioDeviceStringProperty(targetInputID, selector: kAudioDevicePropertyDeviceUID)?
       .trimmingCharacters(in: .whitespacesAndNewlines),
     !uid.isEmpty,
     let matched = AVCaptureDevice(uniqueID: uid) {
    return matched
  }
  return AVCaptureDevice.default(for: .audio)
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
     audioDeviceTransportType(defaultID) != kAudioDeviceTransportTypeBuiltIn {
    return defaultID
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
  private var finished = false
  private var loggedFirstResult = false
  private var loggedTaskError = false
  private var lastLevelEmit = Date.distantPast
  private var latestText = ""

  private func isFinished() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return finished
  }

  func run(localeTag: String?, deviceUID: String?) -> Int32 {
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

    let clamshellClosed = isMacBookClamshellClosed()
    guard let captureDevice = resolveCaptureDevice(deviceUID: deviceUID, clamshellClosed: clamshellClosed) else {
      emitJson([
        "type": "error",
        "code": "no_audio_input",
      ])
      return 1
    }
    fputs("[imcodes-speech] capture device name=\"\(captureDevice.localizedName)\" uid=\"\(captureDevice.uniqueID)\" requested=\"\(deviceUID ?? "auto")\" clamshellClosed=\(clamshellClosed)\n", stderr)

    let session = AVCaptureSession()
    let deviceInput: AVCaptureDeviceInput
    do {
      deviceInput = try AVCaptureDeviceInput(device: captureDevice)
    } catch {
      fputs("[imcodes-speech] AVCaptureDeviceInput failed: \(error.localizedDescription)\n", stderr)
      emitJson([
        "type": "error",
        "code": "audio_engine_failed",
        "message": error.localizedDescription,
      ])
      return 1
    }

    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    if #available(macOS 13.0, *) {
      req.addsPunctuation = true
    }
    request = req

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
      self?.appendCaptureSampleBuffer(sampleBuffer, request: req)
    }
    audioOutput.setSampleBufferDelegate(delegate, queue: captureQueue)

    session.beginConfiguration()
    guard session.canAddInput(deviceInput), session.canAddOutput(audioOutput) else {
      session.commitConfiguration()
      audioOutput.setSampleBufferDelegate(nil, queue: nil)
      emitJson([
        "type": "error",
        "code": "no_audio_input",
      ])
      return 1
    }
    session.addInput(deviceInput)
    session.addOutput(audioOutput)
    session.commitConfiguration()

    let observer = NotificationCenter.default.addObserver(
      forName: AVCaptureSession.runtimeErrorNotification,
      object: session,
      queue: nil
    ) { [weak self] notification in
      let err = notification.userInfo?[AVCaptureSessionErrorKey] as? NSError
      let msg = err?.localizedDescription ?? "AVCaptureSession runtime error"
      fputs("[imcodes-speech] AVCaptureSession runtime error: \(msg)\n", stderr)
      self?.handleCaptureRuntimeError(message: msg)
    }

    lock.lock()
    captureSession = session
    captureOutput = audioOutput
    captureDelegate = delegate
    captureRuntimeObserver = observer
    lock.unlock()

    session.startRunning()
    guard session.isRunning else {
      teardownCaptureSession()
      fputs("[imcodes-speech] AVCaptureSession failed to start\n", stderr)
      emitJson([
        "type": "error",
        "code": "audio_engine_failed",
        "message": "Audio capture session failed to start",
      ])
      return 1
    }

    task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      guard let self = self else { return }
      if let result = result {
        let text = result.bestTranscription.formattedString
        self.lock.lock()
        let shouldLogFirst = !self.loggedFirstResult
        if shouldLogFirst {
          self.loggedFirstResult = true
        }
        self.latestText = text
        self.lock.unlock()
        if shouldLogFirst {
          fputs("[imcodes-speech] recognition callback delivered first result (isFinal=\(result.isFinal), len=\(text.count))\n", stderr)
        }
        emitJson([
          "type": "result",
          "text": text,
          "isFinal": result.isFinal,
        ])
        if result.isFinal {
          self.finish(emitEnd: true)
          return
        }
      }
      if let error = error {
        let nsErr = error as NSError
        // Ignore routine end-of-audio / no-speech cancellation once user requested stop.
        self.lock.lock()
        let wasStopped = self.stopped
        let shouldLogError = !self.loggedTaskError
        if shouldLogError {
          self.loggedTaskError = true
        }
        self.lock.unlock()
        if shouldLogError {
          fputs("[imcodes-speech] recognition callback error: domain=\(nsErr.domain) code=\(nsErr.code) msg=\(nsErr.localizedDescription)\n", stderr)
        }
        let isNoSpeechOrCancelled = (nsErr.domain == "kAFAssistantErrorDomain" && (nsErr.code == 1110 || nsErr.code == 216 || nsErr.code == 203))
        if !wasStopped && !isNoSpeechOrCancelled {
          emitJson([
            "type": "error",
            "code": "recognition_failed",
            "message": error.localizedDescription,
          ])
        }
        self.finish(emitEnd: true)
      }
    }

    emitJson(["type": "start"])

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      while let line = readLine(strippingNewline: true) {
        if line == "stop" || line == "abort" {
          self?.stop(abort: line == "abort")
          return
        }
      }
      self?.stop(abort: false)
    }

    // Pump RunLoop.main without busy-spinning so Speech/Audio XPC callbacks can service RunLoop.main if needed.
    let keepAliveTimer = Timer(timeInterval: 0.25, repeats: true) { _ in }
    RunLoop.main.add(keepAliveTimer, forMode: .default)
    defer { keepAliveTimer.invalidate() }
    while !isFinished() {
      RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.25))
    }
    return 0
  }

  private func appendCaptureSampleBuffer(
    _ sampleBuffer: CMSampleBuffer,
    request req: SFSpeechAudioBufferRecognitionRequest
  ) {
    lock.lock()
    let active = !stopped && !finished
    lock.unlock()
    guard active else { return }

    guard CMSampleBufferDataIsReady(sampleBuffer),
          let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer) else {
      return
    }
    let numFrames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sampleBuffer))
    guard numFrames > 0 else { return }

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
    maybeEmitLevel(buffer: pcmBuffer)
  }

  private func handleCaptureRuntimeError(message: String) {
    lock.lock()
    let alreadyEnding = stopped || finished
    if !alreadyEnding {
      stopped = true
    }
    lock.unlock()
    if alreadyEnding { return }

    emitJson([
      "type": "error",
      "code": "audio_engine_failed",
      "message": message,
    ])
    request?.endAudio()
    task?.cancel()
    finish(emitEnd: true)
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

  private func maybeEmitLevel(buffer: AVAudioPCMBuffer) {
    let now = Date()
    if now.timeIntervalSince(lastLevelEmit) < 0.09 {
      return
    }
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
    lastLevelEmit = now
    let rms = sqrt(sum / Double(frameLength))
    let normalized = min(1.0, rms * 4.0)
    emitJson(["type": "level", "value": normalized])
  }

  func stop(abort: Bool) {
    lock.lock()
    if stopped {
      lock.unlock()
      return
    }
    stopped = true
    lock.unlock()

    teardownCaptureSession()
    request?.endAudio()

    if abort {
      task?.cancel()
      finish(emitEnd: true)
      return
    }

    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(1500)) { [weak self] in
      self?.finish(emitEnd: true)
    }
  }

  private func finish(emitEnd: Bool) {
    lock.lock()
    if finished {
      lock.unlock()
      return
    }
    finished = true
    lock.unlock()

    teardownCaptureSession()
    if emitEnd {
      emitJson(["type": "end"])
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

func runHotkeyCommand() -> Int32 {
  let app = NSApplication.shared
  app.setActivationPolicy(.prohibited)

  let detector = ShiftDoubleTapDetector { eventType in
    emitJson(["type": eventType])
  }

  var globalMonitor: Any?
  var localMonitor: Any?

  let processEvent: (NSEvent) -> Void = { event in
    switch event.type {
    case .flagsChanged:
      detector.handleFlagsChanged(flags: event.modifierFlags, keyCode: event.keyCode)
    case .keyDown:
      detector.handleKeyDown()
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

  signal(SIGTERM, SIG_IGN)
  signal(SIGINT, SIG_IGN)
  let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
  termSrc.setEventHandler { NSApp.terminate(nil) }
  termSrc.resume()
  let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
  intSrc.setEventHandler { NSApp.terminate(nil) }
  intSrc.resume()

  DispatchQueue.global(qos: .utility).async {
    while readLine(strippingNewline: true) != nil {}
    DispatchQueue.main.async {
      NSApp.terminate(nil)
    }
  }

  app.run()

  if let globalMonitor { NSEvent.removeMonitor(globalMonitor) }
  if let localMonitor { NSEvent.removeMonitor(localMonitor) }
  return 0
}

// MARK: - Non-Activating Floating Voice Overlay (NSPanel)

final class GlobalVoiceOverlayController {
  private let minPanelWidth: CGFloat = 364
  private let maxPanelWidth: CGFloat = 680
  private let basePanelHeight: CGFloat = 56
  private let compactSingleLineTextHeight: CGFloat = 18
  private let maxTextHeight: CGFloat = 132
  private let textFont = NSFont.systemFont(ofSize: 12, weight: .regular)
  private let barCount = 16

  private let panel: NSPanel
  private let logoView = NSImageView()
  private let dotView = NSView()
  private let titleLabel = NSTextField(labelWithString: "")
  private let textLabel = NSTextField(wrappingLabelWithString: "")
  private var barViews: [NSView] = []
  private var barHistory: [Double] = []
  private var tickCount = 0
  private var loadedIconPath: String?
  private var hasLogo = false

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
    container.layer?.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.88).cgColor
    container.layer?.cornerRadius = 16
    container.layer?.borderWidth = 1
    container.layer?.borderColor = NSColor(calibratedWhite: 1.0, alpha: 0.16).cgColor
    p.contentView = container

    logoView.imageScaling = .scaleProportionallyUpOrDown
    logoView.wantsLayer = true
    logoView.layer?.cornerRadius = 7
    logoView.layer?.masksToBounds = true
    logoView.isHidden = true
    container.addSubview(logoView)

    dotView.wantsLayer = true
    dotView.layer?.cornerRadius = 4.5
    dotView.layer?.backgroundColor = NSColor.systemOrange.cgColor
    dotView.frame = NSRect(x: 16, y: 24, width: 9, height: 9)
    container.addSubview(dotView)

    titleLabel.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
    titleLabel.textColor = NSColor(calibratedWhite: 0.98, alpha: 1.0)
    titleLabel.lineBreakMode = .byTruncatingTail
    titleLabel.frame = NSRect(x: 32, y: 19, width: 128, height: 18)
    container.addSubview(titleLabel)

    let barsStartX: CGFloat = minPanelWidth - 16 - CGFloat(barCount) * 5.5
    for i in 0..<barCount {
      let bar = NSView(frame: NSRect(x: barsStartX + CGFloat(i) * 5.5, y: 24, width: 3, height: 4))
      bar.wantsLayer = true
      bar.layer?.cornerRadius = 1.5
      bar.layer?.backgroundColor = NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 0.85).cgColor
      container.addSubview(bar)
      barViews.append(bar)
      barHistory.append(0)
    }

    textLabel.font = textFont
    textLabel.textColor = NSColor(calibratedRed: 0.88, green: 0.92, blue: 0.98, alpha: 0.95)
    textLabel.maximumNumberOfLines = 0
    textLabel.lineBreakMode = .byWordWrapping
    textLabel.usesSingleLineMode = false
    textLabel.isHidden = true
    container.addSubview(textLabel)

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

  private func measureTextHeight(_ text: String, maxWidth: CGFloat) -> CGFloat {
    let attrs: [NSAttributedString.Key: Any] = [.font: textFont]
    let rect = (text as NSString).boundingRect(
      with: NSSize(width: maxWidth, height: CGFloat.greatestFiniteMagnitude),
      options: [.usesLineFragmentOrigin, .usesFontLeading],
      attributes: attrs
    )
    return ceil(rect.height)
  }

  private func fitTailTextIfNeeded(_ text: String, maxWidth: CGFloat, maxHeight: CGFloat) -> (String, CGFloat) {
    let singleLineHeight = ceil(("Ag中" as NSString).size(withAttributes: [.font: textFont]).height)
    let fullHeight = measureTextHeight(text, maxWidth: maxWidth)
    if fullHeight <= singleLineHeight + 2 {
      return (text, min(compactSingleLineTextHeight, max(16, fullHeight + 1)))
    }
    if fullHeight <= maxHeight {
      return (text, min(maxHeight, fullHeight + 4))
    }
    let chars = Array(text)
    var low = 0
    var high = chars.count
    var best = String(chars.suffix(min(chars.count, 32)))
    while low <= high {
      let mid = (low + high) / 2
      let candidate = "..." + String(chars[mid..<chars.count])
      if measureTextHeight(candidate, maxWidth: maxWidth) <= maxHeight {
        best = candidate
        high = mid - 1
      } else {
        low = mid + 1
      }
    }
    return (best, maxHeight)
  }

  private func reposition(width: CGFloat, height: CGFloat, in screenFrame: NSRect) {
    let x = round(max(screenFrame.minX + 8, min(screenFrame.midX - width / 2, screenFrame.maxX - width - 8)))
    let y = round(max(screenFrame.minY + 8, min(screenFrame.minY + 28, screenFrame.maxY - height - 8)))
    panel.setFrame(NSRect(x: x, y: y, width: width, height: height), display: true)
    panel.contentView?.frame = NSRect(x: 0, y: 0, width: width, height: height)
  }

  func show(state: String, title: String, text: String, level: Double, iconPath: String? = nil) {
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
    let availMaxWidth = max(200.0, screenFrame.width - 48.0)
    let upperWidth = min(maxPanelWidth, availMaxWidth)
    let lowerWidth = min(minPanelWidth, upperWidth)
    let contentLeftX: CGFloat = hasLogo ? 50 : 16
    let horizontalMargins = contentLeftX + 16.0

    let hasText = !trimmedText.isEmpty
    var currentWidth = lowerWidth
    var textHeight: CGFloat = 0
    var displayText = ""

    if hasText {
      let attrs: [NSAttributedString.Key: Any] = [.font: textFont]
      let lines = trimmedText.components(separatedBy: .newlines)
      var widestLine: CGFloat = 0
      for line in lines {
        let w = (line as NSString).size(withAttributes: attrs).width
        if w > widestLine { widestLine = w }
      }
      let desiredWidth = ceil(widestLine) + horizontalMargins + 12.0
      currentWidth = min(upperWidth, max(lowerWidth, desiredWidth))
      let textMaxWidth = max(120.0, currentWidth - horizontalMargins)
      let effectiveMaxTextHeight = min(maxTextHeight, max(44.0, screenFrame.height - basePanelHeight - 64.0))
      (displayText, textHeight) = fitTailTextIfNeeded(
        trimmedText,
        maxWidth: textMaxWidth,
        maxHeight: effectiveMaxTextHeight
      )
    }

    let extraTextHeight = hasText ? max(0.0, textHeight - compactSingleLineTextHeight) : 0.0
    let rawTotalHeight = basePanelHeight + extraTextHeight
    let totalHeight = min(max(basePanelHeight, rawTotalHeight), max(basePanelHeight, screenFrame.height - 56.0))
    let clampedTextHeight = hasText ? min(textHeight, max(compactSingleLineTextHeight, totalHeight - 38.0)) : 0.0
    reposition(width: currentWidth, height: totalHeight, in: screenFrame)

    let topRowY = hasText ? (totalHeight - 28.0) : (totalHeight - 36.0)
    if hasLogo {
      logoView.frame = NSRect(x: 14, y: hasText ? (topRowY - 5.0) : (topRowY - 3.0), width: 28, height: 28)
    }
    let barsWidth = CGFloat(barCount) * 5.5
    let barsStartX: CGFloat = currentWidth - 16 - barsWidth
    dotView.frame = NSRect(x: contentLeftX, y: topRowY + 5, width: 9, height: 9)
    titleLabel.frame = NSRect(
      x: contentLeftX + 15,
      y: topRowY + 1,
      width: max(40.0, barsStartX - (contentLeftX + 15) - 8.0),
      height: 18
    )

    for i in 0..<barCount {
      let bar = barViews[i]
      bar.isHidden = !showBars
      if showBars {
        let sample = barHistory[i]
        let centerDist = abs(Double(i) - Double(barCount - 1) / 2.0) / (Double(barCount - 1) / 2.0)
        let envelope = 1.0 - centerDist * 0.25
        let jitter = sample > 0.01 ? (0.85 + 0.15 * sin(Double(tickCount + i) * 0.9)) : 1.0
        let h = CGFloat(round(4.0 + min(1.0, sample * envelope * jitter) * 20.0))
        let y = topRowY + (20.0 - h) / 2.0
        bar.frame = NSRect(x: barsStartX + CGFloat(i) * 5.5, y: y, width: 3, height: h)
        bar.layer?.opacity = sample > 0.02 ? 1.0 : 0.45
      }
    }

    if hasText {
      textLabel.stringValue = displayText
      textLabel.isHidden = false
      textLabel.frame = NSRect(
        x: contentLeftX,
        y: 8,
        width: max(120.0, currentWidth - horizontalMargins),
        height: clampedTextHeight
      )
    } else {
      textLabel.stringValue = ""
      textLabel.isHidden = true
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
          controller.show(state: state, title: title, text: text, level: level, iconPath: iconPath)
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
case "listen":
  var localeTag: String?
  var deviceUID: String?
  var idx = 1
  while idx < args.count {
    if args[idx] == "--locale", idx + 1 < args.count {
      localeTag = args[idx + 1]
      idx += 2
    } else if args[idx] == "--device", idx + 1 < args.count {
      deviceUID = args[idx + 1]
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
  let code = session.run(localeTag: localeTag, deviceUID: deviceUID)
  exit(code)
default:
  emitJson(["type": "error", "code": "unknown_command", "command": cmd])
  exit(2)
}
