import type { RemoteVoiceProviderInfo } from '@shared/remote-voice.js';

export function formatRemoteEngineOptionLabel(provider: RemoteVoiceProviderInfo): string {
  if (provider.displayName.includes(provider.modelLabel)) {
    return provider.displayName;
  }
  return `${provider.displayName} (${provider.modelLabel})`;
}

export function resolveRemoteVoiceEngineOptions(
  state: { providers: readonly RemoteVoiceProviderInfo[]; primaryDeviceId: string | null },
  localPcDeviceId: string | null,
): {
  remoteProviderOptions: RemoteVoiceProviderInfo[];
  activeRemotePrimaryId: string | null;
  activeRemotePrimaryMissing: boolean;
} {
  const remoteProviderOptions = state.providers.filter(
    (p) => !localPcDeviceId || p.deviceId !== localPcDeviceId,
  );
  const activeRemotePrimaryId =
    state.primaryDeviceId && state.primaryDeviceId !== localPcDeviceId
      ? state.primaryDeviceId
      : null;
  const activeRemotePrimaryMissing = Boolean(
    activeRemotePrimaryId
    && !remoteProviderOptions.some((p) => p.deviceId === activeRemotePrimaryId),
  );
  return { remoteProviderOptions, activeRemotePrimaryId, activeRemotePrimaryMissing };
}
