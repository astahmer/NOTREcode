import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { makeMembersPlugin } from '@notrecode/members'
import { membersAdd, orgsCreate, threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsArchive, threadsCreate } from '@notrecode/threads/contracts'
import { turnTriggerPartKind } from '@notrecode/threads/contracts/turn-triggers'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { type PastPrompt, promptsHistory } from '../src/contracts.ts'
import { promptStashPlugin } from '../src/index.ts'
import { database } from './harness.ts'

/** `prompts.history`: what a person wrote before, read from the message store as that person, never copied. */

const alice = human('alice')
const bob = human('bob')
const agentOf = (person: string): Invocation => ({
  participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: person, kind: 'human' } },
  scope: {},
  correlationId: 'corr-agent',
})

const historyKernel = makeKernelWithBus([threadsPlugin, promptStashPlugin()])

const newThread = (kernel: KernelShape, title: string, who: Invocation = alice) =>
  kernel.invoke(threadsCreate, { title }).pipe(
    withInvocation(who),
    Effect.map(thread => thread.id),
  )

/** One message a second later than the one before, so every message has its own time. */
const say = (kernel: KernelShape, thread: string, text: string, who: Invocation = alice) =>
  TestClock.adjust('1 second').pipe(Effect.andThen(kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] })), withInvocation(who))

const read = (kernel: KernelShape, input: typeof promptsHistory.input.Type = {}, who: Invocation = alice) =>
  kernel.invoke(promptsHistory, input).pipe(withInvocation(who))

const texts = (page: { readonly prompts: ReadonlyArray<PastPrompt> }) => page.prompts.map(prompt => prompt.text)

/** Every page to the end, and how many it took. */
const readAll = Effect.fnUntraced(function* (kernel: KernelShape, input: typeof promptsHistory.input.Type) {
  const prompts: Array<PastPrompt> = []
  let page = yield* read(kernel, input)
  let pages = 1
  prompts.push(...page.prompts)
  while (page.next !== null && pages < 100) {
    page = yield* read(kernel, { ...input, cursor: page.next })
    prompts.push(...page.prompts)
    pages += 1
  }

  return { prompts, pages }
})

