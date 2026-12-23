import { type Browser, type BrowserType, chromium, firefox, webkit } from '@playwright/test'
import { Effect, type Scope } from 'effect'

/**
 * The engine every browser test launches: `NOTRECODE_BROWSER=chromium|webkit|firefox`, Chromium when it is unset, so one
 * suite runs on the other two without a test choosing (plans/17 AT4, RL3, SR2 —
 * `verification/src/checks/browser-engines.ts`). A value none of the three names is an error, not a silent Chromium run.
 */
const engines = new Map<string, BrowserType>([
  ['chromium', chromium],
  ['webkit', webkit],
  ['firefox', firefox],
])

const requestedEngine = globalThis.process?.env.NOTRECODE_BROWSER ?? 'chromium'

const chosenEngine = engines.get(requestedEngine)

if (chosenEngine === undefined) throw new Error(`NOTRECODE_BROWSER=${requestedEngine} is not one of chromium, webkit, firefox`)

/** The engine's name and the Playwright type it launches: a test that must know reads the name, never the env var. */
export const engine = { name: requestedEngine, type: chosenEngine }

/** The chosen engine, closed with the scope; `args` are the browser's own flags (`webmcpBrowser`, a host resolver rule). */
export const launchBrowser = (options: { readonly args?: ReadonlyArray<string> | undefined } = {}) =>
  Effect.acquireRelease(
    Effect.promise(() => engine.type.launch({ args: [...(options.args ?? [])] })),
    browser => Effect.promise(() => browser.close()),
  )

/** The one browser this worker keeps between sessions, by its flags, and how many sessions hold it now. */
interface KeptBrowser {
  readonly flags: string
  readonly opened: Promise<Browser>
  holders: number
}
let kept: KeptBrowser | undefined

/**
 * The worker's browser, launched by its first session and kept for the next one: a session's pages live in browser
 * contexts of their own, which share no cookie, storage, cache or service worker, and the session closes them. A session
 * that wants other flags while this one is held gets a browser of its own; the browser ends with the worker.
 */
export const workerBrowser = (options: { readonly args?: ReadonlyArray<string> | undefined } = {}): Effect.Effect<Browser, never, Scope.Scope> =>
  Effect.suspend(() => {
    const flags = JSON.stringify(options.args ?? [])
    if (kept !== undefined && kept.flags !== flags && kept.holders > 0) return launchBrowser(options)
    return Effect.acquireRelease(
      Effect.promise(async () => {
        // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: `kept` is replaced below, `last` is then closed.
        const last = kept
        const usable = last !== undefined && last.flags === flags && (last.holders > 0 || (await last.opened).isConnected()) ? last : undefined
        const held = usable ?? { flags, opened: engine.type.launch({ args: [...(options.args ?? [])] }), holders: 0 }
        kept = held
        held.holders += 1
        if (usable === undefined) await last?.opened.then(browser => browser.close())
        return { held, browser: await held.opened }
      }),
      // A context a test opened by itself (`page.context().browser()`) goes with the last session that could have.
      ({ held, browser }) =>
        Effect.promise(async () => {
          held.holders -= 1
          if (held.holders === 0) await Promise.all(browser.contexts().map(context => context.close()))
        }),
    ).pipe(Effect.map(({ browser }) => browser))
  })
