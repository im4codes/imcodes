/**
 * Canonical definitions for empty main-session starter cards.
 * Shared across ChatEmptyStarter and app.tsx so prompt keys never drift.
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
