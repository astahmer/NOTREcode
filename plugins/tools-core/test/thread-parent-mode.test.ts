import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsArchive, threadsCreate, threadsFork, threadsLink, threadsDelete } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type ApprovalMode, approvalsGetMode, approvalsSetMode } from '../src/contracts.ts'
import { approvalsPlugin } from '../src/index.ts'
import { agentIn, alice } from './harness.ts'

/** Stands in for the processes plugin's operation: the approval policy guards it by id. */
const processesStart = defineOperation({
  id: 'processes.start',
  kind: 'mutation',
  input: Schema.Struct({ command: Schema.String }),
  output: Schema.Struct({ started: Schema.Boolean }),
})
const processes = definePlugin({
  id: 'fixture-processes',
  version: '1.0.0',
  operations: [processesStart],
  setup: Effect.succeed([contribute(processesStart).impl({ name: 'fake', run: () => Effect.succeed({ started: true }) })]),
})

const cliIn = (thread: string): Invocation => ({
  participant: { id: 'mcp:claude-code', kind: 'mcp' },
  scope: { thread },
  correlationId: `cli-${thread}`,
})

/** An installation that asks for nothing, with one thread a person started. */
const scene = <A, E>(
  installation: ApprovalMode,
  body: (made: { readonly kernel: KernelShape; readonly lead: string }) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([threadsPlugin, processes, approvalsPlugin({ defaultMode: installation })])
    const lead = yield* kernel.invoke(threadsCreate, { title: 'lead' }).pipe(withInvocation(alice))
    return yield* body({ kernel, lead: lead.id })
  }).pipe(Effect.provide(SqlitePlatform.node({ filename: ':memory:' })), Effect.scoped, Effect.provide(NodeServices.layer))

const startedBy = (kernel: KernelShape, parent: string) =>
  Effect.map(kernel.invoke(threadsCreate, { title: 'sub' }).pipe(withInvocation(agentIn(parent))), thread => thread.id)

const set = (kernel: KernelShape, thread: string, mode: ApprovalMode | null) =>
  kernel.invoke(approvalsSetMode, { level: 'thread', id: thread, mode }).pipe(withInvocation(alice))

const asks = (kernel: KernelShape, as: Invocation) =>
  Effect.map(Effect.exit(kernel.invoke(processesStart, { command: 'serve' }).pipe(withInvocation(as))), exit => {
    if (exit._tag === 'Success') return false
    assert.include(JSON.stringify(exit.cause), 'ApprovalRequired')
    return true
  })

