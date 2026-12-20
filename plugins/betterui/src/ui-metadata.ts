import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * A closed ```` ```betterui ```` fence drawn as its card (`markdown.code:betterui`): the Markdown renderer hands the
 * island `{ threadId, language, text }`. With the plugin off the fence reads as code. A streaming fence stays code until
 * its closing fence arrives, so a half-written program never draws.
 */
export const cardBlock = {
  _tag: 'SlotItem',
  plugin: 'betterui',
  slot: 'markdown.code:betterui',
  id: 'betterui.card',
  title: 'BetterUI card',
  source: { _tag: 'Island', module: '@notrecode/betterui/ui/card' },
} satisfies UiContribution

/** The pinned and imported cards, across threads: search, open read-only, copy the program, delete, import. */
export const savedPanel = {
  _tag: 'PanelKind',
  plugin: 'betterui',
  id: 'betterui-saved',
  title: 'Saved cards',
  category: 'agents',
  description: 'BetterUI cards you pinned or imported.',
  icon: 'bookmark',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/betterui/ui/saved' },
} satisfies UiContribution

export const uiEntries = [cardBlock, savedPanel] as const
