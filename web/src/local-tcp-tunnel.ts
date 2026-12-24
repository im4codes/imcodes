import { sanitizePreferredLocalTunnelPorts } from '@shared/local-tcp-tunnel.js';
import { isNative } from './native.js';
import { getPcAppBridge } from './native-platform.js';

export interface LocalTcpTunnelClosedEvent {
  tunnelId: string;
  reason?: string;
}

export interface LocalTcpTunnelPlugin {
  open(options: { wsUrl: string; preferredPorts?: number[] }): Promise<{ tunnelId: string; localPort: number; localUrl?: string }>;
  close(options: { tunnelId: string }): Promise<boolean | void>;
  closeAll?(): Promise<boolean | void>;
  navigate?(options: { tunnelId: string; delta: -1 | 1 }): Promise<boolean>;
  subscribeClosed?(listener: (event: LocalTcpTunnelClosedEvent) => void): () => void;
  addListener?(
    eventName: 'tunnelClosed',
    listener: (event: LocalTcpTunnelClosedEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

export type LocalTcpTunnelTransport = 'pc-app' | 'capacitor';

export interface OpenedLocalTcpTunnel {
  tunnelId: string;
  localPort: number;
  transport: LocalTcpTunnelTransport;
}

type CapacitorWithPlugins = {
  isPluginAvailable?: (name: string) => boolean;
  Plugins?: {
    LocalTcpTunnel?: LocalTcpTunnelPlugin;
  };
};

function readCapacitorRuntime(): CapacitorWithPlugins | null {
  return (globalThis as { Capacitor?: CapacitorWithPlugins }).Capacitor ?? null;
}

function wrapCapacitorPlugin(raw: LocalTcpTunnelPlugin): LocalTcpTunnelPlugin {
  // Wrap Capacitor's Proxy so returning it from an async helper does not probe `.then()`
  // as a native method, and never probe catch-all Proxy methods like `subscribeClosed`.
  const wrapped: LocalTcpTunnelPlugin = {
    open: (options) => raw.open(options),
    close: (options) => raw.close(options),
  };
  if (typeof raw.closeAll === 'function') {
    wrapped.closeAll = () => raw.closeAll!();
  }
  if ('navigate' in raw && typeof raw.navigate === 'function') {
    wrapped.navigate = (options) => raw.navigate!(options);
  }
  if (typeof raw.addListener === 'function') {
    wrapped.addListener = (eventName, listener) => raw.addListener!(eventName, listener);
  } else if ('subscribeClosed' in raw && typeof raw.subscribeClosed === 'function') {
    wrapped.subscribeClosed = (listener) => raw.subscribeClosed!(listener);
  }
  return wrapped;
}

async function resolveCapacitorPlugin(): Promise<LocalTcpTunnelPlugin | null> {
  if (!isNative()) return null;
  const cap = readCapacitorRuntime();
  const direct = cap?.Plugins?.LocalTcpTunnel;
  if (direct && typeof direct.open === 'function' && typeof direct.close === 'function') {
    return wrapCapacitorPlugin(direct);
  }
  if (cap?.isPluginAvailable?.('LocalTcpTunnel')) {
    try {
      const { registerPlugin } = await import('@capacitor/core');
      return wrapCapacitorPlugin(registerPlugin<LocalTcpTunnelPlugin>('LocalTcpTunnel'));
    } catch {
      return null;
    }
  }
  return null;
}

export function isLocalTcpTunnelSupported(): boolean {
  const pcBridge = getPcAppBridge();
  if (typeof pcBridge?.localTunnel?.open === 'function' && typeof pcBridge?.localTunnel?.close === 'function') {
    return true;
  }
  if (isNative()) {
    const cap = readCapacitorRuntime();
    if (
      cap?.Plugins?.LocalTcpTunnel
      && typeof cap.Plugins.LocalTcpTunnel.open === 'function'
      && typeof cap.Plugins.LocalTcpTunnel.close === 'function'
    ) {
      return true;
    }
    if (cap?.isPluginAvailable?.('LocalTcpTunnel')) {
      return true;
    }
  }
  return false;
}

export async function openLocalTcpTunnel(options: {
  wsUrl: string;
  preferredPorts?: number[];
}): Promise<OpenedLocalTcpTunnel> {
  const preferredPorts = sanitizePreferredLocalTunnelPorts(options.preferredPorts);
  const payload: { wsUrl: string; preferredPorts?: number[] } = { wsUrl: options.wsUrl };
  if (preferredPorts.length > 0) {
    payload.preferredPorts = preferredPorts;
  }

  const pcBridge = getPcAppBridge();
  if (typeof pcBridge?.localTunnel?.open === 'function') {
    const res = await pcBridge.localTunnel.open(payload);
    if (!res || typeof res.tunnelId !== 'string' || typeof res.localPort !== 'number' || res.localPort <= 0) {
      throw new Error('invalid_local_tunnel_response');
    }
    return {
      tunnelId: res.tunnelId,
      localPort: res.localPort,
      transport: 'pc-app',
    };
  }

  const capPlugin = await resolveCapacitorPlugin();
  if (capPlugin) {
    const res = await capPlugin.open(payload);
    if (!res || typeof res.tunnelId !== 'string' || typeof res.localPort !== 'number' || res.localPort <= 0) {
      throw new Error('invalid_local_tunnel_response');
    }
    return {
      tunnelId: res.tunnelId,
      localPort: res.localPort,
      transport: 'capacitor',
    };
  }

  throw new Error('local_tcp_tunnel_unsupported');
}

export async function closeLocalTcpTunnel(tunnel: Pick<OpenedLocalTcpTunnel, 'tunnelId' | 'transport'>): Promise<void> {
  if (!tunnel?.tunnelId) return;
  if (tunnel.transport === 'pc-app') {
    const closeFn = getPcAppBridge()?.localTunnel?.close;
    if (typeof closeFn === 'function') {
      await closeFn({ tunnelId: tunnel.tunnelId });
    }
    return;
  }

  const capPlugin = await resolveCapacitorPlugin();
  if (capPlugin) {
    await capPlugin.close({ tunnelId: tunnel.tunnelId });
  }
}

export async function navigateLocalTcpTunnel(
  options: Pick<OpenedLocalTcpTunnel, 'tunnelId' | 'transport'> & { delta: -1 | 1 },
): Promise<boolean> {
  if (!options?.tunnelId) return false;
  if (options.transport === 'pc-app') {
    const navigateFn = getPcAppBridge()?.localTunnel?.navigate;
    if (typeof navigateFn === 'function') {
      try {
        return Boolean(await navigateFn({ tunnelId: options.tunnelId, delta: options.delta }));
      } catch {
        return false;
      }
    }
    return false;
  }

  const capPlugin = await resolveCapacitorPlugin();
  if (capPlugin && typeof capPlugin.navigate === 'function') {
    try {
      return Boolean(await capPlugin.navigate({ tunnelId: options.tunnelId, delta: options.delta }));
    } catch {
      return false;
    }
  }
  return false;
}

export function subscribeLocalTcpTunnelClosed(
  listener: (event: LocalTcpTunnelClosedEvent) => void,
): () => void {
  const unsubscribers: Array<() => void> = [];
  const pcSubscribe = getPcAppBridge()?.localTunnel?.subscribeClosed;
  if (typeof pcSubscribe === 'function') {
    unsubscribers.push(pcSubscribe(listener));
  }

  let disposed = false;
  let capHandle: { remove: () => Promise<void> } | null = null;
  let capUnsub: (() => void) | null = null;
  if (isNative()) {
    void resolveCapacitorPlugin().then(async (plugin) => {
      if (disposed || !plugin) return;
      if (typeof plugin.addListener === 'function') {
        const handle = await plugin.addListener('tunnelClosed', listener);
        if (disposed) {
          void handle.remove().catch(() => {});
        } else {
          capHandle = handle;
        }
        return;
      }
      if (typeof plugin.subscribeClosed === 'function') {
        capUnsub = plugin.subscribeClosed(listener);
        if (disposed) capUnsub();
      }
    }).catch(() => {});
  }

  return () => {
    disposed = true;
    for (const unsub of unsubscribers) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    if (capUnsub) {
      try {
        capUnsub();
      } catch {
        // ignore
      }
    }
    if (capHandle) {
      void capHandle.remove().catch(() => {});
    }
  };
}
