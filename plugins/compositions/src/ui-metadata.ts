import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The Operations browser: every operation of the live registry, what implements it and what contributes to it, with one
 * plan opening inline as a table or a graph. One per layout, its Table | Graph choice kept in its own URL state.
 */
export const operationsPanel = {
  _tag: 'PanelKind',
  plugin: 'compositions',
  id: 'compositions.operations',
  title: 'Operations',
  category: 'work',
  description: 'Every operation, what implements it and contributes to it.',
  icon: 'bolt',
  multiple: false,
  /** `operation`: the one the panel opens on, filtered to it with its plan open (an operation chip, `page.compositions.operation`). */
  params: ['operation'],
  source: { _tag: 'Island', module: '@notrecode/compositions/ui/operations' },
} satisfies UiContribution

/** Open the Operations panel on one operation: filtered to it, its plan open. The palette, WebMCP and agents run it too. */
export const operationOpenCommand = {
  _tag: 'PageCommand',
  plugin: 'compositions',
  id: 'page.compositions.operation',
  title: 'Show operation…',
  description: 'Open the Operations panel on one operation (`runs.list`): filtered to it, with what implements it and contributes to it.',
  input: PageCommands.input(Schema.Struct({ id: Schema.NonEmptyString })),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'compositions.operations', params: { operation: '{input.id}' } },
} satisfies UiContribution

/**
 * An operation id an answer writes as inline code (`runs.list`) as a link to it in the Operations panel: a slot item of
 * `markdown.inline:code` for dotted lower-camel ids; the chip stays code for one the page does not serve.
 */
export const operationChip = {
  _tag: 'SlotItem',
  plugin: 'compositions',
  slot: 'markdown.inline:code',
  id: 'compositions.operation',
  title: 'Operation',
  when: [{ param: 'value', matches: '^[a-z][a-zA-Z0-9]*(?:\\.[a-z][a-zA-Z0-9]*)+$' }],
  source: { _tag: 'Island', module: '@notrecode/compositions/ui/operation-chip' },
} satisfies UiContribution

/**
 * The Compositions panel as data: the palette opens it, and the shell loads its code only then, from the plugin's own
 * `./ui/compositions` export — nothing of the panel is in the page's entry chunk.
 *
 * `multiple: true`: two Compositions panels are two independent views (their own open proposal, their own diff and
 * confirmation), which is what a second panel of one kind means (writing plugins, rule 7).
 */
export const compositionsPanel = {
  _tag: 'PanelKind',
  plugin: 'compositions',
  id: 'compositions',
  title: 'Compositions',
  category: 'work',
  description: 'Proposed changes to how operations compose, and every version.',
  icon: 'compose',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/compositions/ui/compositions' },
} satisfies UiContribution
