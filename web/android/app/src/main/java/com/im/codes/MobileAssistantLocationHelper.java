package com.im.codes;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.pm.PackageManager;
import android.location.Address;
import android.location.Geocoder;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Pure AOSP {@link LocationManager} helper (zero Play Services / GMS imports).
 */
public final class MobileAssistantLocationHelper {
    private static final String TAG = "MobileAssistantLoc";
    private static final long BG_MIN_TIME_MS = 15L * 60L * 1000L;
    private static final float BG_MIN_DISTANCE_M = 250f;
    private static final long GEOCODE_TIMEOUT_MS = 2_500L;
    private static final int MAX_LOCATION_TEXT_CHARS = 300;
    private static final ExecutorService GEOCODE_EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "imcodes-pa-geocode");
        t.setDaemon(true);
        return t;
    });
    private static final ExecutorService UPLOAD_EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "imcodes-pa-loc");
        t.setDaemon(true);
        return t;
    });

    private static volatile boolean bgListening = false;
    @Nullable private static LocationListener bgListener = null;

    private MobileAssistantLocationHelper() {}

    public static boolean hasForegroundLocationPermission(Context context) {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED
                || ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    public static boolean hasBackgroundLocationPermission(Context context) {
        if (!hasForegroundLocationPermission(context)) return false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return true;
        return ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    public static JSONObject getCurrentLocation(Context context, MobileAssistantStore store, long timeoutMs) {
        return getCurrentLocation(context, store, timeoutMs, store.getActiveScope(), store.currentAccountGeneration());
    }

    public static JSONObject getCurrentLocation(
            Context context,
            MobileAssistantStore store,
            long timeoutMs,
            @Nullable String expectedScope,
            long expectedGen) {
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed before reading location."
            );
        }
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_LOCATION, expectedScope, expectedGen)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_CAPABILITY_DISABLED,
                    "Location capability is turned off."
            );
        }
        if (!hasForegroundLocationPermission(context)) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_PERMISSION_DENIED,
                    "Location permission not granted."
            );
        }
        LocationManager lm = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) {
            return MobileAssistantStore.errorResult(
                    MobileAssistantStore.ERROR_EXECUTION_FAILED,
                    "LocationManager unavailable."
            );
        }

        Location fresh = requestSingleFix(lm, context, Math.max(1_500L, Math.min(10_000L, timeoutMs)));
        if (!store.isAccountMatching(expectedScope, expectedGen)) {
            return MobileAssistantStore.skipReportErrorResult(
                    MobileAssistantStore.ERROR_ACCOUNT_MISMATCH,
                    "Account changed while acquiring location."
            );
        }
        if (fresh == null) {
            fresh = findBestLastKnown(lm);
        }
        if (fresh != null) {
            JSONObject snapshot = toWireSnapshot(fresh);
            enrichWithReverseGeocode(context, snapshot, fresh.getLatitude(), fresh.getLongitude());
            if (store.isAccountMatching(expectedScope, expectedGen)
                    && store.isCapabilityEnabled(MobileAssistantStore.CAP_LOCATION, expectedScope, expectedGen)
                    && hasForegroundLocationPermission(context)) {
                JSONObject merged = store.saveAndMergeCachedLocation(snapshot, expectedScope, expectedGen);
                if (merged != null) {
                    return MobileAssistantStore.okResult(merged);
                }
            }
            return MobileAssistantStore.okResult(snapshot);
        }

        JSONObject cached = store.loadCachedLocation(expectedScope);
        if (cached != null) {
            return MobileAssistantStore.okResult(cached);
        }
        return MobileAssistantStore.errorResult(
                MobileAssistantStore.ERROR_DEVICE_TIMEOUT,
                "Unable to acquire location fix."
        );
    }

    @SuppressLint("MissingPermission")
    @Nullable
    private static Location requestSingleFix(LocationManager lm, Context context, long timeoutMs) {
        String provider = chooseBestProvider(lm);
        if (provider == null) return null;

        AtomicReference<Location> result = new AtomicReference<>();
        CountDownLatch latch = new CountDownLatch(1);
        CancellationSignal cancelSignal = new CancellationSignal();

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                lm.getCurrentLocation(
                        provider,
                        cancelSignal,
                        ContextCompat.getMainExecutor(context),
                        location -> {
                            result.set(location);
                            latch.countDown();
                        }
                );
            } else {
                Handler main = new Handler(Looper.getMainLooper());
                main.post(() -> {
                    try {
                        lm.requestSingleUpdate(provider, new LocationListener() {
                            @Override
                            public void onLocationChanged(@NonNull Location location) {
                                result.set(location);
                                latch.countDown();
                            }

                            @Override public void onStatusChanged(String p, int s, Bundle e) {}
                            @Override public void onProviderEnabled(@NonNull String p) {}
                            @Override public void onProviderDisabled(@NonNull String p) { latch.countDown(); }
                        }, Looper.getMainLooper());
                    } catch (Throwable t) {
                        latch.countDown();
                    }
                });
            }
            latch.await(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (Throwable t) {
            Log.w(TAG, "Single location fix failed", t);
        } finally {
            cancelSignal.cancel();
        }
        return result.get();
    }

    @SuppressLint("MissingPermission")
    @Nullable
    private static Location findBestLastKnown(LocationManager lm) {
        List<String> providers;
        try {
            providers = lm.getProviders(true);
        } catch (Throwable t) {
            return null;
        }
        Location best = null;
        for (String provider : providers) {
            try {
                Location candidate = lm.getLastKnownLocation(provider);
                if (candidate == null) continue;
                if (best == null || candidate.getTime() > best.getTime()) {
                    best = candidate;
                }
            } catch (Throwable ignored) {
            }
        }
        return best;
    }

    @Nullable
    private static String chooseBestProvider(LocationManager lm) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                    && lm.isProviderEnabled(LocationManager.FUSED_PROVIDER)) {
                return LocationManager.FUSED_PROVIDER;
            }
            if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                return LocationManager.NETWORK_PROVIDER;
            }
            if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                return LocationManager.GPS_PROVIDER;
            }
            if (lm.isProviderEnabled(LocationManager.PASSIVE_PROVIDER)) {
                return LocationManager.PASSIVE_PROVIDER;
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    public static JSONObject toWireSnapshot(Location loc) {
        JSONObject out = new JSONObject();
        try {
            out.put("latitude", loc.getLatitude());
            out.put("longitude", loc.getLongitude());
            out.put("timestampMs", loc.getTime() > 0L ? loc.getTime() : System.currentTimeMillis());
            if (loc.hasAccuracy() && loc.getAccuracy() >= 0f) {
                out.put("accuracyMeters", (double) loc.getAccuracy());
            }
            if (loc.hasAltitude()) {
                out.put("altitudeMeters", loc.getAltitude());
            }
            if (loc.hasSpeed() && loc.getSpeed() >= 0f) {
                out.put("speedMps", (double) loc.getSpeed());
            }
            if (loc.hasBearing() && loc.getBearing() >= 0f && loc.getBearing() <= 360f) {
                out.put("headingDegrees", (double) loc.getBearing());
            }
            out.put("source", "android-locationmanager");
        } catch (JSONException ignored) {
        }
        return out;
    }

    private static void enrichWithReverseGeocode(Context context, JSONObject snapshot, double latitude, double longitude) {
        try {
            if (!Geocoder.isPresent()) return;
            Geocoder geocoder = new Geocoder(context.getApplicationContext(), Locale.getDefault());
            Address address = resolveAddressBounded(geocoder, latitude, longitude);
            if (address == null) return;
            String locality = trimToMax(firstNonEmpty(address.getLocality(), address.getAdminArea()));
            String fullAddress = formatFullAddress(address);
            if (locality != null) snapshot.put("locality", locality);
            if (fullAddress != null) snapshot.put("address", fullAddress);
        } catch (Throwable t) {
            Log.d(TAG, "Reverse geocode skipped", t);
        }
    }

    @Nullable
    private static Address resolveAddressBounded(Geocoder geocoder, double latitude, double longitude) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            AtomicReference<Address> ref = new AtomicReference<>();
            CountDownLatch latch = new CountDownLatch(1);
            try {
                geocoder.getFromLocation(latitude, longitude, 1, new Geocoder.GeocodeListener() {
                    @Override
                    public void onGeocode(@NonNull List<Address> addresses) {
                        if (!addresses.isEmpty()) ref.set(addresses.get(0));
                        latch.countDown();
                    }

                    @Override
                    public void onError(@Nullable String errorMessage) {
                        latch.countDown();
                    }
                });
                latch.await(GEOCODE_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            } catch (Throwable ignored) {
            }
            return ref.get();
        }
        Future<Address> future = GEOCODE_EXECUTOR.submit(() -> {
            List<Address> addresses = geocoder.getFromLocation(latitude, longitude, 1);
            return (addresses != null && !addresses.isEmpty()) ? addresses.get(0) : null;
        });
        try {
            return future.get(GEOCODE_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (Throwable ignored) {
            future.cancel(true);
            return null;
        }
    }

    @Nullable
    private static String formatFullAddress(Address address) {
        String line = trimToMax(address.getAddressLine(0));
        if (line != null) return line;
        List<String> parts = new ArrayList<>();
        appendUniquePart(parts, address.getAdminArea());
        appendUniquePart(parts, address.getLocality());
        appendUniquePart(parts, address.getSubLocality());
        appendUniquePart(parts, address.getThoroughfare());
        appendUniquePart(parts, address.getSubThoroughfare());
        appendUniquePart(parts, address.getFeatureName());
        if (parts.isEmpty()) return null;
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < parts.size(); i++) {
            if (i > 0) sb.append(", ");
            sb.append(parts.get(i));
        }
        return trimToMax(sb.toString());
    }

    private static void appendUniquePart(List<String> parts, @Nullable String raw) {
        if (raw == null) return;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return;
        for (String existing : parts) {
            if (existing.equalsIgnoreCase(trimmed)) return;
        }
        parts.add(trimmed);
    }

    @Nullable
    private static String firstNonEmpty(@Nullable String first, @Nullable String second) {
        if (first != null && !first.trim().isEmpty()) return first.trim();
        if (second != null && !second.trim().isEmpty()) return second.trim();
        return null;
    }

    @Nullable
    private static String trimToMax(@Nullable String value) {
        if (value == null) return null;
        String trimmed = value.trim();
        if (trimmed.isEmpty()) return null;
        return trimmed.length() > MAX_LOCATION_TEXT_CHARS
                ? trimmed.substring(0, MAX_LOCATION_TEXT_CHARS)
                : trimmed;
    }

    @SuppressLint("MissingPermission")
    public static synchronized void syncBackgroundMonitoring(Context context, MobileAssistantStore store) {
        LocationManager lm = (LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) return;

        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        boolean shouldListen = auth != null
                && store.isCapabilityEnabled(MobileAssistantStore.CAP_LOCATION)
                && store.isCapabilityEnabled(MobileAssistantStore.CAP_BACKGROUND_LOCATION)
                && hasBackgroundLocationPermission(context);

        if (shouldListen && !bgListening) {
            String provider = chooseBestProvider(lm);
            if (provider == null) return;
            final Context appCtx = context.getApplicationContext();
            bgListener = new LocationListener() {
                @Override
                public void onLocationChanged(@NonNull Location location) {
                    handleBackgroundLocationUpdate(appCtx, location);
                }

                @Override public void onStatusChanged(String p, int s, Bundle e) {}
                @Override public void onProviderEnabled(@NonNull String p) {}
                @Override public void onProviderDisabled(@NonNull String p) {}
            };
            try {
                lm.requestLocationUpdates(provider, BG_MIN_TIME_MS, BG_MIN_DISTANCE_M, bgListener, Looper.getMainLooper());
                bgListening = true;
            } catch (Throwable t) {
                Log.w(TAG, "Failed to start background location updates", t);
                bgListener = null;
                bgListening = false;
            }
        } else if (!shouldListen && bgListening) {
            try {
                if (bgListener != null) {
                    lm.removeUpdates(bgListener);
                }
            } catch (Throwable ignored) {
            }
            bgListener = null;
            bgListening = false;
        }
    }

    private static void handleBackgroundLocationUpdate(Context context, Location location) {
        MobileAssistantStore store = new MobileAssistantStore(context);
        long capturedGen = store.currentAccountGeneration();
        MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        if (auth == null
                || !store.isCapabilityEnabled(MobileAssistantStore.CAP_LOCATION)
                || !store.isCapabilityEnabled(MobileAssistantStore.CAP_BACKGROUND_LOCATION)
                || !hasBackgroundLocationPermission(context)) {
            syncBackgroundMonitoring(context, store);
            return;
        }
        String capturedScope = auth.scopeKey();
        JSONObject snapshot = toWireSnapshot(location);
        if (!store.saveCachedLocation(snapshot, capturedScope, capturedGen)) {
            return;
        }
        final Context appCtx = context.getApplicationContext();
        UPLOAD_EXECUTOR.execute(() -> {
            if (capturedGen != store.currentAccountGeneration()) return;
            MobileAssistantStore.AuthCredentials live = store.loadAuth();
            if (live == null || !capturedScope.equals(live.scopeKey())) return;
            if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_LOCATION)
                    || !store.isCapabilityEnabled(MobileAssistantStore.CAP_BACKGROUND_LOCATION)
                    || !hasBackgroundLocationPermission(appCtx)) {
                return;
            }
            enrichWithReverseGeocode(appCtx, snapshot, location.getLatitude(), location.getLongitude());
            // Only patch the cache if this exact fix is still stored; never revert a newer fix
            // acquired while reverse geocoding was in flight. Reuse any already cached place
            // fields for the same fix when uploading so offline or city-only geocodes keep them.
            JSONObject merged = store.mergeCachedLocationIfSameFix(snapshot, capturedScope, capturedGen);
            postBackgroundLocation(store, live, merged != null ? merged : snapshot, capturedGen, capturedScope);
        });
    }

    private static void postBackgroundLocation(
            MobileAssistantStore store,
            MobileAssistantStore.AuthCredentials auth,
            JSONObject snapshot,
            long expectedGen,
            String expectedScope) {
        if (expectedGen != store.currentAccountGeneration()) return;
        MobileAssistantStore.AuthCredentials live = store.loadAuth();
        if (live == null || !expectedScope.equals(live.scopeKey())) return;
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_LOCATION)
                || !store.isCapabilityEnabled(MobileAssistantStore.CAP_BACKGROUND_LOCATION)) {
            return;
        }
        HttpURLConnection conn = null;
        try {
            URL url = new URL(live.serverUrl + "/api/mobile-assistant/devices/location");
            JSONObject body = new JSONObject();
            body.put("deviceId", store.getDeviceId());
            body.put("location", snapshot);
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);

            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(10_000);
            conn.setReadTimeout(10_000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + live.apiKey);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
            conn.getResponseCode();
        } catch (Throwable t) {
            Log.d(TAG, "Background location upload skipped", t);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
