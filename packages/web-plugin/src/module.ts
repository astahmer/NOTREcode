/**
 * The Effect UI half of the plugin UI API (docs/guide/plugin-author.md §4b): what a `Module` body draws with. The namespaces come from the page that imports the module, so a module bundles no
 * framework.
 */
import type { focusedThread } from './focused-thread.ts'
import type { IslandParams } from './island.ts'
import type { PanelUrl } from './url-state.ts'

export interface PluginModuleEffectUi {
  /** The whole of Effect's `Schema`, from a file of its own: the page's first load keeps only the schemas the page uses. */
  readonly Schema: typeof import('./module-schema.ts').Schema
  /** `@effect/ui`: `Component`, `Command`, `UiSchema`, the message and event unions a component is made of. */
  readonly ui: typeof import('@effect/ui')
  /** `@effect/ui/html`: `Html`, which builds the component and draws its view. */
  readonly html: typeof import('@effect/ui/html')
  /**
   * The page's kit parts a module draws with: `Popover`, the page's one popover, so a module's list keeps the page's
   * contract (a press outside or Escape closes it, the focus goes back to its trigger) instead of drawing its own. Only
   * the parts `module-kit.ts` names: the page loads those, not all of the kit.
   */
  readonly kit: typeof import('./module-kit.ts')
  /**
   * The page's `IslandParams` service: a slot item's input or a panel's params, as text (`{ threadId, callId }`). A
   * module holds no import of its own, so it reads them through this tag in a Command (`api.params.useSync(params => …)`).
   */
  readonly params: typeof IslandParams
  /**
   * The page's focused thread (`''` for none): `current()` now, `switches(toMessage)` each later one as a message for a
   * subscription. A status bar item follows it instead of a slot input, so a thread switch keeps the item mounted.
   */
  readonly focusedThread: typeof focusedThread
  /**
   * The page's typed URL state for a panel's shareable filter, sort and search: `api.urlState.make({ plugin, fields,
   * defaults })` declares them once; `read`, `write` and `changes` keep this panel's values under its own names.
   */
  readonly urlState: typeof PanelUrl
}

/**
 * The namespaces a module draws with, fetched on first use, so a page that opens no plugin module downloads none of them.
 */
export const loadPluginModuleEffectUi = (): Promise<PluginModuleEffectUi> =>
  Promise.all([
    import('@effect/ui'),
    import('@effect/ui/html'),
    import('./module-kit.ts'),
    import('./island.ts'),
    import('./focused-thread.ts'),
    import('./url-state.ts'),
    import('./module-schema.ts'),
  ]).then(([ui, html, kit, island, focused, url, schema]) => ({
    Schema: schema.Schema,
    ui,
    html,
    kit,
    params: island.IslandParams,
    focusedThread: focused.focusedThread,
    urlState: url.PanelUrl,
  }))
