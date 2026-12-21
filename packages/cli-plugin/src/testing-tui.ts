import { registeredTuiBoot } from './testing-tui-registry.ts'

/**
 * The TUI test boot a plugin test drives: the real TUI loop (`runTui`, `tuiLoop`, `step`, `view`), its test terminal and
 * frames (`makeTestTerminal`, `makeFrames`), and the app's own modules and helpers, loaded from `apps/tui/test/tui-boot.ts`
 * by path. The contract is the `@notrecode/cli-plugin/testing/tui` subpath, so a plugin test drives the real app without
 * a dependency on the app (G6) or a cross-root path (G12).
 */
const bootModule = new URL('../../../apps/tui/test/tui-boot.ts', import.meta.url).href
await import(/* @vite-ignore */ bootModule)
const boot = registeredTuiBoot()
if (boot === undefined) {
  throw new Error(
    'no TUI test boot is registered for this test run: import `@notrecode/cli-plugin/testing/tui` from a checkout, whose `apps/tui/test/tui-boot.ts` registers one, or call `registerTuiBoot` first.',
  )
}

export const tuiLoop = boot.tuiLoop
export const loopFrame = boot.loopFrame
export const runTui = boot.runTui
export const TuiModel = boot.TuiModel
export const emptyField = boot.emptyField
export const TuiActions = boot.TuiActions
export const step = boot.step
export const view = boot.view
export const darkTheme = boot.darkTheme
export const ScreenRegistry = boot.ScreenRegistry
export const runCommand = boot.runCommand
export const Layout = boot.Layout
export const Canvas = boot.Canvas
export const Paint = boot.Paint
export const Text = boot.Text
export const Lists = boot.Lists
export const Slash = boot.Slash
export const Update = boot.Update
export const Timeline = boot.Timeline
export const timelineItems = boot.timelineItems
export const emptyLive = boot.emptyLive
export const makeTestTerminal = boot.makeTestTerminal
export const makeFrames = boot.makeFrames
export const scratchHome = boot.scratchHome
export const demoPlugin = boot.demoPlugin
export const makeRawDriver = boot.makeRawDriver
export const keyInput = boot.keyInput
export const frameMatching = boot.frameMatching
export const callsUntil = boot.callsUntil
export const atScratch = boot.atScratch
export const settledFrame = boot.settledFrame
export const sceneConnection = boot.sceneConnection
export const SceneIndex = boot.SceneIndex
export const SceneKernel = boot.SceneKernel
export const localConnection = boot.localConnection

export type Connection = import('../../../apps/tui/test/tui-boot.ts').Connection
export type Model = import('../../../apps/tui/src/app/model.ts').Model
export type Msg = import('../../../apps/tui/src/app/model.ts').Msg
export type Seen = import('../../../apps/tui/test/harness.ts').Seen
export type SceneIndexEntry = import('@notrecode/ui-scenes/discovery').SceneIndexEntry
export type TimelineRow = import('../../../apps/tui/src/app/timeline.ts').TimelineRow
export type Item = import('../../../apps/tui/src/app/timeline.ts').Item
export type TimelineInput = import('../../../apps/tui/src/app/timeline.ts').TimelineInput
