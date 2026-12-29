import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path } from 'effect'
import { runCliIn, runMainIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

/** An invented task id in the shape `sharedWork.preview` accepts. It is never on any board, so preview refuses it. */
const unknownTask = 'ab12cd34'

/**
 * `notre shared-work` on the CLI channel, on a scratch home: the seven commands, the refusals a person sees before any
 * connection exists, the origin refusal, and the two switches. Each output is recorded under `plugins/shared-work/artifacts/`
 * with `NOTRECODE_SCREENSHOTS=1`, and asserted otherwise. No token is ever read: no connection is saved, and the one
 * connect attempt is refused on its address before the installation token is looked up.
 */
describe('notre shared-work', () => {
  it.live(
    'lists its seven commands, refuses a missing connection, a non-HTTPS origin and an unknown task, and follows the two switches',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const record = (name: string, args: ReadonlyArray<string>, text: string) =>
          recordOutput({
            directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
            name,
            command: `notre ${args.map(arg => (arg.includes(' ') || arg.includes('`') ? `'${arg}'` : arg)).join(' ')}`.replaceAll(dirs.root, '<tmp>'),
            text,
            replace: [[dirs.root, '<tmp>']],
          })
        // Through `runMainIn`, the binary's own rendering: a refusal's `error:` and `hint:` lines are part of the output.
        const shown = Effect.fn('shared-work cli step')(function* (name: string, args: ReadonlyArray<string>, expected: 'success' | 'refused') {
          const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args })
          assert.strictEqual(result.exitCode === 0, expected === 'success', `${args.join(' ')}\n${result.output}`)
          yield* record(name, args, result.output)

          return result.output
        })

        const help = yield* shown('shared-work-help', ['shared-work', '--help'], 'success')
        for (const verb of ['connect', 'disconnect', 'hand-in', 'list', 'preview', 'share', 'take']) assert.include(help, verb)
        assert.notMatch(help, /\b(invite|join)\b/iu)

        const unconnected = yield* shown('shared-work-list-unconnected', ['shared-work', 'list'], 'refused')
        assert.include(unconnected, 'Cannot read shared work.')
        assert.include(unconnected, 'secret alias')

        const origin = yield* shown(
          'shared-work-connect-refused',
          ['shared-work', 'connect', '--address', 'http://192.0.2.10', '--workspace', 'invented', '--alias', 'secret:TEST'],
          'refused',
        )
        assert.include(origin, 'Cannot read shared work.')

        const unknown = yield* shown('shared-work-preview-refused', ['shared-work', 'preview', '--ids', unknownTask], 'refused')
        assert.include(unknown, 'This selection cannot be shared.')
        assert.include(unknown, 'Public title and Public text')

        yield* notre('plugins', 'disable', 'workstream')
        const off = yield* shown('shared-work-workstream-off', ['shared-work', 'preview', '--ids', unknownTask], 'refused')
        assert.include(off, 'Workstreams is off')
        assert.include(off, 'notre plugins enable workstream')
        yield* notre('plugins', 'enable', 'workstream')

        yield* notre('plugins', 'disable', 'shared-work')
        const gone = yield* shown('shared-work-plugin-off', ['shared-work', 'list'], 'refused')
        assert.notInclude(gone, 'Cannot read shared work.')
        const board = yield* notre('workstream', 'board')
        assert.isTrue(board.success, board.output)
        yield* record('workstream-board-plugin-off', ['workstream', 'board'], board.output)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Each command boots the CLI runtime in-process: the start is the cost, not the checks.
    120_000,
  )
})
