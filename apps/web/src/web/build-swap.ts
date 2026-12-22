import { Schema } from 'effect'
import { pageRegistry } from './shell/page-registry.ts'
import { type PluginTable, type Tables, ViewTables } from './view-tables.ts'

/**
 * The swap itself (`build-skew.ts`), a chunk of its own: the page loads it only when its connection came back or a
 * chunk failed, never at boot. It reads the served manifest (`../view-manifest.ts`), swaps the stylesheet and the drawn
 * views that changed when the shell is the page's own, or answers `update` for the prompt.
 */

const ViewManifest = Schema.Struct({
  build: Schema.String,
  shell: Schema.String,
  stylesheet: Schema.NullOr(Schema.String),
  views: Schema.Record(Schema.String, Schema.String),
})
type ViewManifest = typeof ViewManifest.Type

const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(ViewManifest))

const decoded = (text: string | undefined): ViewManifest | undefined => {
  const manifest = text === undefined ? undefined : decodeManifest(text)
  return manifest?._tag === 'Some' ? manifest.value : undefined
}

/** A served build's table: the fixed name, with the build's id in the query so the browser fetches it anew. */
const servedUrl = (options: { readonly file: string; readonly build: string }) => `/views/${options.file}?build=${encodeURIComponent(options.build)}`

/** The same source built again, so the same shape; checked by the export the page calls, never assumed. */
const servedPlugins = (build: string): Promise<PluginTable> =>
  import(/* @vite-ignore */ servedUrl({ file: 'plugin-islands.js', build })).then((module: { readonly pluginIslands?: PluginTable }) => {
    if (module.pluginIslands === undefined) throw new Error('the served plugin table has no pluginIslands')
    return module.pluginIslands
  })

/** The tables of the build `build` serves, fetched once so a swap and the loads after it share them. */
const servedTables = (build: string): Tables => {
  const plugins = servedPlugins(build)
  return { plugins: () => plugins }
}

/**
 * The stylesheet the page links now: `undefined` while it is its own build's. A swap that only reached the stylesheet (a
 * new shell) leaves the page on its own build's views, so the build it runs no longer names the stylesheet it shows.
 */
let linkedStylesheet: string | null | undefined

/** How many times a stylesheet is linked before the swap gives up, and the wait before each retry (times the attempt). */
const stylesheetAttempts = 3
const stylesheetRetryMs = 250

/**
 * One stylesheet linked and loaded, linked again after a failure (a server that was still taking over, a dropped
 * connection) up to `stylesheetAttempts` times. A link that failed is removed: left in the head, a later look would take
 * it for the loaded stylesheet.
 */
const linkStylesheet = (href: string, attempt = 1): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const next = document.createElement('link')
    next.rel = 'stylesheet'
    next.href = href
    next.addEventListener('load', () => resolve())
    next.addEventListener('error', () => {
      next.remove()
      reject(new Error(`the stylesheet ${href} did not load`))
    })
    document.head.append(next)
  }).catch((error: unknown) =>
    attempt >= stylesheetAttempts
      ? Promise.reject(error)
      : new Promise<void>(resolve => setTimeout(resolve, stylesheetRetryMs * attempt)).then(() => linkStylesheet(href, attempt + 1)),
  )

/**
 * The new stylesheet linked and loaded before the one the page links now (`linkedStylesheet`, else `own`) goes, so no
 * frame draws a view without its rules.
 */
const swapStylesheet = (own: string | null, to: string | null): Promise<void> => {
  const from = linkedStylesheet === undefined ? own : linkedStylesheet
  if (to === null || from === to) return Promise.resolve()
  const old = from === null ? null : document.querySelector(`link[rel="stylesheet"][href="/${from}"]`)
  const swapped = () => {
    old?.remove()
    linkedStylesheet = to
  }
  // Already linked by an earlier look at this build: only the link it replaces goes.
  if (document.querySelector(`link[rel="stylesheet"][href="/${to}"]`) !== null) return Promise.resolve(swapped())
  return linkStylesheet(`/${to}`).then(swapped)
}

/** Loads one changed view from the new build's table, so its drawn body is replaced only by one that loaded. */
const preload = (tables: Tables, key: string): Promise<void> => {
  const name = key.slice(key.indexOf(':') + 1)
  return tables.plugins().then(table => {
    const load = Object.hasOwn(table, name) ? table[name] : undefined
    if (load === undefined) throw new Error(`the new build has no island ${name}`)
    return load().then(() => undefined)
  })
}

export type Outcome = 'current' | 'swapped' | 'update'

/** The build this page runs since its last swap; `undefined` until it swapped once (its own build is the boot read). */
let swappedTo: ViewManifest | undefined

/**
 * The module preload hints linked so far. A hinted chunk is loaded once and never unloaded, and an older build's hints are
 * never needed again: without removing them, every swap left one more `<link rel=modulepreload>` in the head.
 */
const preloadHints = (): ReadonlyArray<HTMLLinkElement> => [...document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]')]

/**
 * One look at the served build. `own` is the page's build's manifest as the server answered it at boot (`undefined`
 * when it already served another build then: the page cannot tell which views it has, so a newer build asks for the
 * reload); `served` is what it answers now.
 */
export const look = (options: {
  readonly ownBuild: string | undefined
  readonly own: string | undefined
  readonly served: string | undefined
}): Promise<Outcome> => {
  const served = decoded(options.served)
  const booted = decoded(options.own)
  const own = swappedTo ?? (booted?.build === options.ownBuild ? booted : undefined)
  if (served === undefined) return Promise.resolve('current')
  // The build the page runs again (an edit undone): its stylesheet comes back too, wherever an earlier look left it.
  const current = () =>
    swapStylesheet(served.stylesheet, served.stylesheet).then(
      () => 'current' as const,
      () => 'update' as const,
    )
  if (own === undefined) return served.build === options.ownBuild ? current() : Promise.resolve('update')
  if (served.build === own.build) return current()
  if (own.shell !== served.shell) {
    // The stylesheet is not module state: it can reach this page even when the JS that changed cannot be swapped (a design
    // token edit renames the shared tokens chunk, so the shell moved). The rules and tokens the person sees update now; the
    // prompt still offers the reload the new shell needs.
    return swapStylesheet(own.stylesheet, served.stylesheet).then(
      () => 'update' as const,
      () => 'update' as const,
    )
  }
  const tables = servedTables(served.build)
  const drawn = Object.keys(served.views).filter(key => own.views[key] !== served.views[key] && ViewTables.drawnBy(key).length > 0)
  // The hints this build linked: the swap brings its own, and these are dead the moment it lands.
  const replaced = preloadHints()
  return Promise.all([tables.plugins(), swapStylesheet(own.stylesheet, served.stylesheet), ...drawn.map(key => preload(tables, key))]).then(
    () => {
      ViewTables.adopt(tables)
      swappedTo = served
      for (const link of replaced) link.remove()
      for (const key of drawn) for (const layoutKey of ViewTables.drawnBy(key)) pageRegistry.reload(layoutKey)
      return 'swapped' as const
    },
    // The page keeps the views it draws, from its own build, and asks for the reload that brings the new one.
    () => 'update' as const,
  )
}
