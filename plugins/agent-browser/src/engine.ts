import { contribute, type EachContribution } from '@notrecode/kernel/contribution'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect } from 'effect'
import { type BrowserEngine, browserEngineOpen, type BrowserEngineTarget, browserEngines, BrowserRefused } from './contracts.ts'

/** A browser another plugin adds: its row in `browser.engines`, and where it is when a thread opens in it. */
export interface EngineAdapter {
  readonly info: BrowserEngine
  readonly open: Effect.Effect<BrowserEngineTarget, BrowserRefused>
}

/** An engine that is listed but cannot open yet: it refuses with the hint `info` carries. */
export const engineNotReady = (info: BrowserEngine): EngineAdapter => ({
  info,
  open: Effect.fail(
    new BrowserRefused({
      message: `${info.label} is not set up`,
      hint: info.hint ?? 'Finish the setup of the plugin that adds it, or open the thread in another browser: `notre browser engines` lists them.',
    }),
  ),
})

/**
 * The contributions that add a browser: its row, and the engine seam's impl matched on its name. They apply only while
 * the Browser plugin is loaded, so a plugin that adds one boots on its own.
 */
export const registerEngine = ({ info, open }: EngineAdapter): ReadonlyArray<EachContribution> =>
  [
    contribute(browserEngines).finalize({
      name: `engine-${info.engine}`,
      map: listed => Effect.succeed({ ...listed, engines: [...listed.engines, info] }),
    }),
    contribute(browserEngineOpen).impl({ name: info.engine, match: { keys: [info.engine] }, run: () => open }),
  ].map(whenLoaded)
