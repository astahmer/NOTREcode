import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { ComposerSuggestions } from '@notrecode/runtime-contracts/composer-suggestions'
import { Effect, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { type ComposerSuggestConfig, composerSuggest, composerSuggestCandidates } from '../src/contracts.ts'
import { composerSuggestPlugin } from '../src/plugin.ts'

/** `composer.suggest`: the rest of what a person types, from what they and this thread wrote before, never from elsewhere. */

const database = temporaryDatabase('suggest.db')
const alice = human('alice')
const bob = human('bob')
const agentOf = (person: string): Invocation => ({
  participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: person, kind: 'human' } },
  scope: {},
  correlationId: 'turn-1',
})

const kernelWith = (config: ComposerSuggestConfig = {}, ...more: ReadonlyArray<ReturnType<typeof definePlugin>>) =>
  makeKernelWithBus([threadsPlugin, composerSuggestPlugin(config), ...more])

const newThread = (kernel: KernelShape, project: string, who: Invocation = alice) =>
  kernel.invoke(threadsCreate, { title: project, project }).pipe(
    withInvocation(who),
    Effect.map(thread => thread.id),
  )

const say = (kernel: KernelShape, thread: string, text: string, who: Invocation = alice) =>
  TestClock.adjust('1 second').pipe(Effect.andThen(kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] })), withInvocation(who))

const suggest = (kernel: KernelShape, thread: string, draft: string, caret = draft.length, who: Invocation = alice) =>
  kernel.invoke(composerSuggest, { thread, draft, caret }).pipe(
    withInvocation(who),
    Effect.map(answer => answer.suggestion),
  )

/** The layout package's `ui.contributions` seam as a fixture, with no entry of its own. */
const uiContributions = defineOperation({
  id: 'ui.contributions',
  kind: 'query',
  input: Schema.Struct({ slot: Schema.optionalKey(Schema.String), evaluated: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Array(Schema.Unknown),
})
const uiSeam = definePlugin({
  id: 'ui-seam-fixture',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'empty', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** Two threads in `proj-a`, one in `proj-b`, each with something alice wrote. */
const seeded = Effect.fnUntraced(function* (kernel: KernelShape) {
  const first = yield* newThread(kernel, 'proj-a')
  const second = yield* newThread(kernel, 'proj-a')
  const other = yield* newThread(kernel, 'proj-b')
  yield* say(kernel, first, 'please run the failing tests in plugins/voice and fix them')
  yield* say(kernel, first, 'use the key sk-abcdefghijklmnop1234567890 for staging')
  yield* say(kernel, other, 'please deploy the staging server now')

  return { first, second, other }
})

describe('composer.suggest', () => {
  it.effect('finishes a sentence the person wrote in another thread of the same project', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith()
      const { second } = yield* seeded(kernel)

      const suggestion = yield* suggest(kernel, second, 'Please run the f')

      assert.deepStrictEqual(suggestion && { text: suggestion.text, source: suggestion.source }, {
        text: 'ailing tests in plugins/voice and fix them',
        source: 'prompts',
      })
    }).pipe(Effect.provide(database)),
  )

  it.effect('never offers a sentence from another project, nor one that holds a key', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith()
      const { second } = yield* seeded(kernel)

      assert.isNull(yield* suggest(kernel, second, 'please deploy the'))
      assert.isNull(yield* suggest(kernel, second, 'use the key'))
    }).pipe(Effect.provide(database)),
  )

  it.effect('offers nothing for an empty draft, a caret before text, a short start or another person', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith()
      const { first, second } = yield* seeded(kernel)
      yield* say(kernel, first, 'please run the deploy script for bob', agentOf('alice'))

      assert.isNull(yield* suggest(kernel, second, ''))
      assert.isNull(yield* suggest(kernel, second, 'please run the f and more', 'please run the f'.length))
      assert.isNull(yield* suggest(kernel, second, 'plea'))
      assert.isNull(yield* suggest(kernel, second, 'please run the d'))
      const bobs = yield* newThread(kernel, 'proj-a', bob)
      assert.isNull(yield* suggest(kernel, bobs, 'please run the f', undefined, bob))
    }).pipe(Effect.provide(database)),
  )

  it.effect('finishes a long word already written in this thread, on the current line', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith()
      const { second } = yield* seeded(kernel)
      yield* say(kernel, second, 'The ranking lives in composerSuggestCandidates now.', agentOf('alice'))

      const suggestion = yield* suggest(kernel, second, 'first line\ncheck composerSu')

      assert.deepStrictEqual(suggestion && { text: suggestion.text, source: suggestion.source }, { text: 'ggestCandidates', source: 'words' })
    }).pipe(Effect.provide(database)),
  )

  it.effect('leaves a switched-off source out', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith({ prompts: false })
      const { second } = yield* seeded(kernel)

      assert.isNull(yield* suggest(kernel, second, 'please run the f'))
    }).pipe(Effect.provide(database)),
  )

  it.effect('takes a source another plugin contributes, ranked with the rest', () =>
    Effect.gen(function* () {
      const glossary = definePlugin({
        id: 'glossary-source',
        version: '0.0.0',
        setup: Effect.succeed([
          contribute(composerSuggestCandidates).around({
            name: 'glossary',
            wrap: next => query =>
              Effect.map(next(query), found => [...found, { text: 'workstream', reach: 'word' as const, source: 'glossary', at: 0, count: 3 }]),
          }),
        ]),
      })
      const kernel = yield* kernelWith({}, glossary)
      const { second } = yield* seeded(kernel)

      const suggestion = yield* suggest(kernel, second, 'open the works')

      assert.deepStrictEqual(suggestion && { text: suggestion.text, source: suggestion.source }, { text: 'tream', source: 'glossary' })
    }).pipe(Effect.provide(database)),
  )
  it.effect('answers the message box through its typing seam, and a further letter keeps the rest', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith({}, uiSeam)
      const { second } = yield* seeded(kernel)
      const entries = yield* kernel.invoke(uiContributions, { evaluated: false })
      const [typing, ...others] = ComposerSuggestions.of(entries).filter(entry => entry.offers === 'typing')
      assert.isDefined(typing)
      assert.lengthOf(others, 0)
      if (typing === undefined) return
      const offered = (draft: string) =>
        Effect.gen(function* () {
          const input = ComposerSuggestions.inputOf(typing, { threadId: second, runId: '', draft, busy: false })
          const answer = yield* kernel.invokeEncoded(typing.query.operation, input).pipe(withInvocation(alice))

          return ComposerSuggestions.textOf(typing, answer)
        })

      assert.strictEqual(yield* offered('please run the '), 'failing tests in plugins/voice and fix them')
      assert.strictEqual(yield* offered('please run the fa'), 'iling tests in plugins/voice and fix them')
      assert.strictEqual(yield* offered('please run the x'), '')
    }).pipe(Effect.provide(database)),
  )
})
