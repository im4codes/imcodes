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

    @Test
    public void atomicEnableAndAccountSwitch_preventSkippedSmsAndCrossAccountSeed() {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
        String scopeA = store.getActiveScope();
        long genA = store.currentAccountGeneration();

        // Unavailable inbox leaves CAP_SMS disabled and watermark unset.
        FakeInboxSource broken = new FakeInboxSource();
        broken.unavailable = true;
        assertEquals(-1L, MobileAssistantSmsHelper.enableSmsAfterSeeding(store, broken, scopeA, genA, () -> true));
        assertFalse(store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, scopeA, genA));
        assertEquals(-1L, store.getLastSyncedSmsId(scopeA, genA));

        // seedInitialWatermarkIfUnset must refuse to seed when CAP_SMS is disabled.
        FakeInboxSource inbox = new FakeInboxSource();
        inbox.rows.add(sms(100, "95555", "old", 100L));
        assertEquals(-1L, MobileAssistantSmsHelper.seedInitialWatermarkIfUnset(store, inbox, scopeA, genA));
        assertEquals(-1L, store.getLastSyncedSmsId(scopeA, genA));

        // Atomic enable seeds watermark=100 BEFORE CAP_SMS becomes true; immediate restart + new 101-103 syncs all 3.
        assertEquals(100L, MobileAssistantSmsHelper.enableSmsAfterSeeding(store, inbox, scopeA, genA, () -> true));
        assertTrue(store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, scopeA, genA));
        assertEquals(100L, store.getLastSyncedSmsId(scopeA, genA));

        inbox.rows.add(sms(101, "95555", "msg101", 101L));
        inbox.rows.add(sms(102, "95555", "msg102", 102L));
        inbox.rows.add(sms(103, "95555", "msg103", 103L));
        List<String> uploadedIds = new ArrayList<>();
        MobileAssistantSmsHelper.SmsIngestTransport okTransport = (url, apiKey, jsonBody) -> {
            try {
                JSONArray msgs = new JSONObject(jsonBody).getJSONArray("messages");
                for (int i = 0; i < msgs.length(); i++) {
                    uploadedIds.add(msgs.getJSONObject(i).getString("sourceMsgId"));
                }
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
            return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":3,\"duplicates\":0}");
        };
        MobileAssistantSmsHelper.SmsSyncResult res = MobileAssistantSmsHelper.syncIncrementalToServer(
                store, inbox, okTransport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scopeA, genA
        );
        assertTrue(res.ok);
        assertFalse(res.seededInitialWatermark);
        assertEquals(Arrays.asList("101", "102", "103"), uploadedIds);
        assertEquals(103L, store.getLastSyncedSmsId(scopeA, genA));

        // Switching A -> B during getMaxInboxId() must NOT enable CAP_SMS or write watermark for B.
        assertTrue(store.configureAuth("https://sms.example.com", "bob", "k-b"));
        String scopeB = store.getActiveScope();
        long genB = store.currentAccountGeneration();
        MobileAssistantSmsHelper.SmsInboxSource switchingSource = new MobileAssistantSmsHelper.SmsInboxSource() {
            @Override
            public long getMaxInboxId() {
                store.configureAuth("https://sms.example.com", "carol", "k-c");
                return 777L;
            }

            @Override
            public List<MobileAssistantSmsHelper.SmsMessageRecord> queryInbox(
                    Long sinceId, Long sinceMs, Long untilMs, String senderFilter, String queryFilter,
                    int maxScanLimit, boolean ascending) {
                return Collections.emptyList();
            }
        };
        assertEquals(-1L, MobileAssistantSmsHelper.enableSmsAfterSeeding(store, switchingSource, scopeB, genB, () -> true));
        assertFalse(store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS));
        assertEquals(-1L, store.getLastSyncedSmsId());
    }

    @Test
    public void livePermissionFilterVersionAndCasRefresh_preventStaleLeakAndOverwrite() throws Exception {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
        String scope = store.getActiveScope();
        long gen = store.currentAccountGeneration();
        store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
        store.setLastSyncedSmsId(0L);

        FakeInboxSource inbox = new FakeInboxSource();
        inbox.rows.add(sms(1, "95555", "活动通知回T退订", 1_000L));
        inbox.rows.add(sms(2, "95555", "正常入账500元", 2_000L));

        // Read-only / missing RECEIVE_SMS permission rejected on listSms, enable, sync, push, and retry.
        JSONObject deniedList = MobileAssistantSmsHelper.listSms(store, inbox, new JSONObject(), scope, gen, () -> false);
        assertFalse(deniedList.getBoolean("ok"));
        assertEquals(MobileAssistantStore.ERROR_PERMISSION_DENIED, deniedList.getString("errorCode"));
        assertEquals(-1L, MobileAssistantSmsHelper.enableSmsAfterSeeding(store, inbox, scope, gen, () -> false));
        MobileAssistantSmsHelper.SmsIngestTransport noopTransport = (u, k, b) -> {
            throw new AssertionError("network must not be called when permission denied");
        };
        assertEquals(
                MobileAssistantStore.ERROR_PERMISSION_DENIED,
                MobileAssistantSmsHelper.syncIncrementalToServer(
                        store, inbox, noopTransport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen, () -> false
                ).errorCode
        );
        assertEquals(
                MobileAssistantStore.ERROR_PERMISSION_DENIED,
                MobileAssistantSmsHelper.ingestPushMessages(
                        store, noopTransport, "Pixel", inbox.rows, scope, gen, () -> false
                ).errorCode
        );

        // Filter edited during listSms query re-evaluates and drops newly blocked message before returning.
        MobileAssistantSmsHelper.SmsInboxSource mutatingFilterSource = new MobileAssistantSmsHelper.SmsInboxSource() {
            @Override
            public long getMaxInboxId() { return 2L; }

            @Override
            public List<MobileAssistantSmsHelper.SmsMessageRecord> queryInbox(
                    Long sinceId, Long sinceMs, Long untilMs, String senderFilter, String queryFilter,
                    int maxScanLimit, boolean ascending) {
                store.setSmsFilter(new MobileAssistantSmsHelper.SmsFilterConfig(
                        "blacklist", true, null, null, null, Collections.singletonList("退订")
                ));
                return new ArrayList<>(inbox.rows);
            }
        };
        JSONObject filteredList = MobileAssistantSmsHelper.listSms(store, mutatingFilterSource, new JSONObject(), scope, gen, () -> true);
        assertTrue(filteredList.getBoolean("ok"));
        JSONArray msgs = filteredList.getJSONObject("data").getJSONArray("messages");
        assertEquals(1, msgs.length());
        assertEquals("2", msgs.getJSONObject(0).getString("sourceMsgId"));

        // Capability disabled during listSms query aborts cleanly.
        MobileAssistantSmsHelper.SmsInboxSource disablingSource = new MobileAssistantSmsHelper.SmsInboxSource() {
            @Override
            public long getMaxInboxId() { return 2L; }

            @Override
            public List<MobileAssistantSmsHelper.SmsMessageRecord> queryInbox(
                    Long sinceId, Long sinceMs, Long untilMs, String senderFilter, String queryFilter,
                    int maxScanLimit, boolean ascending) {
                store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, false);
                return new ArrayList<>(inbox.rows);
            }
        };
        JSONObject disabledRes = MobileAssistantSmsHelper.listSms(store, disablingSource, new JSONObject(), scope, gen, () -> true);
        assertFalse(disabledRes.getBoolean("ok"));
        assertEquals(MobileAssistantStore.ERROR_CAPABILITY_DISABLED, disabledRes.getString("errorCode"));

        // Stale GET filter refresh must NOT overwrite a newer local edit (CAS version guard).
        store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
        store.setSmsFilter(MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig());
        MobileAssistantSmsHelper.SmsIngestTransport staleRefreshTransport = new MobileAssistantSmsHelper.SmsIngestTransport() {
            @Override
            public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) throws Exception {
                // Simulate user editing filter locally while GET is in flight.
                store.updateSmsFilterFromPatch(
                        new JSONObject().put("filterMode", "whitelist").put("allowSenders", new JSONArray(Collections.singletonList("95555"))),
                        scope, gen
                );
                return new MobileAssistantBackgroundRunner.HttpResponse(
                        200,
                        "{\"ok\":true,\"filter\":{\"filterMode\":\"blacklist\",\"blockOtp\":false,\"allowSenders\":[],\"allowKeywords\":[],\"denySenders\":[],\"denyKeywords\":[]}}"
                );
            }

            @Override
            public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                throw new AssertionError("no post expected");
            }
        };
        assertFalse(MobileAssistantSmsHelper.refreshFilterFromServerIfPossible(store, staleRefreshTransport, scope, gen));
        assertEquals("whitelist", store.getSmsFilterConfig(scope, gen).filterMode);
        assertTrue(store.getSmsFilterConfig(scope, gen).blockOtp);
        assertEquals(Collections.singletonList("95555"), store.getSmsFilterConfig(scope, gen).allowSenders);

        // Filter edited after syncIncrementalToServer query (right before POST) re-filters and skips POST.
        store.setSmsFilter(MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig());
        store.setLastSyncedSmsId(0L);
        AtomicInteger postCalls = new AtomicInteger(0);
        MobileAssistantSmsHelper.SmsIngestTransport denyBeforePostTransport = new MobileAssistantSmsHelper.SmsIngestTransport() {
            @Override
            public MobileAssistantBackgroundRunner.HttpResponse get(String url, String apiKey) {
                return new MobileAssistantBackgroundRunner.HttpResponse(404, "");
            }

            @Override
            public MobileAssistantBackgroundRunner.HttpResponse post(String url, String apiKey, String jsonBody) {
                postCalls.incrementAndGet();
                return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":1,\"duplicates\":0}");
            }
        };
        MobileAssistantSmsHelper.SmsInboxSource singleSpamSource = new FakeInboxSource();
        ((FakeInboxSource) singleSpamSource).rows.add(sms(1, "95555", "活动通知回T退订", 1_000L));
        MobileAssistantSmsHelper.SmsInboxSource mutateBeforePostSource = new MobileAssistantSmsHelper.SmsInboxSource() {
            @Override
            public long getMaxInboxId() { return 1L; }

            @Override
            public List<MobileAssistantSmsHelper.SmsMessageRecord> queryInbox(
                    Long sinceId, Long sinceMs, Long untilMs, String senderFilter, String queryFilter,
                    int maxScanLimit, boolean ascending) {
                store.setSmsFilter(new MobileAssistantSmsHelper.SmsFilterConfig(
                        "blacklist", true, null, null, null, Collections.singletonList("退订")
                ));
                return ((FakeInboxSource) singleSpamSource).rows;
            }
        };
        MobileAssistantSmsHelper.SmsSyncResult resBeforePost = MobileAssistantSmsHelper.syncIncrementalToServer(
                store, mutateBeforePostSource, denyBeforePostTransport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
        );
        assertTrue(resBeforePost.ok);
        assertEquals(0, postCalls.get());
        assertEquals(1, resBeforePost.filteredByFilter);
        assertEquals(1L, resBeforePost.lastSyncedSmsId);
    }

    @Test
    public void longSmsFiltering_evaluatesFullBodyBeforeTruncatingForWire() throws Exception {
        StringBuilder prefix = new StringBuilder();
        for (int i = 0; i < 1999; i++) prefix.append('a');
        String longDenyBody = prefix + "退订";
        String longOtpBody = prefix + "验证码 123456";
        String longAllowedBody = prefix + "正常入账100元XYZ";

        // 1. Multipart PDU reassembly path must keep full text for filtering.
        List<MobileAssistantSmsHelper.SmsMessageRecord> reassembled = MobileAssistantSmsHelper.reassembleMultipartSms(Arrays.asList(
                new MobileAssistantSmsHelper.SmsPduPart("95555", prefix.toString(), 1_000L),
                new MobileAssistantSmsHelper.SmsPduPart("95555", "退订", 1_005L)
        ));
        assertEquals(1, reassembled.size());
        assertEquals(2001, reassembled.get(0).body.length());
        MobileAssistantSmsHelper.SmsFilterConfig cfg = new MobileAssistantSmsHelper.SmsFilterConfig(
                "blacklist", true, null, null, null, Collections.singletonList("退订")
        );
        assertEquals(
                MobileAssistantSmsHelper.FilterDecision.DROP_DENY_KEYWORD,
                MobileAssistantSmsHelper.evaluateSmsFilter(reassembled.get(0).sender, reassembled.get(0).body, cfg)
        );
        // Wire JSON output must still be truncated to MAX_BODY_CHARS.
        assertEquals(MobileAssistantSmsHelper.MAX_BODY_CHARS, reassembled.get(0).toJson().getString("body").length());

        // 2. Inbox listSms & sync path must drop long SMS whose tail triggers deny or OTP rules.
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
        String scope = store.getActiveScope();
        long gen = store.currentAccountGeneration();
        store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
        store.setSmsFilter(cfg);
        store.setLastSyncedSmsId(0L);

        FakeInboxSource inbox = new FakeInboxSource();
        inbox.rows.add(sms(1, "95555", longDenyBody, 1_000L));
        inbox.rows.add(sms(2, "95555", longOtpBody, 2_000L));
        inbox.rows.add(sms(3, "95555", longAllowedBody, 3_000L));

        JSONObject listRes = MobileAssistantSmsHelper.listSms(store, inbox, new JSONObject().put("sinceId", "0"), scope, gen);
        assertTrue(listRes.getBoolean("ok"));
        JSONObject data = listRes.getJSONObject("data");
        assertEquals(1, data.getInt("filteredByFilterCount"));
        assertEquals(1, data.getInt("filteredOtpCount"));
        JSONArray returned = data.getJSONArray("messages");
        assertEquals(1, returned.length());
        assertEquals("3", returned.getJSONObject(0).getString("sourceMsgId"));
        assertEquals(MobileAssistantSmsHelper.MAX_BODY_CHARS, returned.getJSONObject(0).getString("body").length());

        AtomicInteger postCount = new AtomicInteger(0);
        List<String> sentIds = new ArrayList<>();
        MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
            postCount.incrementAndGet();
            try {
                JSONArray arr = new JSONObject(jsonBody).getJSONArray("messages");
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject item = arr.getJSONObject(i);
                    sentIds.add(item.getString("sourceMsgId"));
                    assertTrue(item.getString("body").length() <= MobileAssistantSmsHelper.MAX_BODY_CHARS);
                }
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
            return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":1,\"duplicates\":0}");
        };
        MobileAssistantSmsHelper.SmsSyncResult syncRes = MobileAssistantSmsHelper.syncIncrementalToServer(
                store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
        );
        assertTrue(syncRes.ok);
        assertEquals(1, postCount.get());
        assertEquals(Collections.singletonList("3"), sentIds);
        assertEquals(1, syncRes.filteredOtp);
        assertEquals(1, syncRes.filteredByFilter);
    }

    @Test
    public void boundedContinuationAndMultiPageList_drainOver500FilteredAndFindSparseMatch() throws Exception {
        MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
        assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
        String scope = store.getActiveScope();
        long gen = store.currentAccountGeneration();
        store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
        store.setSmsFilter(new MobileAssistantSmsHelper.SmsFilterConfig(
                "blacklist", true, null, null, null, Collections.singletonList("垃圾广告")
        ));
        store.setLastSyncedSmsId(100L);

        // 501 filtered rows (101..601) + 1 allowed row (602).
        FakeInboxSource inbox = new FakeInboxSource();
        for (long id = 101; id <= 601; id++) {
            inbox.rows.add(sms(id, "10688", "垃圾广告 #" + id, id * 100L));
        }
        inbox.rows.add(sms(602, "95555", "【招商银行】入账999元", 60_200L));

        List<String> sentIds = new ArrayList<>();
        MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
            try {
                JSONArray arr = new JSONObject(jsonBody).getJSONArray("messages");
                for (int i = 0; i < arr.length(); i++) {
                    sentIds.add(arr.getJSONObject(i).getString("sourceMsgId"));
                }
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
            return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":1,\"duplicates\":0}");
        };

        // Single chunk reports hasMore=true at 500-row budget.
        MobileAssistantSmsHelper.SmsSyncResult chunk1 = MobileAssistantSmsHelper.syncIncrementalToServer(
                store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
        );
        assertTrue(chunk1.ok);
        assertTrue(chunk1.hasMore);
        assertEquals(600L, chunk1.lastSyncedSmsId);
        assertTrue(sentIds.isEmpty());

        // Continuation drains the remaining filtered row 601 and uploads allowed row 602.
        MobileAssistantSmsHelper.SmsSyncResult full = MobileAssistantSmsHelper.syncIncrementalWithContinuation(
                store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen,
                () -> true, MobileAssistantSmsHelper.MAX_SYNC_CONTINUATIONS
        );
        assertTrue(full.ok);
        assertFalse(full.hasMore);
        assertEquals(602L, full.lastSyncedSmsId);
        assertEquals(602L, store.getLastSyncedSmsId(scope, gen));
        assertEquals(Collections.singletonList("602"), sentIds);

        // Sparse match after 800 raw non-matching rows is found across InboxPage boundaries.
        store.setSmsFilter(MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig());
        MobileAssistantSmsHelper.SmsInboxSource sparseSource = new MobileAssistantSmsHelper.SmsInboxSource() {
            @Override
            public long getMaxInboxId() { return 801L; }

            @Override
            public List<MobileAssistantSmsHelper.SmsMessageRecord> queryInbox(
                    Long sinceId, Long sinceMs, Long untilMs, String senderFilter, String queryFilter,
                    int maxScanLimit, boolean ascending) {
                return Collections.emptyList();
            }

            @Override
            public MobileAssistantSmsHelper.InboxPage queryInboxPage(
                    Long sinceId, Long sinceMs, Long untilMs, String senderFilter, String queryFilter,
                    int maxScanLimit, boolean ascending, Long beforeId) {
                long cursor = sinceId != null ? sinceId : 0L;
                if (cursor < 800L) {
                    return new MobileAssistantSmsHelper.InboxPage(Collections.emptyList(), true, 800L);
                }
                return new MobileAssistantSmsHelper.InboxPage(
                        Collections.singletonList(sms(801, "95555", "稀有命中", 90_000L)),
                        false,
                        801L
                );
            }
        };
        JSONObject sparseRes = MobileAssistantSmsHelper.listSms(
                store, sparseSource, new JSONObject().put("sinceId", "0").put("sender", "95555"), scope, gen
        );
        assertTrue(sparseRes.getBoolean("ok"));
        JSONObject sparseData = sparseRes.getJSONObject("data");
        assertFalse(sparseData.getBoolean("truncated"));
        assertEquals(1, sparseData.getJSONArray("messages").length());
        assertEquals("801", sparseData.getJSONArray("messages").getJSONObject(0).getString("sourceMsgId"));

        // Page-cap exhaustion returns truncated=true and non-null maxSourceId instead of false end-of-inbox.
        MobileAssistantSmsHelper.SmsInboxSource endlessNonMatch = new MobileAssistantSmsHelper.SmsInboxSource() {
            @Override
            public long getMaxInboxId() { return 99_999L; }

            @Override
            public List<MobileAssistantSmsHelper.SmsMessageRecord> queryInbox(
                    Long sinceId, Long sinceMs, Long untilMs, String senderFilter, String queryFilter,
                    int maxScanLimit, boolean ascending) {
                return Collections.emptyList();
            }

            @Override
            public MobileAssistantSmsHelper.InboxPage queryInboxPage(
                    Long sinceId, Long sinceMs, Long untilMs, String senderFilter, String queryFilter,
                    int maxScanLimit, boolean ascending, Long beforeId) {
                long next = (sinceId != null ? sinceId : 0L) + 800L;
                return new MobileAssistantSmsHelper.InboxPage(Collections.emptyList(), true, next);
            }
        };
        JSONObject cappedRes = MobileAssistantSmsHelper.listSms(
                store, endlessNonMatch, new JSONObject().put("sinceId", "0").put("sender", "95555"), scope, gen
        );
        assertTrue(cappedRes.getBoolean("ok"));
        JSONObject cappedData = cappedRes.getJSONObject("data");
        assertTrue(cappedData.getBoolean("truncated"));
        assertEquals("8000", cappedData.getString("maxSourceId"));
    }

    @Test
    public void handleIncomingPushWithRetry_reconcilesDelayedPreSyncedMissingAndRefilteredPdus() {
        long baseTs = 1_700_000_000_000L;
        MobileAssistantSmsHelper.SmsMessageRecord pdu102 = MobileAssistantSmsHelper.reassembleMultipartSms(
                Collections.singletonList(new MobileAssistantSmsHelper.SmsPduPart("+86 95555", "【招商银行】入账102元", baseTs))
        ).get(0);

        // Case (a): Old row 101 filtered on attempt 1 while 102 is delayed; 102 appears on attempt 2 -> synced ONCE with inbox ID "102".
        {
            MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
            assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scope = store.getActiveScope();
            long gen = store.currentAccountGeneration();
            store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store.setSmsFilter(new MobileAssistantSmsHelper.SmsFilterConfig(
                    "blacklist", true, null, null, null, Collections.singletonList("广告")
            ));
            store.setLastSyncedSmsId(100L);

            FakeInboxSource inbox = new FakeInboxSource();
            inbox.rows.add(sms(101, "10688", "广告短信101", baseTs - 5_000L));
            AtomicInteger sleepCount = new AtomicInteger(0);
            List<String> sentIds = new ArrayList<>();
            MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
                try {
                    JSONArray arr = new JSONObject(jsonBody).getJSONArray("messages");
                    for (int i = 0; i < arr.length(); i++) {
                        sentIds.add(arr.getJSONObject(i).getString("sourceMsgId"));
                    }
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
                return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":1,\"duplicates\":0}");
            };

            MobileAssistantSmsHelper.SmsSyncResult res = MobileAssistantSmsHelper.handleIncomingPushWithRetry(
                    store, inbox, transport, "Pixel", Collections.singletonList(pdu102),
                    scope, gen, () -> true, new long[] { 10L, 10L },
                    ms -> {
                        if (sleepCount.incrementAndGet() == 2) {
                            inbox.rows.add(sms(102, "95555", "【招商银行】入账102元", baseTs + 1_000L));
                        }
                    }
            );
            assertTrue(res.ok);
            assertEquals(2, sleepCount.get());
            assertEquals(Collections.singletonList("102"), sentIds);
        }

        // Case (b): Service already synced & ACKed row 102 before receiver wakes -> ZERO duplicate POST.
        {
            MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
            assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scope = store.getActiveScope();
            long gen = store.currentAccountGeneration();
            store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store.setLastSyncedSmsId(102L);

            FakeInboxSource inbox = new FakeInboxSource();
            inbox.rows.add(sms(102, "95555", "【招商银行】入账102元", baseTs + 500L));
            AtomicInteger postCount = new AtomicInteger(0);
            MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
                postCount.incrementAndGet();
                return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":1,\"duplicates\":0}");
            };
            MobileAssistantSmsHelper.SmsSyncResult res = MobileAssistantSmsHelper.handleIncomingPushWithRetry(
                    store, inbox, transport, "Pixel", Collections.singletonList(pdu102),
                    scope, gen, () -> true, new long[] { 10L, 10L }, ms -> {}
            );
            assertTrue(res.ok);
            assertEquals(0, postCount.get());
        }

        // Case (c): Provider never inserts 102 -> single fallback android_push POST with pdu: ID.
        {
            MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
            assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scope = store.getActiveScope();
            long gen = store.currentAccountGeneration();
            store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store.setLastSyncedSmsId(100L);

            FakeInboxSource inbox = new FakeInboxSource();
            List<String> sentIds = new ArrayList<>();
            MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
                try {
                    JSONArray arr = new JSONObject(jsonBody).getJSONArray("messages");
                    for (int i = 0; i < arr.length(); i++) {
                        sentIds.add(arr.getJSONObject(i).getString("sourceMsgId"));
                    }
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
                return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":1,\"duplicates\":0}");
            };
            MobileAssistantSmsHelper.SmsSyncResult res = MobileAssistantSmsHelper.handleIncomingPushWithRetry(
                    store, inbox, transport, "Pixel", Collections.singletonList(pdu102),
                    scope, gen, () -> true, new long[] { 10L, 10L }, ms -> {}
            );
            assertTrue(res.ok);
            assertEquals(1, sentIds.size());
            assertTrue(sentIds.get(0).startsWith("pdu:"));
        }

        // Case (d): Filter updated during retry wait to block 102 -> ZERO POST.
        {
            MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
            assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scope = store.getActiveScope();
            long gen = store.currentAccountGeneration();
            store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store.setLastSyncedSmsId(100L);

            FakeInboxSource inbox = new FakeInboxSource();
            AtomicInteger postCount = new AtomicInteger(0);
            MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
                postCount.incrementAndGet();
                return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":1,\"duplicates\":0}");
            };
            MobileAssistantSmsHelper.SmsSyncResult res = MobileAssistantSmsHelper.handleIncomingPushWithRetry(
                    store, inbox, transport, "Pixel", Collections.singletonList(pdu102),
                    scope, gen, () -> true, new long[] { 10L, 10L },
                    ms -> store.setSmsFilter(new MobileAssistantSmsHelper.SmsFilterConfig(
                            "blacklist", true, null, null, Collections.singletonList("95555"), null
                    ))
            );
            assertTrue(res.ok);
            assertEquals(0, postCount.get());
        }

        // Case (e): OTP-only PDU dropped locally -> zero sleeps and zero network calls; permission denied rejected.
        {
            MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
            assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scope = store.getActiveScope();
            long gen = store.currentAccountGeneration();
            store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store.setLastSyncedSmsId(100L);

            MobileAssistantSmsHelper.SmsMessageRecord otpPdu = MobileAssistantSmsHelper.reassembleMultipartSms(
                    Collections.singletonList(new MobileAssistantSmsHelper.SmsPduPart("95555", "验证码 123456", baseTs))
            ).get(0);
            AtomicInteger sleepCount = new AtomicInteger(0);
            MobileAssistantSmsHelper.SmsIngestTransport noop = (u, k, b) -> {
                throw new AssertionError("network must not be called");
            };
            MobileAssistantSmsHelper.SmsSyncResult otpRes = MobileAssistantSmsHelper.handleIncomingPushWithRetry(
                    store, new FakeInboxSource(), noop, "Pixel", Collections.singletonList(otpPdu),
                    scope, gen, () -> true, new long[] { 10L, 10L }, ms -> sleepCount.incrementAndGet()
            );
            assertTrue(otpRes.ok);
            assertEquals(0, sleepCount.get());

            MobileAssistantSmsHelper.SmsSyncResult deniedRes = MobileAssistantSmsHelper.handleIncomingPushWithRetry(
                    store, new FakeInboxSource(), noop, "Pixel", Collections.singletonList(pdu102),
                    scope, gen, () -> false, new long[] { 10L, 10L }, ms -> sleepCount.incrementAndGet()
            );
            assertFalse(deniedRes.ok);
            assertEquals(MobileAssistantStore.ERROR_PERMISSION_DENIED, deniedRes.errorCode);
            assertEquals(0, sleepCount.get());
        }
    }

    @Test
    public void ackedFallbackPush_deduplicatesLateInboxRowOncePreservesSecondAndWipesOnFailureOrAccountSwitch() {
        long baseTs = System.currentTimeMillis();
        MobileAssistantSmsHelper.SmsMessageRecord pdu101 = MobileAssistantSmsHelper.reassembleMultipartSms(
                Collections.singletonList(new MobileAssistantSmsHelper.SmsPduPart("+86 95555", "【招商银行】入账888元", baseTs))
        ).get(0);

        // 1. Exact auditor repro: fallback POST returns 200 -> late inbox row 101 arrives after restart -> ZERO duplicate POST, consumed cleanly.
        {
            InMemoryBacking backing = new InMemoryBacking();
            MobileAssistantStore store1 = new MobileAssistantStore(backing);
            assertTrue(store1.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scope = store1.getActiveScope();
            long gen = store1.currentAccountGeneration();
            store1.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store1.setLastSyncedSmsId(100L);

            FakeInboxSource inbox = new FakeInboxSource();
            List<String> sentIds = new ArrayList<>();
            MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
                try {
                    JSONArray arr = new JSONObject(jsonBody).getJSONArray("messages");
                    for (int i = 0; i < arr.length(); i++) {
                        sentIds.add(arr.getJSONObject(i).getString("sourceMsgId"));
                    }
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
                return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":1,\"duplicates\":0}");
            };

            MobileAssistantSmsHelper.SmsSyncResult pushRes = MobileAssistantSmsHelper.handleIncomingPushWithRetry(
                    store1, inbox, transport, "Pixel", Collections.singletonList(pdu101),
                    scope, gen, () -> true, new long[] { 10L, 10L }, ms -> {}
            );
            assertTrue(pushRes.ok);
            assertEquals(1, sentIds.size());
            assertTrue(sentIds.get(0).startsWith("pdu:"));
            assertEquals(100L, store1.getLastSyncedSmsId(scope, gen));
            assertEquals(1, store1.loadAckedPushFingerprints(scope, gen, baseTs).size());

            // Simulate process restart with a fresh store instance sharing the same persisted backing.
            MobileAssistantStore store2 = new MobileAssistantStore(backing);
            inbox.rows.add(sms(101, "95555", "【招商银行】入账888元", baseTs));
            MobileAssistantSmsHelper.SmsSyncResult catchup = MobileAssistantSmsHelper.syncIncrementalToServer(
                    store2, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
            );
            assertTrue(catchup.ok);
            assertEquals(1, sentIds.size()); // Still only the original pdu: POST; zero duplicate!
            assertEquals(1, catchup.duplicates);
            assertEquals(101L, catchup.lastSyncedSmsId);
            assertEquals(101L, store2.getLastSyncedSmsId(scope, gen));
            assertTrue(store2.loadAckedPushFingerprints(scope, gen, baseTs).isEmpty());
        }

        // 2. Failed fallback (HTTP 500) must NOT record fingerprint -> late inbox row 101 IS uploaded normally.
        {
            MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
            assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scope = store.getActiveScope();
            long gen = store.currentAccountGeneration();
            store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store.setLastSyncedSmsId(100L);

            FakeInboxSource inbox = new FakeInboxSource();
            AtomicInteger status = new AtomicInteger(500);
            List<String> sentIds = new ArrayList<>();
            MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
                int code = status.get();
                if (code == 200) {
                    try {
                        JSONArray arr = new JSONObject(jsonBody).getJSONArray("messages");
                        for (int i = 0; i < arr.length(); i++) {
                            sentIds.add(arr.getJSONObject(i).getString("sourceMsgId"));
                        }
                    } catch (Exception e) {
                        throw new RuntimeException(e);
                    }
                }
                return new MobileAssistantBackgroundRunner.HttpResponse(code, code == 200 ? "{\"accepted\":1,\"duplicates\":0}" : "");
            };

            MobileAssistantSmsHelper.SmsSyncResult failRes = MobileAssistantSmsHelper.handleIncomingPushWithRetry(
                    store, inbox, transport, "Pixel", Collections.singletonList(pdu101),
                    scope, gen, () -> true, new long[] { 10L, 10L }, ms -> {}
            );
            assertFalse(failRes.ok);
            assertTrue(store.loadAckedPushFingerprints(scope, gen, baseTs).isEmpty());

            status.set(200);
            inbox.rows.add(sms(101, "95555", "【招商银行】入账888元", baseTs));
            MobileAssistantSmsHelper.SmsSyncResult retryRes = MobileAssistantSmsHelper.syncIncrementalToServer(
                    store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
            );
            assertTrue(retryRes.ok);
            assertEquals(Collections.singletonList("101"), sentIds);
            assertEquals(101L, store.getLastSyncedSmsId(scope, gen));
        }

        // 3. One-to-one consumption: two identical independent notifications both survive (101 deduped, 102 uploaded).
        {
            MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
            assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scope = store.getActiveScope();
            long gen = store.currentAccountGeneration();
            store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store.setLastSyncedSmsId(100L);

            FakeInboxSource inbox = new FakeInboxSource();
            List<String> sentIds = new ArrayList<>();
            MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
                try {
                    JSONArray arr = new JSONObject(jsonBody).getJSONArray("messages");
                    for (int i = 0; i < arr.length(); i++) {
                        sentIds.add(arr.getJSONObject(i).getString("sourceMsgId"));
                    }
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
                return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":1,\"duplicates\":0}");
            };

            assertTrue(MobileAssistantSmsHelper.ingestPushMessages(
                    store, transport, "Pixel", Collections.singletonList(pdu101), scope, gen
            ).ok);
            inbox.rows.add(sms(101, "95555", "【招商银行】入账888元", baseTs + 500L));
            inbox.rows.add(sms(102, "95555", "【招商银行】入账888元", baseTs + 1_000L));

            MobileAssistantSmsHelper.SmsSyncResult res = MobileAssistantSmsHelper.syncIncrementalToServer(
                    store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
            );
            assertTrue(res.ok);
            assertEquals(2, sentIds.size());
            assertTrue(sentIds.get(0).startsWith("pdu:"));
            assertEquals("102", sentIds.get(1));
            assertEquals(1, res.duplicates);
            assertEquals(102L, store.getLastSyncedSmsId(scope, gen));
            assertTrue(store.loadAckedPushFingerprints(scope, gen, baseTs).isEmpty());
        }

        // 4. Batch HTTP 500 does NOT consume matched fingerprint; retry still dedups 101 and uploads 102 once.
        {
            MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
            assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scope = store.getActiveScope();
            long gen = store.currentAccountGeneration();
            store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store.setLastSyncedSmsId(100L);

            FakeInboxSource inbox = new FakeInboxSource();
            AtomicInteger status = new AtomicInteger(200);
            List<String> sentIds = new ArrayList<>();
            MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
                int code = status.get();
                if (code == 200) {
                    try {
                        JSONArray arr = new JSONObject(jsonBody).getJSONArray("messages");
                        for (int i = 0; i < arr.length(); i++) {
                            sentIds.add(arr.getJSONObject(i).getString("sourceMsgId"));
                        }
                    } catch (Exception e) {
                        throw new RuntimeException(e);
                    }
                }
                return new MobileAssistantBackgroundRunner.HttpResponse(code, code == 200 ? "{\"accepted\":1,\"duplicates\":0}" : "");
            };

            assertTrue(MobileAssistantSmsHelper.ingestPushMessages(
                    store, transport, "Pixel", Collections.singletonList(pdu101), scope, gen
            ).ok);
            inbox.rows.add(sms(101, "95555", "【招商银行】入账888元", baseTs));
            inbox.rows.add(sms(102, "95555", "【招商银行】入账999元", baseTs + 500L));

            status.set(500);
            assertFalse(MobileAssistantSmsHelper.syncIncrementalToServer(
                    store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
            ).ok);
            assertEquals(100L, store.getLastSyncedSmsId(scope, gen));
            assertEquals(1, store.loadAckedPushFingerprints(scope, gen, baseTs).size());

            status.set(200);
            MobileAssistantSmsHelper.SmsSyncResult okRes = MobileAssistantSmsHelper.syncIncrementalToServer(
                    store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
            );
            assertTrue(okRes.ok);
            assertEquals(2, sentIds.size());
            assertTrue(sentIds.get(0).startsWith("pdu:"));
            assertEquals("102", sentIds.get(1));
            assertEquals(1, okRes.duplicates);
            assertTrue(store.loadAckedPushFingerprints(scope, gen, baseTs).isEmpty());
        }

        // 5. Account switch & clearAuth wipe persisted push fingerprints.
        {
            MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
            assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scopeA = store.getActiveScope();
            long genA = store.currentAccountGeneration();
            store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store.setLastSyncedSmsId(100L);
            MobileAssistantSmsHelper.SmsIngestTransport ok = (u, k, b) ->
                    new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":1,\"duplicates\":0}");
            assertTrue(MobileAssistantSmsHelper.ingestPushMessages(
                    store, ok, "Pixel", Collections.singletonList(pdu101), scopeA, genA
            ).ok);
            assertEquals(1, store.loadAckedPushFingerprints(scopeA, genA, baseTs).size());

            assertTrue(store.configureAuth("https://sms.example.com", "bob", "k-b"));
            String scopeB = store.getActiveScope();
            long genB = store.currentAccountGeneration();
            assertTrue(store.loadAckedPushFingerprints(scopeB, genB, baseTs).isEmpty());
            assertTrue(store.loadAckedPushFingerprints(scopeA, genA, baseTs).isEmpty());
        }

        // 6. Temporarily filtered late inbox row 101 still consumes its fingerprint so later independent row 102 uploads once.
        {
            MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
            assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scope = store.getActiveScope();
            long gen = store.currentAccountGeneration();
            store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store.setLastSyncedSmsId(100L);

            FakeInboxSource inbox = new FakeInboxSource();
            List<String> sentIds = new ArrayList<>();
            MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
                try {
                    JSONArray arr = new JSONObject(jsonBody).getJSONArray("messages");
                    for (int i = 0; i < arr.length(); i++) {
                        sentIds.add(arr.getJSONObject(i).getString("sourceMsgId"));
                    }
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
                return new MobileAssistantBackgroundRunner.HttpResponse(200, "{\"accepted\":1,\"duplicates\":0}");
            };

            assertTrue(MobileAssistantSmsHelper.ingestPushMessages(
                    store, transport, "Pixel", Collections.singletonList(pdu101), scope, gen
            ).ok);
            assertEquals(1, store.loadAckedPushFingerprints(scope, gen, baseTs).size());

            // Row 101 arrives while its keyword is temporarily denied -> filtered (no POST), fingerprint STILL consumed.
            store.setSmsFilter(new MobileAssistantSmsHelper.SmsFilterConfig(
                    "blacklist", true, null, null, null, Collections.singletonList("入账888元")
            ));
            inbox.rows.add(sms(101, "95555", "【招商银行】入账888元", baseTs));
            MobileAssistantSmsHelper.SmsSyncResult res101 = MobileAssistantSmsHelper.syncIncrementalToServer(
                    store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
            );
            assertTrue(res101.ok);
            assertEquals(1, res101.filteredByFilter);
            assertEquals(101L, res101.lastSyncedSmsId);
            assertTrue(store.loadAckedPushFingerprints(scope, gen, baseTs).isEmpty());

            // Filter restored and independent identical row 102 arrives 1 minute later -> uploaded ONCE.
            store.setSmsFilter(MobileAssistantSmsHelper.SmsFilterConfig.defaultConfig());
            inbox.rows.add(sms(102, "95555", "【招商银行】入账888元", baseTs + 60_000L));
            MobileAssistantSmsHelper.SmsSyncResult res102 = MobileAssistantSmsHelper.syncIncrementalToServer(
                    store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
            );
            assertTrue(res102.ok);
            assertEquals(1, res102.accepted);
            assertEquals(0, res102.duplicates);
            assertEquals(2, sentIds.size());
            assertTrue(sentIds.get(0).startsWith("pdu:"));
            assertEquals("102", sentIds.get(1));
        }

        // 7. Duplicate fallback ACK for the exact same sourceMsgId is idempotent (only 1 credit), so independent row 102 uploads once.
        {
            MobileAssistantStore store = new MobileAssistantStore(new InMemoryBacking());
            assertTrue(store.configureAuth("https://sms.example.com", "alice", "k-a"));
            String scope = store.getActiveScope();
            long gen = store.currentAccountGeneration();
            store.setCapabilityEnabled(MobileAssistantStore.CAP_SMS, true);
            store.setLastSyncedSmsId(100L);

            FakeInboxSource inbox = new FakeInboxSource();
            AtomicInteger pushCall = new AtomicInteger(0);
            List<String> sentIds = new ArrayList<>();
            MobileAssistantSmsHelper.SmsIngestTransport transport = (url, apiKey, jsonBody) -> {
                int n = pushCall.incrementAndGet();
                try {
                    JSONArray arr = new JSONObject(jsonBody).getJSONArray("messages");
                    for (int i = 0; i < arr.length(); i++) {
                        sentIds.add(arr.getJSONObject(i).getString("sourceMsgId"));
                    }
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
                return new MobileAssistantBackgroundRunner.HttpResponse(
                        200,
                        n == 2 ? "{\"accepted\":0,\"duplicates\":1}" : "{\"accepted\":1,\"duplicates\":0}"
                );
            };

            assertTrue(MobileAssistantSmsHelper.ingestPushMessages(
                    store, transport, "Pixel", Collections.singletonList(pdu101), scope, gen
            ).ok);
            // Retry of exact same PDU (same sourceMsgId, server replies duplicates=1).
            assertTrue(MobileAssistantSmsHelper.ingestPushMessages(
                    store, transport, "Pixel", Collections.singletonList(pdu101), scope, gen
            ).ok);
            assertEquals(1, store.loadAckedPushFingerprints(scope, gen, baseTs).size());

            inbox.rows.add(sms(101, "95555", "【招商银行】入账888元", baseTs));
            MobileAssistantSmsHelper.SmsSyncResult res101 = MobileAssistantSmsHelper.syncIncrementalToServer(
                    store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
            );
            assertTrue(res101.ok);
            assertEquals(1, res101.duplicates);
            assertTrue(store.loadAckedPushFingerprints(scope, gen, baseTs).isEmpty());

            inbox.rows.add(sms(102, "95555", "【招商银行】入账888元", baseTs + 60_000L));
            MobileAssistantSmsHelper.SmsSyncResult res102 = MobileAssistantSmsHelper.syncIncrementalToServer(
                    store, inbox, transport, MobileAssistantSmsHelper.SOURCE_ANDROID_PULL, "Pixel", scope, gen
            );
            assertTrue(res102.ok);
            assertEquals(1, res102.accepted);
            assertEquals(0, res102.duplicates);
            assertEquals(3, sentIds.size());
            assertTrue(sentIds.get(0).startsWith("pdu:"));
            assertEquals(sentIds.get(0), sentIds.get(1));
            assertEquals("102", sentIds.get(2));
        }
    }
}
