/**
 * Standalone database migration operations CLI.
 *
 * Usage:
 *   migrate status [--json]
 *   migrate plan [--json]
 *   migrate up [--json] [--applied-by=<actor>]
 *   migrate verify [--json]
 *   migrate mark-resolved <name> [--json] [--applied-by=<actor>]
 *   migrate target-group-rollout <status|enable|disable> [--revoke-grouped-tickets] [--if-uninitialized] [--json]
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase } from './client.js';
import {
  getControlledNodeTargetGroupRolloutStatus,
  setControlledNodeTargetGroupRolloutState,
} from './queries.js';
import {
  dedupeMigrationDirs,
  inspectMigrations,
  markMigrationResolved,
  runMigrationsDetailed,
  verifyMigrationsUpToDate,
  type RunMigrationsOptions,
} from './migrate.js';
import { loadEnterpriseServerPlugin } from '../enterprise-host.js';

interface ParsedCliArgs {
  command: string | null;
  positional: string[];
  json: boolean;
  publicDir?: string;
  extraDirs: string[];
  requireEnterpriseMigrations?: boolean;
  appliedBy?: string;
  revokeGroupedTickets?: boolean;
  ifUninitialized?: boolean;
}

export function parseMigrateCliArgs(argv: string[]): ParsedCliArgs {
  const positional: string[] = [];
  let command: string | null = null;
  let json = false;
  let publicDir: string | undefined;
  const extraDirs: string[] = [];
  let requireEnterpriseMigrations: boolean | undefined;
  let appliedBy: string | undefined;
  let revokeGroupedTickets: boolean | undefined;
  let ifUninitialized: boolean | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--require-enterprise') {
      requireEnterpriseMigrations = true;
    } else if (arg === '--revoke-grouped-tickets') {
      revokeGroupedTickets = true;
    } else if (arg === '--if-uninitialized') {
      ifUninitialized = true;
    } else if (arg.startsWith('--public-dir=')) {
      publicDir = arg.slice('--public-dir='.length);
    } else if (arg.startsWith('--enterprise-dir=')) {
      const dir = arg.slice('--enterprise-dir='.length).trim();
      if (dir) extraDirs.push(dir);
    } else if (arg.startsWith('--applied-by=')) {
      appliedBy = arg.slice('--applied-by='.length);
    } else if (!arg.startsWith('-')) {
      if (command === null) command = arg;
      else positional.push(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    command,
    positional,
    json,
    publicDir,
    extraDirs,
    requireEnterpriseMigrations,
    appliedBy,
    ...(revokeGroupedTickets ? { revokeGroupedTickets } : {}),
    ...(ifUninitialized ? { ifUninitialized } : {}),
  };
}

function writeOutput(json: boolean, payload: unknown, lines: string[]): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    for (const line of lines) {
      process.stdout.write(`${line}\n`);
    }
  }
}

export function buildCliMigrationOptions(
  parsed: ParsedCliArgs,
  env: NodeJS.ProcessEnv,
  enterprisePlugin: Awaited<ReturnType<typeof loadEnterpriseServerPlugin>>,
): RunMigrationsOptions {
  const extraDirs = dedupeMigrationDirs([
    ...parsed.extraDirs,
    env.IMCODES_ENTERPRISE_MIGRATIONS_DIR,
    enterprisePlugin?.migrationsDir,
  ]);
  const requireEnterpriseMigrations = parsed.requireEnterpriseMigrations ?? Boolean(
    enterprisePlugin || (env.IMCODES_ENTERPRISE_SERVER_ENTRY && env.IMCODES_ENTERPRISE_SERVER_ENTRY.trim().length > 0),
  );

  return {
    ...(parsed.publicDir ? { publicDir: parsed.publicDir } : {}),
    ...(extraDirs.length > 0 ? { extraDirs } : {}),
    ...(requireEnterpriseMigrations ? { requireEnterpriseMigrations: true } : {}),
    ...(parsed.appliedBy ? { appliedBy: parsed.appliedBy } : {}),
    ...(parsed.json ? { quiet: true } : {}),
  };
}

export async function runMigrateCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const parsed = parseMigrateCliArgs(argv);
  const command = parsed.command;
  if (!command || !['status', 'plan', 'up', 'verify', 'mark-resolved', 'target-group-rollout'].includes(command)) {
    process.stderr.write(
      'Usage: migrate <status|plan|up|verify|mark-resolved <name>|target-group-rollout <status|enable|disable>> [--revoke-grouped-tickets] [--if-uninitialized] [--json] [--public-dir=...] [--enterprise-dir=...] [--require-enterprise] [--applied-by=...]\n',
    );
    return 1;
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    process.stderr.write('[migrate-cli] DATABASE_URL environment variable is required\n');
    return 1;
  }

  const enterprisePlugin = await loadEnterpriseServerPlugin(env.IMCODES_ENTERPRISE_SERVER_ENTRY);
  const options = buildCliMigrationOptions(parsed, env, enterprisePlugin);

  const db = createDatabase(databaseUrl);
  try {
    if (command === 'status') {
      const report = await inspectMigrations(db, options);
      writeOutput(parsed.json, report, [
        `tableExists=${report.tableExists} applied=${report.applied.length} pending=${report.pending.length} dirty=${report.dirty.length} drifted=${report.drifted.length}`,
        ...report.dirty.map((d) => `DIRTY: ${d.name} status=${d.status} error=${d.errorMessage ?? ''}`),
        ...report.drifted.map((d) => `DRIFTED: ${d.name} db=${d.dbChecksum} disk=${d.checksum}`),
        ...report.pending.map((p) => `PENDING: ${p.name}`),
      ]);
      return 0;
    }

    if (command === 'plan') {
      const report = await inspectMigrations(db, options);
      const plan = report.pending.map((p) => ({
        name: p.name,
        source: p.source,
        noTransaction: p.directives.noTransaction,
        lockTimeoutMs: p.directives.lockTimeoutMs,
        statementTimeoutMs: p.directives.statementTimeoutMs,
      }));
      writeOutput(parsed.json, {
        pending: plan,
        dirty: report.dirty.map((d) => ({ name: d.name, status: d.status, errorMessage: d.errorMessage })),
        drifted: report.drifted.map((d) => ({ name: d.name, dbChecksum: d.dbChecksum, diskChecksum: d.checksum })),
      }, [
        `Planned pending migrations: ${plan.length}`,
        ...plan.map((p) => `  - ${p.name} [${p.source}] tx=${!p.noTransaction} lock_timeout=${p.lockTimeoutMs}ms statement_timeout=${p.statementTimeoutMs}ms`),
      ]);
      return 0;
    }

    if (command === 'up') {
      const result = await runMigrationsDetailed(db, options);
      writeOutput(parsed.json, result, [
        `Applied ${result.applied.length} migration(s), backfilled ${result.backfilledChecksums.length} checksum(s)`,
        ...result.applied.map((name) => `  + ${name}`),
      ]);
      return 0;
    }

    if (command === 'verify') {
      const result = await verifyMigrationsUpToDate(db, options);
      writeOutput(parsed.json, { ok: true, ...result }, [
        `OK: ${result.appliedCount} migration(s) applied, 0 pending, 0 dirty, 0 drifted`,
      ]);
      return 0;
    }

    if (command === 'target-group-rollout') {
      const action = parsed.positional[0];
      if (!action || !['status', 'enable', 'disable'].includes(action)) {
        process.stderr.write(
          'Usage: migrate target-group-rollout <status|enable|disable> [--revoke-grouped-tickets] [--if-uninitialized] [--json]\n',
        );
        return 1;
      }
      if (parsed.ifUninitialized && action !== 'enable') {
        process.stderr.write('--if-uninitialized is only supported with target-group-rollout enable\n');
        return 1;
      }
      if (action === 'status') {
        const status = await getControlledNodeTargetGroupRolloutStatus(db, env);
        writeOutput(parsed.json, status, [
          `targetGroupRedeemReady=${status.targetGroupRedeemReady} effectiveReady=${status.effectiveReady} activeGroupedTickets=${status.activeGroupedTickets} updatedAt=${status.updatedAt}`,
        ]);
        return 0;
      }
      const ready = action === 'enable';
      const result = await setControlledNodeTargetGroupRolloutState(db, {
        ready,
        revokeGroupedTickets: !ready && parsed.revokeGroupedTickets === true,
        ...(ready && parsed.ifUninitialized ? { ifUninitialized: true } : {}),
        env,
      });
      writeOutput(parsed.json, { ok: true, ...result }, [
        `targetGroupRedeemReady=${result.targetGroupRedeemReady} effectiveReady=${result.effectiveReady} revokedGroupedTickets=${result.revokedGroupedTickets} activeGroupedTickets=${result.activeGroupedTickets} updatedAt=${result.updatedAt}`,
      ]);
      return 0;
    }

    // mark-resolved <name>
    const targetName = parsed.positional[0];
    if (!targetName) {
      process.stderr.write('Usage: migrate mark-resolved <migration-filename>\n');
      return 1;
    }
    const resolved = await markMigrationResolved(db, targetName, options);
    writeOutput(parsed.json, resolved, [
      `Marked "${resolved.name}" resolved (checksum=${resolved.checksum})`,
    ]);
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (parsed.json) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`${message}\n`);
    }
    return 1;
  } finally {
    await db.close();
  }
}

const isMainModule = Boolean(
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)),
);
if (isMainModule) {
  runMigrateCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
