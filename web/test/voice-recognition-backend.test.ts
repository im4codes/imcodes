/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
const bridges = vi.hoisted(() => ({ legacy: {}, streaming: {}, register: vi.fn() }));
vi.mock('@capgo/capacitor-speech-recognition', () => ({ SpeechRecognition: bridges.legacy }));
vi.mock('@capacitor/core', () => ({ registerPlugin: bridges.register.mockReturnValue(bridges.streaming) }));
afterEach(() => { localStorage.clear(); vi.unstubAllGlobals(); vi.resetModules(); });
describe('shared native voice bridge', () => {
  it('defaults to Apple built-in SpeechRecognition on iOS and Qwen3-ASR offline streaming on Android', async () => {
    vi.stubGlobal('Capacitor', { getPlatform: () => 'ios', isPluginAvailable: (name: string) => name === 'StreamingSpeech' });
    const iosMod = await import('../src/voice-recognition-backend.js');
    expect(iosMod.getVoiceRecognitionEngine()).toBe('system');
    expect(iosMod.getNativeSpeechRecognition()).toBe(bridges.legacy);
    expect(iosMod.isNativeTranscribePcmSupported()).toBe(false);

    localStorage.setItem(iosMod.VOICE_ENGINE_STORAGE_KEY, 'unexpected');
    expect(iosMod.getVoiceRecognitionEngine()).toBe('system');

    vi.resetModules();
    localStorage.clear();
    vi.stubGlobal('Capacitor', { getPlatform: () => 'android', isPluginAvailable: (name: string) => name === 'StreamingSpeech' });
    const androidMod = await import('../src/voice-recognition-backend.js');
    expect(androidMod.getVoiceRecognitionEngine()).toBe('builtin');
    expect(androidMod.getNativeSpeechRecognition()).toBe(bridges.streaming);
    expect(bridges.register).toHaveBeenCalledWith('StreamingSpeech');
  });
  it.each(['android', 'ios'])('switches between builtin and system/Apple recognizer on %s when persisted', async platform => {
    vi.stubGlobal('Capacitor', { getPlatform: () => platform, isPluginAvailable: (name: string) => name === 'StreamingSpeech' });
    const {
      VOICE_ENGINE_STORAGE_KEY,
      getNativeSpeechRecognition,
      getVoiceRecognitionEngine,
      isIosNativePlatform,
      setVoiceRecognitionEngine,
    } = await import('../src/voice-recognition-backend.js');
    expect(isIosNativePlatform()).toBe(platform === 'ios');
    if (platform === 'ios') {
      expect(getVoiceRecognitionEngine()).toBe('system');
      expect(getNativeSpeechRecognition()).toBe(bridges.legacy);
    } else {
      expect(getVoiceRecognitionEngine()).toBe('builtin');
      expect(getNativeSpeechRecognition()).toBe(bridges.streaming);
    }

    setVoiceRecognitionEngine('builtin');
    expect(localStorage.getItem(VOICE_ENGINE_STORAGE_KEY)).toBe('builtin');
    expect(getVoiceRecognitionEngine()).toBe('builtin');
    expect(getNativeSpeechRecognition()).toBe(bridges.streaming);

    setVoiceRecognitionEngine('system');
    expect(localStorage.getItem(VOICE_ENGINE_STORAGE_KEY)).toBe('system');
    expect(getVoiceRecognitionEngine()).toBe('system');
    expect(getNativeSpeechRecognition()).toBe(bridges.legacy);
  });
  it.each(['en-US', 'ja-JP', 'zh-TW', 'fr-FR', 'ru-RU'])('uses multilingual offline recognition for %s', async language => {
    vi.stubGlobal('navigator', { language });
    vi.stubGlobal('Capacitor', { isPluginAvailable: () => true });
    const { getNativeSpeechRecognition } = await import('../src/voice-recognition-backend.js');
    expect(getNativeSpeechRecognition()).toBe(bridges.streaming);
  });
  it('keeps an old native binary functional after a web-only update', async () => {
    vi.stubGlobal('Capacitor', { isPluginAvailable: () => false });
    const { getNativeSpeechRecognition, setVoiceRecognitionEngine } = await import('../src/voice-recognition-backend.js');
    expect(getNativeSpeechRecognition()).toBe(bridges.legacy);
    setVoiceRecognitionEngine('builtin');
    expect(getNativeSpeechRecognition()).toBe(bridges.legacy);
  });
  it('does not assume native registration in browsers or older bridge versions', async () => {
    vi.stubGlobal('Capacitor', undefined);
    const { getNativeSpeechRecognition, getNativeSystemTts } = await import('../src/voice-recognition-backend.js');
    expect(getNativeSpeechRecognition()).toBe(bridges.legacy);
    expect(getNativeSystemTts()).toBeNull();
  });
  it('exposes getNativeSystemTts only when StreamingSpeech provides native TTS methods', async () => {
    vi.stubGlobal('Capacitor', { getPlatform: () => 'ios', isPluginAvailable: (name: string) => name === 'StreamingSpeech' });
    const modEmpty = await import('../src/voice-recognition-backend.js');
    expect(modEmpty.getNativeSystemTts()).toBeNull();

    vi.resetModules();
    Object.assign(bridges.streaming, { speak: vi.fn(), stopSpeaking: vi.fn() });
    const modReady = await import('../src/voice-recognition-backend.js');
    expect(modReady.getNativeSystemTts()).toBe(bridges.streaming);
    delete (bridges.streaming as Record<string, unknown>).speak;
    delete (bridges.streaming as Record<string, unknown>).stopSpeaking;
  });

  it('exposes getNativeRawPcmCapture only when StreamingSpeech provides raw PCM capture methods', async () => {
    vi.stubGlobal('Capacitor', { getPlatform: () => 'ios', isPluginAvailable: (name: string) => name === 'StreamingSpeech' });
    const modEmpty = await import('../src/voice-recognition-backend.js');
    expect(modEmpty.getNativeRawPcmCapture()).toBeNull();

    vi.resetModules();
    Object.assign(bridges.streaming, {
      startRawPcmCapture: vi.fn(),
      stopRawPcmCapture: vi.fn(),
      addListener: vi.fn(),
    });
    const modReady = await import('../src/voice-recognition-backend.js');
    expect(modReady.getNativeRawPcmCapture()).toBe(bridges.streaming);
    delete (bridges.streaming as Record<string, unknown>).startRawPcmCapture;
    delete (bridges.streaming as Record<string, unknown>).stopRawPcmCapture;
    delete (bridges.streaming as Record<string, unknown>).addListener;

    vi.resetModules();
    vi.stubGlobal('Capacitor', { getPlatform: () => 'web', isPluginAvailable: () => true });
    Object.assign(bridges.streaming, {
      startRawPcmCapture: vi.fn(),
      stopRawPcmCapture: vi.fn(),
      addListener: vi.fn(),
    });
    const modWeb = await import('../src/voice-recognition-backend.js');
    expect(modWeb.getNativeRawPcmCapture()).toBeNull();
    delete (bridges.streaming as Record<string, unknown>).startRawPcmCapture;
    delete (bridges.streaming as Record<string, unknown>).stopRawPcmCapture;
    delete (bridges.streaming as Record<string, unknown>).addListener;
  });

  it('exposes getNativeOfflineSpeechModelManager on iOS and Android native shells with offline model methods', async () => {
    vi.stubGlobal('Capacitor', { getPlatform: () => 'ios', isPluginAvailable: (name: string) => name === 'StreamingSpeech' });
    const modMissing = await import('../src/voice-recognition-backend.js');
    expect(modMissing.getNativeOfflineSpeechModelManager()).toBeNull();

    Object.assign(bridges.streaming, {
      getOfflineModelStatus: vi.fn(),
      downloadOfflineModel: vi.fn(),
      cancelOfflineModelDownload: vi.fn(),
      deleteOfflineModel: vi.fn(),
    });
    vi.resetModules();
    const modIos = await import('../src/voice-recognition-backend.js');
    expect(modIos.getNativeOfflineSpeechModelManager()).toBe(bridges.streaming);

    vi.resetModules();
    vi.stubGlobal('Capacitor', { getPlatform: () => 'android', isPluginAvailable: (name: string) => name === 'StreamingSpeech' });
    const modAndroid = await import('../src/voice-recognition-backend.js');
    expect(modAndroid.isAndroidNativePlatform()).toBe(true);
    expect(modAndroid.getNativeOfflineSpeechModelManager()).toBe(bridges.streaming);

    vi.resetModules();
    vi.stubGlobal('Capacitor', { getPlatform: () => 'web', isPluginAvailable: () => true });
    const modWeb = await import('../src/voice-recognition-backend.js');
    expect(modWeb.getNativeOfflineSpeechModelManager()).toBeNull();

    for (const key of ['getOfflineModelStatus', 'downloadOfflineModel', 'cancelOfflineModelDownload', 'deleteOfflineModel']) {
      delete (bridges.streaming as Record<string, unknown>)[key];
    }
  });

  it('rejects Capacitor Proxy methods on older iOS and Android shells using Capacitor.PluginHeaders and reports shell outdated', async () => {
    const proxyPlugin = new Proxy({}, {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        return () => Promise.reject(new Error(`"StreamingSpeech.${String(prop)}()" is not implemented`));
      },
    });
    bridges.register.mockReturnValue(proxyPlugin);
    try {
      // Old native iOS binary: StreamingSpeech exists, PluginHeaders only has available/start/stop
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          { name: 'StreamingSpeech', methods: [{ name: 'available' }, { name: 'start' }, { name: 'stop' }] },
        ],
      });
      const oldIos = await import('../src/voice-recognition-backend.js');
      expect(oldIos.getNativeOfflineSpeechModelManager()).toBeNull();
      expect(oldIos.isNativeOfflineModelShellOutdated()).toBe(true);

      // New native iOS binary: PluginHeaders includes all 4 offline model management methods
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available' },
              { name: 'getOfflineModelStatus' },
              { name: 'downloadOfflineModel' },
              { name: 'cancelOfflineModelDownload' },
              { name: 'deleteOfflineModel' },
            ],
          },
        ],
      });
      const newIos = await import('../src/voice-recognition-backend.js');
      expect(newIos.getNativeOfflineSpeechModelManager()).toBe(proxyPlugin);
      expect(newIos.isNativeOfflineModelShellOutdated()).toBe(false);

      // Old Android shell: missing 4 offline methods -> reports outdated without calling missing methods
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'android',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'available' }] }],
      });
      const oldAndroidMod = await import('../src/voice-recognition-backend.js');
      expect(oldAndroidMod.getNativeOfflineSpeechModelManager()).toBeNull();
      expect(oldAndroidMod.isNativeOfflineModelShellOutdated()).toBe(true);

      // New Android shell: exposes all 4 offline model management methods
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'android',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [
              { name: 'available' },
              { name: 'getOfflineModelStatus' },
              { name: 'downloadOfflineModel' },
              { name: 'cancelOfflineModelDownload' },
              { name: 'deleteOfflineModel' },
            ],
          },
        ],
      });
      const newAndroidMod = await import('../src/voice-recognition-backend.js');
      expect(newAndroidMod.getNativeOfflineSpeechModelManager()).toBe(proxyPlugin);
      expect(newAndroidMod.isNativeOfflineModelShellOutdated()).toBe(false);

      // Web platform is never flagged as outdated native shell
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'web',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'available' }] }],
      });
      const webMod = await import('../src/voice-recognition-backend.js');
      expect(webMod.getNativeOfflineSpeechModelManager()).toBeNull();
      expect(webMod.isNativeOfflineModelShellOutdated()).toBe(false);
    } finally {
      bridges.register.mockReturnValue(bridges.streaming);
    }
  });

  it('auto-triggers Android Wi-Fi background download only when idle, Wi-Fi, and not suppressed', async () => {
    const getOfflineModelStatus = vi.fn();
    const downloadOfflineModel = vi.fn(async () => ({ started: true, status: { status: 'downloading' } }));
    Object.assign(bridges.streaming, {
      getOfflineModelStatus,
      downloadOfflineModel,
      cancelOfflineModelDownload: vi.fn(),
      deleteOfflineModel: vi.fn(),
    });
    try {
      vi.resetModules();
      vi.stubGlobal('Capacitor', { getPlatform: () => 'android', isPluginAvailable: (name: string) => name === 'StreamingSpeech' });
      const mod = await import('../src/voice-recognition-backend.js');

      // Cellular does not auto-start
      getOfflineModelStatus.mockResolvedValueOnce({ status: 'idle', networkType: 'cellular', supported: true });
      expect(await mod.maybeTriggerAndroidOfflineModelAutoDownload()).toBe(false);
      expect(downloadOfflineModel).not.toHaveBeenCalled();

      // Suppressed flag blocks auto-start
      mod.setOfflineModelAutoDownloadSuppressed(true);
      getOfflineModelStatus.mockResolvedValueOnce({ status: 'idle', networkType: 'wifi', supported: true });
      expect(await mod.maybeTriggerAndroidOfflineModelAutoDownload()).toBe(false);
      expect(downloadOfflineModel).not.toHaveBeenCalled();

      // Unsuppressed Wi-Fi + idle starts background download
      mod.setOfflineModelAutoDownloadSuppressed(false);
      getOfflineModelStatus.mockResolvedValueOnce({ status: 'idle', networkType: 'wifi', supported: true });
      expect(await mod.maybeTriggerAndroidOfflineModelAutoDownload()).toBe(true);
      expect(downloadOfflineModel).toHaveBeenCalledWith({ allowCellular: false });
    } finally {
      for (const key of ['getOfflineModelStatus', 'downloadOfflineModel', 'cancelOfflineModelDownload', 'deleteOfflineModel']) {
        delete (bridges.streaming as Record<string, unknown>)[key];
      }
    }
  });

  it('dispatches isNativeTranscribePcmSupported and transcribeNativePcm by engine and rejects old shells missing transcribeSystemPcm on iOS default', async () => {
    const transcribePcm = vi.fn(async () => ({ text: 'qwen result' }));
    const transcribeSystemPcm = vi.fn(async () => ({ text: 'apple result' }));
    Object.assign(bridges.streaming, { transcribePcm, transcribeSystemPcm });
    try {
      // 1. iOS default ('system') on older shell exposing ONLY transcribePcm -> does NOT claim support or call Qwen
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'transcribePcm' }] }],
      });
      const oldIos = await import('../src/voice-recognition-backend.js');
      expect(oldIos.getVoiceRecognitionEngine()).toBe('system');
      expect(oldIos.isNativeTranscribePcmSupported()).toBe(false);
      await expect(oldIos.transcribeNativePcm({ pcmBase64: 'AAA=', language: 'zh-Hans', hotwords: ['HW'] }))
        .resolves.toMatchObject({ ok: false, unimplemented: true });
      expect(transcribePcm).not.toHaveBeenCalled();
      expect(transcribeSystemPcm).not.toHaveBeenCalled();

      // 2. iOS default ('system') on updated shell exposing transcribeSystemPcm -> calls transcribeSystemPcm without hotwords or Qwen
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'transcribePcm' }, { name: 'transcribeSystemPcm' }] }],
      });
      const newIos = await import('../src/voice-recognition-backend.js');
      expect(newIos.isNativeTranscribePcmSupported()).toBe(true);
      await expect(newIos.transcribeNativePcm({ pcmBase64: 'AAA=', language: 'zh-Hans', hotwords: ['HW'] }))
        .resolves.toEqual({ ok: true, text: 'apple result' });
      expect(transcribeSystemPcm).toHaveBeenCalledWith({ pcmBase64: 'AAA=', language: 'zh-Hans' });
      expect(transcribePcm).not.toHaveBeenCalled();

      // 3. Explicit 'builtin' on iOS (and default Android) dispatches to transcribePcm with hotwords
      newIos.setVoiceRecognitionEngine('builtin');
      expect(newIos.isNativeTranscribePcmSupported()).toBe(true);
      await expect(newIos.transcribeNativePcm({ pcmBase64: 'BBB=', language: 'en-US', hotwords: ['HW'] }))
        .resolves.toEqual({ ok: true, text: 'qwen result' });
      expect(transcribePcm).toHaveBeenCalledWith({ pcmBase64: 'BBB=', language: 'en-US', hotwords: ['HW'] });

      // 4. Per-call engine override and fallbackToSystem handle missing offline model without mutating persistent preference
      expect(newIos.isNativeTranscribePcmSupported('system')).toBe(true);
      transcribeSystemPcm.mockClear();
      await expect(newIos.transcribeNativePcm({ pcmBase64: 'CCC=', language: 'zh-Hans', engine: 'system' }))
        .resolves.toEqual({ ok: true, text: 'apple result' });
      expect(transcribeSystemPcm).toHaveBeenCalledWith({ pcmBase64: 'CCC=', language: 'zh-Hans' });
      expect(newIos.getVoiceRecognitionEngine()).toBe('builtin');

      transcribePcm.mockRejectedValueOnce(new Error('Offline speech model missing'));
      transcribeSystemPcm.mockClear();
      await expect(newIos.transcribeNativePcm({ pcmBase64: 'DDD=', language: 'en-US', hotwords: ['HW'], fallbackToSystem: true }))
        .resolves.toEqual({ ok: true, text: 'apple result' });
      expect(transcribeSystemPcm).toHaveBeenCalledWith({ pcmBase64: 'DDD=', language: 'en-US' });
      expect(newIos.getVoiceRecognitionEngine()).toBe('builtin');
    } finally {
      delete (bridges.streaming as Record<string, unknown>).transcribePcm;
      delete (bridges.streaming as Record<string, unknown>).transcribeSystemPcm;
    }
  });

  it('exposes openNativeAppSettings when StreamingSpeech provides openAppSettings and declares MODIFY_AUDIO_SETTINGS in AndroidManifest', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const manifest = readFileSync(resolve(__dirname, '../android/app/src/main/AndroidManifest.xml'), 'utf8');
    expect(manifest).toContain('android.permission.RECORD_AUDIO');
    expect(manifest).toContain('android.permission.MODIFY_AUDIO_SETTINGS');

    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'android',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'available' }] }],
    });
    const oldShell = await import('../src/voice-recognition-backend.js');
    expect(oldShell.isOpenNativeAppSettingsAvailable()).toBe(false);
    expect(await oldShell.openNativeAppSettings()).toBe(false);

    vi.resetModules();
    const openAppSettings = vi.fn(async () => ({ opened: true }));
    Object.assign(bridges.streaming, { openAppSettings });
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'android',
      isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'available' }, { name: 'openAppSettings' }] }],
    });
    try {
      const newShell = await import('../src/voice-recognition-backend.js');
      expect(newShell.isOpenNativeAppSettingsAvailable()).toBe(true);
      expect(await newShell.openNativeAppSettings()).toBe(true);
      expect(openAppSettings).toHaveBeenCalledOnce();
    } finally {
      delete (bridges.streaming as Record<string, unknown>).openAppSettings;
    }
  });

  it('rejects Capacitor Proxy false positives for getNativeRawPcmCapture on older shells via PluginHeaders and supports runtime UNIMPLEMENTED latching', async () => {
    const proxyPlugin = new Proxy({}, {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        return () => Promise.reject(new Error(`"StreamingSpeech.${String(prop)}()" is not implemented on ios`));
      },
    });
    bridges.register.mockReturnValue(proxyPlugin);
    try {
      // 1. Old iOS/Android shell: StreamingSpeech in PluginHeaders WITHOUT startRawPcmCapture/stopRawPcmCapture
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          { name: 'StreamingSpeech', methods: [{ name: 'available' }, { name: 'start' }, { name: 'stop' }] },
        ],
      });
      const oldShell = await import('../src/voice-recognition-backend.js');
      expect(oldShell.getNativeRawPcmCapture()).toBeNull();

      // 2. PluginHeaders present but StreamingSpeech entry missing
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'android',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{ name: 'OtherPlugin', methods: [{ name: 'startRawPcmCapture' }] }],
      });
      const missingHeaderShell = await import('../src/voice-recognition-backend.js');
      expect(missingHeaderShell.getNativeRawPcmCapture()).toBeNull();

      // 3. New shell: PluginHeaders includes both startRawPcmCapture and stopRawPcmCapture
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [
          {
            name: 'StreamingSpeech',
            methods: [{ name: 'startRawPcmCapture' }, { name: 'stopRawPcmCapture' }],
          },
        ],
      });
      const newShell = await import('../src/voice-recognition-backend.js');
      expect(newShell.getNativeRawPcmCapture()).toBe(proxyPlugin);

      // 4. Runtime UNIMPLEMENTED latch permanently disables getNativeRawPcmCapture until reset
      newShell.markNativeRawPcmCaptureUnsupported();
      expect(newShell.getNativeRawPcmCapture()).toBeNull();
      newShell.resetNativeRawPcmCaptureSupportForTesting();
      expect(newShell.getNativeRawPcmCapture()).toBe(proxyPlugin);
    } finally {
      bridges.register.mockReturnValue(bridges.streaming);
    }
  });

  it('dispatches isNativeTranscribePcmSupported and transcribeNativePcm by engine and rejects old shells missing transcribeSystemPcm on iOS default', async () => {
    const transcribePcm = vi.fn(async () => ({ text: 'qwen result' }));
    const transcribeSystemPcm = vi.fn(async () => ({ text: 'apple result' }));
    Object.assign(bridges.streaming, { transcribePcm, transcribeSystemPcm });
    try {
      // 1. iOS default ('system') on older shell exposing ONLY transcribePcm -> does NOT claim support or call Qwen
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'transcribePcm' }] }],
      });
      const oldIos = await import('../src/voice-recognition-backend.js');
      expect(oldIos.getVoiceRecognitionEngine()).toBe('system');
      expect(oldIos.isNativeTranscribePcmSupported()).toBe(false);
      await expect(oldIos.transcribeNativePcm({ pcmBase64: 'AAA=', language: 'zh-Hans', hotwords: ['HW'] }))
        .resolves.toMatchObject({ ok: false, unimplemented: true });
      expect(transcribePcm).not.toHaveBeenCalled();
      expect(transcribeSystemPcm).not.toHaveBeenCalled();

      // 2. iOS default ('system') on updated shell exposing transcribeSystemPcm -> calls transcribeSystemPcm without hotwords or Qwen
      vi.resetModules();
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'transcribePcm' }, { name: 'transcribeSystemPcm' }] }],
      });
      const newIos = await import('../src/voice-recognition-backend.js');
      expect(newIos.isNativeTranscribePcmSupported()).toBe(true);
      await expect(newIos.transcribeNativePcm({ pcmBase64: 'AAA=', language: 'zh-Hans', hotwords: ['HW'] }))
        .resolves.toEqual({ ok: true, text: 'apple result' });
      expect(transcribeSystemPcm).toHaveBeenCalledWith({ pcmBase64: 'AAA=', language: 'zh-Hans' });
      expect(transcribePcm).not.toHaveBeenCalled();

      // 3. Explicit 'builtin' on iOS (and default Android) dispatches to transcribePcm with hotwords
      newIos.setVoiceRecognitionEngine('builtin');
      expect(newIos.isNativeTranscribePcmSupported()).toBe(true);
      await expect(newIos.transcribeNativePcm({ pcmBase64: 'BBB=', language: 'en-US', hotwords: ['HW'] }))
        .resolves.toEqual({ ok: true, text: 'qwen result' });
      expect(transcribePcm).toHaveBeenCalledWith({ pcmBase64: 'BBB=', language: 'en-US', hotwords: ['HW'] });

      // 4. Per-call engine override and fallbackToSystem handle missing offline model without mutating persistent preference
      expect(newIos.isNativeTranscribePcmSupported('system')).toBe(true);
      transcribeSystemPcm.mockClear();
      await expect(newIos.transcribeNativePcm({ pcmBase64: 'CCC=', language: 'zh-Hans', engine: 'system' }))
        .resolves.toEqual({ ok: true, text: 'apple result' });
      expect(transcribeSystemPcm).toHaveBeenCalledWith({ pcmBase64: 'CCC=', language: 'zh-Hans' });
      expect(newIos.getVoiceRecognitionEngine()).toBe('builtin');

      transcribePcm.mockRejectedValueOnce(new Error('Offline speech model missing'));
      transcribeSystemPcm.mockClear();
      await expect(newIos.transcribeNativePcm({ pcmBase64: 'DDD=', language: 'en-US', hotwords: ['HW'], fallbackToSystem: true }))
        .resolves.toEqual({ ok: true, text: 'apple result' });
      expect(transcribeSystemPcm).toHaveBeenCalledWith({ pcmBase64: 'DDD=', language: 'en-US' });
      expect(newIos.getVoiceRecognitionEngine()).toBe('builtin');
    } finally {
      delete (bridges.streaming as Record<string, unknown>).transcribePcm;
      delete (bridges.streaming as Record<string, unknown>).transcribeSystemPcm;
    }
  });

  it('allowlists ws_open_timeout alongside ready_timeout in formatRemoteVoiceFallbackReason', async () => {
    const { formatRemoteVoiceFallbackReason } = await import('../src/voice-recognition-backend.js');
    expect(formatRemoteVoiceFallbackReason('ws_open_timeout')).toBe('ws_open_timeout');
    expect(formatRemoteVoiceFallbackReason('ready_timeout')).toBe('ready_timeout');
    expect(formatRemoteVoiceFallbackReason('ws_ticket_timeout')).toBe('ws_ticket_timeout');
    expect(formatRemoteVoiceFallbackReason('ws_heartbeat_timeout')).toBe('ws_heartbeat_timeout');
    expect(formatRemoteVoiceFallbackReason('ws_send_stalled')).toBe('ws_send_stalled');
    expect(formatRemoteVoiceFallbackReason('network_offline')).toBe('network_offline');
  });

  it.each(['ios', 'android'] as const)(
    'exposes getNativeHapticFeedback from StreamingSpeech on %s even when system speech engine is selected',
    async (platform) => {
      const performHaptic = vi.fn().mockResolvedValue(undefined);
      Object.assign(bridges.streaming, { performHaptic });
      try {
        // When system engine is selected, speech recognizer points to @capgo/legacy while haptics stay on StreamingSpeech.
        vi.stubGlobal('Capacitor', {
          getPlatform: () => platform,
          isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        });
        const mod = await import('../src/voice-recognition-backend.js');
        mod.setVoiceRecognitionEngine('system');
        expect(mod.getNativeSpeechRecognition()).toBe(bridges.legacy);
        expect(mod.getNativeHapticFeedback()).toBe(bridges.streaming);

        // Web platform or missing StreamingSpeech plugin disables the bridge.
        vi.resetModules();
        vi.stubGlobal('Capacitor', {
          getPlatform: () => 'web',
          isPluginAvailable: (name: string) => name === 'StreamingSpeech',
        });
        const webMod = await import('../src/voice-recognition-backend.js');
        expect(webMod.getNativeHapticFeedback()).toBeNull();

        vi.resetModules();
        vi.stubGlobal('Capacitor', {
          getPlatform: () => platform,
          isPluginAvailable: () => false,
        });
        const noPluginMod = await import('../src/voice-recognition-backend.js');
        expect(noPluginMod.getNativeHapticFeedback()).toBeNull();

        // Older shell PluginHeaders omitting performHaptic must return null cleanly.
        vi.resetModules();
        vi.stubGlobal('Capacitor', {
          getPlatform: () => platform,
          isPluginAvailable: (name: string) => name === 'StreamingSpeech',
          PluginHeaders: [{ name: 'StreamingSpeech', methods: [{ name: 'start' }, { name: 'stop' }] }],
        });
        const oldHeaderMod = await import('../src/voice-recognition-backend.js');
        expect(oldHeaderMod.getNativeHapticFeedback()).toBeNull();
      } finally {
        delete (bridges.streaming as Record<string, unknown>).performHaptic;
      }
    },
  );

  it('calls StreamingSpeech.releaseAudioSession safely (including onlyIfIdle forwarding) and ignores UNIMPLEMENTED', async () => {
    const releaseAudioSession = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('is not implemented'));
    Object.assign(bridges.streaming, { releaseAudioSession });
    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      });
      const mod = await import('../src/voice-recognition-backend.js');
      await expect(mod.releaseNativeAudioSession()).resolves.toBeUndefined();
      expect(releaseAudioSession).toHaveBeenNthCalledWith(1);

      await expect(mod.releaseNativeAudioSession({ onlyIfIdle: true })).resolves.toBeUndefined();
      expect(releaseAudioSession).toHaveBeenNthCalledWith(2, { onlyIfIdle: true });

      await expect(mod.releaseNativeAudioSession()).resolves.toBeUndefined();
      expect(releaseAudioSession).toHaveBeenCalledTimes(3);
    } finally {
      delete (bridges.streaming as Record<string, unknown>).releaseAudioSession;
    }
  });

  it('guards @capgo patch permission-pending start-stop-start lifecycle with per-start sessionToken', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const patchPath = path.resolve(import.meta.dirname, '../patches/@capgo+capacitor-speech-recognition+8.0.10.patch');
    const patch = fs.readFileSync(patchPath, 'utf8');
    // Busy guard covers permission-pending activeSessionToken
    expect(patch).toContain('self.audioEngine.isRunning || self.recognitionTask != nil || self.usingSpeechAnalyzer || self.activeSessionToken != nil');
    // Token allocated synchronously on main at start(), before requestRecordPermission
    expect(patch).toContain('let sessionToken = UUID()');
    expect(patch).toContain('self.activeSessionToken = sessionToken');
    // stop() clears activeSessionToken on main before cleanup
    expect(patch).toContain('self.isStoppingManually = true\n+            self.activeSessionToken = nil');
    // Both permission denied & granted callbacks validate activeSessionToken == sessionToken before mutating/cleaning
    expect(patch).toContain('guard self.activeSessionToken == sessionToken else');
    expect(patch).toContain('guard self.activeSessionToken == sessionToken, !self.isStoppingManually else');
    // Normal final / manual stop / silence / interruption emit explicit reason markers upon deactivation settlement
    expect(patch).toContain('stopReason: "user_stop"');
    expect(patch).toContain('stopReason: "final"');
    expect(patch).toContain('stopReason: "no_speech"');
    expect(patch).toContain('reason: "interrupted"');
    expect(patch).toContain('"reason": "error"');
    // Engine identity re-verified on main, fresh AVAudioEngine assigned before reset, foreground + Apple isBusy immediate deactivation semantics
    expect(patch).toContain('self.audioEngine = AVAudioEngine()');
    expect(patch).toContain('previousEngine.reset()');
    expect(patch).toContain('UIApplication.willResignActiveNotification');
    expect(patch).toContain('UIApplication.didEnterBackgroundNotification');
    expect(patch).toContain('UIApplication.didBecomeActiveNotification');
    expect(patch).toContain('AVAudioSession.interruptionNotification');
    expect(patch).toContain('.AVAudioEngineConfigurationChange');
    expect(patch).toContain('self.isAppBackgrounded');
    expect(patch).toContain('deactivationNeedsConfirm');
    expect(patch).toContain('AVAudioSession.ErrorCode.isBusy.rawValue');
    expect(patch).not.toContain('DispatchWorkItem');
    expect(patch).toContain('BackgroundTaskLease');
    expect(patch).toContain('deactivateAudioSessionOnMain');
    expect(patch).toContain('isNoSpeechError');
    expect(patch).toContain('emitAudioLevel');
  });

  it('bounds releaseNativeAudioSession with timeout when native releaseAudioSession stalls', async () => {
    vi.useFakeTimers();
    const releaseAudioSession = vi.fn(() => new Promise<void>(() => {}));
    Object.assign(bridges.streaming, { releaseAudioSession });
    try {
      vi.stubGlobal('Capacitor', {
        getPlatform: () => 'ios',
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      });
      const mod = await import('../src/voice-recognition-backend.js');
      let settled = false;
      const p = mod.releaseNativeAudioSession(undefined, 200).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(199);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(settled).toBe(true);
      expect(releaseAudioSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      delete (bridges.streaming as Record<string, unknown>).releaseAudioSession;
    }
  });
});
