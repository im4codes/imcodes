import { contextBridge, ipcRenderer } from 'electron';

const VOICE_CHANNELS = {
  getPermissions: 'imcodes:pc-voice:get-permissions',
  requestPermissions: 'imcodes:pc-voice:request-permissions',
  openPrivacySettings: 'imcodes:pc-voice:open-privacy-settings',
  startListening: 'imcodes:pc-voice:start',
  stopListening: 'imcodes:pc-voice:stop',
  finalizePcmListening: 'imcodes:pc-voice:finalize-pcm',
  getSpeechModel: 'imcodes:pc-voice:get-speech-model',
  setSpeechModel: 'imcodes:pc-voice:set-speech-model',
  getSpeechModelStatus: 'imcodes:pc-voice:get-speech-model-status',
  getInputDevices: 'imcodes:pc-voice:get-input-devices',
  getInputDevice: 'imcodes:pc-voice:get-input-device',
  setInputDevice: 'imcodes:pc-voice:set-input-device',
  event: 'imcodes:pc-voice:event',
  getRemoteProviderInfo: 'imcodes:pc-voice:get-remote-provider-info',
  startRemoteSession: 'imcodes:pc-voice:start-remote-session',
  pushRemotePcm: 'imcodes:pc-voice:push-remote-pcm',
  stopRemoteSession: 'imcodes:pc-voice:stop-remote-session',
  remoteEvent: 'imcodes:pc-voice:remote-event',
  setActiveTarget: 'imcodes:pc-voice:set-active-target',
  sendToActive: 'imcodes:pc-voice:send-to-active',
  ackSendToActive: 'imcodes:pc-voice:ack-send-to-active',
  setEnginePreference: '__IMCODES_SHARED_GLOBAL_VOICE_SET_ENGINE_PREFERENCE__',
  globalDictationCommand: '__IMCODES_SHARED_GLOBAL_VOICE_GLOBAL_DICTATION_COMMAND__',
  globalDictationEvent: '__IMCODES_SHARED_GLOBAL_VOICE_GLOBAL_DICTATION_EVENT__',
  ackGlobalDictation: '__IMCODES_SHARED_GLOBAL_VOICE_ACK_GLOBAL_DICTATION__',
} as const;

const DOWNLOAD_CHANNELS = {
  pickSaveFile: 'imcodes:pc-download:pick-save-file',
  openWriter: 'imcodes:pc-download:open-writer',
  writeChunk: 'imcodes:pc-download:write-chunk',
  seekWriter: 'imcodes:pc-download:seek-writer',
  truncateWriter: 'imcodes:pc-download:truncate-writer',
  closeWriter: 'imcodes:pc-download:close-writer',
  abortWriter: 'imcodes:pc-download:abort-writer',
  getFileSize: 'imcodes:pc-download:get-file-size',
  revealFile: 'imcodes:pc-download:reveal-file',
} as const;

const UPDATER_CHANNELS = {
  getStatus: 'imcodes:pc-updater:get-status',
  check: 'imcodes:pc-updater:check',
  download: 'imcodes:pc-updater:download',
  quitAndInstall: 'imcodes:pc-updater:quit-and-install',
  event: 'imcodes:pc-updater:event',
} as const;

const CLIPBOARD_CHANNELS = {
  writeText: 'imcodes:pc-clipboard:write-text',
  readText: 'imcodes:pc-clipboard:read-text',
} as const;

const AUTH_CHANNELS = {
  startPasskey: 'imcodes:pc-auth:start-passkey',
  cancelPasskey: 'imcodes:pc-auth:cancel-passkey',
} as const;

const TCP_TUNNEL_CHANNELS = {
  open: 'imcodes:pc-tcp-tunnel:open',
  close: 'imcodes:pc-tcp-tunnel:close',
  closeAll: 'imcodes:pc-tcp-tunnel:close-all',
  navigate: 'imcodes:pc-tcp-tunnel:navigate',
  closedEvent: 'imcodes:pc-tcp-tunnel:closed',
} as const;

