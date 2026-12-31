import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runKind, runsStop, runsDriving, runsList, runsStart } from '@notrecode/runs'
import { type Message, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Ref, Schedule, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentInterrupt, agentRun, agentSteer } from '../src/index.ts'
import { agentQueueAdd, agentQueueList, agentQueueMove, agentQueuePause, agentQueueSend } from '../src/queue-contracts.ts'
import { fixtureTools, gatedTurn, scratch, session, type SessionOptions, settled } from './harness.ts'

/**
 * The message queue with two servers on one home (2026-12-24: a server that started while another was sending put the
 * row back and sent it too). A claim says until when it holds: a live sender keeps its row, a dead one's is settled,
 * and the thread stores one post per row whoever sends it.
 */

const model = 'scripted/default'
const loop = { agents: [{ id: 'default', model }] }

const texts = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [`${message.author.kind}:${part.text}`] : [])))

const messagesOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => texts(page.messages)))

const rowOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(agentQueueList, { threadId }), found => found.messages[0]))

const often = Schedule.spaced('20 millis')

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 10_000)

interface Gate {
  readonly reached: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
}
const gate = Effect.gen(function* () {
  return { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() } satisfies Gate
})

/** Holds this server's post of `mail` until `release`: a sender stalled right before its post. */
const holdsPost = (held: Gate) =>
  definePlugin({
    id: 'fixture-holds-post',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(messagesSend).prepare({
        name: 'fixture-holds-post',
        map: input =>
          input.parts.some(part => part._tag === 'Text' && part.text === 'mail')
            ? Deferred.succeed(held.reached, undefined).pipe(Effect.andThen(Deferred.await(held.release)), Effect.as(input))
            : Effect.succeed(input),
      }),
    ]),
  })

/** Says when this server's recovery looked at `threadId`, a thread it reaches after it settled what was being sent. */
const saysRecovered = (threadId: string, recovered: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-says-recovered',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(runsList).observe({
        name: 'fixture-says-recovered',
        tap: event => (event._tag === 'Started' && event.input.threadId === threadId ? Effect.asVoid(Deferred.succeed(recovered, undefined)) : Effect.void),
      }),
    ]),
  })

/** The home's database, to write what a server that died left: no test can make a process die between two statements. */
const database = Effect.gen(function* () {
  const sql = yield* Deferred.make<SqlClient.SqlClient>()
  const plugin = definePlugin({
    id: 'fixture-database',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      yield* Deferred.succeed(sql, yield* SqlClient.SqlClient)

      return []
    }),
  })

  return { plugin, sql: Deferred.await(sql) }
})

/** A thread that ran one turn, so a settled row is sent without waiting for another. */
const ranOnce = Effect.gen(function* () {
  const kernel = yield* Kernel
  const thread = yield* kernel.invoke(threadsCreate, { title: 'two servers' })
  yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
  yield* settled((yield* kernel.invoke(agentRun, { threadId: thread.id })).runId)

  return thread.id
})

const answered = (threadId: string) =>
  messagesOf(threadId).pipe(Effect.repeat({ schedule: often, until: found => found.includes('agent:mail read') }), Effect.timeout('5 seconds'))
const once = ['human:first', 'agent:first done', 'human:mail', 'agent:mail read']

