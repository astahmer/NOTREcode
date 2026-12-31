import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/** The page event a Storage action sends: each open Storage panel hears it and acts only when `panel` names its own id. */
export const diskActionEvent = 'notre:disk-action'

/**
 * The Storage panel: the volume and its floor, each thread's workspace ranked by what reclaiming it would free, the
 * shared caches, and the preview receipt a person confirms. Installation-wide (it reads every thread's workspace), so it
 * opens with or without a thread, in the rail, and two instances keep their own receipt and selection
 * (`plugins/disk/README.md`).
 */
const diskPanel = {
  _tag: 'PanelKind',
  plugin: 'disk',
  id: 'disk',
  title: 'Storage',
  category: 'system',
  description: 'What the threads and the shared caches cost, and what reclaiming them would really free.',
  icon: 'package',
  rail: true,
  multiple: true,
  // No declared params: the panel opens bare (palette, rail, link) and reads an optional `path` from `IslandParams`
  // when a Leftovers row links to it (`page.panel.open { kind: 'disk', params: { path: <root> } }`).
  params: [],
  keywords: 'disk space storage clean-up reclaim prune workspace node_modules cache volume free space',
  // In its title row in the main area and in the sidebar's bar when docked, where the view's own header is hidden.
  actions: [
    { id: 'rescan', title: 'Rescan', icon: 'refresh', command: 'page.disk.rescan', input: { panel: '{panel}' } },
    { id: 'reclaim-all', title: 'Reclaim all reclaimable…', icon: 'trash', command: 'page.disk.reclaimall', input: { panel: '{panel}' }, primary: true },
  ],
  source: { _tag: 'Island', module: '@notrecode/disk/ui/panel' },
} satisfies UiContribution

const actionCommand = (options: { readonly id: string; readonly title: string; readonly description: string; readonly action: string }) =>
  ({
    _tag: 'PageCommand',
    plugin: 'disk',
    id: options.id,
    title: options.title,
    description: options.description,
    input: PageCommands.input(Schema.Struct({ panel: Schema.NonEmptyString })),
    authority: 'human',
    run: { _tag: 'PageEvent', event: diskActionEvent, input: { panel: '{input.panel}', action: options.action } },
  }) satisfies UiContribution

const rescanCommand = actionCommand({
  id: 'page.disk.rescan',
  title: 'Rescan storage',
  description: 'Walk every thread workspace and shared cache again in the Storage panel `panel`.',
  action: 'rescan',
})

const reclaimAllCommand = actionCommand({
  id: 'page.disk.reclaimall',
  title: 'Reclaim all reclaimable storage',
  description: 'Preview every shared cache and every thread copy holding no work in the Storage panel `panel`, then ask before removing them.',
  action: 'reclaim-all',
})

export const diskUi = [diskPanel, rescanCommand, reclaimAllCommand] satisfies ReadonlyArray<UiContribution>
