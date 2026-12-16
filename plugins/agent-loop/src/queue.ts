import { draftsOpen, draftsUpdate } from '@notrecode/drafts/contracts'
import { DraftDocuments } from '@notrecode/drafts/document'
import { contribute } from '@notrecode/kernel/contribution'
import { ParticipantSchema } from '@notrecode/kernel/delegation'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { runsGet, runsKinds, runsList, runsWatch } from '@notrecode/runs/contracts'
import { type Migration, migrate } from '@notrecode/storage'
import { type Message, MessagePart, messagesList, messagesSend, threadsGet } from '@notrecode/threads/contracts'
import { Array, Cause, Clock, Effect, Option, Result, Schema, Scope, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentRun, agentSteer } from './contracts.ts'
import {
  agentQueueAdd,
  agentQueueList,
  agentQueueMove,
  agentQueuePause,
  agentQueueRemove,
  agentQueueResume,
  agentQueueSend,
  agentQueueTransfer,
  type QueuedMessage,
  QueuedState,
  QueueFailure,
} from './queue-contracts.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The thread message queue (`queue-contracts.ts`): rows in this plugin's table until their turn has started. Every send
 * claims its row first (`queued` → `sending`, one UPDATE), so the turn-end follower, Send now and an add racing a turn's
 * end send a message once; the row is deleted only after its turn started, so a server that stops in between leaves it
 * stored. The message is posted under the row's id as its correlation id: on the next boot a `sending` row whose post
 * is not in the thread goes back to `queued`, one whose post is there becomes `uncertain` (never re-sent on its own).
 * The follower then sends the queue of every thread whose last turn completed while no server watched.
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
  {
    id: '002-durable-rows',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all(
        [
          sql`ALTER TABLE message_queue ADD COLUMN client_id TEXT`,
          sql`ALTER TABLE message_queue ADD COLUMN state TEXT NOT NULL DEFAULT 'queued'`,
          sql`ALTER TABLE message_queue ADD COLUMN error TEXT`,
          sql`ALTER TABLE message_queue ADD COLUMN attachments TEXT`,
          sql`CREATE UNIQUE INDEX message_queue_client ON message_queue (thread_id, client_id) WHERE client_id IS NOT NULL`,
        ],
        { discard: true },
      ),
    ),
  },
  {
    id: '003-sender',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE message_queue ADD COLUMN sender TEXT`)),
  },
  {
    // The seq of the last message the queue posted on each thread: the next one waits until a turn answered it.
    id: '004-awaiting-answer',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE message_queue_awaiting (thread_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)`),
    ),
  },
  {
    // The running turn that refused a row on Send now: the row offers to stop it and send.
    id: '005-held-by',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE message_queue ADD COLUMN held_by TEXT`)),
  },
  {
    // A thread whose queue is paused: completed turns, recovery and adds leave the queue alone until it resumes.
    id: '006-paused',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE message_queue_paused (thread_id TEXT PRIMARY KEY, paused_at INTEGER NOT NULL)`),
    ),
  },
]

/** The prompt a turn's message read (its `agent.step` stamp): an answer covers the input up to it, not past it. */
const StepRead = Schema.Struct({ promptThrough: Schema.Number })
const decodeStepRead = Schema.decodeUnknownOption(StepRead)

/**
 * Whether `message` answers input at `seq`: an agent's message after it whose turn read it. A message stamped with the
 * prompt its turn read counts only when that prompt reached `seq` — a wake run's late output, posted after a queued
 * message it never read, answers nothing.
 */
const answers = (message: Message, seq: number) => {
  if (message.author.kind !== 'agent' || message.seq <= seq) return false
  const stamps = message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === 'agent.step' ? Option.toArray(decodeStepRead(part.data)) : []))
  return Array.isReadonlyArrayEmpty(stamps) || stamps.some(stamp => stamp.promptThrough >= seq)
}

const activeStates: ReadonlyArray<string> = ['queued', 'running', 'waitingApproval', 'waiting', 'paused']

/** The id prefix of a wake run (agent-runtimes `wake-<keeper>-<line>`). */
const wakeRunPrefix = 'wake-'

