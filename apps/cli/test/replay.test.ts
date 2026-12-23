import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

/** One recorded command: the `$ …` line, its output, and the rendered `error:`/`hint:` lines when it failed. */
const line = (command: string, result: CliResult) =>
  [
    `$ ${command}`,
    ...(result.output.trimEnd() === '' ? [] : [result.output.trimEnd()]),
    ...(result.success || result.failure === undefined ? [] : [`error: ${result.failure.message}`, `hint: ${result.failure.hint}`]),
  ].join('\n')

/**
 * The two ways a `.notrereplay` a person was handed does not open: bytes that are not an archive at line 1, and an archive
 * written by another major version. Both have to name the file and the reason with a next step, never a decoder dump.
 */
const notRecordings = {
  garbage: 'not a .notrereplay\n',
  newer: `${JSON.stringify({ kind: 'manifest', formatVersion: '9.0' })}\n`,
} as const

describe('notre replay: the CLI player', () => {
  live(
    'a bare group prints its two verbs, and a file that is not a recording says which line or version refused it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const at = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const recorded: Array<string> = []
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result = yield* at(args)

            recorded.push(line(`notre ${args.map(arg => arg.replace(dirs.root, '<scratch>')).join(' ')}`, result))
            return result
          })

        // A bare group is its help, with both verbs a person can run from here.
        const group = yield* notre(['replay'])
        assert.isTrue(group.success)
        assert.include(group.output, 'USAGE')
        assert.match(group.output, /record {4}Run the full-screen TUI with the session recorded/u)
        assert.match(group.output, /play {6}Open a \.notrereplay in the TUI player/u)

        // A path that is not there names the file, exits 4 (a missing target) and says how to get one.
        const missing = yield* notre(['replay', 'play', dirs.file('documents.notrereplay')])
        assert.isFalse(missing.success)
        assert.strictEqual(missing.exitCode, 4)
        assert.match(missing.failure?.message ?? '', /documents\.notrereplay does not exist$/u)
        assert.match(missing.failure?.hint ?? '', /`notre replay record`/u)

        // Bytes that are not NDJSON stop at the line, not at a stack.
        const garbage = dirs.file('garbage.notrereplay')
        yield* dirs.writeFile(garbage, notRecordings.garbage)
        const malformed = yield* notre(['replay', 'play', garbage])
        assert.isFalse(malformed.success)
        assert.strictEqual(malformed.exitCode, 1)
        assert.match(malformed.failure?.message ?? '', /garbage\.notrereplay is not a readable recording: the line is not JSON$/u)
        assert.match(malformed.failure?.hint ?? '', /^Line 1 of the recording is not a \.notrereplay v1 line/u)

        // A recording from another major version is refused by version, with the re-record path.
        const newer = dirs.file('newer.notrereplay')
        yield* dirs.writeFile(newer, notRecordings.newer)
        const unsupported = yield* notre(['replay', 'play', newer])
        assert.isFalse(unsupported.success)
        assert.strictEqual(unsupported.exitCode, 1)
        assert.match(unsupported.failure?.message ?? '', /newer\.notrereplay needs a build that reads formatVersion "9\.0"$/u)
        assert.match(unsupported.failure?.hint ?? '', /written by another major version/u)

        // Golden rule 9: the CLI surface keeps a transcript a person can read, regenerated with NOTRECODE_SCREENSHOTS=1.
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'replay-cli',
          command: 'notre replay (bare) / replay play <a file that is not a recording> (one session)',
          text: recorded.join('\n\n'),
          replace: [[dirs.root, '<scratch>']],
        })
      }),
    // Four one-shot CLI boots: ~2 s alone, more when the shared machine is loaded.
    60_000,
  )
})
