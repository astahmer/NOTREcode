import { Effect, Layer, PlatformError, Schema, Stdio, Stream } from 'effect'
import { makeOutput, Output } from '@notrecode/cli-plugin'
export { bufferedOutput, Output, render, renderElement } from '@notrecode/cli-plugin'
export type { OutputShape } from '@notrecode/cli-plugin'

/**
 * The half of the render context the process's own sink can prove: stdout and stderr are terminals independently, so a
 * command piped into `head` still draws progress, an approval or a hint on its terminal stderr. Width is not here
 * (`Stdio` has no columns) and neither is colour (it needs `NO_COLOR`, `TERM` and `--no-color`): `settingsFromArgs` folds
 * these two answers together with those into `CliSettingsShape`.
 */
export const sinkRenderContext: Effect.Effect<{ readonly stdoutIsTerminal: boolean; readonly stderrIsTerminal: boolean }, never, Stdio.Stdio> = Effect.gen(
  function* () {
    const stdio = yield* Stdio.Stdio

    return { stdoutIsTerminal: yield* stdio.stdoutIsTerminal, stderrIsTerminal: yield* stdio.stderrIsTerminal }
  },
)

const isEpipeCause = Schema.is(Schema.Struct({ code: Schema.Literal('EPIPE') }))

const isBrokenPipe = (error: PlatformError.PlatformError) => error.reason._tag === 'Unknown' && isEpipeCause(error.reason.cause)

/**
 * The real stdout sink. One sink for the process: `endOnDone` stays false, so a write never closes stdout. A reader that
 * went away (`notre backlog list | head -3`) ends the command like Ctrl-C does, quietly; any other write failure is a defect.
 */
export const stdioOutput: Layer.Layer<Output, never, Stdio.Stdio> = Layer.effect(
  Output,
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio

    const stdout = stdio.stdout()
    const stderr = stdio.stderr()
    const push = (sink: typeof stdout, text: string) =>
      text.length === 0
        ? Effect.void
        : Stream.run(Stream.make(text), sink).pipe(Effect.catch(error => (isBrokenPipe(error) ? Effect.interrupt : Effect.die(error))))
    return makeOutput(
      text => push(stdout, text),
      text => push(stderr, text),
    )
  }),
)
