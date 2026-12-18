package com.im.codes;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Explicit internal BroadcastReceiver receiving PackageInstaller session status callbacks.
 * Target SDK 35+ requires a mutable PendingIntent wrapping an explicit component Intent.
 */
public final class ApkUpdateInstallReceiver extends BroadcastReceiver {

    static final String ACTION_INSTALL_STATUS = "com.im.codes.ACTION_APK_INSTALL_STATUS";
    static final String EXTRA_SESSION_ID = "com.im.codes.extra.SESSION_ID";
    static final String EXTRA_FILE_PATH = "com.im.codes.extra.APK_FILE_PATH";
    static final String EXTRA_SHA256 = "com.im.codes.extra.APK_SHA256";
    static final String EXTRA_VERSION_CODE = "com.im.codes.extra.APK_VERSION_CODE";
    static final String EXTRA_VERSION_NAME = "com.im.codes.extra.APK_VERSION_NAME";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) {
            return;
        }
        if (!ACTION_INSTALL_STATUS.equals(intent.getAction())) {
            return;
        }
        AndroidApkUpdaterPlugin.handlePackageInstallerStatusIntent(context.getApplicationContext(), intent);
    }
}
