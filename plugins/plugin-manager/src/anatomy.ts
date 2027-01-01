import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import type { PluginUiReach } from './contracts.ts'
import { Match } from 'effect'

/** `prefix.*` matches every operation under the prefix; any other pattern is one operation id. */
const matchesOperation = (pattern: string, id: string) => (pattern.endsWith('.*') ? id.startsWith(pattern.slice(0, -1)) : pattern === id)

const uiKinds = {
  PanelKind: 'panel',
  SlotItem: 'slot',
  SettingsSection: 'settings',
  ToolView: 'tool-view',
  PageRoute: 'page-route',
  ListProvider: 'list-provider',
  ComposerCommand: 'composer-command',
  MentionSource: 'mention',
  PaletteScope: 'palette-scope',
  PaletteFallback: 'palette-fallback',
  PageCommand: 'page-command',
  SettingControl: 'setting-control',
  RowKind: 'row-kind',
  MenuItem: 'menu-item',
  PathOpener: 'path-opener',
  CodeBlockAction: 'code-block-action',
  ApprovalView: 'approval-view',
  StatusItem: 'status-item',
  ContextCard: 'context-card',
  ThreadBand: 'thread-band',
  DraftSuggestion: 'draft-suggestion',
  Walkthrough: 'walkthrough',
  Theme: 'theme',
  Dictation: 'dictation',
} satisfies Record<UiContribution['_tag'], string>

const titleOf = (contribution: UiContribution): string =>
  Match.value(contribution).pipe(
    Match.tag('ToolView', view => view.label),
    Match.tag('ApprovalView', view => view.actions.map(action => action.label).join(' · ')),
    Match.tag('SlotItem', 'SettingControl', item => item.title ?? item.id),
    Match.tag('PaletteFallback', fallback => fallback.label[0] ?? fallback.id),
    // A dictation entry has no label of its own: the operation it records into names it.
    Match.tag('Dictation', dictation => dictation.operation),
    Match.orElse(other => other.title),
  )

/** One UI contribution as the Plugins page and the CLI list it. */
const uiReachOf = (contribution: UiContribution): PluginUiReach => ({
  plugin: contribution.plugin,
  kind: uiKinds[contribution._tag],
  id: contribution.id,
  title: titleOf(contribution),
  slot: contribution._tag === 'SlotItem' ? contribution.slot : null,
})

/** A plugin as the dependents walk needs it. */
interface Node {
  readonly id: string
  readonly configured: boolean
  readonly requires: ReadonlyArray<string>
  /** Operation ids or `prefix.*` patterns it calls or requires. */
  readonly calls: ReadonlyArray<string>
}

/**
 * Who depends on `id`: the turned-on plugins that require it, directly or through one another (they go off with it),
 * and the ones that only call an operation it serves (they stay on and lose that feature).
 */
const dependentsOf = (options: { readonly id: string; readonly served: ReadonlyArray<string>; readonly nodes: ReadonlyArray<Node> }) => {
  const off = new Set([options.id])
  let grew = true
  while (grew) {
    grew = false
    for (const node of options.nodes)
      if (node.configured && !off.has(node.id) && node.requires.some(required => off.has(required))) {
        off.add(node.id)
        grew = true
      }
  }
  off.delete(options.id)
  const turnsOff = options.nodes.filter(node => off.has(node.id)).map(node => node.id)
  const degrades = options.nodes
    .filter(
      node =>
        node.configured &&
        node.id !== options.id &&
        !off.has(node.id) &&
        node.calls.some(pattern => options.served.some(operation => matchesOperation(pattern, operation))),
    )
    .map(node => node.id)
  return { turnsOff, degrades }
}

/**
 * `ids` in an order that turns them back on: a plugin after every plugin of the set it requires. A requirement outside
 * the set is the caller's (it stayed on); a cycle keeps the remaining ids in their given order.
 */
const enablingOrder = (options: { readonly ids: ReadonlyArray<string>; readonly nodes: ReadonlyArray<Node> }): ReadonlyArray<string> => {
  const placed: Array<string> = []
  const remaining = [...options.ids]
  const requiresOf = (id: string) => options.nodes.find(node => node.id === id)?.requires ?? []
  while (remaining.length > 0) {
    const ready = remaining.findIndex(id => requiresOf(id).every(required => !remaining.includes(required) || required === id))
    const [next] = remaining.splice(ready === -1 ? 0 : ready, 1)
    if (next !== undefined) placed.push(next)
  }
  return placed
}

export class Anatomy {
  static readonly enablingOrder = enablingOrder
  static readonly matchesOperation = matchesOperation
  static readonly uiReachOf = uiReachOf
  static readonly dependentsOf = dependentsOf
}