describe('the message queue with two servers on one home', () => {
  live('a server that starts while another is sending leaves the message to it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      const recovered = yield* Deferred.make<void>()
      yield* session(
        { ...dirs, agentLoop: loop, plugins: [holdsPost(held)], turns: [{ text: ['first done'] }, { text: ['mail read'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* ranOnce
          yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail' })
          yield* Deferred.await(held.reached)
          const paused = yield* kernel.invoke(threadsCreate, { title: 'read last' })
          yield* kernel.invoke(agentQueuePause, { threadId: paused.id })
          yield* kernel.invoke(agentQueueAdd, { threadId: paused.id, text: 'waits' })
          yield* session(
            { ...dirs, agentLoop: loop, plugins: [saysRecovered(paused.id, recovered)], turns: [{ text: ['mail read'] }] },
            Effect.gen(function* () {
              yield* Deferred.await(recovered)
              const row = yield* rowOf(threadId)
              assert.strictEqual(row?.state, 'sending', 'the first server still sends it')
              assert.isNull(row?.retryAt, 'the end of a claim is not the time of a next try')
              yield* Deferred.succeed(held.release, undefined)
              assert.deepStrictEqual(yield* answered(threadId), once)
            }),
          )
        }),
      )
    }),
  )

  live('a slow send keeps its row past the time a claim holds', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      const db = yield* database
      const agentLoop = { ...loop, queue: { claimMillis: 60 } }
      yield* session(
        { ...dirs, agentLoop, plugins: [holdsPost(held), db.plugin], turns: [{ text: ['first done'] }, { text: ['mail read'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const sql = yield* db.sql
          const threadId = yield* ranOnce
          yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail' })
          yield* Deferred.await(held.reached)
          const end = sql<{ readonly sending_until: number }>`SELECT sending_until FROM message_queue WHERE thread_id = ${threadId}`.pipe(
            Effect.map(rows => rows[0]?.sending_until ?? 0),
          )
          const first = yield* end
          yield* end.pipe(Effect.repeat({ schedule: often, until: now => now > first + 120 }))
          assert.strictEqual((yield* rowOf(threadId))?.state, 'sending')
          yield* Deferred.succeed(held.release, undefined)
          assert.deepStrictEqual(yield* answered(threadId), once)
        }),
      )
    }),
  )

  for (const ran of [true, false])
    live(`a sender that died before its post: a running server sends the message once (${ran ? 'after a turn' : 'on a new thread'})`, () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const db = yield* database
        yield* session(
          {
            ...dirs,
            agentLoop: { ...loop, queue: { claimMillis: 60 } },
            plugins: [db.plugin],
            turns: [...(ran ? [{ text: ['first done'] }] : []), { text: ['mail read'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const sql = yield* db.sql
            const threadId = ran ? yield* ranOnce : (yield* kernel.invoke(threadsCreate, { title: 'new' })).id
            yield* sql`INSERT INTO message_queue (id, thread_id, text, created_at, seq, state, sending_until) VALUES ('row', ${threadId}, 'mail', 1, 1, 'sending', 1)`
            assert.deepStrictEqual((yield* answered(threadId)).slice(-2), once.slice(-2))
            assert.lengthOf(yield* messagesOf(threadId), ran ? 4 : 2)
          }),
        )
      }),
    )

  live('a sender that died after its post: the message is uncertain, and one press posts it once more', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const db = yield* database
      yield* session(
        { ...dirs, agentLoop: { ...loop, queue: { claimMillis: 60 } }, plugins: [db.plugin], turns: [{ text: ['first done'] }, { text: ['mail read'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const sql = yield* db.sql
          const threadId = yield* ranOnce
          const first = (yield* kernel.invoke(messagesList, { thread: threadId, limit: 1 })).messages[0]
          assert.isDefined(first)
          // What the dead sender posted, under the row's id: here the thread's first message stands in for it.
          yield* sql`UPDATE messages SET correlation_id = 'row' WHERE id = ${first?.id ?? ''}`
          yield* sql`INSERT INTO message_once (thread_id, once, message_id) VALUES (${threadId}, 'row', ${first?.id ?? ''})`
          yield* sql`INSERT INTO message_queue (id, thread_id, text, created_at, seq, state, sending_until) VALUES ('row', ${threadId}, 'mail', 1, 1, 'sending', 1)`
          const row = yield* rowOf(threadId).pipe(Effect.repeat({ schedule: often, until: found => found?.state !== 'sending' }), Effect.timeout('5 seconds'))
          assert.strictEqual(row?.state, 'uncertain')
          assert.isNull(row?.retryAt)
          assert.deepStrictEqual(yield* messagesOf(threadId), ['human:first', 'agent:first done'], 'nothing is sent again on its own')
          yield* kernel.invoke(agentQueueSend, { threadId, id: 'row' })
          assert.deepStrictEqual(yield* answered(threadId), once)
        }),
      )
    }),
  )

  live('a sender that stalled past its time and still posts adds no second message', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      const db = yield* database
      const slow = { ...loop, queue: { claimMillis: 600_000, retryMillis: [600_000] } }
      yield* session(
        {
          ...dirs,
          agentLoop: slow,
          plugins: [holdsPost(held), db.plugin],
          turns: [{ text: ['first done'] }, { text: ['mail read'] }, { text: ['mail read'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const sql = yield* db.sql
          const threadId = yield* ranOnce
          yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail' })
          yield* Deferred.await(held.reached)
          // Its process stood still: the end of its claim passed and it moved nothing on.
          yield* sql`UPDATE message_queue SET sending_until = 1 WHERE thread_id = ${threadId}`
          yield* session(
            { ...dirs, agentLoop: { ...loop, queue: { claimMillis: 60 } }, turns: [{ text: ['mail read'] }] },
            Effect.gen(function* () {
              assert.deepStrictEqual(yield* answered(threadId), once)
              yield* Deferred.succeed(held.release, undefined)
              yield* rowOf(threadId).pipe(Effect.repeat({ schedule: often, until: row => row === undefined }), Effect.timeout('5 seconds'))
            }),
          )
          const posts = (yield* messagesOf(threadId)).filter(text => text === 'human:mail')
          assert.lengthOf(posts, 1)
        }),
      )
    }),
  )
})

