import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOUD_DOC_ERROR_CODES,
  CLOUD_DOC_INSPECT_MAX_OUTPUT_BYTES,
  CLOUD_DOCS_MAX_UPLOAD_BYTES,
  type CloudDocInspectRequest,
  type CloudDocInspectResponse,
  type CloudDocOpItem,
  type CloudDocOoxmlFormat,
} from '../../../shared/cloud-docs.js';
import { serializeOpsForOfficeCliBatch } from './cloud-doc-ops-schema.js';
import { CloudDocContentError, extractZipEntries } from './cloud-doc-content.js';

export const OFFICECLI_MAX_CONCURRENT_PROCS = 4;
export const OFFICECLI_MAX_QUEUE = 16;
export const OFFICECLI_QUEUE_WAIT_MS = 10_000;
export const OFFICECLI_WALL_TIMEOUT_MS = 30_000;
export const OFFICECLI_RSS_THRESHOLD_BYTES = 512 * 1024 * 1024;
export const OFFICECLI_RSS_SAMPLE_INTERVAL_MS = 50;
export const OFFICECLI_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const PRLIMIT_PATH = '/usr/bin/prlimit';
export const DEFAULT_OFFICECLI_BIN = '/usr/local/bin/officecli';

export class OfficeCliError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: 400 | 413 | 422 | 502 | 503 | 504 = 422,
  ) {
    super(message);
    this.name = 'OfficeCliError';
  }
}

interface QueueWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class OfficeCliSemaphore {
  private active = 0;
  private readonly waiters: QueueWaiter[] = [];

  constructor(
    private readonly maxConcurrent = OFFICECLI_MAX_CONCURRENT_PROCS,
    private readonly maxQueue = OFFICECLI_MAX_QUEUE,
    private readonly waitTimeoutMs = OFFICECLI_QUEUE_WAIT_MS,
  ) {}

  get stats(): { active: number; queued: number } {
    return { active: this.active, queued: this.waiters.length };
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return this.createReleaseFn();
    }
    if (this.waiters.length >= this.maxQueue) {
      throw new OfficeCliError(
        CLOUD_DOC_ERROR_CODES.OFFICECLI_BUSY,
        'OfficeCLI worker queue is saturated; retry shortly',
        503,
      );
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueueWaiter = {
        resolve: () => {
          this.active += 1;
          resolve(this.createReleaseFn());
        },
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(
            new OfficeCliError(
              CLOUD_DOC_ERROR_CODES.OFFICECLI_BUSY,
              'Timed out waiting for an OfficeCLI execution slot',
              503,
            ),
          );
        }, this.waitTimeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  private createReleaseFn(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.waiters.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve();
      }
    };
  }
}

export const defaultOfficeCliSemaphore = new OfficeCliSemaphore();

export function resolveOfficeCliBinary(overrideBin?: string): string {
  const configured = overrideBin?.trim() || process.env.OFFICECLI_BIN?.trim();
  return configured || DEFAULT_OFFICECLI_BIN;
}

function buildStrippedEnv(workDir: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: workDir,
    OFFICECLI_NO_AUTO_RESIDENT: '1',
    DOTNET_EnableDiagnostics: '0',
    LC_ALL: 'C.UTF-8',
  };
}

function wrapCommandWithPrlimit(
  binary: string,
  args: string[],
  usePrlimit: boolean,
): { cmd: string; argv: string[] } {
  if (usePrlimit && existsSync(PRLIMIT_PATH)) {
    return {
      cmd: PRLIMIT_PATH,
      argv: ['--fsize=67108864', '--nofile=128', '--cpu=30', '--', binary, ...args],
    };
  }
  return { cmd: binary, argv: args };
}

async function sampleProcStatmRssBytes(pid: number): Promise<number | null> {
  try {
    const raw = await readFile(`/proc/${pid}/statm`, 'utf8');
    const parts = raw.trim().split(/\s+/);
    const residentPages = Number(parts[1]);
    if (!Number.isFinite(residentPages) || residentPages < 0) return null;
    return residentPages * 4096;
  } catch {
    return null;
  }
}

export interface OfficeCliExecOptions {
  binaryPath?: string;
  semaphore?: OfficeCliSemaphore;
  wallTimeoutMs?: number;
  rssLimitBytes?: number;
  maxOutputBytes?: number;
  usePrlimit?: boolean;
  /** Internal test hook: counts actual OS process spawns. */
  onSpawn?: (cmd: string, argv: string[]) => void;
}

