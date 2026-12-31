package com.im.codes;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class MobileAssistantAndroidTest {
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

    @Test
    public void store_defaultsAllCapabilitiesOffAndIsolatesAccounts() throws Exception {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());

        for (String cap : MobileAssistantStore.ALL_CAPABILITIES) {
            assertFalse("expected default OFF for " + cap, store.isCapabilityEnabled(cap));
        }
        assertEquals(MobileAssistantStore.CAP_BACKGROUND_LOCATION, MobileAssistantStore.normalizeCapability("background_location"));

        // Enabling backgroundLocation enables location; disabling location clears backgroundLocation.
        store.setCapabilityEnabled(MobileAssistantStore.CAP_BACKGROUND_LOCATION, true);
        assertTrue(store.isCapabilityEnabled(MobileAssistantStore.CAP_LOCATION));
        assertTrue(store.isCapabilityEnabled(MobileAssistantStore.CAP_BACKGROUND_LOCATION));
        store.setCapabilityEnabled(MobileAssistantStore.CAP_LOCATION, false);
        assertFalse(store.isCapabilityEnabled(MobileAssistantStore.CAP_BACKGROUND_LOCATION));

        // Stable device ID.
        String id1 = store.getDeviceId();
        assertEquals(id1, store.getDeviceId());

        // Account A saves cached location; switching to B clears and rejects stale writes.
        assertTrue(store.configureAuth("https://a.example.com/", "u-a", "key-a"));
        long genA = store.currentAccountGeneration();
        String scopeA = MobileAssistantStore.makeScopeKey("https://a.example.com", "u-a");
        JSONObject locA = new JSONObject().put("latitude", 30.2).put("longitude", 120.1).put("timestampMs", 1_700_000_000_000L);
        assertTrue(store.saveCachedLocation(locA, scopeA, genA));
        assertNotNull(store.loadCachedLocation(scopeA));

        assertTrue(store.configureAuth("https://b.example.com", "u-b", "key-b"));
        String scopeB = MobileAssistantStore.makeScopeKey("https://b.example.com", "u-b");
        assertNull(store.loadCachedLocation(scopeA));
        assertNull(store.loadCachedLocation(scopeB));
        assertFalse(store.saveCachedLocation(locA, scopeA, genA));

        store.clearAuth();
        assertNull(store.loadAuth());
        assertNull(store.loadCachedLocation(scopeB));
    }

    @Test
    public void store_strictNumericParsingAndUtf8ResultBudget() throws Exception {
        JSONObject obj = new JSONObject("{\"zero\":0,\"one\":1,\"flag\":true,\"frac\":1.5,\"big\":1e20}");
        assertEquals(Integer.valueOf(0), MobileAssistantStore.strictInt(obj, "zero"));
        assertEquals(Integer.valueOf(1), MobileAssistantStore.strictInt(obj, "one"));
        assertNull(MobileAssistantStore.strictInt(obj, "flag"));
        assertNull(MobileAssistantStore.strictInt(obj, "frac"));
        assertNull(MobileAssistantStore.strictLong(obj, "big"));
        assertEquals(Boolean.TRUE, MobileAssistantStore.strictBoolean(obj, "flag"));
        assertNull(MobileAssistantStore.strictBoolean(obj, "one"));

        StringBuilder longNote = new StringBuilder();
        for (int i = 0; i < 300; i++) longNote.append("中文长备注文本");
        JSONArray items = new JSONArray();
        for (int i = 0; i < 40; i++) {
            items.put(new JSONObject()
                    .put("id", "ev_" + i)
                    .put("title", "Meeting " + i)
                    .put("notes", longNote.toString())
                    .put("location", "Hangzhou Office"));
        }
        JSONObject fitted = MobileAssistantStore.fitListResult("events", items, MobileAssistantStore.SAFE_RESULT_BYTES);
        assertTrue(fitted.optBoolean("truncated", false));
        assertTrue(MobileAssistantStore.encodedBytes(fitted) <= MobileAssistantStore.MAX_RESULT_JSON_BYTES);
    }

    @Test
    public void alarmHelper_validatesBoundsWeekdaysAndCapsListAt50() throws Exception {
        long nowMs = 1_700_000_000_000L;

        // Valid countdown.
        JSONObject timer = MobileAssistantAlarmHelper.validateAndBuildAlarm(
                new JSONObject().put("kind", "countdown").put("durationSeconds", 30).put("label", "Tea"),
                nowMs
        );
        assertNotNull(timer);
        assertEquals(nowMs + 30_000L, timer.getLong("fireAtMs"));

        // Invalid countdown values must be rejected.
        assertNull(MobileAssistantAlarmHelper.validateAndBuildAlarm(new JSONObject("{\"kind\":\"countdown\",\"durationSeconds\":0}"), nowMs));
        assertNull(MobileAssistantAlarmHelper.validateAndBuildAlarm(new JSONObject("{\"kind\":\"countdown\",\"durationSeconds\":-5}"), nowMs));
        assertNull(MobileAssistantAlarmHelper.validateAndBuildAlarm(new JSONObject("{\"kind\":\"countdown\",\"durationSeconds\":10.5}"), nowMs));
        assertNull(MobileAssistantAlarmHelper.validateAndBuildAlarm(new JSONObject("{\"kind\":\"countdown\",\"durationSeconds\":true}"), nowMs));
        assertNull(MobileAssistantAlarmHelper.validateAndBuildAlarm(new JSONObject("{\"kind\":\"countdown\",\"durationSeconds\":999999}"), nowMs));

        // Relative weekday validation (0=Sun..6=Sat; 7 rejected).
        JSONObject rel = MobileAssistantAlarmHelper.validateAndBuildAlarm(
                new JSONObject("{\"kind\":\"relative\",\"hour\":7,\"minute\":0,\"weekdays\":[0,1,6]}"),
                nowMs
        );
        assertNotNull(rel);
        assertTrue(rel.getLong("fireAtMs") > nowMs);
        assertNull(MobileAssistantAlarmHelper.validateAndBuildAlarm(
                new JSONObject("{\"kind\":\"relative\",\"hour\":7,\"minute\":0,\"weekdays\":[7]}"),
                nowMs
        ));

        // listAlarms hard-capped at 50 even when 65 alarms exist and limit=100 is requested.
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        store.setCapabilityEnabled(MobileAssistantStore.CAP_ALARM, true);
        JSONArray many = new JSONArray();
        for (int i = 0; i < 65; i++) {
            many.put(new JSONObject().put("id", "a_" + i).put("label", "Alarm " + i).put("fireAtMs", nowMs + i * 1000L));
        }
        store.saveAlarms(many);
        JSONObject res = MobileAssistantAlarmHelper.listAlarms(store, new JSONObject().put("limit", 100));
        assertTrue(res.getBoolean("ok"));
        assertEquals(50, res.getJSONObject("data").getJSONArray("alarms").length());
    }

    @Test
    public void backgroundRunner_enforcesIsolationDedupExpiryAndSilentWakeRouting() throws Exception {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertTrue(store.configureAuth("https://srv.example.com", "u-alice", "secret-key"));
        String devId = store.getDeviceId();
        AtomicLong clock = new AtomicLong(1_700_000_000_000L);
        AtomicInteger getCalls = new AtomicInteger(0);
        AtomicInteger dispatchCalls = new AtomicInteger(0);
        AtomicInteger postCalls = new AtomicInteger(0);

        MobileAssistantBackgroundRunner runner = new MobileAssistantBackgroundRunner(
                store,
                new MobileAssistantBackgroundRunner.HttpTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        getCalls.incrementAndGet();
                        String status = url.contains("terminal") ? "completed" : "pending";
                        String body = "{\"ok\":true,\"command\":{\"commandId\":\"cmd_1\",\"deviceId\":\"" + devId
                                + "\",\"command\":\"alarm.list\",\"payload\":{},\"status\":\"" + status
                                + "\",\"expiresAt\":" + (clock.get() + 20_000L) + "}}";
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, body);
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        postCalls.incrementAndGet();
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                    }
                },
                (cmd, payload) -> {
                    dispatchCalls.incrementAndGet();
                    return MobileAssistantStore.okResult(new JSONObject());
                },
                clock::get
        );

        // Silent wake routing distinguishes personal assistant wake from regular chat alerts.
        assertTrue(MobileAssistantBackgroundRunner.isSilentWakeEvent(new JSONObject().put("type", MobileAssistantStore.WAKE_PUSH_TYPE)));
        assertFalse(MobileAssistantBackgroundRunner.isSilentWakeEvent(new JSONObject().put("type", "ask.question")));

        // Wrong userId, wrong deviceId, wrong serverOrigin, and expired wake are ignored without any HTTP call.
        Map<String, String> base = new HashMap<>();
        base.put("type", MobileAssistantStore.WAKE_PUSH_TYPE);
        base.put("commandId", "cmd_1");
        base.put("deviceId", devId);
        base.put("userId", "u-alice");
        base.put("serverOrigin", "https://srv.example.com");
        base.put("expiresAt", String.valueOf(clock.get() + 10_000L));

        Map<String, String> wrongUser = new HashMap<>(base);
        wrongUser.put("userId", "u-bob");
        assertFalse(runner.processWake(wrongUser));

        Map<String, String> wrongDev = new HashMap<>(base);
        wrongDev.put("deviceId", "other-phone");
        assertFalse(runner.processWake(wrongDev));

        Map<String, String> wrongOrigin = new HashMap<>(base);
        wrongOrigin.put("serverOrigin", "https://evil.example.com");
        assertFalse(runner.processWake(wrongOrigin));

        Map<String, String> expired = new HashMap<>(base);
        expired.put("expiresAt", String.valueOf(clock.get() - 1L));
        assertFalse(runner.processWake(expired));
        assertEquals(0, getCalls.get());

        // Valid wake executes once and deduplicates repeat delivery.
        assertTrue(runner.processWake(base));
        assertFalse(runner.processWake(base));
        assertEquals(1, getCalls.get());
        assertEquals(1, dispatchCalls.get());
        assertEquals(1, postCalls.get());

        // Terminal record on server is skipped without dispatch.
        Map<String, String> terminal = new HashMap<>(base);
        terminal.put("commandId", "cmd_terminal");
        assertFalse(runner.processWake(terminal));
        assertEquals(1, dispatchCalls.get());

        // Oversized result (> 32 KiB) is rejected by enforceResultSizeCap.
        StringBuilder huge = new StringBuilder();
        for (int i = 0; i < 40_000; i++) huge.append('x');
        JSONObject capped = MobileAssistantBackgroundRunner.enforceResultSizeCap(
                MobileAssistantStore.okResult(new JSONObject().put("blob", huge.toString()))
        );
        assertFalse(capped.getBoolean("ok"));
        assertEquals(MobileAssistantStore.ERROR_INVALID_REQUEST, capped.getString("errorCode"));

        // Account switch mid-flight prevents POSTing stale result.
        MobileAssistantBackgroundRunner switchingRunner = new MobileAssistantBackgroundRunner(
                store,
                new MobileAssistantBackgroundRunner.HttpTransport() {
                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                        return new MobileAssistantBackgroundRunner.HttpResponse(200,
                                "{\"ok\":true,\"command\":{\"commandId\":\"cmd_switch\",\"deviceId\":\"" + devId
                                        + "\",\"command\":\"alarm.list\",\"payload\":{},\"status\":\"pending\",\"expiresAt\":"
                                        + (clock.get() + 20_000L) + "}}");
                    }

                    @Override
                    public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                        postCalls.incrementAndGet();
                        return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"ok\":true}");
                    }
                },
                (cmd, payload) -> {
                    store.configureAuth("https://other.example.com", "u-mallory", "key-m");
                    return MobileAssistantStore.okResult(new JSONObject());
                },
                clock::get
        );
        Map<String, String> switchWake = new HashMap<>(base);
        switchWake.put("commandId", "cmd_switch");
        assertFalse(switchingRunner.processWake(switchWake));
        assertEquals(1, postCalls.get());
    }
}
