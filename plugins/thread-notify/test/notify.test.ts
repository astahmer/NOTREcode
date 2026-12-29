import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { agentDelegate } from '@notrecode/delegation'
import { contribute } from '@notrecode/kernel/contribution'
import { principalOf } from '@notrecode/kernel/delegation'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsGet, runsList } from '@notrecode/runs/contracts'
import { turnUserOf } from '@notrecode/runs/turn-user'
import { messagesSend, threadsCreate, threadsGet, ThreadNotFound, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { Effect, Logger, Option, Schema } from 'effect'
import { threadsSubscriptions, threadsUnsubscribe } from '../src/index.ts'
import { threadNoticeExtension, ThreadNotice } from '../src/notice-data.ts'
import { WatchModel } from '../src/watch-model.ts'
import { agentOn, agentThread, nextNotice, noticeFeed, noticesOf, prompt, scratch, session, settled, textOf } from './harness.ts'

/** Real SQLite boots with a scripted turn each. The first test also loads every built-in plugin,
 * which passed 15 s on a host with several gates (2026-12-24); each wait after the start keeps its own limit of 4 to 6 s. */
const timeout = 45_000

const userText = (request: ModelRequest) => request.messages.flatMap(message => (message.role === 'user' ? [String(message.content)] : [])).join('\n')

/** The scripted agent: it acknowledges a turn-end notice and answers anything else with its standard line. */
const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['parser fixed'] })

/**
 * A coordinator that delegates one task, ends its turn, then summarizes the report; the child answers the task, and the
 * control thread, which is offered no delegation tool, answers plainly.
 */
const delegateScript = (request: ModelRequest) => {
  const text = userText(request)
  if (text.includes('count apples')) return { text: ['apples: 3'] }
  if (text.includes('control work')) return { text: ['control done'] }
  if (text.includes('Subagent results')) return { text: [`Summary: ${/apples: \d/u.exec(text)?.[0] ?? 'nothing'}`] }
  if (request.messages.at(-1)?.role === 'tool') return { text: ['Delegated; ending my turn until the child reports.'] }
  return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'count apples', title: 'apples' }] } }] }
}

