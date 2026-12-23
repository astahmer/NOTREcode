import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { sharingScratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre comments` (multiplayer M7): the generated commands for people's comments on a message, with their render specs.
 * `NOTRECODE_SCREENSHOTS=1` writes `artifacts/comments-{add,list,resolve}.txt`.
 */

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Listed = Schema.fromJsonString(Schema.Struct({ comments: Schema.Array(Schema.Struct({ id: Schema.String })) }))

describe('notre comments', () => {
  it.live(
    'add starts a discussion on a message and replies in it, list prints them, resolve answers the discussion',
    () =>
      Effect.gen(function* () {
        const dirs = yield* sharingScratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const thread = Schema.decodeUnknownSync(Created)((yield* notre('ops', 'run', 'threads.create', '{"title":"Review"}', '--json')).stdout).id
        const message = Schema.decodeUnknownSync(Created)(
          (yield* notre('ops', 'run', 'messages.send', JSON.stringify({ thread, parts: [{ _tag: 'Text', text: 'Use a queue for the retries' }] }), '--json'))
            .stdout,
        ).id
        const ids: Array<string> = [thread, message]
        const record = (name: string, args: ReadonlyArray<string>, output: string) =>
          recordOutput({
            directory: 'apps/cli/artifacts',
            name,
            command: `notre ${args.map(arg => (/\s/u.test(arg) ? `'${arg}'` : arg)).join(' ')}`,
            text: output,
            replace: [
              [dirs.home, '<home>'],
              [dirs.project, '<project>'],
              ...ids.flatMap((id, index) => [[id, `<id${String(index + 1)}>`] as const, [id.slice(0, 8), `<id${String(index + 1)}>`] as const]),
            ],
          })

        const addArgs = ['comments', 'add', thread, '--message', message, '--text', 'why not a lock?']
        const added = yield* notre(...addArgs)
        assert.isTrue(added.success, added.output)
        const comment = Schema.decodeUnknownSync(Listed)((yield* notre('comments', 'list', thread, '--json')).stdout).comments[0]?.id ?? ''
        ids.push(comment)
        yield* record('comments-add', ['comments', 'add', '<id1>', '--message', '<id2>', '--text', 'why not a lock?'], added.output)
        const reply = yield* notre('comments', 'add', thread, '--message', message, '--text', 'a lock blocks the loop', '--reply-to', comment)
        assert.isTrue(reply.success, reply.output)
        ids.push(Schema.decodeUnknownSync(Listed)((yield* notre('comments', 'list', thread, '--json')).stdout).comments[1]?.id ?? '')

        const listed = yield* notre('comments', 'list', thread)
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, 'why not a lock?')
        assert.include(listed.stdout, 'a lock blocks the loop')
        yield* record('comments-list', ['comments', 'list', '<id1>'], listed.output)

        const resolved = yield* notre('comments', 'resolve', thread, '--comment', comment, '--resolved', 'true')
        assert.isTrue(resolved.success, resolved.output)
        assert.include(resolved.stdout, 'why not a lock?', 'resolve answers the discussion’s first comment')
        yield* record('comments-resolve', ['comments', 'resolve', '<id1>', '--comment', '<id3>', '--resolved', 'true'], resolved.output)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Six in-process boots of the full CLI profile with the comments' SQLite table.
    30_000,
  )
})
