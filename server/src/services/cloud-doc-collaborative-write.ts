import { setTimeout as delay } from 'node:timers/promises';
import { resolveOfficeEngine } from '../../../shared/office-engine.js';
import type { Database } from '../db/client.js';
import {
  deleteLegacyNullRoomSessionsByKeyInTx, getCloudDocById, getCloudDocByIdForUpdate,
  hasActiveCloudDocEditSockets, listUnconfirmedCloudDocEditorSessionsByKey, type CloudDocRow,
} from '../db/cloud-docs.js';
import type { Env } from '../env.js';
import { confirmCloudDocRoomClosedInTx, runWithCloudDocTx } from './cloud-doc-editor-sessions.js';
import { evictOnlyOfficeDocumentSessions, getOnlyOfficeDocumentInfo, triggerOnlyOfficeForcesave } from './onlyoffice-command.js';

const FORCESAVE_WAIT_MS = 4_000;
const EXTERNAL_FLUSH_PREFIX = 'imcodes_external_flush';

export function parseExternalCloudDocFlush(userdata: string | null) {
  if (!userdata?.startsWith(EXTERNAL_FLUSH_PREFIX + ':')) return null;
  const [, token, epoch, seq, extra] = userdata.split(':');
  if (!token || extra !== undefined || !/^\d+$/.test(epoch ?? '') || !/^\d+$/.test(seq ?? '')) return null;
  return { token, epoch: Number(epoch), saveSeq: Number(seq) };
}

export async function prepareCloudDocCollaborativeWrite(
  db: Database,
  env: Env,
  doc: CloudDocRow,
  documentKey: string,
  lease: { token: string; epoch: number },
): Promise<{ ok: true; doc: CloudDocRow; legacyCleanUsers?: string[] } | { ok: false }> {
  if (resolveOfficeEngine(env) !== 'onlyoffice') return { ok: true, doc };
  const info = await getOnlyOfficeDocumentInfo(env, documentKey);
  if (info.state === 'unavailable') {
    return await hasActiveCloudDocEditSockets(db, doc.id, Date.now()) ? { ok: false } : { ok: true, doc };
  }
  if (info.state !== 'active') return { ok: true, doc };

  const saveSeq = Number(doc.save_seq ?? 0);
  const userdata = [EXTERNAL_FLUSH_PREFIX, lease.token, lease.epoch, saveSeq].join(':');
  const command = await triggerOnlyOfficeForcesave(env, documentKey, userdata);
  if (command.errorCode === 4) {
    // Subscribed editors transition via the revision event and their dirty-state
    // guard. Only old clients with a clean room need explicit eviction.
    const observedByWeb = await hasActiveCloudDocEditSockets(db, doc.id, Date.now());
    return { ok: true, doc, legacyCleanUsers: observedByWeb ? undefined : info.users };
  }
  if (!command.ok) return { ok: false };

  // PostgreSQL is the cross-pod authority. Only a callback carrying this exact
  // lease can advance save_seq while it is held.
  const deadline = Date.now() + FORCESAVE_WAIT_MS;
  while (Date.now() < deadline) {
    const flushed = await getCloudDocById(db, doc.id);
    if (!flushed || flushed.write_lease_token !== lease.token
      || Number(flushed.write_lease_epoch) !== lease.epoch
      || Number(flushed.doc_version) !== Number(doc.doc_version)) return { ok: false };
    if (Number(flushed.save_seq) === saveSeq + 1) return { ok: true, doc: flushed };
    await delay(Math.min(100, Math.max(0, deadline - Date.now())));
  }
  return { ok: false };
}

/** Stamp the pre-write room's terminal proof only after its replacement commits. */
export async function closeSupersededOnlyOfficeRooms(
  db: Database,
  env: Env,
  base: CloudDocRow,
  documentKey: string,
  legacyCleanUsers?: string[],
): Promise<void> {
  await runWithCloudDocTx(db, async (tx) => {
    const doc = await getCloudDocByIdForUpdate(tx, base.id);
    if (!doc || Number(doc.doc_version) <= Number(base.doc_version)) return;
    const now = Date.now();
    const sessions = await listUnconfirmedCloudDocEditorSessionsByKey(tx, doc.id, documentKey);
    if (sessions.some((s) => s.engine === 'onlyoffice' && !s.room_id)) {
      await deleteLegacyNullRoomSessionsByKeyInTx(tx, { docId: doc.id, sessionKey: documentKey });
    }
    const rooms = new Set(sessions.filter((s) => s.engine === 'onlyoffice' && s.room_id).map((s) => s.room_id!));
    for (const roomId of rooms) {
      await confirmCloudDocRoomClosedInTx(tx, base, {
        docId: base.id, roomId, sessionKey: documentKey, engine: 'onlyoffice',
      }, now);
    }
  });
  if (legacyCleanUsers?.length) void evictOnlyOfficeDocumentSessions(env, documentKey, legacyCleanUsers);
}