describe('the approval mode of a thread started from another', () => {
  it.live('follows its parent at each call, both ways, through every level', () =>
    scene('full-access', ({ kernel, lead }) =>
      Effect.gen(function* () {
        const child = yield* startedBy(kernel, lead)
        const grandchild = yield* startedBy(kernel, child)
        assert.isFalse(yield* asks(kernel, agentIn(grandchild)), 'nobody asks yet')

        yield* set(kernel, lead, 'ask')
        for (const thread of [lead, child, grandchild]) {
          assert.isTrue(yield* asks(kernel, agentIn(thread)), 'an agent')
          assert.isTrue(yield* asks(kernel, cliIn(thread)), 'a command-line agent')
        }
        assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, { thread: grandchild }).pipe(withInvocation(alice)), { mode: 'ask', source: 'parent' })

        yield* set(kernel, lead, null)
        assert.isFalse(yield* asks(kernel, agentIn(grandchild)), 'the parent asks no more')
      }),
    ),
  )

  it.live('still asks what the threads above it ask when one of them is deleted, and nothing runs once the way up breaks off', () =>
    scene('full-access', ({ kernel, lead }) =>
      Effect.gen(function* () {
        const remove = (thread: string) =>
          Effect.gen(function* () {
            yield* kernel.invoke(threadsArchive, { thread })
            assert.deepStrictEqual((yield* kernel.invoke(threadsDelete, { threads: [thread], confirm: true })).purged, [thread])
          }).pipe(withInvocation(alice))
        const child = yield* startedBy(kernel, lead)
        const grandchild = yield* startedBy(kernel, child)
        const other = yield* Effect.map(kernel.invoke(threadsCreate, { title: 'other' }).pipe(withInvocation(alice)), thread => thread.id)
        const below = yield* startedBy(kernel, other)
        const fresh = yield* Effect.map(kernel.invoke(threadsCreate, { title: 'fresh' }).pipe(withInvocation(alice)), thread => thread.id)
        yield* set(kernel, lead, 'ask')
        yield* remove(child)
        assert.isTrue(yield* asks(kernel, agentIn(grandchild)), 'the thread between them is gone')
        yield* remove(lead)
        assert.isTrue(yield* asks(kernel, agentIn(grandchild)), 'both are gone')
        yield* remove(other)
        assert.isFalse(yield* asks(kernel, agentIn(below)), 'nobody above it asked')
        const sql = yield* SqlClient.SqlClient
        yield* sql`DELETE FROM thread_parents_kept WHERE thread_id = ${other}`
        const refused = yield* Effect.flip(kernel.invoke(processesStart, { command: 'serve' }).pipe(withInvocation(agentIn(below))))
        assert.include(JSON.stringify(refused), `nothing is known any more of thread ${other}`)
        assert.strictEqual((yield* kernel.invoke(approvalsGetMode, { thread: below }).pipe(withInvocation(alice))).mode, 'ask')
        yield* kernel.invoke(threadsLink, { threadId: below, parentId: fresh, kind: 'subagent' }).pipe(withInvocation(alice))
        assert.isFalse(yield* asks(kernel, agentIn(below)), 'a person put it below another thread')
      }),
    ),
  )

  it.live('takes the strictest of the levels above it', () =>
    scene('full-access', ({ kernel, lead }) =>
      Effect.gen(function* () {
        const child = yield* startedBy(kernel, lead)
        const grandchild = yield* startedBy(kernel, child)
        yield* set(kernel, lead, 'auto-edit')
        assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, { thread: grandchild }).pipe(withInvocation(alice)), {
          mode: 'auto-edit',
          source: 'parent',
        })
        yield* set(kernel, child, 'ask')
        assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, { thread: grandchild }).pipe(withInvocation(alice)), { mode: 'ask', source: 'parent' })
      }),
    ),
  )

  it.live("is a person's to loosen, for that thread and the ones below it only", () =>
    scene('full-access', ({ kernel, lead }) =>
      Effect.gen(function* () {
        const [loosened, sibling] = [yield* startedBy(kernel, lead), yield* startedBy(kernel, lead)]
        const below = yield* startedBy(kernel, loosened)
        yield* set(kernel, lead, 'ask')
        yield* set(kernel, loosened, 'full-access')
        assert.isFalse(yield* asks(kernel, agentIn(loosened)))
        assert.isFalse(yield* asks(kernel, agentIn(below)))
        assert.isTrue(yield* asks(kernel, agentIn(sibling)))
        assert.isTrue(yield* asks(kernel, agentIn(lead)))
      }),
    ),
  )

  it.live('never gets looser than the installation from a loose parent', () =>
    scene('ask', ({ kernel, lead }) =>
      Effect.gen(function* () {
        const child = yield* startedBy(kernel, lead)
        yield* set(kernel, lead, 'full-access')
        assert.isFalse(yield* asks(kernel, agentIn(lead)))
        assert.isTrue(yield* asks(kernel, agentIn(child)))
      }),
    ),
  )

  it.live('holds for a side chat and a fork too', () =>
    scene('full-access', ({ kernel, lead }) =>
      Effect.gen(function* () {
        const side = yield* kernel.invoke(threadsCreate, { title: 'side chat' }).pipe(withInvocation(alice))
        yield* kernel.invoke(threadsLink, { threadId: side.id, parentId: lead, kind: 'side-chat' }).pipe(withInvocation(alice))
        yield* kernel.invoke(messagesSend, { thread: lead, parts: [{ _tag: 'Text', text: 'hello' }] }).pipe(withInvocation(alice))
        const fork = yield* kernel.invoke(threadsFork, { threadId: lead }).pipe(withInvocation(alice))
        yield* set(kernel, lead, 'ask')
        assert.isTrue(yield* asks(kernel, agentIn(side.id)), 'side chat')
        assert.isTrue(yield* asks(kernel, agentIn(fork.id)), 'fork')
      }),
    ),
  )
})
