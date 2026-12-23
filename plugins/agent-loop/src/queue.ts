import { draftsAppend, draftsOpen } from '@notrecode/drafts/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { ParticipantSchema } from '@notrecode/kernel/delegation'
import { CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { OperationDenied } from '@notrecode/kernel/errors'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { runsDriving, runsGet, runsList, runsWatch } from '@notrecode/runs/contracts'
import { RunReason } from '@notrecode/runs/run-control'
import { type Migration, migrate } from '@notrecode/storage'
import { cutOffPartKind, type Message, MessagePart, messagesList, messagesSend, threadsGet } from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Array, Cause, Clock, Duration, Effect, Exit, Option, Result, Schedule, Schema, Scope, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentRun, agentSteer, deliveryUncertain, turnRunKind } from './contracts.ts'
import { postOnce } from './post-once.ts'
import { LastTurn, nextTurnOf } from './last-turn.ts'
import { joinsTurn, turnClosedTo } from './own-turn.ts'
import {
  agentQueueAdd,
  agentQueueList,
  agentQueueFind,
  agentQueueMove,
  agentQueuePause,
  agentQueueRemove,
  agentQueueResume,
  agentQueueSend,
  agentQueueSendAll,
  agentQueueTransfer,
  agentTurnEnding,
  agentTurnRoom,
  type QueuedMessage,
  QueuedState,
  QueueFailure,
} from './queue-contracts.ts'
import { participantIdOf } from './settings.ts'
import { QuotaWait } from '@notrecode/runtime-contracts/quota-wait'
import { ThreadSettings } from './thread-settings.ts'
import { drainGateContribution } from '@notrecode/runtime-contracts/serve-restart'
import { PairedCaller } from '@notrecode/runtime-contracts/servers'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The thread message queue (`queue-contracts.ts`): rows in this plugin's table until their turn has started. Every send
 * claims its row first (`queued` → `sending`, one UPDATE), so the turn-end follower, Send now and an add racing a turn's
 * end send a message once; the row is deleted only after its turn started, so a server that stops in between leaves it
 * stored. The message is posted under the row's id as its correlation id: a `sending` row nobody sends any more goes
 * back to `queued` when its post is not in the thread, one whose post is there becomes `uncertain` (never re-sent on its
 * own).
 *
 * Several servers may share one home, so a claim says until when it holds (`sending_until`). Its sender moves that time
 * on while it works; a row past it lost its sender, and whichever server looks next settles it. A sender that stalled
 * past its time may still post, so every post names the row (`messages.send` `once`): the thread stores one. The time is
 * emptied when the row leaves `sending`: an older server's claim does not write it, and a time left from an earlier claim
 * would read as a sender that is gone. A row being sent without a time is settled by a starting server only.
 *
 * The follower then sends the queue of every thread whose last turn completed while no server watched.
 *
 * Only the server that drives a turn can write into it. A message for a running turn that reached another server waits
 * here naming that turn (`steers`); the driver looks for such rows, takes them in their order, ahead of the ordinary
 * ones, and steers them in. When the turn ends first, the row goes out as the next turn, or, when the thread's next turn
 * already runs, into that one.
 *
 * A turn refused for now (`temporary`: the server handing its port over) leaves the row `queued`, first in line, with
 * the time it tries again (`retry_at`); whichever server holds the home then sends it. Its message may already be in
 * the thread (`posted_seq`), so a retry starts the turn that reads it and never posts it again. Any other refusal is a
 * decision: the row is `failed`, says who refused and why, and waits for a person.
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
  {
    // A turn refused for now: when the row tries again, how often it did, and the seq of its message once posted.
    id: '007-retry',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all(
        [
          sql`ALTER TABLE message_queue ADD COLUMN retry_at INTEGER`,
          sql`ALTER TABLE message_queue ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
          sql`ALTER TABLE message_queue ADD COLUMN posted_seq INTEGER`,
        ],
        { discard: true },
      ),
    ),
  },
  {
    // Until when a row being sent belongs to its sender, which renews it: only a lapsed one is settled by anybody else.
    id: '008-sending-until',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE message_queue ADD COLUMN sending_until INTEGER`)),
  },
  {
    // A message for a turn another server drives: the run it is for, and how that turn takes it (`agent.steer` mode).
    id: '009-steers',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all([sql`ALTER TABLE message_queue ADD COLUMN steers TEXT`, sql`ALTER TABLE message_queue ADD COLUMN steer_mode TEXT`], { discard: true }),
    ),
  },
  {
    // The agent a message somebody else already posted (`posted_seq`) was for, when it is not the thread's own.
    id: '010-posted-for',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE message_queue ADD COLUMN posted_for TEXT`)),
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
  if (message.author.kind !== 'agent' || message.seq <= seq || PairedCaller.is(message.author.id)) return false
  const stamps = message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === 'agent.step' ? Option.toArray(decodeStepRead(part.data)) : []))
  return Array.isReadonlyArrayEmpty(stamps) || stamps.some(stamp => stamp.promptThrough >= seq)
}

const activeStates: ReadonlyArray<string> = ['queued', 'running', 'waitingApproval', 'waiting', 'paused']

/** When the turn that waits for a spent limit to refill goes on by itself; none for any other turn. */
const refillOf = (run: {
  readonly runId: string
  readonly state: string
  readonly pendingWait?: { readonly key: string; readonly until: number | null } | null
}): Option.Option<number> =>
  run.state === 'waiting' && QuotaWait.followsUp(run.runId) && run.pendingWait?.key.startsWith(QuotaWait.resetKey) === true
    ? Option.fromNullishOr(run.pendingWait.until)
    : Option.none()

/** Whether a turn is a follow-up that waits for its account: for the refill of a spent limit, or for a sign-in. */
const waitsForAccount = (run: Parameters<typeof refillOf>[0]) =>
  Option.isSome(refillOf(run)) || (run.state === 'waiting' && QuotaWait.followsUp(run.runId) && run.pendingWait?.key.startsWith('sign-in:') === true)

/** The states of a turn the queue acts on: its start, for mail that waited under another agent, and its end. */
const turnMoments: ReadonlySet<string> = new Set(['running', 'completed', 'failed'])

/** One send's hold on its row: the end it last wrote, which is how it knows the row is still its own. */
interface Claim {
  until: number
}

/** The turn that answers a sent message, and the message's id while that running turn still holds it. */
interface Started {
  readonly runId: string
  readonly messageId?: string
}

/** A send its running turn could not take: that turn, and the copy a runtime put in this queue instead. */
interface HeldBack {
  readonly heldBy: string
  readonly copy: string | undefined
  /** Why the turn could not take it, when that is not the runtime's doing. */
  readonly why?: string
}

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
  /** When a row refused for now tries again; null otherwise. */
  readonly retry_at?: number | null
  /** Until when its sender holds it while it is `sending`; null otherwise, and after a send that hit a defect. */
  readonly sending_until?: number | null
  /** How many times it was refused for now since a person last sent it. */
  readonly attempts?: number
  /** The seq of its message, when a refused send had already posted it. */
  readonly posted_seq?: number | null
  /** The running turn it is for, which another server drove when it was queued; null for an ordinary row. */
  readonly steers?: string | null
  readonly steer_mode?: string | null
  /** The agent whose turn reads a message queued as already posted; null for the thread's own. */
  readonly posted_for?: string | null
}

const rowColumns =
  'id, thread_id, text, created_at, state, error, attachments, sender, held_by, retry_at, sending_until, attempts, posted_seq, steers, steer_mode, posted_for'

/** The person a queued message is posted as: their own drafts (annotations) join it, and the thread names them. */
const decodeSender = Schema.decodeUnknownOption(Schema.fromJsonString(ParticipantSchema))
const encodeSender = Schema.encodeSync(Schema.fromJsonString(ParticipantSchema))

const isQueuedState = Schema.is(QueuedState)
const decodeAttachments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(MessagePart)))
const encodeAttachments = Schema.encodeSync(Schema.fromJsonString(Schema.Array(MessagePart)))
const encodeParts = Schema.encodeSync(Schema.Array(Schema.toCodecJson(MessagePart)))
const attachmentsOf = (row: Row): ReadonlyArray<MessagePart> => (row.attachments === null ? [] : Option.getOrElse(decodeAttachments(row.attachments), () => []))

/** Who queued a row; undefined for one queued before senders were kept. */
const senderOf = (row: Row) => (row.sender === null || row.sender === undefined ? undefined : Option.getOrUndefined(decodeSender(row.sender)))

/** Who queued a row, when that was an automation: an agent's mail, a trigger's reminder. A person's row has none. */
const automationOf = (row: Row) => {
  const sender = senderOf(row)

  return sender?.kind === 'automation' ? sender : undefined
}

/** A wake run's input (agent-runtimes): it reads a background task's late output, never the thread's new input. */
const decodeWakeTurn = Schema.decodeUnknownOption(Schema.Struct({ wake: Schema.Struct({ keeperId: Schema.String }) }))

/**
 * The turn that follows `last`: the external CLI that served it and the saved agent (its profile and model) the thread's
 * current `agent-loop.agent` names for that CLI (none when it names none, was deleted, or runs another CLI). A native turn
 * stays the loop's `{ threadId }`.
 */
const continueTurn = Effect.fn('queued turn continue')(function* (
  threadId: string,
  last: Option.Option<{ readonly runId: string; readonly kind: string }>,
): Effect.fn.Return<typeof agentRun.input.Type, never, Kernel> {
  const turn = nextTurnOf(threadId, Option.getOrUndefined(last))
  if (turn.agent === undefined) return turn
  const saved = yield* ThreadSettings.savedAgentFor(threadId, turn.agent)

  return Option.isSome(saved) ? { ...turn, ...saved.value } : turn
})

const toMessage = (row: Row): QueuedMessage => ({
  id: row.id,
  threadId: row.thread_id,
  text: row.text,
  sender: senderOf(row) ?? null,
  createdAt: row.created_at,
  attachments: attachmentsOf(row),
  state: isQueuedState(row.state) ? row.state : 'queued',
  error: row.error,
  heldBy: row.held_by ?? null,
  retryAt: row.retry_at ?? null,
  posted: row.posted_seq !== null && row.posted_seq !== undefined,
})

const ownTurnWhy = 'the running turn was started by someone who may do more here, so this message starts its own turn'

const reasonLimit = 240

/** What went wrong in one bounded line: the queue says why it waits, the run keeps the error's name, its hint and the rest. */
const firstLine = (reason: string) => {
  const line = (RunReason.parse(reason).detail || reason).trim().split('\n', 1)[0] ?? ''

  return line.length > reasonLimit ? `${line.slice(0, reasonLimit - 1)}…` : line
}

type Refusal = { readonly _tag: string; readonly message?: string }

/** A refusal that passes on its own: the server that handed its port over starts no run; its successor does. */
const temporary = (cause: unknown) => cause instanceof OperationDenied && cause.by === drainGateContribution

/** A refusal in one line: who refused and why, else its message, else its tag. */
const reasonOf = (cause: Refusal) => {
  if (temporary(cause)) return 'The server is restarting and starts no new turn'
  if (cause instanceof OperationDenied) return `Refused by ${cause.by}: ${cause.reason}`

  return cause.message === undefined || cause.message === '' ? cause._tag : cause.message
}

/** The person's next step after a refusal: the refusal's own when it names one. */
const hintOf = (cause: Refusal) => {
  if (temporary(cause)) return 'Nothing to do: the message keeps its place and sends itself again in a moment.'
  if (cause instanceof QueueFailure) return cause.hint
  if (cause instanceof OperationDenied && cause.hint !== undefined && cause.hint !== '') return cause.hint

  return 'Retry; if it keeps failing, check the thread with notre threads get and the runs plugin with notre plugins list.'
}

/** A cause for the log: a refusal says who refused, why and what to do, where its own text names none of them. */
const causeLine = (cause: Cause.Cause<unknown>) => {
  const refusal = Option.getOrUndefined(Cause.findErrorOption(cause))

  return refusal instanceof OperationDenied ? `${reasonOf(refusal).replace(/\.$/u, '')}. ${hintOf(refusal)}` : Cause.pretty(cause)
}

const failure = (what: string) => (cause: Refusal) => {
  const reason = reasonOf(cause)
  return new QueueFailure({
    message: `${what} failed: ${cause instanceof OperationDenied || reason === cause._tag ? reason : `${cause._tag}: ${reason}`}`,
    hint: hintOf(cause),
  })
}

/**
 * The waits before a turn refused for now is tried again, in milliseconds. Together they outlast the 15 minutes a server
 * that handed its port over may keep finishing its turns (`NOTRECODE_SERVE_DRAIN_MS`).
 */
const defaultRetryMillis: ReadonlyArray<number> = [5000, 10_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000]

/** Why a row is `uncertain`: in the person's words, with what to do. */
const uncertainReason =
  'The server stopped after this message was posted and before its turn was known to start. Check the thread: Send now sends it again, Remove drops it.'

/** How long a claim stays its sender's without a renewal, in milliseconds: after a crash a message being sent waits this long. */
const defaultClaimMillis = 30_000

/** How much waiting mail one turn reads, in characters of text: some 8,000 tokens, a small part of any model's context. */
const defaultCombineChars = 32_000

/** The sender id prefix of a trigger's message (the triggers plugin posts as `trigger:<id>`). */
const triggerPrefix = 'trigger:'

/** How long the messages behind a cut-off turn wait for the proof that its process is gone, in milliseconds. */
const defaultProofMillis = 60_000

/** How the reason of a turn no server could continue after a restart starts (runs `pluginsGoneReason`). */
const stoppedAtRestart = 'stopped at a restart:'

const decodeAgent = Schema.decodeUnknownOption(Schema.Struct({ agent: Schema.String }))

/** A mail, a timer or a wake: anything nobody typed. A row from before senders were kept counts as a person's. */
const notFromAPerson = (row: Row) =>
  row.sender !== null && row.sender !== undefined && Option.exists(decodeSender(row.sender), sender => sender.kind !== 'human')

export const queueContributions = Effect.fnUntraced(function* (settings: {
  readonly retryMillis?: ReadonlyArray<number> | undefined
  readonly claimMillis?: number | undefined
  readonly combineChars?: number | undefined
  readonly proofMillis?: number | undefined
}) {
  const sql = yield* SqlClient.SqlClient
  const columns = sql.literal(rowColumns)
  const retryMillis = settings.retryMillis ?? defaultRetryMillis
  const claimMillis = settings.claimMillis ?? defaultClaimMillis
  const combineChars = settings.combineChars ?? defaultCombineChars
  /** How often due retries are looked for: a row another server put back, or stopped sending, is found this way too. */
  const retryPoll = Math.min(5000, claimMillis, ...retryMillis)
  const proofMillis = settings.proofMillis ?? defaultProofMillis
  /** Threads whose last turn was cut off and whose old process may still work: looked at again until it is gone or the wait is over. */
  const proving = new Set<string>()
  /** By thread, the last turn whose end this server saw: a send still at work then refused the next row, and looks again itself. */
  const ended = new Map<string, string>()
  /** Rows this server's own handover refused, and when it may try them again: its successor goes first. */
  const yielded = new Map<string, number>()
  /** The plugin's lifetime: a message added to an idle thread is sent on it, after its add answered. */
  const scope = yield* Scope.Scope
  yield* migrate({ plugin: 'agent-queue', migrations })

  const list = (threadId: string) =>
    sql<Row>`SELECT ${columns} FROM message_queue WHERE thread_id = ${threadId} ORDER BY seq`.pipe(Effect.map(rows => rows.map(toMessage)))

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
   * completions, or an add racing one, must never post two queued messages side by side. A first row waiting for its
   * retry holds the ones behind it, so the order stays.
   */
  const claim = Effect.fnUntraced(function* (threadId: string, id: string | undefined) {
    const now = yield* Clock.currentTimeMillis
    const until = now + claimMillis
    const rows = yield* id === undefined
      ? sql<Row>`UPDATE message_queue SET state = 'sending', sending_until = ${until}, error = NULL, held_by = NULL, steers = NULL, steer_mode = NULL, retry_at = NULL WHERE id = (SELECT id FROM message_queue WHERE thread_id = ${threadId} AND state = 'queued' ORDER BY seq LIMIT 1) AND state = 'queued' AND (retry_at IS NULL OR retry_at <= ${now}) AND NOT EXISTS (SELECT 1 FROM message_queue WHERE thread_id = ${threadId} AND state = 'sending') RETURNING ${columns}`
      : sql<Row>`UPDATE message_queue SET state = 'sending', sending_until = ${until}, error = NULL, held_by = NULL, steers = NULL, steer_mode = NULL, retry_at = NULL, attempts = 0 WHERE thread_id = ${threadId} AND id = ${id} AND state != 'sending' AND NOT EXISTS (SELECT 1 FROM message_queue WHERE thread_id = ${threadId} AND state = 'sending') RETURNING ${columns}`

    return Option.fromUndefinedOr(rows[0])
  })

  /**
   * Takes one row for the running turn it names, the thread's first of them: the ordinary rows ahead of it wait for that
   * turn's end, it does not. It keeps the name, so a taker that dies leaves it to whoever drives the turn then.
   */
  const claimSteer = Effect.fnUntraced(function* (row: Row) {
    const now = yield* Clock.currentTimeMillis
    const rows =
      yield* sql<Row>`UPDATE message_queue SET state = 'sending', sending_until = ${now + claimMillis}, error = NULL, held_by = NULL, retry_at = NULL WHERE id = ${row.id} AND state = 'queued' AND steers = ${row.steers ?? null} AND (retry_at IS NULL OR retry_at <= ${now}) AND NOT EXISTS (SELECT 1 FROM message_queue AS other WHERE other.thread_id = message_queue.thread_id AND (other.state = 'sending' OR (other.state = 'queued' AND other.steers = message_queue.steers AND other.posted_seq IS NULL AND other.seq < message_queue.seq))) RETURNING ${columns}`

    return Option.fromUndefinedOr(rows[0])
  })

  /** Moves a claim's end on while its send works, and stops once the row is no longer this send's. */
  const renewing = (row: Row, claimed: Claim) =>
    Effect.gen(function* () {
      const until = (yield* Clock.currentTimeMillis) + claimMillis
      const [held] =
        yield* sql`UPDATE message_queue SET sending_until = ${until} WHERE id = ${row.id} AND state = 'sending' AND sending_until = ${claimed.until} RETURNING id`
      if (held !== undefined) claimed.until = until

      return held !== undefined
    }).pipe(
      // The new end is stored and noted together, or the send would no longer know its own row.
      Effect.uninterruptible,
      Effect.flatMap(held => (held ? Effect.void : Effect.never)),
      Effect.catch(error => Effect.logWarning(`a queued message's claim was not renewed: ${error.message}`)),
      Effect.delay(Duration.millis(claimMillis / 3)),
      Effect.forever,
    )

  /** Removes a row a person took out; one being sent stays, so a send in flight is never cut in half. */
  const remove = (threadId: string, id: string) =>
    sql<
      Row & { readonly seq: number }
    >`DELETE FROM message_queue WHERE thread_id = ${threadId} AND id = ${id} AND state != 'sending' RETURNING ${columns}, seq`.pipe(
      Effect.map(rows => Option.fromUndefinedOr(rows[0])),
    )

  /**
   * The seq a new row takes: the last one, or the `asked` place an edited message had, which still stands between its old
   * neighbours. A message queued since may have been given that number (it was the last one): it and those behind move on.
   */
  const seqFor = (threadId: string, asked: number | undefined) =>
    Effect.gen(function* () {
      if (asked === undefined) {
        const [last] = yield* sql<{ readonly seq: number }>`SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM message_queue`
        return last?.seq ?? 1
      }
      const [taken] = yield* sql`SELECT 1 FROM message_queue WHERE thread_id = ${threadId} AND seq = ${asked}`
      if (taken !== undefined) yield* sql`UPDATE message_queue SET seq = seq + 1 WHERE thread_id = ${threadId} AND seq >= ${asked}`

      return asked
    })

  /**
   * Moves one row to a place among its thread's other rows by handing the thread's own seqs out again in the new order:
   * the other threads' rows keep theirs, and one transaction means a concurrent send claims either order, never a mix.
   */
  const place = (threadId: string, id: string, indexIn: (others: ReadonlyArray<Row>) => number) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<Row & { readonly seq: number }>`SELECT ${columns}, seq FROM message_queue WHERE thread_id = ${threadId} ORDER BY seq`
        const moving = rows.find(row => row.id === id)
        if (moving === undefined) return { moved: false, messages: rows.map(toMessage) }
        const order = rows.filter(row => row.id !== id)
        order.splice(Math.min(indexIn(order), order.length), 0, moving)
        yield* Effect.forEach(Array.zip(order, rows), ([row, slot]) => sql`UPDATE message_queue SET seq = ${slot.seq} WHERE id = ${row.id}`, { discard: true })

        return { moved: true, messages: order.map(toMessage) }
      }),
    )

  const move = (threadId: string, id: string, index: number) => place(threadId, id, () => index)

  /**
   * Puts a person's new last row before the automatic ones that wait behind the last person's row: an agent's mail never
   * delays a person. The order is the stored one, so the list shows it and a person may still move a mail to the front.
   */
  const personFirst = (row: Row) =>
    automationOf(row) === undefined
      ? Effect.asVoid(place(row.thread_id, row.id, others => others.findLastIndex(other => automationOf(other) === undefined) + 1))
      : Effect.void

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
      // Bounded: the first messages after the post are enough to find its answer.
      const { found } = yield* MessagePages.upTo(input => kernel.invoke(messagesList, input), {
        query: { thread: threadId, limit: 200 },
        after: awaiting.seq,
        atMost: 800,
        until: message => answers(message, awaiting.seq),
      })

      return Option.isSome(found) ? yield* answered : false
    })

  /**
   * Starts the turn that reads a message a refused send had already posted. A turn started since the post reads it, so
   * nothing more starts; neither does one when the thread has nothing left to answer (`NothingToRun`).
   */
  const runPosted = (row: Row, seq: number, last: Option.Option<{ readonly runId: string; readonly kind: string; readonly createdAt: number }>) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const [message] = (yield* kernel.invoke(messagesList, { thread: row.thread_id, cursor: seq - 1, limit: 1 })).messages
      if (Option.isSome(last) && message !== undefined && last.value.createdAt >= message.at) return { runId: last.value.runId }
      // A mail addressed to another agent runs as that agent alone, as it does without a restart.
      const turn =
        row.posted_for === null || row.posted_for === undefined
          ? yield* continueTurn(row.thread_id, last)
          : nextTurnOf(row.thread_id, Option.getOrUndefined(last), row.posted_for)

      return yield* kernel.invoke(agentRun, turn).pipe(
        Effect.map(started => ({ runId: started.runId })),
        Effect.catchTag('NothingToRun', error => (Option.isSome(last) ? Effect.succeed({ runId: last.value.runId }) : Effect.fail(error))),
      )
    })

  /**
   * Settles a row whose send was refused. Refused for now, it goes back first in line with the time of its next try,
   * until the waits run out; otherwise it is `failed` with who refused and why. Either way it keeps the seq of a message
   * the send had posted, so no later send posts it again. Only a row this send still holds: one put back waits its turn.
   */
  const refused = (row: Row, claimed: Claim, error: Refusal) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const [message] = (yield* kernel.invoke(messagesList, { thread: row.thread_id, correlationId: row.id, limit: 1 })).messages
      // A row queued as already posted was posted by its sender, under another correlation id.
      const seq = message?.seq ?? row.posted_seq ?? null
      if (seq !== null) yield* awaitAnswer(row.thread_id, seq)
      const attempts = row.attempts ?? 0
      const wait = temporary(error) ? retryMillis[attempts] : undefined
      if (wait === undefined) {
        const reason = temporary(error) ? `${reasonOf(error)}; it was tried ${attempts + 1} times` : reasonOf(error)
        yield* sql`UPDATE message_queue SET state = 'failed', error = ${reason}, sending_until = NULL, posted_seq = ${seq} WHERE id = ${row.id} AND state = 'sending' AND sending_until = ${claimed.until}`
        return
      }
      const retryAt = (yield* Clock.currentTimeMillis) + wait
      yielded.set(row.id, retryAt + 2 * retryPoll)
      yield* sql`UPDATE message_queue SET state = 'queued', error = ${reasonOf(error)}, sending_until = NULL, retry_at = ${retryAt}, attempts = ${attempts + 1}, posted_seq = ${seq} WHERE id = ${row.id} AND state = 'sending' AND sending_until = ${claimed.until}`
    }).pipe(
      // The row must not stay `sending` because its thread could not be read.
      Effect.catch(
        () =>
          sql`UPDATE message_queue SET state = 'failed', error = ${reasonOf(error)}, sending_until = NULL WHERE id = ${row.id} AND state = 'sending' AND sending_until = ${claimed.until}`,
      ),
    )

  /**
   * Sends one claimed row under its own id as the correlation id: while the thread's last turn is active the whole row
   * (its text with its pictures, files and annotations) steers that turn, read at its next step; otherwise the message
   * is posted whole and its next turn starts on the same agent and model, also on a thread that never ran one. The row
   * is deleted once its turn started; a refusal leaves it `failed` with the reason, and a stop in between leaves it
   * `sending` for the server that looks next. `once` names the post, so the thread stores it one time whoever sends.
   */
  const deliver = (row: Row, once: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const invocation = yield* CurrentInvocation
      // Posted as the person who queued it, not the follower that sends it (owner 2026-12-11: a queued message showed as
      // "project" and left its annotations behind in the composer).
      const participant = senderOf(row) ?? invocation.participant
      const posted = withInvocation({ ...invocation, participant, correlationId: row.id })
      const attachments = attachmentsOf(row)
      const parts: ReadonlyArray<MessagePart> = row.text === '' ? attachments : [{ _tag: 'Text', text: row.text }, ...attachments]
      const last = yield* LastTurn.of(row.thread_id)
      const steers = row.steers ?? undefined
      const closed =
        row.posted_seq === null || row.posted_seq === undefined
          ? yield* turnClosedTo({ threadId: row.thread_id, writer: participant, runId: steers })
          : Option.none()
      if (Option.isSome(closed)) return { heldBy: closed.value.runId, copy: undefined, why: ownTurnWhy }
      // Only Send now reaches a turn that waits for its account: it holds no session to steer, so a turn of its own starts.
      const refilling = steers === undefined ? Option.getOrUndefined(Option.filter(last, waitsForAccount))?.runId : undefined
      const target = refilling === undefined ? (steers ?? Option.getOrUndefined(last)?.runId) : undefined
      /**
       * Posts the whole message, pictures included, then starts the turn that answers it on the thread's agent and route
       * (owner 2026-12-15: both stick to the thread).
       */
      const postAndRun = (previous: Option.Option<{ readonly runId: string; readonly kind: string }>) =>
        Effect.gen(function* () {
          const before = yield* Clock.currentTimeMillis
          const message = yield* kernel.invoke(messagesSend, { thread: row.thread_id, parts, once }).pipe(posted)
          yield* awaitAnswer(row.thread_id, message.seq)
          // Another sender of this row had posted it: only its turn may be missing.
          if (message.at < before) return yield* runPosted(row, message.seq, yield* LastTurn.of(row.thread_id)).pipe(posted)
          // The turn that starts now reads the refused message too, so `agent.run` ends the one that waited for the refill
          // under the thread's own lock: ended here, its follow-up started an ordinary turn first, on the spent account. It
          // passes the same account check: with no account proven to have room it waits like the one before.
          const turn = yield* continueTurn(row.thread_id, previous)
          const refill = refilling === undefined ? {} : { runId: `${QuotaWait.resumePrefix}1-${row.id}` }

          return { runId: (yield* kernel.invoke(agentRun, { ...turn, ...refill }).pipe(posted)).runId }
        })
      // A steer on an active turn carries the whole row, pictures and annotations included; a turn that already ended
      // posts the message whole and starts its next turn.
      const started =
        row.posted_seq !== null && row.posted_seq !== undefined
          ? yield* runPosted(row, row.posted_seq, last).pipe(posted)
          : target !== undefined &&
              (steers !== undefined || Array.isReadonlyArrayEmpty(attachments) || (Option.isSome(last) && activeStates.includes(last.value.state)))
            ? yield* kernel
                .invoke(agentSteer, {
                  runId: target,
                  text: row.text,
                  once,
                  ...(steers !== undefined && row.steer_mode === 'now' ? { mode: 'now' as const } : {}),
                  ...(Array.isReadonlyArrayNonEmpty(attachments) ? { attachments } : {}),
                })
                .pipe(
                  posted,
                  Effect.tap(steered => (steered.messageSeq === undefined ? Effect.void : awaitAnswer(row.thread_id, steered.messageSeq))),
                  Effect.map((steered): Started | HeldBack =>
                    steered.delivered === 'queued'
                      ? { heldBy: target, copy: steered.queuedId }
                      : // The running turn holds it: Send now can still have it read at once (agent.steer.deliver).
                        steered.delivered === 'next-step' && steered.messageId !== undefined
                        ? { runId: steered.runId, messageId: steered.messageId }
                        : { runId: steered.runId },
                  ),
                )
            : yield* postAndRun(last)

      return started
    })

  /**
   * Sends a claimed row and keeps the claim while it works, so no other server takes the row for one whose sender died.
   * A send cut short (its server stops) ends its claim at once: the next server need not wait for the time to pass. One
   * that hit a defect waits for the next start instead, or it would be sent again and again.
   */
  const sendClaimed = (row: Row, once: string) =>
    Effect.gen(function* () {
      const claimed: Claim = { until: row.sending_until ?? 0 }
      const sent = yield* deliver(row, once).pipe(
        Effect.raceFirst(renewing(row, claimed)),
        Effect.onExit(exit =>
          Exit.isFailure(exit) && !Cause.hasFails(exit.cause)
            ? sql`UPDATE message_queue SET sending_until = ${Cause.hasInterrupts(exit.cause) ? 0 : null} WHERE id = ${row.id} AND state = 'sending' AND sending_until = ${claimed.until}`.pipe(
                Effect.ignoreCause,
              )
            : Effect.void,
        ),
        Effect.tapError(error => refused(row, claimed, error).pipe(Effect.ignore)),
      )
      if ('heldBy' in sent)
        return yield* stillQueued({
          row,
          claimed,
          why: 'the running turn reads a new message only when it ends, so Send now cannot reach it',
          ...sent,
        })
      // Its turn started, so the row goes, also when this send outlived its claim; one another server sends now is its own.
      yield* sql`DELETE FROM message_queue WHERE id = ${row.id} AND thread_id = ${row.thread_id} AND (state != 'sending' OR sending_until = ${claimed.until})`

      return sent
    })

  /**
   * `sendClaimed`, then the end of a turn that came meanwhile: a very short turn ends before its row is gone, and the
   * follower then finds the thread still sending and leaves the next row in line, with no later end to send it. A turn
   * that had ended before this send started is not looked at again, or the next row would go out beside this one's turn.
   */
  const send = (row: Row, once: string = row.id) =>
    Effect.gen(function* () {
      const threadId = row.thread_id
      const before = Option.getOrUndefined(yield* LastTurn.of(threadId))
      const over = before === undefined || activeStates.includes(before.state) ? undefined : before.runId
      ended.delete(threadId)
      const goesOn: Effect.Effect<void, never, Kernel> = Effect.suspend(() => {
        const runId = ended.get(threadId)
        if (runId === undefined || runId === over) return Effect.void

        return Effect.forkIn(
          sendAfter(threadId, runId).pipe(
            Effect.catchCause(cause => Effect.logWarning(`a queued message was not sent after turn ${runId}: ${causeLine(cause)}`)),
          ),
          scope,
        ).pipe(Effect.asVoid)
      })

      return yield* sendClaimed(row, once).pipe(
        Effect.tap(() => goesOn),
        Effect.tapError(() => goesOn),
      )
    })

  /**
   * The `once` a person's press sends a row under. An `uncertain` row's post is in the thread, and the press asks for it
   * again: it gets a name of its own, or the thread would answer the stored one.
   */
  const pressedOnce = (threadId: string, id: string) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{ readonly state: string }>`SELECT state FROM message_queue WHERE thread_id = ${threadId} AND id = ${id}`
      if (row?.state !== 'uncertain') return id
      const kernel = yield* Kernel
      const posts = yield* kernel.invoke(messagesList, { thread: threadId, correlationId: id, limit: 100 })

      return `${id}:again:${posts.messages.length}`
    })

  /**
   * Send now could not reach the running turn: a message with pictures, files or annotations never goes into it, and a
   * runtime that reads no message until its turn ends stored the steer in this queue again (`copy`, agent-runtimes' CLI
   * turns), which goes. The row keeps its place as `queued`, so the turn's completion sends it like any other; it names
   * the turn that held it (`heldBy`), so the row offers Stop and send (agent.interrupt that turn, then Send now, as DSH's
   * steer interrupts the running turn), and the refusal says what happens either way.
   *
   * A copy that names the turn is for the server driving it: the row takes that name over and is handed to that server.
   * When that server already took the copy, the copy is the message and the row goes.
   */
  const stillQueued = (options: {
    readonly row: Row
    readonly claimed: Claim
    readonly heldBy: string
    readonly copy: string | undefined
    readonly why: string
  }) =>
    Effect.gen(function* () {
      const { row, claimed, copy } = options
      const handed = yield* sql.withTransaction(
        Effect.gen(function* () {
          const [dropped] =
            copy === undefined
              ? []
              : yield* sql<Row>`DELETE FROM message_queue WHERE id = ${copy} AND thread_id = ${row.thread_id} AND state = 'queued' RETURNING ${columns}`
          if (copy !== undefined && dropped === undefined) {
            yield* sql`DELETE FROM message_queue WHERE id = ${row.id} AND state = 'sending' AND sending_until = ${claimed.until}`

            return true
          }
          const steers = dropped?.steers ?? null
          yield* sql`UPDATE message_queue SET state = 'queued', error = NULL, held_by = ${steers === null ? options.heldBy : null}, steers = ${steers}, steer_mode = ${row.steer_mode ?? dropped?.steer_mode ?? null}, sending_until = NULL WHERE id = ${row.id} AND state = 'sending' AND sending_until = ${claimed.until}`

          return steers !== null
        }),
      )
      if (handed) return { runId: options.heldBy }

      return yield* new QueueFailure({
        message: `${options.why}; the message stays queued in its place`,
        hint: 'It is sent as the next turn when this one completes, and Stop and send sends it now. If the turn is stopped or fails, it stays queued: press Send now then.',
      })
    })

  /** The threads whose whole queue this server sends now: a second press meanwhile has nothing of its own to send. */
  const sendingAll = new Set<string>()

  /**
   * Claims one row for "send all" once nothing else of the thread is being sent: the turn's end, or another server, may
   * send a row of it meanwhile, and the walk goes on after that one. None when the row already went or is being sent.
   */
  const claimInTurn = (threadId: string, id: string) =>
    Effect.gen(function* () {
      const claimed = yield* claim(threadId, id)
      if (Option.isSome(claimed)) return { claimed, waits: false }
      const [row] = yield* sql<{ readonly state: string }>`SELECT state FROM message_queue WHERE thread_id = ${threadId} AND id = ${id}`

      return { claimed, waits: row?.state === 'queued' }
    }).pipe(
      Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => !found.waits }),
      Effect.map(found => found.claimed),
      Effect.timeoutOrElse({
        duration: Duration.millis(claimMillis),
        orElse: () =>
          Effect.fail(
            new QueueFailure({
              message: 'another queued message of this thread is still being sent; this one stays in its place',
              hint: 'Wait for it to post, then send the queue again.',
            }),
          ),
      }),
    )

  /** Sends the thread's `queued` rows one after the other, each once by its claim, up to the first that does not go. */
  const sendAll = Effect.fnUntraced(function* (threadId: string) {
    const rows = yield* sql<{ readonly id: string }>`SELECT id FROM message_queue WHERE thread_id = ${threadId} AND state = 'queued' ORDER BY seq`
    let sent: ReadonlyArray<{ readonly id: string } & Started> = []
    // One after the other: the order is the queue's, and a thread sends one row at a time.
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
    for (const { id } of rows) {
      const went = yield* claimInTurn(threadId, id).pipe(
        Effect.flatMap(claimed => (Option.isNone(claimed) ? Effect.succeedNone : Effect.asSome(send(claimed.value)))),
        Effect.result,
      )
      if (Result.isFailure(went)) return { sent, stopped: { id, reason: reasonOf(went.failure), hint: hintOf(went.failure) } }
      if (Option.isSome(went.success)) sent = [...sent, { id, ...went.success.value }]
    }

    return { sent, stopped: null }
  })

  /** How a failed turn ended, as its runtime knows it; a runtime that cannot say proves nothing. */
  const endingOf = (failed: { readonly runId: string; readonly reason: string | null }) =>
    Effect.gen(function* () {
      return yield* (yield* Kernel).invoke(agentTurnEnding, { runId: failed.runId })
    }).pipe(
      Effect.catchCause(cause =>
        Effect.as(Effect.logWarning(`how turn ${failed.runId} ended could not be read: ${Cause.pretty(cause)}`), {
          cutOff: (failed.reason ?? '').includes(deliveryUncertain),
          worker: 'unknown' as const,
        }),
      ),
    )

  /** Until when Send now would wait as well, as the runtime of the waiting turn knows it; one that cannot say claims nothing. */
  const sendWaitsBehind = (runId: string) =>
    Effect.gen(function* () {
      return (yield* (yield* Kernel).invoke(agentTurnRoom, { runId })).waitsUntil
    }).pipe(Effect.catchCause(cause => Effect.as(Effect.logDebug(`whether Send now waits behind ${runId} could not be read: ${Cause.pretty(cause)}`), null)))

  /** The failed turn, or the one waiting for a refill, the thread's messages are held behind; a paused queue, or one with nothing to send, has none. */
  const heldBehind = (threadId: string, waiting: boolean) =>
    waiting
      ? LastTurn.of(threadId).pipe(
          Effect.map(Option.filter(last => last.state === 'failed' || Option.isSome(refillOf(last)))),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeed(null),
              onSome: failed =>
                Effect.gen(function* () {
                  const refill = refillOf(failed)
                  if (Option.isSome(refill))
                    return {
                      runId: failed.runId,
                      reason: 'the usage limit is reached',
                      limit: true,
                      continuesAt: refill.value,
                      sendWaitsUntil: yield* sendWaitsBehind(failed.runId),
                    }
                  const { cutOff } = yield* endingOf(failed)
                  if (!cutOff) {
                    const said = failed.reason ?? 'no reason was recorded'

                    // The words of the failure alone: its hint may name a quota that did not end the turn.
                    return {
                      runId: failed.runId,
                      reason: firstLine(said),
                      limit: RunReason.namesLimit(RunReason.parse(said).detail),
                      continuesAt: null,
                      sendWaitsUntil: null,
                    }
                  }
                  const late = (yield* Clock.currentTimeMillis) >= failed.updatedAt + proofMillis

                  return {
                    runId: failed.runId,
                    reason: late
                      ? 'it was cut off, and nothing proves that its old process stopped. Check the thread, then press Send now'
                      : 'it was cut off. The queue goes on by itself once its old process has stopped',
                    limit: false,
                    continuesAt: null,
                    sendWaitsUntil: null,
                  }
                }),
            }),
          ),
          // A reader who may not list runs (an invited guest), or a home without them, still reads the queue.
          Effect.catchCause(cause => Effect.as(Effect.logDebug(`why the queue waits could not be read: ${Cause.pretty(cause)}`), null)),
        )
      : Effect.succeed(null)

  /** Whether a row may share a turn: automatic, text only, and not posted by an earlier try. */
  const shares = (row: Row) => automationOf(row) !== undefined && row.attachments === null && !toMessage(row).posted

  /** Whether a row's words may be read by a turn that `starter` starts. */
  const mayJoin = (row: Row, starter: Participant | undefined) => {
    const writer = senderOf(row)

    return writer === undefined || starter === undefined ? Effect.succeed(true) : joinsTurn({ threadId: row.thread_id, writer, user: starter })
  }

  /**
   * What to do with the claimed head of a thread's queue, given what waits behind it. A person's message has a turn of its
   * own (owner 2026-12-12). Automatic ones that follow each other are read by one turn, while their text fits
   * `combineChars`: a busy agent had 44 of them waiting, one turn each. A trigger's reminder that waits again further back
   * with the same words is dropped, so only the newest is read.
   */
  const stepFor = Effect.fnUntraced(function* (head: Row, gathered: number) {
    if (combineChars === 0 || !shares(head)) return 'send' as const
    const now = yield* Clock.currentTimeMillis
    const behind = yield* sql<Row>`SELECT ${columns} FROM message_queue WHERE thread_id = ${head.thread_id} AND state = 'queued' ORDER BY seq`
    const sender = automationOf(head)?.id ?? ''
    if (sender.startsWith(triggerPrefix) && behind.some(row => shares(row) && automationOf(row)?.id === sender && row.text === head.text))
      return 'drop' as const
    const next = behind[0]
    if (next === undefined || !shares(next) || (next.retry_at ?? 0) > now) return 'send' as const
    if (gathered + head.text.length + next.text.length > combineChars) return 'send' as const
    // The turn that reads both runs for the one behind.
    if (!(yield* mayJoin(head, senderOf(next)))) return 'send' as const
    // A turn that started meanwhile takes the message as its steer.
    const last = yield* LastTurn.of(head.thread_id)

    return Option.isSome(last) && activeStates.includes(last.value.state) ? ('send' as const) : ('post' as const)
  })

  /** Posts a claimed row as its sender and starts no turn: the row behind it does, and that turn reads both. */
  const postAhead = (row: Row) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const invocation = yield* CurrentInvocation
      const claimed: Claim = { until: row.sending_until ?? 0 }
      yield* kernel.invoke(messagesSend, { thread: row.thread_id, parts: [{ _tag: 'Text', text: row.text }], once: row.id }).pipe(
        withInvocation({ ...invocation, participant: automationOf(row) ?? invocation.participant, correlationId: row.id }),
        Effect.raceFirst(renewing(row, claimed)),
        Effect.tapError(error => refused(row, claimed, error)),
      )
      yield* sql`DELETE FROM message_queue WHERE id = ${row.id} AND (state != 'sending' OR sending_until = ${claimed.until})`
    })

  /**
   * Posts the automatic messages left waiting by a turn that was stopped or failed, oldest first, for the turn a newer
   * automatic message is about to start: a stop sends nothing by itself, so that message overtook them (2026-12-24: a
   * mail sent to a parked turn was read after a newer one, twenty minutes late). A person's messages keep waiting for
   * Send now. What does not fit one turn (`combineChars`) stays queued and goes when that turn completes. While the queue
   * itself sends a message of the thread its own order holds, so nothing is posted.
   */
  const postLeftBehind = Effect.fnUntraced(function* (threadId: string, before: string | undefined) {
    if (yield* isPaused(threadId)) return
    const rows = yield* sql<Row>`SELECT ${columns} FROM message_queue WHERE thread_id = ${threadId} AND state IN ('queued', 'sending') ORDER BY seq`
    if (rows.some(row => row.state === 'sending')) return
    const last = yield* LastTurn.of(threadId)
    if (Option.isNone(last) || (last.value.state !== 'cancelled' && last.value.state !== 'failed')) return
    // Whoever sends the newer message starts the turn that reads these.
    const starter = (yield* CurrentInvocation).participant
    const waiting = yield* Effect.filter(
      rows.filter(row => row.id !== before && shares(row)),
      row => mayJoin(row, starter),
    )
    const limit = combineChars === 0 ? defaultCombineChars : combineChars
    let gathered = 0
    for (const row of waiting) {
      gathered += row.text.length
      if (gathered > limit) return
      const claimed = yield* claim(threadId, row.id)
      if (Option.isNone(claimed)) return
      yield* postAhead(claimed.value)
    }
  })

  /** Sends what the thread's next turn reads: one message of a person, or the automatic ones in line. `null` when nothing was sent. */
  const sendNext = (threadId: string) =>
    Effect.gen(function* () {
      if (yield* isPaused(threadId)) return null
      let gathered = 0
      // Ends: every pass takes one row out of `queued`, and only a row with another behind it goes round again.
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
      while (true) {
        const claimed = yield* claim(threadId, undefined)
        if (Option.isNone(claimed)) return null
        const row = claimed.value
        const step = yield* stepFor(row, gathered)
        if (step === 'send') return yield* send(row)
        if (step === 'drop') {
          yield* sql`DELETE FROM message_queue WHERE id = ${row.id} AND state = 'sending' AND sending_until = ${row.sending_until ?? 0}`
          continue
        }
        // A refused one says so on its row; the ones behind it still go.
        if (
          yield* postAhead(row).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          )
        )
          gathered += row.text.length
      }
    })

  /** Goes on behind a cut-off turn with one row (the next one without an id), after the one line that says so. */
  const goOn = (threadId: string, cut: { readonly runId: string }, id: string | undefined) =>
    Effect.gen(function* () {
      const claimed = yield* claim(threadId, id)
      if (Option.isNone(claimed)) return
      // The lost turn never answers its post: nothing waits on that answer any more.
      yield* sql`DELETE FROM message_queue_awaiting WHERE thread_id = ${threadId}`
      const kernel = yield* Kernel
      const key = `cut-off:${cut.runId}`
      yield* kernel.invoke(runsGet, { runId: cut.runId }).pipe(
        Effect.flatMap(run =>
          postOnce({
            threadId,
            parts: [{ _tag: 'Extension', kind: cutOffPartKind, data: { runId: cut.runId } }],
            key,
            as: {
              participant: { id: participantIdOf(Option.getOrElse(decodeAgent(run.input), () => ({ agent: 'default' })).agent), kind: 'agent' },
              scope: { thread: threadId },
              correlationId: key,
            },
          }),
        ),
        // The line explains; the message it goes with is what matters.
        Effect.catchCause(cause => Effect.logWarning(`the line about cut-off turn ${cut.runId} was not posted: ${Cause.pretty(cause)}`)),
      )
      yield* send(claimed.value)
    })

  /** Whether the queue sends what nobody typed behind this failed turn by itself: it was cut off, and its process is known or its delivery is not. */
  const mailGoesOn = (failed: { readonly runId: string; readonly reason: string | null }) =>
    Effect.map(endingOf(failed), ({ cutOff, worker }) => cutOff && (worker !== 'unknown' || (failed.reason ?? '').includes(deliveryUncertain)))

  /**
   * The rows behind a failed turn. One that failed on its own holds them for a person. One that was cut off lets them go
   * on once its old process is gone; without that proof they hold after `proofMillis`. What nobody typed goes at once
   * when nothing is known of a lost turn's process, and after the wait at the latest when that process still runs.
   */
  const afterFailure = (threadId: string, failed: { readonly runId: string; readonly reason: string | null; readonly updatedAt: number }) =>
    Effect.gen(function* () {
      if (yield* isPaused(threadId)) return
      const waiting = yield* sql<Row>`SELECT ${columns} FROM message_queue WHERE thread_id = ${threadId} AND state = 'queued' ORDER BY seq`
      if (Array.isReadonlyArrayEmpty(waiting)) return
      const { cutOff, worker } = yield* endingOf(failed)
      if (!cutOff) return
      if (worker === 'gone') return yield* goOn(threadId, failed, undefined)
      const late = (yield* Clock.currentTimeMillis) >= failed.updatedAt + proofMillis
      const unasked = waiting.find(notFromAPerson)
      if (unasked !== undefined && (worker === 'running' ? late : (failed.reason ?? '').includes(deliveryUncertain)))
        return yield* goOn(threadId, failed, unasked.id)
      if (!late) proving.add(threadId)
    })

  /** Sends the next row when the thread's last turn is `runId` (or any, when undefined) and it completed, or was cut off (`afterFailure`). */
  const sendAfter = (threadId: string, runId: string | undefined) =>
    Effect.gen(function* () {
      // A later turn of the same thread may already run (a steer started it): its own end sends the next one.
      const last = yield* LastTurn.of(threadId)
      if (Option.isNone(last)) {
        // Its first message lost its sender before any turn: no turn's end would ever send it.
        if (runId === undefined) yield* sendNext(threadId)

        return
      }
      if (runId !== undefined && last.value.runId !== runId) return
      if (last.value.state === 'failed') return yield* afterFailure(threadId, last.value)
      if (last.value.state !== 'completed') return
      if (!(yield* lastPostAnswered(threadId, last))) return
      yield* sendNext(threadId)
    })

  /**
   * Tries again each first row whose wait is over. While a turn runs, a row not posted yet goes back to waiting for that
   * turn's end like any other, and a posted one waits here for a turn that reads it.
   */
  const retryDue = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const due = yield* sql<Row>`SELECT ${columns} FROM message_queue WHERE state = 'queued' AND retry_at <= ${now}`
    yield* Effect.forEach(
      due.filter(row => (yielded.get(row.id) ?? 0) <= now),
      row =>
        Effect.gen(function* () {
          const last = yield* LastTurn.of(row.thread_id)
          const running = Option.isSome(last) && activeStates.includes(last.value.state)
          if (running && !toMessage(row).posted) {
            yield* sql`UPDATE message_queue SET retry_at = NULL, error = NULL, attempts = 0 WHERE id = ${row.id} AND state = 'queued'`
            return
          }
          if (running && last.value.createdAt < row.created_at) return
          yielded.delete(row.id)
          yield* sendNext(row.thread_id)
        }).pipe(Effect.catchCause(cause => Effect.logWarning(`a queued message was refused again: ${causeLine(cause)}`))),
      { discard: true },
    )
  })

  /**
   * Names the thread's running turn on a row whose own turn ended: a busy thread starts its next turn at once, so the
   * row would wait for an idle moment that never comes. It is read at that turn's next step, never as an interruption:
   * the sender asked to cut another turn short, not this one.
   */
  const follows = Effect.fnUntraced(
    function* (row: Row) {
      const last = yield* LastTurn.of(row.thread_id)
      if (Option.isNone(last) || last.value.runId === row.steers || !activeStates.includes(last.value.state)) return row
      const kernel = yield* Kernel
      const named = yield* kernel.invoke(runsGet, { runId: row.steers ?? '' })
      if (activeStates.includes(named.state)) return row
      const writer = senderOf(row)
      const closed = writer === undefined ? Option.none() : yield* turnClosedTo({ threadId: row.thread_id, writer, runId: last.value.runId })
      const [moved] =
        yield* sql<Row>`UPDATE message_queue SET steers = ${Option.isSome(closed) ? null : last.value.runId}, steer_mode = NULL WHERE id = ${row.id} AND state = 'queued' AND steers = ${row.steers ?? null} RETURNING ${columns}`

      return moved ?? row
    },
    (effect, row) =>
      Effect.catchCause(effect, cause =>
        Effect.as(Effect.logWarning(`a message whose turn ended could not follow its thread's next turn: ${Cause.pretty(cause)}`), row),
      ),
  )

  /**
   * Aims the automatic messages a thread kept waiting under another agent at the turn that starts now. An agent that
   * reads nothing mid-turn (Codex) leaves its mail without a turn's name, so after a move to one that does, the mail
   * waited for the moved turn to end (2026-12-26: five minutes, and its sender took it for lost). Only on a thread that
   * changed agent: elsewhere what waits behind a turn is held back on purpose (`combineChars`, a person's message first).
   * `held_by` names a turn that already gave the row back, so each turn is offered it once.
   */
  const followMoved = (run: { readonly runId: string; readonly kind: string; readonly threadId: string; readonly createdAt: number }) =>
    Effect.gen(function* () {
      if (yield* isPaused(run.threadId)) return
      const rows = yield* sql<Row>`SELECT ${columns} FROM message_queue WHERE thread_id = ${run.threadId} AND state = 'queued'
        AND steers IS NULL AND created_at < ${run.createdAt} AND held_by IS NOT ${run.runId} ORDER BY seq`
      const waiting = rows.filter(shares)
      const last = Array.isReadonlyArrayEmpty(waiting) ? Option.none() : yield* LastTurn.of(run.threadId)
      if (Option.isNone(last) || last.value.runId !== run.runId) return
      const turns = yield* (yield* Kernel).invoke(runsList, { kinds: yield* LastTurn.kinds, threadId: run.threadId, limit: 20 })
      /** The agent whose turn the message waited behind: the newest one started before it. */
      const waitedBehind = (row: Row) => turns.filter(turn => turn.createdAt <= row.created_at).toSorted((a, b) => b.createdAt - a.createdAt)[0]?.kind
      const aimed = yield* Effect.filter(
        waiting.filter(row => ![undefined, run.kind].includes(waitedBehind(row))),
        row => {
          const writer = senderOf(row)

          return writer === undefined ? Effect.succeed(true) : Effect.map(turnClosedTo({ threadId: run.threadId, writer, runId: run.runId }), Option.isNone)
        },
      )
      yield* Effect.forEach(
        aimed,
        row => sql`UPDATE message_queue SET steers = ${run.runId}, steer_mode = NULL WHERE id = ${row.id} AND state = 'queued' AND steers IS NULL`,
        { discard: true },
      )
    })

  /**
   * Steers the rows that name a turn this server drives into it. The runs plugin is asked again after the claim: a turn
   * that ended or moved to another server in between gets its row back, for its next driver or as the next turn.
   */
  const takeSteers = Effect.gen(function* () {
    const waiting = yield* sql<Row>`SELECT ${columns} FROM message_queue WHERE state = 'queued' AND steers IS NOT NULL AND posted_seq IS NULL ORDER BY seq`
    if (Array.isReadonlyArrayEmpty(waiting)) return
    const kernel = yield* Kernel
    const driven = Effect.map(kernel.invoke(runsDriving, {}), found => new Set(found.runIds))
    const mine = yield* driven
    const take = (row: Row) =>
      Effect.gen(function* () {
        const claimed = yield* claimSteer(row)
        if (Option.isNone(claimed)) return
        if ((yield* driven).has(row.steers ?? '')) yield* send(claimed.value)
        else
          yield* sql`UPDATE message_queue SET state = 'queued', sending_until = NULL WHERE id = ${row.id} AND state = 'sending' AND sending_until = ${claimed.value.sending_until ?? 0}`
      }).pipe(
        Effect.catchCause(cause => Effect.logWarning(`a message for a running turn was not steered into it: ${Cause.pretty(cause)}`)),
        // The turn may have ended while the row was held, and its end then sent nothing.
        Effect.andThen(sendAfter(row.thread_id, undefined)),
      )
    const aimed = yield* Effect.forEach(waiting, row => (mine.has(row.steers ?? '') ? Effect.succeed(row) : follows(row)))
    yield* Effect.forEach(
      aimed.filter(row => mine.has(row.steers ?? '')),
      take,
      { discard: true },
    )
  })

  /** Sends the next queued message unless the thread's turn still runs (a resume on a busy thread waits for its end). */
  const kick = (threadId: string) =>
    Effect.gen(function* () {
      const last = yield* LastTurn.of(threadId)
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
      const parts = attachmentsOf(row)
      yield* kernel.invoke(draftsAppend, {
        draftId: opened.draft.id,
        text: row.text,
        ...(Array.isReadonlyArrayEmpty(parts) ? {} : { metaKey: draftPartsKey, items: encodeParts(parts) }),
      })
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
      const last = yield* LastTurn.of(toThreadId)
      const busy = Option.isSome(last) && activeStates.includes(last.value.state)
      const outcome = yield* sql.withTransaction(
        Effect.gen(function* () {
          const [found] = yield* sql<Row>`SELECT ${columns} FROM message_queue WHERE thread_id = ${threadId} AND id = ${id}`
          if (found === undefined) return { kind: 'missing' as const, row: null }
          if (found.state === 'sending')
            return yield* new QueueFailure({
              message: 'the message is being sent now',
              hint: "Wait for it to post, then move the turn's next message.",
            })
          if (busy) {
            const [updated] =
              yield* sql<Row>`UPDATE message_queue SET thread_id = ${toThreadId}, seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM message_queue), client_id = NULL, state = 'queued', error = NULL, held_by = NULL, steers = NULL, steer_mode = NULL, retry_at = NULL, sending_until = NULL, attempts = 0, posted_seq = NULL WHERE id = ${id} AND state != 'sending' RETURNING ${columns}`

            if (updated !== undefined) yield* personFirst(updated)

            return updated === undefined ? { kind: 'missing' as const, row: null } : { kind: 'queued' as const, row: updated }
          }
          const [deleted] = yield* sql<Row>`DELETE FROM message_queue WHERE thread_id = ${threadId} AND id = ${id} AND state != 'sending' RETURNING ${columns}`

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
   * The rows being sent without the time of a claim when this server started, and when each may be settled. A server
   * built before `sending_until` may be sending them: it writes no time, so only waiting tells it from a sender that is
   * gone. Kept in memory: a time written into the row would stay there when that server puts the row back in line.
   */
  const untimed = new Map<string, number>()

  /**
   * Settles each `sending` row whose sender is gone (its claim lapsed): back to `queued` when its post is not in the
   * thread, else to `uncertain`. A row another generation or server still sends is left alone, or it would go out twice.
   * A row without a time that appeared after the start (a send that hit a defect) waits for the next start.
   * The threads it settled a row of.
   */
  const settleLapsed = Effect.gen(function* () {
    const kernel = yield* Kernel
    const now = yield* Clock.currentTimeMillis
    const lapsed = sql`state = 'sending' AND COALESCE(sending_until, 0) <= ${now}`
    const found = yield* sql<Row & { readonly sending_until: number | null }>`SELECT ${columns}, sending_until FROM message_queue WHERE ${lapsed}`
    const stillUntimed = new Set(found.filter(row => row.sending_until === null).map(row => row.id))
    for (const id of untimed.keys()) if (!stillUntimed.has(id)) untimed.delete(id)
    const rows = found.filter(row => row.sending_until !== null || (untimed.get(row.id) ?? Infinity) <= now)
    yield* Effect.forEach(
      rows,
      row =>
        Effect.gen(function* () {
          const page = yield* kernel.invoke(messagesList, { thread: row.thread_id, correlationId: row.id, limit: 1 })
          // A retry of a message already posted: only its turn was to start, so trying again repeats nothing.
          yield* Array.isReadonlyArrayEmpty(page.messages) || toMessage(row).posted
            ? sql`UPDATE message_queue SET state = 'queued', error = NULL, sending_until = NULL, retry_at = ${toMessage(row).posted ? 0 : null} WHERE id = ${row.id} AND ${lapsed}`
            : sql`UPDATE message_queue SET state = 'uncertain', error = ${uncertainReason}, sending_until = NULL WHERE id = ${row.id} AND ${lapsed}`
        }),
      { discard: true },
    )

    return new Set(rows.map(row => row.thread_id))
  })

  /** What a stopped server left: its lapsed sends, then the next row of every thread whose last turn completed while nobody watched. */
  const recover = Effect.gen(function* () {
    const claimedBefore = yield* sql<{ readonly id: string }>`SELECT id FROM message_queue WHERE state = 'sending' AND sending_until IS NULL`
    const settleAt = (yield* Clock.currentTimeMillis) + claimMillis
    for (const row of claimedBefore) untimed.set(row.id, settleAt)
    yield* settleLapsed
    // A row in line with the time of an earlier claim: an older server's claim does not write that time, so it would look lapsed.
    // Read first: with no such row a boot writes nothing, so it does not wait for another process's write lock.
    const stale = yield* sql`SELECT id FROM message_queue WHERE state != 'sending' AND sending_until IS NOT NULL LIMIT 1`
    if (stale.length > 0) yield* sql`UPDATE message_queue SET sending_until = NULL WHERE state != 'sending' AND sending_until IS NOT NULL`
    const threads = yield* sql<{ readonly thread_id: string }>`SELECT DISTINCT thread_id FROM message_queue WHERE state = 'queued'`
    yield* Effect.forEach(threads, row => sendAfter(row.thread_id, undefined), { discard: true })
  })

  /** A claim that lapses after the boot recovery (a server that crashed, or an older one that never finished): its thread goes on then. */
  const recoverLapsed = Effect.flatMap(settleLapsed, threads => Effect.forEach(threads, threadId => sendAfter(threadId, undefined), { discard: true }))

  /** Looks again at each thread that waits for the proof that its cut-off turn's process is gone. */
  const proveAgain = Effect.suspend(() => {
    const threads = [...proving]
    proving.clear()

    return Effect.forEach(
      threads,
      threadId =>
        sendAfter(threadId, undefined).pipe(
          Effect.catchCause(cause => Effect.logWarning(`the queue behind a cut-off turn could not go on: ${Cause.pretty(cause)}`)),
        ),
      { discard: true },
    )
  })

  const handle = yield* KernelHandle
  const follow = Effect.gen(function* () {
    const kernel = yield* handle.ready
    // Watch first, then settle what the last server left, so a turn that ends during the recovery is not missed.
    const watching = kernel.stream(runsWatch, { fromNow: true }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && turnMoments.has(event.event.state)),
      Stream.runForEach(event =>
        Effect.gen(function* () {
          const run = yield* kernel.invoke(runsGet, { runId: event.runId })
          if (run.threadId === null || !(yield* LastTurn.kinds).includes(run.kind)) return
          if (event.event._tag === 'Lifecycle' && event.event.state === 'running') {
            yield* followMoved({ ...run, threadId: run.threadId })
            return
          }
          ended.set(run.threadId, run.runId)
          yield* sendAfter(run.threadId, run.runId)
        }).pipe(
          Effect.provideService(Kernel, kernel),
          Effect.catchCause(cause => Effect.logWarning(`a queued message did not follow turn ${event.runId}: ${causeLine(cause)}`)),
        ),
      ),
    )
    const recovering = recover.pipe(
      Effect.provideService(Kernel, kernel),
      Effect.catchCause(cause => Effect.logWarning(`the message queue could not settle what the last server left: ${Cause.pretty(cause)}`)),
    )
    const retrying = recoverLapsed.pipe(
      Effect.andThen(takeSteers),
      Effect.andThen(retryDue),
      Effect.andThen(proveAgain),
      Effect.provideService(Kernel, kernel),
      Effect.catchCause(cause => Effect.logWarning(`the message queue could not read its retries: ${Cause.pretty(cause)}`)),
      repeatWhileCurrent(handle, Duration.millis(retryPoll)),
    )
    yield* Effect.all([watching, recovering.pipe(Effect.andThen(retrying))], { concurrency: 'unbounded', discard: true })
  })

  return {
    follow,
    contributions: [
      // An agent's mail or a trigger that starts a turn on an idle thread: what waits there for longer is read first.
      contribute(agentSteer).around({
        name: 'agent-queue-left-behind',
        band: 'outermost',
        wrap: next => input =>
          Effect.gen(function* () {
            const caller = (yield* CurrentInvocation).participant
            if (caller.kind !== 'human')
              yield* Effect.gen(function* () {
                const run = yield* (yield* Kernel).invoke(runsGet, { runId: input.runId })
                if (run.threadId !== null && !activeStates.includes(run.state)) yield* postLeftBehind(run.threadId, undefined)
              }).pipe(Effect.catchCause(cause => Effect.logWarning(`the messages a stopped turn left waiting were not posted: ${Cause.pretty(cause)}`)))

            return yield* next(input)
          }),
      }),
      contribute(agentTurnEnding).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const run = yield* (yield* Kernel).invoke(runsGet, { runId: input.runId })
            const reason = run.reason ?? ''

            return {
              cutOff: run.state === 'failed' && (reason.includes(deliveryUncertain) || reason.includes(stoppedAtRestart)),
              // The native loop runs inside the server: a turn that settled has no process left.
              worker: run.kind === turnRunKind ? ('gone' as const) : ('unknown' as const),
            }
          }).pipe(Effect.mapError(failure('reading how the turn ended'))),
      }),
      // The native loop has no accounts to weigh: it claims nothing.
      contribute(agentTurnRoom).impl({ name: 'native', strength: 'default', run: () => Effect.succeed({ waitsUntil: null }) }),
      contribute(agentQueueList).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.all([list(input.threadId), isPaused(input.threadId)]).pipe(
            Effect.flatMap(([messages, paused]) =>
              Effect.map(heldBehind(input.threadId, !paused && messages.some(message => message.state === 'queued')), held => ({ messages, paused, held })),
            ),
            Effect.mapError(failure('reading the queue')),
          ),
      }),
      contribute(agentQueueFind).impl({
        name: 'native',
        strength: 'default',
        run: ({ threadId, clientId }) =>
          Effect.gen(function* () {
            // The queue first, the thread second: a row leaves the queue only once its message is posted.
            const [waiting] = yield* sql`SELECT 1 AS waiting FROM message_queue WHERE thread_id = ${threadId} AND client_id = ${clientId}`
            if (waiting !== undefined) return { state: 'queued' as const }
            const [posted] = (yield* (yield* Kernel).invoke(messagesList, { thread: threadId, correlationId: clientId, limit: 1 })).messages

            return { state: posted === undefined ? ('missing' as const) : ('posted' as const) }
          }).pipe(Effect.mapError(failure('looking for the message'))),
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
            if (input.steers !== undefined) {
              const named = yield* (yield* Kernel).invoke(runsGet, { runId: input.steers.runId })
              if (named.threadId !== input.threadId)
                return yield* new QueueFailure({
                  message: `turn ${input.steers.runId} is not a turn of this thread`,
                  hint: 'Queue the message without a turn, or on the thread that turn runs on.',
                })
            }
            if (input.posted !== undefined) {
              const { seq } = input.posted
              const [message] = (yield* (yield* Kernel).invoke(messagesList, { thread: input.threadId, cursor: seq - 1, limit: 1 })).messages
              if (message?.seq !== seq)
                return yield* new QueueFailure({
                  message: `this thread has no message ${seq}`,
                  hint: 'Queue the message without `posted`: the queue then posts it itself.',
                })
            }
            const attachmentsJson = Array.isReadonlyArrayEmpty(attachments) ? null : encodeAttachments(attachments)
            const caller = (yield* CurrentInvocation).participant
            // A turn that may not take the sender's words is not named: the message waits for a turn of its own.
            const named = input.steers
            const steers =
              named !== undefined && Option.isNone(yield* turnClosedTo({ threadId: input.threadId, writer: caller, runId: named.runId })) ? named : undefined
            const senderJson = encodeSender(caller)
            // The row carries the sender's own id, so its message does too (`deliver`): a press sent again after its row left
            // the queue finds that message instead of queueing the words a second time.
            const [posted] =
              clientId === null ? [] : (yield* (yield* Kernel).invoke(messagesList, { thread: input.threadId, correlationId: clientId, limit: 1 })).messages
            // One transaction: the same sender id never stores two rows, and the answer is the row it stored first.
            const stored = yield* sql.withTransaction(
              Effect.gen(function* () {
                const [existing] =
                  clientId === null ? [] : yield* sql<Row>`SELECT ${columns} FROM message_queue WHERE thread_id = ${input.threadId} AND client_id = ${clientId}`
                if (existing !== undefined) return { row: existing, fresh: false }
                if (clientId !== null && posted !== undefined) {
                  const gone: Row = {
                    id: clientId,
                    thread_id: input.threadId,
                    text: input.text,
                    created_at: posted.at,
                    state: 'sending',
                    error: null,
                    attachments: attachmentsJson,
                    sender: senderJson,
                    posted_seq: posted.seq,
                  }
                  return { row: gone, fresh: false }
                }
                // A trigger names its wakes of two threads alike, and a row moved to another thread keeps its id there.
                const [taken] = clientId === null ? [] : yield* sql`SELECT 1 AS taken FROM message_queue WHERE id = ${clientId}`
                const id = clientId === null || taken !== undefined ? WallClock.randomId() : clientId
                const seq = yield* seqFor(input.threadId, input.place)
                yield* sql`INSERT INTO message_queue (id, thread_id, text, created_at, seq, client_id, state, attachments, sender, steers, steer_mode, posted_seq, posted_for) VALUES (${id}, ${input.threadId}, ${input.text}, ${now}, ${seq}, ${clientId}, 'queued', ${attachmentsJson}, ${senderJson}, ${steers?.runId ?? null}, ${steers?.mode ?? null}, ${input.posted?.seq ?? null}, ${input.posted?.agent ?? null})`

                const row: Row = {
                  id,
                  thread_id: input.threadId,
                  text: input.text,
                  created_at: now,
                  state: 'queued',
                  error: null,
                  attachments: attachmentsJson,
                  sender: senderJson,
                }
                // An edited message goes back where it stood; any other new one of a person goes before the waiting mails.
                if (input.place === undefined) yield* personFirst(row)

                return { row, fresh: true }
              }),
            )
            const queued = { queued: toMessage(stored.row) }
            if (!stored.fresh) return queued
            // Queued first, checked second: a turn that ended in between is caught here, the follower catches the rest.
            const last = yield* LastTurn.of(input.threadId)
            if (Option.isSome(last) && activeStates.includes(last.value.state)) return queued
            if (yield* isPaused(input.threadId)) return queued
            // Only the queue's head goes out, and only once nothing before it waits and nothing is being sent: a press
            // that lands while the previous row is still posting (under host load the turn has not started yet, so
            // `LastTurn.of` still reads the old completed turn) must wait for its own turn instead of going out with it.
            const [ahead] =
              yield* sql`SELECT 1 AS waiting FROM message_queue WHERE thread_id = ${input.threadId} AND id != ${stored.row.id} AND (state = 'sending' OR (state = 'queued' AND seq < (SELECT seq FROM message_queue WHERE id = ${stored.row.id}))) LIMIT 1`
            const behindFailed = Option.getOrUndefined(Option.filter(last, turn => turn.state === 'failed'))
            // An automatic message behind a stopped or failed turn starts the turn that reads the automatic ones ahead too,
            // and leaves a person's where they are. Behind a cut-off turn the queue goes on by its own rule (`afterFailure`).
            const leftBehind =
              automationOf(stored.row) !== undefined &&
              Option.isSome(last) &&
              (last.value.state === 'cancelled' || (behindFailed !== undefined && (ahead === undefined || !(yield* mailGoesOn(behindFailed)))))
            if (ahead !== undefined && !leftBehind) {
              if (behindFailed !== undefined)
                yield* Effect.forkIn(
                  sendAfter(input.threadId, undefined).pipe(
                    Effect.catchCause(cause => Effect.logWarning(`a message queued behind a failed turn was not sent: ${causeLine(cause)}`)),
                  ),
                  scope,
                )

              return queued
            }
            // The person's press is answered once the row is stored: posting it and starting its turn can take as long as
            // the runtime does (owner 2026-12-15: an external turn's composer held the sent words until then). A send
            // that fails marks the row `failed` with the reason, as the follower's does.
            yield* Effect.forkIn(
              (leftBehind ? postLeftBehind(input.threadId, stored.row.id) : Effect.void).pipe(
                Effect.andThen(claim(input.threadId, stored.row.id)),
                Effect.flatMap(claimed => (Option.isNone(claimed) ? Effect.void : send(claimed.value))),
                Effect.catchCause(cause => Effect.logWarning(`a message queued on an idle thread was not sent: ${causeLine(cause)}`)),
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
            Effect.map(removed => ({
              removed: Option.getOrNull(Option.map(removed, toMessage)),
              place: Option.getOrNull(Option.map(removed, row => row.seq)),
            })),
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
            const once = yield* pressedOnce(input.threadId, input.id)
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
            const sent = yield* send(claimed.value, once)

            return { sent }
          }).pipe(Effect.mapError(error => (error._tag === 'QueueFailure' ? error : failure('sending the message')(error)))),
      }),
      contribute(agentQueueSendAll).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.suspend(() => {
            if (sendingAll.has(input.threadId)) return Effect.succeed({ sent: [], stopped: null })
            sendingAll.add(input.threadId)

            return Effect.ensuring(
              sendAll(input.threadId),
              Effect.sync(() => sendingAll.delete(input.threadId)),
            )
          }).pipe(Effect.mapError(failure('sending the queue'))),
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
