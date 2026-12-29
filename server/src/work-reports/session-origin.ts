import { isInternalSessionDisplayValue } from '../../../shared/session-display.js';
import type { Database } from '../db/client.js';

const RAW_SUB_SESSION_PREFIX = 'deck_sub_';
const RAW_DECK_PREFIX = 'deck_';
const RAW_MAIN_SESSION_RE = /^deck_.+_(?:brain|w\d+)$/i;
const RAW_SUB_SESSION_RE = /^deck_sub_[a-z0-9_-]+$/i;
const UNICODE_SLUG_TOKEN_RE = /^u([0-9a-f]{2,6})$/;
const MAX_UNICODE_CODE_POINT = 0x10ffff;
const SURROGATE_START = 0xd800;
const SURROGATE_END = 0xdfff;

export interface SessionOriginInput {
  serverId: string | null;
  serverName: string | null;
  sessionName: string | null;
  sessionLabel: string | null;
  projectName: string | null;
  projectDir: string | null;
}

export interface ResolvedSessionOrigin {
  serverName: string | null;
  sessionLabel: string | null;
  projectName: string | null;
  projectDir: string | null;
}

export interface ExistingOriginRow {
  server_id: string | null;
  server_name: string | null;
  session_name: string | null;
  session_label: string | null;
  project_name: string | null;
  project_dir: string | null;
}

export interface UpsertOriginPatch {
  serverName?: string | null;
  sessionLabel?: string | null;
  projectName?: string | null;
  projectDir?: string | null;
}

interface ServerNameRow {
  id: string;
  name: string | null;
}

interface SessionLookupRow {
  server_id: string;
  name: string;
  label: string | null;
  project_name: string | null;
  project_dir: string | null;
}

interface SubSessionLookupRow {
  server_id: string;
  id: string;
  label: string | null;
  type: string | null;
  cwd: string | null;
  parent_session: string | null;
}

interface ScopedTuple {
  serverId: string;
  key: string;
}

function cleanText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function tupleKey(serverId: string, name: string): string {
  return `${serverId}\0${name}`;
}

/**
 * True only for canonical internal session keys (`deck_sub_*`, `deck_<project>_brain`,
 * `deck_<project>_w<n>`, or matching `sessionName`). Does NOT misclassify legitimate
 * project names such as `deck_tools`.
 */
export function isRawInternalSessionName(
  value: string | null | undefined,
  sessionName?: string | null,
): boolean {
  const clean = cleanText(value);
  if (!clean) return false;
  if (RAW_SUB_SESSION_RE.test(clean) || RAW_MAIN_SESSION_RE.test(clean)) return true;
  if (sessionName && isInternalSessionDisplayValue(clean, sessionName)) return true;
  return false;
}

export function isRawSubSessionName(value: string | null | undefined): boolean {
  const clean = cleanText(value);
  return clean !== null && RAW_SUB_SESSION_RE.test(clean);
}

function decodeUnicodeSlugToken(token: string): string | null {
  const match = UNICODE_SLUG_TOKEN_RE.exec(token);
  if (!match) return null;
  const cp = Number.parseInt(match[1]!, 16);
  if (!Number.isInteger(cp) || cp < 0x80 || cp > MAX_UNICODE_CODE_POINT) {
    return null;
  }
  if (cp >= SURROGATE_START && cp <= SURROGATE_END) {
    return null;
  }
  const ch = String.fromCodePoint(cp);
  // Exact inverse of `shared/sanitize-project-name.ts`, which encodes only non-ASCII \p{L}|\p{N}.
  return /\p{L}|\p{N}/u.test(ch) ? ch : null;
}

/**
 * Decode non-ASCII `u<hex>` slug tokens emitted by `shared/sanitize-project-name.ts`
 * (unpadded hex, e.g. `u44f` -> `я`, `u5bf9_u63a5` -> `对接`) back into readable text
 * while preserving plain ASCII tokens verbatim.
 */
export function decodeSanitizedProjectSlug(raw: string | null | undefined): string {
  const clean = cleanText(raw);
  if (!clean) return '';
  const tokens = clean.split('_').filter(Boolean);
  if (tokens.length === 0) return '';

  let out = '';
  let prevDecoded = false;
  let anyDecoded = false;
  for (const token of tokens) {
    const decodedChar = decodeUnicodeSlugToken(token);
    if (decodedChar !== null) {
      anyDecoded = true;
      if (out.length > 0 && !prevDecoded) out += '_';
      out += decodedChar;
      prevDecoded = true;
    } else {
      if (out.length > 0) out += '_';
      out += token;
      prevDecoded = false;
    }
  }
  return anyDecoded ? out : clean;
}

