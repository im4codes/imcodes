import { normalizeControlledNodeAbiProfile, isControlledNodeAbiTarget } from '../../../shared/controlled-node-abi.js';
import { Hono } from 'hono';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { decryptBotConfig, sha256Hex } from '../security/crypto.js';
import { resolveRequestServerUrl } from './enroll.js';
import { renderControlledNodeInstallScript } from '../services/controlled-node-install-command.js';
import {
  defaultArtifactCatalog,
  type ArtifactCatalog,
} from '../services/controlled-node-artifact-catalog.js';
import {
  isControlledNodeArtifactArch,
  isControlledNodeOs,
  normalizeControlledNodeInstallCode,
} from '../../../shared/controlled-node-artifacts.js';

/**
 * `GET /i/:code` — the installer script a pasted one-liner fetches.
 *
 * Mounted at the root rather than under `/api`, because this URL is typed by
 * hand, read off a phone screen and dictated over the phone. It is its own
 * module because the enrolment routes are built inside a factory, and this one
 * is a plain top-level router with a different mount point and a different
 * audience: a shell, not a browser or a daemon.
 *
 * This is the only enrolment surface reached with a credential in the request
 * line, which a terminal cannot avoid — `curl` does not send URL fragments, so
 * the trick the browser bootstrap page uses is unavailable here. Two properties
 * bound that exposure:
 *
 * 1. The code is validated against its exact alphabet before any database work,
 *    so a malformed or probing request costs one regex.
 * 2. Rendering consumes nothing. The download the script later performs is what
 *    spends a slot, so fetching this page repeatedly can neither exhaust the
 *    ticket nor distinguish a real code from an invented one: unknown, expired
 *    and revoked all answer with the same 404.
 */
const SHA256_RE = /^[a-f0-9]{64}$/;

export function createControlledNodeInstallCommandRoutes(
  artifactCatalog: ArtifactCatalog = defaultArtifactCatalog,
  artifactDirectory: () => string | undefined = () => process.env.IMCODES_NODE_EXE_DIR,
): Hono<{ Bindings: Env }> {
  const routes = new Hono<{ Bindings: Env }>();

  routes.get('/:code', async (c) => {
    const serverUrl = resolveRequestServerUrl(c);
    if (!serverUrl) return c.text('installer server URL is not configured\n', 500);

    // Fold the hand-typed forms (lowercase, l-for-1, O-for-0) before validating.
    const installCode = normalizeControlledNodeInstallCode(c.req.param('code') ?? '');
    if (!installCode) return c.text('not found\n', 404);

    const row = await (c.env.DB as Database).queryOne<{
      os: string;
      arch: string;
      artifact_sha256: string;
      abi_profile?: unknown;
      with_remote_desktop?: boolean;
      encrypted_code?: string | null;
    }>(
      `SELECT os, arch, artifact_sha256, abi_profile, with_remote_desktop, encrypted_code
       FROM controlled_node_enrollments_v2
      WHERE install_code_hash = $1
        AND revoked_at IS NULL
        AND ticket_expires_at > $2`,
      [sha256Hex(installCode), Date.now()],
    );
    if (!row || !isControlledNodeOs(row.os) || !isControlledNodeArtifactArch(row.arch)) {
      return c.text('not found\n', 404);
    }

    const abiProfile = normalizeControlledNodeAbiProfile(row.abi_profile);
    if (!abiProfile || !isControlledNodeAbiTarget(row.os, row.arch, abiProfile)) return c.text('not found\n', 404);

    let windowsAuthenticodeSignerSha256: string | undefined;
    if (row.os === 'win') {
      const dir = artifactDirectory();
      if (!dir) return c.text('not found\n', 404);
      const verified = await artifactCatalog.ensureVerified(dir, row.os, row.arch, abiProfile);
      if (!verified.ok
        || verified.descriptor.sha256 !== row.artifact_sha256
        || !verified.descriptor.authenticodeSignerSha256
        || !SHA256_RE.test(verified.descriptor.authenticodeSignerSha256)) {
        return c.text('not found\n', 404);
      }
      windowsAuthenticodeSignerSha256 = verified.descriptor.authenticodeSignerSha256;
    }

    const supportsLinuxRd = row.os === 'linux' && row.arch === 'x64';
    const columnWithRemoteDesktop = Boolean(row.with_remote_desktop);
    if (columnWithRemoteDesktop && !supportsLinuxRd) {
      return c.text('not found\n', 404);
    }
    const withRemoteDesktop = supportsLinuxRd && columnWithRemoteDesktop;
    if (supportsLinuxRd && row.encrypted_code && row.encrypted_code !== 'test-only') {
      if (!c.env.BOT_ENCRYPTION_KEY) {
        if (withRemoteDesktop) {
          return c.text('service unavailable\n', 503);
        }
      } else {
        try {
          const decrypted = decryptBotConfig(row.encrypted_code, c.env.BOT_ENCRYPTION_KEY);
          const payloadWithRemoteDesktop = decrypted.withRemoteDesktop === 'true';
          if (payloadWithRemoteDesktop !== withRemoteDesktop) {
            return c.text('not found\n', 404);
          }
        } catch {
          return c.text('service unavailable\n', 503);
        }
      }
    }

    const script = renderControlledNodeInstallScript({
      serverUrl,
      installCode,
      os: row.os,
      arch: row.arch,
      abiProfile,
      windowsAuthenticodeSignerSha256,
      withRemoteDesktop,
    });
    c.header('Content-Type', script.contentType);
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate, private, max-age=0');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(script.body, 200);
  });

  return routes;
}

export const controlledNodeInstallCommandRoutes = createControlledNodeInstallCommandRoutes();
