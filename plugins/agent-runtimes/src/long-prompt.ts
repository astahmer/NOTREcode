import type { ExternalProtocol } from '@notrecode/agent-runtime-contracts/protocol'
import { Effect, type FileSystem, type Path } from 'effect'

/** Linux refuses one launch argument of 128 KiB, macOS a whole command line of 1 MiB; the rest of the command stays far below the gap. */
const longestArgumentBytes = 100_000

/** A message longer than the command line of a CLI that takes its prompt as an argument. */
export class LongPrompt {
  /** Whether this protocol's command line cannot carry `prompt`. A CLI that reads it on stdin or on a session always can. */
  static tooLongFor(protocol: Pick<ExternalProtocol, 'stdin' | 'promptOnSession'>, prompt: string): boolean {
    // A character is at most three UTF-8 bytes per UTF-16 unit, so a short prompt is never encoded.
    if (prompt.length * 3 <= longestArgumentBytes || protocol.promptOnSession === true) return false

    return new TextEncoder().encode(prompt).length > longestArgumentBytes && protocol.stdin('') === null
  }

  /** Writes the prompt whole into `directory` and answers the short one that sends the agent to it. */
  static put(input: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly directory: string; readonly prompt: string }) {
    const file = input.path.join(input.directory, 'message.md')

    return input.fs
      .makeDirectory(input.directory, { recursive: true })
      .pipe(
        Effect.andThen(input.fs.writeFileString(file, input.prompt)),
        Effect.as(
          `The message for this turn is too long for a command line, so it is whole in the file ${file} (${input.prompt.length} characters). Read all of that file first, in parts if you need to, then do what it asks. If you stop before its end, say which part you did not read.`,
        ),
      )
  }
}
