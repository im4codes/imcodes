export const CLI_CONTROL_DAEMON_SUBPATH = 'cli-control/daemon' as const;

export type CliControlRuntimeStatus = 'disabled' | 'active' | 'stale' | 'unconfirmed';

export interface CliControlTeamOption {
  id: string;
  name: string;
  role: string;
  direct?: boolean;
  parentTeamId?: string | null;
  displayPath?: string;
}

export interface HostCliControlPolicyResponse {
  ok: boolean;
  serverId: string;
  enabled: boolean;
  autoUnlockEnabled?: boolean;
  teamIds: string[] | null;
  defaultTeamIds: string[];
  availableTeams: CliControlTeamOption[];
  hostHasBoundGroups?: boolean;
  runtimeStatus?: CliControlRuntimeStatus;
}

export interface HostCliControlDaemonPolicyResponse {
  ok: boolean;
  serverId: string;
  enabled: boolean;
  sharedHost?: boolean;
}
