import Capacitor
import CoreBluetooth
import CryptoKit
import Foundation
import Security
import UIKit

/// Offline BLE GATT peripheral plugin proving the iPhone's live lock state to a paired PC.
///
/// Protocol matches `shared/proximity-unlock-proof.ts` and `crates/imcodes-local-automation`:
/// - Service UUID:        `8C4B6A10-3E2D-4F81-9A55-1C0DE5000001`
/// - Characteristic UUID: `8C4B6A10-3E2D-4F81-9A55-1C0DE5000002`
/// - Challenge (25B):     `version(1B=0x01) || nonce(16B) || timestampMsBE(8B)`
/// - Proof (58B):         `version(1B=0x01) || unlocked(1B: 0x00/0x01) || nonce(16B) || timestampMsBE(8B) || hmacSha256(32B)`
///
/// Pairings are stored in the iOS Keychain with
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` so the plugin remains able
/// to honestly sign `unlocked=0` while locked in the background after first unlock,
/// while `UIApplication.shared.isProtectedDataAvailable` reports live lock state.
@objc(ProximityPresencePlugin)
public class ProximityPresencePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ProximityPresencePlugin"
    public let jsName = "ProximityPresence"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setEnabled", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "savePairing", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listPairings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removePairing", returnType: CAPPluginReturnPromise),
    ]

    public override func load() {
        super.load()
        ProximityPresenceManager.shared.bootstrapIfNeeded()
    }

    @objc func getStatus(_ call: CAPPluginCall) {
        call.resolve(ProximityPresenceManager.shared.statusDictionary())
    }

    @objc func setEnabled(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled") ?? false
        ProximityPresenceManager.shared.setEnabled(enabled)
        call.resolve(ProximityPresenceManager.shared.statusDictionary())
    }

    @objc func savePairing(_ call: CAPPluginCall) {
        guard let pcId = call.getString("pcId")?.trimmingCharacters(in: .whitespacesAndNewlines),
              !pcId.isEmpty,
              pcId.count <= 128,
              let secretB64Url = call.getString("secretBase64Url")?.trimmingCharacters(in: .whitespacesAndNewlines),
              let secretData = ProximityPresenceCrypto.decodeBase64Url(secretB64Url),
              secretData.count == ProximityPresenceCrypto.secretLength else {
            call.reject("invalid_pairing_payload")
            return
        }
        let rawName = (call.getString("pcName") ?? pcId).trimmingCharacters(in: .whitespacesAndNewlines)
        let pcName = String((rawName.isEmpty ? pcId : rawName).prefix(128))
        let record = ProximityPairingRecord(
            pcId: pcId,
            pcName: pcName,
            secretBase64Url: secretB64Url,
            createdAtMs: Int64(Date().timeIntervalSince1970 * 1000)
        )
        if !ProximityPresenceManager.shared.savePairing(record) {
            call.reject("keychain_write_failed")
            return
        }
        call.resolve(ProximityPresenceManager.shared.statusDictionary())
    }

    @objc func listPairings(_ call: CAPPluginCall) {
        let items = ProximityPresenceManager.shared.publicPairingList()
        call.resolve(["pairings": items])
    }

    @objc func removePairing(_ call: CAPPluginCall) {
        guard let pcId = call.getString("pcId")?.trimmingCharacters(in: .whitespacesAndNewlines),
              !pcId.isEmpty else {
            call.reject("invalid_pc_id")
            return
        }
        ProximityPresenceManager.shared.removePairing(pcId: pcId)
        call.resolve(ProximityPresenceManager.shared.statusDictionary())
    }
}

struct ProximityPairingRecord: Codable {
    let pcId: String
    let pcName: String
    let secretBase64Url: String
    let createdAtMs: Int64
}

enum ProximityPresenceCrypto {
    static let proofVersion: UInt8 = 0x01
    static let nonceLength = 16
    static let timestampLength = 8
    static let hmacLength = 32
    static let secretLength = 32
    static let challengeLength = 25
    static let proofLength = 58
    static let maxSkewMs: Int64 = 30_000

    static func decodeBase64Url(_ raw: String) -> Data? {
        guard !raw.isEmpty, !raw.contains("=") else { return nil }
        let mod = raw.count % 4
        if mod == 1 { return nil }
        var padded = raw
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        if mod > 0 {
            padded += String(repeating: "=", count: 4 - mod)
        }
        guard let data = Data(base64Encoded: padded) else { return nil }
        let canonical = data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return canonical == raw ? data : nil
    }

    static func parseChallenge(_ data: Data) -> (nonce: Data, timestampMs: UInt64)? {
        guard data.count == challengeLength else { return nil }
        let bytes = [UInt8](data)
        guard bytes[0] == proofVersion else { return nil }
        let nonce = Data(bytes[1..<(1 + nonceLength)])
        var ts: UInt64 = 0
        for i in (1 + nonceLength)..<challengeLength {
            ts = (ts << 8) | UInt64(bytes[i])
        }
        return (nonce, ts)
    }

    static func buildSignedPayload(unlocked: Bool, nonce: Data, timestampMs: UInt64) -> Data {
        var payload = Data(capacity: 2 + nonceLength + timestampLength)
        payload.append(proofVersion)
        payload.append(unlocked ? 0x01 : 0x00)
        payload.append(nonce)
        var be = timestampMs.bigEndian
        withUnsafeBytes(of: &be) { payload.append(contentsOf: $0) }
        return payload
    }

    static func signProof(secret: Data, unlocked: Bool, nonce: Data, timestampMs: UInt64) -> Data? {
        guard secret.count == secretLength, nonce.count == nonceLength else { return nil }
        let payload = buildSignedPayload(unlocked: unlocked, nonce: nonce, timestampMs: timestampMs)
        let key = SymmetricKey(data: secret)
        let tag = HMAC<SHA256>.authenticationCode(for: payload, using: key)
        var out = Data(capacity: proofLength)
        out.append(payload)
        out.append(contentsOf: tag)
        return out.count == proofLength ? out : nil
    }
}

final class ProximityPresenceManager: NSObject, CBPeripheralManagerDelegate {
    static let shared = ProximityPresenceManager()

    static let serviceUUID = CBUUID(string: "8C4B6A10-3E2D-4F81-9A55-1C0DE5000001")
    static let characteristicUUID = CBUUID(string: "8C4B6A10-3E2D-4F81-9A55-1C0DE5000002")
    private static let restoreIdentifier = "com.im.codes.proximity-presence.peripheral"
    private static let keychainService = "com.im.codes.proximity-presence"
    private static let enabledKey = "com.im.codes.proximity-presence.enabled"

    private let lock = NSLock()
    private var peripheralManager: CBPeripheralManager?
    private var characteristic: CBMutableCharacteristic?
    private var serviceAdded = false
    private var cachedUnlocked: Bool = true
    private var pendingProofs: [Data] = []
    private var readCursor: Int = 0
    private var bootstrapped = false

    private override init() {
        super.init()
        let center = NotificationCenter.default
        center.addObserver(
            self,
            selector: #selector(handleProtectedDataUnavailable),
            name: UIApplication.protectedDataWillBecomeUnavailableNotification,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(handleProtectedDataAvailable),
            name: UIApplication.protectedDataDidBecomeAvailableNotification,
            object: nil
        )
        cachedUnlocked = readLiveUnlockedState()
    }

    @objc private func handleProtectedDataUnavailable() {
        lock.lock()
        cachedUnlocked = false
        lock.unlock()
    }

    @objc private func handleProtectedDataAvailable() {
        lock.lock()
        cachedUnlocked = true
        lock.unlock()
    }

    private func readLiveUnlockedState() -> Bool {
        if Thread.isMainThread {
            return UIApplication.shared.isProtectedDataAvailable
        }
        var value = false
        DispatchQueue.main.sync {
            value = UIApplication.shared.isProtectedDataAvailable
        }
        return value
    }

    func bootstrapIfNeeded() {
        lock.lock()
        let shouldStart = !bootstrapped && isEnabledInternal() && !loadAllPairings().isEmpty
        if !bootstrapped {
            bootstrapped = true
        }
        lock.unlock()
        if shouldStart {
            startPeripheralIfNeeded()
        }
    }

    private func isEnabledInternal() -> Bool {
        UserDefaults.standard.bool(forKey: Self.enabledKey)
    }

    func setEnabled(_ enabled: Bool) {
        UserDefaults.standard.set(enabled, forKey: Self.enabledKey)
        if enabled && !loadAllPairings().isEmpty {
            startPeripheralIfNeeded()
        } else {
            stopAdvertising()
        }
    }

    func statusDictionary() -> [String: Any] {
        let enabled = isEnabledInternal()
        let pairings = publicPairingList()
        let advertising = peripheralManager?.isAdvertising ?? false
        let btState: String
        switch peripheralManager?.state {
        case .poweredOn: btState = "powered_on"
        case .poweredOff: btState = "powered_off"
        case .unauthorized: btState = "unauthorized"
        case .unsupported: btState = "unsupported"
        case .resetting: btState = "resetting"
        default: btState = "unknown"
        }
        return [
            "supported": true,
            "platform": "ios",
            "enabled": enabled,
            "advertising": advertising,
            "bluetoothState": btState,
            "pairings": pairings,
        ]
    }

    func publicPairingList() -> [[String: Any]] {
        loadAllPairings()
            .sorted { $0.createdAtMs < $1.createdAtMs }
            .map { rec in
                [
                    "pcId": rec.pcId,
                    "pcName": rec.pcName,
                    "createdAtMs": rec.createdAtMs,
                ]
            }
    }

    func savePairing(_ record: ProximityPairingRecord) -> Bool {
        guard let encoded = try? JSONEncoder().encode(record) else { return false }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keychainService,
            kSecAttrAccount as String: record.pcId,
        ]
        SecItemDelete(query as CFDictionary)
        var attrs = query
        attrs[kSecValueData as String] = encoded
        attrs[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(attrs as CFDictionary, nil)
        guard status == errSecSuccess else { return false }
        UserDefaults.standard.set(true, forKey: Self.enabledKey)
        startPeripheralIfNeeded()
        return true
    }

    func removePairing(pcId: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keychainService,
            kSecAttrAccount as String: pcId,
        ]
        SecItemDelete(query as CFDictionary)
        if loadAllPairings().isEmpty {
            stopAdvertising()
        }
    }

    private func loadAllPairings() -> [ProximityPairingRecord] {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keychainService,
            kSecMatchLimit as String: kSecMatchLimitAll,
            kSecReturnData as String: true,
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let items = result as? [Data] else { return [] }
        let decoder = JSONDecoder()
        return items.compactMap { try? decoder.decode(ProximityPairingRecord.self, from: $0) }
    }

    private func startPeripheralIfNeeded() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if self.peripheralManager == nil {
                self.peripheralManager = CBPeripheralManager(
                    delegate: self,
                    queue: nil,
                    options: [CBPeripheralManagerOptionRestoreIdentifierKey: Self.restoreIdentifier]
                )
            } else if self.peripheralManager?.state == .poweredOn {
                self.ensureServiceAndAdvertise()
            }
        }
    }

    private func stopAdvertising() {
        DispatchQueue.main.async { [weak self] in
            self?.peripheralManager?.stopAdvertising()
            self?.lock.lock()
            self?.pendingProofs = []
            self?.readCursor = 0
            self?.lock.unlock()
        }
    }

    private func ensureServiceAndAdvertise() {
        guard let pm = peripheralManager, pm.state == .poweredOn else { return }
        guard isEnabledInternal(), !loadAllPairings().isEmpty else {
            pm.stopAdvertising()
            return
        }
        if !serviceAdded {
            let char = CBMutableCharacteristic(
                type: Self.characteristicUUID,
                properties: [.write, .read, .notify],
                value: nil,
                permissions: [.writeable, .readable]
            )
            let service = CBMutableService(type: Self.serviceUUID, primary: true)
            service.characteristics = [char]
            self.characteristic = char
            self.serviceAdded = true
            pm.add(service)
        }
        if !pm.isAdvertising {
            pm.startAdvertising([
                CBAdvertisementDataServiceUUIDsKey: [Self.serviceUUID],
            ])
        }
    }

    // MARK: - CBPeripheralManagerDelegate

    func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
        if peripheral.state == .poweredOn {
            ensureServiceAndAdvertise()
        }
    }

    func peripheralManager(
        _ peripheral: CBPeripheralManager,
        willRestoreState dict: [String: Any]
    ) {
        if let services = dict[CBPeripheralManagerRestoredStateServicesKey] as? [CBMutableService] {
            for svc in services where svc.uuid == Self.serviceUUID {
                self.serviceAdded = true
                self.characteristic = svc.characteristics?.first { $0.uuid == Self.characteristicUUID } as? CBMutableCharacteristic
            }
        }
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didAdd service: CBService, error: Error?) {
        if error != nil {
            serviceAdded = false
            return
        }
        if isEnabledInternal(), !loadAllPairings().isEmpty, !peripheral.isAdvertising {
            peripheral.startAdvertising([
                CBAdvertisementDataServiceUUIDsKey: [Self.serviceUUID],
            ])
        }
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
        guard let first = requests.first else { return }
        guard first.characteristic.uuid == Self.characteristicUUID,
              let value = first.value,
              let challenge = ProximityPresenceCrypto.parseChallenge(value) else {
            peripheral.respond(to: first, withResult: .invalidAttributeValueLength)
            return
        }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let challengeMs = Int64(clamping: challenge.timestampMs)
        if abs(nowMs - challengeMs) > ProximityPresenceCrypto.maxSkewMs {
            peripheral.respond(to: first, withResult: .unlikelyError)
            return
        }

        let unlocked = readLiveUnlockedState()
        let pairings = loadAllPairings()
        var proofs: [Data] = []
        proofs.reserveCapacity(pairings.count)
        for rec in pairings {
            guard let secret = ProximityPresenceCrypto.decodeBase64Url(rec.secretBase64Url),
                  let proof = ProximityPresenceCrypto.signProof(
                    secret: secret,
                    unlocked: unlocked,
                    nonce: challenge.nonce,
                    timestampMs: UInt64(max(0, nowMs))
                  ) else {
                continue
            }
            proofs.append(proof)
        }

        lock.lock()
        cachedUnlocked = unlocked
        pendingProofs = proofs
        readCursor = 0
        lock.unlock()

        for req in requests {
            peripheral.respond(to: req, withResult: .success)
        }

        if let char = characteristic, let firstProof = proofs.first {
            peripheral.updateValue(firstProof, for: char, onSubscribedCentrals: nil)
        }
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveRead request: CBATTRequest) {
        guard request.characteristic.uuid == Self.characteristicUUID else {
            peripheral.respond(to: request, withResult: .attributeNotFound)
            return
        }

        lock.lock()
        let proofs = pendingProofs
        let idx = readCursor
        if !proofs.isEmpty {
            readCursor = (readCursor + 1) % proofs.count
        }
        lock.unlock()

        guard !proofs.isEmpty else {
            request.value = Data()
            peripheral.respond(to: request, withResult: .success)
            return
        }
        let proof = proofs[idx % proofs.count]
        guard request.offset <= proof.count else {
            peripheral.respond(to: request, withResult: .invalidOffset)
            return
        }
        request.value = proof.subdata(in: request.offset..<proof.count)
        peripheral.respond(to: request, withResult: .success)
    }
}
