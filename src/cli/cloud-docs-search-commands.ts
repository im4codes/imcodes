/**
 * CLI subcommand registration for Cloud Docs semantic/hybrid search,
 * index status, reindex, and lightweight folder Wiki index generation.
 *
 * Extracted from `src/cli/cloud-docs.ts` to keep that host file slim.
 */

import type { Command } from 'commander';
import {
  CLOUD_DOC_BACKFILL_MAX_LIMIT,
  CLOUD_DOC_ROOT_FOLDER_KEY,
  CLOUD_DOC_SEARCH_MAX_CHUNKS_PER_DOC,
  CLOUD_DOC_SEARCH_MAX_LIMIT,
  CLOUD_DOC_SEARCH_MODE_VALUES,
  CLOUD_DOC_WIKI_ACTIONS,
  type CloudDocSearchMode,
} from '../../shared/cloud-doc-search.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import {
  cloudDocIndexStatusClient,
  cloudDocReindexClient,
  cloudDocSearchClient,
  cloudDocWikiIndexClient,
  type CloudDocsClientResult,
  type CloudDocsHttpCredentials,
} from '../daemon/cloud-docs-mcp-client.js';

export interface CloudDocSearchCommandsDeps {
  program: Command;
  addAuthAndFormatOptions: (cmd: Command, includeDescriptions?: boolean) => Command;
  configureCmd: (cmd: Command) => Command;
  extractCommonFlags: (cmd: Command) => { json?: boolean };
  acquireCreds: (cmd: Command) => Promise<{ creds: CloudDocsHttpCredentials; flags: { json?: boolean } } | null>;
  finishClientResult: <T extends object>(
    res: CloudDocsClientResult<T>,
    json: boolean | undefined,
    onOk: (okRes: { status: 'ok' } & T) => void | Promise<void>,
  ) => Promise<void> | void;
  fail: (reason: MCPErrorReason, message: string, opts?: { json?: boolean; code?: string; exit?: number }) => void;
  succeed: (payload: unknown, text: string, json?: boolean) => void;
  parsePositiveInt: (raw: unknown, label: string, max?: number) => { ok: true; value: number } | { ok: false; message: string };
  isCloudDocRecordId: (value: string | null | undefined) => boolean;
}

