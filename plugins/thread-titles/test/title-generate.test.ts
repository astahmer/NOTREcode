import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { defineOperation } from '@notrecode/kernel/operation'
import type { ModelRequest } from '@notrecode/models/contracts'
import { scriptedModels } from '@notrecode/models'
import type { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { threadsCounts } from '@notrecode/threads/facts'
import {
  messagesList,
  messagesSend,
  threadsArchive,
  threadsCreate,
  threadsCreateTemporary,
  threadsFork,
  threadsGet,
  threadsList,
  threadsRename,
  threadsSearch,
  ThreadTitles,
} from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import type { Prompt } from 'effect/ai'
import { cutTitleText, formatTitleConversation, titleContextChars } from '../src/context.ts'
import {
  ThreadTitleModelNotChosen,
  ThreadTitleRenamedMeanwhile,
  ThreadTitleUnavailable,
  threadsGenerateTitle,
  threadsRetitle,
  threadsSuggestTitle,
} from '../src/contracts.ts'
import { alice, agentInvocation, fakeCli, titleKernel } from './harness.ts'
import { withTitleCli } from './title-cli-harness.ts'

const route = (model = 'scripted/titler', account: string | null = null, effort: ReasoningEffort | null = null) => ({ model, account, effort })

const createThread = (kernel: KernelShape, title = 'Original title') => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(alice))

const send = (kernel: KernelShape, thread: string, text: string, as = alice) =>
  kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(as))

const generate = (kernel: KernelShape, thread: string) => kernel.invoke(threadsGenerateTitle, { thread }).pipe(withInvocation(alice))

const promptText = (prompt: Prompt.Prompt) =>
  prompt.content.flatMap(message => (message.role === 'user' ? message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])) : [])).join('\n')

const conversationOf = (prompt: string): string => {
  const TitlePrompt = Schema.Struct({ currentTitle: Schema.String, conversation: Schema.String })
  const json = prompt.slice(prompt.indexOf('{'))
  return Schema.decodeUnknownSync(Schema.fromJsonString(TitlePrompt))(json).conversation
}

describe('threads.generateTitle on an API route', () => {
  it.effect('passes the chosen account and effort to models.invoke', () =>
    Effect.gen(function* () {
      const requests: Array<ModelRequest> = []
      yield* titleKernel({
        config: { model: route('scripted/titler', 'work', 'high') },
        turns: [
          request => {
            requests.push(request)
            return { text: ['**Fix the login redirect**'] }
          },
        ],
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'the login page loops back to /login after the google callback')
            const generated = yield* generate(kernel, thread.id)
            assert.deepInclude(generated, {
              thread: thread.id,
              title: 'Fix the login redirect',
              previousTitle: 'Original title',
              outcome: 'renamed',
              model: 'scripted/titler',
            })
            assert.strictEqual(requests.length, 1)
            assert.strictEqual(requests[0]?.account, 'work')
            assert.strictEqual(requests[0]?.reasoningEffort, 'high')
            assert.strictEqual(requests[0]?.model, 'scripted/titler')
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Fix the login redirect')
          }),
      })
    }),
  )

  it.effect('keeps a title that still fits: same answer is unchanged and writes nothing', () =>
    Effect.gen(function* () {
      yield* titleKernel({
        config: { model: route() },
        turns: [{ text: ['Original title'] }],
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const before = yield* kernel.invoke(threadsGet, { thread: thread.id })
            const generated = yield* generate(kernel, thread.id)
            assert.deepInclude(generated, { title: 'Original title', previousTitle: 'Original title', outcome: 'unchanged' })
            const after = yield* kernel.invoke(threadsGet, { thread: thread.id })
            assert.strictEqual(after.updatedAt, before.updatedAt)
            assert.strictEqual(after.title, before.title)
          }),
      })
    }),
  )

  it.effect('keeps a long current title word for word when the model answers it unchanged', () =>
    Effect.gen(function* () {
      const titles = ['a'.repeat(80), 'b'.repeat(150)]
      yield* titleKernel({
        config: { model: route() },
        turns: titles.map(title => ({ text: [`Title: “${title}”`] })),
        use: kernel =>
          Effect.gen(function* () {
            for (const title of titles) {
              const thread = yield* createThread(kernel, title)
              yield* send(kernel, thread.id, 'fix the login page')
              const generated = yield* generate(kernel, thread.id)
              assert.deepStrictEqual(
                { title: generated.title, previousTitle: generated.previousTitle, outcome: generated.outcome },
                { title, previousTitle: title, outcome: 'unchanged' },
              )
              assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, title)
            }
          }),
      })
    }),
  )

  it.effect('a model failure keeps the title and carries the provider’s reason', () =>
    Effect.gen(function* () {
      yield* titleKernel({
        config: { model: route() },
        turns: [{ fail: 'quota' }],
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const failed = yield* generate(kernel, thread.id).pipe(Effect.flip)
            assert.strictEqual(failed._tag, 'ThreadTitleUnavailable')
            assert.match(failed.message, /quota/i)
            assert.instanceOf(failed, ThreadTitleUnavailable)
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Original title')
          }),
      })
    }),
  )

  it.effect('does not touch messages, unread marks, runs or updated_at', () =>
    Effect.gen(function* () {
      yield* titleKernel({
        config: { model: route() },
        turns: [{ text: ['New title'] }],
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const beforeThread = yield* kernel.invoke(threadsGet, { thread: thread.id })
            const beforeMessages = yield* kernel.invoke(messagesList, { thread: thread.id })
            const beforeCounts = yield* kernel.invoke(threadsCounts, {})
            const generated = yield* generate(kernel, thread.id)
            assert.strictEqual(generated.outcome, 'renamed')
            const afterThread = yield* kernel.invoke(threadsGet, { thread: thread.id })
            assert.strictEqual(afterThread.updatedAt, beforeThread.updatedAt)
            const afterMessages = yield* kernel.invoke(messagesList, { thread: thread.id })
            assert.strictEqual(afterMessages.messages.length, beforeMessages.messages.length)
            const afterCounts = yield* kernel.invoke(threadsCounts, {})
            assert.deepStrictEqual(afterCounts, beforeCounts)
          }),
      })
    }),
  )

  it.effect('names a fork from the messages its person sees and not what the source wrote after the fork', () =>
    Effect.gen(function* () {
      const prompts: Array<Prompt.Prompt> = []
      yield* titleKernel({
        config: { model: route() },
        turns: [{ text: ['Greenhouse irrigation'] }],
        onPrompt: prompt => prompts.push(prompt),
        use: kernel =>
          Effect.gen(function* () {
            const source = yield* createThread(kernel, 'Greenhouse notes')
            yield* send(kernel, source.id, 'the northern bed needs water every morning')
            yield* send(kernel, source.id, 'a leaf had yellow spots in march', agentInvocation)
            const child = yield* kernel.invoke(threadsFork, { threadId: source.id, atSeq: 2 }).pipe(withInvocation(alice))
            yield* send(kernel, child.id, 'when should I water the fern?')
            yield* send(kernel, source.id, 'LATER_SOURCE_SECRET after the fork')
            const generated = yield* generate(kernel, child.id)
            assert.deepInclude(generated, { thread: child.id, title: 'Greenhouse irrigation', outcome: 'renamed' })
            assert.strictEqual(prompts.length, 1)
            const conversation = conversationOf(promptText(prompts[0]!))
            assert.include(conversation, 'northern bed needs water every morning')
            assert.include(conversation, 'yellow spots in march')
            assert.include(conversation, 'when should I water the fern?')
            assert.notInclude(conversation, 'LATER_SOURCE_SECRET')
          }),
      })
    }),
  )
})

