import type { UiContribution } from '@notrecode/runtime-contracts/ui'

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
  keywords: 'disk space storage cleanup reclaim prune workspace node_modules cache volume free space',
  source: { _tag: 'Island', module: '@notrecode/disk/ui/panel' },
} satisfies UiContribution

export const diskUi = [diskPanel] satisfies ReadonlyArray<UiContribution>
