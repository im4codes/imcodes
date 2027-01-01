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
    public void alarmHelper_validatesStoresAndResolvesDeepLinkUrls() throws Exception {
        long nowMs = 1_700_000_000_000L;
        String imcodesUrl = "imcodes://session/deck_proj_brain?serverId=srv-1";
        String httpsUrl = "https://app.im.codes/open?session=deck_proj_brain";

        JSONObject withImcodes = MobileAssistantAlarmHelper.validateAndBuildAlarm(
                new JSONObject().put("kind", "countdown").put("durationSeconds", 60).put("url", imcodesUrl),
                nowMs
        );
        assertNotNull(withImcodes);
        assertEquals(imcodesUrl, withImcodes.getString("url"));

        JSONObject withHttps = MobileAssistantAlarmHelper.validateAndBuildAlarm(
                new JSONObject().put("kind", "countdown").put("durationSeconds", 60).put("url", httpsUrl),
                nowMs
        );
        assertNotNull(withHttps);
        assertEquals(httpsUrl, withHttps.getString("url"));

        // Older callers omitting url or passing JSON null succeed cleanly without url.
        JSONObject withoutUrl = MobileAssistantAlarmHelper.validateAndBuildAlarm(
                new JSONObject().put("kind", "countdown").put("durationSeconds", 60),
                nowMs
        );
        assertNotNull(withoutUrl);
        assertFalse(withoutUrl.has("url"));
        JSONObject withNullUrl = MobileAssistantAlarmHelper.validateAndBuildAlarm(
                new JSONObject().put("kind", "countdown").put("durationSeconds", 60).put("url", JSONObject.NULL),
                nowMs
        );
        assertNotNull(withNullUrl);
        assertFalse(withNullUrl.has("url"));

        // Invalid schemes, credentials, control chars, whitespace, non-strings, and oversize URLs are rejected.
        String[] badUrls = {
                "javascript:alert(1)",
                "file:///etc/passwd",
                "http://example.com/a",
                "https://user:pass@example.com/a",
                "https://example.com/\r\n",
                "imcodes://session/has space",
                "",
                "   ",
                "https://app.im.codes/" + "a".repeat(MobileAssistantStore.MAX_URL_CHARS)
        };
        for (String bad : badUrls) {
            assertNull(MobileAssistantAlarmHelper.validateAndBuildAlarm(
                    new JSONObject().put("kind", "countdown").put("durationSeconds", 60).put("url", bad),
                    nowMs
            ));
        }
        assertNull(MobileAssistantAlarmHelper.validateAndBuildAlarm(
                new JSONObject().put("kind", "countdown").put("durationSeconds", 60).put("url", 12345),
                nowMs
        ));

        // Receiver deep-link resolution prefers valid EXTRA_URL, falls back to stored alarm record, and fails closed.
        JSONArray stored = new JSONArray().put(
                new JSONObject().put("id", "alm_1").put("url", imcodesUrl)
        ).put(
                new JSONObject().put("id", "alm_bad").put("url", "javascript:alert(1)")
        );
        assertEquals(httpsUrl, MobileAssistantAlarmReceiver.resolveAlarmDeepLinkUrl(httpsUrl, stored, "alm_1"));
        assertEquals(imcodesUrl, MobileAssistantAlarmReceiver.resolveAlarmDeepLinkUrl(null, stored, "alm_1"));
        assertEquals(imcodesUrl, MobileAssistantAlarmReceiver.resolveAlarmDeepLinkUrl("javascript:alert(1)", stored, "alm_1"));
        assertNull(MobileAssistantAlarmReceiver.resolveAlarmDeepLinkUrl(null, stored, "alm_bad"));
        assertNull(MobileAssistantAlarmReceiver.resolveAlarmDeepLinkUrl("file:///tmp/x", stored, "alm_missing"));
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

    @Test
    public void calendarUpdatePlan_isolatesRecurringOccurrencesAndRollsBackOnLastStepFailure() throws Exception {
        // Malformed occurrence IDs rejected.
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(new JSONObject().put("id", "99@@bad").put("title", "x")));
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(new JSONObject().put("id", "99@@0").put("title", "x")));
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(new JSONObject().put("id", "99@@-1").put("title", "x")));
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(new JSONObject().put("id", "99@@1@@2").put("title", "x")));
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(new JSONObject().put("id", "0@@1700000000000").put("title", "x")));

        // Recurring occurrence WITHOUT existing exception inserts exception + back-referenced reminder, NEVER updates master 99.
        MobileAssistantCalendarHelper.CalendarUpdateSpec occSpec = MobileAssistantCalendarHelper.validateEventUpdate(
                new JSONObject()
                        .put("id", "99@@1700000000000")
                        .put("title", "Only This Instance")
                        .put("alarmOffsetMinutes", 15)
        );
        assertNotNull(occSpec);
        assertTrue(occSpec.isRecurringOccurrence);
        assertEquals(Long.valueOf(1_700_000_000_000L), occSpec.occurrenceStartMs);

        MobileAssistantCalendarHelper.CalendarMasterSnapshot masterNoExc =
                new MobileAssistantCalendarHelper.CalendarMasterSnapshot(
                        "Weekly Sync", 3_600_000L, false, "UTC", "Room A", "Series notes", null
                );
        List<MobileAssistantCalendarHelper.PlannedOp> occOps =
                MobileAssistantCalendarHelper.planEventUpdate(occSpec, masterNoExc);
        assertNotNull(occOps);
        assertEquals(3, occOps.size());
        assertEquals(MobileAssistantCalendarHelper.OpKind.ASSERT_NO_EXCEPTION, occOps.get(0).kind);
        assertEquals(99L, occOps.get(0).targetEventId);
        assertEquals(Long.valueOf(1_700_000_000_000L), occOps.get(0).originalInstanceTime);
        assertEquals(0, occOps.get(0).expectedCount);
        assertEquals(MobileAssistantCalendarHelper.OpKind.INSERT_EXCEPTION, occOps.get(1).kind);
        assertEquals(99L, occOps.get(1).targetEventId);
        assertEquals(Long.valueOf(1_700_000_000_000L), occOps.get(1).originalInstanceTime);
        assertEquals(MobileAssistantCalendarHelper.OpKind.INSERT_REMINDER, occOps.get(2).kind);
        assertEquals(1, occOps.get(2).backRefOpIndex);
        for (MobileAssistantCalendarHelper.PlannedOp op : occOps) {
            assertFalse("must never rewrite master event", op.kind == MobileAssistantCalendarHelper.OpKind.UPDATE_EVENT);
            assertFalse("must never delete master reminders", op.kind == MobileAssistantCalendarHelper.OpKind.DELETE_REMINDERS);
        }

        // Recurring occurrence WITH existing exception row 501 updates ONLY 501, never master 99.
        MobileAssistantCalendarHelper.CalendarMasterSnapshot masterWithExc =
                new MobileAssistantCalendarHelper.CalendarMasterSnapshot(
                        "Weekly Sync", 3_600_000L, false, "UTC", "Room A", "Series notes", 501L
                );
        List<MobileAssistantCalendarHelper.PlannedOp> excOps =
                MobileAssistantCalendarHelper.planEventUpdate(occSpec, masterWithExc);
        assertNotNull(excOps);
        assertEquals(3, excOps.size());
        assertEquals(MobileAssistantCalendarHelper.OpKind.UPDATE_EVENT, excOps.get(0).kind);
        assertEquals(501L, excOps.get(0).targetEventId);
        assertEquals(MobileAssistantCalendarHelper.OpKind.DELETE_REMINDERS, excOps.get(1).kind);
        assertEquals(501L, excOps.get(1).targetEventId);
        assertEquals(MobileAssistantCalendarHelper.OpKind.INSERT_REMINDER, excOps.get(2).kind);
        assertEquals(501L, excOps.get(2).targetEventId);

        // Reversed end time relative to occurrence start rejected.
        MobileAssistantCalendarHelper.CalendarUpdateSpec badEndSpec = MobileAssistantCalendarHelper.validateEventUpdate(
                new JSONObject()
                        .put("id", "99@@1700000000000")
                        .put("endAtMs", 1_699_999_000_000L)
        );
        assertNotNull(badEndSpec);
        assertNull(MobileAssistantCalendarHelper.planEventUpdate(badEndSpec, masterNoExc));

        // Non-recurring reminder-only update uses ASSERT_EVENT_EXISTS + DELETE_REMINDERS + INSERT_REMINDER.
        MobileAssistantCalendarHelper.CalendarUpdateSpec remOnlySpec = MobileAssistantCalendarHelper.validateEventUpdate(
                new JSONObject().put("id", "42").put("alarmOffsetMinutes", 10)
        );
        assertNotNull(remOnlySpec);
        List<MobileAssistantCalendarHelper.PlannedOp> remOnlyOps =
                MobileAssistantCalendarHelper.planEventUpdate(remOnlySpec, null);
        assertNotNull(remOnlyOps);
        assertEquals(3, remOnlyOps.size());
        assertEquals(MobileAssistantCalendarHelper.OpKind.ASSERT_EVENT_EXISTS, remOnlyOps.get(0).kind);
        assertEquals(1, remOnlyOps.get(0).expectedCount);

        // Simulated transactional batch: failure on final INSERT_REMINDER preserves original event & reminders.
        final String[] committedTitle = { "Original Title" };
        final int[] committedReminderMinutes = { 30 };
        MobileAssistantCalendarHelper.CalendarUpdateSpec fullSpec = MobileAssistantCalendarHelper.validateEventUpdate(
                new JSONObject().put("id", "42").put("title", "New Title").put("alarmOffsetMinutes", 5)
        );
        List<MobileAssistantCalendarHelper.PlannedOp> fullOps =
                MobileAssistantCalendarHelper.planEventUpdate(fullSpec, null);
        MobileAssistantCalendarHelper.UpdateBatchResult failInsert =
                MobileAssistantCalendarHelper.executeUpdatePlan(fullOps, ops -> {
                    String stageTitle = committedTitle[0];
                    int stageRem = committedReminderMinutes[0];
                    // Stage step 0 (update) and step 1 (delete reminders), fail on step 2 (insert returns null URI).
                    stageTitle = ops.get(0).title;
                    stageRem = -1;
                    // Return null URI on final step -> batch must NOT commit.
                    if (stageTitle != null && stageRem == -1) {
                        return new MobileAssistantCalendarHelper.BatchOpResult[]{
                                new MobileAssistantCalendarHelper.BatchOpResult(false, 1),
                                new MobileAssistantCalendarHelper.BatchOpResult(false, 1),
                                new MobileAssistantCalendarHelper.BatchOpResult(false, 0),
                        };
                    }
                    return null;
                });
        assertFalse(failInsert.ok);
        assertEquals(MobileAssistantStore.ERROR_EXECUTION_FAILED, failInsert.errorCode);
        assertEquals("Original Title", committedTitle[0]);
        assertEquals(30, committedReminderMinutes[0]);

        // Throwing on final step also fails cleanly and preserves state.
        MobileAssistantCalendarHelper.UpdateBatchResult failThrow =
                MobileAssistantCalendarHelper.executeUpdatePlan(fullOps, ops -> {
                    throw new RuntimeException("reminder insert failed");
                });
        assertFalse(failThrow.ok);
        assertEquals(MobileAssistantStore.ERROR_EXECUTION_FAILED, failThrow.errorCode);
        assertEquals("Original Title", committedTitle[0]);
        assertEquals(30, committedReminderMinutes[0]);

        // Missing event (count=0 on UPDATE_EVENT) returns ERROR_NOT_FOUND.
        MobileAssistantCalendarHelper.UpdateBatchResult missingEvent =
                MobileAssistantCalendarHelper.executeUpdatePlan(fullOps, ops -> new MobileAssistantCalendarHelper.BatchOpResult[]{
                        new MobileAssistantCalendarHelper.BatchOpResult(false, 0),
                        new MobileAssistantCalendarHelper.BatchOpResult(false, 0),
                        new MobileAssistantCalendarHelper.BatchOpResult(true, 0),
                });
        assertFalse(missingEvent.ok);
        assertEquals(MobileAssistantStore.ERROR_NOT_FOUND, missingEvent.errorCode);
    }

    @Test
    public void store_scopedMutationsRejectAccountSwitchAndAbABAGenerationReuse() throws Exception {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());

        // Account A captures scopeA + genA.
        assertTrue(store.configureAuth("https://a.example.com", "u-a", "k-a"));
        String scopeA = store.getActiveScope();
        long genA = store.currentAccountGeneration();
        store.setCapabilityEnabled(MobileAssistantStore.CAP_ALARM, true);
        store.setCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS, true);
        store.saveAlarms(new JSONArray().put(new JSONObject().put("id", "alm_a")));
        store.saveReminders(new JSONArray().put(new JSONObject().put("id", "rem_a").put("completed", false)));

        // Switch to account B.
        assertTrue(store.configureAuth("https://b.example.com", "u-b", "k-b"));
        store.setCapabilityEnabled(MobileAssistantStore.CAP_ALARM, true);
        store.setCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS, true);
        store.saveAlarms(new JSONArray().put(new JSONObject().put("id", "alm_b")));
        store.saveReminders(new JSONArray().put(new JSONObject().put("id", "rem_b").put("completed", false)));

        // All stale scoped mutations from A must abort with scopeMismatch without touching B OR A.
        MobileAssistantStore.MutationResult almMut = store.mutateAlarmsScoped(scopeA, genA, cur -> {
            cur.put(new JSONObject());
            return cur;
        });
        assertTrue(almMut.scopeMismatch);
        assertFalse(almMut.applied);

        MobileAssistantStore.MutationResult remMut = store.mutateRemindersScoped(scopeA, genA, cur -> {
            cur.put(new JSONObject());
            return cur;
        });
        assertTrue(remMut.scopeMismatch);
        assertFalse(remMut.applied);

        JSONObject staleCreateAlm = MobileAssistantAlarmHelper.createAlarm(
                null, store, new JSONObject().put("kind", "countdown").put("durationSeconds", 60), scopeA, genA);
        assertFalse(staleCreateAlm.getBoolean("ok"));
        assertEquals(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, staleCreateAlm.getString("errorCode"));
        assertTrue(staleCreateAlm.getBoolean("skipReport"));

        JSONObject staleCancelAlm = MobileAssistantAlarmHelper.cancelAlarm(
                null, store, new JSONObject().put("id", "alm_b"), scopeA, genA);
        assertEquals(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, staleCancelAlm.getString("errorCode"));

        JSONObject staleCreateRem = MobileAssistantCalendarHelper.createReminder(
                null, store, new JSONObject().put("title", "Sneak into B"), scopeA, genA);
        assertEquals(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, staleCreateRem.getString("errorCode"));
        assertTrue(staleCreateRem.getBoolean("skipReport"));

        JSONObject staleCompleteRem = MobileAssistantCalendarHelper.completeReminder(
                null, store, new JSONObject().put("id", "rem_b"), scopeA, genA);
        assertEquals(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, staleCompleteRem.getString("errorCode"));

        JSONObject staleDeleteRem = MobileAssistantCalendarHelper.deleteReminder(
                null, store, new JSONObject().put("id", "rem_b"), scopeA, genA);
        assertEquals(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, staleDeleteRem.getString("errorCode"));

        // Verify B is completely untouched.
        assertEquals(1, store.loadAlarms().length());
        assertEquals("alm_b", store.loadAlarms().getJSONObject(0).getString("id"));
        assertEquals(1, store.loadReminders().length());
        assertEquals("rem_b", store.loadReminders().getJSONObject(0).getString("id"));
        assertFalse(store.loadReminders().getJSONObject(0).getBoolean("completed"));

        // Switch back A -> B -> A: same scope string, NEW generation -> stale (scopeA, genA) STILL rejected!
        assertTrue(store.configureAuth("https://a.example.com", "u-a", "k-a"));
        MobileAssistantStore.MutationResult abaMut = store.mutateAlarmsScoped(scopeA, genA, cur -> {
            cur.put(new JSONObject());
            return cur;
        });
        assertTrue(abaMut.scopeMismatch);
        assertEquals(1, store.loadAlarms().length());
        assertEquals("alm_a", store.loadAlarms().getJSONObject(0).getString("id"));
        assertEquals(1, store.loadReminders().length());
        assertEquals("rem_a", store.loadReminders().getJSONObject(0).getString("id"));
    }

    @Test
    public void calendarUpdatePlan_preservesRecurringDurationFromNullDtEndAndRfcDuration() throws Exception {
        // RFC 5545 duration parsing.
        assertEquals(Long.valueOf(3_600_000L), MobileAssistantCalendarHelper.parseRfc5545DurationMs("PT1H"));
        assertEquals(Long.valueOf(3_600_000L), MobileAssistantCalendarHelper.parseRfc5545DurationMs("P3600S"));
        assertEquals(Long.valueOf(5_400_000L), MobileAssistantCalendarHelper.parseRfc5545DurationMs("PT1H30M"));
        assertEquals(Long.valueOf(86_400_000L), MobileAssistantCalendarHelper.parseRfc5545DurationMs("P1D"));
        assertEquals(Long.valueOf(604_800_000L), MobileAssistantCalendarHelper.parseRfc5545DurationMs("P1W"));
        assertNull(MobileAssistantCalendarHelper.parseRfc5545DurationMs(""));
        assertNull(MobileAssistantCalendarHelper.parseRfc5545DurationMs("P"));
        assertNull(MobileAssistantCalendarHelper.parseRfc5545DurationMs("PT"));
        assertNull(MobileAssistantCalendarHelper.parseRfc5545DurationMs("-PT1H"));
        assertNull(MobileAssistantCalendarHelper.parseRfc5545DurationMs("invalid"));

        long occStart = 1_700_000_000_000L;

        // Weekly 1-hour meeting with NULL DTEND and DURATION=PT1H (exact Android Events schema).
        Long oneHourDuration = MobileAssistantCalendarHelper.resolveMasterDurationMs(
                null, null, 1_699_000_000_000L, null, "PT1H"
        );
        assertEquals(Long.valueOf(3_600_000L), oneHourDuration);

        MobileAssistantCalendarHelper.CalendarMasterSnapshot hourlyMaster =
                new MobileAssistantCalendarHelper.CalendarMasterSnapshot(
                        "Weekly Standup", oneHourDuration, false, "UTC", "Room 1", null, null
                );

        // Title-only edit must keep 1-hour duration, NOT collapse DTEND to DTSTART.
        MobileAssistantCalendarHelper.CalendarUpdateSpec titleOnly =
                MobileAssistantCalendarHelper.validateEventUpdate(
                        new JSONObject().put("id", "99@@" + occStart).put("title", "Renamed Standup")
                );
        List<MobileAssistantCalendarHelper.PlannedOp> titleOps =
                MobileAssistantCalendarHelper.planEventUpdate(titleOnly, hourlyMaster);
        assertNotNull(titleOps);
        assertEquals(2, titleOps.size());
        assertEquals(MobileAssistantCalendarHelper.OpKind.ASSERT_NO_EXCEPTION, titleOps.get(0).kind);
        assertEquals(0, titleOps.get(0).expectedCount);
        assertEquals(MobileAssistantCalendarHelper.OpKind.INSERT_EXCEPTION, titleOps.get(1).kind);
        assertEquals(Long.valueOf(occStart), titleOps.get(1).startAtMs);
        assertEquals(Long.valueOf(occStart + 3_600_000L), titleOps.get(1).endAtMs);

        // Reminder-only edit must also preserve 1-hour duration.
        MobileAssistantCalendarHelper.CalendarUpdateSpec remOnly =
                MobileAssistantCalendarHelper.validateEventUpdate(
                        new JSONObject().put("id", "99@@" + occStart).put("alarmOffsetMinutes", 10)
                );
        List<MobileAssistantCalendarHelper.PlannedOp> remOps =
                MobileAssistantCalendarHelper.planEventUpdate(remOnly, hourlyMaster);
        assertNotNull(remOps);
        assertEquals(3, remOps.size());
        assertEquals(MobileAssistantCalendarHelper.OpKind.ASSERT_NO_EXCEPTION, remOps.get(0).kind);
        assertEquals(Long.valueOf(occStart + 3_600_000L), remOps.get(1).endAtMs);
        assertEquals(1, remOps.get(2).backRefOpIndex);

        // All-day recurring instance with NULL DTEND and DURATION=P1D preserves full 24h duration.
        Long oneDayDuration = MobileAssistantCalendarHelper.resolveMasterDurationMs(
                null, null, 1_699_000_000_000L, null, "P1D"
        );
        assertEquals(Long.valueOf(86_400_000L), oneDayDuration);
        MobileAssistantCalendarHelper.CalendarMasterSnapshot allDayMaster =
                new MobileAssistantCalendarHelper.CalendarMasterSnapshot(
                        "Offsite", oneDayDuration, true, "UTC", null, null, null
                );
        List<MobileAssistantCalendarHelper.PlannedOp> allDayOps =
                MobileAssistantCalendarHelper.planEventUpdate(titleOnly, allDayMaster);
        assertNotNull(allDayOps);
        assertEquals(2, allDayOps.size());
        assertEquals(MobileAssistantCalendarHelper.OpKind.ASSERT_NO_EXCEPTION, allDayOps.get(0).kind);
        assertEquals(Long.valueOf(occStart + 86_400_000L), allDayOps.get(1).endAtMs);
        assertEquals(Boolean.TRUE, allDayOps.get(1).allDay);

        // Real CalendarContract.Instances (BEGIN, END) takes priority over DURATION (handles DST shifts).
        Long dstInstanceEnd = occStart + 3_600_000L + 3_600_000L; // 2h wall-clock fallback DST span
        Long dstDuration = MobileAssistantCalendarHelper.resolveMasterDurationMs(
                occStart, dstInstanceEnd, 1_699_000_000_000L, null, "PT1H"
        );
        assertEquals(Long.valueOf(7_200_000L), dstDuration);
        MobileAssistantCalendarHelper.CalendarMasterSnapshot dstMaster =
                new MobileAssistantCalendarHelper.CalendarMasterSnapshot(
                        "DST Sync", dstDuration, occStart, dstInstanceEnd, false, "America/New_York", null, null, null
                );
        List<MobileAssistantCalendarHelper.PlannedOp> dstOps =
                MobileAssistantCalendarHelper.planEventUpdate(titleOnly, dstMaster);
        assertNotNull(dstOps);
        assertEquals(2, dstOps.size());
        assertEquals(MobileAssistantCalendarHelper.OpKind.ASSERT_NO_EXCEPTION, dstOps.get(0).kind);
        assertEquals(dstInstanceEnd, dstOps.get(1).endAtMs);

        // Unresolvable duration (no Instances, null DTEND, null/invalid DURATION) refuses to write.
        assertNull(MobileAssistantCalendarHelper.resolveMasterDurationMs(
                null, null, 1_699_000_000_000L, null, null
        ));
        assertNull(MobileAssistantCalendarHelper.resolveMasterDurationMs(
                null, null, 1_699_000_000_000L, null, "BAD"
        ));
        MobileAssistantCalendarHelper.CalendarMasterSnapshot unknownMaster =
                new MobileAssistantCalendarHelper.CalendarMasterSnapshot(
                        "Broken Recurring", null, false, "UTC", null, null, null
                );
        assertNull(MobileAssistantCalendarHelper.planEventUpdate(titleOnly, unknownMaster));
    }

    @Test
    public void store_customDeviceNamePersistsTrimsBoundsEmojiAndResets() {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertNull(store.getCustomDeviceName());

        // CJK + emoji + surrounding whitespace.
        assertEquals("主力机 📱", store.setCustomDeviceName("  主力机 📱  "));
        assertEquals("主力机 📱", store.getCustomDeviceName());

        // Device-local: survives auth switches and logout.
        assertTrue(store.configureAuth("https://a.example.com", "u-a", "k-a"));
        assertEquals("主力机 📱", store.getCustomDeviceName());
        store.clearAuth();
        assertEquals("主力机 📱", store.getCustomDeviceName());

        // Bounded at 120 UTF-16 code units without splitting surrogate pair at boundary.
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < 119; i++) sb.append('a');
        sb.append("📱"); // surrogate pair spans indices 119 and 120
        String bounded = store.setCustomDeviceName(sb.toString());
        assertNotNull(bounded);
        assertEquals(119, bounded.length());
        assertFalse(Character.isHighSurrogate(bounded.charAt(bounded.length() - 1)));

        // Whitespace-only or null resets to hardware default.
        assertNull(store.setCustomDeviceName("   "));
        assertNull(store.getCustomDeviceName());
        assertEquals("Work", store.setCustomDeviceName("Work"));
        assertNull(store.setCustomDeviceName(null));
        assertNull(store.getCustomDeviceName());

        // Hardware default resolver fallback.
        assertEquals("Xiaomi 24069RA21C", MobileAssistantPlugin.resolveDefaultDeviceName("Xiaomi", "24069RA21C"));
        assertEquals("Android", MobileAssistantPlugin.resolveDefaultDeviceName("  ", null));
    }

    @Test
    public void deepLink_validatesAllowlistUpdatesDescriptionIdempotentlyAndPlansReminderLaunch() throws Exception {
        String sessionUrl = "imcodes://session/deck_proj_brain?serverId=srv-1";
        String httpsUrl = "https://app.im.codes/open?session=deck_proj_brain&serverId=srv-1";
        String updatedUrl = "imcodes://session/deck_other?serverId=srv-2";

        // Strict hierarchical allowlist (no implicit trimming).
        assertEquals(sessionUrl, MobileAssistantStore.normalizeDeepLinkUrl(sessionUrl));
        assertEquals(httpsUrl, MobileAssistantStore.normalizeDeepLinkUrl(httpsUrl));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("http://app.im.codes/open?session=a"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("https:example.org"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("imcodes:session/not-hierarchical"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("javascript:alert(1)"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("data:text/html,<h1>x</h1>"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("file:///etc/passwd"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("intent://scan/#Intent;scheme=zxing;end"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("https://user:pass@app.im.codes/open"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("https://@app.im.codes/open"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("imcodes://session/a\r\nb"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("https://example.org/\r\n"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("\nhttps://example.org/"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl(" https://example.org/"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("https://example.org/ "));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("imcodes://session/has space"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("\r\n"));
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl("   "));
        StringBuilder tooLong = new StringBuilder("https://app.im.codes/");
        for (int i = 0; i < MobileAssistantStore.MAX_URL_CHARS; i++) tooLong.append('a');
        assertNull(MobileAssistantStore.normalizeDeepLinkUrl(tooLong.toString()));

        // Invalid URL error code must be invalid_payload.
        assertEquals("invalid_payload", MobileAssistantStore.ERROR_INVALID_PAYLOAD);
        assertTrue(MobileAssistantCalendarHelper.isInvalidUrlField(new JSONObject().put("id", "42").put("url", "\r\n")));
        assertTrue(MobileAssistantCalendarHelper.isInvalidUrlField(new JSONObject().put("id", "42").put("url", "https://example.org/\r\n")));
        assertTrue(MobileAssistantCalendarHelper.isInvalidUrlField(new JSONObject().put("id", "42").put("url", "javascript:alert(1)")));
        assertFalse(MobileAssistantCalendarHelper.isInvalidUrlField(new JSONObject().put("id", "42").put("url", "")));
        assertFalse(MobileAssistantCalendarHelper.isInvalidUrlField(new JSONObject().put("id", "42").put("url", JSONObject.NULL)));

        // Description upsert: empty notes, append, idempotent repeat update, clear.
        assertEquals("IM.codes: " + sessionUrl,
                MobileAssistantCalendarHelper.upsertDeepLinkInDescription(null, sessionUrl));
        String appended = MobileAssistantCalendarHelper.upsertDeepLinkInDescription("Agenda line 1", sessionUrl);
        assertEquals("Agenda line 1\n\nIM.codes: " + sessionUrl, appended);
        assertEquals(sessionUrl, MobileAssistantCalendarHelper.extractDeepLinkFromDescription(appended));
        assertNull(MobileAssistantCalendarHelper.extractDeepLinkFromDescription("IM.codes: javascript:alert(1)"));

        // Ordinary user notes starting with "IM.codes: " MUST be preserved when updating or clearing URL.
        String ordinaryPrefixed = "IM.codes: 讨论下周计划\nIM.codes: javascript:alert(1)";
        assertFalse(MobileAssistantCalendarHelper.isValidDeepLinkMarkerLine("IM.codes: 讨论下周计划"));
        assertTrue(MobileAssistantCalendarHelper.isValidDeepLinkMarkerLine("IM.codes: " + sessionUrl));
        String withPrefixedAndLink = MobileAssistantCalendarHelper.upsertDeepLinkInDescription(ordinaryPrefixed, sessionUrl);
        assertEquals(ordinaryPrefixed + "\n\nIM.codes: " + sessionUrl, withPrefixedAndLink);
        assertEquals(ordinaryPrefixed, MobileAssistantCalendarHelper.upsertDeepLinkInDescription(withPrefixedAndLink, null));

        // Duplicate stale valid IM.codes marker lines collapse to one while preserving ordinary text.
        String dupDesc = "IM.codes: 讨论下周计划\nIM.codes: " + sessionUrl + "\nIM.codes: " + sessionUrl;
        String replaced = MobileAssistantCalendarHelper.upsertDeepLinkInDescription(dupDesc, updatedUrl);
        assertEquals("IM.codes: 讨论下周计划\n\nIM.codes: " + updatedUrl, replaced);
        assertEquals(updatedUrl, MobileAssistantCalendarHelper.extractDeepLinkFromDescription(replaced));
        assertEquals("IM.codes: 讨论下周计划", MobileAssistantCalendarHelper.upsertDeepLinkInDescription(replaced, null));

        // validateEventUpdate rejects invalid/CRLF URLs and whitespace-only strings.
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(
                new JSONObject().put("id", "42").put("url", "javascript:alert(1)")));
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(
                new JSONObject().put("id", "42").put("url", "\r\n")));
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(
                new JSONObject().put("id", "42").put("url", "   ")));
        assertNull(MobileAssistantCalendarHelper.validateEventUpdate(
                new JSONObject().put("id", "42").put("url", "https://example.org/\r\n")));

        // Optimistic ASSERT_DESCRIPTION precedes UPDATE_EVENT and preserves/clears deep links.
        MobileAssistantCalendarHelper.CalendarUpdateSpec notesOnlySpec =
                MobileAssistantCalendarHelper.validateEventUpdate(
                        new JSONObject().put("id", "42").put("notes", "New notes"));
        List<MobileAssistantCalendarHelper.PlannedOp> preservedOps =
                MobileAssistantCalendarHelper.planEventUpdate(notesOnlySpec, null, appended);
        assertEquals(2, preservedOps.size());
        assertEquals(MobileAssistantCalendarHelper.OpKind.ASSERT_DESCRIPTION, preservedOps.get(0).kind);
        assertEquals(appended, preservedOps.get(0).notes);
        assertEquals(MobileAssistantCalendarHelper.OpKind.UPDATE_EVENT, preservedOps.get(1).kind);
        assertEquals("New notes\n\nIM.codes: " + sessionUrl, preservedOps.get(1).notes);

        MobileAssistantCalendarHelper.CalendarUpdateSpec clearUrlSpec =
                MobileAssistantCalendarHelper.validateEventUpdate(
                        new JSONObject().put("id", "42").put("url", ""));
        assertTrue(clearUrlSpec.clearUrl);
        List<MobileAssistantCalendarHelper.PlannedOp> clearedOps =
                MobileAssistantCalendarHelper.planEventUpdate(clearUrlSpec, null, appended);
        assertEquals(MobileAssistantCalendarHelper.OpKind.ASSERT_DESCRIPTION, clearedOps.get(0).kind);
        assertEquals("Agenda line 1", clearedOps.get(1).notes);

        // New recurring exception with notes/url + reminder uses ASSERT_NO_EXCEPTION, ASSERT_DESCRIPTION, and backRefOpIndex == 2.
        MobileAssistantCalendarHelper.CalendarUpdateSpec occUrlSpec =
                MobileAssistantCalendarHelper.validateEventUpdate(
                        new JSONObject()
                                .put("id", "99@@1700000000000")
                                .put("url", updatedUrl)
                                .put("alarmOffsetMinutes", 10)
                );
        MobileAssistantCalendarHelper.CalendarMasterSnapshot occMaster =
                new MobileAssistantCalendarHelper.CalendarMasterSnapshot(
                        "Weekly", 3_600_000L, false, "UTC", null, ordinaryPrefixed, null
                );
        List<MobileAssistantCalendarHelper.PlannedOp> occOps =
                MobileAssistantCalendarHelper.planEventUpdate(occUrlSpec, occMaster, null);
        assertEquals(4, occOps.size());
        assertEquals(MobileAssistantCalendarHelper.OpKind.ASSERT_NO_EXCEPTION, occOps.get(0).kind);
        assertEquals(99L, occOps.get(0).targetEventId);
        assertEquals(Long.valueOf(1_700_000_000_000L), occOps.get(0).originalInstanceTime);
        assertEquals(0, occOps.get(0).expectedCount);
        assertEquals(MobileAssistantCalendarHelper.OpKind.ASSERT_DESCRIPTION, occOps.get(1).kind);
        assertEquals(MobileAssistantCalendarHelper.OpKind.INSERT_EXCEPTION, occOps.get(2).kind);
        assertEquals(ordinaryPrefixed + "\n\nIM.codes: " + updatedUrl, occOps.get(2).notes);
        assertEquals(MobileAssistantCalendarHelper.OpKind.INSERT_REMINDER, occOps.get(3).kind);
        assertEquals(2, occOps.get(3).backRefOpIndex);

        // Concurrent first-exception creation for the same recurring occurrence:
        // both requests read no existing exception and the same master description,
        // first inserts exception #1 (master unchanged), second MUST fail without creating a duplicate row.
        final String masterDescInitial = "N0\n\nIM.codes: " + sessionUrl;
        final List<String> insertedExceptions = new ArrayList<>();
        final List<Integer> reminderBackRefs = new ArrayList<>();
        MobileAssistantCalendarHelper.CalendarMasterSnapshot concurrentMaster =
                new MobileAssistantCalendarHelper.CalendarMasterSnapshot(
                        "Weekly", 3_600_000L, false, "UTC", null, masterDescInitial, null
                );
        MobileAssistantCalendarHelper.CalendarUpdateSpec occTxNotes =
                MobileAssistantCalendarHelper.validateEventUpdate(
                        new JSONObject().put("id", "99@@1700000000000").put("notes", "N1").put("alarmOffsetMinutes", 5)
                );
        MobileAssistantCalendarHelper.CalendarUpdateSpec occTxUrl =
                MobileAssistantCalendarHelper.validateEventUpdate(
                        new JSONObject().put("id", "99@@1700000000000").put("url", updatedUrl)
                );
        List<MobileAssistantCalendarHelper.PlannedOp> occOpsNotes =
                MobileAssistantCalendarHelper.planEventUpdate(occTxNotes, concurrentMaster, null);
        List<MobileAssistantCalendarHelper.PlannedOp> occOpsUrl =
                MobileAssistantCalendarHelper.planEventUpdate(occTxUrl, concurrentMaster, null);
        assertEquals(4, occOpsNotes.size());
        assertEquals(2, occOpsNotes.get(3).backRefOpIndex);
        MobileAssistantCalendarHelper.BatchRunner fakeExcDb = ops -> {
            MobileAssistantCalendarHelper.BatchOpResult[] out = new MobileAssistantCalendarHelper.BatchOpResult[ops.size()];
            for (int i = 0; i < ops.size(); i++) {
                MobileAssistantCalendarHelper.PlannedOp op = ops.get(i);
                if (op.kind == MobileAssistantCalendarHelper.OpKind.ASSERT_NO_EXCEPTION) {
                    if (insertedExceptions.size() != op.expectedCount) {
                        throw new android.content.OperationApplicationException("exception already exists");
                    }
                    out[i] = new MobileAssistantCalendarHelper.BatchOpResult(false, insertedExceptions.size());
                } else if (op.kind == MobileAssistantCalendarHelper.OpKind.ASSERT_DESCRIPTION) {
                    if (!masterDescInitial.equals(op.notes)) {
                        throw new android.content.OperationApplicationException("master description conflict");
                    }
                    out[i] = new MobileAssistantCalendarHelper.BatchOpResult(false, 1);
                } else if (op.kind == MobileAssistantCalendarHelper.OpKind.INSERT_EXCEPTION) {
                    insertedExceptions.add(op.notes);
                    out[i] = new MobileAssistantCalendarHelper.BatchOpResult(true, 1);
                } else if (op.kind == MobileAssistantCalendarHelper.OpKind.INSERT_REMINDER) {
                    assertEquals(MobileAssistantCalendarHelper.OpKind.INSERT_EXCEPTION, ops.get(op.backRefOpIndex).kind);
                    reminderBackRefs.add(op.backRefOpIndex);
                    out[i] = new MobileAssistantCalendarHelper.BatchOpResult(true, 1);
                }
            }
            return out;
        };
        assertTrue(MobileAssistantCalendarHelper.executeUpdatePlan(occOpsNotes, fakeExcDb).ok);
        assertEquals(1, insertedExceptions.size());
        assertEquals("N1\n\nIM.codes: " + sessionUrl, insertedExceptions.get(0));
        assertEquals(1, reminderBackRefs.size());
        assertEquals(Integer.valueOf(2), reminderBackRefs.get(0));
        MobileAssistantCalendarHelper.UpdateBatchResult excConflict =
                MobileAssistantCalendarHelper.executeUpdatePlan(occOpsUrl, fakeExcDb);
        assertFalse(excConflict.ok);
        assertEquals(MobileAssistantStore.ERROR_EXECUTION_FAILED, excConflict.errorCode);
        assertEquals(1, insertedExceptions.size());
        assertEquals("N1\n\nIM.codes: " + sessionUrl, insertedExceptions.get(0));

        // Non-throwing ASSERT_NO_EXCEPTION count mismatch also fails as conflict.
        MobileAssistantCalendarHelper.UpdateBatchResult excCountMismatch =
                MobileAssistantCalendarHelper.executeUpdatePlan(occOpsUrl, ops -> new MobileAssistantCalendarHelper.BatchOpResult[]{
                        new MobileAssistantCalendarHelper.BatchOpResult(false, 1),
                        new MobileAssistantCalendarHelper.BatchOpResult(false, 1),
                        new MobileAssistantCalendarHelper.BatchOpResult(true, 1),
                });
        assertFalse(excCountMismatch.ok);
        assertEquals(MobileAssistantStore.ERROR_EXECUTION_FAILED, excCountMismatch.errorCode);

        // Concurrent non-notes/url first-exception inserts (two title edits) are also guarded.
        MobileAssistantCalendarHelper.CalendarUpdateSpec occTitleA =
                MobileAssistantCalendarHelper.validateEventUpdate(
                        new JSONObject().put("id", "99@@1700000000000").put("title", "Title A")
                );
        MobileAssistantCalendarHelper.CalendarUpdateSpec occTitleB =
                MobileAssistantCalendarHelper.validateEventUpdate(
                        new JSONObject().put("id", "99@@1700000000000").put("title", "Title B")
                );
        final List<String> titleExceptions = new ArrayList<>();
        MobileAssistantCalendarHelper.BatchRunner fakeTitleExcDb = ops -> {
            MobileAssistantCalendarHelper.BatchOpResult[] out = new MobileAssistantCalendarHelper.BatchOpResult[ops.size()];
            for (int i = 0; i < ops.size(); i++) {
                MobileAssistantCalendarHelper.PlannedOp op = ops.get(i);
                if (op.kind == MobileAssistantCalendarHelper.OpKind.ASSERT_NO_EXCEPTION) {
                    if (titleExceptions.size() != op.expectedCount) {
                        throw new android.content.OperationApplicationException("exception already exists");
                    }
                    out[i] = new MobileAssistantCalendarHelper.BatchOpResult(false, 0);
                } else if (op.kind == MobileAssistantCalendarHelper.OpKind.INSERT_EXCEPTION) {
                    titleExceptions.add(op.title);
                    out[i] = new MobileAssistantCalendarHelper.BatchOpResult(true, 1);
                }
            }
            return out;
        };
        assertTrue(MobileAssistantCalendarHelper.executeUpdatePlan(
                MobileAssistantCalendarHelper.planEventUpdate(occTitleA, concurrentMaster, null),
                fakeTitleExcDb
        ).ok);
        MobileAssistantCalendarHelper.UpdateBatchResult titleConflict =
                MobileAssistantCalendarHelper.executeUpdatePlan(
                        MobileAssistantCalendarHelper.planEventUpdate(occTitleB, concurrentMaster, null),
                        fakeTitleExcDb
                );
        assertFalse(titleConflict.ok);
        assertEquals(MobileAssistantStore.ERROR_EXECUTION_FAILED, titleConflict.errorCode);
        assertEquals(1, titleExceptions.size());
        assertEquals("Title A", titleExceptions.get(0));

        // Interleaved concurrent notes & url updates: second update fails conflict without clobbering first.
        final String[] liveDesc = { "N0\n\nIM.codes: " + sessionUrl };
        MobileAssistantCalendarHelper.CalendarUpdateSpec txNotes =
                MobileAssistantCalendarHelper.validateEventUpdate(new JSONObject().put("id", "42").put("notes", "N1"));
        MobileAssistantCalendarHelper.CalendarUpdateSpec txUrl =
                MobileAssistantCalendarHelper.validateEventUpdate(new JSONObject().put("id", "42").put("url", updatedUrl));
        List<MobileAssistantCalendarHelper.PlannedOp> opsNotes =
                MobileAssistantCalendarHelper.planEventUpdate(txNotes, null, liveDesc[0]);
        List<MobileAssistantCalendarHelper.PlannedOp> opsUrl =
                MobileAssistantCalendarHelper.planEventUpdate(txUrl, null, liveDesc[0]);
        MobileAssistantCalendarHelper.BatchRunner fakeDb = ops -> {
            MobileAssistantCalendarHelper.BatchOpResult[] out = new MobileAssistantCalendarHelper.BatchOpResult[ops.size()];
            for (int i = 0; i < ops.size(); i++) {
                MobileAssistantCalendarHelper.PlannedOp op = ops.get(i);
                if (op.kind == MobileAssistantCalendarHelper.OpKind.ASSERT_DESCRIPTION) {
                    boolean match = op.notes == null ? liveDesc[0] == null : op.notes.equals(liveDesc[0]);
                    if (!match) {
                        throw new android.content.OperationApplicationException("description conflict");
                    }
                    out[i] = new MobileAssistantCalendarHelper.BatchOpResult(false, 1);
                } else if (op.kind == MobileAssistantCalendarHelper.OpKind.UPDATE_EVENT) {
                    liveDesc[0] = op.notes;
                    out[i] = new MobileAssistantCalendarHelper.BatchOpResult(false, 1);
                }
            }
            return out;
        };
        assertTrue(MobileAssistantCalendarHelper.executeUpdatePlan(opsNotes, fakeDb).ok);
        assertEquals("N1\n\nIM.codes: " + sessionUrl, liveDesc[0]);
        MobileAssistantCalendarHelper.UpdateBatchResult conflict =
                MobileAssistantCalendarHelper.executeUpdatePlan(opsUrl, fakeDb);
        assertFalse(conflict.ok);
        assertEquals(MobileAssistantStore.ERROR_EXECUTION_FAILED, conflict.errorCode);
        assertEquals("N1\n\nIM.codes: " + sessionUrl, liveDesc[0]);

        // Causal reminder persistence test: createReminder -> fresh store -> listReminders -> planReminderLaunch.
        InMemoryBacking backing = new InMemoryBacking();
        MobileAssistantStore store1 = new MobileAssistantStore(backing);
        assertTrue(store1.configureAuth("https://srv.example.com", "u-rem", "k-rem"));
        store1.setCapabilityEnabled(MobileAssistantStore.CAP_REMINDERS, true);

        JSONObject createWithUrl = MobileAssistantCalendarHelper.createReminder(
                null,
                store1,
                new JSONObject().put("title", "Follow up").put("url", sessionUrl)
        );
        assertTrue(createWithUrl.getBoolean("ok"));

        JSONObject createBadUrl = MobileAssistantCalendarHelper.createReminder(
                null,
                store1,
                new JSONObject().put("title", "Bad").put("url", "javascript:alert(1)")
        );
        assertFalse(createBadUrl.getBoolean("ok"));
        assertEquals("invalid_payload", createBadUrl.getString("errorCode"));

        JSONObject createLegacy = MobileAssistantCalendarHelper.createReminder(
                null,
                store1,
                new JSONObject().put("title", "Legacy reminder")
        );
        assertTrue(createLegacy.getBoolean("ok"));

        // Reconstruct store over the same backing store to prove real persistence.
        MobileAssistantStore store2 = new MobileAssistantStore(backing);
        JSONObject listed = MobileAssistantCalendarHelper.listReminders(store2, new JSONObject());
        assertTrue(listed.getBoolean("ok"));
        JSONArray reminders = listed.getJSONObject("data").getJSONArray("reminders");
        assertEquals(2, reminders.length());

        JSONObject persistedWithUrl = null;
        JSONObject persistedLegacy = null;
        for (int i = 0; i < reminders.length(); i++) {
            JSONObject item = reminders.getJSONObject(i);
            if ("Follow up".equals(item.getString("title"))) persistedWithUrl = item;
            else if ("Legacy reminder".equals(item.getString("title"))) persistedLegacy = item;
        }
        assertNotNull(persistedWithUrl);
        assertNotNull(persistedLegacy);

        String resolvedUrl = MobileAssistantCalendarHelper.resolveReminderLaunchUrl(persistedWithUrl);
        assertEquals(sessionUrl, resolvedUrl);
        MobileAssistantCalendarHelper.ReminderLaunchSpec imcodesLaunch =
                MobileAssistantCalendarHelper.planReminderLaunch(resolvedUrl, "com.im.codes");
        assertTrue(imcodesLaunch.isDeepLink);
        assertEquals(sessionUrl, imcodesLaunch.uri);
        assertEquals("com.im.codes", imcodesLaunch.scopedPackage);

        MobileAssistantCalendarHelper.ReminderLaunchSpec httpsLaunch =
                MobileAssistantCalendarHelper.planReminderLaunch(httpsUrl, "com.im.codes");
        assertTrue(httpsLaunch.isDeepLink);
        assertEquals(httpsUrl, httpsLaunch.uri);
        assertNull(httpsLaunch.scopedPackage);

        assertNull(MobileAssistantCalendarHelper.resolveReminderLaunchUrl(persistedLegacy));
        MobileAssistantCalendarHelper.ReminderLaunchSpec legacyLaunch =
                MobileAssistantCalendarHelper.planReminderLaunch(
                        MobileAssistantCalendarHelper.resolveReminderLaunchUrl(persistedLegacy),
                        "com.im.codes"
                );
        assertFalse(legacyLaunch.isDeepLink);
        assertNull(legacyLaunch.uri);
    }

    @Test
    public void store_preventsStaleReverseGeocodeAndOlderFixesFromOverwritingNewerCachedLocation() throws Exception {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertTrue(store.configureAuth("https://srv.example.com", "u-loc", "k-loc"));
        String scope = store.getActiveScope();
        long gen = store.currentAccountGeneration();

        // 1. Background fix A saved without address.
        JSONObject fixA = new JSONObject()
                .put("latitude", 30.2000)
                .put("longitude", 120.1000)
                .put("timestampMs", 1_000L);
        assertTrue(store.saveCachedLocation(fixA, scope, gen));

        // 2. While A is reverse-geocoding, newer foreground fix B arrives and is saved.
        JSONObject fixB = new JSONObject()
                .put("latitude", 31.2350)
                .put("longitude", 121.5060)
                .put("timestampMs", 2_000L)
                .put("locality", "Shanghai")
                .put("address", "上海市浦东新区世纪大道100号");
        assertTrue(store.saveCachedLocation(fixB, scope, gen));

        // 3. Stale fix A finishes reverse-geocoding late -> MUST NOT overwrite B.
        JSONObject fixAEnriched = new JSONObject()
                .put("latitude", 30.2000)
                .put("longitude", 120.1000)
                .put("timestampMs", 1_000L)
                .put("locality", "Hangzhou")
                .put("address", "浙江省杭州市西湖区文一西路969号");
        assertFalse(store.enrichCachedLocationIfSameFix(fixAEnriched, scope, gen));
        assertFalse(store.saveCachedLocation(fixAEnriched, scope, gen));
        JSONObject cached = store.loadCachedLocation(scope);
        assertNotNull(cached);
        assertEquals(2_000L, cached.getLong("timestampMs"));
        assertEquals(31.2350, cached.getDouble("latitude"), 1e-6);
        assertEquals("上海市浦东新区世纪大道100号", cached.getString("address"));

        // 4. Same-fix enrichment without place metadata MUST NOT erase existing address.
        JSONObject fixBEmpty = new JSONObject()
                .put("latitude", 31.2350)
                .put("longitude", 121.5060)
                .put("timestampMs", 2_000L);
        assertFalse(store.enrichCachedLocationIfSameFix(fixBEmpty, scope, gen));
        assertEquals("上海市浦东新区世纪大道100号", store.loadCachedLocation(scope).getString("address"));

        // 5. Same-fix enrichment succeeds when fix C is still stored without place metadata.
        JSONObject fixC = new JSONObject()
                .put("latitude", 32.0600)
                .put("longitude", 118.7960)
                .put("timestampMs", 3_000L);
        assertTrue(store.saveCachedLocation(fixC, scope, gen));
        JSONObject fixCEnriched = new JSONObject()
                .put("latitude", 32.0600)
                .put("longitude", 118.7960)
                .put("timestampMs", 3_000L)
                .put("locality", "Nanjing")
                .put("address", "江苏省南京市鼓楼区中山北路1号");
        assertTrue(store.enrichCachedLocationIfSameFix(fixCEnriched, scope, gen));
        assertEquals("江苏省南京市鼓楼区中山北路1号", store.loadCachedLocation(scope).getString("address"));

        // 6. Re-saving pure coordinates for the EXACT same fix MUST preserve cached address & locality
        //    and return the merged snapshot for foreground callers / background uploads.
        JSONObject fixCCoordsOnly = new JSONObject()
                .put("latitude", 32.0600)
                .put("longitude", 118.7960)
                .put("timestampMs", 3_000L);
        JSONObject savedSameCoords = store.saveAndMergeCachedLocation(fixCCoordsOnly, scope, gen);
        assertNotNull(savedSameCoords);
        assertEquals("江苏省南京市鼓楼区中山北路1号", savedSameCoords.getString("address"));
        assertEquals("Nanjing", savedSameCoords.getString("locality"));
        assertEquals("江苏省南京市鼓楼区中山北路1号", store.loadCachedLocation(scope).getString("address"));

        JSONObject mergedForUpload = store.mergeCachedLocationIfSameFix(fixCCoordsOnly, scope, gen);
        assertNotNull(mergedForUpload);
        assertEquals("江苏省南京市鼓楼区中山北路1号", mergedForUpload.getString("address"));
        assertEquals("Nanjing", mergedForUpload.getString("locality"));

        // 7. Same-fix city-only save OR enrichment MUST preserve existing street address while updating locality.
        JSONObject fixCCityOnly = new JSONObject()
                .put("latitude", 32.0600)
                .put("longitude", 118.7960)
                .put("timestampMs", 3_000L)
                .put("locality", "南京市");
        assertTrue(store.enrichCachedLocationIfSameFix(fixCCityOnly, scope, gen));
        JSONObject afterCityEnrich = store.loadCachedLocation(scope);
        assertEquals("江苏省南京市鼓楼区中山北路1号", afterCityEnrich.getString("address"));
        assertEquals("南京市", afterCityEnrich.getString("locality"));

        JSONObject fixCCityOnlyBlankAddr = new JSONObject()
                .put("latitude", 32.0600)
                .put("longitude", 118.7960)
                .put("timestampMs", 3_000L)
                .put("locality", "Nanjing")
                .put("address", "   ");
        JSONObject savedCityOnly = store.saveAndMergeCachedLocation(fixCCityOnlyBlankAddr, scope, gen);
        assertNotNull(savedCityOnly);
        assertEquals("江苏省南京市鼓楼区中山北路1号", savedCityOnly.getString("address"));
        assertEquals("Nanjing", savedCityOnly.getString("locality"));

        // 8. Different coordinates at the same timestamp MUST NOT inherit the old street address.
        JSONObject fixCSameTsDiffCoords = new JSONObject()
                .put("latitude", 32.0700)
                .put("longitude", 118.8000)
                .put("timestampMs", 3_000L);
        JSONObject savedDiffCoords = store.saveAndMergeCachedLocation(fixCSameTsDiffCoords, scope, gen);
        assertNotNull(savedDiffCoords);
        assertFalse(savedDiffCoords.has("address"));
        assertFalse(savedDiffCoords.has("locality"));
        assertFalse(store.loadCachedLocation(scope).has("address"));

        // 9. Newer fix with coordinates only MUST NOT inherit previous location's address.
        JSONObject fixD = new JSONObject()
                .put("latitude", 39.9042)
                .put("longitude", 116.4074)
                .put("timestampMs", 4_000L)
                .put("locality", "Beijing");
        JSONObject savedD = store.saveAndMergeCachedLocation(fixD, scope, gen);
        assertNotNull(savedD);
        assertFalse(savedD.has("address"));
        assertEquals("Beijing", savedD.getString("locality"));
    }
}