describe('threads.generateTitle on a CLI subscription route', () => {
  it.effect('answers through one isolated agent.run turn on the chosen account and effort', () =>
    Effect.gen(function* () {
      let seen:
        | {
            readonly agent: (typeof agentRun.input.Type)['agent']
            readonly route: (typeof agentRun.input.Type)['route']
            readonly isolation: (typeof agentRun.input.Type)['isolation']
          }
        | undefined
      const cli = fakeCli({
        onRun: input => {
          seen = { agent: input.agent, route: input.route, isolation: input.isolation }
          assert.include(
            input.message?.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n') ?? '',
            'the login page loops back to /login',
          )
          return Effect.succeed({ reply: 'Fix the OAuth login redirect' })
        },
      })
      const calls = cli.calls
      yield* titleKernel({
        config: { model: route('claude-code/haiku', 'claude-default', 'low') },
        cli,
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'the login page loops back to /login after the google callback')
            const generated = yield* generate(kernel, thread.id)
            assert.deepInclude(generated, {
              thread: thread.id,
              title: 'Fix the OAuth login redirect',
              previousTitle: 'Original title',
              outcome: 'renamed',
              model: 'claude-code/haiku',
            })
            assert.strictEqual(calls.length, 1)
            assert.deepStrictEqual(seen, {
              agent: 'claude-code',
              route: { model: 'claude-code/haiku', account: 'claude-default', effort: 'low' },
              isolation: 'no-tools',
            })
          }),
      })
    }),
  )

  it.effect('reports the cost the CLI turn recorded', () =>
    Effect.gen(function* () {
      const cli = fakeCli({ onRun: () => Effect.succeed({ reply: 'Priced title' }), costMicros: 420 })
      yield* titleKernel({
        config: { model: route('claude-code/haiku', 'claude-default', null) },
        cli,
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const suggestion = yield* kernel.invoke(threadsSuggestTitle, { thread: thread.id, source: 'current-thread' }).pipe(withInvocation(alice))
            assert.strictEqual(suggestion.costMicros, 420)
          }),
      })
    }),
  )

  it.effect('a failed CLI turn keeps the title and carries its reason, and its temporary thread is gone', () =>
    Effect.gen(function* () {
      const temporary: Array<string> = []
      const cli = fakeCli({
        onRun: input => {
          temporary.push(input.threadId)
          return Effect.succeed({ state: 'failed', reason: 'the provider refused this model: limit reached' })
        },
      })
      yield* titleKernel({
        config: { model: route('claude-code/haiku', 'claude-default', null) },
        cli,
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const failed = yield* generate(kernel, thread.id).pipe(Effect.flip)
            assert.strictEqual(failed._tag, 'ThreadTitleUnavailable')
            assert.include(failed.message, 'limit reached')
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Original title')
            assert.strictEqual(temporary.length, 1)
            const missing = yield* kernel.invoke(threadsGet, { thread: temporary[0]! }).pipe(Effect.flip)
            assert.strictEqual(missing._tag, 'ThreadNotFound')
          }),
      })
    }),
  )

  it.effect('a second call while one is running gets AlreadyRunning and the CLI starts once', () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const cli = fakeCli({
        onRun: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)

            return { reply: 'Generated during concurrency' }
          }),
      })
      yield* titleKernel({
        config: { model: route('claude-code/haiku', null, null) },
        cli,
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const first = yield* generate(kernel, thread.id).pipe(Effect.forkScoped)
            yield* Deferred.await(started)
            const second = yield* generate(kernel, thread.id).pipe(Effect.flip)
            assert.strictEqual(second._tag, 'ThreadTitleAlreadyRunning')
            assert.strictEqual(second.message, 'a title is already being generated for this thread')
            assert.strictEqual(cli.calls.length, 1)
            yield* Deferred.succeed(release, undefined)
            const answer = yield* Fiber.join(first)
            assert.strictEqual(answer.title, 'Generated during concurrency')
            assert.strictEqual(cli.calls.length, 1)
          }),
      }).pipe(Effect.scoped)
    }),
  )

  it.effect('a rename during the call wins over the generated title', () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const cli = fakeCli({
        onRun: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)

            return { reply: 'Generated title after rename' }
          }),
      })
      yield* titleKernel({
        config: { model: route('claude-code/haiku', null, null) },
        cli,
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const running = yield* generate(kernel, thread.id).pipe(Effect.forkScoped)
            yield* Deferred.await(started)
            yield* TestClock.adjust('10 millis')
            const renamed = yield* kernel.invoke(threadsRename, { thread: thread.id, title: 'A person’s title' }).pipe(withInvocation(alice))
            yield* Deferred.succeed(release, undefined)
            const failed = yield* Fiber.join(running).pipe(Effect.flip)
            assert.strictEqual(failed._tag, 'ThreadTitleRenamedMeanwhile')
            assert.instanceOf(failed, ThreadTitleRenamedMeanwhile)
            assert.notInclude(failed.message, thread.id)
            const after = yield* kernel.invoke(threadsGet, { thread: thread.id })
            assert.strictEqual(after.title, 'A person’s title')
            assert.strictEqual(after.updatedAt, renamed.updatedAt)
          }),
      }).pipe(Effect.scoped)
    }),
  )

  it.effect('a title turn still running past 60 seconds is stopped, typed, and its temporary thread is gone (TestClock)', () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const temporary: Array<string> = []
      const cli = fakeCli({
        onRun: (input, control) =>
          Effect.gen(function* () {
            temporary.push(input.threadId)
            yield* Deferred.succeed(started, undefined)
            yield* control.interrupted

            return { state: 'cancelled' }
          }),
      })
      yield* titleKernel({
        config: { model: route('claude-code/haiku', null, null) },
        cli,
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const running = yield* generate(kernel, thread.id).pipe(Effect.forkScoped)
            yield* Deferred.await(started)
            const existing = yield* Effect.map(kernel.invoke(threadsList, {}), list => list.threads.map(each => each.id))
            assert.notInclude(existing, temporary[0]!)
            yield* TestClock.adjust('60 seconds')
            const failed = yield* Fiber.join(running).pipe(Effect.flip)
            assert.strictEqual(failed._tag, 'ThreadTitleUnavailable')
            assert.include(failed.message, '60 seconds')
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Original title')
            const gone = yield* kernel.invoke(threadsGet, { thread: temporary[0]! }).pipe(Effect.flip)
            assert.strictEqual(gone._tag, 'ThreadNotFound')
          }),
      }).pipe(Effect.scoped)
    }),
  )

  it.effect('the temporary thread is absent from lists, counts and search while the turn runs, and gone after', () =>
    Effect.gen(function* () {
      const temporary: Array<string> = []
      const seen = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const cli = fakeCli({
        onRun: (input, control) =>
          Effect.gen(function* () {
            temporary.push(input.threadId)
            const list = yield* control.kernel.invoke(threadsList, {}).pipe(Effect.orDie)
            assert.notInclude(
              list.threads.map(thread => thread.id),
              input.threadId,
            )
            const counts = yield* control.kernel.invoke(threadsCounts, {}).pipe(Effect.orDie)
            assert.strictEqual(counts.all, 1, 'only the real thread is counted')
            const byId = yield* control.kernel.invoke(threadsSearch, { query: input.threadId }).pipe(Effect.orDie)
            assert.deepStrictEqual(byId.hits, [])
            const byTitle = yield* control.kernel.invoke(threadsSearch, { query: 'Thread title' }).pipe(Effect.orDie)
            assert.notInclude(
              byTitle.hits.map(hit => hit.thread.id),
              input.threadId,
            )
            yield* Deferred.succeed(seen, undefined)
            yield* Deferred.await(release)

            return { reply: 'Title from hidden thread' }
          }),
      })
      yield* titleKernel({
        config: { model: route('claude-code/haiku', null, null) },
        cli,
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const running = yield* generate(kernel, thread.id).pipe(Effect.forkScoped)
            yield* Deferred.await(seen)
            yield* Deferred.succeed(release, undefined)
            const answer = yield* Fiber.join(running)
            assert.strictEqual(answer.title, 'Title from hidden thread')
            assert.strictEqual(temporary.length, 1)
            const gone = yield* kernel.invoke(threadsGet, { thread: temporary[0]! }).pipe(Effect.flip)
            assert.strictEqual(gone._tag, 'ThreadNotFound')
          }),
      }).pipe(Effect.scoped)
    }),
  )
})

