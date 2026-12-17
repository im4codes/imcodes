import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_BLOB_ACTION,
  CAPABILITY_SCOPE,
  CAPABILITY_SYNC_MSG,
} from '../../shared/capability-management.js';
import { signJwt } from '../src/security/crypto.js';
import type { Database } from '../src/db/client.js';
import {
  consumeCapabilityBlobAccess,
  issueCapabilityBlobAccess,
  persistCapabilityBlobUpload,
} from '../src/services/capability-package-storage.js';

describe('capability package access', () => {
  it('binds a signed capability to owner/server/version/action and consumes its JTI once', async () => {
    const signingKey = 'capability-package-test-key';
    let consumed = false;
    const db = {
      queryOne: async () => {
        if (consumed) return null;
        consumed = true;
        return { jti: 'one-use-capability-jti' };
      },
    } as unknown as Database;
    const token = signJwt({
      type: CAPABILITY_SYNC_MSG.BLOB_CAPABILITY,
      jti: 'one-use-capability-jti',
      sub: 'owner-1',
      serverId: 'server-1',
      action: CAPABILITY_BLOB_ACTION.DOWNLOAD,
      capabilityId: 'capability-1',
      versionId: 'version-1',
      blobDigest: 'a'.repeat(64),
      objectKey: `capability-packages/${'b'.repeat(32)}/${'a'.repeat(64)}`,
      maxBytes: 128,
    }, signingKey, 300);

    await expect(consumeCapabilityBlobAccess(db, token, signingKey, {
      ownerUserId: 'owner-2',
      serverId: 'server-1',
      versionId: 'version-1',
      action: CAPABILITY_BLOB_ACTION.DOWNLOAD,
    })).resolves.toBeNull();
    expect(consumed).toBe(false);
    await expect(consumeCapabilityBlobAccess(db, token, signingKey, {
      ownerUserId: 'owner-1',
      serverId: 'server-1',
      versionId: 'version-1',
      action: CAPABILITY_BLOB_ACTION.DOWNLOAD,
    })).resolves.toMatchObject({
      sub: 'owner-1',
      serverId: 'server-1',
      capabilityId: 'capability-1',
      versionId: 'version-1',
      blobDigest: 'a'.repeat(64),
    });
    await expect(consumeCapabilityBlobAccess(db, token, signingKey, {
      ownerUserId: 'owner-1',
      serverId: 'server-1',
      versionId: 'version-1',
      action: CAPABILITY_BLOB_ACTION.DOWNLOAD,
    })).resolves.toBeNull();
  });

  it('enforces local-only upload issue, pre-issued token rejection on share transition, and digest isolation across shared/local operations', async () => {
    const signingKey = 'capability-package-test-key-local-isolation';
    const pkgBytes = Buffer.from('deterministic-skill-archive-bytes');
    const pkgDigest = createHash('sha256').update(pkgBytes).digest('hex');

    type VersionRec = {
      owner_user_id: string;
      item_id: string;
      id: string;
      blob_digest: string;
      blob_byte_size: number;
      publication_state: 'pending' | 'active';
      artifact_digest: string;
      audit_digest: string;
    };
    type OpRec = {
      owner_user_id: string;
      id: string;
      state: 'syncing' | 'completed';
      artifact_digest: string;
      audit_digest: string;
      scope: string;
      targetServerId: string;
    };
    type PendingRec = {
      owner_user_id: string;
      operation_id: string;
      item_id: string;
      version_id: string;
      expires_at: number;
      blob_ready: boolean;
    };
    type TokenRec = {
      jti: string;
      owner_user_id: string;
      server_id: string;
      capability_id: string;
      version_id: string;
      action: string;
      blob_digest: string;
      expires_at: number;
      consumed_at: number | null;
    };

    const future = Date.now() + 60_000;
    const versions: VersionRec[] = [
      {
        owner_user_id: 'owner-1', item_id: 'cap-acc', id: 'ver-acc',
        blob_digest: pkgDigest, blob_byte_size: pkgBytes.byteLength,
        publication_state: 'pending', artifact_digest: 'art-1', audit_digest: 'aud-1',
      },
      {
        owner_user_id: 'owner-1', item_id: 'cap-loc-1', id: 'ver-loc-1',
        blob_digest: pkgDigest, blob_byte_size: pkgBytes.byteLength,
        publication_state: 'pending', artifact_digest: 'art-1', audit_digest: 'aud-1',
      },
      {
        owner_user_id: 'owner-1', item_id: 'cap-loc-2', id: 'ver-loc-2',
        blob_digest: pkgDigest, blob_byte_size: pkgBytes.byteLength,
        publication_state: 'pending', artifact_digest: 'art-1', audit_digest: 'aud-1',
      },
    ];
    const ops: OpRec[] = [
      {
        owner_user_id: 'owner-1', id: 'op-acc', state: 'syncing',
        artifact_digest: 'art-1', audit_digest: 'aud-1',
        scope: CAPABILITY_SCOPE.ACCOUNT, targetServerId: 'server-1',
      },
      {
        owner_user_id: 'owner-1', id: 'op-loc-1', state: 'syncing',
        artifact_digest: 'art-1', audit_digest: 'aud-1',
        scope: CAPABILITY_SCOPE.LOCAL, targetServerId: 'server-1',
      },
      {
        owner_user_id: 'owner-1', id: 'op-loc-2', state: 'syncing',
        artifact_digest: 'art-1', audit_digest: 'aud-1',
        scope: CAPABILITY_SCOPE.LOCAL, targetServerId: 'server-2',
      },
    ];
    const pendings: PendingRec[] = [
      { owner_user_id: 'owner-1', operation_id: 'op-acc', item_id: 'cap-acc', version_id: 'ver-acc', expires_at: future, blob_ready: false },
      { owner_user_id: 'owner-1', operation_id: 'op-loc-1', item_id: 'cap-loc-1', version_id: 'ver-loc-1', expires_at: future, blob_ready: false },
      { owner_user_id: 'owner-1', operation_id: 'op-loc-2', item_id: 'cap-loc-2', version_id: 'ver-loc-2', expires_at: future, blob_ready: false },
    ];
    const blobs = new Map<string, { digest: string; owner_user_id: string; object_key: string; byte_size: number; storage_state: string; content: Buffer | null }>();
    const tokens = new Map<string, TokenRec>();

    const matchingPendings = (params: {
      ownerUserId: string;
      capabilityId?: string | null;
      versionId?: string | null;
      digest: string;
      now: number;
      scopeFilter?: string | null;
      serverFilter?: string | null;
      requireNotReady?: boolean;
    }) => pendings.filter((pa) => {
      if (pa.owner_user_id !== params.ownerUserId || pa.expires_at <= params.now) return false;
      if (params.requireNotReady && pa.blob_ready) return false;
      if (params.capabilityId && pa.item_id !== params.capabilityId) return false;
      if (params.versionId && pa.version_id !== params.versionId) return false;
      const cv = versions.find((v) => v.owner_user_id === pa.owner_user_id && v.item_id === pa.item_id && v.id === pa.version_id);
      const co = ops.find((o) => o.owner_user_id === pa.owner_user_id && o.id === pa.operation_id);
      if (!cv || !co) return false;
      if (cv.publication_state !== 'pending' || cv.blob_digest !== params.digest) return false;
      if (co.state !== 'syncing' || co.artifact_digest !== cv.artifact_digest || co.audit_digest !== cv.audit_digest) return false;
      if (params.serverFilter && co.targetServerId !== params.serverFilter) return false;
      if (params.scopeFilter && co.scope !== params.scopeFilter) return false;
      return true;
    });

    const db = {
      query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('UPDATE capability_pending_activations pa SET blob_ready = TRUE')) {
          const [ownerUserId, digest, now, restrictServerId, restrictScope] = params as [
            string, string, number, string | null, string,
          ];
          const matched = matchingPendings({
            ownerUserId,
            digest,
            now,
            scopeFilter: restrictServerId ? restrictScope : null,
            serverFilter: restrictServerId,
            requireNotReady: true,
          });
          for (const pa of matched) pa.blob_ready = true;
          return matched.map((pa) => ({ operation_id: pa.operation_id })) as T[];
        }
        return [] as T[];
      },
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('FROM capability_versions cv') && s.includes('capability_pending_activations pa')) {
          const [ownerUserId, capabilityId, versionId, serverId, action, now, scopeFilter] = params as [
            string, string, string, string, string, number, string | null,
          ];
          if (action !== CAPABILITY_BLOB_ACTION.UPLOAD) return null;
          const cv = versions.find((v) => v.owner_user_id === ownerUserId && v.item_id === capabilityId && v.id === versionId);
          if (!cv) return null;
          const ok = matchingPendings({
            ownerUserId,
            capabilityId,
            versionId,
            digest: cv.blob_digest,
            now,
            scopeFilter,
            serverFilter: serverId,
            requireNotReady: true,
          }).length > 0;
          return (ok ? { blob_digest: cv.blob_digest, blob_byte_size: cv.blob_byte_size } : null) as T | null;
        }
        if (s.includes('INSERT INTO capability_blobs')) {
          const [digest, ownerUserId, objectKey, byteSize] = params as [string, string, string, number];
          const key = `${ownerUserId}:${digest}`;
          const existing = blobs.get(key);
          if (existing) {
            if (existing.byte_size !== byteSize) return null;
            return existing as unknown as T;
          }
          const created = { digest, owner_user_id: ownerUserId, object_key: objectKey, byte_size: byteSize, storage_state: 'pending', content: null };
          blobs.set(key, created);
          return created as unknown as T;
        }
        if (s.includes('FROM capability_pending_activations pa') && s.includes('LIMIT 1')) {
          const [ownerUserId, capabilityId, versionId, digest, now, scopeFilter, serverFilter] = params as [
            string, string | null, string | null, string, number, string, string,
          ];
          const hit = matchingPendings({ ownerUserId, capabilityId, versionId, digest, now, scopeFilter, serverFilter })[0];
          return (hit ? { operation_id: hit.operation_id } : null) as T | null;
        }
        if (s.startsWith('UPDATE capability_blobs SET content = $4')) {
          const [ownerUserId, digest, byteSize, content] = params as [string, string, number, Buffer];
          const rec = blobs.get(`${ownerUserId}:${digest}`);
          if (!rec || rec.byte_size !== byteSize || !['pending', 'failed'].includes(rec.storage_state)) return null;
          rec.content = content;
          rec.storage_state = 'ready';
          return { digest: rec.digest } as T;
        }
        if (s.startsWith('SELECT digest FROM capability_blobs')) {
          const [ownerUserId, digest, byteSize] = params as [string, string, number];
          const rec = blobs.get(`${ownerUserId}:${digest}`);
          if (!rec || rec.byte_size !== byteSize || rec.storage_state !== 'ready' || !rec.content) return null;
          return { digest: rec.digest } as T;
        }
        if (s.includes('SELECT revision FROM capability_account_revisions')) {
          return { revision: 1 } as T;
        }
        if (s.startsWith('UPDATE capability_blob_tokens SET consumed_at')) {
          const [jti, ownerUserId, serverId, capabilityId, versionId, action, blobDigest, now] = params as [
            string, string, string, string, string, string, string, number,
          ];
          const rec = tokens.get(jti);
          if (!rec
            || rec.owner_user_id !== ownerUserId
            || rec.server_id !== serverId
            || rec.capability_id !== capabilityId
            || rec.version_id !== versionId
            || rec.action !== action
            || rec.blob_digest !== blobDigest
            || rec.consumed_at !== null
            || rec.expires_at <= now) {
            return null;
          }
          rec.consumed_at = now;
          return { jti } as T;
        }
        return null;
      },
      execute: async (sql: string, params: unknown[] = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('INSERT INTO capability_blob_tokens')) {
          const [jti, ownerUserId, serverId, capabilityId, versionId, action, blobDigest, expiresAt] = params as [
            string, string, string, string, string, string, string, number,
          ];
          tokens.set(jti, {
            jti, owner_user_id: ownerUserId, server_id: serverId, capability_id: capabilityId,
            version_id: versionId, action, blob_digest: blobDigest, expires_at: expiresAt, consumed_at: null,
          });
          return { changes: 1 };
        }
        return { changes: 0 };
      },
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
    } as unknown as Database;

    // 1. Before sharing: server-1 obtains an account-scoped upload token; after host becomes shared,
    //    consuming that pre-issued upload token under restrictedToLocalServer=true MUST fail closed.
    const preSharedAccountAccess = await issueCapabilityBlobAccess(db, {
      ownerUserId: 'owner-1',
      serverId: 'server-1',
      capabilityId: 'cap-acc',
      versionId: 'ver-acc',
      action: CAPABILITY_BLOB_ACTION.UPLOAD,
      signingKey,
    });
    expect(preSharedAccountAccess).not.toBeNull();

    const rejectedConsume = await consumeCapabilityBlobAccess(db, preSharedAccountAccess!.singleUseToken, signingKey, {
      ownerUserId: 'owner-1',
      serverId: 'server-1',
      versionId: 'ver-acc',
      action: CAPABILITY_BLOB_ACTION.UPLOAD,
      restrictedToLocalServer: true,
    });
    expect(rejectedConsume).toBeNull();
    expect(pendings.find((p) => p.operation_id === 'op-acc')?.blob_ready).toBe(false);

    // 2. While shared: requesting upload access for account-scoped operation returns null.
    const deniedSharedAccountIssue = await issueCapabilityBlobAccess(db, {
      ownerUserId: 'owner-1',
      serverId: 'server-1',
      capabilityId: 'cap-acc',
      versionId: 'ver-acc',
      action: CAPABILITY_BLOB_ACTION.UPLOAD,
      signingKey,
      restrictedToLocalServer: true,
    });
    expect(deniedSharedAccountIssue).toBeNull();

    // 3. Even if an account token was consumed directly (e.g. race), persistCapabilityBlobUpload with
    //    restrictToLocalServerId='server-1' blocks storing bytes or advancing op-acc.
    const unblockedAccountClaims = await consumeCapabilityBlobAccess(db, preSharedAccountAccess!.singleUseToken, signingKey, {
      ownerUserId: 'owner-1',
      serverId: 'server-1',
      versionId: 'ver-acc',
      action: CAPABILITY_BLOB_ACTION.UPLOAD,
    });
    expect(unblockedAccountClaims).not.toBeNull();
    const blockedAccountPersist = await persistCapabilityBlobUpload(db, unblockedAccountClaims!, pkgBytes, {
      restrictToLocalServerId: 'server-1',
    });
    expect(blockedAccountPersist).toMatchObject({ stored: false, blocked: true, authorizationOperationIds: [] });
    expect(blobs.get(`owner-1:${pkgDigest}`)?.storage_state).toBe('pending');
    expect(pendings.find((p) => p.operation_id === 'op-acc')?.blob_ready).toBe(false);

    // 4. Shared host uploading its OWN local capability on server-1 (sharing the exact same pkgDigest with
    //    op-acc and op-loc-2!) succeeds and ONLY advances op-loc-1 (never op-acc or op-loc-2).
    const localAccess = await issueCapabilityBlobAccess(db, {
      ownerUserId: 'owner-1',
      serverId: 'server-1',
      capabilityId: 'cap-loc-1',
      versionId: 'ver-loc-1',
      action: CAPABILITY_BLOB_ACTION.UPLOAD,
      signingKey,
      restrictedToLocalServer: true,
    });
    expect(localAccess).not.toBeNull();
    const localClaims = await consumeCapabilityBlobAccess(db, localAccess!.singleUseToken, signingKey, {
      ownerUserId: 'owner-1',
      serverId: 'server-1',
      versionId: 'ver-loc-1',
      action: CAPABILITY_BLOB_ACTION.UPLOAD,
      restrictedToLocalServer: true,
    });
    expect(localClaims).not.toBeNull();
    const localPersist = await persistCapabilityBlobUpload(db, localClaims!, pkgBytes, {
      restrictToLocalServerId: 'server-1',
    });
    expect(localPersist).toMatchObject({
      stored: true,
      authorizationOperationIds: ['op-loc-1'],
    });
    expect(pendings.find((p) => p.operation_id === 'op-loc-1')?.blob_ready).toBe(true);
    expect(pendings.find((p) => p.operation_id === 'op-acc')?.blob_ready).toBe(false);
    expect(pendings.find((p) => p.operation_id === 'op-loc-2')?.blob_ready).toBe(false);

    // Already-ready op-loc-1 cannot mint another upload token once its blob_ready is true.
    await expect(issueCapabilityBlobAccess(db, {
      ownerUserId: 'owner-1',
      serverId: 'server-1',
      capabilityId: 'cap-loc-1',
      versionId: 'ver-loc-1',
      action: CAPABILITY_BLOB_ACTION.UPLOAD,
      signingKey,
      restrictedToLocalServer: true,
    })).resolves.toBeNull();

    // 5. Shared host server-2 with an eligible local pending op sharing the SAME digest reuses the already-ready
    //    blob after digest/size validation and advances ONLY op-loc-2 (leaving op-acc untouched).
    const localTwoAccess = await issueCapabilityBlobAccess(db, {
      ownerUserId: 'owner-1',
      serverId: 'server-2',
      capabilityId: 'cap-loc-2',
      versionId: 'ver-loc-2',
      action: CAPABILITY_BLOB_ACTION.UPLOAD,
      signingKey,
      restrictedToLocalServer: true,
    });
    expect(localTwoAccess).not.toBeNull();
    const localTwoClaims = await consumeCapabilityBlobAccess(db, localTwoAccess!.singleUseToken, signingKey, {
      ownerUserId: 'owner-1',
      serverId: 'server-2',
      versionId: 'ver-loc-2',
      action: CAPABILITY_BLOB_ACTION.UPLOAD,
      restrictedToLocalServer: true,
    });
    expect(localTwoClaims).not.toBeNull();
    // Tampered bytes of same length must still fail integrity verification even when blob is already ready.
    const tamperedBytes = Buffer.from('X'.repeat(pkgBytes.byteLength));
    await expect(persistCapabilityBlobUpload(db, localTwoClaims!, tamperedBytes, {
      restrictToLocalServerId: 'server-2',
    })).resolves.toBeNull();
    expect(pendings.find((p) => p.operation_id === 'op-loc-2')?.blob_ready).toBe(false);

    const localTwoPersist = await persistCapabilityBlobUpload(db, localTwoClaims!, pkgBytes, {
      restrictToLocalServerId: 'server-2',
    });
    expect(localTwoPersist).toMatchObject({
      stored: true,
      authorizationOperationIds: ['op-loc-2'],
    });
    expect(pendings.find((p) => p.operation_id === 'op-loc-2')?.blob_ready).toBe(true);
    expect(pendings.find((p) => p.operation_id === 'op-acc')?.blob_ready).toBe(false);

    // 6. Authorized unshared caller for op-acc also completes cleanly by reusing the already-ready blob.
    const unsharedAccountAccess = await issueCapabilityBlobAccess(db, {
      ownerUserId: 'owner-1',
      serverId: 'server-1',
      capabilityId: 'cap-acc',
      versionId: 'ver-acc',
      action: CAPABILITY_BLOB_ACTION.UPLOAD,
      signingKey,
      restrictedToLocalServer: false,
    });
    expect(unsharedAccountAccess).not.toBeNull();
    const unsharedAccountClaims = await consumeCapabilityBlobAccess(db, unsharedAccountAccess!.singleUseToken, signingKey, {
      ownerUserId: 'owner-1',
      serverId: 'server-1',
      versionId: 'ver-acc',
      action: CAPABILITY_BLOB_ACTION.UPLOAD,
      restrictedToLocalServer: false,
    });
    expect(unsharedAccountClaims).not.toBeNull();
    const unsharedAccountPersist = await persistCapabilityBlobUpload(db, unsharedAccountClaims!, pkgBytes);
    expect(unsharedAccountPersist).toMatchObject({
      stored: true,
      authorizationOperationIds: ['op-acc'],
    });
    expect(pendings.find((p) => p.operation_id === 'op-acc')?.blob_ready).toBe(true);
  });
});
