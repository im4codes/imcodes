import { createHash } from 'node:crypto';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { Hono, type Context } from 'hono';
import type { Env, EnvConfig } from '../env.js';
import {
  ANDROID_RELEASE_CHANNEL_HEADER,
  CLIENT_DOWNLOAD_RELEASE_MANIFEST_FILENAME,
  CLIENT_DOWNLOAD_RESOLVE_MODES,
  CLIENT_DOWNLOAD_RESOLVE_QUERY_PARAM,
  CLIENT_DOWNLOAD_RESOLVE_QUERY_VALUE,
  resolveDesktopManifestArtifactKey,
  type ClientDownloadResolveResponse,
  type PcAppDownloadPlatform,
} from '../../../shared/client-downloads.js';
import {
  ANDROID_RELEASE_MANIFEST_FILENAME,
  extractArtifactDistributionEnv,
  fetchAndroidReleaseManifest,
  loadReleaseArtifactsManifest,
  resolveArtifactChannel,
  resolveControlledNodeManifestEntryByKey,
  resolveGitHubReleasesUrl,
  resolvePcAppDownloadUrl,
  resolvePublicR2ObjectUrl,
  resolveR2ObjectUrl,
  type ArtifactReleaseChannel,
} from '../services/controlled-node-artifact-distribution.js';

const DOWNLOADS_R2_PROBE_TIMEOUT_MS = 1_000;

interface AndroidTargetSpec {
  kind: 'android';
  r2Key: string;
}

interface DesktopTargetSpec {
  kind: 'desktop';
  asset: string;
  os: string;
  arch: string;
}

interface PcAppTargetSpec {
  kind: 'pc-app';
  platform: PcAppDownloadPlatform;
}

type DownloadTargetSpec = AndroidTargetSpec | DesktopTargetSpec | PcAppTargetSpec;

const DOWNLOAD_TARGETS: Readonly<Record<string, DownloadTargetSpec>> = Object.freeze({
  'android-with-fcm': { kind: 'android', r2Key: 'android/imcodes-with-fcm-latest.apk' },
  'android-without-fcm': { kind: 'android', r2Key: 'android/imcodes-without-fcm-latest.apk' },
  'pc-app-mac': { kind: 'pc-app', platform: 'mac' },
  'pc-app-win': { kind: 'pc-app', platform: 'win' },
  'desktop-mac': { kind: 'desktop', asset: 'desktop-installer-pkg', os: 'mac', arch: 'arm64' },
  'desktop-mac-intel': { kind: 'desktop', asset: 'desktop-installer-pkg', os: 'mac', arch: 'x64' },
  'desktop-win': { kind: 'desktop', asset: 'desktop-installer-exe', os: 'win', arch: 'x64' },
  'desktop-linux-deb': { kind: 'desktop', asset: 'desktop-installer-deb', os: 'linux', arch: 'x64' },
  'desktop-linux-sh': { kind: 'desktop', asset: 'desktop-installer-sh', os: 'linux', arch: 'x64' },
});