describe('prompt history', () => {
  it.effect('lists the caller’s messages across threads, newest first, each with its thread and time', () =>
    Effect.gen(function* () {
      const kernel = yield* historyKernel
      const login = yield* newThread(kernel, 'Fix login')
      const docs = yield* newThread(kernel, 'Write the docs')
      yield* say(kernel, login, 'one')
      yield* say(kernel, docs, 'two')
      yield* say(kernel, login, 'three\n\nwith a second paragraph')
      const last = yield* say(kernel, docs, 'four')

      const page = yield* read(kernel)

      assert.deepStrictEqual(texts(page), ['four', 'three\n\nwith a second paragraph', 'two', 'one'])
      assert.deepStrictEqual(
        page.prompts.map(prompt => prompt.title),
        ['Write the docs', 'Fix login', 'Write the docs', 'Fix login'],
      )
      assert.deepStrictEqual(page.prompts[0], { id: last.id, thread: docs, title: 'Write the docs', text: 'four', at: last.at })
      assert.isNull(page.next)
    }).pipe(Effect.provide(database)),
  )

  it.effect('pages through every prompt once and in order, whatever the size of a page', () =>
    Effect.gen(function* () {
      const kernel = yield* historyKernel
      const threads = yield* Effect.forEach(Array.from({ length: 25 }), (_, index) => newThread(kernel, `Thread ${index}`))
      const sent: Array<string> = []
      for (let turn = 0; turn < 3; turn += 1)
        for (const [index, thread] of threads.entries()) {
          sent.unshift(`prompt ${turn} of ${index}`)
          yield* say(kernel, thread, `prompt ${turn} of ${index}`)
        }

      for (const limit of [1, 7, 100]) {
        const all = yield* readAll(kernel, { limit })
        assert.deepStrictEqual(texts(all), sent, `pages of ${limit}`)
      }
    }).pipe(Effect.provide(database)),
  )

  it.effect('reaches the caller’s prompts behind a long run of other people’s', () =>
    Effect.gen(function* () {
      const kernel = yield* historyKernel
      const thread = yield* newThread(kernel, 'Shared')
      yield* say(kernel, thread, 'mine, long ago')
      yield* Effect.forEach(Array.from({ length: 220 }), (_, index) => say(kernel, thread, `theirs ${index}`, bob), { discard: true })

      assert.deepStrictEqual(texts(yield* readAll(kernel, {})), ['mine, long ago'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('lists only what the caller wrote: no answer, no agent’s message, no other person’s, no task report, no empty message', () =>
    Effect.gen(function* () {
      const kernel = yield* historyKernel
      const thread = yield* newThread(kernel, 'Shared')
      yield* say(kernel, thread, 'mine')
      yield* say(kernel, thread, 'theirs', bob)
      yield* say(kernel, thread, 'the agent’s', agentOf('alice'))
      yield* say(kernel, thread, '  \n ')
      yield* kernel
        .invoke(messagesSend, {
          thread,
          parts: [
            { _tag: 'Extension', kind: turnTriggerPartKind, data: { source: 'task', text: 'Build finished' } },
            { _tag: 'Text', text: 'A background task finished' },
          ],
        })
        .pipe(withInvocation(alice))

      assert.deepStrictEqual(texts(yield* read(kernel)), ['mine'])
      assert.deepStrictEqual(texts(yield* read(kernel, {}, bob)), ['theirs'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('names a prompt sent twice once, where it was sent last', () =>
    Effect.gen(function* () {
      const kernel = yield* historyKernel
      const first = yield* newThread(kernel, 'First')
      const second = yield* newThread(kernel, 'Second')
      yield* say(kernel, first, 'Continue')
      yield* say(kernel, first, 'Something else')
      yield* say(kernel, second, 'Continue\n')

      const page = yield* read(kernel)

      assert.deepStrictEqual(texts(page), ['Continue', 'Something else'])
      assert.strictEqual(page.prompts[0]?.title, 'Second')
    }).pipe(Effect.provide(database)),
  )

  it.effect('searches for every word, in any order and case, and goes past the prompts that do not match', () =>
    Effect.gen(function* () {
      const kernel = yield* historyKernel
      const thread = yield* newThread(kernel, 'Search')
      yield* say(kernel, thread, 'Review the DIFF before merging')
      yield* Effect.forEach(Array.from({ length: 150 }), (_, index) => say(kernel, thread, `Other ${index}`), { discard: true })
      yield* say(kernel, thread, 'd i f f, letter by letter, to review')

      assert.deepStrictEqual(texts(yield* readAll(kernel, { search: ' diff  review ' })), ['Review the DIFF before merging'])
      assert.deepStrictEqual(yield* read(kernel, { search: 'nothing like it' }), { prompts: [], next: null })
    }).pipe(Effect.provide(database)),
  )

  it.effect('includes an archived thread', () =>
    Effect.gen(function* () {
      const kernel = yield* historyKernel
      const thread = yield* newThread(kernel, 'Done')
      yield* say(kernel, thread, 'from the archive')
      yield* kernel.invoke(threadsArchive, { thread }).pipe(withInvocation(alice))

      assert.deepStrictEqual(texts(yield* read(kernel)), ['from the archive'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('reads a bounded number of threads a call, and still reaches the last one', () =>
    Effect.gen(function* () {
      const kernel = yield* historyKernel
      const oldest = yield* newThread(kernel, 'Oldest')
      yield* say(kernel, oldest, 'needle')
      yield* Effect.forEach(
        Array.from({ length: 45 }),
        (_, index) => Effect.flatMap(newThread(kernel, `Newer ${index}`), thread => say(kernel, thread, `hay ${index}`)),
        { discard: true },
      )

      const first = yield* read(kernel, { search: 'needle' })
      assert.deepStrictEqual(first.prompts, [])
      assert.isNotNull(first.next)

      const all = yield* readAll(kernel, { search: 'needle' })
      assert.deepStrictEqual(texts(all), ['needle'])
      assert.strictEqual(all.pages, 3, '46 threads, 20 a call')
    }).pipe(Effect.provide(database)),
  )

  it.effect('refuses an agent, even one that works for the person', () =>
    Effect.gen(function* () {
      const kernel = yield* historyKernel
      yield* say(kernel, yield* newThread(kernel, 'Mine'), 'mine')

      const refused = yield* Effect.flip(read(kernel, {}, agentOf('alice')))

      assert.strictEqual(refused._tag, 'OperationDenied')
    }).pipe(Effect.provide(database)),
  )

  it.effect('refuses a cursor it did not give, and says how to go on', () =>
    Effect.gen(function* () {
      const kernel = yield* historyKernel
      const refused = yield* Effect.flip(read(kernel, { cursor: '12' }))

      assert.strictEqual(refused._tag, 'PromptInputInvalid')
    }).pipe(Effect.provide(database)),
  )

  it.effect('never lists a prompt from a thread the person can no longer read, even from a cursor given while they could', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), promptStashPlugin()])
      const root = human('root')
      // Until an organization exists everything is allowed, and nothing here would be proven.
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
      const theirs = yield* newThread(kernel, 'Root’s own', root)
      yield* kernel.invoke(threadsUnshare, { thread: theirs }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsShare, { thread: theirs, with: 'alice', rights: ['read', 'queue'] }).pipe(withInvocation(root))
      yield* say(kernel, theirs, 'alice’s, in root’s thread')
      yield* say(kernel, yield* newThread(kernel, 'Alice’s own'), 'alice’s, in their own')

      assert.deepStrictEqual(texts(yield* read(kernel)), ['alice’s, in their own', 'alice’s, in root’s thread'])
      const first = yield* read(kernel, { limit: 1 })
      assert.include(first.next, theirs, 'the cursor goes on in root’s thread')

      yield* kernel.invoke(threadsUnshare, { thread: theirs, with: 'alice' }).pipe(withInvocation(root))

      assert.deepStrictEqual(texts(yield* read(kernel)), ['alice’s, in their own'])
      assert.deepStrictEqual(yield* read(kernel, { limit: 1, ...(first.next === null ? {} : { cursor: first.next }) }), { prompts: [], next: null })
    }).pipe(Effect.provide(database)),
  )
})