interface Row {
  readonly id: string
  readonly thread_id: string
  readonly text: string
  readonly created_at: number
  readonly state: string
  readonly error: string | null
  /** The attachment parts as JSON; null for a text-only message. */
  readonly attachments: string | null
  /** Who queued it, as JSON: the message is posted as them; null for a row queued before senders were kept. */
  readonly sender?: string | null
  /** The running turn that refused it on Send now; null otherwise. */
  readonly held_by?: string | null
}

/** The person a queued message is posted as: their own drafts (annotations) join it, and the thread names them. */
const decodeSender = Schema.decodeUnknownOption(Schema.fromJsonString(ParticipantSchema))
const encodeSender = Schema.encodeSync(Schema.fromJsonString(ParticipantSchema))

const isQueuedState = Schema.is(QueuedState)
const decodeAttachments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(MessagePart)))
const encodeAttachments = Schema.encodeSync(Schema.fromJsonString(Schema.Array(MessagePart)))
const attachmentsOf = (row: Row): ReadonlyArray<MessagePart> => (row.attachments === null ? [] : Option.getOrElse(decodeAttachments(row.attachments), () => []))

/** A wake run's input (agent-runtimes): it reads a background task's late output, never the thread's new input. */
const decodeWakeTurn = Schema.decodeUnknownOption(Schema.Struct({ wake: Schema.Struct({ keeperId: Schema.String }) }))
const externalPrefix = 'agent.external.'

const toMessage = (row: Row): QueuedMessage => ({
  id: row.id,
  threadId: row.thread_id,
  text: row.text,
  createdAt: row.created_at,
  attachments: attachmentsOf(row),
  state: isQueuedState(row.state) ? row.state : 'queued',
  error: row.error,
  heldBy: row.held_by ?? null,
})

type Refusal = { readonly _tag: string; readonly message?: string }

/** A refusal in one line: its message, else its tag. */
const reasonOf = (cause: Refusal) => (cause.message === undefined || cause.message === '' ? cause._tag : cause.message)

const failure = (what: string) => (cause: Refusal) =>
  new QueueFailure({
    message: `${what} failed: ${cause._tag}${cause.message === undefined || cause.message === '' ? '' : `: ${cause.message}`}`,
    // The queue's own refusal already names the person's next step.
    hint:
      cause instanceof QueueFailure
        ? cause.hint
        : 'Retry; if it keeps failing, check the thread with notre threads get and the runs plugin with notre plugins list.',
  })

/** Why a row is `uncertain`: in the person's words, with what to do. */
const uncertainReason =
  'The server stopped after this message was posted and before its turn was known to start. Check the thread: Send now sends it again, Remove drops it.'

