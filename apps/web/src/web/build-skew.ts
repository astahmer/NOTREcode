import { Effect, Queue, Stream } from 'effect'

/**
 * A page that outlives its build. `notre serve` restarted on a new build serves new content-hashed chunks and none of the
 * old ones. The served build describes itself in `/views/manifest.json` (`../view-manifest.ts`): its shell, its
 * stylesheet and each view behind a view table. When the shell is the page's own, the page swaps in place
 * (`build-swap.ts`), the way Vite's HMR stops at a module that accepts its update and Linear or Figma ship a client: the
 * stylesheet first (atomic, so the new one only adds rules), then the views that changed, each loaded from the new build
 * before its drawn body goes (make-before-break, `Registry.reload`); the address, the layout and the drafts never move.
 * When the shell changed, or a view cannot load from the new build, nothing is swapped and the page needs a reload:
 * with `web.reloadOnUpdate` it reloads at a moment that loses nothing (`reload-moment.ts`), otherwise "Reload to update"
 * in the shell's bar lets the person choose it.
 */

/** The build this page was served with; a page from a dev server has none and never swaps. */
const ownBuild = document.querySelector('meta[name="notrecode-build"]')?.getAttribute('content') ?? undefined

/**
 * The manifest the server answers now, as text; `undefined` when it answers none (a dev server, a dropped connection).
 * `no-cache` revalidates every look, so an unchanged build answers 304 and only a new one sends its bytes.
 */
const servedManifest = (): Promise<string | undefined> =>
  fetch('/views/manifest.json', { cache: 'no-cache', credentials: 'same-origin' })
    .then(response => (response.ok ? response.text() : undefined))
    .catch(() => undefined)

/** The page's own build's manifest, read once at boot while the server still serves it; decoded only when needed. */
const own: Promise<string | undefined> = ownBuild === undefined ? Promise.resolve(undefined) : servedManifest()

/** Whoever draws the "Reload to update" prompt: the shell's bar. */
const listeners = new Set<() => void>()
let updateReady = false
/** The server refused one of this page's operation contracts: only a reload brings the matching code, whatever the manifest says. */
let contractsDrifted = false
/**
 * This page asked for the restart (the Update panel's Restart server): the person picked the moment, so the reload the
 * restarted server needs happens by itself on the reconnect after it (owner 2026-12-18: "Server updated" stayed after a
 * restart from the UI, which restarts the server but not the page). Only that one reconnect: a later one offers again.
 */
let restartAsked = false
/** The update was found on coming back from a drop, so it may reload a tab in front of the person (`reload-moment.ts`). */
let foundAfterOutage = false

/**
 * Every look at the served build and every refused call offers the reload. The bar's Later puts the card off, never the
 * fact that this page's code and the server's contracts differ: a page holding refused calls has no other way to the
 * build that matches, so the next offer has to reach it again.
 */
const announceUpdate = () => {
  updateReady = true
  for (const listener of listeners) listener()
}

type Outcome = 'current' | 'swapped' | 'update'

/**
 * Every look reads the served build again, also once the prompt is up: a later build can bring the page's own back (an edit
 * undone), or a stylesheet that still swaps in place.
 */
const look = async (): Promise<Outcome> => {
  if (contractsDrifted) return 'update'
  const [booted, served] = await Promise.all([own, servedManifest()])
  // The swap's chunk is shell code: a build that dropped it has a new shell, which the prompt covers.
  const outcome = await import('./build-swap.ts').then(
    swap => swap.look({ ownBuild, own: booted, served }),
    (): Outcome => (served === undefined ? 'current' : 'update'),
  )
  if (outcome === 'update') announceUpdate()
  else updateReady = contractsDrifted
  return outcome
}

/** Concurrent looks (a reconnect and a failed chunk at once) share one. */
let inFlight: Promise<Outcome> | undefined
const checked = Effect.promise(() => {
  inFlight ??= look().finally(() => {
    inFlight = undefined
  })
  return inFlight
})

export const BuildSkew = {
  /**
   * What a failed lazy import does instead of showing its error: `retry` the same import when the served build is this
   * page's own (a dropped connection) or the page swapped onto it, or wait (`reloading`) while the prompt asks for the
   * reload a changed shell needs.
   */
  recoverLoad: (): Effect.Effect<'retry' | 'reloading'> => Effect.map(checked, outcome => (outcome === 'update' ? 'reloading' : 'retry')),
  /**
   * The server answers another contract for an operation this page calls (`ProtocolError` `contract`): a newer server
   * took over. The page keeps what it drew and the bar offers the reload, which loads the server's own build.
   */
  contractDrift: Effect.sync(() => {
    contractsDrifted = true
    announceUpdate()
  }),
  /** This page calls `serve.restart`: the reconnect after it reloads instead of offering (`ok: false` when the call failed). */
  restartAsked: (ok: boolean): Effect.Effect<void> =>
    Effect.sync(() => {
      restartAsked = ok
    }),
  /**
   * After the connection came back: the server may have restarted on a new build, so check before anything fails. A
   * restart this page asked for reloads at once when the page cannot run on the server that took over.
   */
  afterReconnect: Effect.flatMap(checked, outcome =>
    Effect.sync(() => {
      const reload = restartAsked && outcome === 'update'
      restartAsked = false
      if (reload) globalThis.location.reload()
    }),
  ),
  /**
   * The connection came back from a drop: the server may have restarted on a new build while it was down. Marked before
   * the look announces, so the wait it starts already knows.
   */
  afterOutage: Effect.suspend(() => {
    foundAfterOutage = true
    return Effect.map(checked, outcome => {
      if (outcome !== 'update') foundAfterOutage = false
    })
  }),
  /** Whether the pending update was found on coming back from a drop. */
  foundAfterOutage: (): boolean => foundAfterOutage,
  /** Vite reports every failed chunk preload, the shell's own lazy imports included, as `vite:preloadError`. */
  watchPreloadErrors: (): void => {
    globalThis.addEventListener('vite:preloadError', () => void Effect.runFork(checked))
  },
  /** One element each time a newer build needs a reload; the shell's bar offers it. */
  updates: Stream.callback<true>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = () => void Queue.offerUnsafe(queue, true)
        listeners.add(listener)
        if (updateReady) listener()
        return listener
      }),
      listener => Effect.sync(() => listeners.delete(listener)),
    ),
  ),
}
