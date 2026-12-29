import { defineCliCommand, Output, readInput } from '@notrecode/cli-plugin'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { outputCapAnswer } from '../output-cap.ts'
import { countEvent } from '../output-cap-counts.ts'

/**
 * `notre agent-runtimes output-cap <cap> <folder>`: the `PostToolUse` hook of a Claude Code turn with the output cap
 * (`McpGatewayServer`'s program, see `outputCapScript`). It reads the hook's JSON on stdin and writes the whole result
 * to a new 0600 file in `<folder>` before it answers; it prints the answer, or nothing when the result fits.
 */
export const outputCapCommand = defineCliCommand({
  args: Schema.Struct({
    cap: Schema.NumberFromString.annotate({ description: 'The cap in characters, from the session’s draw or the thread’s setting.' }),
    folder: Schema.String.annotate({ description: 'The folder of full texts of this session.' }),
  }),
  flags: Schema.Struct({}),
  run: ({ args }) =>
    Effect.gen(function* () {
      const out = yield* Output
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const stdin = yield* readInput('-').pipe(Effect.orElseSucceed(() => ''))
      const save = (text: string) =>
        Effect.gen(function* () {
          yield* fileSystem.makeDirectory(args.folder, { recursive: true, mode: 0o700 })
          const file = path.join(args.folder, `${WallClock.randomId()}.txt`)
          yield* fileSystem.writeFileString(file, text, { mode: 0o600, flag: 'wx' })
          // The folder is `<home>/output-cap/<thread>`: the count of cut results goes to that home.
          yield* countEvent(path.dirname(path.dirname(args.folder)), 'c').pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          )

          return file
        })
      const answer = yield* outputCapAnswer(stdin, { cap: args.cap, folder: args.folder }, save)

      if (answer !== undefined) yield* out.line(JSON.stringify(answer))
    }).pipe(Effect.withSpan('agent-runtimes output-cap')),
})