export function extractReadableNameFromDir(dir: string | null | undefined): string | null {
  const clean = cleanText(dir);
  if (!clean) return null;
  const segments = clean.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  const last = segments[segments.length - 1]?.trim();
  if (!last || last === '.' || last === '..' || last === '~' || isRawInternalSessionName(last)) {
    return null;
  }
  const decoded = decodeSanitizedProjectSlug(last);
  return decoded || null;
}

function splitRawMainSession(sessionName: string): { projectSlug: string; role: string | null } {
  const body = sessionName.slice(RAW_DECK_PREFIX.length);
  const lastSep = body.lastIndexOf('_');
  if (lastSep <= 0 || lastSep >= body.length - 1) {
    return { projectSlug: body, role: null };
  }
  return {
    projectSlug: body.slice(0, lastSep),
    role: body.slice(lastSep + 1),
  };
}

function cleanReadableProject(
  projectName: string | null | undefined,
  projectDir: string | null | undefined,
): string | null {
  const rawProject = cleanText(projectName);
  if (rawProject && !isRawInternalSessionName(rawProject)) {
    const decoded = decodeSanitizedProjectSlug(rawProject);
    return decoded || rawProject;
  }
  if (rawProject && RAW_MAIN_SESSION_RE.test(rawProject)) {
    const { projectSlug } = splitRawMainSession(rawProject);
    const decoded = decodeSanitizedProjectSlug(projectSlug);
    if (decoded) return decoded;
  }
  return extractReadableNameFromDir(projectDir);
}

/**
 * Produce a human-readable session label without exposing canonical raw `deck_*`
 * or `deck_sub_*` session keys. Priority when label is missing:
 * directory basename -> decoded session slug -> explicit clean projectName -> fallback.
 */
export function fallbackSessionLabelFromName(
  sessionName: string | null | undefined,
  projectDir?: string | null,
  projectName?: string | null,
): string | null {
  const clean = cleanText(sessionName);
  if (!clean) return null;

  if (isRawSubSessionName(clean)) {
    const dirName = extractReadableNameFromDir(projectDir);
    if (dirName) return `${dirName} · sub`;
    const readableProject = cleanReadableProject(projectName, null);
    return readableProject ? `${readableProject} · sub` : 'Sub-session';
  }

  if (!RAW_MAIN_SESSION_RE.test(clean)) {
    return clean;
  }

  const { projectSlug, role } = splitRawMainSession(clean);
  const dirName = extractReadableNameFromDir(projectDir);
  const decodedSlug = decodeSanitizedProjectSlug(projectSlug) || null;
  const projectLabel = dirName || decodedSlug || cleanReadableProject(projectName, null);
  if (!projectLabel) {
    return role && role.toLowerCase() !== 'brain' ? role : 'Session';
  }
  if (!role || role.toLowerCase() === 'brain') {
    return projectLabel;
  }
  return `${projectLabel} · ${role}`;
}

export function resolveReadableProjectLabel(
  projectName: string | null | undefined,
  sessionName?: string | null,
  sessionLabel?: string | null,
): string {
  const fromProject = cleanReadableProject(projectName, null);
  if (fromProject) return fromProject;
  const cleanLabel = cleanText(sessionLabel);
  if (cleanLabel && !isRawInternalSessionName(cleanLabel, sessionName)) return cleanLabel;
  const fromSession = fallbackSessionLabelFromName(sessionName, null, null);
  return fromSession || 'General';
}

/**
 * Build the origin input for `createOrUpsertWorkReport` / `createOrUpsertWorkPlan`.
 * Only inherits metadata from `existing` when the corresponding binding is unchanged,
 * preventing stale server/session labels from leaking across rebind or unbind operations.
 */
export function buildUpsertOriginInput(
  existing: ExistingOriginRow | null,
  input: UpsertOriginPatch,
  nextServerId: string | null,
  nextSessionName: string | null,
): SessionOriginInput {
  const serverChanged = (cleanText(existing?.server_id) ?? null) !== nextServerId;
  const sessionChanged = (cleanText(existing?.session_name) ?? null) !== nextSessionName;
  const bindingChanged = serverChanged || sessionChanged;

  const serverName = input.serverName !== undefined
    ? cleanText(input.serverName)
    : (!nextServerId || serverChanged ? null : cleanText(existing?.server_name));

  const sessionLabel = !nextSessionName
    ? null
    : (input.sessionLabel !== undefined
      ? cleanText(input.sessionLabel)
      : (bindingChanged ? null : cleanText(existing?.session_label)));

  const projectName = input.projectName !== undefined
    ? cleanText(input.projectName)
    : (bindingChanged ? null : cleanText(existing?.project_name));

  const projectDir = input.projectDir !== undefined
    ? cleanText(input.projectDir)
    : (bindingChanged ? null : cleanText(existing?.project_dir));

  return {
    serverId: nextServerId,
    serverName,
    sessionName: nextSessionName,
    sessionLabel,
    projectName,
    projectDir,
  };
}

