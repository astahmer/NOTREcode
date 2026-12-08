import { contribute, Kernel, KernelHandle } from '@maocode/kernel'
import { runsGet, runsKinds, runsList, runsWatch } from '@maocode/runs/contracts'
import { type Migration, migrate } from '@maocode/storage'
import { messagesSend } from '@maocode/threads/contracts'
import { Array as Arr, Cause, Clock, Effect, Option, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentRun, agentSteer } from './contracts.ts'
import { agentQueueAdd, agentQueueList, agentQueueMove, agentQueueRemove, agentQueueSend, type QueuedMessage, QueueFailure } from './queue-contracts.ts'

/**
 * The thread message queue (`queue-contracts.ts`): rows in this plugin's table until they are sent. Every send claims
 * its row first (`DELETE … RETURNING`), so the turn-end follower, Send now and an add racing a turn's end send a message
 * once. The follower watches `runs.watch` from now on: a turn that completed while the process was down leaves its queue
 * waiting for Send now, never sent twice.
 */

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-message-queue',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        sql`CREATE TABLE message_queue (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, seq INTEGER NOT NULL)`,
      ),
    ),
  },
]

const activeStates: ReadonlyArray<string> = ['queued', 'running', 'waitingApproval', 'waiting', 'paused']

interface Row {
  readonly id: string
  readonly thread_id: string
  readonly text: string
  readonly created_at: number
}

const toMessage = (row: Row): QueuedMessage => ({ id: row.id, threadId: row.thread_id, text: row.text, createdAt: row.created_at })

const failure = (what: string) => (cause: { readonly _tag: string; readonly message?: string }) =>
  new QueueFailure({
    message: `${what} failed: ${cause._tag}${cause.message === undefined || cause.message === '' ? '' : `: ${cause.message}`}`,
    hint: 'Retry; if it keeps failing, check the thread with mao threads get and the runs plugin with mao plugins list.',
  })

