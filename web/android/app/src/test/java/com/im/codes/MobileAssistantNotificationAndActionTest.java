package com.im.codes;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class MobileAssistantNotificationAndActionTest {
    private static final class InMemoryBacking implements MobileAssistantStore.Backing {
        private final Map<String, Object> map = new HashMap<>();

        @Override
        public String getString(String key, String defValue) {
            Object v = map.get(key);
            return v instanceof String ? (String) v : defValue;
        }

        @Override
        public boolean getBoolean(String key, boolean defValue) {
            Object v = map.get(key);
            return v instanceof Boolean ? (Boolean) v : defValue;
        }

        @Override
        public void putString(String key, String value) {
            if (value == null) map.remove(key);
            else map.put(key, value);
        }

        @Override
        public void putBoolean(String key, boolean value) {
            map.put(key, value);
        }

        @Override
        public void remove(String key) {
            map.remove(key);
        }
    }

    private static MobileAssistantStore newAuthedStore(String origin, String userId, String apiKey) {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        store.configureAuth(origin, userId, apiKey);
        return store;
    }

    // ── Store defaults, login session token, filter readiness, broadcast allowlist ─

    @Test
    public void store_newCapabilitiesDefaultFalse_allowlistCaseSensitive_andAuthSessionRegenerates() {
        MobileAssistantStore store = newAuthedStore("https://app.im.codes", "u1", "k1");
        long gen1 = store.currentAccountGeneration();
        String scope1 = store.getActiveScope();
        String session1 = store.getAuthSessionId();
        assertNotNull(session1);
        assertTrue(store.isCurrentAuthSessionId(session1));
        assertTrue(store.matchesAuthSession(scope1, gen1, session1));

        JSONObject caps = store.getStoredCapabilities();
        assertFalse(caps.optBoolean(MobileAssistantStore.CAP_APP_NOTIFICATIONS, true));
        assertFalse(caps.optBoolean(MobileAssistantStore.CAP_ACTIONS, true));
        assertFalse(store.isCapabilityEnabled(MobileAssistantStore.CAP_APP_NOTIFICATIONS));
        assertFalse(store.isCapabilityEnabled(MobileAssistantStore.CAP_ACTIONS));

        // Alias normalization
        assertEquals(MobileAssistantStore.CAP_APP_NOTIFICATIONS, MobileAssistantStore.normalizeCapability("app_notifications"));
        assertEquals(MobileAssistantStore.CAP_APP_NOTIFICATIONS, MobileAssistantStore.normalizeCapability("appNotifications"));
        assertEquals(MobileAssistantStore.CAP_ACTIONS, MobileAssistantStore.normalizeCapability("actions"));

        // Case-sensitive broadcast allowlist
        assertTrue(store.setAllowedBroadcastActionsScoped(
                Arrays.asList("com.example.TriggerHome", "bad action with spaces", "com.example.TriggerHome"),
                scope1,
                gen1
        ));
        assertTrue(store.isBroadcastActionAllowed("com.example.TriggerHome", scope1, gen1));
        assertFalse(store.isBroadcastActionAllowed("com.example.triggerhome", scope1, gen1));
        assertFalse(store.isBroadcastActionAllowed("COM.EXAMPLE.TRIGGERHOME", scope1, gen1));

        // Logout + re-login to same account u1 yields a brand new persisted authSessionId
        long vBefore = store.currentActionSettingsVersion();
        store.clearAuth();
        assertFalse(store.isCurrentAuthSessionId(session1));
        store.configureAuth("https://app.im.codes", "u1", "k1-relogin");
        String session2 = store.getAuthSessionId();
        assertNotNull(session2);
        assertNotEquals(session1, session2);
        assertFalse(store.isCurrentAuthSessionId(session1));
        assertTrue(store.isCurrentAuthSessionId(session2));
        assertTrue(store.currentActionSettingsVersion() > vBefore);
        assertTrue(store.getAllowedBroadcastActions().isEmpty());
    }

    @Test
    public void store_casUpdateRejectsStaleVersion() {
        MobileAssistantStore store = newAuthedStore("https://app.im.codes", "u1", "k1");
        long gen = store.currentAccountGeneration();
        String scope = store.getActiveScope();
        long v0 = store.currentActionSettingsVersion();

        assertTrue(store.setAllowedBroadcastActionsScoped(
                Collections.singletonList("net.dinglisch.android.tasker.ACTION_TASK"),
                scope,
                gen
        ));
        assertFalse(store.setAllowedBroadcastActionsIfUnchanged(
                Collections.singletonList("com.example.OLD"),
                scope,
                gen,
                v0
        ));
        assertEquals(
                Collections.singletonList("net.dinglisch.android.tasker.ACTION_TASK"),
                store.getAllowedBroadcastActions(scope, gen)
        );
    }

    // ── P0 #1: Full untruncated filtering before wire truncation ─────────────

    @Test
    public void notificationListener_filtersFullUntruncatedTextBeforeTruncating() throws Exception {
        StringBuilder paddedBody = new StringBuilder("123456");
        for (int i = 0; i < 1994; i++) {
            paddedBody.append('x');
        }
        paddedBody.append("验证码");

        MobileAssistantSmsHelper.SmsFilterConfig otpCfg = MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig();
        MobileAssistantNotificationListenerService.NotificationRawInput rawOtp =
                MobileAssistantNotificationListenerService.extractRawNotificationInput(
                        "Alert", paddedBody.toString(), "", "", "Bank", "com.bank.app", 1_700_000_000_000L
                );
        assertNotNull(rawOtp);
        // Full text must be blocked by OTP shield even though truncated payload drops trailing marker.
        assertFalse(MobileAssistantNotificationListenerService.shouldAllowRawNotification(rawOtp, otpCfg));
        MobileAssistantNotificationListenerService.NotificationPayload truncated =
                MobileAssistantNotificationListenerService.buildBoundedPayload(rawOtp);
        assertNotNull(truncated);
        assertEquals(MobileAssistantSmsHelper.MAX_BODY_CHARS, truncated.body.length());
        assertEquals(
                MobileAssistantSmsHelper.FilterDecision.ALLOW,
                MobileAssistantSmsFilter.evaluateSmsFilter(truncated.sender, truncated.body, otpCfg, truncated.appName, truncated.packageName, truncated.title)
        );

        // Long title exceeding MAX_TITLE_CHARS with trailing deny keyword must also be blocked.
        StringBuilder longTitle = new StringBuilder();
        for (int i = 0; i < 210; i++) longTitle.append('a');
        longTitle.append("SECRET_DENY");
        MobileAssistantSmsHelper.SmsFilterConfig kwCfg = new MobileAssistantSmsHelper.SmsFilterConfig(
                MobileAssistantSmsHelper.FILTER_MODE_BLACKLIST,
                true,
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.singletonList("secret_deny"),
                Collections.emptyList(),
                Collections.emptyList()
        );
        MobileAssistantNotificationListenerService.NotificationRawInput rawKw =
                MobileAssistantNotificationListenerService.extractRawNotificationInput(
                        longTitle.toString(), "normal text", "", "", "Mail", "com.mail.app", 1_700_000_000_000L
                );
        assertNotNull(rawKw);
        assertFalse(MobileAssistantNotificationListenerService.shouldAllowRawNotification(rawKw, kwCfg));
    }

    // ── P0 #2: Account switch A -> B -> A pauses upload & queued filter change ─

    @Test
    public void notificationListener_pausesUploadAfterSwitchBackUntilFilterRestored_andRechecksVersion() throws Exception {
        MobileAssistantStore store = newAuthedStore("https://app.im.codes", "uA", "tokA");
        long genA1 = store.currentAccountGeneration();
        String scopeA = store.getActiveScope();
        store.setCapabilityEnabledScoped(MobileAssistantStore.CAP_APP_NOTIFICATIONS, true, scopeA, genA1);
        store.setSmsFilterScoped(new MobileAssistantSmsHelper.SmsFilterConfig(
                MobileAssistantSmsHelper.FILTER_MODE_BLACKLIST,
                true,
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.singletonList("org.example")
        ), scopeA, genA1);
        assertTrue(store.isSmsFilterReady(scopeA, genA1));

        // Switch A -> B -> A: appNotifications remains enabled for A, but filterReady MUST be false!
        store.configureAuth("https://app.im.codes", "uB", "tokB");
        store.configureAuth("https://app.im.codes", "uA", "tokA2");
        long genA2 = store.currentAccountGeneration();
        assertTrue(store.isCapabilityEnabled(MobileAssistantStore.CAP_APP_NOTIFICATIONS, scopeA, genA2));
        assertFalse(store.isSmsFilterReady(scopeA, genA2));

        MobileAssistantNotificationListenerService.NotificationRawInput raw =
                MobileAssistantNotificationListenerService.extractRawNotificationInput(
                        "Msg", "Hello from org.example", "", "", "ExampleApp", "org.example", 1_700_000_000_000L
                );
        MobileAssistantNotificationListenerService.NotificationPayload payload =
                MobileAssistantNotificationListenerService.buildBoundedPayload(raw);
        AtomicInteger posts = new AtomicInteger();
        MobileAssistantNotificationListenerService.uploadNotification(
                store,
                (url, apiKey, jsonBody) -> {
                    posts.incrementAndGet();
                    return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                },
                scopeA,
                genA2,
                store.currentSmsFilterVersion(),
                store.getDeviceId(),
                "Pixel 9",
                raw,
                payload
        );
        assertEquals("Must pause upload while filter rules are not restored after A->B->A", 0, posts.get());

        // SMS-independent filter refresh restores A's EFFECTIVE config (real backend envelope:
        // { ok, defaultConfig, deviceConfig, effectiveConfig, deviceId }) even with CAP_SMS=false.
        // First verify a legacy partial SMS-only patch (missing allowApps/denyApps) does NOT mark ready!
        assertFalse(store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, scopeA, genA2));
        JSONObject partialSmsPatch = new JSONObject()
                .put("filterMode", "blacklist")
                .put("blockOtp", true)
                .put("allowSenders", new JSONArray())
                .put("denySenders", new JSONArray());
        assertNotNull(store.updateSmsFilterFromPatch(partialSmsPatch, scopeA, genA2));
        assertFalse("Partial SMS patch without allowApps/denyApps must not mark app rules ready",
                store.isSmsFilterReady(scopeA, genA2));
        assertEquals(0, posts.get());

        // Real server envelope with device override in effectiveConfig
        String serverFilterJson = new JSONObject()
                .put("ok", true)
                .put("deviceId", store.getDeviceId())
                .put("defaultConfig", new JSONObject()
                        .put("filterMode", "blacklist")
                        .put("blockOtp", true)
                        .put("denyApps", new JSONArray()))
                .put("deviceConfig", new JSONObject()
                        .put("filterMode", "blacklist")
                        .put("blockOtp", true)
                        .put("denyApps", new JSONArray().put("org.example")))
                .put("effectiveConfig", new JSONObject()
                        .put("filterMode", "blacklist")
                        .put("blockOtp", true)
                        .put("allowApps", new JSONArray())
                        .put("denyApps", new JSONArray().put("org.example")))
                .toString();
        assertTrue(MobileAssistantNotificationListenerService.runNotificationFilterRefresh(
                store,
                new MobileAssistantSmsHelper.SmsIngestTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, serverFilterJson);
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{}");
                    }
                },
                scopeA,
                genA2
        ));
        assertTrue(store.isSmsFilterReady(scopeA, genA2));
        assertFalse(MobileAssistantNotificationListenerService.shouldAllowRawNotification(raw, store.getSmsFilterConfig(scopeA, genA2)));

        // Legacy { ok, filter } fallback still supported
        JSONObject legacyRoot = new JSONObject().put("ok", true).put("filter", new JSONObject().put("filterMode", "blacklist").put("blockOtp", true));
        assertNotNull(MobileAssistantSmsSync.extractFilterConfigObject(legacyRoot));

        // Denied app still gets zero uploads; allowed app resumes uploading after restore!
        MobileAssistantNotificationListenerService.uploadNotification(
                store,
                (url, apiKey, jsonBody) -> {
                    posts.incrementAndGet();
                    return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                },
                scopeA, genA2, store.currentSmsFilterVersion(), store.getDeviceId(), "Pixel 9", raw, payload
        );
        assertEquals("Denied org.example must remain blocked after restore", 0, posts.get());

        MobileAssistantNotificationListenerService.NotificationRawInput allowedRaw =
                MobileAssistantNotificationListenerService.extractRawNotificationInput(
                        "Msg", "Allowed message", "", "", "Bank", "com.bank.allowed", 1_700_000_000_000L
                );
        MobileAssistantNotificationListenerService.NotificationPayload allowedPayload =
                MobileAssistantNotificationListenerService.buildBoundedPayload(allowedRaw);
        assertTrue(MobileAssistantNotificationListenerService.shouldAllowRawNotification(
                allowedRaw, store.getSmsFilterConfig(scopeA, genA2)));
        MobileAssistantNotificationListenerService.uploadNotification(
                store,
                (url, apiKey, jsonBody) -> {
                    posts.incrementAndGet();
                    return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                },
                scopeA, genA2, store.currentSmsFilterVersion(), store.getDeviceId(), "Pixel 9", allowedRaw, allowedPayload
        );
        assertEquals("Allowed app must resume uploading after restore", 1, posts.get());

        // Queued upload whose filter changed to deny org.example before send MUST abort with zero POSTs.
        MobileAssistantNotificationListenerService.NotificationRawInput rawAllowedBefore =
                MobileAssistantNotificationListenerService.extractRawNotificationInput(
                        "Msg", "Hello", "", "", "ExampleApp", "org.example", 1_700_000_000_000L
                );
        long oldVersion = store.currentSmsFilterVersion() - 1;
        MobileAssistantNotificationListenerService.uploadNotification(
                store,
                (url, apiKey, jsonBody) -> {
                    posts.incrementAndGet();
                    return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                },
                scopeA,
                genA2,
                oldVersion,
                store.getDeviceId(),
                "Pixel 9",
                rawAllowedBefore,
                MobileAssistantNotificationListenerService.buildBoundedPayload(rawAllowedBefore)
        );
        assertEquals("Queued upload must re-evaluate against updated filter version", 1, posts.get());

        // Queued notification filter refresh after CAP_APP_NOTIFICATIONS is turned OFF -> ZERO GET/POST!
        store.setCapabilityEnabledScoped(MobileAssistantStore.CAP_APP_NOTIFICATIONS, false, scopeA, genA2);
        AtomicInteger disabledGets = new AtomicInteger();
        AtomicInteger disabledPosts = new AtomicInteger();
        assertFalse(MobileAssistantNotificationListenerService.runNotificationFilterRefresh(
                store,
                new MobileAssistantSmsHelper.SmsIngestTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        disabledGets.incrementAndGet();
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, serverFilterJson);
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        disabledPosts.incrementAndGet();
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{}");
                    }
                },
                scopeA,
                genA2
        ));
        assertEquals("Disabled appNotifications must emit zero GET requests", 0, disabledGets.get());
        assertEquals("Disabled appNotifications must emit zero POST requests", 0, disabledPosts.get());

        // SMS-independent filter refresh still works when CAP_APP_NOTIFICATIONS is OFF.
        AtomicInteger smsGets = new AtomicInteger();
        assertTrue(MobileAssistantSmsSync.refreshFilterFromServerIfPossible(
                store,
                new MobileAssistantSmsHelper.SmsIngestTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        smsGets.incrementAndGet();
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, serverFilterJson);
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{}");
                    }
                },
                scopeA,
                genA2
        ));
        assertEquals(1, smsGets.get());
    }

    // ── App notification filtering & listener skip/dedup/upload ──────────────

    @Test
    public void smsFilter_allowAppsDenyAppsAndOtpOnTitleWorkWithProperPrecedence() {
        MobileAssistantSmsHelper.SmsFilterConfig cfg = new MobileAssistantSmsHelper.SmsFilterConfig(
                MobileAssistantSmsHelper.FILTER_MODE_WHITELIST,
                true,
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.emptyList(),
                Arrays.asList("com.tencent.mm", "Chase"),
                Collections.singletonList("com.tencent.mm.blocked")
        );
        assertEquals(MobileAssistantSmsHelper.FilterDecision.ALLOW,
                MobileAssistantSmsFilter.evaluateSmsFilter("Alice", "Meeting 3pm", cfg, "WeChat", "com.tencent.mm", "Alice"));
        assertEquals(MobileAssistantSmsHelper.FilterDecision.ALLOW,
                MobileAssistantSmsFilter.evaluateSmsFilter("Chase", "Deposit $1200", cfg, "Chase Mobile", "com.chase.sig.android", "Alert"));
        assertEquals(MobileAssistantSmsHelper.FilterDecision.DROP_DENY_APP,
                MobileAssistantSmsFilter.evaluateSmsFilter("Spam", "Hello", cfg, "WeChat", "com.tencent.mm.blocked", "Spam"));
        assertEquals(MobileAssistantSmsHelper.FilterDecision.DROP_OTP,
                MobileAssistantSmsFilter.evaluateSmsFilter("Bank", "Do not share", cfg, "Chase", "com.chase.sig.android", "Your verification code is 482910"));
        assertEquals(MobileAssistantSmsHelper.FilterDecision.DROP_NOT_ALLOWED,
                MobileAssistantSmsFilter.evaluateSmsFilter("News", "Breaking", cfg, "RandomNews", "com.random.news", "News"));

        // Existing SMS path unaffected when app context is null
        MobileAssistantSmsHelper.SmsFilterConfig smsOnly = new MobileAssistantSmsHelper.SmsFilterConfig(
                MobileAssistantSmsHelper.FILTER_MODE_BLACKLIST,
                true,
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.emptyList(),
                Collections.singletonList("com.tencent.mm")
        );
        assertEquals(MobileAssistantSmsHelper.FilterDecision.ALLOW,
                MobileAssistantSmsFilter.evaluateSmsFilter("95555", "Balance 5000.00", smsOnly));
    }

    @Test
    public void notificationListener_skipRules_dedup_andUploadEnvelope() throws Exception {
        assertTrue(MobileAssistantNotificationListenerService.shouldProcessNotification(
                true, true, "com.im.codes", "com.tencent.mm", false, 0));
        assertFalse(MobileAssistantNotificationListenerService.shouldProcessNotification(
                false, true, "com.im.codes", "com.tencent.mm", false, 0));
        assertFalse(MobileAssistantNotificationListenerService.shouldProcessNotification(
                true, false, "com.im.codes", "com.tencent.mm", false, 0));
        assertFalse(MobileAssistantNotificationListenerService.shouldProcessNotification(
                true, true, "com.im.codes", "com.im.codes", false, 0));
        assertFalse(MobileAssistantNotificationListenerService.shouldProcessNotification(
                true, true, "com.im.codes.dev", "com.im.codes.dev", false, 0));
        assertFalse(MobileAssistantNotificationListenerService.shouldProcessNotification(
                true, true, "com.im.codes.dev", "com.im.codes", false, 0));
        assertFalse(MobileAssistantNotificationListenerService.shouldProcessNotification(
                true, true, "com.im.codes", "com.tencent.mm", true, 0));
        assertFalse(MobileAssistantNotificationListenerService.shouldProcessNotification(
                true, true, "com.im.codes", "com.tencent.mm", false,
                MobileAssistantNotificationListenerService.FLAG_ONGOING_EVENT_COMPAT));
        assertFalse(MobileAssistantNotificationListenerService.shouldProcessNotification(
                true, true, "com.im.codes", "com.tencent.mm", false,
                MobileAssistantNotificationListenerService.FLAG_GROUP_SUMMARY_COMPAT));

        MobileAssistantNotificationListenerService.NotificationRawInput raw =
                MobileAssistantNotificationListenerService.extractRawNotificationInput(
                        "Boss", "short", "Longer detailed message body", "", "WeChat", "com.tencent.mm", 1_700_000_000_000L
                );
        MobileAssistantNotificationListenerService.NotificationPayload p =
                MobileAssistantNotificationListenerService.buildBoundedPayload(raw);
        assertNotNull(p);
        assertTrue(p.sourceMsgId.startsWith("notif:"));

        LinkedHashMap<String, Long> dedup = new LinkedHashMap<>();
        Object lock = new Object();
        String key = MobileAssistantNotificationListenerService.computeDedupKey("scope1", p.packageName, p.title, p.body);
        assertTrue(MobileAssistantNotificationListenerService.tryClaimDedupKey(dedup, key, 10_000L, lock));
        assertFalse(MobileAssistantNotificationListenerService.tryClaimDedupKey(dedup, key, 20_000L, lock));
        assertTrue(MobileAssistantNotificationListenerService.tryClaimDedupKey(
                dedup, key, 10_000L + MobileAssistantNotificationListenerService.DEDUP_TTL_MS, lock));

        MobileAssistantStore store = newAuthedStore("https://app.im.codes", "u1", "secret-key");
        long gen = store.currentAccountGeneration();
        String scope = store.getActiveScope();
        store.setCapabilityEnabledScoped(MobileAssistantStore.CAP_APP_NOTIFICATIONS, true, scope, gen);
        store.setSmsFilterScoped(MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig(), scope, gen);

        AtomicReference<String> capturedUrl = new AtomicReference<>();
        AtomicReference<String> capturedBody = new AtomicReference<>();
        assertTrue(MobileAssistantNotificationListenerService.uploadNotification(
                store,
                (url, apiKey, jsonBody) -> {
                    capturedUrl.set(url);
                    capturedBody.set(jsonBody);
                    return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true,\"accepted\":1}");
                },
                scope, gen, store.currentSmsFilterVersion(), store.getDeviceId(), "Pixel 9", raw, p
        ));
        assertEquals("https://app.im.codes/api/mobile-assistant/sms/ingest", capturedUrl.get());
        JSONObject req = new JSONObject(capturedBody.get());
        assertEquals("android_notification", req.getString("source"));
        JSONObject m = req.getJSONArray("messages").getJSONObject(0);
        assertEquals("app_notification", m.getString("category"));
        assertEquals("com.tencent.mm", m.getString("packageName"));
    }

    @Test
    public void notificationListenerEnabledCheck_matchesExactAndShort_rejectsPrefixSpoof() {
        String svc = "com.im.codes.MobileAssistantNotificationListenerService";
        assertTrue(MobileAssistantPlugin.isNotificationListenerEnabledForPackage(
                "com.other/com.other.Svc:com.im.codes/" + svc, "com.im.codes", svc));
        assertTrue(MobileAssistantPlugin.isNotificationListenerEnabledForPackage(
                "com.im.codes/.MobileAssistantNotificationListenerService", "com.im.codes", svc));
        assertFalse(MobileAssistantPlugin.isNotificationListenerEnabledForPackage(
                "com.im.codes.evil/" + svc, "com.im.codes", svc));
        assertFalse(MobileAssistantPlugin.isNotificationListenerEnabledForPackage(
                "com.im.codes/com.im.codes.OtherListener", "com.im.codes", svc));
        assertFalse(MobileAssistantPlugin.isNotificationListenerEnabledForPackage(null, "com.im.codes", svc));
    }

    // ── P0 #5: SSE device binding & 404 fallback ─────────────────────────────

    @Test
    public void sseStream_bindsRegisteredDeviceIdAndFallsBackOn404() {
        MobileAssistantStore store = newAuthedStore("https://app.im.codes", "u1", "k1");
        String scope = store.getActiveScope();
        long gen = store.currentAccountGeneration();

        // Unregistered device -> unbound URL keeps ordinary pushes working
        assertNull(store.getRegisteredDeviceIdForServer("https://app.im.codes"));
        assertEquals("https://app.im.codes/api/push/stream",
                BackgroundPushService.buildStreamUrl("https://app.im.codes", null));

        // Registered device -> binds deviceId query param
        assertTrue(store.setDeviceRegisteredScoped(true, scope, gen));
        String devId = store.getDeviceId();
        assertEquals(devId, store.getRegisteredDeviceIdForServer("https://app.im.codes"));
        assertNull(store.getRegisteredDeviceIdForServer("https://other.im.codes"));
        assertEquals("https://app.im.codes/api/push/stream?deviceId=" + devId,
                BackgroundPushService.buildStreamUrl("https://app.im.codes", devId));

        // 404 on bound device falls back to unbound ONLY for active generation + matching account,
        // and schedules bounded rebind retries (never permanently disabling registration!).
        assertTrue(BackgroundPushService.shouldFallbackUnboundSse(404, devId));
        assertTrue(BackgroundPushService.shouldApplyBoundSse404(true, true, 404, devId));
        assertFalse("Stale worker 404 must not affect new binding", BackgroundPushService.shouldApplyBoundSse404(false, true, 404, devId));
        assertFalse("Cross-account 404 must not affect new binding", BackgroundPushService.shouldApplyBoundSse404(true, false, 404, devId));
        assertFalse(BackgroundPushService.shouldFallbackUnboundSse(404, null));
        assertFalse(BackgroundPushService.shouldFallbackUnboundSse(500, devId));
        assertTrue(BackgroundPushService.computeRebindRetryDelayMs(0) > 0L);
        assertTrue(BackgroundPushService.computeRebindRetryDelayMs(4) > 0L);
        assertEquals(-1L, BackgroundPushService.computeRebindRetryDelayMs(BackgroundPushService.SSE_REBIND_RETRY_DELAYS_MS.length));
        assertTrue(store.clearDeviceRegisteredIfServerMatches("https://app.im.codes"));
        assertNull(store.getRegisteredDeviceIdForServer("https://app.im.codes"));

        // Account switch clears registered flag
        store.setDeviceRegisteredScoped(true, scope, gen);
        store.configureAuth("https://app.im.codes", "u2", "k2");
        assertNull(store.getRegisteredDeviceIdForServer("https://app.im.codes"));
    }

    // ── P0 #6 & URL/Intent safety ────────────────────────────────────────────

    @Test
    public void actionValidator_enforcesSchemesIntentsExplicitBroadcastPackageAndStringExtras() throws Exception {
        assertTrue(MobileAssistantActionHelper.parseAndValidateAction(
                "open_url", new JSONObject().put("url", "https://example.com/path?a=1"), null, true, "com.im.codes").ok);
        assertTrue(MobileAssistantActionHelper.parseAndValidateAction(
                "open_url", new JSONObject().put("url", "imcodes://session/deck_proj_brain"), null, true, "com.im.codes").ok);
        for (String bad : new String[]{
                "javascript:alert(1)", "file:///etc/passwd", "content://sms/inbox",
                "intent://evil#Intent;end", "data:text/html,<script>",
                "https://user:pass@example.com/", "https://evil.com\\@good.com/",
                "https://example.com/a b", "imcodes://"
        }) {
            assertFalse("Expected rejected: " + bad, MobileAssistantActionHelper.parseAndValidateAction(
                    "open_url", new JSONObject().put("url", bad), null, true, "com.im.codes").ok);
        }

        MobileAssistantActionHelper.ActionSpec dial = MobileAssistantActionHelper.parseAndValidateAction(
                "dial_phone", new JSONObject().put("phoneNumber", "+1 (415) 555-0199"), null, true, "com.im.codes");
        assertTrue(dial.ok);
        assertEquals("android.intent.action.DIAL", dial.intentAction);

        MobileAssistantActionHelper.ActionSpec sms = MobileAssistantActionHelper.parseAndValidateAction(
                "compose_sms", new JSONObject().put("recipient", "13800138000").put("body", "Hi"), null, true, "com.im.codes");
        assertTrue(sms.ok);
        assertEquals("android.intent.action.SENDTO", sms.intentAction);

        MobileAssistantActionHelper.ActionSpec email = MobileAssistantActionHelper.parseAndValidateAction(
                "compose_email", new JSONObject().put("to", new JSONArray().put("a@b.com")).put("subject", "Hi"), null, true, "com.im.codes");
        assertTrue(email.ok);
        assertEquals("android.intent.action.SENDTO", email.intentAction);

        // Broadcast: missing packageName MUST fail closed (no implicit broadcasts)
        List<String> allow = Collections.singletonList("com.example.RunTask");
        assertFalse(MobileAssistantActionHelper.parseAndValidateAction(
                "android_broadcast", new JSONObject().put("action", "com.example.RunTask"), allow, true, "com.im.codes").ok);
        assertFalse(MobileAssistantActionHelper.parseAndValidateAction(
                "android_broadcast",
                new JSONObject().put("action", "com.example.RunTask").put("packageName", ""),
                allow, true, "com.im.codes").ok);
        // Valid explicit package + string extras passes
        MobileAssistantActionHelper.ActionSpec validBc = MobileAssistantActionHelper.parseAndValidateAction(
                "android_broadcast",
                new JSONObject()
                        .put("action", "com.example.RunTask")
                        .put("packageName", "net.dinglisch.android.taskerm")
                        .put("extras", new JSONObject().put("task", "Morning")),
                allow, true, "com.im.codes");
        assertTrue(validBc.ok);
        assertEquals("net.dinglisch.android.taskerm", validBc.broadcastPackage);
        assertEquals("Morning", validBc.broadcastExtras.get("task"));
        // Wrong case, own package, non-string extras, and oversized extras MUST fail
        assertFalse(MobileAssistantActionHelper.parseAndValidateAction(
                "android_broadcast",
                new JSONObject().put("action", "com.example.runtask").put("packageName", "net.dinglisch.android.taskerm"),
                allow, true, "com.im.codes").ok);
        assertFalse(MobileAssistantActionHelper.parseAndValidateAction(
                "android_broadcast",
                new JSONObject().put("action", "com.example.RunTask").put("packageName", "com.im.codes"),
                allow, true, "com.im.codes").ok);
        assertFalse(MobileAssistantActionHelper.parseAndValidateAction(
                "android_broadcast",
                new JSONObject()
                        .put("action", "com.example.RunTask")
                        .put("packageName", "net.dinglisch.android.taskerm")
                        .put("extras", new JSONObject().put("count", 2)),
                allow, true, "com.im.codes").ok);
        assertFalse(MobileAssistantActionHelper.parseAndValidateAction(
                "android_broadcast",
                new JSONObject()
                        .put("action", "com.example.RunTask")
                        .put("packageName", "net.dinglisch.android.taskerm")
                        .put("extras", new JSONObject().put("flag", true)),
                allow, true, "com.im.codes").ok);
        StringBuilder huge = new StringBuilder();
        for (int i = 0; i < 2100; i++) huge.append('z');
        assertFalse(MobileAssistantActionHelper.parseAndValidateAction(
                "android_broadcast",
                new JSONObject()
                        .put("action", "com.example.RunTask")
                        .put("packageName", "net.dinglisch.android.taskerm")
                        .put("extras", new JSONObject().put("blob", huge.toString())),
                allow, true, "com.im.codes").ok);
    }

    // ── P0 #7: Optional JPush extras parsing ─────────────────────────────────

    @Test
    public void actionPushExtractor_handlesFlatNestedJpushAndMalformedExtras() throws Exception {
        // Flat map
        Map<String, String> flat = new HashMap<>();
        flat.put("type", "mobile_assistant.action");
        flat.put("actionId", "act_flat");
        assertEquals("act_flat", MobileAssistantActionHelper.extractActionPushMap(flat).get("actionId"));

        // Serialized extras JSON string inside FCM/JPush data map
        Map<String, String> wrapped = new HashMap<>();
        wrapped.put("extras", new JSONObject().put("type", "mobile_assistant.action").put("actionId", "act_ext").toString());
        assertEquals("act_ext", MobileAssistantActionHelper.extractActionPushMap(wrapped).get("actionId"));

        // cn.jpush.android.EXTRA JSON string
        Map<String, String> jpushKey = new HashMap<>();
        jpushKey.put(MobileAssistantActionHelper.KEY_JPUSH_EXTRA,
                new JSONObject().put("type", "mobile_assistant.action").put("actionId", "act_jp").toString());
        assertEquals("act_jp", MobileAssistantActionHelper.extractActionPushMap(jpushKey).get("actionId"));

        // Nested notification.android.extras JSONObject
        JSONObject root = new JSONObject()
                .put("notification", new JSONObject()
                        .put("android", new JSONObject()
                                .put("extras", new JSONObject()
                                        .put("type", "mobile_assistant.action")
                                        .put("actionId", "act_nested"))));
        assertEquals("act_nested", MobileAssistantActionHelper.extractActionPushMap(root, null).get("actionId"));

        // Malformed JSON string fails closed safely
        Map<String, String> bad = new HashMap<>();
        bad.put("extras", "{not-valid-json");
        assertNull(MobileAssistantActionHelper.extractActionPushMap(bad));
    }

    // ── P0 #4: Disabled/stale/expired guards across tap, refresh, and broadcast ─

    @Test
    public void actionTapAndBroadcast_enforceCapabilitySessionAndExpiryWithZeroTraffic() throws Exception {
        MobileAssistantStore store = newAuthedStore("https://app.im.codes", "u1", "tok");
        long gen = store.currentAccountGeneration();
        String scope = store.getActiveScope();
        String session1 = store.getAuthSessionId();
        String deviceId = store.getDeviceId();
        store.setCapabilityEnabledScoped(MobileAssistantStore.CAP_ACTIONS, true, scope, gen);
        store.setAllowedBroadcastActionsScoped(Collections.singletonList("com.example.RunTask"), scope, gen);

        // 1. Disabling actions before tap -> ZERO execution and ZERO ack network calls
        MobileAssistantActionHelper.ActionTapRequest tapReq = new MobileAssistantActionHelper.ActionTapRequest(
                "act_tap_1", "open_url",
                new JSONObject().put("url", "https://example.com").toString(),
                2_000_000L, deviceId, "u1", "https://app.im.codes", session1, 40001
        );
        store.setCapabilityEnabledScoped(MobileAssistantStore.CAP_ACTIONS, false, scope, gen);
        AtomicInteger tapExecs = new AtomicInteger();
        AtomicInteger tapHttp = new AtomicInteger();
        assertFalse(MobileAssistantActionHelper.handleActionTap(
                tapReq,
                store,
                new MobileAssistantActionHelper.HttpTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        tapHttp.incrementAndGet();
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{}");
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        tapHttp.incrementAndGet();
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                    }
                },
                spec -> {
                    tapExecs.incrementAndGet();
                    return "intent";
                },
                () -> 1_000_000L,
                "com.im.codes",
                false
        ));
        assertEquals(0, tapExecs.get());
        assertEquals(0, tapHttp.get());

        // 2. Queued settings refresh when actions disabled -> ZERO GET calls
        assertFalse(MobileAssistantActionHelper.refreshAllowedBroadcastActionsIfPossible(
                store,
                new MobileAssistantActionHelper.HttpTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        tapHttp.incrementAndGet();
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{}");
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{}");
                    }
                },
                scope, gen
        ));
        assertEquals(0, tapHttp.get());

        // 3. Logout & re-login to same account u1 -> old notification session1 MUST be rejected with 0 traffic
        store.clearAuth();
        store.configureAuth("https://app.im.codes", "u1", "tok2");
        long gen2 = store.currentAccountGeneration();
        store.setCapabilityEnabledScoped(MobileAssistantStore.CAP_ACTIONS, true, scope, gen2);
        assertFalse(MobileAssistantActionHelper.handleActionTap(
                tapReq,
                store,
                new MobileAssistantActionHelper.HttpTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        tapHttp.incrementAndGet();
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{}");
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        tapHttp.incrementAndGet();
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                    }
                },
                spec -> {
                    tapExecs.incrementAndGet();
                    return "intent";
                },
                () -> 1_000_000L,
                "com.im.codes",
                false
        ));
        assertEquals(0, tapExecs.get());
        assertEquals(0, tapHttp.get());

        // 4. Broadcast that expires DURING settings refresh MUST NOT be dispatched
        String session2 = store.getAuthSessionId();
        store.setAllowedBroadcastActionsScoped(Collections.singletonList("com.example.RunTask"), scope, gen2);
        Map<String, String> pushData = new HashMap<>();
        pushData.put("type", "mobile_assistant.action");
        pushData.put("actionId", "act_exp_bc");
        pushData.put("deviceId", deviceId);
        pushData.put("expiresAt", "2000000");

        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger broadcasts = new AtomicInteger();
        String bcActionResp = new JSONObject()
                .put("ok", true)
                .put("action", new JSONObject()
                        .put("id", "act_exp_bc")
                        .put("status", "pending")
                        .put("deviceId", deviceId)
                        .put("expiresAt", 2_000_000L)
                        .put("actionType", "android_broadcast")
                        .put("title", "Run")
                        .put("payload", new JSONObject()
                                .put("action", "com.example.RunTask")
                                .put("packageName", "net.dinglisch.android.taskerm")))
                .toString();
        String settingsResp = new JSONObject()
                .put("ok", true)
                .put("settings", new JSONObject()
                        .put("allowedBroadcastActions", new JSONArray().put("com.example.RunTask")))
                .toString();
        assertFalse(MobileAssistantActionHelper.processActionPush(
                pushData,
                store,
                new MobileAssistantActionHelper.HttpTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        if (url.endsWith("/actions/settings")) {
                            now.set(2_500_000L); // Expires during settings refresh!
                            return new MobileAssistantBackgroundRunner.HttpResponse(200, settingsResp);
                        }
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, bcActionResp);
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                    }
                },
                (id, type, title, body, payload, exp, dev, uid, origin, sid) -> true,
                spec -> broadcasts.incrementAndGet(),
                now::get,
                "com.im.codes",
                scope,
                gen2,
                session2
        ));
        assertEquals("Broadcast expired during settings refresh must not fire", 0, broadcasts.get());

        // 5. Valid tap executes once and acks real failure when ActivityNotFoundException occurs
        AtomicReference<String> failedAckBody = new AtomicReference<>();
        MobileAssistantActionHelper.ActionTapRequest validReq = new MobileAssistantActionHelper.ActionTapRequest(
                "act_tap_fail", "open_url",
                new JSONObject().put("url", "https://example.com").toString(),
                2_000_000L, deviceId, "u1", "https://app.im.codes", session2, 40002
        );
        assertFalse(MobileAssistantActionHelper.handleActionTap(
                validReq,
                store,
                new MobileAssistantActionHelper.HttpTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{}");
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        failedAckBody.set(jsonBody);
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                    }
                },
                spec -> {
                    throw new IllegalStateException("no browser installed");
                },
                () -> 1_000_000L,
                "com.im.codes",
                false
        ));
        assertNotNull(failedAckBody.get());
        JSONObject failAck = new JSONObject(failedAckBody.get());
        assertFalse(failAck.getBoolean("ok"));
        assertTrue(failAck.getString("error").contains("no browser installed"));

        // 6. Valid UI tap executes and acks ok=true exactly once; duplicate tap does not double-ack
        AtomicInteger okAcks = new AtomicInteger();
        MobileAssistantActionHelper.ActionTapRequest okReq = new MobileAssistantActionHelper.ActionTapRequest(
                "act_tap_ok", "open_url",
                new JSONObject().put("url", "https://example.com").toString(),
                2_000_000L, deviceId, "u1", "https://app.im.codes", session2, 40003
        );
        MobileAssistantActionHelper.HttpTransport countPost = new MobileAssistantActionHelper.HttpTransport() {
            @Override
            public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                return new MobileAssistantBackgroundRunner.HttpResponse(200, "{}");
            }

            @Override
            public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                okAcks.incrementAndGet();
                return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
            }
        };
        assertTrue(MobileAssistantActionHelper.handleActionTap(okReq, store, countPost, spec -> "intent", () -> 1_000_000L, "com.im.codes", false));
        assertTrue(MobileAssistantActionHelper.handleActionTap(okReq, store, countPost, spec -> "intent", () -> 1_000_000L, "com.im.codes", false));
        assertEquals(1, okAcks.get());
    }

    @Test
    public void actionPush_round1PositiveAndNegativeCasesWithExplicitPackageAndSessionId() throws Exception {
        MobileAssistantStore store = newAuthedStore("https://app.im.codes", "u1", "tok");
        long gen = store.currentAccountGeneration();
        String scope = store.getActiveScope();
        String sessionId = store.getAuthSessionId();
        String deviceId = store.getDeviceId();
        Map<String, String> pushData = new HashMap<>();
        pushData.put("type", "mobile_assistant.action");
        pushData.put("actionId", "act_r3_1");
        pushData.put("deviceId", deviceId);
        pushData.put("expiresAt", "2000000");

        // Disabled -> zero HTTP GET calls, zero notifications, zero broadcasts
        AtomicInteger getCalls = new AtomicInteger();
        AtomicReference<String> ackBody = new AtomicReference<>();
        assertFalse(MobileAssistantActionHelper.processActionPush(
                pushData,
                store,
                new MobileAssistantActionHelper.HttpTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        getCalls.incrementAndGet();
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{}");
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        ackBody.set(jsonBody);
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                    }
                },
                (id, type, title, body, payload, exp, dev, uid, origin, sid) -> {
                    throw new AssertionError("Should not notify while actions disabled");
                },
                spec -> {
                    throw new AssertionError("Should not broadcast while actions disabled");
                },
                () -> 1_000_000L,
                "com.im.codes",
                scope,
                gen,
                sessionId
        ));
        assertEquals(0, getCalls.get());

        // Enable actions; allowlisted explicit broadcast with string extras executes and acks ok=true
        store.setCapabilityEnabledScoped(MobileAssistantStore.CAP_ACTIONS, true, scope, gen);
        store.setAllowedBroadcastActionsScoped(Collections.singletonList("com.example.RunTask"), scope, gen);
        String settingsResp = new JSONObject()
                .put("ok", true)
                .put("settings", new JSONObject().put("allowedBroadcastActions", new JSONArray().put("com.example.RunTask")))
                .toString();
        String validBcResp = new JSONObject()
                .put("ok", true)
                .put("action", new JSONObject()
                        .put("id", "act_r3_1")
                        .put("status", "pending")
                        .put("deviceId", deviceId)
                        .put("expiresAt", 2_000_000L)
                        .put("actionType", "android_broadcast")
                        .put("title", "Run Task")
                        .put("payload", new JSONObject()
                                .put("action", "com.example.RunTask")
                                .put("packageName", "net.dinglisch.android.taskerm")
                                .put("extras", new JSONObject().put("task", "Morning"))))
                .toString();
        AtomicReference<MobileAssistantActionHelper.ActionSpec> sentSpec = new AtomicReference<>();
        assertTrue(MobileAssistantActionHelper.processActionPush(
                pushData,
                store,
                new MobileAssistantActionHelper.HttpTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        return new MobileAssistantBackgroundRunner.HttpResponse(
                                200, url.endsWith("/actions/settings") ? settingsResp : validBcResp
                        );
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        ackBody.set(jsonBody);
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                    }
                },
                (id, type, title, body, payload, exp, dev, uid, origin, sid) -> {
                    throw new AssertionError("Should not post UI notification for broadcast");
                },
                sentSpec::set,
                () -> 1_000_000L,
                "com.im.codes",
                scope,
                gen,
                sessionId
        ));
        assertNotNull(sentSpec.get());
        assertEquals("com.example.RunTask", sentSpec.get().broadcastAction);
        assertEquals("net.dinglisch.android.taskerm", sentSpec.get().broadcastPackage);
        assertEquals("Morning", sentSpec.get().broadcastExtras.get("task"));
        assertTrue(new JSONObject(ackBody.get()).getBoolean("ok"));

        // Non-allowlisted (wrong-case) broadcast rejected with ok=false ack and zero broadcasts
        sentSpec.set(null);
        ackBody.set(null);
        String wrongCaseResp = new JSONObject()
                .put("ok", true)
                .put("action", new JSONObject()
                        .put("id", "act_r3_1")
                        .put("status", "pending")
                        .put("deviceId", deviceId)
                        .put("expiresAt", 2_000_000L)
                        .put("actionType", "android_broadcast")
                        .put("title", "Bad Case")
                        .put("payload", new JSONObject()
                                .put("action", "com.example.runtask")
                                .put("packageName", "net.dinglisch.android.taskerm")))
                .toString();
        assertFalse(MobileAssistantActionHelper.processActionPush(
                pushData,
                store,
                new MobileAssistantActionHelper.HttpTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        return new MobileAssistantBackgroundRunner.HttpResponse(
                                200, url.endsWith("/actions/settings") ? settingsResp : wrongCaseResp
                        );
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        ackBody.set(jsonBody);
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                    }
                },
                (id, type, title, body, payload, exp, dev, uid, origin, sid) -> true,
                sentSpec::set,
                () -> 1_000_000L,
                "com.im.codes",
                scope,
                gen,
                sessionId
        ));
        assertNull(sentSpec.get());
        assertFalse(new JSONObject(ackBody.get()).getBoolean("ok"));

        // Valid UI action posts notification carrying the live authSessionId (no immediate broadcast)
        AtomicReference<String> notifiedType = new AtomicReference<>();
        AtomicReference<String> notifiedSession = new AtomicReference<>();
        String urlActionResp = new JSONObject()
                .put("ok", true)
                .put("action", new JSONObject()
                        .put("id", "act_r3_1")
                        .put("status", "pending")
                        .put("deviceId", deviceId)
                        .put("expiresAt", 2_000_000L)
                        .put("actionType", "open_url")
                        .put("title", "Open PR")
                        .put("body", "Tap to view")
                        .put("payload", new JSONObject().put("url", "https://example.com/pr/1")))
                .toString();
        assertTrue(MobileAssistantActionHelper.processActionPush(
                pushData,
                store,
                new MobileAssistantActionHelper.HttpTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, urlActionResp);
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                    }
                },
                (id, type, title, body, payload, exp, dev, uid, origin, sid) -> {
                    notifiedType.set(type);
                    notifiedSession.set(sid);
                    return true;
                },
                spec -> {
                    throw new AssertionError("Should not send broadcast for open_url");
                },
                () -> 1_000_000L,
                "com.im.codes",
                scope,
                gen,
                sessionId
        ));
        assertEquals("open_url", notifiedType.get());
        assertEquals(sessionId, notifiedSession.get());
    }
}