/** What this server answers when asked which turns it drives; without one, the runs plugin answers for it. */
const drives = (answer: Effect.Effect<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture-drives',
    version: '1.0.0',
    setup: Effect.succeed([contribute(runsDriving).around({ name: 'fixture-drives', wrap: () => () => Effect.map(answer, runIds => ({ runIds })) })]),
  })

/** An external runtime on a server that does not hold the turn's CLI: a steer goes to the queue, naming the turn. */
const queuesSteers = definePlugin({
  id: 'fixture-queues-steers',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(agentSteer).around({
      name: 'fixture-queues-steers',
      wrap: () => input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { threadId } = (yield* Effect.orDie(kernel.invoke(runsList, { limit: 1 })))[0] ?? { threadId: null }
          const { queued } = yield* Effect.orDie(
            kernel.invoke(agentQueueAdd, { threadId: threadId ?? '', text: input.text, steers: { runId: input.runId, mode: 'next-step' } }),
          )

          return { runId: input.runId, queuedId: queued.id, mode: 'next-step' as const, delivered: 'queued' as const }
        }),
    }),
  ]),
})

const neverEndsKind = 'fixture.never-ends.turn'
/** A turn of another runtime that reads no message and runs until it is cancelled. */
const neverEnds = (started: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-never-ends',
    version: '1.0.0',
    setup: Effect.succeed(
      runKind({
        kind: neverEndsKind,
        description: 'A fixture turn that never ends by itself.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      }),
    ),
  })

const byMail = withInvocation({ participant: { id: 'mail:agent:other', kind: 'automation' }, scope: {}, correlationId: 'by-mail' })

const quick = { ...gatedTurn.agentLoop, queue: { claimMillis: 60 } }
const turns = [...gatedTurn.turns, { text: ['next turn'] }, { text: ['turn after'] }]

/** A turn that runs on this server until `held.release`, on a new thread. */
const running = (held: Gate) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'steered from elsewhere' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
    const { runId } = yield* kernel.invoke(agentRun, { threadId: thread.id })
    yield* Deferred.await(held.reached)

    return { threadId: thread.id, runId }
  })

const queueOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    Effect.map(kernel.invoke(agentQueueList, { threadId }), found => found.messages.map(row => `${row.text}:${row.state}`)),
  )

const until = <A, E, R>(read: Effect.Effect<A, E, R>, good: (found: A) => boolean) =>
  read.pipe(Effect.repeat({ schedule: often, until: good }), Effect.timeout('5 seconds'))
const people = (found: ReadonlyArray<string>) => found.filter(text => text.startsWith('human:'))

