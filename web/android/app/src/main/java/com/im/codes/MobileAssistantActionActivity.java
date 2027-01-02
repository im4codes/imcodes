package com.im.codes;

import android.app.Activity;
import android.os.Bundle;

import androidx.annotation.Nullable;

/**
 * Translucent, non-exported launch target for Android reverse-action notifications.
 * Replaces BroadcastReceiver trampolines so Android 12+ (targetSdk 36) permits
 * launching navigation, dialer, composer, and browser Intents directly from a
 * notification tap while validating capability, login-session generation, expiry,
 * and action payload synchronously in the foreground.
 */
public final class MobileAssistantActionActivity extends Activity {
    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        MobileAssistantActionHelper.handleActionActivityLaunch(this, getIntent());
        finish();
    }
}