interface SubprocessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

async function execSandboxedProcess(
  binary: string,
  args: string[],
  workDir: string,
  stdinText: string | undefined,
  opts: OfficeCliExecOptions,
): Promise<SubprocessResult> {
  const { cmd, argv } = wrapCommandWithPrlimit(binary, args, opts.usePrlimit ?? true);
  opts.onSpawn?.(cmd, argv);

  const wallTimeoutMs = opts.wallTimeoutMs ?? OFFICECLI_WALL_TIMEOUT_MS;
  const rssLimitBytes = opts.rssLimitBytes ?? OFFICECLI_RSS_THRESHOLD_BYTES;
  const maxOutputBytes = opts.maxOutputBytes ?? OFFICECLI_MAX_OUTPUT_BYTES;

  return new Promise<SubprocessResult>((resolve, reject) => {
    let settled = false;
    let totalOutputBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const child = spawn(cmd, argv, {
      cwd: workDir,
      shell: false,
      detached: true,
      env: buildStrippedEnv(workDir),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const killProcessGroup = () => {
      if (typeof child.pid === 'number') {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // Fall back to direct child kill
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited process
      }
    };

    const fail = (err: OfficeCliError) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      clearInterval(rssTimer);
      killProcessGroup();
      reject(err);
    };

    const wallTimer = setTimeout(() => {
      fail(new OfficeCliError(CLOUD_DOC_ERROR_CODES.OFFICECLI_TIMEOUT, 'OfficeCLI execution timed out', 504));
    }, wallTimeoutMs);

    const rssTimer = setInterval(() => {
      if (settled || typeof child.pid !== 'number') return;
      void sampleProcStatmRssBytes(child.pid).then((rss) => {
        if (rss !== null && rss > rssLimitBytes) {
          fail(new OfficeCliError(CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED, 'OfficeCLI exceeded memory watchdog limit', 502));
        }
      });
    }, OFFICECLI_RSS_SAMPLE_INTERVAL_MS);
    rssTimer.unref?.();

    const onChunk = (target: Buffer[], chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalOutputBytes += buf.byteLength;
      if (totalOutputBytes > maxOutputBytes) {
        fail(new OfficeCliError(CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED, 'OfficeCLI output exceeded 4 MiB cap', 502));
        return;
      }
      target.push(buf);
    };

    child.stdout?.on('data', (chunk) => onChunk(stdoutChunks, chunk));
    child.stderr?.on('data', (chunk) => onChunk(stderrChunks, chunk));

    child.on('error', (err) => {
      fail(new OfficeCliError(CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED, err.message || 'Failed to spawn OfficeCLI', 502));
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      clearInterval(rssTimer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });

    if (child.stdin) {
      child.stdin.on('error', (err) => {
        const code = (err as { code?: unknown } | null | undefined)?.code;
        if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') return;
        fail(new OfficeCliError(CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED, err.message || 'Failed to write OfficeCLI stdin', 502));
      });
      if (stdinText !== undefined) {
        child.stdin.write(stdinText, 'utf8');
      }
      child.stdin.end();
    }
  });
}

async function assertBoundedArchive(bytes: Buffer): Promise<void> {
  if (!Buffer.isBuffer(bytes) || bytes.length > CLOUD_DOCS_MAX_UPLOAD_BYTES) {
    throw new OfficeCliError(
      CLOUD_DOC_ERROR_CODES.CONTENT_TOO_LARGE,
      'Document archive exceeds maximum size',
      413,
    );
  }
  try {
    await extractZipEntries(bytes);
  } catch (err) {
    if (err instanceof CloudDocContentError) {
      throw new OfficeCliError(err.code, err.message, err.statusCode === 413 ? 413 : 422);
    }
    throw new OfficeCliError(CLOUD_DOC_ERROR_CODES.INVALID_ARCHIVE, 'Invalid OOXML archive', 422);
  }
}

function tryParseJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const OFFICECLI_ERROR_DETAIL_MAX_BYTES = 4096;

function boundErrorDetail(raw: string, maxBytes = OFFICECLI_ERROR_DETAIL_MAX_BYTES): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const bounded = boundInspectText(trimmed, Math.max(16, maxBytes - 3));
  return bounded.truncated ? `${bounded.text}...` : bounded.text;
}

function fitJsonStringToEncodedByteBudget(rawText: string, maxEncodedBytes: number): string {
  if (maxEncodedBytes < 2) return '';
  if (Buffer.byteLength(JSON.stringify(rawText), 'utf8') <= maxEncodedBytes) {
    return rawText;
  }
  const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
  let lo = 0;
  let hi = rawText.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    let cand = mid;
    if (cand > 0 && cand < rawText.length && isHighSurrogate(rawText.charCodeAt(cand - 1))) {
      if (cand - 1 > lo) {
        cand -= 1;
      } else {
        cand = Math.min(rawText.length, lo + 2);
        const pairBytes = Buffer.byteLength(JSON.stringify(rawText.slice(0, cand)), 'utf8');
        if (pairBytes <= maxEncodedBytes) {
          lo = cand;
        } else {
          hi = lo;
        }
        continue;
      }
    }
    const byteLen = Buffer.byteLength(JSON.stringify(rawText.slice(0, cand)), 'utf8');
    if (byteLen <= maxEncodedBytes) {
      lo = cand;
    } else {
      hi = cand - 1;
    }
  }
  return rawText.slice(0, lo);
}

