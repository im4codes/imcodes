package com.im.codes;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.KeyguardManager;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattServer;
import android.bluetooth.BluetoothGattServerCallback;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.le.AdvertiseCallback;
import android.bluetooth.le.AdvertiseData;
import android.bluetooth.le.AdvertiseSettings;
import android.bluetooth.le.BluetoothLeAdvertiser;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.ParcelUuid;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.Mac;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Offline BLE GATT peripheral plugin proving the Android phone's live lock state
 * to a paired PC without requiring location permissions.
 *
 * Protocol matches `shared/proximity-unlock-proof.ts`, `crates/imcodes-local-automation`,
 * and iOS `ProximityPresencePlugin.swift` byte-for-byte:
 * - Service UUID:        `8c4b6a10-3e2d-4f81-9a55-1c0de5000001`
 * - Characteristic UUID: `8c4b6a10-3e2d-4f81-9a55-1c0de5000002`
 * - Challenge (25B):     `version(1B=0x01) || nonce(16B) || timestampMsBE(8B)`
 * - Proof (58B):         `version(1B=0x01) || unlocked(1B: 0x00/0x01) || nonce(16B) || timestampMsBE(8B) || hmacSha256(32B)`
 */
@CapacitorPlugin(
    name = "ProximityPresence",
    permissions = {
        @Permission(
            alias = "bluetooth",
            strings = {
                Manifest.permission.BLUETOOTH_CONNECT,
                Manifest.permission.BLUETOOTH_ADVERTISE
            }
        )
    }
)
public class ProximityPresencePlugin extends Plugin {
    public static final UUID SERVICE_UUID = UUID.fromString("8c4b6a10-3e2d-4f81-9a55-1c0de5000001");
    public static final UUID CHAR_UUID = UUID.fromString("8c4b6a10-3e2d-4f81-9a55-1c0de5000002");
    private static final UUID CCCD_UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    static final byte PROOF_VERSION = 0x01;
    static final int NONCE_LEN = 16;
    static final int TIMESTAMP_LEN = 8;
    static final int SECRET_LEN = 32;
    static final int CHALLENGE_LEN = 25;
    static final int PROOF_LEN = 58;
    static final long MAX_SKEW_MS = 30_000L;

    private static final String PREFS_NAME = "imcodes_proximity_presence";
    private static final String KEY_ENABLED = "enabled";
    private static final String KEY_PAIRINGS_ENC = "pairings_enc";
    private static final String KEY_PAIRINGS_IV = "pairings_iv";
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String KEYSTORE_ALIAS = "imcodes_proximity_presence_aes_key";

    private static final class PairingRecord {
        final String pcId;
        final String pcName;
        final String secretBase64Url;
        final long createdAtMs;

        PairingRecord(String pcId, String pcName, String secretBase64Url, long createdAtMs) {
            this.pcId = pcId;
            this.pcName = pcName;
            this.secretBase64Url = secretBase64Url;
            this.createdAtMs = createdAtMs;
        }
    }

    private final Object stateLock = new Object();
    private BluetoothGattServer gattServer;
    private BluetoothGattCharacteristic presenceChar;
    private BluetoothLeAdvertiser advertiser;
    private boolean isAdvertising = false;
    private final Set<BluetoothDevice> subscribedCentrals = Collections.synchronizedSet(new HashSet<>());
    private List<byte[]> pendingProofs = new ArrayList<>();
    private int readCursor = 0;

    private final AdvertiseCallback advertiseCallback = new AdvertiseCallback() {
        @Override
        public void onStartSuccess(AdvertiseSettings settingsInEffect) {
            synchronized (stateLock) {
                isAdvertising = true;
            }
        }

        @Override
        public void onStartFailure(int errorCode) {
            synchronized (stateLock) {
                isAdvertising = false;
            }
        }
    };

