package com.im.codes;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.provider.Telephony;
import android.telephony.SmsMessage;
import android.util.Log;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Receives {@code android.provider.Telephony.SMS_RECEIVED} (guarded by
 * {@code android.permission.BROADCAST_SMS}), reassembles multi-part PDUs, filters
 * OTPs on-device, and uploads via incremental catch-up + direct push fallback.
 */
public final class MobileAssistantSmsReceiver extends BroadcastReceiver {
    private static final String TAG = "MobileAssistantSmsRx";
    private static final long PROVIDER_COMMIT_DELAY_MS = 1_500L;
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "imcodes-pa-sms-rx");
        t.setDaemon(true);
        return t;
    });

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        if (!Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction())) return;

        final Context appCtx = context.getApplicationContext();
        final MobileAssistantStore store = new MobileAssistantStore(appCtx);
        final long capturedGen = store.currentAccountGeneration();
        final MobileAssistantStore.AuthCredentials auth = store.loadAuth();
        if (auth == null) return;
        final String capturedScope = auth.scopeKey();
        if (!store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, capturedScope, capturedGen)) return;
        if (!MobileAssistantSmsHelper.hasSmsPermission(appCtx)) return;

        SmsMessage[] rawMessages;
        try {
            rawMessages = Telephony.Sms.Intents.getMessagesFromIntent(intent);
        } catch (Throwable t) {
            Log.d(TAG, "Unable to parse SMS PDUs", t);
            return;
        }
        if (rawMessages == null || rawMessages.length == 0) return;

        List<MobileAssistantSmsHelper.SmsPduPart> parts = new ArrayList<>(rawMessages.length);
        for (SmsMessage msg : rawMessages) {
            if (msg == null) continue;
            parts.add(new MobileAssistantSmsHelper.SmsPduPart(
                    msg.getOriginatingAddress(),
                    msg.getMessageBody(),
                    msg.getTimestampMillis()
            ));
        }
        final List<MobileAssistantSmsHelper.SmsMessageRecord> reassembled =
                MobileAssistantSmsHelper.reassembleMultipartSms(parts);
        if (reassembled.isEmpty()) return;

        // Filter strictly on-device before scheduling any wake or network call.
        final MobileAssistantSmsHelper.SmsFilterConfig filterConfig =
                store.getSmsFilterConfig(capturedScope, capturedGen);
        final List<MobileAssistantSmsHelper.SmsMessageRecord> allowed = new ArrayList<>();
        for (MobileAssistantSmsHelper.SmsMessageRecord rec : reassembled) {
            if (MobileAssistantSmsHelper.evaluateSmsFilter(rec.sender, rec.body, filterConfig)
                    == MobileAssistantSmsHelper.FilterDecision.ALLOW) {
                allowed.add(rec);
            }
        }
        if (allowed.isEmpty()) return;

        final PendingResult pending = goAsync();
        EXECUTOR.execute(() -> {
            try {
                if (!store.isAccountMatching(capturedScope, capturedGen)
                        || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, capturedScope, capturedGen)) {
                    return;
                }
                try {
                    Thread.sleep(PROVIDER_COMMIT_DELAY_MS);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
                if (!store.isAccountMatching(capturedScope, capturedGen)
                        || !store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, capturedScope, capturedGen)) {
                    return;
                }

                MobileAssistantSmsHelper.SmsSyncResult syncRes =
                        MobileAssistantSmsHelper.syncIncrementalToServer(
                                appCtx,
                                store,
                                MobileAssistantSmsHelper.SOURCE_ANDROID_PUSH
                        );
                int processed = syncRes.accepted + syncRes.duplicates + syncRes.filteredOtp + syncRes.filteredByFilter;
                if (!syncRes.ok || processed == 0 || syncRes.seededInitialWatermark) {
                    // Fallback direct push if the inbox provider did not expose the newly arrived row yet.
                    if (store.isAccountMatching(capturedScope, capturedGen)
                            && store.isCapabilityEnabled(MobileAssistantStore.CAP_SMS, capturedScope, capturedGen)) {
                        MobileAssistantSmsHelper.ingestPushMessages(
                                appCtx,
                                store,
                                allowed,
                                capturedScope,
                                capturedGen
                        );
                    }
                }
            } catch (Throwable t) {
                Log.w(TAG, "SMS receiver background upload failed", t);
            } finally {
                if (pending != null) {
                    pending.finish();
                }
            }
        });
    }
}