const LOCAL_NODE_CHANNELS = {
  getStatus: 'imcodes:pc-local-node:get-status',
  installThisComputer: 'imcodes:pc-local-node:install-this-computer',
  changed: 'imcodes:pc-local-node:changed',
} as const;

const LOCAL_AUTOMATION_CHANNELS = {
  getState: '__IMCODES_SHARED_LOCAL_AUTOMATION_GET_STATE__',
  updateConfig: '__IMCODES_SHARED_LOCAL_AUTOMATION_UPDATE_CONFIG__',
  upsertRule: '__IMCODES_SHARED_LOCAL_AUTOMATION_UPSERT_RULE__',
  deleteRule: '__IMCODES_SHARED_LOCAL_AUTOMATION_DELETE_RULE__',
  refreshDevices: '__IMCODES_SHARED_LOCAL_AUTOMATION_REFRESH_DEVICES__',
  setProximityUnlockEnabled: '__IMCODES_SHARED_LOCAL_AUTOMATION_SET_PROXIMITY_UNLOCK_ENABLED__',
  getProximityPairQr: '__IMCODES_SHARED_LOCAL_AUTOMATION_GET_PROXIMITY_PAIR_QR__',
  clearProximityPairSecret: '__IMCODES_SHARED_LOCAL_AUTOMATION_CLEAR_PROXIMITY_PAIR_SECRET__',
  openBluetoothSettings: '__IMCODES_SHARED_LOCAL_AUTOMATION_OPEN_BLUETOOTH_SETTINGS__',
  testAction: '__IMCODES_SHARED_LOCAL_AUTOMATION_TEST_ACTION__',
  pairIosWifi: '__IMCODES_SHARED_LOCAL_AUTOMATION_PAIR_IOS_WIFI__',
  getPhoneForegroundApp: '__IMCODES_SHARED_LOCAL_AUTOMATION_GET_PHONE_FOREGROUND_APP__',
  changed: '__IMCODES_SHARED_LOCAL_AUTOMATION_CHANGED__',
  notifySession: '__IMCODES_SHARED_LOCAL_AUTOMATION_NOTIFY_SESSION__',
} as const;

const SCREEN_CAPTURE_CHANNELS = {
  getState: '__IMCODES_SHARED_SCREEN_CAPTURE_GET_STATE__',
  updateConfig: '__IMCODES_SHARED_SCREEN_CAPTURE_UPDATE_CONFIG__',
  startScreenshot: '__IMCODES_SHARED_SCREEN_CAPTURE_START_SCREENSHOT__',
  startRecording: '__IMCODES_SHARED_SCREEN_CAPTURE_START_RECORDING__',
  stopRecording: '__IMCODES_SHARED_SCREEN_CAPTURE_STOP_RECORDING__',
  checkPermission: '__IMCODES_SHARED_SCREEN_CAPTURE_CHECK_PERMISSION__',
  openPermissionSettings: '__IMCODES_SHARED_SCREEN_CAPTURE_OPEN_PERMISSION_SETTINGS__',
  syncTargetSessions: '__IMCODES_SHARED_SCREEN_CAPTURE_SYNC_TARGET_SESSIONS__',
  getCapabilities: '__IMCODES_SHARED_SCREEN_CAPTURE_GET_CAPABILITIES__',
  deliverCapture: '__IMCODES_SHARED_SCREEN_CAPTURE_DELIVER_CAPTURE__',
  readDeliveryFile: '__IMCODES_SHARED_SCREEN_CAPTURE_READ_DELIVERY_FILE__',
  deliveryProgress: '__IMCODES_SHARED_SCREEN_CAPTURE_DELIVERY_PROGRESS__',
  ackDelivery: '__IMCODES_SHARED_SCREEN_CAPTURE_ACK_DELIVERY__',
  changed: '__IMCODES_SHARED_SCREEN_CAPTURE_CHANGED__',
} as const;

const WEB_BUNDLE_CHANNELS = {
  getStatus: 'imcodes:pc-web-bundle:get-status',
  check: 'imcodes:pc-web-bundle:check',
  applyAndReload: 'imcodes:pc-web-bundle:apply-and-reload',
  event: 'imcodes:pc-web-bundle:event',
} as const;