describe('thread-notify', () => {
  it.live(
    'each turn end of a thread an agent created sends its creator exactly one notice',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Fix the parser' })
            const feed = yield* noticeFeed(kernel, lead.id)

            yield* prompt(kernel, child.id, 'fix it')
            const first = yield* nextNotice(feed)
            assert.include(textOf(first), '“Fix the parser”')
            assert.include(textOf(first), `(${child.id})`)
            assert.include(textOf(first), 'status: completed')
            assert.include(textOf(first), 'answer: parser fixed')
            assert.include(textOf(first), 'threads.unsubscribe')
            const part = first.parts.find(part => part._tag === 'Extension' && part.kind === threadNoticeExtension)
            assert.isDefined(part, 'the notice carries its typed payload')
            const payload = Schema.decodeUnknownSync(ThreadNotice)(part !== undefined && part._tag === 'Extension' ? part.data : undefined)
            assert.strictEqual(payload._tag, 'Turn')
            if (payload._tag !== 'Turn') return assert.fail('expected a turn notice')
            assert.strictEqual(payload.title, 'Fix the parser')
            assert.strictEqual(payload.status, 'completed')
            assert.deepStrictEqual(payload.answer, { text: 'parser fixed', cut: false })
            // The notice is not just posted: the creator's thread is woken to read it.
            const wake = yield* kernel.invoke(runsList, { threadId: lead.id, kind: 'agent.turn' }).pipe(Effect.repeat({ until: runs => runs.length >= 1 }))
            assert.isAtLeast(wake.length, 1, 'the creator thread got a turn to read the notice')
            const woken = yield* kernel.invoke(runsGet, { runId: wake[0]?.runId ?? '' })
            assert.deepStrictEqual(
              Option.map(turnUserOf(woken.input), user => [user.id, principalOf(user).id]),
              Option.some(['thread-notify', 'alice']),
              'the woken turn acts for the person the creator worked for',
            )

            // A provider answering plainly: the second turn ends with its own answer, one more notice.
            yield* prompt(kernel, child.id, 'do it again')
            const second = yield* nextNotice(feed)
            assert.include(textOf(second), `(${child.id})`)

            const notices = yield* noticesOf(kernel, lead.id)
            assert.strictEqual(notices.length, 2, 'one notice per turn, never two for one')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'notifyCreator: false starts the thread silently, while the thread beside it reports',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const silent = yield* agentThread(kernel, { creator: lead.id, title: 'Silent child', notifyCreator: false })
            const loud = yield* agentThread(kernel, { creator: lead.id, title: 'Loud child' })
            const feed = yield* noticeFeed(kernel, lead.id)

            // Silent settles first: had it recorded a subscription, its notice would arrive before Loud's.
            yield* prompt(kernel, silent.id, 'work quietly')
            yield* prompt(kernel, loud.id, 'work loudly')
            const notice = yield* nextNotice(feed)
            assert.include(textOf(notice), 'Loud child')
            const notices = yield* noticesOf(kernel, lead.id)
            assert.strictEqual(notices.length, 1)
            assert.notInclude(textOf(notices[0] ?? assert.fail('no notice')), 'Silent child')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a thread a person creates notifies nobody',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const human = yield* kernel.invoke(threadsCreate, { title: 'Human child' })
            const agent = yield* agentThread(kernel, { creator: lead.id, title: 'Agent child' })
            const feed = yield* noticeFeed(kernel, lead.id)

            // The person's turn settles first; only the agent-created thread's turn reaches the lead.
            yield* prompt(kernel, human.id, 'human work')
            yield* prompt(kernel, agent.id, 'agent work')
            const notice = yield* nextNotice(feed)
            assert.include(textOf(notice), 'Agent child')
            const notices = yield* noticesOf(kernel, lead.id)
            assert.strictEqual(notices.length, 1)
            assert.notInclude(textOf(notices[0] ?? assert.fail('no notice')), 'Human child')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'messages.send { watch: true } subscribes to a thread the caller did not create',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const watched = yield* kernel.invoke(threadsCreate, { title: 'Watched thread' })
            const plain = yield* kernel.invoke(threadsCreate, { title: 'Plain thread' })
            const feed = yield* noticeFeed(kernel, lead.id)

            // Both prompts are the lead agent's; only the watched one asked to hear the turn end.
            yield* kernel.invoke(messagesSend, { thread: plain.id, parts: [{ _tag: 'Text', text: 'no watch' }] }).pipe(withInvocation(agentOn(lead.id)))
            yield* kernel
              .invoke(messagesSend, { thread: watched.id, parts: [{ _tag: 'Text', text: 'status?' }], watch: true })
              .pipe(withInvocation(agentOn(lead.id)))
            // Plain settles first: had watch leaked to it, its notice would arrive first.
            yield* kernel.invoke(agentRun, { threadId: plain.id, wait: true })
            yield* kernel.invoke(agentRun, { threadId: watched.id, wait: true })

            const notice = yield* nextNotice(feed)
            assert.include(textOf(notice), 'Watched thread')
            const notices = yield* noticesOf(kernel, lead.id)
            assert.strictEqual(notices.length, 1)
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a failed threads.get keeps the watch a prompt asked for and logs a warning',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const failFor = { thread: '' }
        const failReads = definePlugin({
          id: 'fixture-fail-watched-read',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(threadsGet).around({
              name: 'fail-watched-read',
              wrap: next => input =>
                input.thread === failFor.thread
                  ? Effect.fail(new ThreadsStorageFailure({ message: 'the thread store is locked', hint: 'Read it again once the store opens.' }))
                  : next(input),
            }),
          ]),
        })
        yield* session(
          { home: dirs.home, script, plugins: [failReads] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const watched = yield* kernel.invoke(threadsCreate, { title: 'Watched thread' })
            failFor.thread = watched.id
            const warnings: Array<string> = []
            const logger = Logger.make(options => {
              if (options.logLevel === 'Warn') warnings.push(String(options.message))
            })
            yield* kernel
              .invoke(messagesSend, { thread: watched.id, parts: [{ _tag: 'Text', text: 'status?' }], watch: true })
              .pipe(withInvocation(agentOn(lead.id)), Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
            const listed = yield* kernel.invoke(threadsSubscriptions, { thread: watched.id }).pipe(
              Effect.repeat({
                until: answer => answer.watchers.some(entry => entry.thread === lead.id && entry.source === 'prompt'),
              }),
              Effect.timeout('5 seconds'),
            )
            assert.deepInclude(
              listed.watchers.map(entry => ({ thread: entry.thread, source: entry.source })),
              { thread: lead.id, source: 'prompt' },
            )
            assert.isTrue(
              warnings.some(line => /watched thread/.test(line) && /watch/.test(line)),
              `expected a warning about the failed watched-thread read, got ${JSON.stringify(warnings)}`,
            )
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a ThreadNotFound watched read records no watch and logs no warning',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const goneFor = { thread: '' }
        const goneReads = definePlugin({
          id: 'fixture-gone-watched-read',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(threadsGet).around({
              name: 'gone-watched-read',
              wrap: next => input =>
                input.thread === goneFor.thread
                  ? Effect.fail(new ThreadNotFound({ thread: input.thread, hint: 'Use a thread that still exists.' }))
                  : next(input),
            }),
          ]),
        })
        yield* session(
          { home: dirs.home, script, plugins: [goneReads] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const watched = yield* kernel.invoke(threadsCreate, { title: 'Watched thread' })
            goneFor.thread = watched.id
            const warnings: Array<string> = []
            const logger = Logger.make(options => {
              if (options.logLevel === 'Warn') warnings.push(String(options.message))
            })
            yield* kernel
              .invoke(messagesSend, { thread: watched.id, parts: [{ _tag: 'Text', text: 'status?' }], watch: true })
              .pipe(withInvocation(agentOn(lead.id)), Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
            const listed = yield* kernel.invoke(threadsSubscriptions, { thread: watched.id })
            assert.deepStrictEqual(listed.watchers, [])
            assert.deepStrictEqual(warnings, [])
          }),
        )
      }),
    timeout,
  )

  it.live(
    'unsubscribing stops the notices, and only that thread can remove its own subscription',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const first = yield* agentThread(kernel, { creator: lead.id, title: 'First child' })
            const second = yield* agentThread(kernel, { creator: lead.id, title: 'Second child' })
            const feed = yield* noticeFeed(kernel, lead.id)

            yield* prompt(kernel, first.id, 'one')
            yield* nextNotice(feed)

            // Another thread's scope cannot remove the lead's subscription.
            const outsider = yield* kernel.invoke(threadsCreate, { title: 'Outsider' })
            const refused = yield* kernel.invoke(threadsUnsubscribe, { threadId: first.id }).pipe(withInvocation(agentOn(outsider.id)))
            assert.isFalse(refused.removed)
            const removed = yield* kernel.invoke(threadsUnsubscribe, { threadId: first.id }).pipe(withInvocation(agentOn(lead.id)))
            assert.isTrue(removed.removed)
            const again = yield* kernel.invoke(threadsUnsubscribe, { threadId: first.id }).pipe(withInvocation(agentOn(lead.id)))
            assert.isFalse(again.removed, 'unsubscribing twice is a no-op')

            // First's next turn is silent now; Second's turn still reports, and settles after.
            yield* prompt(kernel, first.id, 'two')
            yield* prompt(kernel, second.id, 'three')
            const notice = yield* nextNotice(feed)
            assert.include(textOf(notice), 'Second child')
            const notices = yield* noticesOf(kernel, lead.id)
            assert.strictEqual(notices.length, 2, 'the unsubscribed thread reported no second time')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a delegated child reports through delegation alone, never a second creator notice',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script: delegateScript },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Coordinator' })
            // The coordinator agent delegates one task; delegation starts the child's turn itself.
            const delegated = yield* kernel.invoke(agentDelegate, { tasks: [{ task: 'count apples', title: 'apples' }] }).pipe(withInvocation(agentOn(lead.id)))
            yield* settled(kernel, delegated.children[0]?.runId ?? assert.fail('no child'))

            // Control: a thread the lead agent creates directly still reports; enqueue it last, so the count proves it.
            const control = yield* agentThread(kernel, { creator: lead.id, title: 'Control child' })
            const notices = yield* noticeFeed(kernel, lead.id)
            yield* prompt(kernel, control.id, 'control work')
            const notice = yield* nextNotice(notices)
            assert.include(textOf(notice), 'Control child')
            const all = yield* noticesOf(kernel, lead.id)
            assert.strictEqual(all.length, 1, 'the delegated child produced no generic notice on top of delegation.report')
            assert.notInclude(textOf(all[0] ?? assert.fail('no notice')), 'apples')
          }),
        )
      }),
    12_000,
  )

  it('refuses a self watch and a pair that would wake each other', () => {
    assert.isDefined(WatchModel.refusalOf({ subscriber: 'a', target: 'a', edges: [] }))
    const edges = [
      { subscriber: 'a', target: 'b' },
      { subscriber: 'b', target: 'c' },
    ]
    assert.isUndefined(WatchModel.refusalOf({ subscriber: 'a', target: 'c', edges }))
    assert.isDefined(WatchModel.refusalOf({ subscriber: 'c', target: 'a', edges }), 'a→b→c→a never stops')
    assert.isDefined(WatchModel.refusalOf({ subscriber: 'b', target: 'a', edges }), 'a→b→a never stops')
  })

  it('says a turn ended without an answer, and clips a long one', () => {
    const none = WatchModel.textOf({ title: 'Child', target: 'thread-1', status: 'failed', reason: 'out of tokens', answer: undefined, previewChars: 20 })
    assert.include(none, 'status: failed')
    assert.include(none, 'reason: out of tokens')
    assert.include(none, 'none — it ended without an answer')
    const long = WatchModel.textOf({ title: 'Child', target: 'thread-1', status: 'completed', reason: null, answer: 'x'.repeat(80), previewChars: 20 })
    assert.include(long, `answer: ${'x'.repeat(19)}…`)
  })
})