describe('threads.generateTitle errors and model choice', () => {
  it.effect('with no model chosen it says so and names Settings › Plugins › Generated titles, calling no model', () =>
    Effect.gen(function* () {
      const prompts: Array<Prompt.Prompt> = []
      yield* titleKernel({
        turns: [],
        onPrompt: prompt => prompts.push(prompt),
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const refused = yield* generate(kernel, thread.id).pipe(Effect.flip)
            assert.strictEqual(refused._tag, 'ThreadTitleModelNotChosen')
            assert.instanceOf(refused, ThreadTitleModelNotChosen)
            assert.strictEqual(refused.message, 'No title model is chosen.')
            assert.strictEqual(refused.hint, 'Choose one in Settings › Plugins › Generated titles.')
            assert.strictEqual(prompts.length, 0)
          }),
      })
    }),
  )

  it.effect('an archived thread is refused with ThreadArchived before any model call', () =>
    Effect.gen(function* () {
      const prompts: Array<Prompt.Prompt> = []
      yield* titleKernel({
        config: { model: route() },
        turns: [{ text: ['Never asked'] }],
        onPrompt: prompt => prompts.push(prompt),
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const archived = yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(withInvocation(alice))
            assert.isNotNull(archived.archivedAt)
            const refused = yield* generate(kernel, thread.id).pipe(Effect.flip)
            assert.strictEqual(refused._tag, 'ThreadArchived')
            assert.strictEqual(prompts.length, 0)
          }),
      })
    }),
  )

  it.effect('makes room for thinking in OpenAI and OpenRouter only when no output limit is set', () =>
    Effect.gen(function* () {
      const cases = [
        { model: 'openai/titler', effort: 'high' as const, expected: 24_576 + 200 },
        { model: 'openrouter/titler', effort: 'high' as const, expected: 24_576 + 200 },
        { model: 'openai/titler', effort: 'high' as const, limit: 500, expected: 500 },
        { model: 'scripted/titler', effort: 'high' as const, expected: 200 },
      ]
      for (const each of cases) {
        const requests: Array<ModelRequest> = []
        const provider = each.model.split('/')[0] ?? ''
        const plugin = scriptedModels({
          provider,
          models: ['titler'],
          turns: [
            request => {
              requests.push(request)
              return { text: ['Generated title'] }
            },
          ],
        })
        const extra = provider === 'scripted' ? [] : [plugin]
        yield* titleKernel({
          config: {
            model: route(each.model, null, each.effort),
            ...(each.limit === undefined ? {} : { maxOutputTokens: each.limit }),
          },
          ...(provider === 'scripted'
            ? {
                turns: [
                  request => {
                    requests.push(request)
                    return { text: ['Generated title'] }
                  },
                ],
              }
            : {}),
          plugins: extra,
          use: kernel =>
            Effect.gen(function* () {
              const thread = yield* createThread(kernel, 'Title for output room')
              yield* send(kernel, thread.id, 'fix the login page')
              yield* generate(kernel, thread.id)
              assert.strictEqual(requests[0]?.maxOutputTokens, each.expected, `${each.model} ${each.effort} ${String(each.limit)}`)
            }),
        })
      }
    }),
  )

  it.effect('a thread with only a picture asks for a message and calls no model', () =>
    Effect.gen(function* () {
      const prompts: Array<Prompt.Prompt> = []
      yield* titleKernel({
        config: { model: route() },
        turns: [{ text: ['Must not answer'] }],
        onPrompt: prompt => prompts.push(prompt),
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* kernel
              .invoke(messagesSend, {
                thread: thread.id,
                parts: [{ _tag: 'AttachmentRef', uri: 'artifact:only-a-picture', mediaType: 'image/png' }],
              })
              .pipe(withInvocation(alice))
            const failed = yield* generate(kernel, thread.id).pipe(Effect.flip)
            assert.strictEqual(failed._tag, 'ThreadTitleUnavailable')
            assert.include(failed.message, 'has no messages to name it from')
            assert.notInclude(failed.message, thread.id)
            assert.strictEqual(prompts.length, 0)
          }),
      })
    }),
  )

  it.effect('an answer over 120 characters is refused while 120 fits and is cut as before', () =>
    Effect.gen(function* () {
      const fitted = 'a'.repeat(120)
      const tooLong = 'b'.repeat(121)
      yield* titleKernel({
        config: { model: route() },
        turns: [{ text: [fitted] }, { text: [tooLong] }],
        use: kernel =>
          Effect.gen(function* () {
            const first = yield* createThread(kernel, 'First')
            yield* send(kernel, first.id, 'fix the login page')
            const short = yield* generate(kernel, first.id)
            assert.strictEqual(short.title, `${'a'.repeat(59)}…`)
            assert.strictEqual(short.outcome, 'renamed')

            const second = yield* createThread(kernel, 'Second')
            yield* send(kernel, second.id, 'fix the login page')
            const refused = yield* generate(kernel, second.id).pipe(Effect.flip)
            assert.strictEqual(refused._tag, 'ThreadTitleRefused')
            assert.include(refused.message, 'answered a text too long for a title')
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: second.id })).title, 'Second')
          }),
      })
    }),
  )

  it.effect('a rate-limited API title call is one attempt: no retry and no configured fallback', () =>
    Effect.gen(function* () {
      let prompts = 0
      yield* titleKernel({
        config: { model: route() },
        turns: [{ fail: 'rate-limited' }, { text: ['Should not answer'] }],
        modelsSettings: {
          retry: { retries: 2, baseDelayMillis: 1_000_000 },
          fallbacks: [['scripted/titler', 'scripted/other']],
        },
        onPrompt: () => {
          prompts += 1
        },
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const failed = yield* generate(kernel, thread.id).pipe(Effect.flip)
            assert.strictEqual(failed._tag, 'ThreadTitleUnavailable')
            assert.match(failed.message, /rate.?limit/i)
            assert.strictEqual(prompts, 1)
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Original title')
          }),
      })
    }),
  )

  it.effect('an unusable answer is refused and keeps the old title', () =>
    Effect.gen(function* () {
      yield* titleKernel({
        config: { model: route() },
        turns: [{ text: ['\n   \n'] }],
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const refused = yield* generate(kernel, thread.id).pipe(Effect.flip)
            assert.strictEqual(refused._tag, 'ThreadTitleRefused')
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Original title')
          }),
      })
    }),
  )
})

