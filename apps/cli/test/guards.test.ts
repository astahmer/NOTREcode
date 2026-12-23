import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'
import { Effect, Path, Schema } from 'effect'

/**
 * `notre guards` (plan 32 P7): the generated commands a person reads a stored guard with: list, get, eval and review.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/guards/artifacts/guards-{list,get,eval,review}.txt`.
 */

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

const spec = {
  objective: 'Every thread has a title.',
  reads: [{ as: 'page', op: 'threads.list', input: { localOnly: true }, complete: { _tag: 'Cursor', path: 'next' } }],
  scope: 'page.threads',
  satisfies: 'all',
  clauses: [{ path: 'item.title', matches: '\\S' }],
}

describe('notre guards', () => {
  it.live(
    'list, get, eval and review print a stored guard, its verdict and its clauses in words',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const directory = (yield* Path.Path).resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'guards', 'artifacts')
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const thread = yield* notre('ops', 'run', 'threads.create', '{"title":"Release notes"}', '--json')
        assert.isTrue(thread.success, thread.output)
        const created = yield* notre('ops', 'run', 'guards.create', JSON.stringify(spec), '--json')
        assert.isTrue(created.success, created.output)
        const id = Schema.decodeUnknownSync(Created)(created.stdout).id
        const record = (name: string, args: ReadonlyArray<string>, output: string) =>
          recordOutput({
            directory,
            name,
            command: `notre ${args.join(' ')}`,
            text: output,
            replace: [
              [dirs.home, '<home>'],
              [dirs.project, '<project>'],
              [id, '<guard>'],
              [id.slice(0, 8), '<guard>'],
            ],
          })

        const listed = yield* notre('guards', 'list')
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, 'Every thread has a title.')
        yield* record('guards-list', ['guards', 'list'], listed.output)

        const shown = yield* notre('guards', 'get', id)
        assert.isTrue(shown.success, shown.output)
        assert.include(shown.stdout, 'read page: threads.list')
        yield* record('guards-get', ['guards', 'get', '<guard>'], shown.output)

        const evaluated = yield* notre('guards', 'eval', id)
        assert.isTrue(evaluated.success, evaluated.output)
        assert.match(evaluated.stdout, /r1: met/u)
        yield* record('guards-eval', ['guards', 'eval', '<guard>'], evaluated.output)

        const reviewed = yield* notre('guards', 'review', id)
        assert.isTrue(reviewed.success, reviewed.output)
        assert.match(reviewed.stdout, /now met/u)
        yield* record('guards-review', ['guards', 'review', '<guard>'], reviewed.output)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Six in-process boots of the full CLI profile.
    60_000,
  )
})
