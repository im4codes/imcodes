import type { Database } from '../db/client.js';
import {
  closeCloudDocEditorSessionsByRoomIdInTx,
  deleteWopiLockRow,
  getCloudDocByIdForUpdate,
  getCloudDocEditorSessionById,
  listActiveCloudDocEditorSessions,
  listActiveCloudDocLiveSockets,
  hasActiveCloudDocEditSockets,
  listActiveWopiLocksForDoc,
  parseCloudDocVersion,
  type CloudDocRow,
  type DbCloudDocEditorSessionRow,
  type DbWopiLockRow,
} from '../db/cloud-docs.js';
import type { Env } from '../env.js';
import type { CloudDocStorage } from '../storage/cloud-doc-storage.js';
import { lockCloudDocCommit } from './cloud-doc-commit.js';
import {
  markCloudDocLiveOpsRoomClosedSafeInTx,
  reconcileLiveOpsOnRoomClosed,
  type CloudDocEditorSessionTokenClaims,
} from './cloud-doc-live-ops.js';
import { checkOnlyOfficeDocumentInfoState } from './onlyoffice-command.js';

export function runWithCloudDocTx<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  return typeof db.transaction === 'function' ? db.transaction(fn) : fn(db);
}

type Room = { docId: string; roomId: string; sessionKey: string; engine: 'onlyoffice' | 'collabora' };

export async function confirmCloudDocRoomClosedInTx(
  tx: Database, doc: CloudDocRow, room: Room, now: number, wopiLock?: DbWopiLockRow,
): Promise<boolean> {
  const finalCommittedVersion = parseCloudDocVersion(doc.doc_version);
  const finalStorageKey = room.engine === 'collabora' ? wopiLock?.put_file_storage_key ?? null : doc.storage_key;
  await closeCloudDocEditorSessionsByRoomIdInTx(tx, {
    ...room, closedAt: now,
    finalCommittedVersion: finalStorageKey ? finalCommittedVersion : null, finalStorageKey,
    putFileAt: wopiLock?.put_file_at != null ? Number(wopiLock.put_file_at) : null,
    putFileSeq: wopiLock?.put_file_seq != null ? Number(wopiLock.put_file_seq) : null,
  });
  return markCloudDocLiveOpsRoomClosedSafeInTx(tx, {
    ...room, finalCommittedVersion, finalStorageKey, requirePutFileProof: room.engine === 'collabora', now,
  });
}

function isDocWritable(doc: CloudDocRow, now: number): boolean {
  return Number(doc.write_lease_expires_at ?? 0) <= now;
}

async function isRoomUnoccupied(tx: Database, room: Room, now: number): Promise<boolean> {
  const [sessions, sockets] = await Promise.all([
    listActiveCloudDocEditorSessions(tx, room.docId, now, room.sessionKey),
    hasActiveCloudDocEditSockets(tx, room.docId, now),
  ]);
  return sessions.length === 0 && !sockets;
}

/** Leaving an editor does not itself supply a proof of the room's final bytes. */
export async function markCloudDocEditorLeftInTx(tx: Database, session: DbCloudDocEditorSessionRow, now: number): Promise<void> {
  await tx.execute(`
    UPDATE cloud_doc_editor_sessions SET status = 'closed',
      closed_at = CASE WHEN status = 'admitted' THEN $4 ELSE closed_at END
    WHERE doc_id = $1 AND session_key = $2 AND session_id = $3 AND status IN ('admitted', 'room_active')`,
    [session.doc_id, session.session_key, session.session_id, now]);
}

export async function releaseCloudDocEditorSession(
  db: Database,
  storage: CloudDocStorage,
  env: Env,
  claims: CloudDocEditorSessionTokenClaims,
  options: { disconnected?: boolean; collaboraSaving?: boolean } = {},
) {
  const { docId, sessionId, sessionKey, roomId, userId } = claims;
  return lockCloudDocCommit(docId, async () => {
    const released = await runWithCloudDocTx(db, async (tx) => {
      const doc = await getCloudDocByIdForUpdate(tx, docId);
      if (!doc) return null;
      const session = await getCloudDocEditorSessionById(tx, docId, sessionKey, sessionId);
      if (!session || session.room_id !== roomId || session.closed_seq != null
        || (session.user_id && session.user_id !== userId)) return null;
      const room: Room = { docId, sessionKey, roomId, engine: session.engine };
      const now = Date.now();
      if (options.disconnected) {
        const sockets = await listActiveCloudDocLiveSockets(tx, docId, now);
        if (sockets.some((socket) => socket.editor_session_id === sessionId)) return null;
      }
      await markCloudDocEditorLeftInTx(tx, session, now);
      await tx.execute(`
        DELETE FROM cloud_doc_live_sockets WHERE doc_id = $1 AND user_id = $2 AND editor_session_id = $3`,
        [docId, userId, sessionId]);
      if (!isDocWritable(doc, now) || !(await isRoomUnoccupied(tx, room, now))) return null;
      let wopiLock: DbWopiLockRow | undefined;
      if (room.engine === 'collabora') {
        const locks = await listActiveWopiLocksForDoc(tx, docId, now);
        if (locks.some((lock) => lock.lock_instance_id !== roomId)) return null;
        wopiLock = locks.find((lock) => lock.file_id === room.sessionKey);
        if (wopiLock && options.collaboraSaving) {
          await tx.execute('UPDATE cloud_doc_wopi_locks SET updated_at = $2 WHERE file_id = $1', [wopiLock.file_id, now]);
          return null;
        }
        if (wopiLock) await deleteWopiLockRow(tx, wopiLock.file_id);
      }
      const formerlyActive = await tx.queryOne<{ used: number }>(`
        SELECT 1 AS used FROM cloud_doc_editor_sessions
        WHERE doc_id = $1 AND room_id = $2 AND (status = 'room_active' OR (status = 'closed' AND closed_at IS NULL))
        LIMIT 1`, [docId, roomId]);
      if (room.engine === 'onlyoffice' && formerlyActive) {
        return { room, version: doc.doc_version, kind: 'probe' as const };
      }
      const reconcile = await confirmCloudDocRoomClosedInTx(tx, doc, room, now, wopiLock);
      return { room, reconcile, kind: 'closed' as const };
    });
    if (!released) return { roomClosed: false, ops: [] };
    let reconcile: boolean;
    if (released.kind === 'probe') {
      if (await checkOnlyOfficeDocumentInfoState(env, sessionKey) === 'blocked') {
        return { roomClosed: false, ops: [] };
      }
      const outcome = await runWithCloudDocTx(db, async (tx) => {
        const doc = await getCloudDocByIdForUpdate(tx, docId);
        const now = Date.now();
        if (!doc || doc.doc_version !== released.version || !isDocWritable(doc, now)
          || !(await isRoomUnoccupied(tx, released.room, now))) return null;
        const target = await getCloudDocEditorSessionById(tx, docId, sessionKey, sessionId);
        if (!target || target.room_id !== roomId || target.closed_seq != null) return null;
        return { reconcile: await confirmCloudDocRoomClosedInTx(tx, doc, released.room, now) };
      });
      if (!outcome) return { roomClosed: false, ops: [] };
      reconcile = outcome.reconcile;
    } else {
      reconcile = released.reconcile;
    }
    return { roomClosed: true, ops: reconcile ? await reconcileLiveOpsOnRoomClosed(db, storage, released.room) : [] };
  });
}
