import type { WorkReportServerCount } from '../../../shared/work-reports.js';
import type { Database } from '../db/client.js';

export async function queryWorkReportServerCounts(
  tx: Database,
  scopeWhereSql: string,
  scopeValues: unknown[],
): Promise<WorkReportServerCount[]> {
  const rows = await tx.query<{
    server_id: string;
    server_name: string | null;
    cnt: string | number;
  }>(
    `SELECT wr.server_id,
            COALESCE(NULLIF(TRIM(MAX(s.name)), ''), NULLIF(TRIM(MAX(wr.server_name)), ''), wr.server_id) AS server_name,
            COUNT(*) AS cnt
       FROM work_reports wr
       LEFT JOIN servers s ON s.id = wr.server_id
      WHERE ${scopeWhereSql}
        AND wr.server_id IS NOT NULL
        AND TRIM(wr.server_id) <> ''
      GROUP BY wr.server_id
      ORDER BY cnt DESC, server_name ASC
      LIMIT 100`,
    scopeValues,
  );
  return rows.map((row) => ({
    serverId: row.server_id,
    serverName: (row.server_name ?? '').trim() || row.server_id,
    count: Number(row.cnt ?? 0),
  }));
}