export const queueContributions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'agent-queue', migrations })

  const list = (threadId: string) =>
    sql<Row>`SELECT id, thread_id, text, created_at FROM message_queue WHERE thread_id = ${threadId} ORDER BY seq`.pipe(Effect.map(rows => rows.map(toMessage)))

  /** Takes one row out of the queue: only the caller that gets it back sends it. */
  const claim = (threadId: string, id: string | undefined) =>
    (id === undefined
      ? sql<Row>`DELETE FROM message_queue WHERE id = (SELECT id FROM message_queue WHERE thread_id = ${threadId} ORDER BY seq LIMIT 1) RETURNING id, thread_id, text, created_at`
      : sql<Row>`DELETE FROM message_queue WHERE thread_id = ${threadId} AND id = ${id} RETURNING id, thread_id, text, created_at`
    ).pipe(Effect.map(rows => Option.fromUndefinedOr(rows[0])))

  /**
   * Moves one row to `index` of its thread's order by handing the thread's own seqs out again in the new order: the
   * other threads' rows keep theirs, and one transaction means a concurrent send claims either order, never a mix.
   */
  const move = (threadId: string, id: string, index: number) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<
          Row & { readonly seq: number }
        >`SELECT id, thread_id, text, created_at, seq FROM message_queue WHERE thread_id = ${threadId} ORDER BY seq`
        const moving = rows.find(row => row.id === id)
        if (moving === undefined) return { moved: false, messages: rows.map(toMessage) }
        const order = rows.filter(row => row.id !== id)
        order.splice(Math.min(index, order.length), 0, moving)
        yield* Effect.forEach(Arr.zip(order, rows), ([row, slot]) => sql`UPDATE message_queue SET seq = ${slot.seq} WHERE id = ${row.id}`, { discard: true })
        return { moved: true, messages: order.map(toMessage) }
      }),
    )

  /**
   * The run kinds that are a thread's turns: every kind `agent.run` starts, the native loop's and each external runtime's
   * (Claude Code, Codex…), read from the registry so a runtime loaded later counts without this plugin naming it.
   */
  const turnKinds = Effect.gen(function* () {
    const kernel = yield* Kernel
    const kinds = yield* kernel.invoke(runsKinds, {})
    return kinds.filter(kind => kind.startOperation === agentRun.id).map(kind => kind.kind)
  })

  const lastTurn = (threadId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const latest = yield* Effect.forEach(yield* turnKinds, kind => kernel.invoke(runsList, { kind, threadId, limit: 1 }), { concurrency: 'unbounded' })
      return Arr.reduce(latest.flat(), Option.none<(typeof latest)[number][number]>(), (last, run) =>
        Option.isSome(last) && last.value.updatedAt >= run.updatedAt ? last : Option.some(run),
      )
    })

  /**
   * Sends one claimed message: a steer on the thread's last turn, whichever runtime ran it (read at its next step while it
   * runs, a new turn once it ended, the same agent and model), or a first turn on a thread that never ran one.
   */
  const send = (threadId: string, text: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const last = yield* lastTurn(threadId)
      if (Option.isSome(last)) return { runId: (yield* kernel.invoke(agentSteer, { runId: last.value.runId, text })).runId }
      yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] })
      return { runId: (yield* kernel.invoke(agentRun, { threadId })).runId }
    })

  /** The next queued message of a thread whose turn just completed. */
  const sendNext = (threadId: string) =>
    Effect.gen(function* () {
      const claimed = yield* claim(threadId, undefined)
      if (Option.isNone(claimed)) return
      yield* send(threadId, claimed.value.text)
    })

  const handle = yield* KernelHandle
  const follow = Effect.gen(function* () {
    const kernel = yield* handle.ready
    yield* kernel.stream(runsWatch, { fromNow: true }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
      Stream.runForEach(event =>
        Effect.gen(function* () {
          const run = yield* kernel.invoke(runsGet, { runId: event.runId })
          if (run.threadId === null || !(yield* turnKinds).includes(run.kind)) return
          // A later turn of the same thread may already run (a steer started it): its own end sends the next one.
          const last = yield* lastTurn(run.threadId)
          if (Option.isSome(last) && last.value.runId !== run.runId) return
          yield* sendNext(run.threadId)
        }).pipe(
          Effect.provideService(Kernel, kernel),
          Effect.catchCause(cause => Effect.logWarning(`a queued message was not sent after turn ${event.runId}: ${Cause.pretty(cause)}`)),
        ),
      ),
    )
  })

  return {
    follow,
    contributions: [
      contribute(agentQueueList).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          list(input.threadId).pipe(
            Effect.map(messages => ({ messages })),
            Effect.mapError(failure('reading the queue')),
          ),
      }),
      contribute(agentQueueAdd).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const id = crypto.randomUUID()
            yield* sql`INSERT INTO message_queue (id, thread_id, text, created_at, seq) VALUES (${id}, ${input.threadId}, ${input.text}, ${now}, (SELECT COALESCE(MAX(seq), 0) + 1 FROM message_queue))`
            // Queued first, checked second: a turn that ended in between is caught here, the follower catches the rest.
            const last = yield* lastTurn(input.threadId)
            if (Option.isSome(last) && activeStates.includes(last.value.state))
              return { queued: { id, threadId: input.threadId, text: input.text, createdAt: now }, sent: null }
            const claimed = yield* claim(input.threadId, id)
            if (Option.isNone(claimed)) return { queued: null, sent: null }
            return { queued: null, sent: yield* send(input.threadId, claimed.value.text) }
          }).pipe(Effect.mapError(failure('queueing the message'))),
      }),
      contribute(agentQueueRemove).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          claim(input.threadId, input.id).pipe(
            Effect.map(claimed => ({ removed: Option.getOrNull(Option.map(claimed, toMessage)) })),
            Effect.mapError(failure('removing the message')),
          ),
      }),
      contribute(agentQueueMove).impl({
        name: 'native',
        strength: 'default',
        run: input => move(input.threadId, input.id, input.index).pipe(Effect.mapError(failure('moving the message'))),
      }),
      contribute(agentQueueSend).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const claimed = yield* claim(input.threadId, input.id)
            if (Option.isNone(claimed)) return { sent: null }
            return { sent: yield* send(input.threadId, claimed.value.text) }
          }).pipe(Effect.mapError(failure('sending the message'))),
      }),
    ],
  }
})
