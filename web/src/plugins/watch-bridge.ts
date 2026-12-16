import { registerPlugin, type Plugin, type PluginListenerHandle } from '@capacitor/core';
import type { WatchApplicationContext, WatchDurableEvent } from '../watch-projection.js';

export interface WatchBridgeStatus {
  ok?: boolean;
  supported?: boolean;
  activated?: boolean;
  paired?: boolean;
  installed?: boolean;
}

export interface WatchBridgePlugin extends Plugin {
  getStatus?(): Promise<WatchBridgeStatus>;
  syncSnapshot(options: { context: WatchApplicationContext }): Promise<Record<string, unknown> | void>;
  pushDurableEvent(options: { event: WatchDurableEvent }): Promise<void>;
  addListener(
    eventName: 'watchCommand',
    listenerFunc: (command: Record<string, unknown>) => void,
  ): Promise<PluginListenerHandle>;
}

const WatchBridge = registerPlugin<WatchBridgePlugin>('WatchBridge');

export default WatchBridge;