export function needsSessionOriginResolution(row: SessionOriginInput): boolean {
  const sid = cleanText(row.serverId);
  const sess = cleanText(row.sessionName);
  if (sid && !cleanText(row.serverName)) return true;
  if (!sid || !sess) return false;
  const label = cleanText(row.sessionLabel);
  if (!label || isRawInternalSessionName(label, sess)) return true;
  if (isRawInternalSessionName(row.projectName)) return true;
  return false;
}

function buildResolvedOriginFromLookups(
  input: SessionOriginInput,
  serverNameMap: Map<string, string | null>,
  sessionMap: Map<string, SessionLookupRow>,
  subSessionMap: Map<string, SubSessionLookupRow>,
): ResolvedSessionOrigin {
  const sid = cleanText(input.serverId);
  const sess = cleanText(input.sessionName);
  const existingServerName = cleanText(input.serverName);
  const serverName = existingServerName ?? (sid ? (serverNameMap.get(sid) ?? null) : null);

  const subRow = sid && sess && isRawSubSessionName(sess)
    ? subSessionMap.get(tupleKey(sid, sess.slice(RAW_SUB_SESSION_PREFIX.length))) ?? null
    : null;
  const directSessionRow = sid && sess && !isRawSubSessionName(sess)
    ? sessionMap.get(tupleKey(sid, sess)) ?? null
    : null;
  const parentSessionName = cleanText(subRow?.parent_session);
  const parentSessionRow = sid && parentSessionName
    ? sessionMap.get(tupleKey(sid, parentSessionName)) ?? null
    : null;

  const projectDir = cleanText(input.projectDir)
    ?? cleanText(directSessionRow?.project_dir)
    ?? cleanText(parentSessionRow?.project_dir)
    ?? cleanText(subRow?.cwd)
    ?? null;

  const inputProject = cleanText(input.projectName);
  let projectName: string | null = null;
  if (inputProject && !isRawInternalSessionName(inputProject)) {
    projectName = decodeSanitizedProjectSlug(inputProject) || inputProject;
  } else {
    projectName = cleanReadableProject(directSessionRow?.project_name, null)
      ?? cleanReadableProject(parentSessionRow?.project_name, null)
      ?? extractReadableNameFromDir(projectDir)
      ?? (inputProject ? cleanReadableProject(inputProject, null) : null)
      ?? (sess && RAW_MAIN_SESSION_RE.test(sess) ? cleanReadableProject(sess, null) : null);
  }

  const inputLabel = cleanText(input.sessionLabel);
  let sessionLabel: string | null = null;
  if (!sess) {
    sessionLabel = null;
  } else if (inputLabel && !isRawInternalSessionName(inputLabel, sess)) {
    sessionLabel = inputLabel;
  } else if (subRow) {
    const subLabel = cleanText(subRow.label);
    if (subLabel && !isRawInternalSessionName(subLabel, sess)) {
      sessionLabel = subLabel;
    } else {
      const subType = cleanText(subRow.type);
      const parentLabel = (() => {
        const pLabel = cleanText(parentSessionRow?.label);
        if (pLabel && !isRawInternalSessionName(pLabel, parentSessionName)) return pLabel;
        const pDir = extractReadableNameFromDir(parentSessionRow?.project_dir);
        if (pDir) return pDir;
        const pSlug = fallbackSessionLabelFromName(parentSessionName, parentSessionRow?.project_dir, parentSessionRow?.project_name);
        if (pSlug && !isRawInternalSessionName(pSlug, parentSessionName)) return pSlug;
        return cleanReadableProject(parentSessionRow?.project_name, null);
      })();
      if (parentLabel) {
        sessionLabel = subType ? `${parentLabel} · ${subType}` : parentLabel;
      } else {
        sessionLabel = fallbackSessionLabelFromName(sess, projectDir, projectName) ?? subType ?? 'Sub-session';
      }
    }
  } else if (directSessionRow) {
    const sLabel = cleanText(directSessionRow.label);
    if (sLabel && !isRawInternalSessionName(sLabel, sess)) {
      sessionLabel = sLabel;
    } else {
      sessionLabel = fallbackSessionLabelFromName(sess, projectDir, projectName);
    }
  } else {
    sessionLabel = fallbackSessionLabelFromName(sess, projectDir, projectName);
  }

  return { serverName, sessionLabel, projectName, projectDir };
}