describe('a message for a turn another server drives', () => {
  live('the driving server steers the rows naming its turn in, once and in order, ahead of the ordinary ones', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      yield* session(
        { ...dirs, agentLoop: quick, plugins: [fixtureTools(held)], turns },
        Effect.gen(function* () {
          const { threadId, runId } = yield* running(held)
          yield* session(
            { ...dirs, agentLoop: quick, plugins: [fixtureTools(held)], turns: [] },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* kernel.invoke(agentQueueAdd, { threadId, text: 'ordinary' })
              yield* kernel.invoke(agentQueueAdd, { threadId, text: 'one', steers: { runId } })
              yield* kernel.invoke(agentQueueAdd, { threadId, text: 'two', steers: { runId } })
              yield* until(queueOf(threadId), found => found.length === 1)
              assert.deepStrictEqual(yield* queueOf(threadId), ['ordinary:queued'])
              assert.deepStrictEqual(people(yield* messagesOf(threadId)), ['human:first', 'human:one', 'human:two'], 'posted while the turn runs')
            }),
          )
          yield* Deferred.succeed(held.release, undefined)
          yield* settled(runId)
          yield* until(queueOf(threadId), found => found.length === 0)
          assert.deepStrictEqual(people(yield* messagesOf(threadId)), ['human:first', 'human:one', 'human:two', 'human:ordinary'])
        }),
      )
    }),
  )

  live('Send now for such a turn hands the row to the driving server, and no copy stays', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      yield* session(
        { ...dirs, agentLoop: quick, plugins: [fixtureTools(held)], turns },
        Effect.gen(function* () {
          const { threadId, runId } = yield* running(held)
          yield* session(
            { ...dirs, agentLoop: quick, plugins: [fixtureTools(held), queuesSteers], turns: [] },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const { queued } = yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail' })
              const { sent } = yield* kernel.invoke(agentQueueSend, { threadId, id: queued.id })
              assert.strictEqual(sent?.runId, runId)
              yield* until(queueOf(threadId), found => found.length === 0)
              assert.deepStrictEqual(people(yield* messagesOf(threadId)), ['human:first', 'human:mail'])
            }),
          )
          yield* Deferred.succeed(held.release, undefined)
          yield* settled(runId)
        }),
      )
    }),
  )

  live('a turn that ends before anyone took the row: it goes out as the next turn, once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      yield* session(
        // As a server on older code: it takes no row for its running turn.
        { ...dirs, agentLoop: quick, plugins: [fixtureTools(held), drives(Effect.succeed([]))], turns },
        Effect.gen(function* () {
          const { threadId, runId } = yield* running(held)
          yield* session(
            { ...dirs, agentLoop: quick, plugins: [fixtureTools(held)], turns },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail', steers: { runId } })
              yield* Deferred.succeed(held.release, undefined)
              yield* settled(runId)
              yield* until(queueOf(threadId), found => found.length === 0)
              const found = yield* until(messagesOf(threadId), texts => texts.length > 3 && !(texts.at(-1) ?? '').startsWith('human:'))
              assert.deepStrictEqual(people(found), ['human:first', 'human:mail'])
              assert.isBelow(found.indexOf('agent:after the gate'), found.indexOf('human:mail'), 'the first turn had ended')
            }),
          )
        }),
      )
    }),
  )

  live('a row whose turn ended while the thread went on is steered into the turn that runs now, once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      yield* session(
        { ...dirs, agentLoop: quick, plugins: [fixtureTools(held)], turns: [{ text: ['first done'] }, ...turns] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* ranOnce
          const [ended] = yield* kernel.invoke(runsList, { threadId, limit: 1 })
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'second' }] })
          const { runId } = yield* kernel.invoke(agentRun, { threadId })
          yield* Deferred.await(held.reached)
          yield* kernel.invoke(agentQueueAdd, { threadId, text: 'ordinary' })
          yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail', steers: { runId: ended?.runId ?? '' } })
          yield* until(queueOf(threadId), found => found.length === 1)
          assert.deepStrictEqual(yield* queueOf(threadId), ['ordinary:queued'])
          assert.deepStrictEqual(people(yield* messagesOf(threadId)), ['human:first', 'human:second', 'human:mail'], 'posted while the turn runs')
          yield* Deferred.succeed(held.release, undefined)
          yield* settled(runId)
        }),
      )
    }),
  )

  // 2026-12-26: a thread moved from Codex to Claude for a usage limit read its waiting mail only when the moved turn ended.
  for (const moved of [true, false])
    live(
      `mail behind a turn that was ended ${moved ? 'is read by the running turn of the agent that took over' : 'keeps waiting when the same agent goes on'}`,
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const held = yield* gate
          const cli = yield* Deferred.make<void>()
          const gated = moved ? turns : [...gatedTurn.turns.slice(0, 1), ...turns]
          yield* session(
            { ...dirs, agentLoop: quick, plugins: [fixtureTools(held), neverEnds(cli)], turns: gated },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'moved' })
              const threadId = thread.id
              yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'first' }] })
              yield* moved
                ? kernel.invoke(runsStart, { kind: neverEndsKind, input: {}, threadId }).pipe(Effect.forkChild, Effect.andThen(Deferred.await(cli)))
                : kernel.invoke(agentRun, { threadId }).pipe(Effect.andThen(Deferred.await(held.reached)))
              const [cut] = yield* kernel.invoke(runsList, { threadId, limit: 1 })
              yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail' }).pipe(byMail)
              yield* kernel.invoke(agentQueueAdd, { threadId, text: 'typed' })
              yield* kernel.invoke(runsStop, { runId: cut?.runId ?? '', reason: 'the thread goes on', force: true })
              yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'go on' }] })
              const { runId } = yield* kernel.invoke(agentRun, { threadId, agent: 'default' })
              // Read by the running turn after everything older that is aimed at it.
              yield* kernel.invoke(agentQueueAdd, { threadId, text: 'aimed', steers: { runId } })
              yield* until(messagesOf(threadId), found => found.includes('human:aimed'))
              // The message is posted before its row leaves the queue.
              yield* until(queueOf(threadId), found => found.length === (moved ? 1 : 2))
              assert.deepStrictEqual(yield* queueOf(threadId), moved ? ['typed:queued'] : ['typed:queued', 'mail:queued'], 'a person first')
              const posts = (yield* messagesOf(threadId)).filter(text => text.endsWith(':mail'))
              assert.deepStrictEqual(posts, moved ? ['automation:mail'] : [], 'posted once, while the turn runs')
              yield* Deferred.succeed(held.release, undefined)
              yield* settled(runId)
            }),
          )
        }),
    )

  live('a turn that moves to another server between the claim and the post: the row goes back, and its new driver posts it once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      const asked = yield* Ref.make(0)
      const moved = yield* Deferred.make<void>()
      const turn = yield* Deferred.make<string>()
      const first = Effect.gen(function* () {
        const count = yield* Ref.updateAndGet(asked, before => before + 1)
        if (count === 2) yield* Deferred.succeed(moved, undefined)

        return count === 1 ? [yield* Deferred.await(turn)] : []
      })
      const second = Effect.gen(function* () {
        return (yield* Deferred.isDone(moved)) ? [yield* Deferred.await(turn)] : []
      })
      yield* session(
        { ...dirs, agentLoop: quick, plugins: [fixtureTools(held), drives(first)], turns },
        Effect.gen(function* () {
          const { threadId, runId } = yield* running(held)
          yield* Deferred.succeed(turn, runId)
          yield* session(
            { ...dirs, agentLoop: quick, plugins: [fixtureTools(held), drives(second)], turns: [] },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail', steers: { runId } })
              yield* until(queueOf(threadId), found => found.length === 0)
              assert.isTrue(yield* Deferred.isDone(moved), 'the first driver asked again after its claim')
              assert.deepStrictEqual(people(yield* messagesOf(threadId)), ['human:first', 'human:mail'], 'posted while the turn runs')
            }),
          )
          yield* Deferred.succeed(held.release, undefined)
          yield* settled(runId)
        }),
      )
    }),
  )

  for (const posted of [false, true])
    live(`a taker that died ${posted ? 'after its post: the row is uncertain' : 'before its post: the driver steers the row in once'}`, () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const held = yield* gate
        const db = yield* database
        yield* session(
          { ...dirs, agentLoop: quick, plugins: [fixtureTools(held), db.plugin], turns },
          Effect.gen(function* () {
            const sql = yield* db.sql
            const { threadId, runId } = yield* running(held)
            if (posted)
              yield* sql`UPDATE messages SET correlation_id = 'row' WHERE thread_id = ${threadId} AND seq = (SELECT MIN(seq) FROM messages WHERE thread_id = ${threadId})`
            yield* sql`INSERT INTO message_queue (id, thread_id, text, created_at, seq, state, sending_until, steers) VALUES ('row', ${threadId}, 'mail', 1, 1, 'sending', 1, ${runId})`
            const rows = yield* until(queueOf(threadId), found => found[0] === undefined || found[0] === 'mail:uncertain')
            assert.deepStrictEqual(rows, posted ? ['mail:uncertain'] : [])
            assert.deepStrictEqual(people(yield* messagesOf(threadId)), posted ? ['human:first'] : ['human:first', 'human:mail'])
            yield* Deferred.succeed(held.release, undefined)
            yield* settled(runId)
          }),
        )
      }),
    )

  live('a driver that dies between taking the row and its post: the row waits as `sending`, and the next driver posts it once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      const post = yield* gate
      const db = yield* database
      const died = yield* Deferred.make<void>()
      const turn = yield* Deferred.make<string>()
      const drivenWhile = (alive: boolean) =>
        Effect.gen(function* () {
          return (yield* Deferred.isDone(died)) === alive ? [] : [yield* Deferred.await(turn)]
        })
      yield* session(
        // Its claim lasts, so nothing settles the row before this server is dead.
        {
          ...dirs,
          agentLoop: { ...quick, queue: { claimMillis: 600_000 } },
          plugins: [fixtureTools(held), holdsPost(post), db.plugin, drives(drivenWhile(true))],
          turns,
        },
        Effect.gen(function* () {
          const sql = yield* db.sql
          const { threadId, runId } = yield* running(held)
          yield* Deferred.succeed(turn, runId)
          yield* session(
            { ...dirs, agentLoop: quick, plugins: [fixtureTools(held), drives(drivenWhile(false))], turns: [] },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail', steers: { runId } })
              yield* Deferred.await(post.reached)
              assert.deepStrictEqual(yield* queueOf(threadId), ['mail:sending'], 'taken is not delivered: the row is still listed')
              assert.deepStrictEqual(people(yield* messagesOf(threadId)), ['human:first'])
              // Dead: it renews nothing, so its claim passes, and the turn has another driver.
              yield* sql`UPDATE message_queue SET sending_until = 1 WHERE thread_id = ${threadId}`
              yield* Deferred.succeed(died, undefined)
              yield* until(queueOf(threadId), found => found.length === 0)
              assert.deepStrictEqual(people(yield* messagesOf(threadId)), ['human:first', 'human:mail'], 'the next driver posted it')
            }),
          )
          // Not dead after all, only stalled: its late post adds nothing.
          yield* Deferred.succeed(post.release, undefined)
          yield* Deferred.succeed(held.release, undefined)
          yield* settled(runId)
          assert.deepStrictEqual(people(yield* messagesOf(threadId)), ['human:first', 'human:mail'])
        }),
      )
    }),
  )

  live('a row naming a turn of another thread is refused', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { ...dirs, agentLoop: loop, turns: [{ text: ['first done'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* ranOnce
          const [run] = yield* kernel.invoke(runsList, { limit: 1 })
          const other = yield* kernel.invoke(threadsCreate, { title: 'other' })
          const refused = yield* Effect.flip(kernel.invoke(agentQueueAdd, { threadId: other.id, text: 'mail', steers: { runId: run?.runId ?? '' } }))
          assert.include(refused.message, 'is not a turn of this thread')
        }),
      )
    }),
  )
})

