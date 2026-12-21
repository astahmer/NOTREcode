import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop/contracts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ModelRequest } from '@notrecode/models/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, type Scope } from 'effect'
import { backlogCreate } from '../src/contracts.ts'
import { scratch, session } from './harness.ts'

/** DSH's `@b:` (owner round 3): a person's `@backlog:<id>` gives the thread's turn that item, resolved by this plugin. */

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 10_000)

describe('a @backlog: mention', () => {
  live('puts the item into the turn, and an id the board does not hold adds nothing', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const seen: Array<ModelRequest> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: [
            request => {
              seen.push(request)
              return { text: ['on it'] }
            },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Ship the strip', body: 'Tiles of 64 px that scroll.', status: 'todo' })
          const aliasItem = yield* kernel.invoke(backlogCreate, { title: 'Alias only', body: 'Mentioned through @b:.', status: 'todo' })
          const thread = yield* kernel.invoke(threadsCreate, { title: 'mention' })
          yield* kernel.invoke(messagesSend, {
            thread: thread.id,
            parts: [{ _tag: 'Text', text: `look at @backlog:${item.id}, @b:${aliasItem.id} and @backlog:zzzz` }],
          })
          yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          const prompt = JSON.stringify(seen[0]?.messages ?? [])
          assert.include(prompt, `The person mentioned backlog item b:${item.id}: Ship the strip`)
          assert.include(prompt, 'Tiles of 64 px that scroll.')
          assert.include(prompt, `The person mentioned backlog item b:${aliasItem.id}: Alias only`)
          assert.include(prompt, 'Mentioned through @b:.')
          assert.notInclude(prompt, 'backlog item b:zzzz')
          assert.notInclude(prompt, 'could not be resolved')
        }),
      )
    }),
  )
})