function splitScopedTuples(tuples: Map<string, ScopedTuple>): { serverIds: string[]; keys: string[] } {
  const serverIds: string[] = [];
  const keys: string[] = [];
  for (const t of tuples.values()) {
    serverIds.push(t.serverId);
    keys.push(t.key);
  }
  return { serverIds, keys };
}

/**
 * Batch-resolve human-readable server/session/project origins using parallel
 * `unnest(...)` tuple joins — constant SQL round-trips, zero N+1, strictly scoped
 * to authorized `(server_id, session_name/id)` pairs, and zero SQL when rows are clean.
 */
export async function resolveSessionOriginsBatch(
  tx: Database,
  inputs: readonly SessionOriginInput[],
): Promise<ResolvedSessionOrigin[]> {
  if (inputs.length === 0) return [];

  const serverIdsNeedingName = new Set<string>();
  const regularTuples = new Map<string, ScopedTuple>();
  const subTuples = new Map<string, ScopedTuple>();

  for (const row of inputs) {
    if (!needsSessionOriginResolution(row)) continue;
    const sid = cleanText(row.serverId);
    const sess = cleanText(row.sessionName);
    if (sid && !cleanText(row.serverName)) {
      serverIdsNeedingName.add(sid);
    }
    if (sid && sess && (!cleanText(row.sessionLabel) || isRawInternalSessionName(row.sessionLabel, sess) || isRawInternalSessionName(row.projectName))) {
      if (isRawSubSessionName(sess)) {
        const subId = sess.slice(RAW_SUB_SESSION_PREFIX.length).trim();
        if (subId) {
          subTuples.set(tupleKey(sid, subId), { serverId: sid, key: subId });
        }
      } else {
        regularTuples.set(tupleKey(sid, sess), { serverId: sid, key: sess });
      }
    }
  }

  const serverNameMap = new Map<string, string | null>();
  const subSessionMap = new Map<string, SubSessionLookupRow>();
  const sessionMap = new Map<string, SessionLookupRow>();

  if (serverIdsNeedingName.size > 0) {
    const rows = await tx.query<ServerNameRow>(
      'SELECT id, name FROM servers WHERE id = ANY($1::text[])',
      [[...serverIdsNeedingName]],
    );
    for (const r of rows) {
      serverNameMap.set(r.id, cleanText(r.name));
    }
  }

  if (subTuples.size > 0) {
    const { serverIds, keys } = splitScopedTuples(subTuples);
    const rows = await tx.query<SubSessionLookupRow>(
      `SELECT t.server_id, t.id, t.label, t.type, t.cwd, t.parent_session
         FROM sub_sessions t
         JOIN unnest($1::text[], $2::text[]) AS k(server_id, id)
           ON t.server_id = k.server_id AND t.id = k.id`,
      [serverIds, keys],
    );
    for (const r of rows) {
      subSessionMap.set(tupleKey(r.server_id, r.id), r);
      const parent = cleanText(r.parent_session);
      if (parent && !isRawSubSessionName(parent)) {
        regularTuples.set(tupleKey(r.server_id, parent), { serverId: r.server_id, key: parent });
      }
    }
  }

  if (regularTuples.size > 0) {
    const { serverIds, keys } = splitScopedTuples(regularTuples);
    const rows = await tx.query<SessionLookupRow>(
      `SELECT t.server_id, t.name, t.label, t.project_name, t.project_dir
         FROM sessions t
         JOIN unnest($1::text[], $2::text[]) AS k(server_id, name)
           ON t.server_id = k.server_id AND t.name = k.name`,
      [serverIds, keys],
    );
    for (const r of rows) {
      sessionMap.set(tupleKey(r.server_id, r.name), r);
    }
  }

  return inputs.map((input) =>
    buildResolvedOriginFromLookups(input, serverNameMap, sessionMap, subSessionMap),
  );
}

export async function resolveSessionOrigin(
  tx: Database,
  input: SessionOriginInput,
): Promise<ResolvedSessionOrigin> {
  const [resolved] = await resolveSessionOriginsBatch(tx, [input]);
  return resolved!;
}