/** Queues `text` as an automation does: another agent's mail (`mail:…`) or a trigger's reminder (`trigger:…`). */
const queuedBy = (id: string, threadId: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentQueueAdd, { threadId, text })).pipe(
    withInvocation({ participant: { id, kind: 'automation' }, scope: {}, correlationId: `queued-${text}` }),
  )

/** The thread's messages without the held turn's own, once its queue is empty and `last` was answered. */
const readAfter = (threadId: string, last: string) =>
  Effect.gen(function* () {
    yield* until(queueOf(threadId), found => found.length === 0)
    const found = yield* until(messagesOf(threadId), texts => texts.includes(last))

    return found.slice(found.indexOf('agent:after the gate') + 1)
  })

describe('automatic messages that wait together', () => {
  /** Queues while a turn runs, lets the turn end, and reads what the thread's next turns were given. */
  const waiting = (options: {
    readonly queue: (threadId: string) => Effect.Effect<unknown, unknown, Kernel>
    readonly last: string
    readonly combineChars?: number
    readonly turns?: SessionOptions['turns']
  }) =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      const queue = { ...quick.queue, ...(options.combineChars === undefined ? {} : { combineChars: options.combineChars }) }

      return yield* session(
        { ...dirs, agentLoop: { ...quick, queue }, plugins: [fixtureTools(held)], turns: options.turns ?? turns },
        Effect.gen(function* () {
          const { threadId, runId } = yield* running(held)
          yield* options.queue(threadId)
          yield* Deferred.succeed(held.release, undefined)
          yield* settled(runId)

          return yield* readAfter(threadId, options.last)
        }),
      )
    })

  // 2026-12-24: 44 mails and reminders waited for one busy agent, and each would have had a turn of its own.
  live('mails queued while a turn runs are read by the one turn after it, oldest first', () =>
    Effect.gen(function* () {
      const read = yield* waiting({
        queue: threadId => Effect.forEach(['one', 'two', 'three'], text => queuedBy('mail:local', threadId, text)),
        last: 'agent:next turn',
      })
      assert.deepStrictEqual(read, ['automation:one', 'automation:two', 'automation:three', 'agent:next turn'])
    }),
  )

  live("a person's message goes before the mails that waited, in a turn of its own", () =>
    Effect.gen(function* () {
      const read = yield* waiting({
        queue: threadId =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* queuedBy('mail:local', threadId, 'one')
            yield* queuedBy('mail:local', threadId, 'two')
            yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mine' })
          }),
        last: 'agent:turn after',
      })
      assert.deepStrictEqual(read, ['human:mine', 'agent:next turn', 'automation:one', 'automation:two', 'agent:turn after'])
    }),
  )

  live("a person's messages keep their order among themselves, and the same words twice are two messages", () =>
    Effect.gen(function* () {
      const read = yield* waiting({
        queue: threadId =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* queuedBy('mail:local', threadId, 'one')
            yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mine' })
            yield* queuedBy('mail:local', threadId, 'two')
            yield* kernel.invoke(agentQueueAdd, { threadId, text: 'then mine' })
            yield* kernel.invoke(agentQueueAdd, { threadId, text: 'then mine' })
          }),
        last: 'agent:fifth turn',
        turns: [...turns, { text: ['fourth turn'] }, { text: ['fifth turn'] }],
      })
      assert.deepStrictEqual(read, [
        'human:mine',
        'agent:next turn',
        'human:then mine',
        'agent:turn after',
        'human:then mine',
        'agent:fourth turn',
        'automation:one',
        'automation:two',
        'agent:fifth turn',
      ])
    }),
  )

  live('a mail a person moved to the front stays there', () =>
    Effect.gen(function* () {
      const read = yield* waiting({
        queue: threadId =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mine' })
            yield* queuedBy('mail:local', threadId, 'one')
            const mail = (yield* kernel.invoke(agentQueueList, { threadId })).messages.find(queued => queued.text === 'one')
            yield* kernel.invoke(agentQueueMove, { threadId, id: mail?.id ?? '', index: 0 })
          }),
        last: 'agent:turn after',
      })
      assert.deepStrictEqual(read, ['automation:one', 'agent:next turn', 'human:mine', 'agent:turn after'])
    }),
  )

  live('two mails of agents that say the same are both read', () =>
    Effect.gen(function* () {
      const read = yield* waiting({
        queue: threadId => Effect.forEach(['done', 'other', 'done'], text => queuedBy('mail:local', threadId, text)),
        last: 'agent:next turn',
      })
      assert.deepStrictEqual(read, ['automation:done', 'automation:other', 'automation:done', 'agent:next turn'])
    }),
  )

  live('what does not fit in one turn is read whole by the turn after it', () =>
    Effect.gen(function* () {
      const long = 'x'.repeat(30)
      const read = yield* waiting({
        queue: threadId => Effect.forEach(['one', 'two', long], text => queuedBy('mail:local', threadId, text)),
        last: 'agent:turn after',
        combineChars: 20,
      })
      assert.deepStrictEqual(read, ['automation:one', 'automation:two', 'agent:next turn', `automation:${long}`, 'agent:turn after'])
    }),
  )

  live('of the same reminder only the newest is read, and one that says something else stays', () =>
    Effect.gen(function* () {
      const read = yield* waiting({
        queue: threadId =>
          Effect.gen(function* () {
            yield* queuedBy('trigger:a', threadId, 'look again')
            yield* queuedBy('mail:local', threadId, 'mail')
            yield* queuedBy('trigger:a', threadId, 'found 3')
            yield* queuedBy('trigger:b', threadId, 'look again')
            yield* queuedBy('trigger:a', threadId, 'look again')
          }),
        last: 'agent:next turn',
      })
      assert.deepStrictEqual(read, ['automation:mail', 'automation:found 3', 'automation:look again', 'automation:look again', 'agent:next turn'])
    }),
  )

  live('mails for a turn whose server never took them are read together once it ended', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      yield* session(
        // As a server on older code: it takes no row for its running turn.
        { ...dirs, agentLoop: quick, plugins: [fixtureTools(held), drives(Effect.succeed([]))], turns },
        Effect.gen(function* () {
          const { threadId, runId } = yield* running(held)
          const mail = (text: string) =>
            Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentQueueAdd, { threadId, text, steers: { runId } })).pipe(
              withInvocation({ participant: { id: 'mail:local', kind: 'automation' }, scope: {}, correlationId: `queued-${text}` }),
            )
          yield* mail('one')
          yield* mail('two')
          yield* Deferred.succeed(held.release, undefined)
          yield* settled(runId)
          assert.deepStrictEqual(yield* readAfter(threadId, 'agent:next turn'), ['automation:one', 'automation:two', 'agent:next turn'])
        }),
      )
    }),
  )
})