/**
 * Serialize a CloudDocInspectResponse within the strict 512 KiB HTTP UTF-8 JSON budget,
 * keeping small structured results intact and truncating over-budget outputs cleanly.
 */
export function serializeInspectHttpJsonResponse(
  envelope: Omit<CloudDocInspectResponse, 'data' | 'truncated'>,
  result: { data: unknown; truncated: boolean },
  maxBytes = CLOUD_DOC_INSPECT_MAX_OUTPUT_BYTES,
): { jsonBody: string; truncated: boolean } {
  const initialBody = JSON.stringify({
    ...envelope,
    data: result.data,
    truncated: result.truncated,
  });
  if (Buffer.byteLength(initialBody, 'utf8') <= maxBytes) {
    return { jsonBody: initialBody, truncated: result.truncated };
  }

  const rawText = typeof result.data === 'string'
    ? result.data
    : JSON.stringify(result.data ?? '');
  const emptyShellJson = JSON.stringify({
    ...envelope,
    data: '',
    truncated: true,
  });
  const emptyShellBytes = Buffer.byteLength(emptyShellJson, 'utf8');
  const maxEncodedDataBytes = Math.max(2, maxBytes - (emptyShellBytes - 2));
  const boundedString = fitJsonStringToEncodedByteBudget(rawText, maxEncodedDataBytes);
  const finalBody = JSON.stringify({
    ...envelope,
    data: boundedString,
    truncated: true,
  });
  return { jsonBody: finalBody, truncated: true };
}

export function serializeBoundedErrorJsonResponse(
  error: string,
  message?: string,
  maxBytes = CLOUD_DOC_INSPECT_MAX_OUTPUT_BYTES,
): string {
  if (!message) {
    return JSON.stringify({ error });
  }
  const initial = JSON.stringify({ error, message });
  if (Buffer.byteLength(initial, 'utf8') <= maxBytes) {
    return initial;
  }
  const shellJson = JSON.stringify({ error, message: '' });
  const maxMsgBytes = Math.max(2, maxBytes - (Buffer.byteLength(shellJson, 'utf8') - 2));
  return JSON.stringify({
    error,
    message: fitJsonStringToEncodedByteBudget(message, maxMsgBytes),
  });
}

function boundInspectText(raw: string, maxBytes = CLOUD_DOC_INSPECT_MAX_OUTPUT_BYTES): { text: string; truncated: boolean } {
  const buf = Buffer.from(raw, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text: raw, truncated: false };
  }
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) and any incomplete leading byte.
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end).toString('utf8');
  return { text: sliced, truncated: true };
}

function serializeBoundedInspectResult(rawStdout: string, expectJson: boolean): { data: unknown; truncated: boolean } {
  if (!expectJson) {
    const bounded = boundInspectText(rawStdout);
    return { data: bounded.text, truncated: bounded.truncated };
  }
  const parsed = tryParseJson(rawStdout);
  const payload = parsed ? (parsed.data ?? parsed) : null;
  if (payload !== null) {
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, 'utf8') <= CLOUD_DOC_INSPECT_MAX_OUTPUT_BYTES) {
      return { data: payload, truncated: false };
    }
    const bounded = boundInspectText(serialized);
    return { data: bounded.text, truncated: true };
  }
  const bounded = boundInspectText(rawStdout);
  return { data: bounded.text, truncated: bounded.truncated };
}

