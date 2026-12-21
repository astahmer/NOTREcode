import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * A hidden `<!--betterui … -->` comment drawn as its card (`markdown.comment:betterui`): the Markdown renderer hands the
 * island `{ threadId, name, text, open }`. While the comment streams (`open`) the card is a "Building view…" placeholder,
 * so a half-written program never draws. With the plugin off the comment stays hidden.
 */
export const cardBlock = {
  _tag: 'SlotItem',
  plugin: 'betterui',
  slot: 'markdown.comment:betterui',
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
