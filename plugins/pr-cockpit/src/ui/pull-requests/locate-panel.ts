import { Mount } from '@effect/ui'
import { Effect } from 'effect'

/**
 * The layout keeps a placed rail tab after the kind stops asking for one (`PanelKind.rail`), and a press on a rail tab
 * only activates it, never reading `opensIn`. NOTREcode draws each sidebar's panes inside an element marked
 * `data-wb-dock` and tells an island nothing else about where it is drawn.
 */
export const LocatePanel = Mount.make('LocatePanel', { args: {} }, (page: HTMLElement) =>
  Effect.sync(() => ({ inSidebar: page.closest('[data-wb-dock]') !== null })),
)
