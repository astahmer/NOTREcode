import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

/**
 * One scripted turn, one line of text: a chat finishes without parking on a tool approval, so the only thing these tests
 * read is the thread the command created.
 */
const script = JSON.stringify([{ text: ['OK.'], usage: { inputTokens: 4, outputTokens: 1 } }])

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const Listed = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })) })

/** The threads one home holds, as `notre threads list --json` prints them: the proof of what the thread is titled. */
const threadsOf = (dirs: { readonly home: string; readonly project: string }, env: Record<string, string>) =>
  Effect.gen(function* () {
    const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list', '--json'], env, terminal: true })

    assert.isTrue(listed.success, listed.output)
    return Schema.decodeUnknownSync(Schema.fromJsonString(Listed))(listed.stdout).threads
  })

describe.concurrent('chat --title', () => {
  live(
    'notre chat new --title names the thread, not the first line of the message',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, script)
        const chat = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['chat', 'new', '# Run header\nbody', '--title', 'feat(tui): show the health screen'],
          env,
        })
        assert.isTrue(chat.success, chat.output)
        const threads = yield* threadsOf(dirs, env)
        assert.lengthOf(threads, 1)
        assert.strictEqual(threads[0]?.title, 'feat(tui): show the health screen')
      }),
    // One CLI boot plus a scripted turn; the ticket's own chat boots were measured at a few seconds each.
    30_000,
  )

  live(
    'without --title the thread keeps the first line of the message',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, script)
        const chat = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat', 'new', '# Run header\nbody'], env })
        assert.isTrue(chat.success, chat.output)
        const threads = yield* threadsOf(dirs, env)
        assert.lengthOf(threads, 1)
        assert.strictEqual(threads[0]?.title, '# Run header')
      }),
    30_000,
  )

  live(
    '--title on an existing thread is refused, naming the command that renames one',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, script)
        const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'first'], env })
        assert.isTrue(created.success, created.output)
        const thread = created.stdout.trim().split('\n')[0] ?? ''
        assert.match(thread, /^[0-9a-f-]{36}$/u, `threads new printed an id: ${created.output}`)

        const refused = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat', thread, 'more', '--title', 'x'], env })
        assert.isFalse(refused.success, refused.output)
        assert.strictEqual(refused.failure?.code, 'invalid_value')
        assert.include(refused.failure?.hint ?? '', `notre threads rename ${thread}`)
        const threads = yield* threadsOf(dirs, env)
        assert.strictEqual(threads[0]?.title, 'first', 'the refused command renamed nothing')
      }),
    30_000,
  )
})