function buildInspectArgv(tmpDoc: string, format: CloudDocOoxmlFormat, req: CloudDocInspectRequest): { argv: string[]; expectJson: boolean } {
  switch (req.mode) {
    case 'summary':
      return format === 'xlsx'
        ? { argv: ['view', tmpDoc, 'text'], expectJson: false }
        : { argv: ['query', tmpDoc, '*', '--compact'], expectJson: false };
    case 'get':
      return {
        argv: ['get', tmpDoc, req.path ?? '/', '--depth', String(req.depth ?? 2), '--json'],
        expectJson: true,
      };
    case 'query': {
      const compact = req.compact !== false;
      const argv = ['query', tmpDoc, req.selector];
      if (compact) {
        argv.push('--compact');
        if (req.fields && req.fields.length > 0) {
          argv.push('--fields', req.fields.join(','));
        }
      } else {
        argv.push('--json');
      }
      if (req.find !== undefined) {
        argv.push('--find', req.find);
      }
      return { argv, expectJson: !compact };
    }
    case 'view_text':
      return {
        argv: ['view', tmpDoc, 'text', ...(req.range && format === 'xlsx' ? ['--range', req.range] : [])],
        expectJson: false,
      };
    case 'validate':
      return {
        argv: ['validate', tmpDoc, '--json'],
        expectJson: true,
      };
  }
}

/**
 * Inspect an OOXML document through the strict slot-first -> pre-spawn extractZipEntries -> sandboxed OfficeCLI pipeline.
 */
export async function runOfficeCliInspect(params: {
  format: CloudDocOoxmlFormat;
  request: CloudDocInspectRequest;
  readInputBytes: () => Promise<Buffer>;
  execOptions?: OfficeCliExecOptions;
}): Promise<{ data: unknown; truncated: boolean }> {
  const opts = params.execOptions ?? {};
  const semaphore = opts.semaphore ?? defaultOfficeCliSemaphore;

  // Step 1: Acquire slot BEFORE reading or inflating bytes
  const release = await semaphore.acquire();
  let workDir: string | null = null;
  try {
    const inputBytes = await params.readInputBytes();
    // Step 2: Bounded input inflate check BEFORE subprocess spawn
    await assertBoundedArchive(inputBytes);

    workDir = await mkdtemp(join(tmpdir(), 'imcodes-oc-'), );
    // mkdtemp creates 0700 by default on POSIX; write doc strictly inside workDir
    const tmpDoc = join(workDir, `doc.${params.format}`);
    await writeFile(tmpDoc, inputBytes, { mode: 0o600 });

    const binary = resolveOfficeCliBinary(opts.binaryPath);
    const { argv, expectJson } = buildInspectArgv(tmpDoc, params.format, params.request);
    const result = await execSandboxedProcess(binary, argv, workDir, undefined, opts);

    if (params.request.mode === 'validate') {
      const parsed = tryParseJson(result.stdout);
      if (result.code === 0 || (parsed && typeof parsed.success === 'boolean')) {
        return serializeBoundedInspectResult(result.stdout, true);
      }
      throw new OfficeCliError(
        CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED,
        boundErrorDetail(result.stderr) || boundErrorDetail(result.stdout) || 'OfficeCLI validate failed',
        422,
      );
    }

    if (result.code !== 0) {
      const parsedErr = tryParseJson(result.stdout);
      const errDetail = boundErrorDetail(
        (parsedErr?.error && typeof parsedErr.error === 'object'
          ? String((parsedErr.error as { error?: unknown }).error ?? '')
          : '')
        || result.stderr.trim()
        || result.stdout.trim(),
      ) || `OfficeCLI inspect exited with code ${result.code ?? 'signal'}`;
      throw new OfficeCliError(CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED, errDetail, 422);
    }

    return serializeBoundedInspectResult(result.stdout, expectJson);
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    release();
  }
}

export interface OfficeCliBatchResult {
  outBytes: Buffer;
  opsApplied: number;
  validation: { ok: true; warnings: string[] };
}

