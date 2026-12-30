import AVFoundation
import Capacitor
import UIKit

enum NativeQrScanOutcome {
    case scanned(String)
    case cancelled
    case fallback
    case unavailable

    func toPayload() -> [String: Any] {
        switch self {
        case .scanned(let value):
            return ["status": "scanned", "value": value]
        case .cancelled:
            return ["status": "cancelled"]
        case .fallback:
            return ["status": "fallback"]
        case .unavailable:
            return ["status": "unavailable"]
        }
    }
}

/// Lightweight zero-dependency AVFoundation QR scanner plugin for iOS.
/// Automatically falls back gracefully on unsupported hosts (Mac Catalyst / isiOSAppOnMac / camera-less / front-only devices).
@objc(NativeQrScannerPlugin)
public class NativeQrScannerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeQrScannerPlugin"
    public let jsName = "NativeQrScanner"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isSupported", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
    ]

    private var activeCall: CAPPluginCall?
    private var activeRequestId: String?
    private weak var activeController: NativeQrScannerViewController?
    private var cancelledRequestIds: [String] = []

    deinit {
        let controller = activeController
        activeController = nil
        if let controller {
            DispatchQueue.main.async {
                controller.cancelFromHost()
            }
        }
    }

    private static var isMacDesktopHost: Bool {
        #if targetEnvironment(macCatalyst)
        return true
        #else
        if #available(iOS 14.0, *) {
            return ProcessInfo.processInfo.isiOSAppOnMac
        }
        return false
        #endif
    }

    static func selectBackCameraDevice() -> AVCaptureDevice? {
        if isMacDesktopHost {
            return nil
        }
        #if targetEnvironment(simulator)
        return nil
        #else
        return AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)
            ?? AVCaptureDevice.DiscoverySession(
                deviceTypes: [
                    .builtInWideAngleCamera,
                    .builtInUltraWideCamera,
                    .builtInDualCamera,
                    .builtInTripleCamera,
                    .builtInDualWideCamera,
                ],
                mediaType: .video,
                position: .back
            ).devices.first
        #endif
    }

    private static func canUseHardwareScanner() -> Bool {
        selectBackCameraDevice() != nil
    }

    @objc func isSupported(_ call: CAPPluginCall) {
        call.resolve(["supported": Self.canUseHardwareScanner()])
    }

    @objc func scan(_ call: CAPPluginCall) {
        let rawRequestId = call.getString("requestId")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let requestId = (rawRequestId?.isEmpty == false ? rawRequestId : nil) ?? UUID().uuidString
        let title = call.getString("title") ?? "Scan QR Code"
        let fallbackLabel = call.getString("fallbackLabel") ?? "Photo / Manual"
        let cancelLabel = call.getString("cancelLabel") ?? "Close"
        let torchLabel = call.getString("torchLabel") ?? "Flashlight"
        let hint = call.getString("hint") ?? "Align QR code within the frame"

        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.resolve(NativeQrScanOutcome.unavailable.toPayload())
                return
            }
            if self.consumeCancelledRequestId(requestId) {
                call.resolve(NativeQrScanOutcome.cancelled.toPayload())
                return
            }
            guard self.activeCall == nil, self.activeRequestId == nil, self.activeController == nil else {
                call.reject("qr_scan_in_progress")
                return
            }
            guard Self.canUseHardwareScanner() else {
                call.resolve(NativeQrScanOutcome.unavailable.toPayload())
                return
            }

            self.activeCall = call
            self.activeRequestId = requestId
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized:
                self.presentScanner(
                    requestId: requestId,
                    title: title,
                    fallbackLabel: fallbackLabel,
                    cancelLabel: cancelLabel,
                    torchLabel: torchLabel,
                    hint: hint
                )
            case .notDetermined:
                AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.activeRequestId == requestId else { return }
                        if self.consumeCancelledRequestId(requestId) {
                            self.resolveActiveCall(NativeQrScanOutcome.cancelled.toPayload(), requestId: requestId)
                            return
                        }
                        if granted {
                            self.presentScanner(
                                requestId: requestId,
                                title: title,
                                fallbackLabel: fallbackLabel,
                                cancelLabel: cancelLabel,
                                torchLabel: torchLabel,
                                hint: hint
                            )
                        } else {
                            self.resolveActiveCall(["status": "denied"], requestId: requestId)
                        }
                    }
                }
            case .denied, .restricted:
                self.resolveActiveCall(["status": "denied"], requestId: requestId)
            @unknown default:
                self.resolveActiveCall(NativeQrScanOutcome.unavailable.toPayload(), requestId: requestId)
            }
        }
    }

    @objc func cancel(_ call: CAPPluginCall) {
        let rawRequestId = call.getString("requestId")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let requestId = rawRequestId?.isEmpty == false ? rawRequestId : nil
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.resolve()
                return
            }
            if let requestId {
                self.recordCancelledRequestId(requestId)
                if self.activeRequestId != requestId {
                    call.resolve()
                    return
                }
            }
            self.cancelActiveScanOnMain(expectedRequestId: requestId)
            call.resolve()
        }
    }

    private func recordCancelledRequestId(_ requestId: String) {
        if !cancelledRequestIds.contains(requestId) {
            cancelledRequestIds.append(requestId)
            if cancelledRequestIds.count > 32 {
                cancelledRequestIds.removeFirst(cancelledRequestIds.count - 32)
            }
        }
    }

    private func consumeCancelledRequestId(_ requestId: String) -> Bool {
        if let index = cancelledRequestIds.firstIndex(of: requestId) {
            cancelledRequestIds.remove(at: index)
            return true
        }
        return false
    }

    private func cancelActiveScanOnMain(expectedRequestId: String? = nil) {
        guard let currentRequestId = activeRequestId else { return }
        if let expectedRequestId, currentRequestId != expectedRequestId {
            return
        }
        let controller = activeController
        activeController = nil
        if let controller {
            controller.cancelFromHost()
        }
        resolveActiveCall(NativeQrScanOutcome.cancelled.toPayload(), requestId: currentRequestId)
    }

    private func resolveActiveCall(_ payload: [String: Any], requestId: String) {
        guard activeRequestId == requestId, let call = activeCall else { return }
        activeCall = nil
        activeRequestId = nil
        call.resolve(payload)
    }

    private func presentScanner(
        requestId: String,
        title: String,
        fallbackLabel: String,
        cancelLabel: String,
        torchLabel: String,
        hint: String
    ) {
        guard activeRequestId == requestId else { return }
        if consumeCancelledRequestId(requestId) {
            resolveActiveCall(NativeQrScanOutcome.cancelled.toPayload(), requestId: requestId)
            return
        }
        guard let rootPresenter = bridge?.viewController else {
            resolveActiveCall(NativeQrScanOutcome.unavailable.toPayload(), requestId: requestId)
            return
        }
        var topPresenter = rootPresenter
        while let presented = topPresenter.presentedViewController, !presented.isBeingDismissed {
            topPresenter = presented
        }
        if let dismissing = topPresenter.presentedViewController, dismissing.isBeingDismissed {
            if let coordinator = dismissing.transitionCoordinator {
                coordinator.animate(alongsideTransition: nil) { [weak self] _ in
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.activeRequestId == requestId else { return }
                        self.presentScanner(
                            requestId: requestId,
                            title: title,
                            fallbackLabel: fallbackLabel,
                            cancelLabel: cancelLabel,
                            torchLabel: torchLabel,
                            hint: hint
                        )
                    }
                }
                return
            }
            resolveActiveCall(NativeQrScanOutcome.unavailable.toPayload(), requestId: requestId)
            return
        }

        weak var weakScannerVC: NativeQrScannerViewController?
        let scannerVC = NativeQrScannerViewController(
            titleText: title,
            fallbackLabelText: fallbackLabel,
            cancelLabelText: cancelLabel,
            torchLabelText: torchLabel,
            hintText: hint
        ) { [weak self] outcome in
            DispatchQueue.main.async { [weak self] in
                guard let self, let scannerVC = weakScannerVC else { return }
                guard self.activeRequestId == requestId, self.activeController === scannerVC else {
                    if scannerVC.presentingViewController != nil && !scannerVC.isBeingDismissed {
                        scannerVC.dismiss(animated: false)
                    }
                    return
                }
                self.activeController = nil
                let payload = outcome.toPayload()
                if scannerVC.presentingViewController != nil && !scannerVC.isBeingDismissed {
                    scannerVC.dismiss(animated: true) { [weak self] in
                        self?.resolveActiveCall(payload, requestId: requestId)
                    }
                } else {
                    self.resolveActiveCall(payload, requestId: requestId)
                }
            }
        }
        weakScannerVC = scannerVC
        scannerVC.modalPresentationStyle = .fullScreen
        scannerVC.isModalInPresentation = true
        activeController = scannerVC
        topPresenter.present(scannerVC, animated: true)
    }
}