    private final BluetoothGattServerCallback gattCallback = new BluetoothGattServerCallback() {
        @Override
        public void onCharacteristicWriteRequest(
            BluetoothDevice device,
            int requestId,
            BluetoothGattCharacteristic characteristic,
            boolean preparedWrite,
            boolean responseNeeded,
            int offset,
            byte[] value
        ) {
            if (!CHAR_UUID.equals(characteristic.getUuid())) {
                sendGattResponse(device, requestId, BluetoothGatt.GATT_FAILURE, offset, null, responseNeeded);
                return;
            }
            if (preparedWrite || offset != 0 || value == null || value.length != CHALLENGE_LEN || value[0] != PROOF_VERSION) {
                sendGattResponse(device, requestId, BluetoothGatt.GATT_INVALID_ATTRIBUTE_LENGTH, offset, null, responseNeeded);
                return;
            }
            byte[] nonce = Arrays.copyOfRange(value, 1, 1 + NONCE_LEN);
            long challengeTs = ByteBuffer.wrap(value, 1 + NONCE_LEN, TIMESTAMP_LEN)
                .order(ByteOrder.BIG_ENDIAN)
                .getLong();
            long nowMs = System.currentTimeMillis();
            if (Math.abs(nowMs - challengeTs) > MAX_SKEW_MS) {
                sendGattResponse(device, requestId, BluetoothGatt.GATT_FAILURE, offset, null, responseNeeded);
                return;
            }

            boolean unlocked = isDeviceUnlocked();
            List<PairingRecord> pairings = loadPairings();
            List<byte[]> proofs = new ArrayList<>(pairings.size());
            for (PairingRecord rec : pairings) {
                byte[] secret = decodeBase64UrlStrict(rec.secretBase64Url);
                if (secret == null || secret.length != SECRET_LEN) {
                    continue;
                }
                byte[] proof = signProof(secret, unlocked, nonce, nowMs);
                if (proof != null) {
                    proofs.add(proof);
                }
            }

            synchronized (stateLock) {
                pendingProofs = proofs;
                readCursor = 0;
            }
            sendGattResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, null, responseNeeded);

            if (!proofs.isEmpty() && presenceChar != null) {
                notifySubscribed(proofs.get(0));
            }
        }

