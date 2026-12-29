/**
 * Canonical definitions for empty main-session starter cards and identity quick templates.
 * Shared across ChatEmptyStarter, IdentityQuickTemplates, and app.tsx so prompt keys never drift.
 */

export const CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY = 'chat_starter.cards.identity.prompt' as const;

export interface ChatStarterCardDef {
  id: 'identity' | 'computer' | 'task_pair' | 'automation';
  icon: string;
  featured?: boolean;
  titleKey: string;
  descKey: string;
  promptKey: string;
}

export function getChatStarterCards(nonDeveloperMode: boolean): readonly ChatStarterCardDef[] {
  return [
    {
      id: 'identity',
      icon: '✨',
      featured: true,
      titleKey: 'chat_starter.cards.identity.title',
      descKey: 'chat_starter.cards.identity.desc',
      promptKey: CHAT_STARTER_GUIDED_IDENTITY_PROMPT_KEY,
    },
    {
      id: 'computer',
      icon: '⚡',
      titleKey: 'chat_starter.cards.computer.title',
      descKey: 'chat_starter.cards.computer.desc',
      promptKey: 'chat_starter.cards.computer.prompt',
    },
    {
      id: 'task_pair',
      icon: '🧩',
      titleKey: nonDeveloperMode
        ? 'chat_starter.cards.task_pair_non_dev.title'
        : 'chat_starter.cards.task_pair_dev.title',
      descKey: nonDeveloperMode
        ? 'chat_starter.cards.task_pair_non_dev.desc'
        : 'chat_starter.cards.task_pair_dev.desc',
      promptKey: nonDeveloperMode
        ? 'chat_starter.cards.task_pair_non_dev.prompt'
        : 'chat_starter.cards.task_pair_dev.prompt',
    },
    {
      id: 'automation',
      icon: '⏱️',
      titleKey: 'chat_starter.cards.automation.title',
      descKey: 'chat_starter.cards.automation.desc',
      promptKey: 'chat_starter.cards.automation.prompt',
    },
  ];
}

export const IDENTITY_QUICK_TEMPLATE_KEYS = [
  { id: 'concise', labelKey: 'chat_starter.identity_templates.concise_label', textKey: 'chat_starter.identity_templates.concise_text' },
  { id: 'split_audit', labelKey: 'chat_starter.identity_templates.split_audit_label', textKey: 'chat_starter.identity_templates.split_audit_text' },
  { id: 'deliverables', labelKey: 'chat_starter.identity_templates.deliverables_label', textKey: 'chat_starter.identity_templates.deliverables_text' },
] as const;
