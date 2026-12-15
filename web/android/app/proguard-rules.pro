# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# Keep custom native foreground transfer & background push services and Capacitor plugins for release builds.
-keep class com.im.codes.FileTransferForegroundService { *; }
-keep class com.im.codes.FileTransferKeepAlivePlugin { *; }
-keep class com.im.codes.BackgroundPushService { *; }
-keep class com.im.codes.BackgroundPushPlugin { *; }
-keep class com.im.codes.BackgroundPushBootReceiver { *; }
-keep class com.im.codes.AndroidApkUpdaterPlugin { *; }
-keep class com.im.codes.ApkUpdateVerifier { *; }
-keep class com.im.codes.ApkUpdateVerifier$* { *; }
-keep class com.im.codes.LocalTcpTunnelPlugin { *; }
-keep class com.im.codes.LocalTcpTunnelSession { *; }
-keep class com.im.codes.LocalTcpTunnelSession$* { *; }
-keep class com.im.codes.MainActivity$SplashBridge { *; }
-keep class com.im.codes.MainActivity$SplashWarmRestorePlugin { *; }

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