export function registerCloudDocSearchCommands(deps: CloudDocSearchCommandsDeps): void {
  const {
    program,
    addAuthAndFormatOptions,
    configureCmd,
    extractCommonFlags,
    acquireCreds,
    finishClientResult,
    fail,
    succeed,
    parsePositiveInt,
    isCloudDocRecordId,
  } = deps;

  // search
  const searchCmd = addAuthAndFormatOptions(
    configureCmd(
      program
        .command('search <query>')
        .description('Semantic + CJK-friendly lexical hybrid search across accessible Cloud Docs body chunks'),
    ),
  );
  searchCmd
    .option('--folder <folderId>', 'Restrict search to a folder subtree (or "root")')
    .option('--folder-id <folderId>', 'Alias for --folder')
    .option('--mode <mode>', `Search mode: ${CLOUD_DOC_SEARCH_MODE_VALUES.join(' | ')}`)
    .option('--limit <n>', `Maximum hits to return (1..${CLOUD_DOC_SEARCH_MAX_LIMIT})`)
    .option('--max-chunks-per-doc <n>', `Maximum chunk hits per doc (1..${CLOUD_DOC_SEARCH_MAX_CHUNKS_PER_DOC})`)
    .action(async (
      query: string,
      opts: { folder?: string; folderId?: string; mode?: string; limit?: string; maxChunksPerDoc?: string },
      cmd: Command,
    ) => {
      const flags = extractCommonFlags(cmd);
      const trimmed = query.trim();
      if (!trimmed) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Search query must not be empty', { json: flags.json });
      }
      if (opts.folder && opts.folderId && opts.folder !== opts.folderId) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Pass either --folder or --folder-id, not conflicting values', { json: flags.json });
      }
      let mode: CloudDocSearchMode | undefined;
      if (opts.mode !== undefined) {
        const normalized = opts.mode.trim().toLowerCase();
        if (!(CLOUD_DOC_SEARCH_MODE_VALUES as readonly string[]).includes(normalized)) {
          return fail(
            MCP_ERROR_REASONS.VALIDATION_FAILED,
            `--mode must be one of ${CLOUD_DOC_SEARCH_MODE_VALUES.join(', ')}`,
            { json: flags.json },
          );
        }
        mode = normalized as CloudDocSearchMode;
      }
      let limit: number | undefined;
      if (opts.limit !== undefined) {
        const parsed = parsePositiveInt(opts.limit, '--limit', CLOUD_DOC_SEARCH_MAX_LIMIT);
        if (!parsed.ok) return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, parsed.message, { json: flags.json });
        limit = parsed.value;
      }
      let maxChunksPerDoc: number | undefined;
      if (opts.maxChunksPerDoc !== undefined) {
        const parsed = parsePositiveInt(opts.maxChunksPerDoc, '--max-chunks-per-doc', CLOUD_DOC_SEARCH_MAX_CHUNKS_PER_DOC);
        if (!parsed.ok) return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, parsed.message, { json: flags.json });
        maxChunksPerDoc = parsed.value;
      }

      const folderId = opts.folder ?? opts.folderId;
      const ctx = await acquireCreds(cmd);
      if (!ctx) return;
      const res = await cloudDocSearchClient(ctx.creds, {
        query: trimmed,
        ...(folderId !== undefined ? { folderId } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(maxChunksPerDoc !== undefined ? { maxChunksPerDoc } : {}),
      });
      await finishClientResult(res, ctx.flags.json, (ok) => {
        const lines: string[] = [
          `Cloud Docs Search "${ok.query}" (${ok.hits.length} hits, mode=${ok.effectiveMode}, docs=${ok.totalAccessibleDocs}, embedding=${ok.embeddingAvailable ? 'on' : 'offline'})`,
        ];
        if (ok.hits.length === 0) {
          lines.push('  No matching chunks found.');
        } else {
          for (const h of ok.hits) {
            const loc = [h.headingPath, h.locationLabel].filter(Boolean).join(' · ');
            lines.push(`  - ${h.citation}${loc ? ` [${loc}]` : ''} (score=${h.score})`);
            if (h.excerpt) {
              lines.push(`    ${h.excerpt}`);
            }
          }
        }
        succeed(ok, lines.join('\n'), ctx.flags.json);
      });
    });

  // index-status
  const statusCmd = addAuthAndFormatOptions(
    configureCmd(
      program
        .command('index-status')
        .description('Show vector/lexical indexing coverage across accessible Cloud Docs'),
    ),
  );
  statusCmd
    .option('--folder <folderId>', 'Restrict status counts to a folder subtree (or "root")')
    .option('--folder-id <folderId>', 'Alias for --folder')
    .action(async (opts: { folder?: string; folderId?: string }, cmd: Command) => {
      const flags = extractCommonFlags(cmd);
      if (opts.folder && opts.folderId && opts.folder !== opts.folderId) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Pass either --folder or --folder-id, not conflicting values', { json: flags.json });
      }
      const folderId = opts.folder ?? opts.folderId;
      const ctx = await acquireCreds(cmd);
      if (!ctx) return;
      const res = await cloudDocIndexStatusClient(ctx.creds, folderId ? { folderId } : undefined);
      await finishClientResult(res, ctx.flags.json, (ok) => {
        const c = ok.counts;
        const text = [
          `Cloud Docs Index Status (docs=${ok.totalDocs}, chunks=${ok.totalChunks}, embedding=${ok.embeddingAvailable ? 'on' : 'offline'}, visibility=${ok.visibility})`,
          `  indexed=${c.indexed} lexical_only=${c.lexical_only} pending=${c.pending} unsupported=${c.unsupported} empty=${c.empty} failed=${c.failed}`,
        ].join('\n');
        succeed(ok, text, ctx.flags.json);
      });
    });

  // reindex
  const reindexCmd = addAuthAndFormatOptions(
    configureCmd(
      program
        .command('reindex [docId]')
        .description('Rebuild chunk & vector index for a document or folder (--folder <id|root>)'),
    ),
  );
  reindexCmd
    .option('--folder <folderId>', 'Reindex writable docs under a folder subtree (or "root")')
    .option('--folder-id <folderId>', 'Alias for --folder')
    .option('--force', 'Reindex even if content SHA-256 is already indexed')
    .option('--limit <n>', `Max docs to reindex for --folder (1..${CLOUD_DOC_BACKFILL_MAX_LIMIT})`)
    .action(async (
      docId: string | undefined,
      opts: { folder?: string; folderId?: string; force?: boolean; limit?: string },
      cmd: Command,
    ) => {
      const flags = extractCommonFlags(cmd);
      if (opts.folder && opts.folderId && opts.folder !== opts.folderId) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Pass either --folder or --folder-id, not conflicting values', { json: flags.json });
      }
      const folderId = opts.folder ?? opts.folderId;
      if (docId && folderId) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Pass either <docId> or --folder, not both', { json: flags.json });
      }
      if (!docId && !folderId) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Provide <docId> or --folder <folderId|root>', { json: flags.json });
      }
      if (docId && !isCloudDocRecordId(docId)) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Invalid Cloud Doc ID', { json: flags.json });
      }
      let limit: number | undefined;
      if (opts.limit !== undefined) {
        const parsed = parsePositiveInt(opts.limit, '--limit', CLOUD_DOC_BACKFILL_MAX_LIMIT);
        if (!parsed.ok) return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, parsed.message, { json: flags.json });
        limit = parsed.value;
      }

      const ctx = await acquireCreds(cmd);
      if (!ctx) return;
      const res = await cloudDocReindexClient(ctx.creds, {
        ...(docId ? { docId } : { folderId }),
        ...(opts.force ? { force: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      await finishClientResult(res, ctx.flags.json, (ok) => {
        const text = `Reindexed ${ok.results.length} doc(s): indexed=${ok.indexed} lexicalOnly=${ok.lexicalOnly} skipped=${ok.skipped} failed=${ok.failed}`;
        succeed(ok, text, ctx.flags.json);
      });
    });

  // wiki-index
  const wikiCmd = addAuthAndFormatOptions(
    configureCmd(
      program
        .command('wiki-index [folderId]')
        .description('Generate or refresh a lightweight Markdown Wiki index doc for a folder (default: root)'),
    ),
  );
  wikiCmd
    .option('--name <fileName>', 'Custom Markdown filename for the generated Wiki index doc')
    .action(async (folderId: string | undefined, opts: { name?: string }, cmd: Command) => {
      const ctx = await acquireCreds(cmd);
      if (!ctx) return;
      const targetFolder = folderId?.trim() || CLOUD_DOC_ROOT_FOLDER_KEY;
      const res = await cloudDocWikiIndexClient(ctx.creds, {
        folderId: targetFolder,
        ...(opts.name ? { name: opts.name } : {}),
      });
      await finishClientResult(res, ctx.flags.json, (ok) => {
        const text = `${ok.action === CLOUD_DOC_WIKI_ACTIONS.CREATED ? 'Created' : 'Updated'} Wiki index ${ok.citation} (folder=${ok.folderName}, docs=${ok.docCount}, subfolders=${ok.folderCount})`;
        succeed(ok, text, ctx.flags.json);
      });
    });
}
