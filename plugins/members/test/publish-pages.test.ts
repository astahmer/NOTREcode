import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Exit, Schema } from 'effect'
import { membersAdd, orgsCreate } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { createThread, database, root } from './harness.ts'

/**
 * Publishing a public page (multiplayer M23): `shareLinks.create`, `summarize` and `download` make a thread readable by
 * anyone holding a link or a file, which is sharing it wider than `threads.share` ever does. Fixtures under the same
 * operation ids stand in for the share-links plugin: the members admit guard decides by id and the thread in the input.
 */
const selection = Schema.Struct({ thread: Schema.String })
const fixture = (id: string, kind: 'query' | 'mutation') => defineOperation({ id, kind, input: selection, output: Schema.Struct({ ok: Schema.Boolean }) })
const publishing = [fixture('shareLinks.create', 'mutation'), fixture('shareLinks.summarize', 'mutation'), fixture('shareLinks.download', 'query')]
const preview = fixture('shareLinks.preview', 'query')

const fixtureShareLinks = definePlugin({
  id: 'fixture-share-links',
  version: '1.0.0',
  operations: [...publishing, preview],
  setup: Effect.succeed([...publishing, preview].map(operation => contribute(operation).impl({ name: 'fixture', run: () => Effect.succeed({ ok: true }) }))),
})

const human = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

const setUp = Effect.gen(function* () {
  const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), fixtureShareLinks])
  yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
  for (const [participant, role] of [
    ['adi', 'admin'],
    ['mia', 'member'],
    ['max', 'member'],
    ['cleo', 'commenter'],
    ['vic', 'viewer'],
  ] as const)
    yield* kernel.invoke(membersAdd, { org: 'acme', participant, role }).pipe(withInvocation(root))
  const thread = yield* createThread(kernel, human('mia'), 'Launch notes')

  return { kernel, thread: thread.id }
})

describe('who may publish a thread as a public page (M23, D60)', () => {
  it.effect('publishing is sharing: the creator, an admin or the owner may; a viewer, a commenter or another member is refused', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* setUp
      for (const operation of publishing) {
        for (const subject of ['root', 'adi', 'mia']) {
          const exit = yield* Effect.exit(kernel.invoke(operation, { thread }).pipe(withInvocation(human(subject))))
          assert.isTrue(Exit.isSuccess(exit), `${subject} may ${operation.id}`)
        }
        for (const subject of ['vic', 'cleo', 'max']) {
          const exit = yield* Effect.exit(kernel.invoke(operation, { thread }).pipe(withInvocation(human(subject))))
          assert.isTrue(Exit.isFailure(exit), `${subject} may not ${operation.id}`)
        }
      }
    }).pipe(Effect.provide(database)),
  )

  it.effect('whoever reads the thread still previews what a page would show', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* setUp
      const exit = yield* Effect.exit(kernel.invoke(preview, { thread }).pipe(withInvocation(human('vic'))))
      assert.isTrue(Exit.isSuccess(exit))
    }).pipe(Effect.provide(database)),
  )
})
