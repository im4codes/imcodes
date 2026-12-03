import { isNative } from './native.js';
import { getPcAppBridge } from './native-platform.js';

export interface LocalTcpTunnelPlugin {
  open(options: { wsUrl: string }): Promise<{ tunnelId: string; localPort: number }>;
  close(options: { tunnelId: string }): Promise<boolean | void>;
  closeAll?(): Promise<boolean | void>;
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

async function resolveCapacitorPlugin(): Promise<LocalTcpTunnelPlugin | null> {
  if (!isNative()) return null;
  const cap = readCapacitorRuntime();
  const direct = cap?.Plugins?.LocalTcpTunnel;
  if (direct && typeof direct.open === 'function' && typeof direct.close === 'function') {
    return direct;
  }
  if (cap?.isPluginAvailable?.('LocalTcpTunnel')) {
    try {
      const { registerPlugin } = await import('@capacitor/core');
      return registerPlugin<LocalTcpTunnelPlugin>('LocalTcpTunnel');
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

export async function openLocalTcpTunnel(options: { wsUrl: string }): Promise<OpenedLocalTcpTunnel> {
  const pcBridge = getPcAppBridge();
  if (typeof pcBridge?.localTunnel?.open === 'function') {
    const res = await pcBridge.localTunnel.open({ wsUrl: options.wsUrl });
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
    const res = await capPlugin.open({ wsUrl: options.wsUrl });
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
