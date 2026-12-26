import type { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import type { ComposerCommand, ToolView } from '@notrecode/runtime-contracts/ui'
import type { KernelClient } from './client.ts'
import type { IslandModule, IslandParams } from './island.ts'

/**
 * What a plugin's view reads of the page's one registry of kinds and slot items, named by the shell at boot
 * (`apps/web/src/web/shell/page-registry.ts`): whether a slot holds an item a view draws inside itself, how a tool's
 * row draws, the Settings sections and panel kinds the Settings view lists, and one slot registration (the default
 * setting controls). The registry itself stays the shell's (`@notrecode/docklayout/ui/body`): a package that only reads
 * it names no plugin type, so the thread panel moves out of the shell without dragging the layout with it. Outside a
 * page, and before the shell names one, nothing holds an item, no kind or section is listed, a registration does
 * nothing and no tool declares a view, so a view with its own fallback draws the fallback (the settings form's
 * `SettingControl` chain).
 */

/** One contribution's fields as a registry view holds them: no tag, no source, the plugin optional (the shell registers its own). */
type Contributing<Tag extends UiContribution['_tag']> = Omit<Extract<UiContribution, { readonly _tag: Tag }>, '_tag' | 'source' | 'plugin'> & {
  readonly plugin?: string
}

/** A Settings section as the Settings list reads it (`registry.settingsSections`), its body loaded as a slot item. */
type PageSettingsSection = Contributing<'SettingsSection'>

/** A panel kind as a menu of views and the Settings `Open …` row read it (`registry.kinds`). */
type PagePanelKind = Contributing<'PanelKind'>

/** The requirements a page slot item's body gets from the shell. */
type PageBodyRequirements = KernelClient | IslandParams

/** A slot item a plugin registers through the registry view: its contribution fields and its lazy body. */
type PageSlotItem = Contributing<'SlotItem'> & {
  readonly body: () => Promise<IslandModule<unknown, PageBodyRequirements>>
  readonly command?: undefined
}

export interface PageRegistry {
  /** Whether `slot` holds an item that draws, so a view with its own fallback can choose it first. */
  readonly hasItems: (slot: string) => boolean
  /** Whether the item of `slot` draws once for a run of consecutive same-kind parts (`SlotItem.group`). */
  readonly groups: (slot: string) => boolean
  /** The part kind whose item claims a message of only this text (`SlotItem.fromText`). */
  readonly kindOfText: (text: string) => string | undefined
  /** How the timeline draws a tool's row (`ToolView`), by the tool the call names. */
  readonly toolView: (tool: string) => ToolView | undefined
  /** The composer command a `/` name runs (`ComposerCommand.slash`). */
  readonly composerCommand: (slash: string) => ComposerCommand | undefined
  /** The Settings sections plugins registered, as data (`registry.settingsSections`). */
  readonly settingsSections: () => ReadonlyArray<PageSettingsSection>
  /** The panel kinds the layout registered, as a menu of views lists them (`registry.kinds`). */
  readonly kinds: () => ReadonlyArray<PagePanelKind>
  /** Registers one slot item through the page's registry (`setting.control:<kind>`), answering what removes it. */
  readonly registerSlotItem: (item: PageSlotItem) => () => void
  /** Increments on every registration change; `subscribe` calls back after each, so a draw follows a view that joined late. */
  readonly version: () => number
  readonly subscribe: (listener: () => void) => () => void
}

const empty: PageRegistry = {
  hasItems: () => false,
  groups: () => false,
  kindOfText: () => undefined,
  toolView: () => undefined,
  composerCommand: () => undefined,
  settingsSections: () => [],
  kinds: () => [],
  registerSlotItem: () => () => undefined,
  version: () => 0,
  subscribe: () => () => undefined,
}

let registry: PageRegistry = empty

/** The page's registry as a view reads it: one small module, since the page's entry carries it. */
export const pageRegistry = {
  of: (): PageRegistry => registry,
  /** Names the registry a page reads, answering what puts the previous one back: a page teardown runs it. */
  provide: (next: PageRegistry): (() => void) => {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- the registry this provider replaced, kept so its release puts it back
    const previous = registry
    registry = next
    return () => {
      registry = previous
    }
  },
  /**
   * Back to no page, answering what puts the page's registry back: a file that asserts the state before the shell names
   * one takes this and runs it when it is done, so the next file in the worker still reads the page it found.
   */
  reset: (): (() => void) => {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- the registry this baseline replaced, kept so its release puts it back
    const previous = registry
    registry = empty
    return () => {
      registry = previous
    }
  },
}
