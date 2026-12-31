import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const Started = Schema.Struct({ id: Schema.String, title: Schema.String, runId: Schema.String })
const Messages = Schema.Struct({
  messages: Schema.Array(Schema.Struct({ parts: Schema.Array(Schema.Struct({ _tag: Schema.String, text: Schema.optionalKey(Schema.String) })) })),
})
const Mode = Schema.Struct({ mode: Schema.String })

const decode = <A>(schema: Schema.Codec<A, unknown>, text: string) => Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text)

/**
 * Owner round 37 (council: a first read-only task is the smoke test): once a folder is picked, setup offers Explain this
 * repo. One call opens a thread in that folder titled after the task, posts the request and starts the turn in plan
 * mode, so the first answer proves the account works and nothing in the project changes.
 */
describe('setup: Explain this project, the first task', () => {
  live(
    'opens a plan-mode thread with the request, and the account answers it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['A small CLI that greets people.'] }])
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })

        const started = yield* notre('--json', 'ops', 'run', 'onboarding.explainRepo', JSON.stringify({ wait: true }))
        assert.isTrue(started.success, started.output)
        const task = decode(Started, started.stdout)
        assert.strictEqual(task.title, 'Explain this project')

        const listed = yield* notre('--json', 'ops', 'run', 'messages.list', JSON.stringify({ thread: task.id }))
        assert.isTrue(listed.success, listed.output)
        const texts = decode(Messages, listed.stdout).messages.flatMap(message => message.parts.flatMap(part => (part.text === undefined ? [] : [part.text])))
        assert.match(texts[0] ?? '', /^Explain this repository/u, 'the request is the thread’s first message')
        assert.include(texts.join('\n'), 'A small CLI that greets people.', 'the account answered it')

        const mode = yield* notre('--json', 'ops', 'run', 'agent.mode', JSON.stringify({ threadId: task.id }))
        assert.isTrue(mode.success, mode.output)
        assert.strictEqual(decode(Mode, mode.stdout).mode, 'plan', 'a read-only task: plan mode changes nothing')
      }),
    60_000,
  )
})