export const queueContributions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  /** The plugin's lifetime: a message added to an idle thread is sent on it, after its add answered. */
  const scope = yield* Scope.Scope
  yield* migrate({ plugin: 'agent-queue', migrations })

  const list = (threadId: string) =>
    sql<Row>`SELECT id, thread_id, text, created_at, state, error, attachments, sender, held_by FROM message_queue WHERE thread_id = ${threadId} ORDER BY seq`.pipe(
      Effect.map(rows => rows.map(toMessage)),
    )

  /** The thread's persisted pause: nothing moves a paused queue but a resume or a Send now. */
  const isPaused = (threadId: string) => Effect.map(sql`SELECT 1 FROM message_queue_paused WHERE thread_id = ${threadId}`, rows => rows.length > 0)

  const pause = (threadId: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      yield* sql`INSERT INTO message_queue_paused (thread_id, paused_at) VALUES (${threadId}, ${now}) ON CONFLICT (thread_id) DO NOTHING`
    })

  /**
   * Takes one row for sending: only the caller whose UPDATE moved it to `sending` sends it, and only when no other row
   * of the thread is already being sent. The follower takes the first `queued` row; Send now takes the named one in any
   * state but `sending`, because a person may resend a failed or uncertain message. One send per thread at a time: two
   * completions, or an add racing one, must never post two queued messages side by side.
   */
  const claim = (threadId: string, id: string | undefined) =>
    (id === undefined
      ? sql<Row>`UPDATE message_queue SET state = 'sending', error = NULL, held_by = NULL WHERE id = (SELECT id FROM message_queue WHERE thread_id = ${threadId} AND state = 'queued' ORDER BY seq LIMIT 1) AND state = 'queued' AND NOT EXISTS (SELECT 1 FROM message_queue WHERE thread_id = ${threadId} AND state = 'sending') RETURNING id, thread_id, text, created_at, state, error, attachments, sender, held_by`
      : sql<Row>`UPDATE message_queue SET state = 'sending', error = NULL, held_by = NULL WHERE thread_id = ${threadId} AND id = ${id} AND state != 'sending' AND NOT EXISTS (SELECT 1 FROM message_queue WHERE thread_id = ${threadId} AND state = 'sending') RETURNING id, thread_id, text, created_at, state, error, attachments, sender, held_by`
    ).pipe(Effect.map(rows => Option.fromUndefinedOr(rows[0])))

  /** Removes a row a person took out; one being sent stays, so a send in flight is never cut in half. */
  const remove = (threadId: string, id: string) =>
    sql<Row>`DELETE FROM message_queue WHERE thread_id = ${threadId} AND id = ${id} AND state != 'sending' RETURNING id, thread_id, text, created_at, state, error, attachments, sender, held_by`.pipe(
      Effect.map(rows => Option.fromUndefinedOr(rows[0])),
    )

  /**
   * Moves one row to `index` of its thread's order by handing the thread's own seqs out again in the new order: the
   * other threads' rows keep theirs, and one transaction means a concurrent send claims either order, never a mix.
   */
  const move = (threadId: string, id: string, index: number) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<
          Row & { readonly seq: number }
        >`SELECT id, thread_id, text, created_at, state, error, attachments, sender, held_by, seq FROM message_queue WHERE thread_id = ${threadId} ORDER BY seq`
        const moving = rows.find(row => row.id === id)
        if (moving === undefined) return { moved: false, messages: rows.map(toMessage) }
        const order = rows.filter(row => row.id !== id)
        order.splice(Math.min(index, order.length), 0, moving)
        yield* Effect.forEach(Array.zip(order, rows), ([row, slot]) => sql`UPDATE message_queue SET seq = ${slot.seq} WHERE id = ${row.id}`, { discard: true })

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

  /**
   * The thread's most recent turn of any runtime, or none. A wake run (`wake-…`: a warm session reading its background
   * output) is not a turn the person's messages wait on: one that hung `running` held the queue for 20 hours (owner
   * 2026-12-14), so it never stands in for the thread's turn.
   */
  const lastTurn = (threadId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const latest = yield* Effect.forEach(yield* turnKinds, kind => kernel.invoke(runsList, { kind, threadId, limit: 8 }), { concurrency: 'unbounded' })
      const turns = latest.map(runs => runs.filter(run => !run.runId.startsWith(wakeRunPrefix)).slice(0, 1))

      return Array.reduce(turns.flat(), Option.none<(typeof latest)[number][number]>(), (last, run) =>
        Option.isSome(last) && last.value.updatedAt >= run.updatedAt ? last : Option.some(run),
      )
    })

  /** Notes that the queue's last post on `threadId` is `seq`: the next row waits until a turn answered it. */
  const awaitAnswer = (threadId: string, seq: number) =>
    sql`INSERT INTO message_queue_awaiting (thread_id, seq) VALUES (${threadId}, ${seq}) ON CONFLICT (thread_id) DO UPDATE SET seq = ${seq}`

  /**
   * Whether the message the queue last posted on the thread got its answer. One queued message per turn (owner
   * 2026-12-12: the whole queue went out when a turn ended): a turn that ends without having read it — a wake run posting
   * a background task's output, a turn the post joined — sends nothing more until the turn that answers it ends.
   */
  const lastPostAnswered = (threadId: string, completed: Option.Option<{ readonly runId: string; readonly createdAt: number }>) =>
    Effect.gen(function* () {
      const [awaiting] = yield* sql<{ readonly seq: number }>`SELECT seq FROM message_queue_awaiting WHERE thread_id = ${threadId}`
      if (awaiting === undefined) return true
      const kernel = yield* Kernel
      const answered = sql`DELETE FROM message_queue_awaiting WHERE thread_id = ${threadId} AND seq = ${awaiting.seq}`.pipe(Effect.as(true))
      // A turn that started after the post and is not a wake run read it, even one that wrote nothing back.
      if (Option.isSome(completed)) {
        const [posted] = (yield* kernel.invoke(messagesList, { thread: threadId, cursor: awaiting.seq - 1, limit: 1 })).messages
        const input = (yield* kernel.invoke(runsGet, { runId: completed.value.runId })).input
        const wake = Option.isSome(decodeWakeTurn(input))
        if (posted !== undefined && posted.seq === awaiting.seq && completed.value.createdAt >= posted.at && !wake) return yield* answered
      }
      let cursor = awaiting.seq
      // Bounded: a few pages after the post are enough to find its answer.
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
      for (let page = 0; page < 4; page++) {
        const read = yield* kernel.invoke(messagesList, { thread: threadId, cursor, limit: 200 })
        if (read.messages.some(message => answers(message, awaiting.seq))) return yield* answered
        if (read.next === null) return false
        cursor = read.next
      }

      return false
    })

  /**
   * Sends one claimed row under its own id as the correlation id: while the thread's last turn is active the whole row
   * (its text with its pictures, files and annotations) steers that turn, read at its next step; otherwise the message
   * is posted whole and its next turn starts on the same agent and model, also on a thread that never ran one. The row
   * is deleted once its turn started; a refusal leaves it `failed` with the reason, and a stop in between leaves it
   * `sending` for the next boot to settle.
   */
  const send = (row: Row) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const invocation = yield* CurrentInvocation
      // Posted as the person who queued it, not the follower that sends it (owner 2026-12-11: a queued message showed as
      // "project" and left its annotations behind in the composer).
      const sender = row.sender === null || row.sender === undefined ? Option.none() : decodeSender(row.sender)
      const participant = Option.match(sender, { onNone: () => invocation.participant, onSome: found => found })
      const posted = withInvocation({ ...invocation, participant, correlationId: row.id })
      const attachments = attachmentsOf(row)
      const parts: ReadonlyArray<MessagePart> = row.text === '' ? attachments : [{ _tag: 'Text', text: row.text }, ...attachments]
      const last = yield* lastTurn(row.thread_id)
      /**
       * Posts the whole message, pictures included, then starts the turn that answers it on the thread's agent and route
       * (owner 2026-12-15: both stick to the thread). A thread a CLI runtime served keeps that runtime: its turns are
       * not the loop's, so no `agent-loop.agent` names it.
       */
      const postAndRun = (previous: Option.Option<{ readonly runId: string; readonly kind: string }>) =>
        Effect.gen(function* () {
          const agent = Option.isSome(previous) && previous.value.kind.startsWith(externalPrefix) ? previous.value.kind.slice(externalPrefix.length) : undefined
          const message = yield* kernel.invoke(messagesSend, { thread: row.thread_id, parts }).pipe(posted)
          yield* awaitAnswer(row.thread_id, message.seq)

          const threadId = row.thread_id
          const turn: typeof agentRun.input.Type = agent === undefined ? { threadId } : { threadId, agent }
          return (yield* kernel.invoke(agentRun, turn).pipe(posted)).runId
        })
      // A steer on an active turn carries the whole row, pictures and annotations included; a turn that already ended
      // posts the message whole and starts its next turn.
      const started =
        Option.isSome(last) && (Array.isReadonlyArrayEmpty(attachments) || activeStates.includes(last.value.state))
          ? yield* kernel
              .invoke(agentSteer, { runId: last.value.runId, text: row.text, ...(Array.isReadonlyArrayNonEmpty(attachments) ? { attachments } : {}) })
              .pipe(
                posted,
                Effect.tap(steered => (steered.messageSeq === undefined ? Effect.void : awaitAnswer(row.thread_id, steered.messageSeq))),
                Effect.flatMap(steered =>
                  steered.delivered === 'queued'
                    ? stillQueued({
                        row,
                        heldBy: last.value.runId,
                        copy: steered.queuedId,
                        why: 'the running turn reads a new message only when it ends, so Send now cannot reach it',
                      })
                    : Effect.succeed(steered.runId),
                ),
              )
          : yield* postAndRun(last)
      yield* sql`DELETE FROM message_queue WHERE id = ${row.id}`

      return { runId: started }
    }).pipe(
      // Only a row this send still holds failed: one put back in the queue waits for its turn.
      Effect.tapError(error =>
        sql`UPDATE message_queue SET state = 'failed', error = ${reasonOf(error)} WHERE id = ${row.id} AND state = 'sending'`.pipe(Effect.ignore),
      ),
    )

  /**
   * Send now could not reach the running turn: a message with pictures, files or annotations never goes into it, and a
   * runtime that reads no message until its turn ends stored the steer in this queue again (`copy`, agent-runtimes' CLI
   * turns), which goes. The row keeps its place as `queued`, so the turn's completion sends it like any other; it names
   * the turn that held it (`heldBy`), so the row offers Stop and send (agent.interrupt that turn, then Send now, as DSH's
   * steer interrupts the running turn), and the refusal says what happens either way.
   */
  const stillQueued = (options: { readonly row: Row; readonly heldBy: string; readonly copy: string | undefined; readonly why: string }) =>
    Effect.gen(function* () {
      if (options.copy !== undefined) yield* sql`DELETE FROM message_queue WHERE id = ${options.copy} AND thread_id = ${options.row.thread_id}`
      yield* sql`UPDATE message_queue SET state = 'queued', error = NULL, held_by = ${options.heldBy} WHERE id = ${options.row.id} AND state = 'sending'`

      return yield* new QueueFailure({
        message: `${options.why}; the message stays queued in its place`,
        hint: 'It is sent as the next turn when this one completes, and Stop and send sends it now. If the turn is stopped or fails, it stays queued: press Send now then.',
      })
    })

  /** The next queued message of a thread whose turn just completed; `null` when nothing was sent. */
  const sendNext = (threadId: string) =>
    Effect.gen(function* () {
      if (yield* isPaused(threadId)) return null
      const claimed = yield* claim(threadId, undefined)
      if (Option.isNone(claimed)) return null
      return yield* send(claimed.value)
    })

  /** Sends the next row when the thread's last turn is `runId` (or any, when undefined) and it completed. */
  const sendAfter = (threadId: string, runId: string | undefined) =>
    Effect.gen(function* () {
      // A later turn of the same thread may already run (a steer started it): its own end sends the next one.
      const last = yield* lastTurn(threadId)
      if (Option.isNone(last) || last.value.state !== 'completed' || (runId !== undefined && last.value.runId !== runId)) return
      if (!(yield* lastPostAnswered(threadId, last))) return
      yield* sendNext(threadId)
    })

  /** Sends the next queued message unless the thread's turn still runs (a resume on a busy thread waits for its end). */
  const kick = (threadId: string) =>
    Effect.gen(function* () {
      const last = yield* lastTurn(threadId)
      if (Option.isSome(last) && activeStates.includes(last.value.state)) return null
      return yield* sendNext(threadId)
    })

  /** The meta key a composer draft keeps a transferred message's non-text parts under (its pictures, files, quotes). */
  const draftPartsKey = 'parts'

  /**
   * Puts a moved message in the target thread's composer draft: its text joins the draft's text (a blank line between
   * them) and its pictures, files and quotes join the draft's `parts` meta. Nothing is posted and no turn starts.
   */
  const writeDraft = (row: Row, toThreadId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const opened = yield* kernel.invoke(draftsOpen, { thread: toThreadId, purpose: 'composer' })
      const crdt = yield* DraftDocuments.load()
      const merged = opened.text.trim() === '' ? row.text : row.text === '' ? opened.text : `${opened.text}\n\n${row.text}`
      const text = crdt.textDelta({ state: opened.state, current: opened.text, after: merged })
      if (Result.isFailure(text))
        return yield* new QueueFailure({
          message: "the target thread's composer draft could not be read",
          hint: 'Open that thread and retry; its draft is unchanged.',
        })
      if (Option.isSome(text.success)) yield* kernel.invoke(draftsUpdate, { draftId: opened.draft.id, update: text.success.value })
      const parts = attachmentsOf(row)
      if (Array.isReadonlyArrayEmpty(parts)) return
      const current = crdt.meta(opened.state, draftPartsKey)
      if (Result.isFailure(current))
        return yield* new QueueFailure({
          message: "the target thread's composer draft could not be read",
          hint: 'Open that thread and retry; its draft is unchanged.',
        })
      const prior = typeof current.success === 'string' ? Option.getOrElse(decodeAttachments(current.success), () => []) : []
      const delta = crdt.metaDelta({ state: opened.state, key: draftPartsKey, value: encodeAttachments([...prior, ...parts]) })
      if (Result.isFailure(delta))
        return yield* new QueueFailure({
          message: "the target thread's composer draft could not be read",
          hint: 'Open that thread and retry; its draft is unchanged.',
        })
      if (Option.isSome(delta.success)) yield* kernel.invoke(draftsUpdate, { draftId: opened.draft.id, update: delta.success.value })
    })

  /** Puts a row back in its thread's queue when the target could not take it. */
  const restore = (row: Row) =>
    sql`INSERT INTO message_queue (id, thread_id, text, created_at, seq, client_id, state, error, attachments, sender)
        VALUES (${row.id}, ${row.thread_id}, ${row.text}, ${row.created_at}, (SELECT COALESCE(MAX(seq), 0) + 1 FROM message_queue), NULL, 'queued', NULL, ${row.attachments}, ${row.sender ?? null})
        ON CONFLICT (id) DO NOTHING`

  /**
   * Moves one queued row to another thread, keeping its text, attachments and sender. A busy target gets it last in its
   * queue (`seq`, `client_id` cleared so the unique `(thread_id, client_id)` index cannot collide); an idle target gets
   * it in its composer draft instead, so nothing runs until the person sends. A row being sent stays put.
   */
  const transfer = (threadId: string, id: string, toThreadId: string) =>
    Effect.gen(function* () {
      if (toThreadId === threadId)
        return yield* new QueueFailure({ message: 'the message is already in this thread', hint: 'Pick another thread to move it to.' })
      const kernel = yield* Kernel
      yield* kernel.invoke(threadsGet, { thread: toThreadId }).pipe(
        Effect.catchTag('ThreadNotFound', () =>
          Effect.fail(
            new QueueFailure({
              message: `thread ${toThreadId} was not found`,
              hint: `List the threads with \`notre threads list\`, then pick one.`,
            }),
          ),
        ),
      )
      const last = yield* lastTurn(toThreadId)
      const busy = Option.isSome(last) && activeStates.includes(last.value.state)
      const outcome = yield* sql.withTransaction(
        Effect.gen(function* () {
          const [found] =
            yield* sql<Row>`SELECT id, thread_id, text, created_at, state, error, attachments, sender, held_by FROM message_queue WHERE thread_id = ${threadId} AND id = ${id}`
          if (found === undefined) return { kind: 'missing' as const, row: null }
          if (found.state === 'sending')
            return yield* new QueueFailure({
              message: 'the message is being sent now',
              hint: "Wait for it to post, then move the turn's next message.",
            })
          if (busy) {
            const [updated] =
              yield* sql<Row>`UPDATE message_queue SET thread_id = ${toThreadId}, seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM message_queue), client_id = NULL, state = 'queued', error = NULL, held_by = NULL WHERE id = ${id} AND state != 'sending' RETURNING id, thread_id, text, created_at, state, error, attachments, sender, held_by`

            return updated === undefined ? { kind: 'missing' as const, row: null } : { kind: 'queued' as const, row: updated }
          }
          const [deleted] =
            yield* sql<Row>`DELETE FROM message_queue WHERE thread_id = ${threadId} AND id = ${id} AND state != 'sending' RETURNING id, thread_id, text, created_at, state, error, attachments, sender, held_by`

          return deleted === undefined ? { kind: 'missing' as const, row: null } : { kind: 'drafted' as const, row: deleted }
        }),
      )
      if (outcome.row === null) return { moved: null, drafted: false }
      if (outcome.kind === 'queued') return { moved: toMessage(outcome.row), drafted: false }
      return yield* writeDraft(outcome.row, toThreadId).pipe(
        Effect.as({ moved: toMessage(outcome.row), drafted: true }),
        Effect.catch(error => restore(outcome.row).pipe(Effect.andThen(Effect.fail(error)))),
      )
    })

  /**
   * What a stopped server left: each `sending` row goes back to `queued` when its post is not in the thread, else to
   * `uncertain`; then every thread whose last turn completed while nobody watched sends its next row.
   */
  const recover = Effect.gen(function* () {
    const kernel = yield* Kernel
    const sending =
      yield* sql<Row>`SELECT id, thread_id, text, created_at, state, error, attachments, sender, held_by FROM message_queue WHERE state = 'sending'`
    yield* Effect.forEach(
      sending,
      row =>
        Effect.gen(function* () {
          const page = yield* kernel.invoke(messagesList, { thread: row.thread_id, correlationId: row.id, limit: 1 })
          yield* Array.isReadonlyArrayEmpty(page.messages)
            ? sql`UPDATE message_queue SET state = 'queued', error = NULL WHERE id = ${row.id} AND state = 'sending'`
            : sql`UPDATE message_queue SET state = 'uncertain', error = ${uncertainReason} WHERE id = ${row.id} AND state = 'sending'`
        }),
      { discard: true },
    )
    const threads = yield* sql<{ readonly thread_id: string }>`SELECT DISTINCT thread_id FROM message_queue WHERE state = 'queued'`
    yield* Effect.forEach(threads, row => sendAfter(row.thread_id, undefined), { discard: true })
  })

  const handle = yield* KernelHandle
  const follow = Effect.gen(function* () {
    const kernel = yield* handle.ready
    // Watch first, then settle what the last server left, so a turn that ends during the recovery is not missed.
    const watching = kernel.stream(runsWatch, { fromNow: true }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed'),
      Stream.runForEach(event =>
        Effect.gen(function* () {
          const run = yield* kernel.invoke(runsGet, { runId: event.runId })
          if (run.threadId === null || !(yield* turnKinds).includes(run.kind)) return
          yield* sendAfter(run.threadId, run.runId)
        }).pipe(
          Effect.provideService(Kernel, kernel),
          Effect.catchCause(cause => Effect.logWarning(`a queued message was not sent after turn ${event.runId}: ${Cause.pretty(cause)}`)),
        ),
      ),
    )
    const recovering = recover.pipe(
      Effect.provideService(Kernel, kernel),
      Effect.catchCause(cause => Effect.logWarning(`the message queue could not settle what the last server left: ${Cause.pretty(cause)}`)),
    )
    yield* Effect.all([watching, recovering], { concurrency: 'unbounded', discard: true })
  })

  return {
    follow,
    contributions: [
      contribute(agentQueueList).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.all([list(input.threadId), isPaused(input.threadId)]).pipe(
            Effect.map(([messages, paused]) => ({ messages, paused })),
            Effect.mapError(failure('reading the queue')),
          ),
      }),
      contribute(agentQueueAdd).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const clientId = input.clientId ?? null
            const attachments = input.attachments ?? []
            if (input.text.trim() === '' && Array.isReadonlyArrayEmpty(attachments))
              return yield* new QueueFailure({ message: 'the message is empty', hint: 'Type a message or attach a picture or file, then queue it.' })
            const attachmentsJson = Array.isReadonlyArrayEmpty(attachments) ? null : encodeAttachments(attachments)
            const caller = (yield* CurrentInvocation).participant
            const senderJson = encodeSender(caller)
            // One transaction: the same sender id never stores two rows, and the answer is the row it stored first.
            const stored = yield* sql.withTransaction(
              Effect.gen(function* () {
                const [existing] =
                  clientId === null
                    ? []
                    : yield* sql<Row>`SELECT id, thread_id, text, created_at, state, error, attachments, sender, held_by FROM message_queue WHERE thread_id = ${input.threadId} AND client_id = ${clientId}`
                if (existing !== undefined) return { row: existing, fresh: false }
                const id = WallClock.randomId()
                yield* sql`INSERT INTO message_queue (id, thread_id, text, created_at, seq, client_id, state, attachments, sender) VALUES (${id}, ${input.threadId}, ${input.text}, ${now}, (SELECT COALESCE(MAX(seq), 0) + 1 FROM message_queue), ${clientId}, 'queued', ${attachmentsJson}, ${senderJson})`

                const row: Row = {
                  id,
                  thread_id: input.threadId,
                  text: input.text,
                  created_at: now,
                  state: 'queued',
                  error: null,
                  attachments: attachmentsJson,
                }
                return { row, fresh: true }
              }),
            )
            const queued = { queued: toMessage(stored.row) }
            if (!stored.fresh) return queued
            // Queued first, checked second: a turn that ended in between is caught here, the follower catches the rest.
            const last = yield* lastTurn(input.threadId)
            if (Option.isSome(last) && activeStates.includes(last.value.state)) return queued
            if (yield* isPaused(input.threadId)) return queued
            // Only the queue's head goes out, and only once nothing else on the thread waits or is being sent: a press
            // that lands while the previous row is still posting (under host load the turn has not started yet, so
            // `lastTurn` still reads the old completed turn) must wait for its own turn instead of going out with it.
            const [ahead] =
              yield* sql`SELECT 1 AS waiting FROM message_queue WHERE thread_id = ${input.threadId} AND id != ${stored.row.id} AND state IN ('queued', 'sending') LIMIT 1`
            if (ahead !== undefined) return queued
            // The person's press is answered once the row is stored: posting it and starting its turn can take as long as
            // the runtime does (owner 2026-12-15: an external turn's composer held the sent words until then). A send
            // that fails marks the row `failed` with the reason, as the follower's does.
            yield* Effect.forkIn(
              claim(input.threadId, stored.row.id).pipe(
                Effect.flatMap(claimed => (Option.isNone(claimed) ? Effect.void : send(claimed.value))),
                Effect.catchCause(cause => Effect.logWarning(`a message queued on an idle thread was not sent: ${Cause.pretty(cause)}`)),
              ),
              scope,
            )

            return queued
          }).pipe(Effect.mapError(failure('queueing the message'))),
      }),
      contribute(agentQueueRemove).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          remove(input.threadId, input.id).pipe(
            Effect.map(removed => ({ removed: Option.getOrNull(Option.map(removed, toMessage)) })),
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

            if (Option.isNone(claimed)) {
              const [row] = yield* sql<{ readonly state: string }>`SELECT state FROM message_queue WHERE thread_id = ${input.threadId} AND id = ${input.id}`
              if (row !== undefined && row.state !== 'sending')
                return yield* new QueueFailure({
                  message: 'another queued message of this thread is being sent now; this one stays in its place',
                  hint: 'Wait for it to post, then press Send now again.',
                })

              return { sent: null }
            }
            return { sent: yield* send(claimed.value) }
          }).pipe(Effect.mapError(error => (error._tag === 'QueueFailure' ? error : failure('sending the message')(error)))),
      }),
      contribute(agentQueuePause).impl({
        name: 'native',
        strength: 'default',
        run: input => pause(input.threadId).pipe(Effect.as({ paused: true }), Effect.mapError(failure('pausing the queue'))),
      }),
      contribute(agentQueueResume).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            yield* sql`DELETE FROM message_queue_paused WHERE thread_id = ${input.threadId}`
            const sent = yield* kick(input.threadId)

            return { paused: false, sent }
          }).pipe(Effect.mapError(failure('resuming the queue'))),
      }),
      contribute(agentQueueTransfer).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          transfer(input.threadId, input.id, input.toThreadId).pipe(
            Effect.mapError(error => (error._tag === 'QueueFailure' ? error : failure('moving the message to another thread')(error))),
          ),
      }),
    ],
  }
})
