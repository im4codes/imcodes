package com.im.codes;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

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
        assertTrue(store.configureAuth("https://a.example.com", "u-a", "key-a"));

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
        assertTrue(store.configureAuth("https://srv.example.com", "u-alarm", "key-alarm"));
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

    @Test
    public void store_isolatesCapabilitiesAlarmsRemindersAcrossSwitchAndLogout() throws Exception {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());

        // Logged out: capabilities read false, writes are ignored, lists read empty.
        store.setCapabilityEnabled(MobileAssistantStore.CAP_ALARM, true);
        assertFalse(store.isCapabilityEnabled(MobileAssistantStore.CAP_ALARM));
        store.saveAlarms(new JSONArray().put(new JSONObject().put("id", "orphan")));
        assertEquals(0, store.loadAlarms().length());

        // Account A configures alarm + reminder + toggles.
        assertTrue(store.configureAuth("https://a.example.com", "u-a", "k-a"));
        String scopeA = MobileAssistantStore.makeScopeKey("https://a.example.com", "u-a");
        store.setCapabilityEnabled(MobileAssistantStore.CAP_ALARM, true);
        store.setCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS, true);
        store.saveAlarms(new JSONArray().put(new JSONObject().put("id", "a_alarm_1").put("fireAtMs", 1000L)));
        store.saveReminders(new JSONArray().put(new JSONObject().put("id", "a_rem_1").put("title", "A only")));

        // Switch to B: must NOT see A's toggles, alarms, or reminders.
        assertTrue(store.configureAuth("https://b.example.com", "u-b", "k-b"));
        String scopeB = MobileAssistantStore.makeScopeKey("https://b.example.com", "u-b");
        assertFalse(store.isCapabilityEnabled(MobileAssistantStore.CAP_ALARM));
        assertFalse(store.isCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS));
        assertEquals(0, store.loadAlarms().length());
        assertEquals(0, store.loadReminders().length());
        store.setCapabilityEnabled(MobileAssistantStore.CAP_CALENDAR, true);
        store.saveAlarms(new JSONArray().put(new JSONObject().put("id", "b_alarm_1").put("fireAtMs", 2000L)));
        assertTrue(MobileAssistantAlarmReceiver.isScopeActive(store, scopeB));
        assertFalse(MobileAssistantAlarmReceiver.isScopeActive(store, scopeA));
        assertFalse(MobileAssistantAlarmReceiver.isScopeActive(store, null));

        // Switch back to A: A's own state is preserved without B's data.
        assertTrue(store.configureAuth("https://a.example.com", "u-a", "k-a"));
        assertTrue(store.isCapabilityEnabled(MobileAssistantStore.CAP_ALARM));
        assertTrue(store.isCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS));
        assertFalse(store.isCapabilityEnabled(MobileAssistantStore.CAP_CALENDAR));
        assertEquals(1, store.loadAlarms().length());
        assertEquals("a_alarm_1", store.loadAlarms().getJSONObject(0).getString("id"));
        assertEquals(1, store.loadReminders().length());
        assertEquals("a_rem_1", store.loadReminders().getJSONObject(0).getString("id"));

        // Logout hides everything again and rejects receiver intents.
        store.clearAuth();
        assertFalse(store.isCapabilityEnabled(MobileAssistantStore.CAP_ALARM));
        assertEquals(0, store.loadAlarms().length());
        assertEquals(0, store.loadReminders().length());
        assertFalse(MobileAssistantAlarmReceiver.isScopeActive(store, scopeA));
    }

    @Test
    public void store_atomicConcurrentMutationsPreserveUpdatesAndEnforceCap200() throws Exception {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertTrue(store.configureAuth("https://srv.example.com", "u-conc", "k-conc"));

        int threads = 8;
        int perThread = 15; // 120 < 200: zero lost updates
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<?>> futures = new ArrayList<>();
        for (int t = 0; t < threads; t++) {
            final int tid = t;
            futures.add(pool.submit(() -> {
                start.await();
                for (int i = 0; i < perThread; i++) {
                    final String id = "a_" + tid + "_" + i;
                    store.mutateAlarms(cur -> {
                        try {
                            cur.put(new JSONObject().put("id", id));
                        } catch (Exception ignored) {
                        }
                        return cur;
                    });
                }
                return null;
            }));
        }
        start.countDown();
        for (Future<?> f : futures) f.get(10, TimeUnit.SECONDS);
        assertEquals(threads * perThread, store.loadAlarms().length());

        // Fill to 200 and verify concurrent attempts beyond 200 reject cleanly via returning null.
        JSONArray full = new JSONArray();
        for (int i = 0; i < MobileAssistantStore.MAX_STORED_ITEMS; i++) {
            full.put(new JSONObject().put("id", "r_" + i));
        }
        store.saveReminders(full);
        AtomicInteger rejected = new AtomicInteger(0);
        CountDownLatch startCap = new CountDownLatch(1);
        List<Future<?>> capFutures = new ArrayList<>();
        for (int t = 0; t < 4; t++) {
            capFutures.add(pool.submit(() -> {
                startCap.await();
                store.mutateReminders(cur -> {
                    if (cur.length() >= MobileAssistantStore.MAX_STORED_ITEMS) {
                        rejected.incrementAndGet();
                        return null;
                    }
                    cur.put(new JSONObject());
                    return cur;
                });
                return null;
            }));
        }
        startCap.countDown();
        for (Future<?> f : capFutures) f.get(10, TimeUnit.SECONDS);
        pool.shutdownNow();
        assertEquals(4, rejected.get());
        assertEquals(MobileAssistantStore.MAX_STORED_ITEMS, store.loadReminders().length());
    }

    @Test
    public void alarmScheduler_fallsBackToInexactWhenDeniedOrSecurityException() {
        AtomicInteger exactCalls = new AtomicInteger(0);
        AtomicInteger inexactCalls = new AtomicInteger(0);

        MobileAssistantAlarmHelper.AlarmScheduler allowed = new MobileAssistantAlarmHelper.AlarmScheduler() {
            @Override public boolean canScheduleExactAlarms() { return true; }
            @Override public void scheduleExact(String id, String label, long fireAtMs, String scope) { exactCalls.incrementAndGet(); }
            @Override public void scheduleInexact(String id, String label, long fireAtMs, String scope) { inexactCalls.incrementAndGet(); }
            @Override public void cancel(String id, String scope) {}
        };
        assertEquals("exact", MobileAssistantAlarmHelper.scheduleWithFallback(allowed, "a1", "Hi", 1000L, "s1"));
        assertEquals(1, exactCalls.get());
        assertEquals(0, inexactCalls.get());

        MobileAssistantAlarmHelper.AlarmScheduler denied = new MobileAssistantAlarmHelper.AlarmScheduler() {
            @Override public boolean canScheduleExactAlarms() { return false; }
            @Override public void scheduleExact(String id, String label, long fireAtMs, String scope) { exactCalls.incrementAndGet(); }
            @Override public void scheduleInexact(String id, String label, long fireAtMs, String scope) { inexactCalls.incrementAndGet(); }
            @Override public void cancel(String id, String scope) {}
        };
        assertEquals("inexact", MobileAssistantAlarmHelper.scheduleWithFallback(denied, "a2", "Hi", 1000L, "s1"));
        assertEquals(1, exactCalls.get());
        assertEquals(1, inexactCalls.get());

        MobileAssistantAlarmHelper.AlarmScheduler revoked = new MobileAssistantAlarmHelper.AlarmScheduler() {
            @Override public boolean canScheduleExactAlarms() { return true; }
            @Override public void scheduleExact(String id, String label, long fireAtMs, String scope) { throw new SecurityException("revoked"); }
            @Override public void scheduleInexact(String id, String label, long fireAtMs, String scope) { inexactCalls.incrementAndGet(); }
            @Override public void cancel(String id, String scope) {}
        };
        assertEquals("inexact", MobileAssistantAlarmHelper.scheduleWithFallback(revoked, "a3", "Hi", 1000L, "s1"));
        assertEquals(2, inexactCalls.get());
    }

    @Test
    public void calendarUpdateSpec_validatesFieldsAndPreservesEventId() throws Exception {
        // Empty update rejected.
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(new JSONObject().put("id", "42")));
        // Non-numeric event ID rejected.
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(new JSONObject().put("id", "abc").put("title", "x")));
        // Reversed dates rejected.
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(new JSONObject()
                .put("id", "42")
                .put("startIso", "2026-12-31T12:00:00Z")
                .put("endIso", "2026-12-31T11:00:00Z")));
        // Invalid alarm offset rejected.
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(new JSONObject()
                .put("id", "42")
                .put("alarmOffsetMinutes", 99999)));

        // Valid partial update preserves recurring occurrence rawId and parses base eventId.
        MobileAssistantCalendarHelper.CalendarUpdateSpec spec = MobileAssistantCalendarHelper.validateEventUpdate(
                new JSONObject()
                        .put("id", "99@@1700000000000")
                        .put("title", "Updated Meeting")
                        .put("alarmOffsetMinutes", 15)
        );
        assertNotNull(spec);
        assertEquals("99@@1700000000000", spec.rawId);
        assertEquals(99L, spec.eventId);
        assertEquals("Updated Meeting", spec.title);
        assertEquals(Integer.valueOf(15), spec.alarmOffsetMinutes);
    }

    @Test
    public void store_dedupAwaitCommandResultSharesRealResultAndSkipReportFlag() throws Exception {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertTrue(store.configureAuth("https://srv.example.com", "u-wait", "k-wait"));
        String scope = store.getActiveScope();
        long gen = store.currentAccountGeneration();

        long nowMs = System.currentTimeMillis();
        assertEquals(MobileAssistantStore.ClaimStatus.CLAIMED,
                store.tryClaimCommandDetailed("cmd_shared", scope, nowMs));
        assertEquals(MobileAssistantStore.ClaimStatus.IN_FLIGHT,
                store.tryClaimCommandDetailed("cmd_shared", scope, nowMs));

        AtomicReference<JSONObject> waitedRef = new AtomicReference<>();
        CountDownLatch waiterReady = new CountDownLatch(1);
        Thread waiter = new Thread(() -> {
            waiterReady.countDown();
            waitedRef.set(store.awaitCommandResult("cmd_shared", scope, 3_000L, gen));
        });
        waiter.start();
        assertTrue(waiterReady.await(2, TimeUnit.SECONDS));
        Thread.sleep(50);

        JSONObject realResult = MobileAssistantStore.okResult(new JSONObject().put("answer", 42));
        store.markCommandCompleted("cmd_shared", scope, realResult, nowMs + 50L);
        waiter.join(3_000L);
        assertNotNull(waitedRef.get());
        assertEquals(42, waitedRef.get().getJSONObject("data").getInt("answer"));
        assertEquals(MobileAssistantStore.ClaimStatus.COMPLETED,
                store.tryClaimCommandDetailed("cmd_shared", scope, nowMs + 100L));

        JSONObject skipErr = MobileAssistantStore.skipReportErrorResult(
                MobileAssistantStore.ERROR_COMMAND_IN_FLIGHT, "in flight");
        assertFalse(skipErr.getBoolean("ok"));
        assertTrue(skipErr.getBoolean("skipReport"));
        assertEquals(MobileAssistantStore.scopeHash(scope), MobileAssistantStore.scopeHash(scope));
        assertEquals(24, MobileAssistantStore.scopeHash(scope).length());
    }
}
