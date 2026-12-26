/**
 * `imcodes send --callback <url> / --callback-doc <text-or-file>`:
 * resolves `--callback-doc` (`@path`, existing regular file, or inline UTF-8 text)
 * and dispatches through `SEND_CALLBACK_HOOK_PATH`, failing closed on missing hook,
 * unreachable daemon, older daemon (HTTP 404 without `{ ok: false }`), or error.
 */
import { readFileSync, statSync } from 'node:fs';
import {
  SEND_CALLBACK_ERRORS,
  SEND_CALLBACK_HOOK_PATH,
  SEND_CALLBACK_LIMITS,
  SEND_CALLBACK_NO_FALLBACK_NOTE,
  type SendCallbackConfig,
} from '../../shared/send-callback.js';
import { SEND_COMMAND_FAILURE_KINDS, SEND_COMMAND_HOOK_TIMEOUT_MS } from '../../shared/send-command-mode.js';
import { HookPostError, postToHookServer } from './hook-client.js';
import { printSendResult } from './send-output.js';

export interface RunSendCallbackInput {
  hookPort: number | null | undefined;
  from: () => Promise<string>;
  to: string;
  message: string;
  files?: string[];
  force?: boolean;
  callback: SendCallbackConfig;
}

export type ResolvedCallbackDoc =
  | { ok: true; doc: string }
  | { ok: false; error: string };

function readUtf8RegularDoc(filePath: string): ResolvedCallbackDoc {
  let st;
  try {
    st = statSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, error: `${SEND_CALLBACK_ERRORS.DOC_FILE_NOT_FOUND}: ${filePath}` };
    return { ok: false, error: `${SEND_CALLBACK_ERRORS.DOC_FILE_INVALID}: ${filePath}` };
  }
  if (!st.isFile()) {
    return { ok: false, error: `${SEND_CALLBACK_ERRORS.DOC_FILE_INVALID}: ${filePath}` };
  }
  if (st.size > SEND_CALLBACK_LIMITS.MAX_DOC_BYTES) {
    return { ok: false, error: SEND_CALLBACK_ERRORS.DOC_TOO_LARGE };
  }
  const buf = readFileSync(filePath);
  if (buf.includes(0)) {
    return { ok: false, error: `${SEND_CALLBACK_ERRORS.DOC_FILE_INVALID}: ${filePath}` };
  }
  const text = buf.toString('utf8');
  if (text.trim().length === 0) return { ok: false, error: SEND_CALLBACK_ERRORS.INVALID_DOC };
  if (Buffer.byteLength(text, 'utf8') > SEND_CALLBACK_LIMITS.MAX_DOC_BYTES) {
    return { ok: false, error: SEND_CALLBACK_ERRORS.DOC_TOO_LARGE };
  }
  return { ok: true, doc: text };
}

/**
 * Resolve `--callback-doc <text-or-filepath>`:
 * - Leading `@`: always treated as a file path (fails if missing/directory/binary/oversize).
 * - Otherwise: if it matches an existing path on disk (single-line, <= 4096 chars),
 *   reads it as a UTF-8 regular file (rejecting directories/binary/oversize); else
 *   treats the argument as inline callback instructions.
 */
export function resolveCallbackDocInput(raw: string): ResolvedCallbackDoc {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, error: SEND_CALLBACK_ERRORS.INVALID_DOC };
  }
  if (raw.startsWith('@')) {
    const filePath = raw.slice(1).trim();
    if (!filePath) return { ok: false, error: SEND_CALLBACK_ERRORS.DOC_FILE_NOT_FOUND };
    return readUtf8RegularDoc(filePath);
  }
  // Only probe filesystem when the value looks like a possible path.
  if (!raw.includes('\n') && !raw.includes('\r') && raw.length <= 4096) {
    let exists = false;
    try {
      statSync(raw);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      return readUtf8RegularDoc(raw);
    }
  }
  if (Buffer.byteLength(raw, 'utf8') > SEND_CALLBACK_LIMITS.MAX_DOC_BYTES) {
    return { ok: false, error: SEND_CALLBACK_ERRORS.DOC_TOO_LARGE };
  }
  return { ok: true, doc: raw };
}

export async function runSendCallback(input: RunSendCallbackInput): Promise<void> {
  if (!input.hookPort) {
    console.error(`Error: ${SEND_CALLBACK_ERRORS.NO_HOOK}`);
    process.exit(1);
  }
  let result: Record<string, unknown>;
  try {
    result = await postToHookServer(input.hookPort, SEND_CALLBACK_HOOK_PATH, {
      from: await input.from(),
      to: input.to,
      message: input.message,
      ...(input.files ? { files: input.files } : {}),
      ...(input.force ? { force: true } : {}),
      callback: input.callback,
      depth: 0,
    }, {}, { timeoutMs: SEND_COMMAND_HOOK_TIMEOUT_MS, strictStatus: true });
  } catch (err) {
    if (err instanceof HookPostError && err.statusCode === 404 && err.responseBody?.ok !== false) {
      console.error(`Error: ${SEND_CALLBACK_ERRORS.UNSUPPORTED_DAEMON}`);
      process.exit(1);
    }
    if (err instanceof HookPostError) {
      const msg = err.kind === SEND_COMMAND_FAILURE_KINDS.TIMEOUT
        ? SEND_CALLBACK_ERRORS.TIMEOUT
        : err.kind === SEND_COMMAND_FAILURE_KINDS.INVALID_RESPONSE
          ? SEND_CALLBACK_ERRORS.INVALID_RESPONSE
          : `the daemon hook server rejected the callback request (${err.message}); ${SEND_CALLBACK_NO_FALLBACK_NOTE}`;
      console.error(`Error: ${msg}`);
      process.exit(1);
    }
    console.error(`Error: ${SEND_CALLBACK_ERRORS.UNREACHABLE}`);
    process.exit(1);
  }
  printSendResult(result);
}