/**
 * Edit an OOXML document via single-shot `officecli batch <tmpDoc> --stop-on-error --json` (stdin JSON, NO `--atomic`),
 * strictly ordered as: slot -> pre-spawn extractZipEntries -> batch -> post-edit extractZipEntries -> validate -> return bytes.
 */
export async function runOfficeCliOps(params: {
  format: CloudDocOoxmlFormat;
  ops: readonly CloudDocOpItem[];
  validateAfter?: true;
  readInputBytes: () => Promise<Buffer>;
  execOptions?: OfficeCliExecOptions;
}): Promise<OfficeCliBatchResult> {
  if ((params as { validateAfter?: unknown }).validateAfter === false) {
    throw new OfficeCliError(
      CLOUD_DOC_ERROR_CODES.INVALID_OP_SCHEMA,
      'validateAfter=false is not permitted; post-edit validation is mandatory',
      400,
    );
  }
  const opts = params.execOptions ?? {};
  const semaphore = opts.semaphore ?? defaultOfficeCliSemaphore;

  // Step 1: Acquire slot BEFORE reading or inflating bytes
  const release = await semaphore.acquire();
  let workDir: string | null = null;
  try {
    const inputBytes = await params.readInputBytes();
    // Step 2: Pre-spawn bounded decompression check
    await assertBoundedArchive(inputBytes);

    workDir = await mkdtemp(join(tmpdir(), 'imcodes-oc-'));
    const tmpDoc = join(workDir, `doc.${params.format}`);
    await writeFile(tmpDoc, inputBytes, { mode: 0o600 });

    const binary = resolveOfficeCliBinary(opts.binaryPath);
    const batchPayload = JSON.stringify(serializeOpsForOfficeCliBatch(params.ops));

    // Step 3: Exact batch invocation via stdin without --atomic
    const batchRes = await execSandboxedProcess(
      binary,
      ['batch', tmpDoc, '--stop-on-error', '--json'],
      workDir,
      batchPayload,
      opts,
    );

    const parsedBatch = tryParseJson(batchRes.stdout);
    const batchOk =
      batchRes.code === 0
      || (batchRes.code === 2 && parsedBatch?.success === true);
    if (!batchOk || parsedBatch?.success === false) {
      const msg = boundErrorDetail(
        (parsedBatch?.error && typeof parsedBatch.error === 'object'
          ? String((parsedBatch.error as { error?: unknown }).error ?? '')
          : '')
        || batchRes.stderr.trim()
        || batchRes.stdout.trim(),
      ) || `OfficeCLI batch failed with exit code ${batchRes.code ?? 'signal'}`;
      throw new OfficeCliError(CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED, msg, 422);
    }

    // Step 4: Output bounded decompression check BEFORE mandatory fixed-argv post-validate & publish
    const outBytes = await readFile(tmpDoc);
    await assertBoundedArchive(outBytes);

    const valRes = await execSandboxedProcess(
      binary,
      ['validate', tmpDoc, '--json'],
      workDir,
      undefined,
      opts,
    );
    const parsedVal = tryParseJson(valRes.stdout);
    const valData = parsedVal?.data && typeof parsedVal.data === 'object'
      ? (parsedVal.data as { count?: unknown; warnings?: unknown })
      : null;
    const valErrorCount = Number(valData?.count ?? 0);
    if (valRes.code !== 0 || parsedVal?.success === false || valErrorCount > 0) {
      const valMsg = boundErrorDetail(
        (parsedVal?.error && typeof parsedVal.error === 'object'
          ? String((parsedVal.error as { error?: unknown }).error ?? '')
          : '')
        || valRes.stdout.trim()
        || valRes.stderr.trim(),
      ) || 'Post-edit OOXML validation failed';
      throw new OfficeCliError(CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED, valMsg, 422);
    }
    const warnings = Array.isArray(valData?.warnings)
      ? valData.warnings.filter((w): w is string => typeof w === 'string')
      : [];

    const summary = parsedBatch?.data && typeof parsedBatch.data === 'object'
      ? ((parsedBatch.data as { summary?: { succeeded?: unknown } }).summary ?? null)
      : null;
    const opsApplied = typeof summary?.succeeded === 'number' ? summary.succeeded : params.ops.length;

    return {
      outBytes,
      opsApplied,
      validation: { ok: true, warnings },
    };
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    release();
  }
}
