import {
  DAEMON_USER_NOTICE_CODE,
  type DaemonUserNoticeCode,
} from '@shared/daemon-user-notices.js';
import type { TimelineEvent } from '../../../src/shared/timeline/types.js';
import { readAuthenticatedDaemonNoticeCode } from '../daemon-user-notice-i18n.js';

/**
 * Canonical definitions for the empty main-session 3-question onboarding series
 * and shared prompt/skip helpers.
 *
 * `CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY` is kept intact for the single
 * guided-setup button in SessionIdentityTabs / SessionSettingsDialog.
 */

export const CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY = 'chat_starter.cards.identity.prompt' as const;
export const CHAT_STARTER_SKIP_STORAGE_KEY = 'imcodes:chat-starter-skipped:v1' as const;
const MAX_SKIPPED_SCOPE_KEYS = 100;

export interface StarterSeriesOptionDef {
  id: string;
  icon?: string;
  recommended?: boolean;
  labelKey: string;
  descKey: string;
  actionPromptKey?: string;
}

export interface StarterSeriesQuestionDef {
  id: 'role' | 'tone' | 'demo';
  headerKey: string;
  questionKey: string;
  options: readonly StarterSeriesOptionDef[];
}

export function getChatStarterSeriesQuestions(
  nonDeveloperMode: boolean,
): readonly StarterSeriesQuestionDef[] {
  return [
    {
      id: 'role',
      headerKey: 'chat_starter.series.role.header',
      questionKey: 'chat_starter.series.role.question',
      options: [
        {
          id: 'dev',
          icon: '💻',
          recommended: !nonDeveloperMode,
          labelKey: 'chat_starter.series.role.options.dev.label',
          descKey: 'chat_starter.series.role.options.dev.desc',
        },
        {
          id: 'ops',
          icon: '🖥️',
          labelKey: 'chat_starter.series.role.options.ops.label',
          descKey: 'chat_starter.series.role.options.ops.desc',
        },
        {
          id: 'office',
          icon: '📄',
          recommended: nonDeveloperMode,
          labelKey: 'chat_starter.series.role.options.office.label',
          descKey: 'chat_starter.series.role.options.office.desc',
        },
        {
          id: 'all',
          icon: '🌐',
          labelKey: 'chat_starter.series.role.options.all.label',
          descKey: 'chat_starter.series.role.options.all.desc',
        },
      ],
    },
    {
      id: 'tone',
      headerKey: 'chat_starter.series.tone.header',
      questionKey: 'chat_starter.series.tone.question',
      options: [
        {
          id: 'plain',
          icon: '💬',
          recommended: nonDeveloperMode,
          labelKey: 'chat_starter.series.tone.options.plain.label',
          descKey: 'chat_starter.series.tone.options.plain.desc',
        },
        {
          id: 'technical',
          icon: '🛠️',
          recommended: !nonDeveloperMode,
          labelKey: 'chat_starter.series.tone.options.technical.label',
          descKey: 'chat_starter.series.tone.options.technical.desc',
        },
        {
          id: 'english',
          icon: '🌐',
          labelKey: 'chat_starter.series.tone.options.english.label',
          descKey: 'chat_starter.series.tone.options.english.desc',
        },
      ],
    },
    {
      id: 'demo',
      headerKey: 'chat_starter.series.demo.header',
      questionKey: 'chat_starter.series.demo.question',
      options: [
        {
          id: 'browser_bing',
          icon: '⚡',
          recommended: true,
          labelKey: 'chat_starter.series.demo.options.browser_bing.label',
          descKey: 'chat_starter.series.demo.options.browser_bing.desc',
          actionPromptKey: 'chat_starter.series.demo.options.browser_bing.action_prompt',
        },
        {
          id: 'desktop_file',
          icon: '📝',
          labelKey: 'chat_starter.series.demo.options.desktop_file.label',
          descKey: 'chat_starter.series.demo.options.desktop_file.desc',
          actionPromptKey: 'chat_starter.series.demo.options.desktop_file.action_prompt',
        },
        {
          id: 'task_pair',
          icon: '🧩',
          labelKey: nonDeveloperMode
            ? 'chat_starter.series.demo.options.task_pair_non_dev.label'
            : 'chat_starter.series.demo.options.task_pair_dev.label',
          descKey: nonDeveloperMode
            ? 'chat_starter.series.demo.options.task_pair_non_dev.desc'
            : 'chat_starter.series.demo.options.task_pair_dev.desc',
          actionPromptKey: nonDeveloperMode
            ? 'chat_starter.series.demo.options.task_pair_non_dev.action_prompt'
            : 'chat_starter.series.demo.options.task_pair_dev.action_prompt',
        },
        {
          id: 'automation',
          icon: '⏱️',
          labelKey: 'chat_starter.series.demo.options.automation.label',
          descKey: 'chat_starter.series.demo.options.automation.desc',
          actionPromptKey: 'chat_starter.series.demo.options.automation.action_prompt',
        },
        {
          id: 'identity_only',
          icon: '👌',
          labelKey: 'chat_starter.series.demo.options.identity_only.label',
          descKey: 'chat_starter.series.demo.options.identity_only.desc',
          actionPromptKey: 'chat_starter.series.demo.options.identity_only.action_prompt',
        },
      ],
    },
  ];
}