class TestNoAccount extends Schema.TaggedError<TestNoAccount>()('NoAccountAvailable', {
  kind: Schema.String,
  skipped: Schema.Array(Schema.Struct({ account: Schema.String, reason: Schema.String })),
  hint: Schema.String,
}) {}

const testAccountsSelect = defineOperation({
  id: 'accounts.select',
  kind: 'query',
  input: Schema.Struct({ kind: Schema.String, model: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ account: Schema.Struct({ id: Schema.String }) }),
  error: TestNoAccount,
})

const fakeAccounts = (
  answer: Effect.Effect<{ readonly account: { readonly id: string } }, TestNoAccount>,
  seen?: Array<{ readonly kind: string; readonly model?: string | undefined }>,
) =>
  definePlugin({
    id: 'fake-accounts',
    version: '1.0.0',
    operations: [testAccountsSelect],
    setup: Effect.succeed([
      contribute(testAccountsSelect).impl({
        name: 'fake',
        run: input =>
          Effect.suspend(() => {
            seen?.push({ kind: input.kind, model: input.model })
            return answer
          }),
      }),
    ]),
  })

describe('title route corrections', () => {
  it.effect('an automatic CLI route asks accounts.select and pins the chosen account on agent.run', () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly kind: string; readonly model?: string | undefined }> = []
      const cli = fakeCli({ onRun: () => Effect.succeed({ reply: 'Account title' }) })
      yield* titleKernel({
        config: { model: route('claude-code/haiku', null, null) },
        cli,
        plugins: [fakeAccounts(Effect.succeed({ account: { id: 'claude-auto' } }), seen)],
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const generated = yield* generate(kernel, thread.id)
            assert.strictEqual(generated.title, 'Account title')
            assert.deepStrictEqual(seen, [{ kind: 'claude', model: 'claude-code/haiku' }])
            assert.strictEqual(cli.calls.length, 1)
            assert.strictEqual(cli.calls[0]?.route?.account, 'claude-auto')
          }),
      })
    }),
  )

  it.effect('an accounts.select refusal starts no turn and keeps its message and hint', () =>
    Effect.gen(function* () {
      const cli = fakeCli({})
      yield* titleKernel({
        config: { model: route('claude-code/haiku', null, null) },
        cli,
        plugins: [
          fakeAccounts(
            Effect.fail(
              new TestNoAccount({
                kind: 'claude',
                skipped: [{ account: 'spent', reason: 'quota exhausted' }],
                hint: 'Add another Claude account or choose another model.',
              }),
            ),
          ),
        ],
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const refused = yield* generate(kernel, thread.id).pipe(Effect.flip)
            assert.strictEqual(refused._tag, 'ThreadTitleUnavailable')
            assert.include(refused.message, 'spent (quota exhausted)')
            assert.include(refused.hint, 'Add another Claude account')
            assert.strictEqual(cli.calls.length, 0)
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Original title')
          }),
      })
    }),
  )

  it.effect('a short prefix and the full id share one running title call', () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const cli = fakeCli({
        onRun: () =>
          Effect.gen(function* () {
            calls += 1
            if (calls > 1) return { reply: 'Second title' }
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)

            return { reply: 'First title' }
          }),
      })
      yield* titleKernel({
        config: { model: route('claude-code/haiku', null, null) },
        cli,
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const first = yield* generate(kernel, thread.id).pipe(Effect.forkScoped)
            yield* Deferred.await(started)
            const second = yield* generate(kernel, thread.id.slice(0, 8)).pipe(Effect.flip)
            assert.strictEqual(second._tag, 'ThreadTitleAlreadyRunning')
            assert.strictEqual(calls, 1)
            yield* Deferred.succeed(release, undefined)
            assert.strictEqual((yield* Fiber.join(first)).title, 'First title')
            assert.strictEqual(calls, 1)
          }),
      }).pipe(Effect.scoped)
    }),
  )

  it.effect('a pinned spent account parks, fails at once with limit and reset, cancels the run and removes its temp thread', () =>
    Effect.gen(function* () {
      const resetAt = Date.parse('2026-12-27T00:00:00.000Z')
      const temporary: Array<string> = []
      const cli = fakeCli({
        onRun: input => {
          temporary.push(input.threadId)
          return Effect.succeed({
            state: 'waiting',
            pendingWait: {
              key: 'quota-reset:1',
              kind: 'timer',
              until: resetAt,
              event: null,
              reason: { label: 'Quota spent', detail: 'the account is spent', hint: null, attempt: null, attempts: null, retryNow: null },
            },
          })
        },
      })
      yield* titleKernel({
        config: { model: route('claude-code/haiku', 'claude-default', null) },
        cli,
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const failed = yield* generate(kernel, thread.id).pipe(Effect.flip)
            assert.strictEqual(failed._tag, 'ThreadTitleUnavailable')
            assert.include(failed.message, 'account limit reached')
            assert.include(failed.message, new Date(resetAt).toISOString())
            assert.include(failed.hint, 'Settings › Plugins › Generated titles')
            assert.strictEqual(cli.calls.length, 1)
            const detail = cli.runDetails.get(cli.calls[0]?.runId ?? '')
            assert.strictEqual(detail?.state, 'cancelled', 'the parked run ends cancelled, never waiting')
            assert.strictEqual(detail?.pendingWait, null)
            const gone = yield* kernel.invoke(threadsGet, { thread: temporary[0]! }).pipe(Effect.flip)
            assert.strictEqual(gone._tag, 'ThreadNotFound')
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Original title')
          }),
      })
    }),
  )

  it.effect('a sign-in park says the account must be signed in again', () =>
    Effect.gen(function* () {
      const cli = fakeCli({
        onRun: () =>
          Effect.succeed({
            state: 'waiting',
            pendingWait: {
              key: 'sign-in:1',
              kind: 'event',
              until: null,
              event: 'accounts.signed-in',
              reason: { label: 'Waiting for sign-in', detail: 'sign in to the account', hint: null, attempt: null, attempts: null, retryNow: null },
            },
          }),
      })
      yield* titleKernel({
        config: { model: route('claude-code/haiku', 'claude-default', null) },
        cli,
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'fix the login page')
            const failed = yield* generate(kernel, thread.id).pipe(Effect.flip)
            assert.strictEqual(failed._tag, 'ThreadTitleUnavailable')
            assert.include(failed.message, 'signed in again')
            assert.include(failed.hint, 'Settings › Plugins › Generated titles')
          }),
      })
    }),
  )
})

