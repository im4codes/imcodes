/**
 * Pluggable Live Control provider registry.
 * Adding a new realtime model only requires registering one factory here.
 */
import type {
  LiveControlProvider,
  LiveControlProviderFactory,
  LiveControlProviderType,
} from '@shared/live-control.js';
import { MiniCpmOLiveControlProvider } from './providers/minicpm-o.js';
import { OpenAiRealtimeLiveControlProvider } from './providers/openai-realtime.js';
import { GeminiLiveControlProvider } from './providers/gemini-live.js';

const registry = new Map<LiveControlProviderType, LiveControlProviderFactory>();

export function registerLiveControlProvider(
  type: LiveControlProviderType,
  factory: LiveControlProviderFactory,
): void {
  registry.set(type, factory);
}

export function createLiveControlProvider(type: LiveControlProviderType): LiveControlProvider {
  const factory = registry.get(type);
  if (!factory) {
    throw new Error(`live_control_provider_not_registered:${type}`);
  }
  return factory();
}

export function listRegisteredLiveControlProviders(): LiveControlProviderType[] {
  return [...registry.keys()];
}

registerLiveControlProvider('minicpm-o', () => new MiniCpmOLiveControlProvider());
registerLiveControlProvider('openai-realtime', () => new OpenAiRealtimeLiveControlProvider());
registerLiveControlProvider('gemini-live', () => new GeminiLiveControlProvider());
