import { type Layout, Layouts } from '@notrecode/runtime-contracts/layout'
import { PanelPlacement } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'
import { deviceStore } from '@notrecode/web-plugin/device-store'

/**
 * Where each panel kind was last put on this device (owner ask00012/ask00037, VS Code's view containers): a kind opens
 * where its last active tab stood, even closed since (owner 2026-12-21: a move then a close counts, a tab forgotten in a
 * rail never decides); its declared `opensIn` stands in until then and again once Reset to default place (the places
 * chevron's, or a tab menu's Layout ›) forgets it. Device-local presentation state, kept with the context column's
 * (`context-column-state.ts`), never the URL and never the installation's config.
 *
 * Written by the shell as a tab takes the focus or moves (`shell-subscriptions.ts` `panel-place`) and by an open that
 * picks a place; read when a kind opens and by the tab menu.
 */

const PanelPlaces = Schema.Record(Schema.String, PanelPlacement)
type PanelPlaces = typeof PanelPlaces.Type

/** A panel's place on the dock's five, or `undefined` for a floating group (which none of the five names). */
const placeIn = (layout: Layout, panel: string): PanelPlacement | undefined => {
  const found = Layouts.groupOf(layout, panel)
  if (found === undefined) return undefined
  const group = found.id
  if (Layouts.isFloating(layout, group)) return undefined
  const dock = Layouts.dockOf(layout, group)
  if (dock !== undefined) return dock
  if (Layouts.bottomOf(layout).group === group) return 'bottom'
  // One main group holds the whole main area; a second one is the split the chevron calls `beside`.
  return Layouts.mainGroups(layout).length > 1 && Layouts.mainGroups(layout)[0] !== group ? 'beside' : 'main'
}

/** This browser's places, under this key; a value it cannot decode is no place at all. */
export class PanelPlacesStore {
  static readonly key = 'notrecode.panel.places'

  private static readonly store = deviceStore(PanelPlacesStore.key, PanelPlaces, {})

  /** What this browser kept; none when nothing is kept, the storage is refused or the value is not ours. */
  static readonly read = (): PanelPlaces => PanelPlacesStore.store.read()

  /** The place to open `kind` in: where this device last put it, or `undefined` for the kind's declared `opensIn`. */
  static readonly remembered = (kind: string): PanelPlacement | undefined => PanelPlacesStore.store.read()[kind]

  /**
   * Where the kind sits in the layout now, the focused instance first: what a person's move made it. `undefined` when no
   * panel of the kind is open, so a plain open has nothing of theirs to record.
   */
  static readonly openPlace = (layout: Layout, kind: string, focused: string): PanelPlacement | undefined => {
    const panels = Object.values(layout.panels).filter(panel => panel.kind === kind)
    const shown = panels.find(panel => panel.id === focused) ?? panels[0]
    return shown === undefined ? undefined : placeIn(layout, shown.id)
  }

  /** Where one open panel sits: a dock side, the bottom panel, the main area or its split; `undefined` when floating. */
  static readonly placeOf = placeIn

  /** Puts `kind` in `place`, every other kind's own place untouched (two kinds never share a row). */
  static readonly remember = (input: { readonly kind: string; readonly place: PanelPlacement }): void => {
    PanelPlacesStore.store.write({ ...PanelPlacesStore.store.read(), [input.kind]: input.place })
  }

  /** Records where the layout's focused tab stands for its kind, unless it is `skip` (a thread) or floats. */
  static readonly rememberFocused = (layout: Layout, skip: string): void => {
    const group = layout.active === null ? undefined : layout.groups[layout.active]
    const panel = group === undefined ? undefined : layout.panels[group.active]
    if (panel === undefined || panel.kind === skip) return
    const place = placeIn(layout, panel.id)
    if (place !== undefined && PanelPlacesStore.remembered(panel.kind) !== place) PanelPlacesStore.remember({ kind: panel.kind, place })
  }

  /** Forgets `kind`: its next open goes where its view declares. Every other kind keeps its place. */
  static readonly forget = (kind: string): void => {
    const kept: Record<string, PanelPlacement> = {}
    for (const [each, place] of Object.entries(PanelPlacesStore.store.read())) if (each !== kind) kept[each] = place
    PanelPlacesStore.store.write(kept)
  }
}
