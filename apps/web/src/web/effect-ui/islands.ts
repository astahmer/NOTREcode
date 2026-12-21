import type { IslandEvents, IslandModule, IslandParams } from './island.ts'
import type { KernelClient } from '../kernel-client.ts'
import { iconMasks } from '@notrecode/web-plugin/icons'

/**
 * The core's own web views the shell opens by id (the Effect UI components `effect-ui/island-loaders.ts` loads): a view
 * hands its registry entry (id, label, where it opens) to the shell once, and the shell gives it a palette row, a panel
 * kind in the layout, or a Settings tab. A plugin's view is its plugin's `PanelKind` or `SettingsSection` instead. The component itself loads with the entry's `load`, never at boot
 * (`plans/work/ui-parity.md` W0; `plans/30-effect-ui.md`).
 */
export interface IslandEntry {
  /** The panel kind in the layout and the palette row's key; also the Settings tab's `island:<id>` value. */
  readonly id: string
  readonly label: string
  /** The mask class drawing the entry's glyph (`iconMasks`). */
  readonly icon: string
  /** `settings` opens as its own Settings tab; `panel` opens in the layout, from the palette or `layout.open`. */
  readonly place: 'settings' | 'panel'
  /** A panel's job, as a plugin's `PanelKind.category`: a phone's More sheet groups the views by it. */
  readonly category?: 'agents' | 'work' | 'code' | 'system' | 'people'
  readonly load: () => Promise<IslandModule<IslandEvents, KernelClient | IslandParams>>
}

/**
 * Every registered island. Adding a view is one entry here and one line in `effect-ui/island-loaders.ts`: the layout
 * registers its panel kind (`ShellLayout.registerKinds`), the palette lists its row (`islandActions`), and the shell root
 * mounts it with its panel's params (`shell/children.ts`).
 */
export const islands: ReadonlyArray<IslandEntry> = import.meta.env.DEV
  ? [
      // A production build reads `import.meta.env.DEV` as a literal `false`, so neither the entry nor its chunk ships.
      {
        id: 'sync-inspector',
        label: 'Sync inspector',
        icon: iconMasks.refresh,
        place: 'panel',
        category: 'system',
        load: () => import('../views/sync-inspector.ts').then(module => module.default),
      },
    ]
  : []
