import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.im.codes',
  appName: 'IM.codes',
  webDir: 'dist',
  server: {
    iosScheme: 'https',
    androidScheme: 'https',
    // During development, point to the Vite dev server for live reload.
    // Comment out for production builds.
    // url: 'http://localhost:5173',
    // cleartext: true,
  },
  plugins: {
    CapacitorUpdater: {
      appReadyTimeout: 30000,
      autoUpdate: false,
      directUpdate: false,
      autoDeleteFailed: true,
      autoDeletePrevious: true,
      resetWhenUpdate: true,
      statsUrl: '',
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
    SplashScreen: {
      // Skip Capacitor's extra launch hold so the matching #0a0e1a WebView splash takes over immediately.
      launchShowDuration: 0,
      launchAutoHide: true,
      launchFadeOutDuration: 0,
      backgroundColor: '#0a0e1a',
      showSpinner: false,
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#0f172a',
    },
  },
  ios: {
    contentInset: 'never',
    backgroundColor: '#0a0e1a',
    handleApplicationNotifications: false,
  },
  android: {
    allowMixedContent: false,
  },
};

export default config;
