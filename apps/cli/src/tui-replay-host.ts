import type { TuiColorDepth, TuiLoopHostShape } from '@notrecode/cli-plugin/tui'
import { localInvocation } from '@notrecode/runtime'
import type { Connection } from '@notrecode/sdk/client'
import { Config, Effect, Option } from 'effect'
import { rawTerminal } from '@notrecode/tui/raw-terminal'

/**
 * The CLI's `TuiLoopHost` (`@notrecode/cli-plugin/tui`): the TUI loop as data, the live TUI on this kernel with a plugin's
 * taps, and the raw terminal, which only the shell may reach. `notre replay` (`@notrecode/replay-plugin`) records and
 * plays through it. The TUI loads when a plugin asks for the loop or a session, never when the CLI provides the host.
 */

const loadTui = Effect.promise(() => import('@notrecode/tui'))

const colorDepth: TuiLoopHostShape['colorDepth'] = Effect.fn('color depth')(function* (flag) {
  if (flag === 'truecolor' || flag === '256' || flag === '16' || flag === 'none') return flag
  const tui = yield* loadTui
  const names = ['NO_COLOR', 'COLORTERM', 'TERM'] as const

  return yield* Effect.forEach(names, name => Config.option(Config.String(name)).pipe(Effect.map(value => [name, Option.getOrUndefined(value)] as const))).pipe(
    Effect.map((values): TuiColorDepth => tui.detectColorDepth(Object.fromEntries(values))),
    Effect.orElseSucceed(() => tui.detectColorDepth({})),
  )
})

/** A plugin's tap hands the connection back opaque (the contract cannot name the SDK): this checks it still is one. */
const isConnection = (value: unknown): value is Connection =>
  typeof value === 'object' && value !== null && 'invoke' in value && 'stream' in value && 'invokeEncoded' in value && 'close' in value

const run: TuiLoopHostShape['run'] = options =>
  Effect.gen(function* () {
    const tui = yield* loadTui
    const participant = options.kernel.participant
    const project = options.kernel.project
    const live = tui.kernelConnection({ kernel: options.kernel.kernel, participant, invocation: () => localInvocation({ participant, project }) })
    const connection = options.taps.connection(live)
    if (!isConnection(connection)) return yield* Effect.die(new TypeError('a TUI tap returned something that is not a connection'))
    yield* tui.runTui({
      connection,
      color: options.color,
      mouse: options.mouse,
      input: tui.processInput,
      onMessage: options.taps.onMessage,
      onFrame: (frame, _model, bytes) => options.taps.onFrame(tui.loopFrame(frame, bytes)),
    })
  }).pipe(Effect.provide(rawTerminal))

export const tuiReplayHost: TuiLoopHostShape = {
  loop: Effect.map(loadTui, tui => tui.tuiLoop),
  run,
  colorDepth,
  withTerminal: effect => Effect.provide(effect, rawTerminal),
}
