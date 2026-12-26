import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { messagesList, messagesSend, threadsCreate, threadsRename, ThreadTitles } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Schema } from 'effect'
import { threadTitlesPlugin } from '../src/index.ts'

const alice = human('alice')
const agent: Invocation = { participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } }, scope: {}, correlationId: 'turn-1' }

/** Stand-ins for the two seams the plugin selects by id: each answers with what reached its implementation. */
const RunsStartInput = Schema.Struct({ kind: Schema.String, input: Schema.Json, threadId: Schema.optionalKey(Schema.String) })
const runsStart = defineOperation({ id: 'runs.start', kind: 'mutation', input: RunsStartInput, output: RunsStartInput })
const Entry = Schema.Struct({ kind: Schema.String, key: Schema.String, text: Schema.String, source: Schema.String })
const contextInject = defineOperation({
  id: 'agent.context.inject',
  kind: 'query',
  input: Schema.Struct({ threadId: Schema.String, agent: Schema.String, step: Schema.Int }),
  output: Schema.Array(Entry),
})
const seams = definePlugin({
  id: 'seams',
  version: '0.0.0',
  operations: [runsStart, contextInject],
  setup: Effect.succeed([
    contribute(runsStart).impl({ name: 'echo', strength: 'default', run: input => Effect.succeed(input) }),
    contribute(contextInject).impl({ name: 'empty', strength: 'default', run: () => Effect.succeed([]) }),
  ]),
})

/** Notes how many messages each `messages.list` answered. */
const countedPages = (pages: Array<number>) =>
  definePlugin({
    id: 'counted-pages',
    version: '0.0.0',
    setup: Effect.succeed([
      contribute(messagesList).finalize({
        name: 'count',
        map: output =>
          Effect.sync(() => {
            pages.push(output.messages.length)
            return output
          }),
      }),
    ]),
  })

/** A kernel with threads, the seams and the plugin; `withModel` adds a model `threads.suggestTitle` could call. */
const briefed = <A, E>(
  withModel: boolean,
  use: (kernel: KernelShape) => Effect.Effect<A, E>,
  pages: Array<number> = [],
  config: Parameters<typeof threadTitlesPlugin>[0] = withModel ? { model: { model: 'scripted/titler', account: null, effort: null } } : { automatic: 'always' },
) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      modelsPlugin(),
      ...(withModel ? [scriptedModels({ provider: 'scripted', models: ['titler'], turns: [] })] : []),
      threadTitlesPlugin(config),
      seams,
      countedPages(pages),
    ])
    return yield* use(kernel)
  }).pipe(Effect.provide(temporaryDatabase('threads.db')))

const started = (kernel: KernelShape, firstMessage: string) =>
  Effect.gen(function* () {
    const thread = yield* kernel.invoke(threadsCreate, { title: ThreadTitles.fromMessage(firstMessage) }).pipe(withInvocation(alice))
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: firstMessage }] }).pipe(withInvocation(alice))

    return thread
  })

/** The instructions a CLI turn of `threadId` starts with, after the plugin prepared it. */
const TurnInstructions = Schema.Struct({ instructions: Schema.optionalKey(Schema.String) })
const cliInstructions = (kernel: KernelShape, threadId: string, profile: Record<string, string> = {}) =>
  kernel.invoke(runsStart, { kind: 'agent.external.claude-code', threadId, input: { threadId, agent: 'claude-code', after: 0, through: 1, ...profile } }).pipe(
    withInvocation(alice),
    Effect.flatMap(started => Schema.decodeUnknownEffect(TurnInstructions)(started.input)),
    Effect.map(turn => turn.instructions),
  )

/** What a brief must say: the thread it names and the call that names it. */
const assertBrief = (text: string | undefined, threadId: string) => {
  assert.include(text, 'threads.rename')
  assert.include(text, threadId)
}

const loopEntries = (kernel: KernelShape, threadId: string) =>
  kernel.invoke(contextInject, { threadId, agent: 'notrecode', step: 0 }).pipe(withInvocation(alice))