describe('automatic titles and idle default', () => {
  it.effect('default configuration makes no model call and no brief; automatic asked does not title either', () =>
    Effect.gen(function* () {
      const prompts: Array<Prompt.Prompt> = []
      const cli = fakeCli({})
      yield* titleKernel({
        cli,
        turns: [],
        onPrompt: prompt => prompts.push(prompt),
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'first message')
            yield* send(kernel, thread.id, 'answer from the agent', agentInvocation)
            for (let i = 0; i < 5; i++) yield* Effect.yieldNow
            assert.strictEqual(prompts.length, 0)
            assert.strictEqual(cli.calls.length, 0)
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Original title')
          }),
      })
      const promptsFalse: Array<Prompt.Prompt> = []
      yield* titleKernel({
        config: { model: route(), automatic: 'asked' },
        turns: [{ text: ['Must not be called'] }],
        onPrompt: prompt => promptsFalse.push(prompt),
        use: kernel =>
          Effect.gen(function* () {
            const thread = yield* createThread(kernel)
            yield* send(kernel, thread.id, 'first message')
            yield* send(kernel, thread.id, 'answer from the agent', agentInvocation)
            for (let i = 0; i < 5; i++) yield* Effect.yieldNow
            assert.strictEqual(promptsFalse.length, 0)
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Original title')
          }),
      })
    }),
  )

  it.effect('a chosen CLI route names a new thread automatically after its first answer', () =>
    Effect.gen(function* () {
      const named = yield* Deferred.make<void>()
      const cli = fakeCli({
        onRun: input => {
          assert.strictEqual(input.isolation, 'no-tools')
          return Effect.succeed({ reply: 'Automatic CLI title' })
        },
      })
      const probe = definePlugin({
        id: 'rename-probe',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(threadsRename).observe({
            name: 'renamed',
            tap: event => (event._tag === 'Succeeded' && event.output.title === 'Automatic CLI title' ? Deferred.succeed(named, undefined) : Effect.void),
          }),
        ]),
      })
      yield* titleKernel({
        config: { model: route('claude-code/haiku', null, null) },
        cli,
        plugins: [probe],
        use: kernel =>
          Effect.gen(function* () {
            const first = 'the login page loops back'
            const thread = yield* createThread(kernel, ThreadTitles.fromMessage(first))
            yield* send(kernel, thread.id, first)
            yield* send(kernel, thread.id, 'Fixed the redirect.', agentInvocation)
            yield* Deferred.await(named)
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Automatic CLI title')
            assert.strictEqual(cli.calls.length, 1)
          }),
      }).pipe(Effect.scoped)
    }),
  )

  it.effect('threads.retitle writes with expectedTitle and skips when renamed meanwhile', () =>
    Effect.gen(function* () {
      const override = definePlugin({
        id: 'rename-during-suggestion',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(threadsSuggestTitle).impl({
            name: 'test',
            strength: 'force',
            run: input =>
              Effect.gen(function* () {
                const kernel = yield* Kernel
                yield* kernel.invoke(threadsRename, { thread: input.thread, title: 'Renamed meanwhile' }).pipe(withInvocation(alice), Effect.orDie)

                return { title: 'New title from suggestion', suggestedBy: 'test', model: null, costMicros: 0 }
              }),
          }),
        ]),
      })
      yield* titleKernel({
        config: { model: route(), automatic: 'asked' },
        plugins: [override],
        use: kernel =>
          Effect.gen(function* () {
            const first = 'first message'
            const thread = yield* createThread(kernel, ThreadTitles.fromMessage(first))
            yield* send(kernel, thread.id, first)
            const answer = yield* send(kernel, thread.id, 'first answer', agentInvocation)
            const retitled = yield* kernel.invoke(threadsRetitle, { thread: thread.id, answer: answer.id }).pipe(withInvocation(alice))
            assert.deepStrictEqual(retitled, { title: 'Renamed meanwhile', renamed: false, skipped: 'renamed-meanwhile' })
          }),
      })
    }),
  )

  it.effect('a temporary thread is never retitled by the automatic observer', () =>
    Effect.gen(function* () {
      const cli = fakeCli({})
      yield* titleKernel({
        config: { model: route('claude-code/haiku', null, null) },
        cli,
        use: kernel =>
          Effect.gen(function* () {
            const temp = yield* kernel.invoke(threadsCreateTemporary, { title: 'Temporary' }).pipe(withInvocation(alice))
            assert.strictEqual(temp.temporary, true)
            yield* send(kernel, temp.id, 'an answer in a temporary thread', agentInvocation)
            for (let i = 0; i < 5; i++) yield* Effect.yieldNow
            assert.strictEqual(cli.calls.length, 0)
            const retitled = yield* kernel.invoke(threadsRetitle, { thread: temp.id, answer: 'any' }).pipe(withInvocation(alice))
            assert.strictEqual(retitled.renamed, false)
            assert.strictEqual(cli.calls.length, 0)
          }),
      })
    }),
  )
})