        @Override
        public void onCharacteristicReadRequest(
            BluetoothDevice device,
            int requestId,
            int offset,
            BluetoothGattCharacteristic characteristic
        ) {
            if (!CHAR_UUID.equals(characteristic.getUuid())) {
                sendGattResponse(device, requestId, BluetoothGatt.GATT_FAILURE, offset, null, true);
                return;
            }
            byte[] proof;
            synchronized (stateLock) {
                if (pendingProofs.isEmpty()) {
                    proof = new byte[0];
                } else {
                    proof = pendingProofs.get(readCursor % pendingProofs.size());
                    readCursor = (readCursor + 1) % pendingProofs.size();
                }
            }
            if (offset < 0 || offset > proof.length) {
                sendGattResponse(device, requestId, BluetoothGatt.GATT_INVALID_OFFSET, offset, null, true);
                return;
            }
            byte[] slice = Arrays.copyOfRange(proof, offset, proof.length);
            sendGattResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, slice, true);
        }

        @Override
        public void onDescriptorWriteRequest(
            BluetoothDevice device,
            int requestId,
            BluetoothGattDescriptor descriptor,
            boolean preparedWrite,
            boolean responseNeeded,
            int offset,
            byte[] value
        ) {
            if (CCCD_UUID.equals(descriptor.getUuid())) {
                if (value != null && Arrays.equals(value, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)) {
                    subscribedCentrals.add(device);
                } else {
                    subscribedCentrals.remove(device);
                }
                sendGattResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, null, responseNeeded);
                return;
            }
            sendGattResponse(device, requestId, BluetoothGatt.GATT_FAILURE, offset, null, responseNeeded);
        }

        @Override
        public void onConnectionStateChange(BluetoothDevice device, int status, int newState) {
            if (newState == BluetoothGatt.STATE_DISCONNECTED) {
                subscribedCentrals.remove(device);
            }
        }
    };

    @Override
    public void load() {
        super.load();
        if (isEnabledPref() && !loadPairings().isEmpty() && hasBluetoothPermissions()) {
            startServerAndAdvertising();
        }
    }

    @Override
    protected void handleOnDestroy() {
        stopServerAndAdvertising();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        call.resolve(buildStatusObject());
    }

    @PluginMethod
    public void setEnabled(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", false);
        getPrefs().edit().putBoolean(KEY_ENABLED, enabled).apply();
        if (enabled) {
            if (!hasBluetoothPermissions()) {
                requestPermissionForAlias("bluetooth", call, "onBluetoothPermissionResult");
                return;
            }
            if (!loadPairings().isEmpty()) {
                startServerAndAdvertising();
            }
        } else {
            stopServerAndAdvertising();
        }
        call.resolve(buildStatusObject());
    }

    @PermissionCallback
    private void onBluetoothPermissionResult(PluginCall call) {
        if (hasBluetoothPermissions() && isEnabledPref() && !loadPairings().isEmpty()) {
            startServerAndAdvertising();
        }
        call.resolve(buildStatusObject());
    }

    @PluginMethod
    public void savePairing(PluginCall call) {
        String rawPcId = call.getString("pcId");
        String pcId = rawPcId == null ? "" : rawPcId.trim();
        String rawSecret = call.getString("secretBase64Url");
        String secretB64 = rawSecret == null ? "" : rawSecret.trim();
        byte[] secretBytes = decodeBase64UrlStrict(secretB64);
        if (pcId.isEmpty() || pcId.length() > 128 || secretBytes == null || secretBytes.length != SECRET_LEN) {
            call.reject("invalid_pairing_payload");
            return;
        }
        String rawName = call.getString("pcName");
        String pcName = rawName == null ? "" : rawName.trim();
        if (pcName.isEmpty()) {
            pcName = pcId;
        } else if (pcName.length() > 128) {
            pcName = pcName.substring(0, 128);
        }

        List<PairingRecord> list = loadPairings();
        list.removeIf(item -> item.pcId.equals(pcId));
        list.add(new PairingRecord(pcId, pcName, secretB64, System.currentTimeMillis()));
        if (!savePairingsEncrypted(list)) {
            call.reject("keystore_write_failed");
            return;
        }
        getPrefs().edit().putBoolean(KEY_ENABLED, true).apply();
        if (!hasBluetoothPermissions()) {
            requestPermissionForAlias("bluetooth", call, "onBluetoothPermissionResult");
            return;
        }
        startServerAndAdvertising();
        call.resolve(buildStatusObject());
    }

    @PluginMethod
    public void listPairings(PluginCall call) {
        JSObject out = new JSObject();
        out.put("pairings", toPublicPairingsArray(loadPairings()));
        call.resolve(out);
    }

    @PluginMethod
    public void removePairing(PluginCall call) {
        String rawPcId = call.getString("pcId");
        String pcId = rawPcId == null ? "" : rawPcId.trim();
        if (pcId.isEmpty()) {
            call.reject("invalid_pc_id");
            return;
        }
        List<PairingRecord> list = loadPairings();
        list.removeIf(item -> item.pcId.equals(pcId));
        if (!savePairingsEncrypted(list)) {
            call.reject("keystore_write_failed");
            return;
        }
        if (list.isEmpty()) {
            stopServerAndAdvertising();
        }
        call.resolve(buildStatusObject());
    }

    private JSObject buildStatusObject() {
        BluetoothManager bm = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = bm != null ? bm.getAdapter() : null;
        String btState;
        if (adapter == null) {
            btState = "unsupported";
        } else if (!hasBluetoothPermissions()) {
            btState = "unauthorized";
        } else if (!adapter.isEnabled()) {
            btState = "powered_off";
        } else {
            btState = "powered_on";
        }
        boolean advertising;
        synchronized (stateLock) {
            advertising = isAdvertising;
        }
        JSObject res = new JSObject();
        res.put("supported", adapter != null && getContext().getPackageManager().hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE));
        res.put("platform", "android");
        res.put("enabled", isEnabledPref());
        res.put("advertising", advertising);
        res.put("bluetoothState", btState);
        res.put("pairings", toPublicPairingsArray(loadPairings()));
        return res;
    }

    private JSArray toPublicPairingsArray(List<PairingRecord> pairings) {
        List<PairingRecord> sorted = new ArrayList<>(pairings);
        sorted.sort(Comparator.comparingLong(r -> r.createdAtMs));
        JSArray arr = new JSArray();
        for (PairingRecord r : sorted) {
            JSObject obj = new JSObject();
            obj.put("pcId", r.pcId);
            obj.put("pcName", r.pcName);
            obj.put("createdAtMs", r.createdAtMs);
            arr.put(obj);
        }
        return arr;
    }

    private boolean isDeviceUnlocked() {
        KeyguardManager km = (KeyguardManager) getContext().getSystemService(Context.KEYGUARD_SERVICE);
        // Fail closed if KeyguardManager is unavailable.
        return km != null && !km.isDeviceLocked();
    }

    private boolean hasBluetoothPermissions() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return true;
        }
        Context ctx = getContext();
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
            && ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH_ADVERTISE) == PackageManager.PERMISSION_GRANTED;
    }

    @SuppressLint("MissingPermission")
    private void startServerAndAdvertising() {
        if (!hasBluetoothPermissions()) {
            return;
        }
        BluetoothManager bm = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        if (bm == null) {
            return;
        }
        BluetoothAdapter adapter = bm.getAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            return;
        }
        synchronized (stateLock) {
            if (gattServer == null) {
                BluetoothGattServer server = bm.openGattServer(getContext(), gattCallback);
                if (server == null) {
                    return;
                }
                BluetoothGattCharacteristic ch = new BluetoothGattCharacteristic(
                    CHAR_UUID,
                    BluetoothGattCharacteristic.PROPERTY_WRITE
                        | BluetoothGattCharacteristic.PROPERTY_READ
                        | BluetoothGattCharacteristic.PROPERTY_NOTIFY,
                    BluetoothGattCharacteristic.PERMISSION_WRITE | BluetoothGattCharacteristic.PERMISSION_READ
                );
                BluetoothGattDescriptor cccd = new BluetoothGattDescriptor(
                    CCCD_UUID,
                    BluetoothGattDescriptor.PERMISSION_READ | BluetoothGattDescriptor.PERMISSION_WRITE
                );
                ch.addDescriptor(cccd);
                BluetoothGattService service = new BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY);
                service.addCharacteristic(ch);
                server.addService(service);
                gattServer = server;
                presenceChar = ch;
            }
            if (!isAdvertising) {
                BluetoothLeAdvertiser adv = adapter.getBluetoothLeAdvertiser();
                if (adv == null) {
                    return;
                }
                advertiser = adv;
                AdvertiseSettings settings = new AdvertiseSettings.Builder()
                    .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_POWER)
                    .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
                    .setConnectable(true)
                    .build();
                AdvertiseData data = new AdvertiseData.Builder()
                    .setIncludeDeviceName(false)
                    .addServiceUuid(new ParcelUuid(SERVICE_UUID))
                    .build();
                adv.startAdvertising(settings, data, advertiseCallback);
            }
        }
    }

    @SuppressLint("MissingPermission")
    private void stopServerAndAdvertising() {
        synchronized (stateLock) {
            if (advertiser != null && hasBluetoothPermissions()) {
                try {
                    advertiser.stopAdvertising(advertiseCallback);
                } catch (Exception ignored) {
                    // Best-effort teardown.
                }
            }
            isAdvertising = false;
            if (gattServer != null && hasBluetoothPermissions()) {
                try {
                    gattServer.close();
                } catch (Exception ignored) {
                    // Best-effort teardown.
                }
            }
            gattServer = null;
            presenceChar = null;
            subscribedCentrals.clear();
            pendingProofs = new ArrayList<>();
            readCursor = 0;
        }
    }

    @SuppressLint("MissingPermission")
    private void sendGattResponse(
        BluetoothDevice device,
        int requestId,
        int status,
        int offset,
        byte[] value,
        boolean responseNeeded
    ) {
        if (!responseNeeded || !hasBluetoothPermissions()) {
            return;
        }
        BluetoothGattServer server;
        synchronized (stateLock) {
            server = gattServer;
        }
        if (server != null) {
            server.sendResponse(device, requestId, status, offset, value);
        }
    }

    @SuppressLint("MissingPermission")
    private void notifySubscribed(byte[] proof) {
        if (!hasBluetoothPermissions()) {
            return;
        }
        BluetoothGattServer server;
        BluetoothGattCharacteristic ch;
        synchronized (stateLock) {
            server = gattServer;
            ch = presenceChar;
        }
        if (server == null || ch == null) {
            return;
        }
        for (BluetoothDevice device : new ArrayList<>(subscribedCentrals)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                server.notifyCharacteristicChanged(device, ch, false, proof);
            } else {
                ch.setValue(proof);
                server.notifyCharacteristicChanged(device, ch, false);
            }
        }
    }

    private SharedPreferences getPrefs() {
        return getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private boolean isEnabledPref() {
        return getPrefs().getBoolean(KEY_ENABLED, false);
    }

    private SecretKey getOrCreateKeystoreKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(KEYSTORE_PROVIDER);
        ks.load(null);
        if (ks.containsAlias(KEYSTORE_ALIAS)) {
            KeyStore.SecretKeyEntry entry = (KeyStore.SecretKeyEntry) ks.getEntry(KEYSTORE_ALIAS, null);
            return entry.getSecretKey();
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER);
        // Intentionally do NOT setUserAuthenticationRequired so the plugin can honestly
        // sign `unlocked = 0x00` while the device is locked instead of hanging or failing open.
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
            KEYSTORE_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build();
        kg.init(spec);
        return kg.generateKey();
    }

    private boolean savePairingsEncrypted(List<PairingRecord> list) {
        try {
            JSONArray arr = new JSONArray();
            for (PairingRecord r : list) {
                JSONObject obj = new JSONObject();
                obj.put("pcId", r.pcId);
                obj.put("pcName", r.pcName);
                obj.put("secretBase64Url", r.secretBase64Url);
                obj.put("createdAtMs", r.createdAtMs);
                arr.put(obj);
            }
            byte[] plaintext = arr.toString().getBytes(StandardCharsets.UTF_8);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKeystoreKey());
            byte[] ct = cipher.doFinal(plaintext);
            byte[] iv = cipher.getIV();
            getPrefs().edit()
                .putString(KEY_PAIRINGS_ENC, Base64.encodeToString(ct, Base64.NO_WRAP))
                .putString(KEY_PAIRINGS_IV, Base64.encodeToString(iv, Base64.NO_WRAP))
                .apply();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private List<PairingRecord> loadPairings() {
        String encB64 = getPrefs().getString(KEY_PAIRINGS_ENC, null);
        String ivB64 = getPrefs().getString(KEY_PAIRINGS_IV, null);
        if (encB64 == null || ivB64 == null) {
            return new ArrayList<>();
        }
        try {
            byte[] ct = Base64.decode(encB64, Base64.NO_WRAP);
            byte[] iv = Base64.decode(ivB64, Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKeystoreKey(), new GCMParameterSpec(128, iv));
            String json = new String(cipher.doFinal(ct), StandardCharsets.UTF_8);
            JSONArray arr = new JSONArray(json);
            List<PairingRecord> out = new ArrayList<>();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.getJSONObject(i);
                String pcId = obj.optString("pcId", "");
                String pcName = obj.optString("pcName", pcId);
                String secret = obj.optString("secretBase64Url", "");
                long createdAt = obj.optLong("createdAtMs", 0L);
                if (!pcId.isEmpty() && !secret.isEmpty()) {
                    out.add(new PairingRecord(pcId, pcName, secret, createdAt));
                }
            }
            return out;
        } catch (Exception e) {
            return new ArrayList<>();
        }
    }

    static byte[] decodeBase64UrlStrict(String raw) {
        if (raw == null || raw.isEmpty() || raw.contains("=")) {
            return null;
        }
        if (raw.length() % 4 == 1) {
            return null;
        }
        try {
            byte[] decoded = Base64.decode(raw, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
            String canonical = Base64.encodeToString(decoded, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
            return raw.equals(canonical) ? decoded : null;
        } catch (Exception e) {
            return null;
        }
    }

    static byte[] signProof(byte[] secret, boolean unlocked, byte[] nonce, long timestampMs) {
        if (secret == null || secret.length != SECRET_LEN || nonce == null || nonce.length != NONCE_LEN) {
            return null;
        }
        try {
            ByteBuffer payload = ByteBuffer.allocate(2 + NONCE_LEN + TIMESTAMP_LEN).order(ByteOrder.BIG_ENDIAN);
            payload.put(PROOF_VERSION);
            payload.put(unlocked ? (byte) 0x01 : (byte) 0x00);
            payload.put(nonce);
            payload.putLong(timestampMs);
            byte[] signedBytes = payload.array();

            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret, "HmacSHA256"));
            byte[] tag = mac.doFinal(signedBytes);

            byte[] out = new byte[PROOF_LEN];
            System.arraycopy(signedBytes, 0, out, 0, signedBytes.length);
            System.arraycopy(tag, 0, out, signedBytes.length, tag.length);
            return out;
        } catch (Exception e) {
            return null;
        }
    }
}