const DEEP_LINK_CHANNELS = {
  consumeLaunchUrl: 'imcodes:pc-deep-link:consume-launch',
  setReady: 'imcodes:pc-deep-link:set-ready',
  ackOpen: 'imcodes:pc-deep-link:ack',
  openEvent: 'imcodes:pc-deep-link:open',
} as const;

const SHORTCUTS_CHANNELS = {
  setRecording: 'imcodes:pc-shortcuts:set-recording',
  setRemoteDesktopCapture: 'imcodes:pc-shortcuts:set-remote-desktop-capture',
} as const;

const THEME_CHANNELS = {
  syncTheme: 'imcodes:pc-theme:sync',
} as const;

const RELAY_CHANNELS = {
  setActiveAccount: 'imcodes:pc-relay:set-active-account',
  listSaved: 'imcodes:pc-relay:list-saved',
  addRelay: 'imcodes:pc-relay:add-relay',
  authorizeFromSession: 'imcodes:pc-relay:authorize-from-session',
  loginWithPassword: 'imcodes:pc-relay:login-with-password',
  saveApiKey: 'imcodes:pc-relay:save-api-key',
  removeCredential: 'imcodes:pc-relay:remove-credential',
  fetch: 'imcodes:pc-relay:fetch',
  cancelFetch: 'imcodes:pc-relay:cancel-fetch',
} as const;

const currentProtocol = (globalThis as { location?: { protocol?: string } }).location?.protocol ?? '';
const isHttpContext = currentProtocol === 'https:' || currentProtocol === 'http:';

