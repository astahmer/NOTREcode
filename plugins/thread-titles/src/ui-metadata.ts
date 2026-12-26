import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * Settings › Plugins › Generated titles › Title model: the composer's own model picker (model, account, effort, subscriptions
 * included) for the route that writes thread titles. With `models.list` not served the field falls back to the route's
 * plain fields.
 */
export const titleModelControl = {
  _tag: 'SettingControl',
  plugin: 'thread-titles',
  id: 'thread-titles.title-model',
  kind: 'title-model',
  title: 'Title model',
  requires: ['models.list'],
  source: { _tag: 'Island', module: '@notrecode/thread-titles/ui/title-model' },
} satisfies UiContribution
