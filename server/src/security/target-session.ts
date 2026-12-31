import type { Env } from '../env.js';

const RAW_EXECUTOR_AGENT_TYPES = new Set(['shell', 'script']);

/**
 * Reject raw shell/script executor sessions as automated trigger targets.
 */
export async function isUnsupportedRawExecutorTarget(
  db: Env['DB'],
  serverId: string,
  sessionName: string,
): Promise<boolean> {
  if (sessionName.startsWith('deck_sub_')) {
    const subId = sessionName.slice('deck_sub_'.length);
    const subRow = await db.queryOne<{ type: string }>(
      'SELECT type FROM sub_sessions WHERE server_id = $1 AND id = $2',
      [serverId, subId],
    );
    if (subRow && RAW_EXECUTOR_AGENT_TYPES.has(subRow.type)) return true;
  }
  const row = await db.queryOne<{ agent_type: string }>(
    'SELECT agent_type FROM sessions WHERE server_id = $1 AND name = $2',
    [serverId, sessionName],
  );
  return Boolean(row && RAW_EXECUTOR_AGENT_TYPES.has(row.agent_type));
}
