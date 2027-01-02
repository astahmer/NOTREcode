import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { definePlugin } from '@notrecode/kernel/plugin'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Schema } from 'effect'
import { StashAttachment, composerStashPush, composerStashTake } from '../src/contracts.ts'
import { makeStashPlugin } from '../src/plugin.ts'
import type { StashOptions } from '../src/settings.ts'

const database = temporaryDatabase('notret3-stash.db')

const alice = human('alice')
const bob = human('bob')
const agentOfAlice = agent('agent:default', { onBehalfOf: { id: 'alice', kind: 'human' } })

const attachment: StashAttachment = {
  name: 'shot.png',
  mediaType: 'image/png',
  size: 4,
  dataUrl: 'data:image/png;base64,AAAA',
  imageRef: '@Image1',
}

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const kernelOf = (options: StashOptions = {}) => makeKernel([personOnlyPlugin, exposureBase, makeStashPlugin(options)])

const push = (kernel: KernelShape, input: { readonly text: string; readonly attachments?: ReadonlyArray<StashAttachment> }, as: Invocation = alice) =>
  kernel.invoke(composerStashPush, { text: input.text, attachments: input.attachments ?? [] }).pipe(withInvocation(as))

const take = (kernel: KernelShape, as: Invocation = alice) => kernel.invoke(composerStashTake, {}).pipe(withInvocation(as))

const failureText = (exit: Exit.Exit<unknown, unknown>) => JSON.stringify(exit)

describe('the prompt stash', () => {
  it.effect('stashes a person’s draft and attachments as the newest entry, and recall takes the newest first', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf()
      const first = yield* push(kernel, { text: 'first draft', attachments: [attachment] })
      assert.strictEqual(first.entry.text, 'first draft')
      assert.deepStrictEqual(first.entry.attachments, [attachment])
      assert.strictEqual(first.count, 1)

      const second = yield* push(kernel, { text: 'second draft' })
      assert.strictEqual(second.count, 2)

      const newest = yield* take(kernel)
      assert.strictEqual(newest.entry?.text, 'second draft')
      assert.strictEqual(newest.count, 1)
      const older = yield* take(kernel)
      assert.strictEqual(older.entry?.text, 'first draft')
      assert.deepStrictEqual(older.entry?.attachments, [attachment])
      assert.strictEqual(older.count, 0)
      const none = yield* take(kernel)
      assert.strictEqual(none.entry, null)
      assert.strictEqual(none.count, 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect('each person has their own stack, and an agent acting for the owner is refused', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf()
      const words = 'alice-only-unsent-words'
      yield* push(kernel, { text: words })

      assert.strictEqual((yield* take(kernel, bob)).entry, null, 'Bob never reads Alice’s stash')
      const bobPush = yield* push(kernel, { text: 'bob’s draft' }, bob)
      assert.strictEqual(bobPush.count, 1)

      for (const call of [push(kernel, { text: 'from the agent' }, agentOfAlice), take(kernel, agentOfAlice)]) {
        const exit = yield* Effect.exit(call)
        if (Exit.isSuccess(exit)) return assert.fail('an agent was answered')
        const refusal = failureText(exit)
        assert.include(refusal, 'OperationDenied')
        assert.include(refusal, 'only a person may')
        assert.notInclude(refusal, words)
      }
      assert.strictEqual((yield* take(kernel, alice)).entry?.text, words, 'the refused agent changed nothing')
      assert.strictEqual((yield* take(kernel, bob)).entry?.text, 'bob’s draft')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a draft over a limit is refused with a hint naming the setting and never quotes its text', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf({ maxTextCharacters: 12, maxAttachmentCharacters: 20, maxAttachments: 1 })
      const secret = 'secret-words-longer-than-twelve'
      const tooLong = yield* Effect.exit(push(kernel, { text: secret }))
      if (Exit.isSuccess(tooLong)) return assert.fail('an over-long draft was stashed')
      const text = failureText(tooLong)
      assert.include(text, 'ComposerStashInvalid')
      assert.include(text, 'maxTextCharacters')
      assert.notInclude(text, secret)
      assert.strictEqual((yield* take(kernel)).entry, null)

      const bigAttachment: StashAttachment = { ...attachment, dataUrl: 'data:image/png;base64,0123456789ABCDEF' }
      const tooBig = yield* Effect.exit(push(kernel, { text: 'ok', attachments: [bigAttachment] }))
      if (Exit.isSuccess(tooBig)) return assert.fail('an over-large attachment was stashed')
      assert.include(failureText(tooBig), 'maxAttachmentCharacters')
      assert.notInclude(failureText(tooBig), bigAttachment.dataUrl)
      const tooMany = yield* Effect.exit(push(kernel, { text: 'ok', attachments: [attachment, attachment] }))
      if (Exit.isSuccess(tooMany)) return assert.fail('too many attachments were stashed')
      assert.include(failureText(tooMany), 'maxAttachments')

      const empty = yield* Effect.exit(push(kernel, { text: '   ' }))
      if (Exit.isSuccess(empty)) return assert.fail('an empty draft was stashed')
      assert.include(failureText(empty), 'ComposerStashInvalid')
    }).pipe(Effect.provide(database)),
  )

  it.effect('keeps at most maxEntries, dropping the oldest, and never sends anything', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf({ maxEntries: 2 })
      yield* push(kernel, { text: 'one' })
      yield* push(kernel, { text: 'two' })
      const third = yield* push(kernel, { text: 'three' })
      assert.strictEqual(third.count, 2)
      assert.strictEqual((yield* take(kernel)).entry?.text, 'three')
      assert.strictEqual((yield* take(kernel)).entry?.text, 'two')
      assert.strictEqual((yield* take(kernel)).entry, null, 'the oldest was dropped')
      assert.notInclude(
        [composerStashPush.id, composerStashTake.id].map(id => id.toLowerCase()),
        'send',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('exposes both operations to the page and CLI for a person, never to agents or MCP', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf()
      const tools = yield* kernel.invoke(toolsExposed, {})
      const entries = tools.filter(entry => entry._tag === 'Tool' && entry.operation.startsWith('composerStash.'))
      assert.deepStrictEqual(
        entries.map(entry => (entry._tag === 'Tool' ? [entry.operation, entry.cli?.path, (entry.omit ?? []).map(omission => omission.channel)] : [])),
        [
          ['composerStash.push', ['draft-stash', 'push'], ['mcp', 'tools']],
          ['composerStash.take', ['draft-stash', 'take'], ['mcp', 'tools']],
        ],
      )
      for (const operation of [composerStashPush, composerStashTake]) {
        assert.strictEqual(operation.confidential, true)
        assert.isString(operation.personOnly?.step)
        assert.deepStrictEqual(operation.exposure, ['ui', 'guest'])
        assert.match(operation.description ?? '', /Runs only when the user asked/u)
      }
      assert.isTrue(Schema.is(StashAttachment)(attachment))
    }).pipe(Effect.provide(database)),
  )
})
