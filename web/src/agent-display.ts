import {
  AGENT_BADGE_CONFIG,
  getAgentBadgeConfig,
  type AgentBadgeConfig,
} from '@shared/live-activity.js';

export { AGENT_BADGE_CONFIG, getAgentBadgeConfig, type AgentBadgeConfig };

const LEGACY_AUTO_LABEL_PATTERNS: Array<{ pattern: RegExp; prefix: string }> = [
  { pattern: /^claude-code-sdk(\d+)?$/i, prefix: 'CC' },
  { pattern: /^claude-code-cli-sdk(\d+)?$/i, prefix: 'CC' },
  { pattern: /^codex-sdk(\d+)?$/i, prefix: 'Cx' },
  { pattern: /^copilot-sdk(\d+)?$/i, prefix: 'Co' },
  { pattern: /^cursor-headless(\d+)?$/i, prefix: 'Cu' },
  { pattern: /^opencode-sdk(\d+)?$/i, prefix: 'OC' },
  { pattern: /^grok-sdk(\d+)?$/i, prefix: 'Gr' },
  { pattern: /^kimi-sdk(\d+)?$/i, prefix: 'Km' },
  { pattern: /^agy-sdk(\d+)?$/i, prefix: 'Ag' },
  { pattern: /^deepseek-harness(\d+)?$/i, prefix: 'Ds' },
  { pattern: /^pi(\d+)?$/i, prefix: 'Pi' },
  { pattern: /^muse-code-sdk(\d+)?$/i, prefix: 'Mu' },
  { pattern: /^codebuddy-cn(\d+)?$/i, prefix: 'CB' },
  { pattern: /^codebuddy-international(\d+)?$/i, prefix: 'CB' },
  { pattern: /^trae-cli(\d+)?$/i, prefix: 'Tr' },
  { pattern: /^doubao-cli(\d+)?$/i, prefix: 'Db' },
];

export function getAgentBadgeLabel(agentType: string | null | undefined): string {
  const config = getAgentBadgeConfig(agentType);
  if (config) return config.label;
  return (agentType ?? '').slice(0, 2) || '??';
}

export function getAutoSessionLabelPrefix(agentType: string | null | undefined): string {
  const config = getAgentBadgeConfig(agentType);
  if (config) return config.autoLabelPrefix;
  return agentType?.trim() || 'Session';
}

export function normalizeLegacyAutoSessionLabel(label: string): string {
  for (const { pattern, prefix } of LEGACY_AUTO_LABEL_PATTERNS) {
    const match = label.match(pattern);
    if (match) return `${prefix}${match[1] ?? ''}`;
  }
  return label;
}
