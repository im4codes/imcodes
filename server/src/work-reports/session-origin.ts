import type { Database } from '../db/client.js';

const RAW_SESSION_PREFIX = 'deck_';
const RAW_SUB_SESSION_PREFIX = 'deck_sub_';
const UNICODE_SLUG_TOKEN_RE = /^u([0-9a-f]{4,6})$/;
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

function cleanText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function tupleKey(serverId: string, name: string): string {
  return `${serverId}\0${name}`;
}

export function isRawInternalSessionName(value: string | null | undefined): boolean {
  const clean = cleanText(value);
  return clean !== null && clean.startsWith(RAW_SESSION_PREFIX);
}

export function isRawSubSessionName(value: string | null | undefined): boolean {
  const clean = cleanText(value);
  return clean !== null && clean.startsWith(RAW_SUB_SESSION_PREFIX);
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
  return String.fromCodePoint(cp);
}

/**
 * Decode non-ASCII `u<hex>` slug tokens emitted by `shared/sanitize-project-name.ts`
 * back into readable text while preserving plain ASCII tokens verbatim.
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

function splitRawDeckSession(sessionName: string): { projectSlug: string; role: string | null } {
  const body = sessionName.slice(RAW_SESSION_PREFIX.length);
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
  if (rawProject && isRawInternalSessionName(rawProject)) {
    if (isRawSubSessionName(rawProject)) return extractReadableNameFromDir(projectDir);
    const { projectSlug } = splitRawDeckSession(rawProject);
    const decoded = decodeSanitizedProjectSlug(projectSlug);
    if (decoded) return decoded;
  }
  return extractReadableNameFromDir(projectDir);
}

/**
 * Produce a human-readable session label without exposing raw `deck_*` or `deck_sub_*` names.
 */
export function fallbackSessionLabelFromName(
  sessionName: string | null | undefined,
  projectDir?: string | null,
  projectName?: string | null,
): string | null {
  const clean = cleanText(sessionName);
  if (!clean) return null;
  if (!isRawInternalSessionName(clean)) return clean;

  const readableProject = cleanReadableProject(projectName, projectDir);
  if (isRawSubSessionName(clean)) {
    return readableProject ? `${readableProject} · sub` : 'Sub-session';
  }

  const { projectSlug, role } = splitRawDeckSession(clean);
  const projectLabel = readableProject || decodeSanitizedProjectSlug(projectSlug) || null;
  if (!projectLabel) {
    return role && role !== 'brain' ? role : 'Session';
  }
  if (!role || role === 'brain') {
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
  if (cleanLabel && !isRawInternalSessionName(cleanLabel)) return cleanLabel;
  const fromSession = fallbackSessionLabelFromName(sessionName, null, null);
  return fromSession || 'General';
}

export function needsSessionOriginResolution(row: SessionOriginInput): boolean {
  const sid = cleanText(row.serverId);
  const sess = cleanText(row.sessionName);
  if (sid && !cleanText(row.serverName)) return true;
  if (!sid || !sess) return false;
  const label = cleanText(row.sessionLabel);
  if (!label || isRawInternalSessionName(label)) return true;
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
      ?? (sess && !isRawSubSessionName(sess) ? cleanReadableProject(sess, null) : null);
  }

  const inputLabel = cleanText(input.sessionLabel);
  let sessionLabel: string | null = null;
  if (inputLabel && !isRawInternalSessionName(inputLabel)) {
    sessionLabel = inputLabel;
  } else if (subRow) {
    const subLabel = cleanText(subRow.label);
    if (subLabel && !isRawInternalSessionName(subLabel)) {
      sessionLabel = subLabel;
    } else {
      const subType = cleanText(subRow.type);
      const parentLabel = (() => {
        const pLabel = cleanText(parentSessionRow?.label);
        if (pLabel && !isRawInternalSessionName(pLabel)) return pLabel;
        const pProj = cleanReadableProject(parentSessionRow?.project_name, parentSessionRow?.project_dir);
        if (pProj) return pProj;
        return fallbackSessionLabelFromName(parentSessionName, parentSessionRow?.project_dir, parentSessionRow?.project_name);
      })();
      if (parentLabel) {
        sessionLabel = subType ? `${parentLabel} · ${subType}` : parentLabel;
      } else {
        sessionLabel = fallbackSessionLabelFromName(sess, projectDir, projectName) ?? subType ?? 'Sub-session';
      }
    }
  } else if (directSessionRow) {
    const sLabel = cleanText(directSessionRow.label);
    if (sLabel && !isRawInternalSessionName(sLabel)) {
      sessionLabel = sLabel;
    } else {
      sessionLabel = fallbackSessionLabelFromName(sess, projectDir, projectName);
    }
  } else {
    sessionLabel = fallbackSessionLabelFromName(sess, projectDir, projectName);
  }

  return { serverName, sessionLabel, projectName, projectDir };
}

/**
 * Batch-resolve human-readable server/session/project origins using `ANY(...)` queries
 * with zero N+1 round-trips and zero SQL queries when rows already have clean origins.
 */
export async function resolveSessionOriginsBatch(
  tx: Database,
  inputs: readonly SessionOriginInput[],
): Promise<ResolvedSessionOrigin[]> {
  if (inputs.length === 0) return [];

  const serverIdsNeedingName = new Set<string>();
  const regularServerIds = new Set<string>();
  const regularSessionNames = new Set<string>();
  const subServerIds = new Set<string>();
  const subIds = new Set<string>();

  for (const row of inputs) {
    if (!needsSessionOriginResolution(row)) continue;
    const sid = cleanText(row.serverId);
    const sess = cleanText(row.sessionName);
    if (sid && !cleanText(row.serverName)) {
      serverIdsNeedingName.add(sid);
    }
    if (sid && sess && (!cleanText(row.sessionLabel) || isRawInternalSessionName(row.sessionLabel) || isRawInternalSessionName(row.projectName))) {
      if (isRawSubSessionName(sess)) {
        const subId = sess.slice(RAW_SUB_SESSION_PREFIX.length).trim();
        if (subId) {
          subServerIds.add(sid);
          subIds.add(subId);
        }
      } else {
        regularServerIds.add(sid);
        regularSessionNames.add(sess);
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

  if (subIds.size > 0 && subServerIds.size > 0) {
    const rows = await tx.query<SubSessionLookupRow>(
      `SELECT server_id, id, label, type, cwd, parent_session
         FROM sub_sessions
        WHERE server_id = ANY($1::text[])
          AND id = ANY($2::text[])`,
      [[...subServerIds], [...subIds]],
    );
    for (const r of rows) {
      subSessionMap.set(tupleKey(r.server_id, r.id), r);
      const parent = cleanText(r.parent_session);
      if (parent && !isRawSubSessionName(parent)) {
        regularServerIds.add(r.server_id);
        regularSessionNames.add(parent);
      }
    }
  }

  if (regularSessionNames.size > 0 && regularServerIds.size > 0) {
    const rows = await tx.query<SessionLookupRow>(
      `SELECT server_id, name, label, project_name, project_dir
         FROM sessions
        WHERE server_id = ANY($1::text[])
          AND name = ANY($2::text[])`,
      [[...regularServerIds], [...regularSessionNames]],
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
