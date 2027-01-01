import type { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'

/**
 * The message box asks `composer.suggest` once typing pauses and draws its text after the caret (the shared composer
 * seam: Tab or → takes it, Escape hides it). An empty message box belongs to the next-prompt suggestion.
 */
export const typingSuggestion = {
  _tag: 'ComposerSuggestion',
  plugin: 'composer-suggest',
  id: 'typing',
  offers: 'typing',
  query: { operation: 'composer.suggest', input: { thread: '{threadId}', draft: '{draft}' } },
  text: 'suggestion.text',
} satisfies UiContribution