/** Two mails marked for the turn `runId`, as agents.send queues them for a turn that reads them. */
const markedMails = (threadId: string, runId: string) =>
  Effect.forEach(['one', 'two'], text =>
    Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentQueueAdd, { threadId, text, steers: { runId } })).pipe(
      withInvocation({ participant: { id: 'mail:local', kind: 'automation' }, scope: {}, correlationId: `queued-${text}` }),
    ),
  )
const automatic = (found: ReadonlyArray<string>) => found.filter(text => text.startsWith('automation:'))

/** This server drives nothing until `after`: its turn never got as far as taking a message. */
const drivesOnlyAfter = (after: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-drives-only-after',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(runsDriving).around({
        name: 'fixture-drives-only-after',
        wrap: next => input => Effect.flatMap(Deferred.isDone(after), done => (done ? next(input) : Effect.succeed({ runIds: [] }))),
      }),
    ]),
  })

describe('mails marked for a turn that never takes them', () => {
  for (const { how, state, second } of [
    { how: 'fails', state: 'failed', second: { fail: 'invalid-request' } },
    { how: 'is stopped', state: 'cancelled', second: { text: ['not reached'] } },
  ] as const)
    live(`the turn ${how}: they wait, and the next turn has each of them once, in order`, () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const held = yield* gate
        const over = yield* Deferred.make<void>()
        yield* session(
          {
            ...dirs,
            agentLoop: quick,
            plugins: [fixtureTools(held), drivesOnlyAfter(over)],
            turns: [...gatedTurn.turns.slice(0, 1), second, { text: ['next turn'] }, { text: ['turn after'] }, { text: ['last turn'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { threadId, runId } = yield* running(held)
            yield* markedMails(threadId, runId)
            if (state === 'cancelled') yield* kernel.invoke(agentInterrupt, { runId })
            yield* Deferred.succeed(held.release, undefined)
            assert.strictEqual((yield* settled(runId)).state, state)
            assert.deepStrictEqual(yield* queueOf(threadId), ['one:queued', 'two:queued'], 'nothing is lost')
            assert.deepStrictEqual(automatic(yield* messagesOf(threadId)), [], 'and nothing was read')
            yield* Deferred.succeed(over, undefined)
            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'go on' }] })
            yield* settled((yield* kernel.invoke(agentRun, { threadId })).runId)
            yield* until(queueOf(threadId), found => found.length === 0)
            const found = yield* until(messagesOf(threadId), texts => texts.includes('automation:two') && (texts.at(-1) ?? '').startsWith('agent:'))
            assert.deepStrictEqual(automatic(found), ['automation:one', 'automation:two'])
          }),
        )
      }),
    )

  live("a person's message on a thread whose turn failed goes out at once, before the mails that lie there", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      yield* session(
        {
          ...dirs,
          agentLoop: quick,
          plugins: [fixtureTools(held)],
          turns: [...gatedTurn.turns.slice(0, 1), { fail: 'invalid-request' }, { text: ['next turn'] }, { text: ['turn after'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { threadId, runId } = yield* running(held)
          yield* queuedBy('mail:local', threadId, 'one')
          yield* Deferred.succeed(held.release, undefined)
          assert.strictEqual((yield* settled(runId)).state, 'failed')
          yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mine' })
          yield* until(queueOf(threadId), found => found.length === 0)
          const found = yield* until(messagesOf(threadId), texts => texts.includes('agent:turn after'))
          assert.deepStrictEqual(found.slice(found.indexOf('human:mine')), ['human:mine', 'agent:next turn', 'automation:one', 'agent:turn after'])
        }),
      )
    }),
  )

  live('the server stops before it delivers them: the next server delivers each of them once, in order', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const held = yield* gate
      const never = yield* Deferred.make<void>()
      const threadId = yield* session(
        { ...dirs, agentLoop: quick, plugins: [fixtureTools(held), drivesOnlyAfter(never)], turns },
        Effect.gen(function* () {
          const started = yield* running(held)
          yield* markedMails(started.threadId, started.runId)
          assert.deepStrictEqual(yield* queueOf(started.threadId), ['one:queued', 'two:queued'])

          return started.threadId
        }),
      )
      yield* Deferred.succeed(held.release, undefined)
      yield* session(
        { ...dirs, agentLoop: quick, plugins: [fixtureTools(held)], turns: [{ text: ['next turn'] }, { text: ['turn after'] }, { text: ['last turn'] }] },
        Effect.gen(function* () {
          yield* until(queueOf(threadId), found => found.length === 0)
          const found = yield* until(messagesOf(threadId), texts => texts.includes('automation:two') && (texts.at(-1) ?? '').startsWith('agent:'))
          assert.deepStrictEqual(automatic(found), ['automation:one', 'automation:two'])
        }),
      )
    }),
  )
})
