package com.im.codes;

import androidx.annotation.NonNull;

import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

/**
 * FCM messaging service for the {@code withFcm} flavor.
 * Intercepts silent {@code mobile_assistant.command} data messages without displaying
 * a notification banner, while delegating all regular notifications and token refresh
 * callbacks directly to Capacitor's {@link MessagingService}.
 */
public class MobileAssistantFcmService extends MessagingService {
    @Override
    public void onMessageReceived(@NonNull RemoteMessage remoteMessage) {
        Map<String, String> data = remoteMessage.getData();
        if (MobileAssistantBackgroundRunner.isSilentWakeMap(data)) {
            MobileAssistantBackgroundRunner.handleSilentWake(this, data);
            return;
        }
        Map<String, String> actionData = MobileAssistantActionHelper.extractActionPushMap(data);
        if (actionData != null) {
            MobileAssistantActionHelper.handleActionPush(this, actionData);
            return;
        }
        super.onMessageReceived(remoteMessage);
    }
}