describe('thread-titles without a title model', () => {
  it.effect('does nothing with no configuration: no brief and no thread read', () =>
    briefed(
      false,
      kernel =>
        Effect.gen(function* () {
          const thread = yield* started(kernel, 'the login page loops back to /login')
          assert.isUndefined(yield* cliInstructions(kernel, thread.id))
          assert.deepStrictEqual(yield* loopEntries(kernel, thread.id), [])
        }),
      [],
      {},
    ),
  )

  it.effect('asks the first CLI turn and loop step to name the thread, after the profile brief', () =>
    briefed(false, kernel =>
      Effect.gen(function* () {
        const thread = yield* started(kernel, 'the login page loops back to /login after the google callback')
        const alone = yield* cliInstructions(kernel, thread.id)
        assertBrief(alone, thread.id)
        assert.strictEqual(yield* cliInstructions(kernel, thread.id, { instructions: 'You review code.' }), `You review code.\n\n${alone}`)
        const entries = yield* loopEntries(kernel, thread.id)
        assert.deepStrictEqual(
          entries.map(entry => [entry.kind, entry.key]),
          [['notification', `thread-title:${thread.id}`]],
        )
        assertBrief(entries[0]?.text, thread.id)
      }),
    ),
  )

  it.effect('stops asking once the thread is renamed or answered', () =>
    briefed(false, kernel =>
      Effect.gen(function* () {
        const renamed = yield* started(kernel, 'look at the flaky checkout test')
        yield* kernel.invoke(threadsRename, { thread: renamed.id, title: 'Checkout flake' }).pipe(withInvocation(agent))
        assert.isUndefined(yield* cliInstructions(kernel, renamed.id))
        assert.deepStrictEqual(yield* loopEntries(kernel, renamed.id), [])

        const answered = yield* started(kernel, 'count the apples')
        yield* kernel.invoke(messagesSend, { thread: answered.id, parts: [{ _tag: 'Text', text: 'apples: 3' }] }).pipe(withInvocation(agent))
        assert.isUndefined(yield* cliInstructions(kernel, answered.id))
      }),
    ),
  )

  it.effect('reads one message of a renamed thread, then none, until its title changes', () => {
    const pages: Array<number> = []
    return briefed(
      false,
      kernel =>
        Effect.gen(function* () {
          const thread = yield* started(kernel, 'look at the flaky checkout test')
          for (let count = 0; count < 5; count++)
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `more ${count}` }] }).pipe(withInvocation(alice))
          yield* kernel.invoke(threadsRename, { thread: thread.id, title: 'Checkout flake' }).pipe(withInvocation(agent))
          pages.length = 0
          assert.isUndefined(yield* cliInstructions(kernel, thread.id))
          assert.deepStrictEqual(pages, [1])
          assert.isUndefined(yield* cliInstructions(kernel, thread.id))
          assert.deepStrictEqual(yield* loopEntries(kernel, thread.id), [])
          assert.deepStrictEqual(pages, [1])

          yield* kernel
            .invoke(threadsRename, { thread: thread.id, title: ThreadTitles.fromMessage('look at the flaky checkout test') })
            .pipe(withInvocation(alice))
          assertBrief(yield* cliInstructions(kernel, thread.id), thread.id)
        }),
      pages,
    )
  })

  it.effect('reads an answered thread once', () => {
    const pages: Array<number> = []
    return briefed(
      false,
      kernel =>
        Effect.gen(function* () {
          const thread = yield* started(kernel, 'count the apples')
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'apples: 3' }] }).pipe(withInvocation(agent))
          assert.isUndefined(yield* cliInstructions(kernel, thread.id))
          pages.length = 0
          assert.isUndefined(yield* cliInstructions(kernel, thread.id))
          assert.deepStrictEqual(pages, [])
        }),
      pages,
    )
  })

  it.effect('names a thread whose first message is not from a person', () =>
    briefed(false, kernel =>
      Effect.gen(function* () {
        const prompt = 'port the usage page'
        const thread = yield* kernel.invoke(threadsCreate, { title: ThreadTitles.fromMessage(prompt) }).pipe(withInvocation(alice))
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'the workspace is ready' }] }).pipe(withInvocation(agent))
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: prompt }] }).pipe(withInvocation(alice))
        assertBrief(yield* cliInstructions(kernel, thread.id), thread.id)
      }),
    ),
  )

  it.effect('leaves a thread an agent started, and a run that is no CLI turn, alone', () =>
    briefed(false, kernel =>
      Effect.gen(function* () {
        const child = yield* kernel.invoke(threadsCreate, { title: 'count apples' }).pipe(withInvocation(agent))
        yield* kernel.invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: 'count apples' }] }).pipe(withInvocation(alice))
        assert.isUndefined(yield* cliInstructions(kernel, child.id))

        const thread = yield* started(kernel, 'port the usage page')
        const other = yield* kernel.invoke(runsStart, { kind: 'agent.turn', threadId: thread.id, input: { threadId: thread.id } }).pipe(withInvocation(alice))
        assert.deepStrictEqual(other.input, { threadId: thread.id })
      }),
    ),
  )

  it.effect('asks nothing of the agent when a title model can name the thread', () =>
    briefed(true, kernel =>
      Effect.gen(function* () {
        const thread = yield* started(kernel, 'the login page loops back to /login')
        assert.isUndefined(yield* cliInstructions(kernel, thread.id))
        assert.deepStrictEqual(yield* loopEntries(kernel, thread.id), [])
      }),
    ),
  )
})