describe('the title context', () => {
  it('cuts a long message in the middle without splitting a surrogate pair', () => {
    const long = `${'a'.repeat(900)}😀${'b'.repeat(900)}`
    const cut = cutTitleText(long, 200)
    assert.isAtMost(cut.length, 200)
    assert.include(cut, '[Content truncated]')
    assert.isTrue(cut.isWellFormed(), 'no lone surrogate survives the cut')
    assert.isTrue(cut.startsWith('a'.repeat(60)))
    assert.isTrue(cut.endsWith('b'.repeat(60)))
    const emoji = cutTitleText(`😀${'x'.repeat(200)}`, 30)
    assert.isTrue(emoji.isWellFormed())
  })

  it('keeps the messages at most 8,000 characters, newest people first and answers reserved', () => {
    const first = { id: '1', seq: 1, prefix: 'PERSON:\n', text: 'first'.repeat(400) }
    const later = Array.from({ length: 100 }, (_, index) => ({
      id: `p${index}`,
      seq: index + 2,
      prefix: 'PERSON:\n',
      text: `person-${index} ` + 'z'.repeat(400),
    }))
    const answers = Array.from({ length: 20 }, (_, index) => ({
      id: `a${index}`,
      seq: 200 + index,
      prefix: 'ASSISTANT:\n',
      text: `answer-${index} ` + 'y'.repeat(500),
    }))
    const conversation = formatTitleConversation({ first, laterPeople: later.toReversed(), answers: answers.toReversed() })
    assert.isAtMost(conversation.length, titleContextChars)
    assert.include(conversation, 'person-99')
  })

  it.effect(
    'reads bounded pages on a 400-message thread and carries a late message of the person',
    () =>
      Effect.gen(function* () {
        const prompts: Array<Prompt.Prompt> = []
        const sizes: Array<number> = []
        const counting = definePlugin({
          id: 'count-messages-pages',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(messagesList).observe({
              name: 'sizes',
              tap: event => (event._tag === 'Succeeded' ? Effect.sync(() => void sizes.push(event.output.messages.length)) : Effect.void),
            }),
          ]),
        })
        yield* titleKernel({
          config: { model: route(), automatic: 'asked' },
          turns: [{ text: ['The flux capacitor fix'] }],
          onPrompt: prompt => prompts.push(prompt),
          plugins: [counting],
          use: kernel =>
            Effect.gen(function* () {
              const thread = yield* createThread(kernel, 'Long thread')
              yield* send(kernel, thread.id, 'first prompt about the widget')
              for (let seq = 2; seq <= 400; seq++) {
                const text = seq === 360 ? 'LATE_PERSON_MESSAGE about the flux capacitor' : `agent answer ${seq} ` + 'x'.repeat(120)
                yield* send(kernel, thread.id, text, seq === 360 ? alice : agentInvocation)
              }
              yield* generate(kernel, thread.id)
              assert.strictEqual(prompts.length, 1)
              const conversation = conversationOf(promptText(prompts[0]!))
              assert.isAtMost(conversation.length, 8000)
              assert.include(conversation, 'LATE_PERSON_MESSAGE')
              assert.include(conversation, 'first prompt about the widget')
              assert.isAbove(sizes.length, 0)
              assert.isAtMost(
                sizes.reduce((sum, size) => sum + size, 0),
                250,
                'bounded first and newest pages only, not the whole 400-message thread',
              )
            }),
        })
      }),
    30_000,
  )
})

