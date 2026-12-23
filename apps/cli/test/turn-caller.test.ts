import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Ref = Schema.Struct({ id: Schema.String, kind: Schema.String })
const Sent = Schema.fromJsonString(Schema.Struct({ author: Ref, onBehalfOf: Schema.NullOr(Ref) }))

describe('a notre call from a turn shell', () => {
  it.live(
    "posts as the turn's agent (or the thread's own) on behalf of the owner, and as the owner outside a turn",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
          runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const thread = Schema.decodeUnknownSync(Created)((yield* notre(['ops', 'run', 'threads.create', '{"title":"Turn"}', '--json'])).stdout).id
        const send = (text: string, env: Readonly<Record<string, string>> = {}) =>
          Effect.map(notre(['ops', 'run', 'messages.send', JSON.stringify({ thread, parts: [{ _tag: 'Text', text }] }), '--json'], env), result =>
            Schema.decodeUnknownSync(Sent)(result.stdout),
          )

        const fromTurn = yield* send('from the turn', { NOTRE_THREAD_ID: thread, NOTRE_AGENT_ID: 'agent:executor' })
        assert.deepStrictEqual(fromTurn.author, { id: 'agent:executor', kind: 'agent' })
        assert.strictEqual(fromTurn.onBehalfOf?.id, 'local')

        const fromOwner = yield* send('from the owner')
        assert.deepStrictEqual(fromOwner.author, { id: 'local', kind: 'human' })
        assert.isNull(fromOwner.onBehalfOf)

        // An agent CLI's shell inherits the thread but not the agent: the thread's own agent posts.
        const threadOnly = yield* send('thread only', { NOTRE_THREAD_ID: thread })
        assert.strictEqual(threadOnly.author.kind, 'agent')
        assert.match(threadOnly.author.id, /^agent:/u)
        assert.strictEqual(threadOnly.onBehalfOf?.id, 'local')
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    60_000,
  )
})
