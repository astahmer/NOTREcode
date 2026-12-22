import { Config, Effect, FileSystem, Option, Path } from 'effect'
import { checkout } from './testing-checkout.ts'
import { scrub, writeRecording } from './testing-scrub.ts'

/**
 * A recorded CLI output: golden rule 9. `directory` is the owner's `artifacts/`: absolute, or relative to the checkout root
 * (`apps/cli/artifacts`).
 */
export interface RecordedOutput {
  readonly directory: string
  readonly name: string
  readonly command: string
  readonly text: string
  readonly replace: ReadonlyArray<readonly [string, string]>
}

/**
 * Recorded CLI output (golden rule 9), written only with `NOTRECODE_SCREENSHOTS=1` so a normal run never rewrites the
 * committed samples. Ids, temp paths and timestamps become placeholders (`scrub`), so two recordings of the same session
 * are byte-identical.
 */
export const recordOutput = Effect.fn('output record')(function* (options: RecordedOutput) {
  const enabled = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none())))
  if (enabled !== '1') return
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.resolve((yield* checkout).root, options.directory)
  yield* fs.makeDirectory(directory, { recursive: true })
  const home = Option.getOrUndefined(yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none())))
  const written = scrub({ text: options.text, replace: options.replace, home })
  yield* writeRecording({ file: path.join(directory, `${options.name}.txt`), text: `$ ${options.command}\n${written}` })
})