export interface BuildStarterSeriesPromptInput {
  questions: readonly StarterSeriesQuestionDef[];
  selections: readonly ReadonlySet<number>[];
  texts: readonly string[];
  t: (key: string) => string;
}

/**
 * Build one structured, localized prompt containing all 3 series answers so the
 * main AI saves identity immediately without re-asking the same questions and
 * optionally runs the selected instant demo.
 */
export function buildStarterSeriesPrompt({
  questions,
  selections,
  texts,
  t,
}: BuildStarterSeriesPromptInput): string {
  const lines: string[] = [t('chat_starter.series.prompt_intro')];
  let selectedDemoActionKey: string | null = null;

  for (let qi = 0; qi < questions.length; qi += 1) {
    const qDef = questions[qi]!;
    const selectedSet = selections[qi];
    const parts: string[] = [];
    if (selectedSet && selectedSet.size > 0) {
      const sorted = [...selectedSet].sort((a, b) => a - b);
      for (const oi of sorted) {
        const opt = qDef.options[oi];
        if (!opt) continue;
        parts.push(t(opt.labelKey));
        if (qDef.id === 'demo' && opt.actionPromptKey) {
          selectedDemoActionKey = opt.actionPromptKey;
        }
      }
    }
    const custom = texts[qi]?.trim() ?? '';
    if (custom) parts.push(custom);
    if (parts.length > 0) {
      lines.push(`- ${t(qDef.headerKey)}: ${parts.join(' / ')}`);
    }
  }

  lines.push('');
  lines.push(t('chat_starter.series.prompt_identity_rule'));
  lines.push('');
  lines.push(t('chat_starter.series.prompt_demo_heading'));
  lines.push(
    t(selectedDemoActionKey ?? 'chat_starter.series.demo.options.identity_only.action_prompt'),
  );
  return lines.join('\n');
}

const memorySkippedStarterKeys = new Set<string>();

function readPersistedSkippedKeys(): string[] {
  try {
    if (typeof sessionStorage === 'undefined') return [];
    const raw = sessionStorage.getItem(CHAT_STARTER_SKIP_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
  } catch {
    return [];
  }
}

export function isChatStarterSkipped(scopeKey: string): boolean {
  if (!scopeKey) return false;
  if (memorySkippedStarterKeys.has(scopeKey)) return true;
  const persisted = readPersistedSkippedKeys();
  if (persisted.includes(scopeKey)) {
    memorySkippedStarterKeys.add(scopeKey);
    return true;
  }
  return false;
}

export function markChatStarterSkipped(scopeKey: string): void {
  if (!scopeKey) return;
  memorySkippedStarterKeys.add(scopeKey);
  try {
    if (typeof sessionStorage === 'undefined') return;
    const next = readPersistedSkippedKeys().filter((k) => k !== scopeKey);
    next.push(scopeKey);
    const bounded = next.length > MAX_SKIPPED_SCOPE_KEYS
      ? next.slice(next.length - MAX_SKIPPED_SCOPE_KEYS)
      : next;
    sessionStorage.setItem(CHAT_STARTER_SKIP_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Graceful memory-only fallback when sessionStorage is unavailable or throws.
  }
}

export interface ChatStarterEligibilityViewItem {
  type: string;
  event?: TimelineEvent;
  daemonNoticeCode?: DaemonUserNoticeCode;
}

/**
 * Return true when a timeline has no real conversation yet: either zero view
 * items, or solely authenticated, non-streaming `WELCOME_OPENCODE_FREE_MODEL`
 * daemon notice(s).
 */
export function isViewItemsEligibleForChatStarter(
  viewItems: readonly ChatStarterEligibilityViewItem[],
): boolean {
  if (viewItems.length === 0) return true;
  return viewItems.every((item) => {
    if (item.type === 'assistant-block') {
      return item.daemonNoticeCode === DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL;
    }
    if (item.type === 'event') {
      return item.event?.payload?.streaming !== true
        && item.event?.payload?.pending !== true
        && readAuthenticatedDaemonNoticeCode(item.event) === DAEMON_USER_NOTICE_CODE.WELCOME_OPENCODE_FREE_MODEL;
    }
    return false;
  });
}

export function __resetChatStarterSkippedForTests(): void {
  memorySkippedStarterKeys.clear();
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(CHAT_STARTER_SKIP_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors during test cleanup.
  }
}
