import {
  WORK_REPORT_HISTORICAL_SERVER_KEY_PREFIX,
  parseHistoricalServerFilterKey,
  type WorkReportServerCount,
} from '../../../shared/work-reports.js';
import type { Database } from '../db/client.js';

export async function preserveWorkReportServerNamesTx(
  tx: Database,
  serverIds: readonly string[],
): Promise<void> {
  if (serverIds.length === 0) return;
  await tx.execute(
    `UPDATE work_reports wr
        SET server_name = COALESCE(NULLIF(TRIM(s.name), ''), NULLIF(TRIM(wr.server_name), ''), s.id)
       FROM servers s
      WHERE wr.server_id = s.id
        AND s.id = ANY($1::text[])`,
    [serverIds],
  );
}

export function appendWorkReportServerFilterClause(
  clauses: string[],
  serverId: string,
  push: (val: unknown) => string,
): void {
  const historicalName = parseHistoricalServerFilterKey(serverId);
  if (historicalName) {
    clauses.push(
      `((wr.server_id IS NULL OR TRIM(wr.server_id) = '') AND TRIM(wr.server_name) = ${push(historicalName)})`,
    );
    return;
  }
  clauses.push(`wr.server_id = ${push(serverId)}`);
}

export async function queryWorkReportServerCounts(
  tx: Database,
  scopeWhereSql: string,
  scopeValues: unknown[],
): Promise<WorkReportServerCount[]> {
  const prefixIdx = scopeValues.length + 1;
  const rows = await tx.query<{
    server_id: string;
    server_name: string | null;
    cnt: string | number;
  }>(
    `SELECT server_id, server_name, cnt FROM (
       SELECT wr.server_id AS server_id,
              COALESCE(NULLIF(TRIM(MAX(s.name)), ''), NULLIF(TRIM(MAX(wr.server_name)), ''), wr.server_id) AS server_name,
              0 AS is_historical,
              COUNT(*) AS cnt
         FROM work_reports wr
         LEFT JOIN servers s ON s.id = wr.server_id
        WHERE ${scopeWhereSql}
          AND wr.server_id IS NOT NULL
          AND TRIM(wr.server_id) <> ''
        GROUP BY wr.server_id
       UNION ALL
       SELECT ($${prefixIdx} || TRIM(wr.server_name)) AS server_id,
              TRIM(wr.server_name) AS server_name,
              1 AS is_historical,
              COUNT(*) AS cnt
         FROM work_reports wr
        WHERE ${scopeWhereSql}
          AND (wr.server_id IS NULL OR TRIM(wr.server_id) = '')
          AND wr.server_name IS NOT NULL
          AND TRIM(wr.server_name) <> ''
        GROUP BY TRIM(wr.server_name)
     ) server_counts
     ORDER BY cnt DESC, server_name ASC, is_historical ASC, server_id ASC
     LIMIT 100`,
    [...scopeValues, WORK_REPORT_HISTORICAL_SERVER_KEY_PREFIX],
  );
  return rows.map((row) => ({
    serverId: row.server_id,
    serverName: (row.server_name ?? '').trim() || row.server_id,
    count: Number(row.cnt ?? 0),
  }));
}