if (isHttpContext) {
  const voiceBridge = Object.freeze({
    isNativeSpeechSupported: () => process.platform === 'darwin' || process.platform === 'win32',
    getPermissions: () => ipcRenderer.invoke(VOICE_CHANNELS.getPermissions),
    requestPermissions: () => ipcRenderer.invoke(VOICE_CHANNELS.requestPermissions),
    openPrivacySettings: (target: 'microphone' | 'speech') =>
      ipcRenderer.invoke(VOICE_CHANNELS.openPrivacySettings, target),
    startListening: (options?: { locale?: string; initialPcmBase64?: string; finalizeOnly?: boolean; hotwords?: string[]; fallbackReason?: string }) =>
      ipcRenderer.invoke(VOICE_CHANNELS.startListening, options ?? {}),
    supportsPcmFinalize: true,
    supportsSystemPcmFinalize: process.platform === 'darwin',
    finalizePcmListening: (options: { locale?: string; pcmBase64: string; hotwords?: string[]; fallbackReason?: string }) =>
      ipcRenderer.invoke(VOICE_CHANNELS.finalizePcmListening, options),
    stopListening: (options?: { abort?: boolean }) =>
      ipcRenderer.invoke(VOICE_CHANNELS.stopListening, options ?? {}),
    getSpeechModel: () => ipcRenderer.invoke(VOICE_CHANNELS.getSpeechModel),
    setSpeechModel: (model: 'system' | 'qwen3-0.6b' | 'qwen3-1.7b') =>
      ipcRenderer.invoke(VOICE_CHANNELS.setSpeechModel, model),
    getSpeechModelStatus: () => ipcRenderer.invoke(VOICE_CHANNELS.getSpeechModelStatus),
    getInputDevices: () => ipcRenderer.invoke(VOICE_CHANNELS.getInputDevices),
    getInputDevice: () => ipcRenderer.invoke(VOICE_CHANNELS.getInputDevice),
    setInputDevice: (uid: string) =>
      ipcRenderer.invoke(VOICE_CHANNELS.setInputDevice, uid),
    subscribe: (listener: (event: unknown) => void) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_ipcEvent: unknown, payload: unknown) => {
        listener(payload);
      };
      ipcRenderer.on(VOICE_CHANNELS.event, handler);
      return () => {
        ipcRenderer.removeListener(VOICE_CHANNELS.event, handler);
      };
    },
    getRemoteProviderInfo: () => ipcRenderer.invoke(VOICE_CHANNELS.getRemoteProviderInfo),
    startRemoteSession: (options: { sessionId: string; locale?: string; hotwords?: string[] }) =>
      ipcRenderer.invoke(VOICE_CHANNELS.startRemoteSession, options ?? {}),
    pushRemotePcm: (options: { sessionId: string; pcmBase64: string }) =>
      ipcRenderer.invoke(VOICE_CHANNELS.pushRemotePcm, options ?? {}),
    stopRemoteSession: (options: { sessionId: string; abort?: boolean }) =>
      ipcRenderer.invoke(VOICE_CHANNELS.stopRemoteSession, options ?? {}),
    subscribeRemoteEvents: (listener: (event: unknown) => void) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_ipcEvent: unknown, payload: unknown) => {
        listener(payload);
      };
      ipcRenderer.on(VOICE_CHANNELS.remoteEvent, handler);
      return () => {
        ipcRenderer.removeListener(VOICE_CHANNELS.remoteEvent, handler);
      };
    },
    setActiveTarget: (target: unknown) =>
      ipcRenderer.invoke(VOICE_CHANNELS.setActiveTarget, target ?? null).catch(() => false),
    subscribeSendToActive: (listener: (payload: unknown) => void) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_ipcEvent: unknown, payload: unknown) => {
        listener(payload);
      };
      ipcRenderer.on(VOICE_CHANNELS.sendToActive, handler);
      return () => {
        ipcRenderer.removeListener(VOICE_CHANNELS.sendToActive, handler);
      };
    },
    ackSendToActive: (requestId: string, result: unknown) => {
      if (typeof requestId !== 'string' || !requestId) return Promise.resolve(false);
      const payload = result && typeof result === 'object' ? { requestId, ...(result as Record<string, unknown>) } : { requestId, ok: false };
      return ipcRenderer.invoke(VOICE_CHANNELS.ackSendToActive, payload).catch(() => false);
    },
    setEnginePreference: (preference: unknown) =>
      ipcRenderer.invoke(VOICE_CHANNELS.setEnginePreference, preference ?? { mode: 'local' }).catch(() => false),
    subscribeGlobalDictationCommand: (listener: (payload: unknown) => void) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_ipcEvent: unknown, payload: unknown) => {
        listener(payload);
      };
      ipcRenderer.on(VOICE_CHANNELS.globalDictationCommand, handler);
      return () => {
        ipcRenderer.removeListener(VOICE_CHANNELS.globalDictationCommand, handler);
      };
    },
    sendGlobalDictationEvent: (envelope: unknown) =>
      ipcRenderer.invoke(VOICE_CHANNELS.globalDictationEvent, envelope ?? null).catch(() => false),
    ackGlobalDictation: (ack: unknown) =>
      ipcRenderer.invoke(VOICE_CHANNELS.ackGlobalDictation, ack ?? null).catch(() => false),
  });

  const downloadsBridge = Object.freeze({
    pickSaveFile: (options?: { suggestedName?: string }) =>
      ipcRenderer.invoke(DOWNLOAD_CHANNELS.pickSaveFile, options ?? {}),
    openWriter: (options: { handleId: string; keepExistingData?: boolean }) =>
      ipcRenderer.invoke(DOWNLOAD_CHANNELS.openWriter, options ?? {}),
    writeChunk: (options: { writerId: string; chunk: Uint8Array | ArrayBuffer }) =>
      ipcRenderer.invoke(DOWNLOAD_CHANNELS.writeChunk, options ?? {}),
    seekWriter: (options: { writerId: string; position: number }) =>
      ipcRenderer.invoke(DOWNLOAD_CHANNELS.seekWriter, options ?? {}),
    truncateWriter: (options: { writerId: string; size: number }) =>
      ipcRenderer.invoke(DOWNLOAD_CHANNELS.truncateWriter, options ?? {}),
    closeWriter: (options: { writerId: string }) =>
      ipcRenderer.invoke(DOWNLOAD_CHANNELS.closeWriter, options ?? {}),
    abortWriter: (options: { writerId: string }) =>
      ipcRenderer.invoke(DOWNLOAD_CHANNELS.abortWriter, options ?? {}),
    getFileSize: (options: { handleId: string }) =>
      ipcRenderer.invoke(DOWNLOAD_CHANNELS.getFileSize, options ?? {}),
    revealFile: (options: { handleId: string }) =>
      ipcRenderer.invoke(DOWNLOAD_CHANNELS.revealFile, options ?? {}),
  });

  const updaterBridge = Object.freeze({
    getStatus: () => ipcRenderer.invoke(UPDATER_CHANNELS.getStatus),
    checkForUpdates: () => ipcRenderer.invoke(UPDATER_CHANNELS.check),
    downloadUpdate: () => ipcRenderer.invoke(UPDATER_CHANNELS.download),
    quitAndInstall: () => ipcRenderer.invoke(UPDATER_CHANNELS.quitAndInstall),
    subscribe: (listener: (status: unknown) => void) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_ipcEvent: unknown, payload: unknown) => {
        listener(payload);
      };
      ipcRenderer.on(UPDATER_CHANNELS.event, handler);
      return () => {
        ipcRenderer.removeListener(UPDATER_CHANNELS.event, handler);
      };
    },
  });

  const clipboardBridge = Object.freeze({
    writeText: (text: string) => {
      if (typeof text !== 'string' || text.length === 0) {
        return Promise.resolve(false);
      }
      return ipcRenderer.invoke(CLIPBOARD_CHANNELS.writeText, text);
    },
    readText: () => ipcRenderer.invoke(CLIPBOARD_CHANNELS.readText),
  });

  const authBridge = Object.freeze({
    startPasskeyAuth: (options?: { action?: 'login' | 'register'; displayName?: string; deviceName?: string }) =>
      ipcRenderer.invoke(AUTH_CHANNELS.startPasskey, options ?? {}),
    cancelPasskeyAuth: () =>
      ipcRenderer.invoke(AUTH_CHANNELS.cancelPasskey),
  });

  const localTunnelBridge = Object.freeze({
    open: (options: { wsUrl: string; preferredPorts?: number[] }) =>
      ipcRenderer.invoke(TCP_TUNNEL_CHANNELS.open, options ?? {}),
    close: (options: { tunnelId: string }) =>
      ipcRenderer.invoke(TCP_TUNNEL_CHANNELS.close, options ?? {}),
    closeAll: () =>
      ipcRenderer.invoke(TCP_TUNNEL_CHANNELS.closeAll),
    navigate: (options: { tunnelId: string; delta: -1 | 1 }) =>
      ipcRenderer.invoke(TCP_TUNNEL_CHANNELS.navigate, options ?? {}),
    subscribeClosed: (listener: (event: { tunnelId: string; reason?: string }) => void) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_ipcEvent: unknown, payload: unknown) => {
        if (payload && typeof payload === 'object') {
          listener(payload as { tunnelId: string; reason?: string });
        }
      };
      ipcRenderer.on(TCP_TUNNEL_CHANNELS.closedEvent, handler);
      return () => {
        ipcRenderer.removeListener(TCP_TUNNEL_CHANNELS.closedEvent, handler);
      };
    },
  });

  const localNodeBridge = Object.freeze({
    getStatus: () => ipcRenderer.invoke(LOCAL_NODE_CHANNELS.getStatus),
    installThisComputer: () => ipcRenderer.invoke(LOCAL_NODE_CHANNELS.installThisComputer),
    onChanged: (listener: (status: unknown) => void) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_ipcEvent: unknown, payload: unknown) => {
        listener(payload);
      };
      ipcRenderer.on(LOCAL_NODE_CHANNELS.changed, handler);
      return () => {
        ipcRenderer.removeListener(LOCAL_NODE_CHANNELS.changed, handler);
      };
    },
  });

  const webBundleBridge = Object.freeze({
    getStatus: () => ipcRenderer.invoke(WEB_BUNDLE_CHANNELS.getStatus),
    check: () => ipcRenderer.invoke(WEB_BUNDLE_CHANNELS.check),
    applyAndReload: (options?: { bypassActiveIfNoPending?: boolean }) =>
      ipcRenderer.invoke(WEB_BUNDLE_CHANNELS.applyAndReload, options ?? {}),
    subscribe: (listener: (status: unknown) => void) => {
      if (typeof listener !== 'function') return () => {};
      const handler = (_ipcEvent: unknown, payload: unknown) => {
        listener(payload);
      };
      ipcRenderer.on(WEB_BUNDLE_CHANNELS.event, handler);
      return () => {
        ipcRenderer.removeListener(WEB_BUNDLE_CHANNELS.event, handler);
      };
    },
  });

  const deepLinkListeners = new Set<(rawUrl: string) => void>();
  const pendingAckSeqsByUrl = new Map<string, number[]>();
  let deepLinkIpcAttached = false;
  const handleDeepLinkIpcEvent = (_ipcEvent: unknown, payload: unknown) => {
    let rawUrl = '';
    let seq: number | null = null;
    if (typeof payload === 'string') {
      rawUrl = payload;
    } else if (payload && typeof payload === 'object') {
      const candidate = payload as { url?: unknown; seq?: unknown };
      if (typeof candidate.url === 'string') rawUrl = candidate.url;
      if (typeof candidate.seq === 'number' && Number.isSafeInteger(candidate.seq)) seq = candidate.seq;
    }
    if (!rawUrl) return;
    if (seq !== null) {
      const queue = pendingAckSeqsByUrl.get(rawUrl) ?? [];
      queue.push(seq);
      pendingAckSeqsByUrl.set(rawUrl, queue);
    }
    for (const listener of [...deepLinkListeners]) {
      try {
        listener(rawUrl);
      } catch {
        // Isolate subscriber errors so remaining listeners still receive events.
      }
    }
  };
  const notifyDeepLinkReady = (ready: boolean) => {
    void ipcRenderer.invoke(DEEP_LINK_CHANNELS.setReady, ready).catch(() => {});
  };
  const teardownDeepLinkListeners = () => {
    pendingAckSeqsByUrl.clear();
    void ipcRenderer.invoke(SHORTCUTS_CHANNELS.setRecording, false).catch(() => {});
    void ipcRenderer.invoke(SHORTCUTS_CHANNELS.setRemoteDesktopCapture, false).catch(() => {});
    void ipcRenderer.invoke(VOICE_CHANNELS.setActiveTarget, null).catch(() => {});
    if (!deepLinkIpcAttached) return;
    deepLinkIpcAttached = false;
    deepLinkListeners.clear();
    ipcRenderer.removeListener(DEEP_LINK_CHANNELS.openEvent, handleDeepLinkIpcEvent);
    notifyDeepLinkReady(false);
  };
  const globalListenerTarget = globalThis as unknown as {
    addEventListener?: (ev: string, fn: () => void) => void;
  };
  if (typeof globalListenerTarget.addEventListener === 'function') {
    globalListenerTarget.addEventListener('pagehide', teardownDeepLinkListeners);
  }

  const deepLinkBridge = Object.freeze({
    consumeLaunchUrl: () => ipcRenderer.invoke(DEEP_LINK_CHANNELS.consumeLaunchUrl),
    ack: (rawUrl: string) => {
      if (typeof rawUrl !== 'string' || rawUrl.length === 0) return Promise.resolve({ ok: false });
      const queue = pendingAckSeqsByUrl.get(rawUrl);
      const seq = queue && queue.length > 0 ? queue.shift() : undefined;
      if (queue && queue.length === 0) pendingAckSeqsByUrl.delete(rawUrl);
      return ipcRenderer
        .invoke(DEEP_LINK_CHANNELS.ackOpen, seq !== undefined ? { url: rawUrl, seq } : { url: rawUrl })
        .catch(() => ({ ok: false }));
    },
    subscribe: (listener: (rawUrl: string) => void) => {
      if (typeof listener !== 'function') return () => {};
      const wasEmpty = deepLinkListeners.size === 0;
      deepLinkListeners.add(listener);
      if (wasEmpty && !deepLinkIpcAttached) {
        deepLinkIpcAttached = true;
        ipcRenderer.on(DEEP_LINK_CHANNELS.openEvent, handleDeepLinkIpcEvent);
        notifyDeepLinkReady(true);
      }
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        deepLinkListeners.delete(listener);
        if (deepLinkListeners.size === 0 && deepLinkIpcAttached) {
          deepLinkIpcAttached = false;
          pendingAckSeqsByUrl.clear();
          ipcRenderer.removeListener(DEEP_LINK_CHANNELS.openEvent, handleDeepLinkIpcEvent);
          notifyDeepLinkReady(false);
        }
      };
    },
  });

  const shortcutsBridge = Object.freeze({
    setRecording: (recording: boolean) =>
      ipcRenderer.invoke(SHORTCUTS_CHANNELS.setRecording, Boolean(recording)).catch(() => false),
    setRemoteDesktopCapture: (active: boolean) =>
      ipcRenderer.invoke(SHORTCUTS_CHANNELS.setRemoteDesktopCapture, Boolean(active)).catch(() => false),
  });

  const themeBridge = Object.freeze({
    syncTheme: (mode: 'dark' | 'light' | 'system', resolved: 'dark' | 'light') =>
      ipcRenderer.invoke(THEME_CHANNELS.syncTheme, { mode, resolved }).catch(() => false),
  });

  const relaysBridge = Object.freeze({
    setActiveAccount: (input: { userId: string | null }) =>
      ipcRenderer.invoke(RELAY_CHANNELS.setActiveAccount, input),
    listSaved: () => ipcRenderer.invoke(RELAY_CHANNELS.listSaved),
    addRelay: (input: { url: string; label?: string }) =>
      ipcRenderer.invoke(RELAY_CHANNELS.addRelay, input),
    authorizeFromSession: (input: { origin: string }) =>
      ipcRenderer.invoke(RELAY_CHANNELS.authorizeFromSession, input),
    loginWithPassword: (input: { origin: string; username: string; password: string }) =>
      ipcRenderer.invoke(RELAY_CHANNELS.loginWithPassword, input),
    saveApiKey: (input: { origin: string; apiKey: string }) =>
      ipcRenderer.invoke(RELAY_CHANNELS.saveApiKey, input),
    removeCredential: (input: { origin: string }) =>
      ipcRenderer.invoke(RELAY_CHANNELS.removeCredential, input),
    fetch: (input: {
      origin: string;
      path: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      bodyBytes?: Uint8Array;
      requestId?: string;
      timeoutMs?: number;
    }) => ipcRenderer.invoke(RELAY_CHANNELS.fetch, input),
    cancelFetch: (input: { origin: string; requestId: string }) =>
      ipcRenderer.invoke(RELAY_CHANNELS.cancelFetch, input),
  });

  const localAutomationBridge = Object.freeze({
    getState: () => ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.getState),
    updateConfig: (config: unknown) => ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.updateConfig, config),
    upsertRule: (rule: unknown) => ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.upsertRule, rule),
    deleteRule: (ruleId: string) => ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.deleteRule, ruleId),
    refreshDevices: () => ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.refreshDevices),
    setProximityUnlockEnabled: (enabled: boolean) =>
      ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.setProximityUnlockEnabled, Boolean(enabled)),
    getProximityPairQr: () => ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.getProximityPairQr),
    clearProximityPairSecret: () => ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.clearProximityPairSecret),
    openBluetoothSettings: () => ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.openBluetoothSettings),
    testAction: (actions: unknown[]) => ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.testAction, actions),
    pairIosWifi: (options?: unknown) => ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.pairIosWifi, options ?? {}),
    getPhoneForegroundApp: (deviceId: string) =>
      ipcRenderer.invoke(LOCAL_AUTOMATION_CHANNELS.getPhoneForegroundApp, String(deviceId ?? '')),
    onChanged: (listener: (state: unknown) => void) => {
      const wrapped = (_event: unknown, state: unknown) => {
        try {
          listener(state);
        } catch {
          // ignore listener errors
        }
      };
      ipcRenderer.on(LOCAL_AUTOMATION_CHANNELS.changed, wrapped);
      return () => {
        ipcRenderer.removeListener(LOCAL_AUTOMATION_CHANNELS.changed, wrapped);
      };
    },
    onNotifySession: (listener: (payload: unknown) => void) => {
      const wrapped = (_event: unknown, payload: unknown) => {
        try {
          listener(payload);
        } catch {
          // ignore listener errors
        }
      };
      ipcRenderer.on(LOCAL_AUTOMATION_CHANNELS.notifySession, wrapped);
      return () => {
        ipcRenderer.removeListener(LOCAL_AUTOMATION_CHANNELS.notifySession, wrapped);
      };
    },
  });

  const screenCaptureBridge = Object.freeze({
    getState: () => ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.getState),
    updateConfig: (config: unknown) => ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.updateConfig, config),
    startScreenshot: () => ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.startScreenshot),
    startRecording: () => ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.startRecording),
    stopRecording: () => ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.stopRecording),
    checkPermission: () => ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.checkPermission),
    openPermissionSettings: () => ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.openPermissionSettings),
    syncTargetSessions: (sessions: unknown[]) =>
      ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.syncTargetSessions, sessions),
    getCapabilities: (query?: unknown) => ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.getCapabilities, query),
    readDeliveryFile: (request: unknown) => ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.readDeliveryFile, request),
    reportDeliveryProgress: (progress: unknown) => ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.deliveryProgress, progress),
    ackDelivery: (ack: unknown) => ipcRenderer.invoke(SCREEN_CAPTURE_CHANNELS.ackDelivery, ack),
    onDeliverCapture: (listener: (request: unknown) => void) => {
      const wrapped = (_event: unknown, request: unknown) => {
        try {
          listener(request);
        } catch {
          // ignore listener errors
        }
      };
      ipcRenderer.on(SCREEN_CAPTURE_CHANNELS.deliverCapture, wrapped);
      return () => {
        ipcRenderer.removeListener(SCREEN_CAPTURE_CHANNELS.deliverCapture, wrapped);
      };
    },
    onChanged: (listener: (state: unknown) => void) => {
      const wrapped = (_event: unknown, state: unknown) => {
        try {
          listener(state);
        } catch {
          // ignore listener errors
        }
      };
      ipcRenderer.on(SCREEN_CAPTURE_CHANNELS.changed, wrapped);
      return () => {
        ipcRenderer.removeListener(SCREEN_CAPTURE_CHANNELS.changed, wrapped);
      };
    },
  });

  const rawAppVersion = typeof process !== 'undefined' && typeof process.env?.IMCODES_PC_APP_VERSION === 'string'
    ? process.env.IMCODES_PC_APP_VERSION.trim()
    : '';

  contextBridge.exposeInMainWorld('imcodesPcDeepLink', deepLinkBridge);
  // Expose the exact same frozen screenCapture bridge under both the acceptance-specified
  // `window.imcodesPcApp.screenCapture` entrypoint and the repo-wide `__IMCODES_PC_APP__` global.
  contextBridge.exposeInMainWorld('imcodesPcApp', Object.freeze({
    screenCapture: screenCaptureBridge,
  }));
  contextBridge.exposeInMainWorld('__IMCODES_PC_APP__', Object.freeze({
    platform: process.platform,
    statusTickerSupported: process.platform === 'darwin' || process.platform === 'win32',
    isElectron: true,
    ...(rawAppVersion ? { appVersion: rawAppVersion } : {}),
    voice: voiceBridge,
    downloads: downloadsBridge,
    updater: updaterBridge,
    clipboard: clipboardBridge,
    auth: authBridge,
    localTunnel: localTunnelBridge,
    localNode: localNodeBridge,
    localAutomation: localAutomationBridge,
    screenCapture: screenCaptureBridge,
    webBundle: webBundleBridge,
    deepLink: deepLinkBridge,
    shortcuts: shortcutsBridge,
    theme: themeBridge,
    relays: relaysBridge,
  }));
}
