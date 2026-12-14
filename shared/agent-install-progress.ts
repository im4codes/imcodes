export const AGENT_INSTALL_STATUS = {
  RUNNING: 'running',
  INSTALLED: 'installed',
  FAILED: 'failed',
} as const;

export type AgentInstallStatus = typeof AGENT_INSTALL_STATUS[keyof typeof AGENT_INSTALL_STATUS];

export const AGENT_INSTALL_STAGE = {
  STARTING: 'starting',
  RESOLVING: 'resolving',
  DOWNLOADING: 'downloading',
  EXTRACTING: 'extracting',
  INSTALLING: 'installing',
  VERIFYING: 'verifying',
  DONE: 'done',
  FAILED: 'failed',
} as const;

export type AgentInstallStage = typeof AGENT_INSTALL_STAGE[keyof typeof AGENT_INSTALL_STAGE];
