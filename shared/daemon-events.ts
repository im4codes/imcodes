export const DAEMON_MSG = {
  RECONNECTED: 'daemon.reconnected',
  DISCONNECTED: 'daemon.disconnected',
  UPGRADE_BLOCKED: 'daemon.upgrade_blocked',
  UPGRADE_BLOCKED_ACK: 'daemon.upgrade_blocked_ack',
  UPGRADE_BLOCKED_SYNC: 'daemon.upgrade_blocked_sync',
  // Emitted by the daemon right after it spawns the (detached) upgrade script,
  // just before the running process is killed & restarted. The server relays it
  // to browsers so the UI can show an "upgrading…" state next to the daemon
  // version instead of a bare disconnect. Cleared on the next reconnect/online.
  UPGRADING: 'daemon.upgrading',
  /** Controlled node → server: independently refreshed remote-desktop worker state. */
  CONTROLLED_NODE_WORKER_REFRESH_STATUS: 'controlled_node.worker_refresh_status',
  /** Controlled node → server: one ordered stdout/stderr fragment for an in-flight exec. */
  MACHINE_EXEC_CHUNK: 'machine.exec_chunk',
  /** Controlled node → server: result of a MACHINE_EXEC request (RemoteExecResult). */
  MACHINE_EXEC_RESULT: 'machine.exec_result',
  /** Controlled node → server: result of a MACHINE_EXEC_LIST request. */
  MACHINE_EXEC_LIST_RESULT: 'machine.exec_list_result',
  /** Controlled node → server: result of a MACHINE_EXEC_STOP request. */
  MACHINE_EXEC_STOP_RESULT: 'machine.exec_stop_result',
  /** Controlled node → server: result of a typed Computer Use request. */
  COMPUTER_USE_RESULT: 'computer.use_result',
  /** Controlled node → server: published local external MCP tool catalogs. */
  EXTERNAL_MCP_CATALOG: 'external_mcp.catalog',
  /** Controlled node → server: result of an EXTERNAL_MCP_INVOKE request. */
  EXTERNAL_MCP_RESULT: 'external_mcp.result',
  /**
   * Controlled node → server: whether a sign-in secret is now stored. Carries
   * the boolean only; the secret itself never leaves the node.
   */
  CONTROLLED_NODE_AUTO_UNLOCK_RESULT: 'controlled_node.auto_unlock_result',
  /**
   * Controlled node → server: the daemons bound on this same computer (their
   * serverIds, read from each user's `.imcodes/server.json`; never a token).
   * The server links the node to one of them when that is unambiguous, so the
   * daemon's remote-desktop button opens this node. See
   * shared/controlled-node-host-link.ts.
   */
  CONTROLLED_NODE_LOCAL_DAEMONS: 'controlled_node.local_daemons',
  /** FULL daemon → server: immediately delete this tree's active in-memory turn grant when the tree goes idle. */
  TURN_AUTHORITY_REVOKE: 'turn_authority.revoke',
  /** FULL daemon → server: request a fresh owner turn grant when an owner trg_ token was invalidated. */
  TURN_AUTHORITY_REFRESH: 'turn_authority.refresh',
  /** Server → FULL daemon: reply to TURN_AUTHORITY_REFRESH with freshly minted owner trg_ or denial reason. */
  TURN_AUTHORITY_REFRESH_ACK: 'turn_authority.refresh_ack',
  /** FULL daemon → server: report live host CLI-control lease status (`active` / `stale` / `unconfirmed` / `disabled`). */
  CLI_CONTROL_STATUS: 'cli_control.status',
} as const;

export type DaemonMessageType = (typeof DAEMON_MSG)[keyof typeof DAEMON_MSG];