function setSecurityHeaders(c: Context): void {
  c.header('Cache-Control', 'private, no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
}

function parseChannelQuery(raw: string | undefined): { valid: true; channel?: ArtifactReleaseChannel } | { valid: false } {
  if (raw === undefined) return { valid: true };
  if (raw === 'master' || raw === 'dev') return { valid: true, channel: raw };
  return { valid: false };
}

function resolveContainedRegularPath(baseDir: string, relativePath: string): string | null {
  const normalized = relativePath.replace(/\\/gu, '/').trim();
  if (!normalized || normalized.startsWith('/')) return null;
  const segments = normalized.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  const root = resolve(baseDir);
  const full = resolve(root, ...segments);
  if (full !== root && !full.startsWith(`${root}${sep}`)) return null;
  return full;
}

async function openVerifiedLocalInstaller(
  dir: string,
  relativePath: string,
  expectedSha256: string,
  expectedSizeBytes: number,
): Promise<{ handle: FileHandle; sizeBytes: number; close: () => Promise<void> } | null> {
  const fullPath = resolveContainedRegularPath(dir, relativePath);
  if (!fullPath) return null;
  let handle: FileHandle | null = null;
  try {
    const pathStat = await lstat(fullPath);
    if (!pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.size !== expectedSizeBytes || pathStat.size <= 0) {
      return null;
    }
    handle = await open(fullPath, 'r');
    const fdStat = await handle.stat();
    if (!fdStat.isFile() || fdStat.size !== pathStat.size || fdStat.mtimeMs !== pathStat.mtimeMs) {
      return null;
    }
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let pos = 0;
    while (pos < fdStat.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, fdStat.size - pos), pos);
      if (bytesRead <= 0) return null;
      hash.update(buffer.subarray(0, bytesRead));
      pos += bytesRead;
    }
    if (hash.digest('hex') !== expectedSha256.toLowerCase()) return null;
    const pinned = handle;
    handle = null;
    let closed = false;
    return {
      handle: pinned,
      sizeBytes: fdStat.size,
      close: async () => {
        if (closed) return;
        closed = true;
        await pinned.close().catch(() => {});
      },
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function createDownloadsRoutes(
  artifactDirectory: () => string | undefined = () => process.env.IMCODES_NODE_EXE_DIR,
): Hono<{ Bindings: Env }> {
  const routes = new Hono<{ Bindings: Env }>();

  routes.get('/android/manifest', async (c) => {
    setSecurityHeaders(c);
    const channelQuery = parseChannelQuery(c.req.query('channel'));
    if (!channelQuery.valid) {
      return c.json({ error: 'invalid_channel' }, 400);
    }
    const env = extractArtifactDistributionEnv((c.env ?? {}) as Partial<EnvConfig>);
    const dir = artifactDirectory()?.trim();
    const manifest = dir ? await loadReleaseArtifactsManifest(dir) : null;
    const serverChannel: ArtifactReleaseChannel = resolveArtifactChannel(manifest?.version);
    const channel: ArtifactReleaseChannel = channelQuery.channel ?? serverChannel;
    c.header(ANDROID_RELEASE_CHANNEL_HEADER, channel);

    const resolved = await fetchAndroidReleaseManifest(env, channel, channelQuery.channel);
    if (resolved.status === 'not_found') {
      return c.json({ error: 'not_found' }, 404);
    }
    if (resolved.status !== 'ok') {
      const rawFallback = resolveR2ObjectUrl(
        env,
        `${channel}/android/${ANDROID_RELEASE_MANIFEST_FILENAME}`,
      );
      let fallbackManifestUrl: string | undefined;
      if (rawFallback) {
        try {
          const parsed = new URL(rawFallback);
          if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
            fallbackManifestUrl = parsed.toString();
          }
        } catch {
          // Omit malformed fallback URLs.
        }
      }
      return c.json({
        error: 'manifest_unavailable',
        channel,
        ...(fallbackManifestUrl ? { fallbackManifestUrl } : {}),
      }, 503);
    }
    return c.json(resolved.manifest, 200);
  });

  routes.get('/latest/:target', async (c) => {
    setSecurityHeaders(c);
    const targetName = c.req.param('target');
    const spec = Object.prototype.hasOwnProperty.call(DOWNLOAD_TARGETS, targetName)
      ? DOWNLOAD_TARGETS[targetName]
      : undefined;
    if (!spec) {
      return c.json({ error: 'not_found' }, 404);
    }

    const channelQuery = parseChannelQuery(c.req.query('channel'));
    if (!channelQuery.valid) {
      return c.json({ error: 'invalid_channel' }, 400);
    }
    const resolveJson = c.req.query(CLIENT_DOWNLOAD_RESOLVE_QUERY_PARAM) === CLIENT_DOWNLOAD_RESOLVE_QUERY_VALUE;
    const respondRedirect = (location: string) => {
      if (resolveJson) {
        return c.json<ClientDownloadResolveResponse>(
          { ok: true, mode: CLIENT_DOWNLOAD_RESOLVE_MODES.REDIRECT, url: location },
          200,
        );
      }
      c.header('Location', location);
      return c.body(null, 302);
    };

    const env = extractArtifactDistributionEnv((c.env ?? {}) as Partial<EnvConfig>);
    const dir = artifactDirectory()?.trim();
    const manifest = dir ? await loadReleaseArtifactsManifest(dir) : null;
    const knownVersion = manifest?.version ?? process.env.APP_VERSION?.trim();
    const serverChannel: ArtifactReleaseChannel = resolveArtifactChannel(knownVersion);
    const channel: ArtifactReleaseChannel = channelQuery.channel ?? serverChannel;
    const channelKnown = Boolean(channelQuery.channel || knownVersion);

    if (spec.kind === 'android') {
      const r2Url = resolveR2ObjectUrl(env, `${channel}/${spec.r2Key}`);
      const location = r2Url ?? resolveGitHubReleasesUrl(env, channel);
      return respondRedirect(location);
    }

    if (spec.kind === 'pc-app') {
      const r2Url = await resolvePcAppDownloadUrl(env, channel, spec.platform, {
        r2TimeoutMs: DOWNLOADS_R2_PROBE_TIMEOUT_MS,
      });
      const location = r2Url ?? resolveGitHubReleasesUrl(env, channel);
      return respondRedirect(location);
    }

    if (channelQuery.channel && channelQuery.channel !== serverChannel) {
      return respondRedirect(resolveGitHubReleasesUrl(env, channelQuery.channel));
    }

    const respondDirectManifest = () => {
      if (!resolveJson || !channelKnown) return null;
      const artifactKey = resolveDesktopManifestArtifactKey(targetName);
      const manifestUrl = resolvePublicR2ObjectUrl(env, `${channel}/${CLIENT_DOWNLOAD_RELEASE_MANIFEST_FILENAME}`);
      if (!artifactKey || !manifestUrl) return null;
      return c.json<ClientDownloadResolveResponse>(
        {
          ok: true,
          mode: CLIENT_DOWNLOAD_RESOLVE_MODES.MANIFEST,
          url: null,
          manifestUrl,
          artifactKey,
          channel,
        },
        200,
      );
    };

    if (!dir) {
      return respondDirectManifest() ?? c.json({ error: 'not_found' }, 404);
    }

    const resolved = await resolveControlledNodeManifestEntryByKey(
      dir,
      env,
      {
        asset: spec.asset,
        os: spec.os,
        arch: spec.arch,
      },
      { r2TimeoutMs: DOWNLOADS_R2_PROBE_TIMEOUT_MS },
    );
    if (!resolved) {
      return respondDirectManifest() ?? c.json({ error: 'not_found' }, 404);
    }

    if (resolved.external) {
      return respondRedirect(resolved.external.url);
    }

    if (resolved.r2Status === 'error') {
      const directManifestResponse = respondDirectManifest();
      if (directManifestResponse) return directManifestResponse;
    }

    const opened = await openVerifiedLocalInstaller(
      dir,
      resolved.entry.relativePath,
      resolved.entry.sha256,
      resolved.entry.sizeBytes,
    );
    if (!opened) {
      if (!resolveJson && resolved.r2Status === 'error') {
        const directR2Url = resolveR2ObjectUrl(env, `${channel}/${resolved.entry.assetFilename}`);
        if (directR2Url) {
          const location = directR2Url.includes('?')
            ? directR2Url
            : `${directR2Url}?v=${resolved.entry.sha256.slice(0, 16)}`;
          return respondRedirect(location);
        }
      }
      return c.json({ error: 'not_found' }, 404);
    }
    if (resolveJson) {
      try {
        return c.json<ClientDownloadResolveResponse>(
          { ok: true, mode: CLIENT_DOWNLOAD_RESOLVE_MODES.STREAM, url: null },
          200,
        );
      } finally {
        await opened.close();
      }
    }

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const chunk = Buffer.alloc(64 * 1024);
        try {
          const { bytesRead } = await opened.handle.read(chunk, 0, chunk.length, null);
          if (bytesRead <= 0) {
            await opened.close();
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(chunk.subarray(0, bytesRead)));
        } catch (err) {
          await opened.close();
          controller.error(err);
        }
      },
      async cancel() {
        await opened.close();
      },
    });
    c.header('Content-Type', 'application/octet-stream');
    c.header('Content-Length', String(opened.sizeBytes));
    c.header('Content-Disposition', `attachment; filename="${resolved.entry.assetFilename}"`);
    return c.body(stream as unknown as ReadableStream, 200);
  });

  return routes;
}

export const downloadsRoutes = createDownloadsRoutes();