private final class NativeQrScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let titleText: String
    private let fallbackLabelText: String
    private let cancelLabelText: String
    private let torchLabelText: String
    private let hintText: String
    private let onComplete: (NativeQrScanOutcome) -> Void

    private static let sessionQueue = DispatchQueue(label: "com.im.codes.qr-scanner.session")
    private static let hardwareStateLock = NSLock()
    private static var nextInstanceID: UInt64 = 1
    private static var activeTorchOwnerID: UInt64?

    private let instanceID: UInt64 = NativeQrScannerViewController.allocateInstanceID()
    private let captureSession = AVCaptureSession()
    private let stateLock = NSLock()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var videoDevice: AVCaptureDevice?
    private var rotationCoordinator: Any?
    private var isSessionConfigured = false
    private var hasFinished = false
    private var isClosing = false
    private var isTorchOn = false

    private var backgroundObserver: NSObjectProtocol?
    private var foregroundObserver: NSObjectProtocol?
    private var runtimeErrorObserver: NSObjectProtocol?

    private let maskLayer = CAShapeLayer()
    private let dimmerView = UIView()
    private let reticleView = UIView()
    private let titleLabel = UILabel()
    private let hintLabel = UILabel()
    private let closeButton = UIButton(type: .system)
    private let torchButton = UIButton(type: .system)
    private let fallbackButton = UIButton(type: .system)

    init(
        titleText: String,
        fallbackLabelText: String,
        cancelLabelText: String,
        torchLabelText: String,
        hintText: String,
        onComplete: @escaping (NativeQrScanOutcome) -> Void
    ) {
        self.titleText = titleText
        self.fallbackLabelText = fallbackLabelText
        self.cancelLabelText = cancelLabelText
        self.torchLabelText = torchLabelText
        self.hintText = hintText
        self.onComplete = onComplete
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        let center = NotificationCenter.default
        if let backgroundObserver {
            center.removeObserver(backgroundObserver)
            self.backgroundObserver = nil
        }
        if let foregroundObserver {
            center.removeObserver(foregroundObserver)
            self.foregroundObserver = nil
        }
        if let runtimeErrorObserver {
            center.removeObserver(runtimeErrorObserver)
            self.runtimeErrorObserver = nil
        }
        let teardownState = takeTeardownState(markClosing: true)
        Self.teardownCaptureAndTorch(
            device: teardownState.device,
            ownerID: instanceID,
            turnOffTorch: teardownState.turnOffTorch,
            captureSession: captureSession,
            on: Self.sessionQueue
        )
    }

    private static func allocateInstanceID() -> UInt64 {
        hardwareStateLock.lock()
        defer { hardwareStateLock.unlock() }
        let id = nextInstanceID
        nextInstanceID &+= 1
        return id
    }

    private static func setTorchOwnerID(_ ownerID: UInt64) {
        hardwareStateLock.lock()
        activeTorchOwnerID = ownerID
        hardwareStateLock.unlock()
    }

    private static func isTorchOwnerID(_ ownerID: UInt64) -> Bool {
        hardwareStateLock.lock()
        defer { hardwareStateLock.unlock() }
        return activeTorchOwnerID == ownerID
    }

    private static func clearTorchOwnerIDIfMatches(_ ownerID: UInt64) {
        hardwareStateLock.lock()
        if activeTorchOwnerID == ownerID {
            activeTorchOwnerID = nil
        }
        hardwareStateLock.unlock()
    }

    private func currentVideoDevice() -> AVCaptureDevice? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return videoDevice
    }

    private func setVideoDevice(_ device: AVCaptureDevice?) {
        stateLock.lock()
        videoDevice = device
        stateLock.unlock()
    }

    private func currentTorchOn() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return isTorchOn
    }

    private func isClosingState() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return isClosing
    }

    private func beginTorchUpdate(enabled: Bool) -> (isClosing: Bool, device: AVCaptureDevice?) {
        stateLock.lock()
        defer { stateLock.unlock() }
        if isClosing {
            return (true, nil)
        }
        guard let device = videoDevice, device.hasTorch else {
            isTorchOn = false
            return (false, nil)
        }
        isTorchOn = enabled
        return (false, device)
    }

    private func takeTeardownState(markClosing: Bool) -> (device: AVCaptureDevice?, turnOffTorch: Bool) {
        stateLock.lock()
        if markClosing {
            isClosing = true
        }
        let device = videoDevice
        let turnOffTorch = isTorchOn
        isTorchOn = false
        stateLock.unlock()
        return (device, turnOffTorch)
    }

    private static func setTorchHardware(device: AVCaptureDevice, ownerID: UInt64, enabled: Bool) {
        guard device.hasTorch else { return }
        if enabled {
            guard (try? device.lockForConfiguration()) != nil else { return }
            defer { device.unlockForConfiguration() }
            if device.isTorchModeSupported(.on) {
                do {
                    try device.setTorchModeOn(level: AVCaptureDevice.maxAvailableTorchLevel)
                    setTorchOwnerID(ownerID)
                } catch {
                    // Leave ownership unchanged if hardware rejected enabling torch.
                }
            }
            return
        }
        guard isTorchOwnerID(ownerID) else { return }
        guard (try? device.lockForConfiguration()) != nil else { return }
        defer { device.unlockForConfiguration() }
        if device.isTorchModeSupported(.off) {
            device.torchMode = .off
        }
        clearTorchOwnerIDIfMatches(ownerID)
    }

    private static func teardownCaptureAndTorch(
        device: AVCaptureDevice?,
        ownerID: UInt64,
        turnOffTorch: Bool,
        captureSession: AVCaptureSession,
        on queue: DispatchQueue
    ) {
        queue.async {
            if turnOffTorch, let device {
                setTorchHardware(device: device, ownerID: ownerID, enabled: false)
            }
            if captureSession.isRunning {
                captureSession.stopRunning()
            }
        }
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        .lightContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        setupOverlayUI()
        installObservers()
        configureAndStartCapture()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let bounds = view.bounds
        previewLayer?.frame = bounds
        dimmerView.frame = bounds
        updatePreviewRotationAngle()

        let minSide = min(bounds.width, bounds.height)
        let reticleSize = min(max(minSide * 0.64, 210), 290)
        let reticleFrame = CGRect(
            x: (bounds.width - reticleSize) * 0.5,
            y: (bounds.height - reticleSize) * 0.5 - 16,
            width: reticleSize,
            height: reticleSize
        )
        reticleView.frame = reticleFrame

        let path = UIBezierPath(rect: bounds)
        path.append(UIBezierPath(roundedRect: reticleFrame, cornerRadius: 16))
        maskLayer.frame = bounds
        maskLayer.path = path.cgPath
        maskLayer.fillRule = .evenOdd

        hintLabel.frame = CGRect(
            x: 24,
            y: reticleFrame.maxY + 18,
            width: bounds.width - 48,
            height: 44
        )
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stopSessionAndTorch(markClosing: isBeingDismissed)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed && !hasFinished {
            finish(with: .cancelled)
        }
    }

    func cancelFromHost() {
        guard !hasFinished else {
            if presentingViewController != nil && !isBeingDismissed {
                dismiss(animated: false)
            }
            return
        }
        hasFinished = true
        removeObservers()
        stopSessionAndTorch(markClosing: true)
        if presentingViewController != nil && !isBeingDismissed {
            dismiss(animated: false)
        }
    }

    private func setupOverlayUI() {
        let preview = AVCaptureVideoPreviewLayer(session: captureSession)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        previewLayer = preview

        dimmerView.backgroundColor = UIColor.black.withAlphaComponent(0.45)
        dimmerView.isUserInteractionEnabled = false
        dimmerView.layer.mask = maskLayer
        view.addSubview(dimmerView)

        reticleView.isUserInteractionEnabled = false
        reticleView.backgroundColor = .clear
        reticleView.layer.cornerRadius = 16
        reticleView.layer.borderWidth = 2.5
        reticleView.layer.borderColor = UIColor(red: 56 / 255.0, green: 189 / 255.0, blue: 248 / 255.0, alpha: 0.95).cgColor
        view.addSubview(reticleView)

        titleLabel.text = titleText
        titleLabel.textColor = .white
        titleLabel.font = UIFont.systemFont(ofSize: 17, weight: .semibold)
        titleLabel.textAlignment = .center
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(titleLabel)

        hintLabel.text = hintText
        hintLabel.textColor = UIColor.white.withAlphaComponent(0.88)
        hintLabel.font = UIFont.systemFont(ofSize: 14, weight: .medium)
        hintLabel.textAlignment = .center
        hintLabel.numberOfLines = 2
        view.addSubview(hintLabel)

        configurePillButton(closeButton, title: nil, systemImage: "xmark", accessibilityLabel: cancelLabelText)
        closeButton.addTarget(self, action: #selector(handleCloseTapped), for: .touchUpInside)
        view.addSubview(closeButton)

        configurePillButton(torchButton, title: nil, systemImage: "flashlight.off.fill", accessibilityLabel: torchLabelText)
        torchButton.isHidden = true
        torchButton.addTarget(self, action: #selector(handleTorchTapped), for: .touchUpInside)
        view.addSubview(torchButton)

        fallbackButton.translatesAutoresizingMaskIntoConstraints = false
        var fallbackConfig = UIButton.Configuration.filled()
        fallbackConfig.title = fallbackLabelText
        fallbackConfig.image = UIImage(systemName: "photo.on.rectangle")
        fallbackConfig.imagePadding = 8
        fallbackConfig.cornerStyle = .capsule
        fallbackConfig.baseBackgroundColor = UIColor(white: 0.14, alpha: 0.85)
        fallbackConfig.baseForegroundColor = .white
        fallbackConfig.contentInsets = NSDirectionalEdgeInsets(top: 12, leading: 20, bottom: 12, trailing: 20)
        fallbackButton.configuration = fallbackConfig
        fallbackButton.addTarget(self, action: #selector(handleFallbackTapped), for: .touchUpInside)
        view.addSubview(fallbackButton)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            closeButton.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 16),
            closeButton.topAnchor.constraint(equalTo: guide.topAnchor, constant: 12),
            closeButton.widthAnchor.constraint(equalToConstant: 40),
            closeButton.heightAnchor.constraint(equalToConstant: 40),

            torchButton.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -16),
            torchButton.topAnchor.constraint(equalTo: guide.topAnchor, constant: 12),
            torchButton.widthAnchor.constraint(equalToConstant: 40),
            torchButton.heightAnchor.constraint(equalToConstant: 40),

            titleLabel.centerYAnchor.constraint(equalTo: closeButton.centerYAnchor),
            titleLabel.leadingAnchor.constraint(greaterThanOrEqualTo: closeButton.trailingAnchor, constant: 12),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: torchButton.leadingAnchor, constant: -12),
            titleLabel.centerXAnchor.constraint(equalTo: view.centerXAnchor),

            fallbackButton.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            fallbackButton.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -24),
        ])
    }

    private func configurePillButton(_ button: UIButton, title: String?, systemImage: String, accessibilityLabel: String) {
        button.translatesAutoresizingMaskIntoConstraints = false
        button.accessibilityLabel = accessibilityLabel
        var config = UIButton.Configuration.filled()
        config.title = title
        config.image = UIImage(systemName: systemImage)
        config.cornerStyle = .capsule
        config.baseBackgroundColor = UIColor(white: 0.14, alpha: 0.8)
        config.baseForegroundColor = .white
        button.configuration = config
    }

    private func installObservers() {
        let center = NotificationCenter.default
        backgroundObserver = center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.stopSessionAndTorch(markClosing: false)
        }
        foregroundObserver = center.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self, !self.hasFinished, !self.isClosingState(), self.view.window != nil else { return }
            Self.sessionQueue.async { [weak self] in
                guard let self, !self.isClosingState(), self.isSessionConfigured, !self.captureSession.isRunning else { return }
                self.captureSession.startRunning()
            }
        }
        runtimeErrorObserver = center.addObserver(
            forName: .AVCaptureSessionRuntimeError,
            object: captureSession,
            queue: .main
        ) { [weak self] _ in
            guard let self, !self.hasFinished else { return }
            self.finish(with: .unavailable)
        }
    }

    private func removeObservers() {
        let center = NotificationCenter.default
        if let backgroundObserver {
            center.removeObserver(backgroundObserver)
            self.backgroundObserver = nil
        }
        if let foregroundObserver {
            center.removeObserver(foregroundObserver)
            self.foregroundObserver = nil
        }
        if let runtimeErrorObserver {
            center.removeObserver(runtimeErrorObserver)
            self.runtimeErrorObserver = nil
        }
    }

    private func configureAndStartCapture() {
        Self.sessionQueue.async { [weak self] in
            guard let self, !self.isClosingState() else { return }
            let configured = self.configureSessionOnQueue()
            guard configured else {
                DispatchQueue.main.async { [weak self] in
                    self?.finish(with: .unavailable)
                }
                return
            }
            guard !self.isClosingState() else {
                if self.captureSession.isRunning {
                    self.captureSession.stopRunning()
                }
                return
            }
            self.isSessionConfigured = true
            self.captureSession.startRunning()
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if let device = self.currentVideoDevice(), let preview = self.previewLayer {
                    if #available(iOS 17.0, *) {
                        self.rotationCoordinator = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: preview)
                    }
                    self.updatePreviewRotationAngle()
                    self.torchButton.isHidden = !device.hasTorch
                }
            }
        }
    }

    private func configureSessionOnQueue() -> Bool {
        captureSession.beginConfiguration()
        defer { captureSession.commitConfiguration() }

        if captureSession.canSetSessionPreset(.hd1280x720) {
            captureSession.sessionPreset = .hd1280x720
        } else if captureSession.canSetSessionPreset(.high) {
            captureSession.sessionPreset = .high
        }

        guard let device = NativeQrScannerPlugin.selectBackCameraDevice() else {
            return false
        }
        setVideoDevice(device)

        if (try? device.lockForConfiguration()) != nil {
            if device.isFocusModeSupported(.continuousAutoFocus) {
                device.focusMode = .continuousAutoFocus
            }
            if device.isAutoFocusRangeRestrictionSupported {
                device.autoFocusRangeRestriction = .near
            }
            if device.isExposureModeSupported(.continuousAutoExposure) {
                device.exposureMode = .continuousAutoExposure
            }
            device.unlockForConfiguration()
        }

        guard let input = try? AVCaptureDeviceInput(device: device),
              captureSession.canAddInput(input) else {
            return false
        }
        captureSession.addInput(input)

        let metadataOutput = AVCaptureMetadataOutput()
        guard captureSession.canAddOutput(metadataOutput) else {
            return false
        }
        captureSession.addOutput(metadataOutput)
        metadataOutput.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
        guard metadataOutput.availableMetadataObjectTypes.contains(.qr) else {
            return false
        }
        metadataOutput.metadataObjectTypes = [.qr]
        return true
    }

    private func updatePreviewRotationAngle() {
        guard let connection = previewLayer?.connection else { return }
        if #available(iOS 17.0, *),
           let coordinator = rotationCoordinator as? AVCaptureDevice.RotationCoordinator {
            let angle = coordinator.videoRotationAngleForHorizonLevelPreview
            if connection.isVideoRotationAngleSupported(angle) {
                connection.videoRotationAngle = angle
            }
        }
    }

    private func updateTorchButtonImage(enabled: Bool) {
        guard Thread.isMainThread else { return }
        var config = torchButton.configuration
        config?.image = UIImage(systemName: enabled ? "flashlight.on.fill" : "flashlight.off.fill")
        torchButton.configuration = config
    }

    private func stopSessionAndTorch(markClosing: Bool) {
        let teardownState = takeTeardownState(markClosing: markClosing)
        updateTorchButtonImage(enabled: false)
        Self.teardownCaptureAndTorch(
            device: teardownState.device,
            ownerID: instanceID,
            turnOffTorch: teardownState.turnOffTorch,
            captureSession: captureSession,
            on: Self.sessionQueue
        )
    }

    private func setTorch(enabled: Bool) {
        let update = beginTorchUpdate(enabled: enabled)
        if update.isClosing {
            return
        }
        guard let device = update.device else {
            updateTorchButtonImage(enabled: false)
            return
        }
        let ownerID = instanceID
        Self.sessionQueue.async {
            Self.setTorchHardware(device: device, ownerID: ownerID, enabled: enabled)
        }
        updateTorchButtonImage(enabled: enabled)
    }

    private func finish(with outcome: NativeQrScanOutcome) {
        guard !hasFinished else { return }
        hasFinished = true
        removeObservers()
        stopSessionAndTorch(markClosing: true)
        onComplete(outcome)
    }

    @objc private func handleCloseTapped() {
        finish(with: .cancelled)
    }

    @objc private func handleFallbackTapped() {
        finish(with: .fallback)
    }

    @objc private func handleTorchTapped() {
        setTorch(enabled: !currentTorchOn())
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !hasFinished else { return }
        for object in metadataObjects {
            guard let readable = object as? AVMetadataMachineReadableCodeObject,
                  readable.type == .qr,
                  let raw = readable.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty else {
                continue
            }
            let feedback = UINotificationFeedbackGenerator()
            feedback.notificationOccurred(.success)
            finish(with: .scanned(raw))
            return
        }
    }
}
