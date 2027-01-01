package com.im.codes;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class MobileAssistantSmsTest {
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

    private static final class FakeInboxSource implements MobileAssistantSmsHelper.SmsInboxSource {
        final List<MobileAssistantSmsHelper.SmsMessageRecord> rows = new ArrayList<>();
        boolean unavailable = false;

        @Override
        public long getMaxInboxId() {
            if (unavailable) return -1L;
            long max = 0L;
            for (MobileAssistantSmsHelper.SmsMessageRecord r : rows) {
                if (r.id > max) max = r.id;
            }
            return max;
        }

        @Override
        public List<MobileAssistantSmsHelper.SmsMessageRecord> queryInbox(
                Long sinceId,
                Long sinceMs,
                Long untilMs,
                String senderFilter,
                String queryFilter,
                int maxScanLimit,
                boolean ascending) {
            if (unavailable) {
                throw new RuntimeException("provider_unavailable");
            }
            List<MobileAssistantSmsHelper.SmsMessageRecord> copy = new ArrayList<>(rows);
            copy.sort(ascending
                    ? Comparator.comparingLong(r -> r.id)
                    : (a, b) -> Long.compare(b.id, a.id));
            List<MobileAssistantSmsHelper.SmsMessageRecord> out = new ArrayList<>();
            for (MobileAssistantSmsHelper.SmsMessageRecord r : copy) {
                if (sinceId != null && r.id <= sinceId) continue;
                if (sinceMs != null && r.receivedAtMs < sinceMs) continue;
                if (untilMs != null && r.receivedAtMs > untilMs) continue;
                if (senderFilter != null) {
                    String ns = MobileAssistantSmsHelper.normalizeSender(r.sender);
                    String nf = MobileAssistantSmsHelper.normalizeSender(senderFilter);
                    if (!r.sender.toLowerCase().contains(senderFilter) && (nf.isEmpty() || !ns.contains(nf))) continue;
                }
                if (queryFilter != null
                        && !r.sender.toLowerCase().contains(queryFilter)
                        && !r.body.toLowerCase().contains(queryFilter)) continue;
                out.add(r);
                if (out.size() >= maxScanLimit) break;
            }
            return out;
        }
    }

    private static MobileAssistantSmsHelper.SmsMessageRecord sms(long id, String sender, String body, long ts) {
        return new MobileAssistantSmsHelper.SmsMessageRecord(id, Long.toString(id), sender, body, ts);
    }

    @Test
    public void otpFilter_blocksVerificationCodesAndAllowsBankAndParcelAlerts() {
        // Allowed: normal bank transaction alerts (CN/EN).
        assertFalse(MobileAssistantSmsHelper.isLikelyOtpSms("95555", "【招商银行】您尾号1234的账户01月02日入账人民币50000.00元，余额123456.78元。"));
        assertFalse(MobileAssistantSmsHelper.isLikelyOtpSms("95588", "【工商银行】您尾号5678卡转出1000.00元，余额8000.00元。"));
        assertFalse(MobileAssistantSmsHelper.isLikelyOtpSms("Chase", "Your Chase checking account *1234 received a deposit of $2,500.00. Balance: $8,120.50."));

        // Allowed: parcel pickup codes (CN/EN).
        assertFalse(MobileAssistantSmsHelper.isLikelyOtpSms("10690", "【菜鸟驿站】您的取件码为 1-2-3456，请凭码到A区货架取件。"));
        assertFalse(MobileAssistantSmsHelper.isLikelyOtpSms("10691", "【丰巢】凭提货码882910到快递柜取件。"));
        assertFalse(MobileAssistantSmsHelper.isLikelyOtpSms("Amazon", "Amazon Locker: your pickup code is 482910."));

        // Allowed: flight / billing reminders.
        assertFalse(MobileAssistantSmsHelper.isLikelyOtpSms("AirChina", "【航空】您预订的CA1234航班将于08:30起飞，登机口A12。"));

        // Blocked: CN/EN/JA/KO OTP codes.
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("95555", "【支付宝】验证码 482910，您正在登录，15分钟内有效，请勿泄露。"));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("10692", "【微信】动态密码：928374，用于账号安全验证。"));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("10693", "【美团】校验码 512034，用于重置密码。"));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("10694", "【腾讯】您的登录码为 771234。"));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("Auth", "Your verification code is 482910. Do not share it."));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("Auth", "Use OTP 123456 to sign in to your account."));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("Auth", "Your one-time password is 998877."));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("Auth", "Your 2FA security code is 654321."));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("Auth", "123456 is your login code."));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("Auth", "Your code is 482910"));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("JP", "認証コードは 482910 です。"));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("KR", "[IM] 인증번호 482910 를 입력하세요."));

        // Blocked: mixed OTP + bank or mixed OTP + parcel wording.
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("95555", "【招商银行】您尾号1234的账户转出1000元，验证码 839201，切勿泄露。"));
        assertTrue(MobileAssistantSmsHelper.isLikelyOtpSms("10690", "【菜鸟驿站】您的登录验证码 482910，取件码 1-2-3456。"));
    }

    @Test
    public void evaluateSmsFilter_enforcesPrecedenceNormalizationAndFailClosedWhitelist() {
        assertEquals("95555", MobileAssistantSmsHelper.normalizeSender("+86 95555"));
        assertEquals("95555", MobileAssistantSmsHelper.normalizeSender("86-(955-55)"));
        assertEquals("13800138000", MobileAssistantSmsHelper.normalizeSender("+86 138-0013-8000"));

        // Unknown mode falls back to blacklist, blockOtp defaults true.
        MobileAssistantSmsHelper.SmsFilterConfig fallback = new MobileAssistantSmsHelper.SmsFilterConfig(
                "weird", true, null, null, null, null
        );
        assertEquals(MobileAssistantSmsHelper.FILTER_MODE_BLACKLIST, fallback.filterMode);

        // Empty whitelist fails closed.
        MobileAssistantSmsHelper.SmsFilterConfig emptyWhitelist = new MobileAssistantSmsHelper.SmsFilterConfig(
                "whitelist", true, Collections.emptyList(), Collections.emptyList(), Collections.emptyList(), Collections.emptyList()
        );
        assertEquals(
                MobileAssistantSmsHelper.FilterDecision.DROP_NOT_ALLOWED,
                MobileAssistantSmsHelper.evaluateSmsFilter("95555", "入账5000元", emptyWhitelist)
        );

        // Whitelist with allowSenders/allowKeywords + deny beats allow + OTP beats everything.
        MobileAssistantSmsHelper.SmsFilterConfig wl = new MobileAssistantSmsHelper.SmsFilterConfig(
                "whitelist",
                true,
                Arrays.asList("95555"),
                Arrays.asList("取件码"),
                Arrays.asList("+86 10690-8888"),
                Arrays.asList("退订")
        );
        assertEquals(
                MobileAssistantSmsHelper.FilterDecision.ALLOW,
                MobileAssistantSmsHelper.evaluateSmsFilter("+86 95555", "【招商银行】入账5000元", wl)
        );
        assertEquals(
                MobileAssistantSmsHelper.FilterDecision.ALLOW,
                MobileAssistantSmsHelper.evaluateSmsFilter("106999", "您的取件码为1-2-3456", wl)
        );
        assertEquals(
                MobileAssistantSmsHelper.FilterDecision.DROP_NOT_ALLOWED,
                MobileAssistantSmsHelper.evaluateSmsFilter("106888", "限时特惠全场5折", wl)
        );
        // Deny sender beats allow keyword.
        assertEquals(
                MobileAssistantSmsHelper.FilterDecision.DROP_DENY_SENDER,
                MobileAssistantSmsHelper.evaluateSmsFilter("106908888", "您的取件码为1-2-3456", wl)
        );
        // Deny keyword beats allow sender.
        assertEquals(
                MobileAssistantSmsHelper.FilterDecision.DROP_DENY_KEYWORD,
                MobileAssistantSmsHelper.evaluateSmsFilter("+86 95555", "【招商银行】活动推广，回T退订", wl)
        );
        // OTP beats allow sender.
        assertEquals(
                MobileAssistantSmsHelper.FilterDecision.DROP_OTP,
                MobileAssistantSmsHelper.evaluateSmsFilter("+86 95555", "【招商银行】验证码 123456", wl)
        );
    }

    @Test
    public void smsFilterConfig_boundsListSizeAndItemLength() {
        List<String> tooMany = new ArrayList<>();
        for (int i = 0; i < 80; i++) {
            tooMany.add("item_" + i + "_" + "abcdefghijabcdefghijabcdefghijabcdefghijabcdefghijabcdefghijabcdefghij");
        }
        MobileAssistantSmsHelper.SmsFilterConfig cfg = new MobileAssistantSmsHelper.SmsFilterConfig(
                "blacklist", true, tooMany, null, null, null
        );
        assertEquals(MobileAssistantSmsHelper.MAX_FILTER_LIST_ITEMS, cfg.allowSenders.size());
        for (String item : cfg.allowSenders) {
            assertTrue(item.length() <= MobileAssistantSmsHelper.MAX_FILTER_ITEM_CHARS);
        }
    }

    @Test
    public void reassembleMultipartSms_combinesPdusBySenderAndPreservesEarliestTimestamp() {
        List<MobileAssistantSmsHelper.SmsPduPart> parts = Arrays.asList(
                new MobileAssistantSmsHelper.SmsPduPart("95555", "【招商银行】您尾号1234", 1_700_000_010_000L),
                new MobileAssistantSmsHelper.SmsPduPart("10690", "【菜鸟驿站】取件码1-2-34", 1_700_000_020_000L),
                new MobileAssistantSmsHelper.SmsPduPart("95555", "的账户入账5000.00元。", 1_700_000_005_000L)
        );
        List<MobileAssistantSmsHelper.SmsMessageRecord> merged = MobileAssistantSmsHelper.reassembleMultipartSms(parts);
        assertEquals(2, merged.size());
        assertEquals("95555", merged.get(0).sender);
        assertEquals("【招商银行】您尾号1234的账户入账5000.00元。", merged.get(0).body);
        assertEquals(1_700_000_005_000L, merged.get(0).receivedAtMs);
        assertTrue(merged.get(0).sourceMsgId.startsWith("pdu:"));
        assertEquals("10690", merged.get(1).sender);
        assertEquals("【菜鸟驿站】取件码1-2-34", merged.get(1).body);
    }

    @Test
    public void listSms_enforcesOnDeviceOtpShieldWhitelistAndByteCapTruncation() throws Exception {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertTrue(store.configureAuth("https://sms.example.com", "u1", "k1"));
        String scope = store.getActiveScope();
        long gen = store.currentAccountGeneration();
        store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
        assertTrue(store.isSmsBlockOtp());

        FakeInboxSource inbox = new FakeInboxSource();
        inbox.rows.add(sms(1, "95555", "【招商银行】入账1000元", 1_000L));
        inbox.rows.add(sms(2, "95555", "【招商银行】验证码 123456", 2_000L));
        inbox.rows.add(sms(3, "10690", "【菜鸟驿站】取件码 9-8-7654", 3_000L));
        inbox.rows.add(sms(4, "10688", "【广告】商场满减回T退订", 4_000L));

        // Caller attempts includeOtp=true while device shield is ON -> OTP MUST still be blocked.
        JSONObject reqBypass = new JSONObject().put("includeOtp", true).put("sinceId", "0");
        JSONObject resBlocked = MobileAssistantSmsHelper.listSms(store, inbox, reqBypass, scope, gen);
        assertTrue(resBlocked.getBoolean("ok"));
        JSONObject dataBlocked = resBlocked.getJSONObject("data");
        assertEquals(3, dataBlocked.getJSONArray("messages").length());
        assertEquals(1, dataBlocked.getInt("filteredOtpCount"));
        assertEquals(0, dataBlocked.getInt("filteredByFilterCount"));
        assertEquals("4", dataBlocked.getString("maxSourceId"));

        // Enable whitelist (only 95555 & 取件码) and keep blockOtp=true -> ad dropped as filteredByFilterCount=1.
        store.setSmsFilter(new MobileAssistantSmsHelper.SmsFilterConfig(
                "whitelist", true, Collections.singletonList("95555"), Collections.singletonList("取件码"), null, null
        ));
        JSONObject resWl = MobileAssistantSmsHelper.listSms(store, inbox, reqBypass, scope, gen);
        assertTrue(resWl.getBoolean("ok"));
        JSONObject dataWl = resWl.getJSONObject("data");
        assertEquals(2, dataWl.getJSONArray("messages").length());
        assertEquals(1, dataWl.getInt("filteredOtpCount"));
        assertEquals(1, dataWl.getInt("filteredByFilterCount"));

        // When user disables on-device shield AND caller passes includeOtp=true -> OTP returned.
        store.setSmsBlockOtp(false);
        JSONObject resAllowed = MobileAssistantSmsHelper.listSms(store, inbox, reqBypass, scope, gen);
        assertTrue(resAllowed.getBoolean("ok"));
        assertEquals(3, resAllowed.getJSONObject("data").getJSONArray("messages").length());
        assertEquals(0, resAllowed.getJSONObject("data").getInt("filteredOtpCount"));
        assertEquals(1, resAllowed.getJSONObject("data").getInt("filteredByFilterCount"));

        // Reset filter to default blacklist for byte-cap truncation test.
        store.setSmsFilter(MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig());
        FakeInboxSource bigInbox = new FakeInboxSource();
        StringBuilder bodyBuf = new StringBuilder();
        for (int i = 0; i < 650; i++) bodyBuf.append("中文短信");
        String longBody = MobileAssistantSmsHelper.truncateSafe(bodyBuf.toString(), MobileAssistantSmsHelper.MAX_BODY_CHARS);
        for (int i = 1; i <= 25; i++) {
            bigInbox.rows.add(sms(i, "95555", longBody, i * 1000L));
        }
        JSONObject bigRes = MobileAssistantSmsHelper.listSms(
                store,
                bigInbox,
                new JSONObject().put("sinceId", "0").put("limit", 50),
                scope,
                gen
        );
        assertTrue(bigRes.getBoolean("ok"));
        JSONObject bigData = bigRes.getJSONObject("data");
        assertTrue(bigData.getBoolean("truncated"));
        assertTrue(MobileAssistantStore.encodedBytes(bigData) <= MobileAssistantStore.SAFE_RESULT_BYTES);
        JSONArray returned = bigData.getJSONArray("messages");
        assertTrue(returned.length() > 0 && returned.length() < 25);
        assertEquals(
                returned.getJSONObject(returned.length() - 1).getString("sourceMsgId"),
                bigData.getString("maxSourceId")
        );
    }

    @Test
    public void syncIncremental_filtersLocallyWithoutPostRetriesOn500RefreshesFilterAndWipesOnAccountSwitch() throws Exception {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertTrue(store.configureAuth("https://sms.example.com", "alice", "key-alice"));
        String scopeA = store.getActiveScope();
        long genA = store.currentAccountGeneration();
        store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);

        FakeInboxSource inbox = new FakeInboxSource();
        inbox.rows.add(sms(50, "95555", "历史入账1", 100L));
        inbox.rows.add(sms(100, "95555", "历史入账2", 200L));

        AtomicInteger postCalls = new AtomicInteger(0);
        AtomicInteger getCalls = new AtomicInteger(0);
        AtomicInteger nextGetStatus = new AtomicInteger(404);
        AtomicReference<String> nextGetBody = new AtomicReference<>("");
        List<String> postedBodies = Collections.synchronizedList(new ArrayList<>());
        AtomicInteger nextStatus = new AtomicInteger(200);
        AtomicReference<String> expectedApiKey = new AtomicReference<>("key-alice");
        MobileAssistantSmsHelper.SmsIngestTransport transport = new MobileAssistantSmsHelper.SmsIngestTransport() {
            @Override
            public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                assertTrue(url.contains("/api/mobile-assistant/sms/filter?deviceId="));
                assertEquals(expectedApiKey.get(), apiKey);
                getCalls.incrementAndGet();
                return new MobileAssistantBackgroundRunner.HttpResponse(nextGetStatus.get(), nextGetBody.get());
            }

            @Override
            public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                assertTrue(url.endsWith("/api/mobile-assistant/sms/ingest"));
                assertEquals(expectedApiKey.get(), apiKey);
                postCalls.incrementAndGet();
                postedBodies.add(jsonBody);
                int code = nextStatus.get();
                return new MobileAssistantBackgroundRunner.HttpResponse(
                        code,
                        code == 200 ? "{\"accepted\":2,\"duplicates\":0}" : "{\"error\":\"boom\"}"
                );
            }
        };

        // First enable seeds watermark to 100 without bulk-uploading history (404 on filter keeps local default).
        MobileAssistantSmsHelper.SmsSyncResult seedRes = MobileAssistantSmsHelper.syncIncrementalToServer(
                store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scopeA, genA
        );
        assertTrue(seedRes.ok);
        assertTrue(seedRes.seededInitialWatermark);
        assertEquals(100L, seedRes.lastSyncedSmsId);
        assertEquals(100L, store.getLastSyncedSmsId());
        assertEquals(0, postCalls.get());
        assertEquals(1, getCalls.get());
        assertTrue(store.getSmsFilterConfig().blockOtp);

        // Messages 101 (bank), 102 (OTP), 103 (parcel), 104 (spam) arrive while app is killed.
        inbox.rows.add(sms(101, "+86 95555", "【招商银行】入账8000元", 300L));
        inbox.rows.add(sms(102, "10690", "【支付宝】验证码 654321", 400L));
        inbox.rows.add(sms(103, "10691", "【菜鸟驿站】取件码 2-3-4567", 500L));
        inbox.rows.add(sms(104, "10688", "【推广】限时特惠回T退订", 600L));

        // Server returns updated whitelist filter (200).
        nextGetStatus.set(200);
        nextGetBody.set("{\"ok\":true,\"filter\":{\"filterMode\":\"whitelist\",\"blockOtp\":true,\"allowSenders\":[\"95555\"],\"allowKeywords\":[\"取件码\"],\"denySenders\":[],\"denyKeywords\":[\"退订\"]}}");

        // HTTP 500 must NOT advance watermark.
        nextStatus.set(500);
        MobileAssistantSmsHelper.SmsSyncResult failRes = MobileAssistantSmsHelper.syncIncrementalToServer(
                store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scopeA, genA
        );
        assertFalse(failRes.ok);
        assertEquals(100L, store.getLastSyncedSmsId());
        assertEquals(1, postCalls.get());
        assertEquals("whitelist", store.getSmsFilterConfig().filterMode);

        // Retry succeeds (200), uploads ONLY non-OTP allowed 101 & 103, drops OTP 102 and spam 104 locally, advances watermark to 104.
        nextStatus.set(200);
        MobileAssistantSmsHelper.SmsSyncResult okRes = MobileAssistantSmsHelper.syncIncrementalToServer(
                store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scopeA, genA
        );
        assertTrue(okRes.ok);
        assertEquals(2, okRes.accepted);
        assertEquals(1, okRes.filteredOtp);
        assertEquals(1, okRes.filteredByFilter);
        assertEquals(104L, okRes.lastSyncedSmsId);
        assertEquals(104L, store.getLastSyncedSmsId());

        JSONObject uploadedPayload = new JSONObject(postedBodies.get(1));
        assertTrue(uploadedPayload.getBoolean("blockOtp"));
        JSONArray msgs = uploadedPayload.getJSONArray("messages");
        assertEquals(2, msgs.length());
        assertEquals("101", msgs.getJSONObject(0).getString("sourceMsgId"));
        assertEquals("103", msgs.getJSONObject(1).getString("sourceMsgId"));

        // When only spam arrives, ZERO HTTP POSTs are made yet watermark advances cleanly past 105.
        inbox.rows.add(sms(105, "10688", "【推广】再来一条广告", 700L));
        int postsBeforeSpam = postCalls.get();
        MobileAssistantSmsHelper.SmsSyncResult spamRes = MobileAssistantSmsHelper.syncIncrementalToServer(
                store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scopeA, genA
        );
        assertTrue(spamRes.ok);
        assertEquals(postsBeforeSpam, postCalls.get());
        assertEquals(1, spamRes.filteredByFilter);
        assertEquals(105L, store.getLastSyncedSmsId());

        // Switching accounts wipes watermark AND filter config, and rejects stale account syncs.
        assertTrue(store.configureAuth("https://sms.example.com", "bob", "key-bob"));
        assertEquals(-1L, store.getLastSyncedSmsId());
        assertEquals("blacklist", store.getSmsFilterConfig().filterMode);
        assertTrue(store.getSmsFilterConfig().allowSenders.isEmpty());
        MobileAssistantSmsHelper.SmsSyncResult staleRes = MobileAssistantSmsHelper.syncIncrementalToServer(
                store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scopeA, genA
        );
        assertFalse(staleRes.ok);
        assertEquals(MobileAssistantStore.ERROR_ACCOUNT_MISMATCH, staleRes.errorCode);
        assertEquals(postsBeforeSpam, postCalls.get());

        // Non-telephony / unavailable inbox fails gracefully without crashing.
        expectedApiKey.set("key-bob");
        nextGetStatus.set(404);
        nextGetBody.set("");
        store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
        FakeInboxSource broken = new FakeInboxSource();
        broken.unavailable = true;
        MobileAssistantSmsHelper.SmsSyncResult unavail = MobileAssistantSmsHelper.syncIncrementalToServer(
                store, broken, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Tablet",
                store.getActiveScope(), store.currentAccountGeneration()
        );
        assertFalse(unavail.ok);
        assertEquals(-1L, store.getLastSyncedSmsId());
    }

    @Test
    public void smsFilterAndWatermark_areIsolatedAndClearedOnClearAuth() {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
        assertTrue(store.isSmsBlockOtp());
        store.setSmsFilter(new MobileAssistantSmsHelper.SmsFilterConfig(
                "whitelist", false, Collections.singletonList("95555"), null, null, Collections.singletonList("广告")
        ));
        store.setLastSyncedSmsId(42L);
        assertFalse(store.isSmsBlockOtp());
        assertEquals("whitelist", store.getSmsFilterConfig().filterMode);
        assertEquals(42L, store.getLastSyncedSmsId());

        // Switching to bob wipes filter and watermark.
        assertTrue(store.configureAuth("https://sms.example.com", "bob", "k-b"));
        assertTrue(store.isSmsBlockOtp());
        assertEquals("blacklist", store.getSmsFilterConfig().filterMode);
        assertTrue(store.getSmsFilterConfig().allowSenders.isEmpty());
        assertEquals(-1L, store.getLastSyncedSmsId());

        // Clearing auth wipes active filter and watermark.
        store.setSmsBlockOtp(false);
        store.setLastSyncedSmsId(99L);
        store.clearAuth();
        assertEquals(-1L, store.getLastSyncedSmsId());
        assertTrue(store.isSmsBlockOtp());
        assertEquals("blacklist", store.getSmsFilterConfig().filterMode);
    }
}