describe('threads.generateTitle when an external CLI turn fails', () => {
  const model = 'claude-code/claude-haiku-9-9'
  const hint = 'Check the account and its CLI or provider, or name another model in Settings › Plugins › Generated titles.'
  const cliFixture = new URL('./fixtures/fake-title-cli.mjs', import.meta.url).pathname
  const agentRuntimeCli = new URL('../../agent-runtimes/test/fixtures/fake-cli.mjs', import.meta.url).pathname

  const failTitle = (kernel: KernelShape, prompt: string) =>
    Effect.gen(function* () {
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Original title' })
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: prompt }] })
      const failed = yield* Effect.flip(kernel.invoke(threadsGenerateTitle, { thread: thread.id }))
      assert.strictEqual(failed._tag, 'ThreadTitleUnavailable')
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id })).title, 'Original title')

      return failed
    })

  it.live(
    'reports the external failure as one bounded line without its run hint, stderr or hidden thread',
    () =>
      withTitleCli({ model, cli: { binary: process.execPath, args: [cliFixture] } }, kernel =>
        Effect.gen(function* () {
          const reported = yield* failTitle(kernel, 'fix the login page')
          assert.strictEqual(
            reported.message,
            "the title model claude-code/claude-haiku-9-9 could not answer: There's an issue with the selected model (claude-haiku-9-9). It may not exist or you may not have access to it",
          )
          assert.strictEqual(reported.hint, hint)
          assert.notInclude(reported.message, 'agent.run')
          assert.notInclude(reported.message, 'notre ops')
          assert.notInclude(reported.message, 'stderr')
          assert.notMatch(reported.message, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u)

          const exited = yield* failTitle(kernel, 'LONG_EXIT_MARKER fix the login page')
          const prefix = `the title model ${model} could not answer: `
          assert.isTrue(exited.message.startsWith(`${prefix}the external agent exited with code 3 (stderr: fake-title-cli: exited after reading `))
          assert.isTrue(exited.message.endsWith('…)'))
          assert.isAtMost([...exited.message].length, [...prefix].length + 240)
          assert.notInclude(exited.message, 'Check that claude is authenticated')
          assert.notInclude(exited.message, 'agent.run')
        }),
      ),
    20_000,
  )

  it.live(
    'keeps an exiting CLI’s code and last non-empty stderr line inside the closing parenthesis',
    () =>
      withTitleCli({ model, cli: { binary: process.execPath, args: [cliFixture] } }, kernel =>
        Effect.gen(function* () {
          const prefix = `the title model ${model} could not answer: `
          for (const [prompt, expected] of [
            ['MULTILINE_EXIT_MARKER fix the login page', 'the external agent exited with code 3 (stderr: fake-title-cli: the model does not exist)'],
            ['BLANK_STDERR_MARKER fix the login page', 'the external agent exited with code 3 (stderr: fake-title-cli: could not list the models)'],
          ] as const) {
            const failed = yield* failTitle(kernel, prompt)
            assert.strictEqual(failed.message, `${prefix}${expected}`)
          }
        }),
      ),
    20_000,
  )

  it.live(
    'keeps the last non-empty stderr line when a CLI reports only a placeholder failure',
    () =>
      withTitleCli({ model, cli: { binary: process.execPath, args: [cliFixture] } }, kernel =>
        Effect.gen(function* () {
          const prefix = `the title model ${model} could not answer: `
          const stderr = ' (stderr: fake-title-cli: the model route is unavailable)'
          const reported = yield* failTitle(kernel, 'PLACEHOLDER_INVALID_MARKER fix the login page')
          assert.strictEqual(reported.message, `${prefix}the Claude Code result reported an error${stderr}`)
          const failed = yield* failTitle(kernel, 'PLACEHOLDER_FAILED_MARKER fix the login page')
          assert.strictEqual(failed.message, `${prefix}codex app-server reported the turn failed${stderr}`)
        }),
      ),
    20_000,
  )

  it.live(
    'keeps an exiting CLI’s code and stderr without the run hint',
    () =>
      withTitleCli({ model, cli: { binary: process.execPath, args: [agentRuntimeCli] } }, kernel =>
        Effect.gen(function* () {
          const failed = yield* failTitle(kernel, 'fix the crash-me bug')
          assert.strictEqual(
            failed.message,
            'the title model claude-code/claude-haiku-9-9 could not answer: the external agent exited with code 3 (stderr: fake-claude: crashed)',
          )
          assert.strictEqual(failed.hint, hint)
          assert.notInclude(failed.message, 'agent.run')
          assert.notInclude(failed.message, 'notre ops')
          assert.notInclude(failed.message, 'Check that')
        }),
      ),
    20_000,
  )
})
