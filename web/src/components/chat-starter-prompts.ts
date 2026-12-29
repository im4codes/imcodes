import {
  DAEMON_USER_NOTICE_CODE,
  type DaemonUserNoticeCode,
} from '@shared/daemon-user-notices.js';
import { wrapHiddenPromptDirectives } from '@shared/hidden-prompt-directives.js';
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
export const CHAT_STARTER_FEATURES_FOLLOWUP_KEY = 'chat_starter.series.prompt_features_followup' as const;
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

export function hasStarterDevScenarioSelected(
  questions: readonly StarterSeriesQuestionDef[],
  selections: readonly ReadonlySet<number>[],
): boolean {
  const roleIdx = questions.findIndex((q) => q.id === 'role');
  if (roleIdx === -1) return false;
  const selected = selections[roleIdx];
  if (!selected || selected.size === 0) return false;
  const roleDef = questions[roleIdx]!;
  for (const oi of selected) {
    if (roleDef.options[oi]?.id === 'dev') return true;
  }
  return false;
}

export interface BuildStarterSeriesPromptInput {
  questions: readonly StarterSeriesQuestionDef[];
  selections: readonly ReadonlySet<number>[];
  texts: readonly string[];
  t: (key: string) => string;
}

export interface ResolvedStarterDemoSelection {
  isIdentityOnly: boolean;
  selectedDemoOpt: StarterSeriesOptionDef | null;
  customDemoText: string;
}

export function resolveStarterDemoSelection(input: {
  questions: readonly StarterSeriesQuestionDef[];
  selections: readonly ReadonlySet<number>[];
  texts: readonly string[];
}): ResolvedStarterDemoSelection {
  const demoIdx = input.questions.findIndex((q) => q.id === 'demo');
  if (demoIdx === -1) {
    return { isIdentityOnly: true, selectedDemoOpt: null, customDemoText: '' };
  }
  const demoDef = input.questions[demoIdx]!;
  const selectedSet = input.selections[demoIdx];
  let selectedDemoOpt: StarterSeriesOptionDef | null = null;
  if (selectedSet && selectedSet.size > 0) {
    const sorted = [...selectedSet].sort((a, b) => a - b);
    const first = sorted[0];
    if (first !== undefined && demoDef.options[first]) {
      selectedDemoOpt = demoDef.options[first]!;
    }
  }
  const customDemoText = input.texts[demoIdx]?.trim() ?? '';
  const isIdentityOnly = !customDemoText
    && (!selectedDemoOpt || selectedDemoOpt.id === 'identity_only');
  return { isIdentityOnly, selectedDemoOpt, customDemoText };
}

/**
 * Build the onboarding message sent to the AI provider:
 * - Visible portion (shown in the user chat bubble, quotes, pins, copy, TTS):
 *   only the user's clean natural summary of their selected/typed answers.
 * - Hidden portion (wrapped in canonical hidden-directive markers): clean,
 *   natural instructions asking the LLM to save Q1+Q2 into `user` identity via
 *   MCP `session_identity_set` (`identityScope: "user"`, `append: true`) when
 *   either Q1 or Q2 was answered, plus the selected Q3 follow-up hint.
 */
export function buildStarterSeriesPrompt({
  questions,
  selections,
  texts,
  t,
}: BuildStarterSeriesPromptInput): string {
  const visibleLines: string[] = [];
  let hasIdentityAnswers = false;

  for (let qi = 0; qi < questions.length; qi += 1) {
    const qDef = questions[qi]!;
    const selectedSet = selections[qi];
    const parts: string[] = [];
    if (selectedSet && selectedSet.size > 0) {
      const sorted = [...selectedSet].sort((a, b) => a - b);
      for (const oi of sorted) {
        const opt = qDef.options[oi];
        if (opt) parts.push(t(opt.labelKey));
      }
    }
    const custom = texts[qi]?.trim() ?? '';
    if (custom) parts.push(custom);
    if (parts.length > 0) {
      visibleLines.push(`- ${t(qDef.headerKey)}: ${parts.join(' / ')}`);
      if (qDef.id === 'role' || qDef.id === 'tone') {
        hasIdentityAnswers = true;
      }
    }
  }

  if (visibleLines.length === 0) return '';

  const visibleText = `${t('chat_starter.series.prompt_intro')}\n${visibleLines.join('\n')}`;
  const hiddenParts: string[] = [];

  if (hasIdentityAnswers) {
    hiddenParts.push(t('chat_starter.series.prompt_identity_rule'));
  }

  const { selectedDemoOpt, customDemoText } = resolveStarterDemoSelection({
    questions,
    selections,
    texts,
  });
  if (selectedDemoOpt?.actionPromptKey) {
    const isSkipDemoOnlyWithoutIdentity = selectedDemoOpt.id === 'identity_only'
      && !customDemoText
      && !hasIdentityAnswers;
    if (!isSkipDemoOnlyWithoutIdentity) {
      hiddenParts.push(`${t('chat_starter.series.prompt_demo_heading')} ${t(selectedDemoOpt.actionPromptKey)}`);
    }
  }

  hiddenParts.push(t(CHAT_STARTER_FEATURES_FOLLOWUP_KEY));

  return wrapHiddenPromptDirectives(visibleText, hiddenParts.join('\n\n'));
}

/**
 * Build the guided identity setup prompt triggered from SessionIdentityTabs /
 * SessionSettingsDialog so the chat bubble displays a concise label while the
 * AI receives the full setup instructions.
 */
export function buildGuidedIdentityPrompt(t: (key: string) => string): string {
  return wrapHiddenPromptDirectives(
    t('chat_starter.identity_guided_button'),
    t(CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY),
  );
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
